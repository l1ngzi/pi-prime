mod direct;
mod fs;
mod output;
#[cfg(unix)]
mod unix;
#[cfg(windows)]
mod win;
#[cfg(windows)]
mod windows_input;

use anyhow::{Context, Result, bail};
use base64::{Engine, engine::general_purpose::STANDARD};
#[cfg(windows)]
use portable_pty::PtySystem;
use portable_pty::{CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize, de::IgnoredAny};
use serde_json::{Deserializer, Value, json};
use std::borrow::Cow;
use std::collections::HashMap;
#[cfg(windows)]
use std::ffi::OsStr;
use std::ffi::OsString;
use std::fs::File;
#[cfg(windows)]
use std::io::Read;
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

const MAX_LOG_BYTES: usize = 16 * 1024 * 1024;
const MAX_ERROR_CHARS: usize = 2048;
const SCRIPT_THRESHOLD: usize = if cfg!(windows) { 8_192 } else { 64_000 };

fn bounded(text: &str, limit: usize) -> Cow<'_, str> {
    if text.chars().nth(limit).is_none() {
        return Cow::Borrowed(text);
    }
    let keep = limit - 3;
    let head = text.char_indices().nth(keep.div_ceil(2)).unwrap().0;
    let tail = text.char_indices().rev().nth(keep / 2 - 1).unwrap().0;
    format!("{}...{}", &text[..head], &text[tail..]).into()
}

fn emit(value: Value) {
    let mut stdout = std::io::stdout().lock();
    let _ = writeln!(stdout, "{value}");
}

fn wake(id: u64) {
    emit(json!({"event": "output", "session_id": id}));
}

#[derive(Default)]
struct ScriptFile(Option<PathBuf>);

impl ScriptFile {
    fn remove(&mut self) {
        // A closing session can race ReadAllText on Windows. Retry after child exit.
        self.0.take_if(|path| match std::fs::remove_file(path) {
            Ok(()) => true,
            Err(error) => error.kind() == std::io::ErrorKind::NotFound,
        });
    }
}

impl Drop for ScriptFile {
    fn drop(&mut self) {
        self.remove();
    }
}

fn utf8_floor_boundary(bytes: &[u8], limit: usize) -> usize {
    let limit = limit.min(bytes.len());
    if limit == 0 {
        return 0;
    }
    let mut lead = limit - 1;
    let floor = limit.saturating_sub(4);
    while lead > floor && (bytes[lead] & 0xC0) == 0x80 {
        lead -= 1;
    }
    let b = bytes[lead];
    let width = if b < 0x80 {
        1
    } else if (0xC2..=0xDF).contains(&b) {
        2
    } else if (0xE0..=0xEF).contains(&b) {
        3
    } else if (0xF0..=0xF4).contains(&b) {
        4
    } else {
        return limit;
    };
    if lead + width > limit { lead } else { limit }
}

fn ps_escape_single_quoted(text: &str) -> String {
    let mut escaped = String::with_capacity(text.len());
    for ch in text.chars() {
        // PowerShell also recognizes typographic single quotes as delimiters.
        if matches!(ch, '\'' | '\u{2018}'..='\u{201b}') {
            escaped.push('\'');
        }
        escaped.push(ch);
    }
    escaped
}

fn powershell_script_command(path: &Path) -> Result<OsString> {
    let escaped = ps_escape_single_quoted(path.to_str().context("script path is not Unicode")?);
    // End trailing comments and evaluate $? inside the scriptblock on fallthrough.
    Ok(format!(r#". ([scriptblock]::Create([System.IO.File]::ReadAllText('{escaped}') + "`n;exit ([int](-not `$?))"))"#).into())
}

#[cfg(windows)]
fn extended_windows_path(path: &Path) -> PathBuf {
    let text = path.to_string_lossy();
    if text.starts_with(r"\\?\") || text.starts_with(r"\\.\") {
        path.to_path_buf()
    } else if let Some(rest) = text.strip_prefix(r"\\") {
        PathBuf::from(format!(r"\\?\UNC\{rest}"))
    } else {
        PathBuf::from(format!(r"\\?\{text}"))
    }
}

#[cfg(windows)]
fn strip_verbatim_prefix(path: &Path) -> Option<PathBuf> {
    let text = path.to_str()?;
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        Some(PathBuf::from(format!(r"\\{rest}")))
    } else if let Some(rest) = text.strip_prefix(r"\\?\") {
        let bytes = rest.as_bytes();
        // Only strip \\?\ for provably equivalent drive paths (e.g. \\?\C:\...);
        // keep verbatim volume GUID paths like \\?\Volume{GUID}\... intact.
        if bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && bytes[2] == b'\\'
        {
            Some(PathBuf::from(rest))
        } else {
            None
        }
    } else {
        Some(path.to_path_buf())
    }
}

#[cfg(windows)]
fn win_short_path(path: &Path) -> Option<PathBuf> {
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    let needed =
        unsafe { winapi::um::fileapi::GetShortPathNameW(wide.as_ptr(), std::ptr::null_mut(), 0) };
    if needed == 0 {
        return None;
    }
    let mut buf = vec![0u16; needed as usize];
    let written =
        unsafe { winapi::um::fileapi::GetShortPathNameW(wide.as_ptr(), buf.as_mut_ptr(), needed) };
    if written == 0 || written >= needed {
        return None;
    }
    Some(PathBuf::from(OsString::from_wide(&buf[..written as usize])))
}

#[cfg(windows)]
fn resolve_windows_cwd(cwd: &Path) -> Result<PathBuf> {
    use std::os::windows::ffi::OsStrExt;
    let abs = std::path::absolute(cwd).unwrap_or_else(|_| cwd.to_path_buf());
    let utf16_len = abs.as_os_str().encode_wide().count();
    let raw = abs.to_string_lossy();
    let ext = extended_windows_path(&abs);
    let exists = if utf16_len >= 248 || raw.starts_with(r"\\?\") {
        ext.is_dir()
    } else {
        abs.is_dir()
    };
    anyhow::ensure!(exists, "workdir is not a directory: {}", cwd.display());
    if let Some(clean) = strip_verbatim_prefix(&abs)
        && clean.as_os_str().encode_wide().count() < 248
    {
        return Ok(clean);
    }
    if let Some(short) = win_short_path(&ext)
        && let Some(clean) = strip_verbatim_prefix(&short)
        && clean.as_os_str().encode_wide().count() < 248
    {
        return Ok(clean);
    }
    bail!(
        "workdir exceeds Windows' 260-character process working-directory limit and no 8.3 short path is available: {}",
        cwd.display()
    );
}

fn shell_args(
    log_dir: &Path,
    id: u64,
    cmd: &str,
    tty: bool,
) -> Result<(Vec<OsString>, ScriptFile)> {
    let script = if cmd.len() > SCRIPT_THRESHOLD {
        let extension = if cfg!(windows) { "ps1" } else { "sh" };
        let path = std::path::absolute(log_dir.join(format!("{id}.{extension}")))?;
        let mut file = File::create_new(&path)?;
        let script = ScriptFile(Some(path));
        file.write_all(cmd.as_bytes())?;
        script
    } else {
        ScriptFile::default()
    };
    let mut args = Vec::new();
    if cfg!(windows) {
        args.extend(["-NoLogo", "-NoProfile"].map(OsString::from));
        if !tty {
            args.push("-NonInteractive".into());
        }
        args.push("-Command".into());
        args.push(match &script.0 {
            Some(path) => powershell_script_command(path)?,
            None => cmd.into(),
        });
    } else {
        args.extend(["--noprofile", "--norc"].map(OsString::from));
        match &script.0 {
            Some(path) => args.push(path.as_os_str().to_owned()),
            None => args.extend(["-c", cmd].map(OsString::from)),
        }
    }
    Ok((args, script))
}

#[derive(Default)]
struct State {
    pending: output::Output,
    pending_stdin_bytes: usize,
    script: ScriptFile,
    log: Option<File>,
    log_bytes: usize,
    log_tail: Vec<u8>,
    log_truncated: bool,
    log_closed: bool,
    exit_code: Option<i32>,
    failure: Option<String>,
    readers: usize,
}

impl State {
    fn write_log_chunk(&mut self, bytes: &[u8]) {
        if bytes.is_empty() || self.log_closed || self.log.is_none() {
            return;
        }
        if self.log_truncated || self.log_bytes >= MAX_LOG_BYTES {
            self.log_truncated = true;
            return;
        }
        let remaining = MAX_LOG_BYTES - self.log_bytes;
        // Fast path: well below the 16 MiB cap with no buffered UTF-8 tail.
        if self.log_tail.is_empty() && bytes.len() + 4 <= remaining {
            if let Some(log) = &mut self.log {
                if let Err(error) = log.write_all(bytes) {
                    self.failure = Some(format!("Output log: {error}"));
                    self.log_truncated = true;
                    self.log_bytes = MAX_LOG_BYTES;
                } else {
                    self.log_bytes += bytes.len();
                }
            }
            return;
        }
        // Near or crossing the 16 MiB boundary: preserve UTF-8 codepoint boundaries across chunks.
        let mut combined = std::mem::take(&mut self.log_tail);
        combined.extend_from_slice(bytes);
        if combined.len() <= remaining {
            let complete = utf8_floor_boundary(&combined, combined.len());
            if complete > 0
                && let Some(log) = &mut self.log
            {
                if let Err(error) = log.write_all(&combined[..complete]) {
                    self.failure = Some(format!("Output log: {error}"));
                    self.log_truncated = true;
                    self.log_bytes = MAX_LOG_BYTES;
                    return;
                }
                self.log_bytes += complete;
            }
            self.log_tail.extend_from_slice(&combined[complete..]);
        } else {
            let cut = utf8_floor_boundary(&combined, remaining);
            if cut > 0
                && let Some(log) = &mut self.log
                && let Err(error) = log.write_all(&combined[..cut])
            {
                self.failure = Some(format!("Output log: {error}"));
            }
            self.log_bytes = MAX_LOG_BYTES;
            self.log_truncated = true;
        }
    }

    fn finish_log(&mut self) {
        if self.log_closed {
            return;
        }
        self.log_closed = true;
        if self.log_tail.is_empty() || self.log_truncated {
            self.log_tail.clear();
            return;
        }
        let tail = std::mem::take(&mut self.log_tail);
        let available = MAX_LOG_BYTES.saturating_sub(self.log_bytes);
        let take = tail.len().min(available);
        if take > 0
            && let Some(log) = &mut self.log
        {
            if let Err(error) = log.write_all(&tail[..take]) {
                self.failure = Some(format!("Output log: {error}"));
                self.log_truncated = true;
                self.log_bytes = MAX_LOG_BYTES;
                return;
            }
            self.log_bytes += take;
        }
        if take < tail.len() {
            self.log_truncated = true;
        }
    }

    fn push(state: &Arc<Mutex<Self>>, id: u64, bytes: &[u8]) {
        let notify = {
            let mut state = state.lock().unwrap();
            let notify = state.pending.original_bytes == 0;
            state.write_log_chunk(bytes);
            state.pending.push(bytes);
            notify && !bytes.is_empty()
        };
        if notify {
            wake(id);
        }
    }

    fn reader_closed(state: &Arc<Mutex<Self>>, id: u64) {
        {
            let mut state = state.lock().unwrap();
            state.readers -= 1;
            if state.readers == 0 {
                state.finish_log();
            }
        }
        wake(id);
    }

    fn exited(state: &Arc<Mutex<Self>>, id: u64, result: Result<i32>) {
        {
            let mut state = state.lock().unwrap();
            state.script.remove();
            match result {
                Ok(code) => state.exit_code = Some(code),
                Err(error) => {
                    state.exit_code = Some(-1);
                    state.failure = Some(error.to_string());
                }
            }
        }
        emit(
            json!({"event": "output", "session_id": id, "exit_code": state.lock().unwrap().exit_code}),
        );
    }
}

struct StdinWriter {
    rx: mpsc::Receiver<Vec<u8>>,
    state: Arc<Mutex<State>>,
    id: u64,
}

impl StdinWriter {
    fn written(&self, bytes: usize) {
        let drained = {
            let mut state = self.state.lock().unwrap();
            state.pending_stdin_bytes -= bytes;
            state.pending_stdin_bytes == 0
        };
        if drained {
            wake(self.id);
        }
    }
}

impl Drop for StdinWriter {
    fn drop(&mut self) {
        // Refuse new writes before discarding the unwritten bytes, including on task abort.
        self.rx.close();
        if std::mem::take(&mut self.state.lock().unwrap().pending_stdin_bytes) != 0 {
            wake(self.id);
        }
    }
}

struct Tty {
    _master: Box<dyn MasterPty + Send>,
    writer: mpsc::Sender<Vec<u8>>,
    #[cfg(windows)]
    job: Arc<win::JobObject>,
    #[cfg(unix)]
    group: Arc<unix::ProcessGroup>,
}

enum Backend {
    #[cfg(windows)]
    Pipe(Arc<win::JobObject>),
    #[cfg(unix)]
    Pipe(Arc<unix::ProcessGroup>),
    Tty(Tty),
}

struct Session {
    state: Arc<Mutex<State>>,
    backend: Backend,
    readers: Vec<JoinHandle<()>>,
}

impl Session {
    fn write(&mut self, chars: &str) -> Result<bool> {
        if self.state.lock().unwrap().exit_code.is_some() {
            // A late interrupt is a no-op; the caller can still collect unread output.
            if chars == "\u{3}" {
                return Ok(false);
            }
            bail!("process has already exited");
        }
        match &mut self.backend {
            Backend::Tty(tty) => {
                let bytes = chars.as_bytes().to_vec();
                let mut state = self.state.lock().unwrap();
                state.pending_stdin_bytes += bytes.len();
                if let Err(error) = tty.writer.try_send(bytes) {
                    state.pending_stdin_bytes -= chars.len();
                    return Err(error.into());
                }
            }
            Backend::Pipe(job) if chars == "\u{3}" => return Ok(job.terminate()?),
            Backend::Pipe(_) => {
                bail!(
                    "stdin is closed. Use interrupt=true to stop this session, or start with tty=true for interactive input."
                )
            }
        }
        Ok(true)
    }

    fn poll(&self) -> Value {
        let mut state = self.state.lock().unwrap();
        let pending = state.pending.take();
        let tail: Vec<u8> = pending.tail.into_iter().collect();
        json!({
            "head": STANDARD.encode(&pending.head),
            "tail": STANDARD.encode(&tail),
            "omitted_bytes": pending.omitted_bytes,
            "original_bytes": pending.original_bytes,
            "pending_stdin_bytes": state.pending_stdin_bytes,
            "exit_code": state.exit_code,
            "failure": state.failure.as_deref().map(|err| bounded(err, MAX_ERROR_CHARS)),
            "output_closed": state.readers == 0,
            "log_available": state.log.is_some(),
            "log_truncated": state.log_truncated,
        })
    }

    fn close(&mut self) -> Result<Value> {
        // Natural root exit preserves intentionally backgrounded descendants,
        // just as Codex does. Explicit close of a live root kills its job.
        let exit_code = self.state.lock().unwrap().exit_code;
        let termination_requested = if exit_code.is_none() {
            match &mut self.backend {
                Backend::Pipe(job) => job.terminate()?,
                #[cfg(windows)]
                Backend::Tty(tty) => tty.job.terminate()?,
                #[cfg(unix)]
                Backend::Tty(tty) => tty
                    .group
                    .terminate_with_foreground(tty._master.process_group_leader())?,
            }
        } else {
            false
        };
        for reader in self.readers.drain(..) {
            reader.abort();
        }
        let mut state = self.state.lock().unwrap();
        state.finish_log();
        state.script.remove();
        Ok(json!({"termination_requested": termination_requested, "exit_code": exit_code}))
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        if !self.readers.is_empty() {
            let _ = self.close();
        }
    }
}

fn read_pipe<R: AsyncRead + Unpin + Send + 'static>(
    mut reader: R,
    state: Arc<Mutex<State>>,
    id: u64,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        let mut buffer = [0u8; 8192];
        loop {
            match reader.read(&mut buffer).await {
                Ok(0) => break,
                Ok(count) => State::push(&state, id, &buffer[..count]),
                Err(_) => break,
            }
        }
        State::reader_closed(&state, id);
    })
}

fn has_parent_dir(path: &Path) -> bool {
    path.components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
}

fn is_existing_dir(path: &Path) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        let abs = std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf());
        let raw = abs.to_string_lossy();
        if abs.as_os_str().encode_wide().count() >= 248 || raw.starts_with(r"\\?\") {
            extended_windows_path(&abs).is_dir()
        } else {
            abs.is_dir()
        }
    }
    #[cfg(unix)]
    {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        if !path.is_dir() {
            return false;
        }
        let Ok(cpath) = CString::new(path.as_os_str().as_bytes()) else {
            return false;
        };
        // `cd` requires directory search/execute permission (`X_OK`), not only stat visibility.
        unsafe { libc::access(cpath.as_ptr(), libc::X_OK) == 0 }
    }
}

#[cfg(windows)]
#[derive(Serialize, Deserialize)]
struct Utf8DirectSpec {
    shell: PathBuf,
    cmd: String,
    orig_cwd: PathBuf,
    direct_cwd: PathBuf,
    resolved: PathBuf,
    env: HashMap<String, Option<String>>,
    discard_stderr: bool,
    normalize_exit_code: bool,
}

#[cfg(windows)]
fn finish_pipe_session(
    mut child: tokio::process::Child,
    job: Arc<win::JobObject>,
    id: u64,
    discard_stderr: bool,
    normalize_exit_code: bool,
    script: ScriptFile,
    log: &mut Option<File>,
) -> Result<Session> {
    let state = Arc::new(Mutex::new(State {
        script,
        pending: output::Output::new(true),
        log: log.take(),
        readers: if discard_stderr { 1 } else { 2 },
        ..State::default()
    }));
    let stdout = child.stdout.take().context("missing stdout")?;
    let mut readers = vec![read_pipe(stdout, Arc::clone(&state), id)];
    if !discard_stderr {
        let stderr = child.stderr.take().context("missing stderr")?;
        readers.push(read_pipe(stderr, Arc::clone(&state), id));
    }
    let wait_state = Arc::clone(&state);
    let wait_job = Arc::clone(&job);
    tokio::spawn(async move {
        let result = async {
            let status = child.wait().await?;
            wait_job.preserve_descendants()?;
            let mut code = status.code().unwrap_or(-1);
            if normalize_exit_code && code != 0 {
                code = 1;
            }
            Ok(code)
        }
        .await;
        State::exited(&wait_state, id, result);
    });
    Ok(Session {
        state,
        backend: Backend::Pipe(job),
        readers,
    })
}

fn spawn_pipe_session(
    mut command: tokio::process::Command,
    id: u64,
    discard_stderr: bool,
    normalize_exit_code: bool,
    script: ScriptFile,
    log: &mut Option<File>,
) -> std::result::Result<Session, anyhow::Error> {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(if discard_stderr {
            Stdio::null()
        } else {
            Stdio::piped()
        });
    #[cfg(windows)]
    {
        let job = Arc::new(win::JobObject::create()?);
        // Unlike post-spawn assignment, suspended launch cannot miss a child
        // created immediately by the target. Failure is explicit, never uncontained.
        let child = job.spawn_contained(&mut command)?;
        finish_pipe_session(
            child,
            job,
            id,
            discard_stderr,
            normalize_exit_code,
            script,
            log,
        )
    }
    #[cfg(unix)]
    {
        let (mut child, job) = unix::ProcessGroup::spawn_contained(&mut command)?;
        let job = Arc::new(job);
        let state = Arc::new(Mutex::new(State {
            script,
            pending: output::Output::new(true),
            log: log.take(),
            readers: if discard_stderr { 1 } else { 2 },
            ..State::default()
        }));
        let stdout = child.stdout.take().context("missing stdout")?;
        let mut readers = vec![read_pipe(stdout, Arc::clone(&state), id)];
        if !discard_stderr {
            let stderr = child.stderr.take().context("missing stderr")?;
            readers.push(read_pipe(stderr, Arc::clone(&state), id));
        }
        let wait_state = Arc::clone(&state);
        let wait_job = Arc::clone(&job);
        tokio::spawn(async move {
            let result = async {
                let status = child.wait().await?;
                wait_job.preserve_descendants()?;
                let mut code = unix::exit_code(status);
                if normalize_exit_code && code != 0 {
                    code = 1;
                }
                Ok(code)
            }
            .await;
            State::exited(&wait_state, id, result);
        });
        Ok(Session {
            state,
            backend: Backend::Pipe(job),
            readers,
        })
    }
}

fn try_spawn_direct(
    shell: &Path,
    cmd: &str,
    orig_cwd: &Path,
    spec: &direct::DirectExec,
    id: u64,
    log: &mut Option<File>,
) -> Result<Option<Session>> {
    #[cfg(not(windows))]
    let _ = (shell, cmd, orig_cwd);
    if spec.program.is_empty()
        || spec.program.contains('\0')
        || spec.args.iter().any(|a| a.contains('\0'))
        || has_parent_dir(&spec.cwd)
        || spec.locations.iter().any(|p| has_parent_dir(p))
        || spec.oldpwd.as_deref().is_some_and(has_parent_dir)
    {
        return Ok(None);
    }
    for (k, v) in &spec.env {
        if k.is_empty() || k.contains('=') || k.contains('\0') {
            return Ok(None);
        }
        if v.as_deref().is_some_and(|s| s.contains('\0')) {
            return Ok(None);
        }
        #[cfg(windows)]
        {
            let low = k.to_ascii_lowercase();
            if matches!(
                low.as_str(),
                "path"
                    | "pathext"
                    | "systemroot"
                    | "comspec"
                    | "windir"
                    | "home"
                    | "userprofile"
                    | "psmodulepath"
                    | "tmp"
                    | "temp"
                    | "appdata"
                    | "localappdata"
            ) || low.starts_with("pi_prime_")
            {
                return Ok(None);
            }
        }
        #[cfg(unix)]
        if matches!(
            k.as_str(),
            "UID"
                | "EUID"
                | "PPID"
                | "GROUPS"
                | "OPTIND"
                | "OPTARG"
                | "RANDOM"
                | "SRANDOM"
                | "SECONDS"
                | "LINENO"
                | "EPOCHSECONDS"
                | "EPOCHREALTIME"
                | "DIRSTACK"
                | "FUNCNAME"
                | "PIPESTATUS"
                | "HISTCMD"
                | "HISTFILESIZE"
                | "HISTSIZE"
                | "HISTCONTROL"
                | "HISTIGNORE"
                | "HISTTIMEFORMAT"
                | "MAILCHECK"
                | "TMOUT"
                | "LINES"
                | "COLUMNS"
                | "COMPREPLY"
                | "MAPFILE"
                | "COPROC"
                | "BASHPID"
                | "BASHOPTS"
                | "SHELLOPTS"
                | "BASH_VERSINFO"
                | "PATH"
                | "BASH_ENV"
                | "CDPATH"
                | "EXECIGNORE"
                | "IFS"
                | "ENV"
                | "HOME"
                | "PWD"
                | "OLDPWD"
                | "SHLVL"
                | "GLOBIGNORE"
                | "FIGNORE"
                | "HISTFILE"
                | "TMPDIR"
                | "POSIXLY_CORRECT"
                | "PROMPT_COMMAND"
                | "HOSTFILE"
                | "INPUTRC"
                | "TIMEFORMAT"
                | "IGNOREEOF"
                | "FUNCNEST"
                | "CHILD_MAX"
                | "_"
        ) || k.starts_with("BASH_")
            || k.starts_with("COMP_")
            || k.starts_with("READLINE_")
            || k.starts_with("LD_")
            || k.starts_with("DYLD_")
            || k.starts_with("PI_PRIME_")
        {
            return Ok(None);
        }
    }

    // Run directory and PATH metadata resolution off the bridge loop with a tight wall-clock cap
    // so a stalled network mount can never stall concurrent poll/Ctrl+C/close requests.
    let probe_locations = spec.locations.clone();
    let probe_cwd = spec.cwd.clone();
    let probe_program = spec.program.clone();
    let Some(Some((direct_cwd, resolved))) =
        direct::run_bounded_probe(std::time::Duration::from_millis(50), move || {
            for loc in &probe_locations {
                if !is_existing_dir(loc) {
                    return None;
                }
            }
            #[cfg(windows)]
            let Ok(direct_cwd) = resolve_windows_cwd(&probe_cwd) else {
                return None;
            };
            #[cfg(not(windows))]
            let direct_cwd = {
                if !is_existing_dir(&probe_cwd) {
                    return None;
                }
                probe_cwd
            };
            let resolved = direct::resolve_direct_program(&probe_program, &direct_cwd)?;
            Some((direct_cwd, resolved))
        })
    else {
        return Ok(None);
    };

    #[cfg(windows)]
    if !direct::windows_oem_is_utf8() {
        // Non-UTF-8 Windows locale: launch asynchronously via `--utf8-direct-exec` so the shim
        // switches its new console to CP 65001 first, attempts direct launch once, and falls back
        // to PowerShell in-process ONLY if CreateProcessW failed before starting the target.
        // Zero handshake wait on the bridge thread and zero double-execution risk.
        let meta = Utf8DirectSpec {
            shell: shell.to_path_buf(),
            cmd: cmd.to_string(),
            orig_cwd: orig_cwd.to_path_buf(),
            direct_cwd: direct_cwd.clone(),
            resolved,
            env: spec.env.clone(),
            discard_stderr: spec.discard_stderr,
            normalize_exit_code: spec.normalize_exit_code,
        };
        let Ok(meta_json) = serde_json::to_string(&meta) else {
            return Ok(None);
        };
        let estimated_units: usize = meta_json.encode_utf16().count()
            + spec
                .args
                .iter()
                .map(|a| a.encode_utf16().count() + 3)
                .sum::<usize>();
        if estimated_units > 20_000 {
            return Ok(None);
        }
        let mut command = tokio::process::Command::new(
            std::env::current_exe().context("missing current executable path")?,
        );
        command
            .arg("--utf8-direct-exec")
            .arg(&meta_json)
            .args(&spec.args)
            .current_dir(orig_cwd)
            .env("TERM", "dumb")
            .env("NO_COLOR", "1")
            .env("PAGER", "cat")
            .env("GIT_PAGER", "cat");
        return spawn_pipe_session(command, id, false, false, ScriptFile::default(), log).map(Some);
    }

    let mut command = tokio::process::Command::new(&resolved);
    command.args(&spec.args);
    #[cfg(unix)]
    {
        command.env_remove("BASH_ENV");
        command.env("PWD", &direct_cwd);
        if let Some(oldpwd) = &spec.oldpwd {
            command.env("OLDPWD", oldpwd);
        }
    }

    command
        .current_dir(&direct_cwd)
        .env("TERM", "dumb")
        .env("NO_COLOR", "1")
        .env("PAGER", "cat")
        .env("GIT_PAGER", "cat");
    for (k, v) in &spec.env {
        match v {
            Some(val) => {
                command.env(k, val);
            }
            None => {
                command.env_remove(k);
            }
        }
    }

    match spawn_pipe_session(
        command,
        id,
        spec.discard_stderr,
        spec.normalize_exit_code,
        ScriptFile::default(),
        log,
    ) {
        Ok(session) => Ok(Some(session)),
        Err(err) => {
            if err
                .downcast_ref::<std::io::Error>()
                .is_some_and(direct::is_fallback_spawn_error)
            {
                Ok(None)
            } else {
                Err(err)
            }
        }
    }
}

fn spawn(
    shell: &Path,
    log_dir: &Path,
    id: u64,
    cmd: &str,
    cwd: &Path,
    tty: bool,
    direct: Option<&direct::DirectExec>,
) -> Result<Session> {
    #[cfg(windows)]
    let spawn_cwd = resolve_windows_cwd(cwd)?;
    #[cfg(not(windows))]
    let spawn_cwd = {
        anyhow::ensure!(
            cwd.is_dir(),
            "workdir is not a directory: {}",
            cwd.display()
        );
        cwd.to_path_buf()
    };
    let mut log = Some(File::create(log_dir.join(format!("{id}.log")))?);
    if !tty
        && cmd.len() <= SCRIPT_THRESHOLD
        && let Some(spec) = direct
        && let Some(session) = try_spawn_direct(shell, cmd, &spawn_cwd, spec, id, &mut log)?
    {
        return Ok(session);
    }
    let (args, script) = shell_args(log_dir, id, cmd, tty)?;
    if tty {
        let state = Arc::new(Mutex::new(State {
            script,
            pending: output::Output::new(false),
            log: log.take(),
            readers: 1,
            ..State::default()
        }));
        #[cfg(windows)]
        anyhow::ensure!(win::conpty_supported(), "Windows ConPTY is unavailable");
        let size = PtySize {
            rows: 30,
            cols: 120,
            pixel_width: 0,
            pixel_height: 0,
        };
        #[cfg(windows)]
        let pair = win::ConPtySystem::default().openpty(size)?;
        #[cfg(unix)]
        let pair = portable_pty::native_pty_system().openpty(size)?;
        let mut command = CommandBuilder::new(
            #[cfg(windows)]
            std::env::current_exe().context("missing current executable path")?,
            #[cfg(unix)]
            shell,
        );
        #[cfg(windows)]
        {
            command.arg("--conpty-utf8-exec");
            command.arg(shell);
        }
        #[cfg(unix)]
        command.env_remove("BASH_ENV");
        command.args(&args);
        command.cwd(&spawn_cwd);
        command.env("TERM", "dumb");
        command.env("NO_COLOR", "1");
        command.env("PAGER", "cat");
        command.env("GIT_PAGER", "cat");
        let mut child = pair.slave.spawn_command(command)?;
        #[cfg(windows)]
        let job = {
            let child: &dyn portable_pty::Child = child.as_ref();
            let conpty = child
                .downcast_ref::<win::WinChild>()
                .context("unexpected ConPTY child")?;
            Arc::clone(&conpty.job)
        };
        #[cfg(unix)]
        let group = Arc::new(unix::ProcessGroup::new(
            child.process_id().context("missing PTY child pid")?,
        )?);
        let (writer_tx, rx) = mpsc::channel(128);
        let mut stdin = StdinWriter {
            rx,
            state: Arc::clone(&state),
            id,
        };
        #[cfg(windows)]
        let (reader, writer_task) = {
            let mut reader = pair.master.try_clone_reader()?;
            let mut writer = pair.master.take_writer()?;
            let writer_task = tokio::task::spawn_blocking(move || {
                let mut normalizer = windows_input::WindowsTtyInputNormalizer::default();
                while let Some(bytes) = stdin.rx.blocking_recv() {
                    for chunk in bytes.chunks(1024) {
                        if writer.write_all(&normalizer.normalize(chunk)).is_err()
                            || writer.flush().is_err()
                        {
                            return;
                        }
                        stdin.written(chunk.len());
                    }
                }
            });
            let reader_state = Arc::clone(&state);
            let reader = tokio::task::spawn_blocking(move || {
                let mut buffer = [0u8; 8192];
                loop {
                    match reader.read(&mut buffer) {
                        Ok(0) => break,
                        Ok(count) => State::push(&reader_state, id, &buffer[..count]),
                        Err(_) => break,
                    }
                }
                State::reader_closed(&reader_state, id);
            });
            (reader, writer_task)
        };
        #[cfg(unix)]
        let (reader, writer_task) = {
            use std::os::fd::BorrowedFd;
            use tokio::io::AsyncWriteExt;
            use tokio::process::{ChildStdin, ChildStdout};
            // Both duplicates share O_NONBLOCK. Let Tokio drive both directions so
            // close can cancel them even while a descendant holds the slave open.
            let raw = pair.master.as_raw_fd().context("missing PTY master fd")?;
            let fd = unsafe { BorrowedFd::borrow_raw(raw) }; // pair.master owns it
            let reader = ChildStdout::from_std(fd.try_clone_to_owned()?.into())?;
            let mut writer = ChildStdin::from_std(fd.try_clone_to_owned()?.into())?;
            let writer_task = tokio::spawn(async move {
                while let Some(bytes) = stdin.rx.recv().await {
                    for chunk in bytes.chunks(4096) {
                        if writer.write_all(chunk).await.is_err() {
                            return;
                        }
                        stdin.written(chunk.len());
                    }
                }
            });
            (read_pipe(reader, Arc::clone(&state), id), writer_task)
        };
        drop(pair.slave);
        let wait_state = Arc::clone(&state);
        #[cfg(unix)]
        let wait_group = Arc::clone(&group);
        tokio::task::spawn_blocking(move || {
            #[cfg(windows)]
            let result = child
                .wait()
                .map(|status| status.exit_code() as i32)
                .map_err(Into::into);
            #[cfg(unix)]
            let result = (|| -> Result<i32> {
                let code = unix::wait_tty(child.as_mut())?;
                wait_group.preserve_descendants()?;
                Ok(code)
            })();
            State::exited(&wait_state, id, result);
        });
        Ok(Session {
            state,
            backend: Backend::Tty(Tty {
                _master: pair.master,
                writer: writer_tx,
                #[cfg(windows)]
                job,
                #[cfg(unix)]
                group,
            }),
            readers: vec![reader, writer_task],
        })
    } else {
        #[cfg(windows)]
        let mut command = if direct::windows_oem_is_utf8() {
            tokio::process::Command::new(shell)
        } else {
            let mut command = tokio::process::Command::new(
                std::env::current_exe().context("missing current executable path")?,
            );
            command.arg("--conpty-utf8-exec").arg(shell);
            command
        };
        #[cfg(unix)]
        let mut command = {
            let mut command = tokio::process::Command::new(shell);
            command.env_remove("BASH_ENV");
            command
        };
        command
            .args(&args)
            .current_dir(&spawn_cwd)
            .env("TERM", "dumb")
            .env("NO_COLOR", "1")
            .env("PAGER", "cat")
            .env("GIT_PAGER", "cat");
        spawn_pipe_session(command, id, false, false, script, &mut log)
    }
}

#[derive(Deserialize)]
struct Request {
    id: u64,
    #[serde(flatten)]
    operation: Operation,
}

fn request_id(line: &str) -> Option<u64> {
    // Read top-level fields only up to id. The remainder may be malformed.
    let mut fields = line.trim_start().strip_prefix('{')?;
    loop {
        let mut keys = Deserializer::from_str(fields).into_iter::<String>();
        let key = keys.next()?.ok()?;
        let value = fields[keys.byte_offset()..]
            .trim_start()
            .strip_prefix(':')?;
        if key == "id" {
            return Deserializer::from_str(value)
                .into_iter::<u64>()
                .next()?
                .ok();
        }
        let mut ignored = Deserializer::from_str(value).into_iter::<IgnoredAny>();
        ignored.next()?.ok()?;
        fields = value[ignored.byte_offset()..]
            .trim_start()
            .strip_prefix(',')?;
    }
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum Operation {
    Spawn {
        session_id: u64,
        cmd: String,
        cwd: PathBuf,
        tty: bool,
        #[serde(default)]
        direct: Option<Box<direct::DirectExec>>,
    },
    Write {
        session_id: u64,
        chars: String,
    },
    Poll {
        session_id: u64,
    },
    Close {
        session_id: u64,
    },
}

#[cfg(windows)]
#[link(name = "kernel32")]
unsafe extern "system" {
    fn SetConsoleCtrlHandler(
        handler: Option<unsafe extern "system" fn(u32) -> i32>,
        add: i32,
    ) -> i32;
}

#[cfg(windows)]
unsafe extern "system" fn ignore_console_interrupt(ctrl_type: u32) -> i32 {
    if ctrl_type == winapi::um::wincon::CTRL_C_EVENT
        || ctrl_type == winapi::um::wincon::CTRL_BREAK_EVENT
    {
        1
    } else {
        0
    }
}

#[cfg(windows)]
fn clear_std_handle_inherit() -> Result<()> {
    for stream in [
        winapi::um::winbase::STD_INPUT_HANDLE,
        winapi::um::winbase::STD_OUTPUT_HANDLE,
        winapi::um::winbase::STD_ERROR_HANDLE,
    ] {
        let handle = unsafe { winapi::um::processenv::GetStdHandle(stream) };
        if handle.is_null() || handle == winapi::um::handleapi::INVALID_HANDLE_VALUE {
            continue;
        }
        if unsafe {
            winapi::um::handleapi::SetHandleInformation(
                handle,
                winapi::um::winbase::HANDLE_FLAG_INHERIT,
                0,
            )
        } == 0
        {
            return Err(std::io::Error::last_os_error().into());
        }
    }
    Ok(())
}

#[cfg(windows)]
fn run_conpty_utf8_exec(shell: &OsStr, args: &[OsString]) -> ! {
    const CP_UTF8: u32 = 65001;
    // Both ConPTY and CREATE_NO_WINDOW consoles initialize their code page from the host system
    // OEMCP (e.g. 437 on English Windows, 936 on Chinese Windows). Switch the attached console
    // to UTF-8 before launching pwsh so native tools and Console encodings stay UTF-8 without
    // touching script line numbers.
    // A custom handler (unlike NULL, TRUE) is not inherited by pwsh or interactive children.
    // Also clear inheritability on this shim's own stdio handles before Rust duplicates them for
    // the child: otherwise the original handles leak as extra inheritable duplicates into
    // detached grandchildren and keep the parent's output pipes open past exit.
    unsafe {
        winapi::um::wincon::SetConsoleCP(CP_UTF8);
        winapi::um::wincon::SetConsoleOutputCP(CP_UTF8);
        SetConsoleCtrlHandler(Some(ignore_console_interrupt), 1);
    }
    let _ = clear_std_handle_inherit();
    match std::process::Command::new(shell).args(args).status() {
        Ok(status) => std::process::exit(status.code().unwrap_or(1)),
        Err(error) => {
            let _ = writeln!(std::io::stderr(), "Failed to launch shell: {error}");
            std::process::exit(1);
        }
    }
}

#[cfg(windows)]
fn run_utf8_direct_exec(meta_json: &OsStr, direct_args: &[OsString]) -> ! {
    const CP_UTF8: u32 = 65001;
    unsafe {
        winapi::um::wincon::SetConsoleCP(CP_UTF8);
        winapi::um::wincon::SetConsoleOutputCP(CP_UTF8);
        SetConsoleCtrlHandler(Some(ignore_console_interrupt), 1);
    }
    let _ = clear_std_handle_inherit();
    let Some(meta_str) = meta_json.to_str() else {
        let _ = writeln!(std::io::stderr(), "Invalid direct-exec metadata encoding");
        std::process::exit(1);
    };
    let meta: Utf8DirectSpec = match serde_json::from_str(meta_str) {
        Ok(m) => m,
        Err(error) => {
            let _ = writeln!(std::io::stderr(), "Invalid direct-exec metadata: {error}");
            std::process::exit(1);
        }
    };
    let mut target = std::process::Command::new(&meta.resolved);
    target.args(direct_args).current_dir(&meta.direct_cwd);
    if meta.discard_stderr {
        target.stderr(Stdio::null());
    }
    for (k, v) in &meta.env {
        match v {
            Some(val) => {
                target.env(k, val);
            }
            None => {
                target.env_remove(k);
            }
        }
    }
    match target.status() {
        Ok(status) => {
            let mut code = status.code().unwrap_or(1);
            if meta.normalize_exit_code && code != 0 {
                code = 1;
            }
            std::process::exit(code);
        }
        Err(_) => {
            // Target never started: fall back to PowerShell in-process with the shim's
            // unmodified original cwd, environment, and inherited stdout/stderr.
            let mut fallback = std::process::Command::new(&meta.shell);
            fallback
                .args([
                    "-NoLogo",
                    "-NoProfile",
                    "-NonInteractive",
                    "-Command",
                    &meta.cmd,
                ])
                .current_dir(&meta.orig_cwd);
            match fallback.status() {
                Ok(status) => std::process::exit(status.code().unwrap_or(1)),
                Err(error) => {
                    let _ = writeln!(std::io::stderr(), "Failed to launch shell: {error}");
                    std::process::exit(1);
                }
            }
        }
    }
}

fn main() -> Result<()> {
    let raw_args: Vec<OsString> = std::env::args_os().collect();
    match raw_args.get(1).and_then(|arg| arg.to_str()) {
        #[cfg(windows)]
        Some("--conpty-utf8-exec") => {
            let shell = raw_args.get(2).context("missing shell executable")?;
            run_conpty_utf8_exec(shell, &raw_args[3..]);
        }
        #[cfg(windows)]
        Some("--utf8-direct-exec") => {
            let meta_json = raw_args.get(2).context("missing direct-exec metadata")?;
            run_utf8_direct_exec(meta_json, &raw_args[3..]);
        }
        Some("--fs-bridge") => {
            #[cfg(windows)]
            clear_std_handle_inherit()?;
            return fs::run_bridge();
        }
        Some("--du") => return fs::run_du_cli(&raw_args[2..]),
        Some("--service-status") if raw_args.len() == 2 => {
            println!("{}", fs::service_status());
            return Ok(());
        }
        Some(
            mode @ ("--install-service"
            | "--ensure-service"
            | "--uninstall-service"
            | "--fs-service"
            | "--service-status"),
        ) => {
            #[cfg(windows)]
            return fs::win_service::run(mode, &raw_args[2..]);
            #[cfg(not(windows))]
            bail!("{mode} is only supported on Windows");
        }
        _ => {}
    }
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()?;
    let result = runtime.block_on(bridge_main());
    // Release any Windows blocking pipe readers that a preserved detached descendant still holds
    // open so bridge shutdown does not stall waiting for background jobs.
    runtime.shutdown_background();
    result
}

async fn bridge_main() -> Result<()> {
    let shell = PathBuf::from(std::env::args_os().nth(1).context("missing shell path")?);
    let log_dir = PathBuf::from(
        std::env::args_os()
            .nth(2)
            .context("missing output directory")?,
    );
    anyhow::ensure!(
        shell.is_absolute() && shell.is_file(),
        "invalid shell executable"
    );
    // CreateProcess used for pipe commands inherits handles. The bridge's own
    // stdio must never reach pwsh or its background descendants: otherwise they
    // can keep the JSON channel open after this helper exits.
    #[cfg(windows)]
    clear_std_handle_inherit()?;
    let mut sessions = HashMap::<u64, Session>::new();
    emit(json!({"event": "ready"}));
    for line in std::io::stdin().lock().lines() {
        let line = line?;
        let request = match serde_json::from_str::<Request>(&line) {
            Ok(request) => request,
            Err(error) => {
                let error = error.to_string();
                if let Some(id) = request_id(&line) {
                    emit(json!({"id": id, "error": bounded(&error, MAX_ERROR_CHARS)}));
                } else {
                    let message = format!("Invalid terminal request: {error}");
                    let _ = writeln!(std::io::stderr(), "{}", bounded(&message, MAX_ERROR_CHARS));
                }
                continue;
            }
        };
        let result: Result<Value> = (|| match request.operation {
            Operation::Spawn {
                session_id: id,
                cmd,
                cwd,
                tty,
                direct,
            } => {
                let session = spawn(&shell, &log_dir, id, &cmd, &cwd, tty, direct.as_deref())?;
                sessions.insert(id, session);
                Ok(Value::Null)
            }
            Operation::Write { session_id, chars } => sessions
                .get_mut(&session_id)
                .context("unknown session_id")?
                .write(&chars)
                .map(Value::Bool),
            Operation::Poll { session_id } => Ok(sessions
                .get(&session_id)
                .context("unknown session_id")?
                .poll()),
            Operation::Close { session_id } => {
                if let Some(session) = sessions.get_mut(&session_id) {
                    let outcome = session.close()?;
                    sessions.remove(&session_id);
                    return Ok(outcome);
                }
                Ok(Value::Null)
            }
        })();
        match result {
            Ok(value) => emit(json!({"id": request.id, "result": value})),
            Err(error) => emit(
                json!({"id": request.id, "error": bounded(&format!("{error:#}"), MAX_ERROR_CHARS)}),
            ),
        }
    }
    for session in sessions.values_mut() {
        let _ = session.close();
    }
    drop(sessions);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn error_bound_counts_unicode_characters() {
        let short = "中😀".repeat(MAX_ERROR_CHARS / 2);
        assert_eq!(bounded(&short, MAX_ERROR_CHARS), short);
        let long = format!("HEAD{short}TAIL");
        let preview = bounded(&long, MAX_ERROR_CHARS);
        assert_eq!(preview.chars().count(), MAX_ERROR_CHARS);
        assert!(
            preview.starts_with("HEAD") && preview.contains("...") && preview.ends_with("TAIL")
        );
    }

    #[tokio::test]
    async fn only_oversized_commands_create_a_session_script() -> Result<()> {
        let dir = std::env::temp_dir().join(format!("pi-prime-script-'中’-{}", std::process::id()));
        let mut cmd = "😀".repeat(SCRIPT_THRESHOLD / 4);
        let (args, script) = shell_args(&dir, 1, &cmd, false)?;
        assert!(script.0.is_none());
        assert_eq!(args.last(), Some(&OsString::from(&cmd)));

        std::fs::create_dir(&dir)?;
        cmd.push('x');
        let (args, script) = shell_args(&dir, 1, &cmd, false)?;
        let path = dir.join(if cfg!(windows) { "1.ps1" } else { "1.sh" });
        assert_eq!(std::fs::read_to_string(&path)?, cmd);
        assert!(!args.contains(&OsString::from(&cmd)));
        #[cfg(windows)]
        assert!(args.last().unwrap().to_string_lossy().contains("''中'’"));
        drop(script);
        assert!(!path.exists());

        for tty in [false, true] {
            assert!(spawn(Path::new("invalid\0shell"), &dir, 1, &cmd, &dir, tty, None).is_err());
            assert!(!path.exists(), "failed spawn retained the script");
        }
        std::fs::remove_file(dir.join("1.log"))?;
        std::fs::remove_dir(dir)?;
        Ok(())
    }

    #[test]
    fn tty_stdin_counts_accepted_bytes_until_written_or_discarded() -> Result<()> {
        let (writer, rx) = mpsc::channel(1);
        let mut session = Session {
            backend: Backend::Tty(Tty {
                _master: portable_pty::native_pty_system()
                    .openpty(PtySize::default())?
                    .master,
                writer,
                #[cfg(windows)]
                job: Arc::new(win::JobObject::create()?),
                #[cfg(unix)]
                group: Arc::new(unix::ProcessGroup::new(i32::MAX as u32)?),
            }),
            state: Arc::default(),
            readers: vec![],
        };
        let mut stdin = StdinWriter {
            rx,
            state: Arc::clone(&session.state),
            id: 1,
        };
        session.write("中😀\r\n")?;
        assert!(session.write("queue full").is_err());
        assert_eq!(session.poll()["pending_stdin_bytes"], 9);
        assert_eq!(stdin.rx.try_recv()?, "中😀\r\n".as_bytes());
        stdin.written(7);
        session.write("x")?;
        assert_eq!(session.poll()["pending_stdin_bytes"], 3);
        stdin.written(2);
        stdin.rx.try_recv()?;
        stdin.written(1);
        assert_eq!(session.poll()["pending_stdin_bytes"], 0);
        session.write("discard")?;
        drop(stdin);
        assert!(session.write("closed").is_err());
        assert_eq!(session.poll()["pending_stdin_bytes"], 0);
        Ok(())
    }

    #[test]
    fn recover_top_level_id_from_invalid_requests() {
        assert_eq!(request_id(r#"{"chars":"\ud800","id":7}"#), Some(7));
        assert_eq!(request_id(r#"{"nested":{"id":9},"id":8,"op":"#), Some(8));
        assert_eq!(request_id(r#"{"nested":{"id":9}}"#), None);
        assert_eq!(request_id("[42]"), None);
    }

    #[test]
    fn preserved_tree_rejects_termination_before_exit_code_is_published() -> Result<()> {
        #[cfg(windows)]
        let tree = Arc::new(win::JobObject::create()?);
        #[cfg(unix)]
        let tree = Arc::new(unix::ProcessGroup::new(i32::MAX as u32)?);
        tree.preserve_descendants()?;
        let mut session = Session {
            state: Arc::new(Mutex::new(State::default())),
            backend: Backend::Pipe(tree.clone()),
            readers: vec![],
        };
        assert!(!session.write("\u{3}")?);
        assert_eq!(session.close()?["termination_requested"], false);

        let pair = portable_pty::native_pty_system().openpty(PtySize::default())?;
        session.backend = Backend::Tty(Tty {
            _master: pair.master,
            writer: mpsc::channel(1).0,
            #[cfg(windows)]
            job: tree,
            #[cfg(unix)]
            group: tree,
        });
        assert_eq!(session.close()?["termination_requested"], false);
        Ok(())
    }

    #[test]
    fn log_truncation_preserves_utf8_boundaries() -> Result<()> {
        let unit = "🚀中a\n";
        assert_eq!(unit.len(), 9);
        for rem in 0..=8usize {
            assert!(
                std::str::from_utf8(&unit.as_bytes()[..utf8_floor_boundary(unit.as_bytes(), rem)])
                    .is_ok()
            );
        }
        assert_eq!(utf8_floor_boundary(unit.as_bytes(), 1), 0);
        assert_eq!(utf8_floor_boundary(unit.as_bytes(), 3), 0);
        assert_eq!(utf8_floor_boundary(unit.as_bytes(), 4), 4);
        assert_eq!(utf8_floor_boundary(unit.as_bytes(), 6), 4);
        assert_eq!(utf8_floor_boundary(unit.as_bytes(), 7), 7);

        // Simulate writing right up to MAX_LOG_BYTES with a cross-chunk split emoji at the boundary.
        let path =
            std::env::temp_dir().join(format!("pi-prime-utf8-cap-{}.log", std::process::id()));
        let mut state = State {
            log: Some(File::create(&path)?),
            log_bytes: MAX_LOG_BYTES - 10, // 10 bytes left -> 1 complete unit (9) + 1 byte into next 🚀
            ..State::default()
        };
        state.write_log_chunk(unit.as_bytes());
        assert!(!state.log_truncated);
        state.write_log_chunk(&unit.as_bytes()[..2]);
        state.write_log_chunk(&unit.as_bytes()[2..]);
        state.finish_log();
        drop(state.log.take());
        assert!(state.log_truncated);
        let raw = std::fs::read(&path)?;
        let _ = std::fs::remove_file(&path);
        assert_eq!(std::str::from_utf8(&raw)?, unit);

        // Explicit close (finish_log) must flush a received trailing byte when not truncated,
        // and block any subsequent late reader writes.
        let close_path =
            std::env::temp_dir().join(format!("pi-prime-utf8-close-{}.log", std::process::id()));
        let mut closing = State {
            log: Some(File::create(&close_path)?),
            log_bytes: MAX_LOG_BYTES - 1,
            ..State::default()
        };
        closing.write_log_chunk(&[0xF0]);
        closing.finish_log();
        closing.write_log_chunk(b"late");
        drop(closing.log.take());
        assert!(!closing.log_truncated);
        let closed_raw = std::fs::read(&close_path)?;
        let _ = std::fs::remove_file(&close_path);
        assert_eq!(closed_raw, vec![0xF0]);
        Ok(())
    }

    #[cfg(windows)]
    #[test]
    fn windows_long_cwd_resolves_short_path_and_preserves_volume_guid() -> Result<()> {
        assert_eq!(
            strip_verbatim_prefix(Path::new(r"\\?\C:\foo")),
            Some(PathBuf::from(r"C:\foo"))
        );
        assert_eq!(
            strip_verbatim_prefix(Path::new(r"\\?\UNC\srv\share\dir")),
            Some(PathBuf::from(r"\\srv\share\dir"))
        );
        assert_eq!(
            strip_verbatim_prefix(Path::new(
                r"\\?\Volume{01234567-89ab-cdef-0123-456789abcdef}\dir"
            )),
            None
        );

        let base = std::env::temp_dir().join(format!("pi-prime-longcwd-{}", std::process::id()));
        let mut deep = base.clone();
        for i in 0..8 {
            deep = deep.join(format!("segment_{i}_with_quote's_padding_0123456789"));
        }
        let ext = extended_windows_path(&deep);
        std::fs::create_dir_all(&ext)?;
        let res = (|| -> Result<()> {
            let spawn_cwd = resolve_windows_cwd(&deep)?;
            assert!(spawn_cwd.to_string_lossy().len() < 248);
            assert!(spawn_cwd.is_dir());
            assert!(!spawn_cwd.to_string_lossy().starts_with(r"\\?\"));
            Ok(())
        })();
        let _ = std::fs::remove_dir_all(&extended_windows_path(&base));
        res
    }
}
