mod direct;
mod fs;
mod output;
mod session;
#[cfg(unix)]
mod unix;
#[cfg(windows)]
mod win;
#[cfg(windows)]
mod windows_input;

use anyhow::{Context, Result, bail};
use serde::{Deserialize, de::IgnoredAny};
use serde_json::{Deserializer, Value, json};
#[cfg(windows)]
use session::Utf8DirectSpec;
use session::{Session, spawn};
use std::borrow::Cow;
use std::collections::HashMap;
#[cfg(windows)]
use std::ffi::OsStr;
use std::ffi::OsString;
use std::fs::File;
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;

pub(crate) const MAX_LOG_BYTES: usize = 16 * 1024 * 1024;
pub(crate) const MAX_ERROR_CHARS: usize = 2048;
pub(crate) const SCRIPT_THRESHOLD: usize = if cfg!(windows) { 8_192 } else { 64_000 };

pub(crate) fn bounded(text: &str, limit: usize) -> Cow<'_, str> {
    if text.chars().nth(limit).is_none() {
        return Cow::Borrowed(text);
    }
    let keep = limit - 3;
    let head = text.char_indices().nth(keep.div_ceil(2)).unwrap().0;
    let tail = text.char_indices().rev().nth(keep / 2 - 1).unwrap().0;
    format!("{}...{}", &text[..head], &text[tail..]).into()
}

pub(crate) fn emit(value: Value) {
    let mut stdout = std::io::stdout().lock();
    let _ = writeln!(stdout, "{value}");
}

pub(crate) fn wake(id: u64) {
    emit(json!({"event": "output", "session_id": id}));
}

#[derive(Default)]
pub(crate) struct ScriptFile(pub(crate) Option<PathBuf>);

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

pub(crate) fn utf8_floor_boundary(bytes: &[u8], limit: usize) -> usize {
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
pub(crate) fn extended_windows_path(path: &Path) -> PathBuf {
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
pub(crate) fn resolve_windows_cwd(cwd: &Path) -> Result<PathBuf> {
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

pub(crate) fn shell_args(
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
        Some("--service-status") => {
            anyhow::ensure!(
                raw_args.len() == 2,
                "Unexpected argument for --service-status"
            );
            println!("{}", fs::service_status());
            return Ok(());
        }
        Some(
            mode @ ("--install-service"
            | "--ensure-service"
            | "--uninstall-service"
            | "--fs-service"),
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
    use super::session::*;
    use super::*;
    use portable_pty::PtySize;
    use std::sync::{Arc, Mutex};
    use tokio::sync::mpsc;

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
