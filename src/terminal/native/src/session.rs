use crate::{
    MAX_ERROR_CHARS, MAX_LOG_BYTES, SCRIPT_THRESHOLD, ScriptFile, bounded, direct, emit, output,
    shell_args, utf8_floor_boundary, wake,
};
#[cfg(unix)]
use crate::unix;
#[cfg(windows)]
use crate::{extended_windows_path, resolve_windows_cwd, win, windows_input};
use anyhow::{Context, Result, bail};
use base64::{Engine, engine::general_purpose::STANDARD};
#[cfg(windows)]
use portable_pty::PtySystem;
use portable_pty::{CommandBuilder, MasterPty, PtySize};
#[cfg(windows)]
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::fs::File;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

#[derive(Default)]
pub(super) struct State {
    pub(super) pending: output::Output,
    pub(super) pending_stdin_bytes: usize,
    pub(super) script: ScriptFile,
    pub(super) log: Option<File>,
    pub(super) log_bytes: usize,
    pub(super) log_tail: Vec<u8>,
    pub(super) log_truncated: bool,
    pub(super) log_closed: bool,
    pub(super) exit_code: Option<i32>,
    pub(super) failure: Option<String>,
    pub(super) readers: usize,
}

impl State {
    pub(super) fn write_log_chunk(&mut self, bytes: &[u8]) {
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

    pub(super) fn finish_log(&mut self) {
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

    pub(super) fn push(state: &Arc<Mutex<Self>>, id: u64, bytes: &[u8]) {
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

    pub(super) fn reader_closed(state: &Arc<Mutex<Self>>, id: u64) {
        {
            let mut state = state.lock().unwrap();
            state.readers -= 1;
            if state.readers == 0 {
                state.finish_log();
            }
        }
        wake(id);
    }

    pub(super) fn exited(state: &Arc<Mutex<Self>>, id: u64, result: Result<i32>) {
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

pub(super) struct StdinWriter {
    pub(super) rx: mpsc::Receiver<Vec<u8>>,
    pub(super) state: Arc<Mutex<State>>,
    pub(super) id: u64,
}

impl StdinWriter {
    pub(super) fn written(&self, bytes: usize) {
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

pub(super) struct Tty {
    pub(super) _master: Box<dyn MasterPty + Send>,
    pub(super) writer: mpsc::Sender<Vec<u8>>,
    #[cfg(windows)]
    pub(super) job: Arc<win::JobObject>,
    #[cfg(unix)]
    pub(super) group: Arc<unix::ProcessGroup>,
}

pub(super) enum Backend {
    #[cfg(windows)]
    Pipe(Arc<win::JobObject>),
    #[cfg(unix)]
    Pipe(Arc<unix::ProcessGroup>),
    Tty(Tty),
}

pub(super) struct Session {
    pub(super) state: Arc<Mutex<State>>,
    pub(super) backend: Backend,
    pub(super) readers: Vec<JoinHandle<()>>,
}

impl Session {
    pub(super) fn write(&mut self, chars: &str) -> Result<bool> {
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

    pub(super) fn poll(&self) -> Value {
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

    pub(super) fn close(&mut self) -> Result<Value> {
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

pub(super) fn read_pipe<R: AsyncRead + Unpin + Send + 'static>(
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

pub(super) fn has_parent_dir(path: &Path) -> bool {
    path.components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
}

pub(super) fn is_existing_dir(path: &Path) -> bool {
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
pub(super) struct Utf8DirectSpec {
    pub(super) shell: PathBuf,
    pub(super) cmd: String,
    pub(super) orig_cwd: PathBuf,
    pub(super) direct_cwd: PathBuf,
    pub(super) resolved: PathBuf,
    pub(super) env: HashMap<String, Option<String>>,
    pub(super) discard_stderr: bool,
    pub(super) normalize_exit_code: bool,
}

#[cfg(windows)]
pub(super) fn finish_pipe_session(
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

pub(super) fn spawn_pipe_session(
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

pub(super) fn try_spawn_direct(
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

pub(super) fn spawn(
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
