//! Local SCM lifecycle and the read-only metadata pipe. The service dispatches
//! only volume graph queries. Filesystem fallback and content indexing run in the client.
use super::ntfs_mft::{self, MftTreeEntry, NtfsVolumeManager};
use super::ops::{Du, DuOptions};
use super::tree::{TreeQueryOptions, TreeQueryResult};
use super::{PIPE_NAME, check_cancel};
use anyhow::{Context, Result, anyhow, bail, ensure};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::cell::RefCell;
use std::ffi::{OsStr, OsString};
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, BufWriter, Read, Write};
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::{Component, Path, PathBuf, Prefix};
use std::ptr::{null, null_mut};
use std::sync::{
    Arc, Mutex, OnceLock, Weak,
    atomic::{AtomicBool, AtomicU64, Ordering},
    mpsc,
};
use std::time::{Duration, Instant};
use winapi::shared::{sddl::*, winerror::*};
use winapi::um::{
    fileapi::*, handleapi::INVALID_HANDLE_VALUE, ioapiset::*, minwinbase::*, namedpipeapi::*,
    processthreadsapi::*, securitybaseapi::*, shellapi::*, synchapi::*, winbase::*, winnt::*,
    winsvc::*, winuser::SW_HIDE,
};

const SERVICE: &str = "pi-prime-fs-svc";
const VERSION: &str = env!("CARGO_PKG_VERSION");
const CONNECT_MS: u32 = 50;
const REQUEST_LIMIT: u64 = 512 * 1024;

fn wide(s: impl AsRef<OsStr>) -> Vec<u16> {
    s.as_ref().encode_wide().chain([0]).collect()
}
// Only lifecycle commands need the Windows shell. Keep it off the startup
// path of the terminal, bridge and status probe.
type Execute = unsafe extern "system" fn(*mut SHELLEXECUTEINFOW) -> i32;
type Argv = unsafe extern "system" fn(*const u16, *mut i32) -> *mut *mut u16;
type Folder =
    unsafe extern "system" fn(winapi::shared::windef::HWND, i32, HANDLE, u32, *mut u16) -> i32;
struct Shell32 {
    execute: Execute,
    argv: Argv,
    folder: Folder,
}
fn shell32() -> io::Result<&'static Shell32> {
    use winapi::shared::minwindef::FARPROC;
    use winapi::um::libloaderapi::{
        FreeLibrary, GetProcAddress, LOAD_LIBRARY_SEARCH_SYSTEM32, LoadLibraryExW,
    };
    static API: OnceLock<std::result::Result<Shell32, i32>> = OnceLock::new();
    let api = API.get_or_init(|| unsafe {
        let module = LoadLibraryExW(
            wide("shell32.dll").as_ptr(),
            null_mut(),
            LOAD_LIBRARY_SEARCH_SYSTEM32,
        );
        if module.is_null() {
            return Err(io::Error::last_os_error()
                .raw_os_error()
                .unwrap_or(ERROR_MOD_NOT_FOUND as i32));
        }
        let get = |name: &std::ffi::CStr| {
            let addr = GetProcAddress(module, name.as_ptr());
            if addr.is_null() {
                Err(ERROR_PROC_NOT_FOUND as i32)
            } else {
                Ok(addr)
            }
        };
        // Keep the successful module reference alive as long as the function pointers.
        let result = (|| {
            Ok(Shell32 {
                execute: std::mem::transmute::<FARPROC, Execute>(get(c"ShellExecuteExW")?),
                argv: std::mem::transmute::<FARPROC, Argv>(get(c"CommandLineToArgvW")?),
                folder: std::mem::transmute::<FARPROC, Folder>(get(c"SHGetFolderPathW")?),
            })
        })();
        if result.is_err() {
            FreeLibrary(module);
        }
        result
    });
    api.as_ref()
        .map_err(|code| io::Error::from_raw_os_error(*code))
}
fn ok(value: i32) -> io::Result<()> {
    if value == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}
fn owned(raw: HANDLE) -> io::Result<OwnedHandle> {
    if raw == INVALID_HANDLE_VALUE || raw.is_null() {
        Err(io::Error::last_os_error())
    } else {
        Ok(unsafe { OwnedHandle::from_raw_handle(raw.cast()) })
    }
}
struct Local(HANDLE);
impl Drop for Local {
    fn drop(&mut self) {
        unsafe {
            LocalFree(self.0);
        }
    }
}
fn token() -> io::Result<OwnedHandle> {
    let mut h = null_mut();
    ok(unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut h) })?;
    owned(h)
}
fn elevated() -> bool {
    static ELEVATED: OnceLock<bool> = OnceLock::new();
    *ELEVATED.get_or_init(|| {
        let Ok(token) = token() else { return false };
        let mut elevation = 0u32;
        let mut size = 0;
        unsafe {
            GetTokenInformation(
                token.as_raw_handle().cast(),
                TokenElevation,
                (&mut elevation as *mut u32).cast(),
                4,
                &mut size,
            ) != 0
                && elevation != 0
        }
    })
}
fn sid_text(sid: PSID) -> Result<String> {
    let mut s = null_mut();
    ok(unsafe { ConvertSidToStringSidW(sid, &mut s) })?;
    let _release = Local(s.cast());
    let mut n = 0;
    unsafe {
        while *s.add(n) != 0 {
            n += 1;
        }
    }
    Ok(String::from_utf16(unsafe {
        std::slice::from_raw_parts(s, n)
    })?)
}
fn user_sid() -> Result<String> {
    let token = token()?;
    let mut size = 0;
    unsafe {
        GetTokenInformation(
            token.as_raw_handle().cast(),
            TokenUser,
            null_mut(),
            0,
            &mut size,
        );
    }
    ensure!(
        size as usize >= size_of::<TOKEN_USER>(),
        "Cannot query token SID"
    );
    let mut b = vec![0usize; (size as usize).div_ceil(size_of::<usize>())];
    ok(unsafe {
        GetTokenInformation(
            token.as_raw_handle().cast(),
            TokenUser,
            b.as_mut_ptr().cast(),
            size,
            &mut size,
        )
    })?;
    sid_text(unsafe { (*b.as_ptr().cast::<TOKEN_USER>()).User.Sid })
}
fn canonical_sid(s: &str) -> Result<String> {
    ensure!(
        s.starts_with("S-1-") && s[4..].bytes().all(|c| c == b'-' || c.is_ascii_digit()),
        "Invalid installing user SID"
    );
    let mut sid = null_mut();
    ok(unsafe { ConvertStringSidToSidW(wide(s).as_ptr(), &mut sid) })?;
    let _release = Local(sid);
    sid_text(sid)
}
fn descriptor(s: &str) -> Result<Local> {
    let mut sd = null_mut();
    ok(unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            wide(s).as_ptr(),
            SDDL_REVISION_1.into(),
            &mut sd,
            null_mut(),
        )
    })?;
    Ok(Local(sd))
}
fn security(sd: &Local) -> SECURITY_ATTRIBUTES {
    SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: sd.0,
        bInheritHandle: 0,
    }
}

#[derive(Clone, Copy, Default)]
struct Budget<'a> {
    cancel: Option<&'a AtomicBool>,
    deadline: Option<Instant>,
}
impl Budget<'_> {
    fn wait_ms(self) -> io::Result<u32> {
        if self.cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
            return Err(io::Error::other("Operation aborted"));
        }
        let max = if self.cancel.is_some() { 50 } else { INFINITE };
        match self.deadline {
            Some(end) => {
                let remaining = end.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    return Err(io::ErrorKind::TimedOut.into());
                }
                Ok(max.min(remaining.as_millis().max(1) as u32))
            }
            None => Ok(max),
        }
    }
}
struct Pipe {
    h: OwnedHandle,
    event: OwnedHandle,
}
impl Pipe {
    fn new(h: OwnedHandle) -> io::Result<Self> {
        Ok(Self {
            h,
            event: owned(unsafe { CreateEventW(null_mut(), 1, 0, null()) })?,
        })
    }
    fn raw(&self) -> HANDLE {
        self.h.as_raw_handle().cast()
    }
    fn io(
        &self,
        budget: Budget<'_>,
        start: impl FnOnce(*mut OVERLAPPED) -> i32,
    ) -> io::Result<usize> {
        budget.wait_ms()?;
        let mut ov: OVERLAPPED = unsafe { std::mem::zeroed() };
        ov.hEvent = self.event.as_raw_handle().cast();
        ok(unsafe { ResetEvent(ov.hEvent) })?;
        if start(&mut ov) == 0 {
            let e = io::Error::last_os_error();
            if e.raw_os_error() == Some(ERROR_PIPE_CONNECTED as i32) {
                return Ok(0);
            }
            if e.raw_os_error() != Some(ERROR_IO_PENDING as i32) {
                return Err(e);
            }
            let waiting = loop {
                let ms = match budget.wait_ms() {
                    Ok(ms) => ms,
                    Err(e) => break Err(e),
                };
                match unsafe { WaitForSingleObject(ov.hEvent, ms) } {
                    WAIT_OBJECT_0 => break Ok(()),
                    WAIT_TIMEOUT => continue,
                    _ => break Err(io::Error::last_os_error()),
                }
            };
            if let Err(e) = waiting {
                // Kernel I/O must finish before the overlapped structure or user buffer is dropped.
                unsafe {
                    CancelIoEx(self.raw(), &mut ov);
                    GetOverlappedResult(self.raw(), &mut ov, &mut 0, 1);
                }
                return Err(e);
            }
        }
        let mut n = 0;
        ok(unsafe { GetOverlappedResult(self.raw(), &mut ov, &mut n, 0) })?;
        Ok(n as usize)
    }
}
#[derive(Clone, Copy)]
struct Transfer<'a> {
    pipe: &'a Pipe,
    budget: Budget<'a>,
}
impl Read for Transfer<'_> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        self.pipe.io(self.budget, |ov| unsafe {
            ReadFile(
                self.pipe.raw(),
                buf.as_mut_ptr().cast(),
                buf.len().min(u32::MAX as usize) as u32,
                null_mut(),
                ov,
            )
        })
    }
}
impl Write for Transfer<'_> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        self.pipe.io(self.budget, |ov| unsafe {
            WriteFile(
                self.pipe.raw(),
                buf.as_ptr().cast(),
                buf.len().min(u32::MAX as usize) as u32,
                null_mut(),
                ov,
            )
        })
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn listen(name: &[u16], sd: &Local, first: bool) -> Result<Pipe> {
    let flags = PIPE_ACCESS_DUPLEX
        | FILE_FLAG_OVERLAPPED
        | if first {
            FILE_FLAG_FIRST_PIPE_INSTANCE
        } else {
            0
        };
    let h = owned(unsafe {
        CreateNamedPipeW(
            name.as_ptr(),
            flags,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
            PIPE_UNLIMITED_INSTANCES,
            64 * 1024,
            64 * 1024,
            CONNECT_MS,
            &mut security(sd),
        )
    })?;
    Ok(Pipe::new(h)?)
}
#[derive(Deserialize)]
struct Request {
    id: u64,
    #[serde(flatten)]
    op: Operation,
}
#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum Operation {
    Ping,
    Stats,
    #[serde(alias = "shell_du", alias = "shell_du_attrs")]
    Du {
        path: PathBuf,
        #[serde(flatten)]
        options: DuOptions,
    },
    #[serde(rename = "query_tree")]
    QueryTreeLegacy {
        path: PathBuf,
        #[serde(flatten)]
        options: TreeQueryOptions,
    },
    #[serde(rename = "query_tree_attrs")]
    QueryTree {
        path: PathBuf,
        #[serde(flatten)]
        options: TreeQueryOptions,
    },
    LsDir {
        path: PathBuf,
    },
    WalkDir {
        path: PathBuf,
    },
}
fn send(w: &mut impl Write, reply: &impl Serialize) -> Result<()> {
    serde_json::to_writer(&mut *w, reply)?;
    w.write_all(b"\n")?;
    w.flush()?;
    Ok(())
}
#[derive(Serialize)]
struct Answer<T> {
    id: u64,
    ok: bool,
    result: T,
}
fn answer<T: Serialize>(w: &mut impl Write, id: u64, result: Result<Option<T>>) -> Result<()> {
    match result {
        Ok(result) => send(
            w,
            &Answer {
                id,
                ok: true,
                result,
            },
        ),
        Err(e) if e.is::<ntfs_mft::UnsupportedVolume>() => send(
            w,
            &Answer {
                id,
                ok: true,
                result: Value::Null,
            },
        ),
        Err(e) => send(w, &json!({"id":id,"ok":false,"error":e.to_string()})),
    }
}

thread_local! { static AS_CLIENT: std::cell::Cell<bool> = const { std::cell::Cell::new(false) }; }

// Authorize each enumerated directory against the caller's token. Comparing file
// IDs also prevents a replaced path or junction from authorizing a different node.
pub(super) fn check_client_access(
    path: &Path,
    serial: u64,
    reference: u64,
    dir: bool,
) -> Result<()> {
    if !AS_CLIENT.get() {
        return Ok(());
    }
    let name = super::platform::wide_path(path)?;
    let handle = owned(unsafe {
        CreateFileW(
            name.as_ptr(),
            if dir {
                FILE_LIST_DIRECTORY
            } else {
                FILE_READ_ATTRIBUTES
            },
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            null_mut(),
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            null_mut(),
        )
    })?;
    let mut info = std::mem::MaybeUninit::uninit();
    ok(unsafe { GetFileInformationByHandle(handle.as_raw_handle().cast(), info.as_mut_ptr()) })?;
    let info = unsafe { info.assume_init() };
    ensure!(
        info.dwVolumeSerialNumber as u64 == serial
            && ((u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow))
                == reference
            && info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT == 0,
        "Volume entry changed"
    );
    Ok(())
}
impl Connection {
    fn as_caller<T>(&self, query: impl FnOnce() -> Result<T>) -> Result<T> {
        #[cfg(test)]
        if self.fixture {
            return query();
        }
        ok(unsafe { ImpersonateNamedPipeClient(self.pipe.raw()) })?;
        struct Revert;
        impl Drop for Revert {
            fn drop(&mut self) {
                AS_CLIENT.set(false);
                if unsafe { RevertToSelf() } == 0 {
                    std::process::abort()
                }
            }
        }
        let _revert = Revert;
        AS_CLIENT.set(true);
        query()
    }
}
struct Connection {
    #[cfg(test)]
    fixture: bool,
    pipe: Pipe,
    busy: AtomicBool,
    cancel: AtomicBool,
}
fn handle(client: &Connection, manager: &NtfsVolumeManager, stop: &AtomicBool) -> Result<()> {
    let transfer = Transfer {
        pipe: &client.pipe,
        budget: Budget {
            cancel: Some(stop),
            deadline: None,
        },
    };
    let mut reader = BufReader::new(transfer);
    let mut writer = BufWriter::with_capacity(64 * 1024, transfer);
    let mut line = Vec::new();
    loop {
        line.clear();
        let n = reader
            .by_ref()
            .take(REQUEST_LIMIT + 1)
            .read_until(b'\n', &mut line)?;
        if n == 0 {
            return Ok(());
        }
        ensure!(
            n as u64 <= REQUEST_LIMIT && line.last() == Some(&b'\n'),
            "Invalid pipe frame"
        );
        let Request { id, op } = match serde_json::from_slice(&line) {
            Ok(request) => request,
            Err(_) => {
                let id = std::str::from_utf8(&line).ok().and_then(crate::request_id);
                send(
                    &mut writer,
                    &json!({"id":id,"ok":false,"error":"Invalid metadata request"}),
                )?;
                continue;
            }
        };
        client.busy.store(true, Ordering::Relaxed);
        let cancel = &client.cancel;
        match op {
            Operation::Ping => send(
                &mut writer,
                &json!({"id":id,"ok":true,"protocol_version":1,"version":VERSION}),
            )?,
            Operation::Stats => {
                let mut stats = manager.stats();
                stats["backend"] = json!("mft_service");
                answer(&mut writer, id, Ok(Some(stats)))?;
            }
            Operation::Du { path, options } => {
                let result = manager
                    .query(&path, cancel, |g| {
                        client.as_caller(|| g.du(&path, &options, cancel))
                    })
                    .map(|r| {
                        r.map(|mut du| {
                            du.backend = "mft_service".into();
                            du
                        })
                    });
                answer(&mut writer, id, result)?;
            }
            Operation::QueryTreeLegacy { path, mut options } => {
                // Pre-0.1.8 clients expect `skip_win_hidden` to hide both HIDDEN and SYSTEM.
                if options.skip_win_hidden {
                    options.skip_win_system = true;
                }
                if options.spill.is_some() {
                    answer(
                        &mut writer,
                        id,
                        Err::<Option<TreeQueryResult>, _>(anyhow::anyhow!(
                            "Spill output is not permitted on the read-only service"
                        )),
                    )?;
                    client.busy.store(false, Ordering::Relaxed);
                    continue;
                }
                let result = manager.query(&path, cancel, |g| {
                    client.as_caller(|| g.query_tree(&path, &options, cancel))
                });
                answer(
                    &mut writer,
                    id,
                    result.map(|r| {
                        r.map(|mut r| {
                            r.backend = "mft_service".into();
                            r
                        })
                    }),
                )?;
            }
            Operation::QueryTree { path, options } => {
                if options.spill.is_some() {
                    answer(
                        &mut writer,
                        id,
                        Err::<Option<TreeQueryResult>, _>(anyhow::anyhow!(
                            "Spill output is not permitted on the read-only service"
                        )),
                    )?;
                    client.busy.store(false, Ordering::Relaxed);
                    continue;
                }
                let result = manager.query(&path, cancel, |g| {
                    client.as_caller(|| g.query_tree(&path, &options, cancel))
                });
                answer(
                    &mut writer,
                    id,
                    result.map(|r| {
                        r.map(|mut r| {
                            r.backend = "mft_service".into();
                            r
                        })
                    }),
                )?;
            }
            Operation::LsDir { path } => answer(
                &mut writer,
                id,
                manager.query(&path, cancel, |g| client.as_caller(|| Ok(g.ls_dir(&path)))),
            )?,
            Operation::WalkDir { path } => answer(
                &mut writer,
                id,
                manager.query(&path, cancel, |g| {
                    client.as_caller(|| g.walk_tree(&path, cancel))
                }),
            )?,
        }
        client.busy.store(false, Ordering::Relaxed);
    }
}

fn serve(
    name: &str,
    sid: &str,
    manager: &NtfsVolumeManager,
    stop: &AtomicBool,
    ready: impl FnOnce() -> Result<()>,
) -> Result<()> {
    let sd = descriptor(&format!(
        "D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GRGW;;;{})",
        canonical_sid(sid)?
    ))?;
    #[cfg(test)]
    let fixture = name != PIPE_NAME;
    let name = wide(name);
    let mut next = listen(&name, &sd, true)?;
    let clients = Mutex::new(Vec::<Weak<Connection>>::new());
    ready()?;
    std::thread::scope(|scope| -> Result<()> {
        let (done, wake) = mpsc::channel::<()>();
        let clients = &clients;
        scope.spawn(move || {
            let mut sweep = Instant::now();
            loop {
                let stopped = !matches!(
                    wake.recv_timeout(Duration::from_millis(100)),
                    Err(mpsc::RecvTimeoutError::Timeout)
                ) || stop.load(Ordering::Relaxed);
                clients.lock().unwrap().retain(|weak| {
                    let Some(c) = weak.upgrade() else {
                        return false;
                    };
                    // Abandon a long census when its bridge request is cancelled
                    // and the client drops its pipe. Peek does not consume a frame.
                    if stopped
                        || (c.busy.load(Ordering::Relaxed)
                            && unsafe {
                                PeekNamedPipe(
                                    c.pipe.raw(),
                                    null_mut(),
                                    0,
                                    null_mut(),
                                    null_mut(),
                                    null_mut(),
                                )
                            } == 0)
                    {
                        c.cancel.store(true, Ordering::Relaxed);
                    }
                    true
                });
                if stopped {
                    break;
                }
                if sweep.elapsed() >= Duration::from_secs(60) {
                    manager.evict_idle();
                    sweep = Instant::now();
                }
            }
        });
        let result = (|| -> Result<()> {
            while !stop.load(Ordering::Relaxed) {
                if clients.lock().unwrap().len() >= 64 {
                    std::thread::sleep(Duration::from_millis(25));
                    continue;
                }
                let budget = Budget {
                    cancel: Some(stop),
                    deadline: None,
                };
                if let Err(e) = next.io(budget, |ov| unsafe { ConnectNamedPipe(next.raw(), ov) }) {
                    if stop.load(Ordering::Relaxed) {
                        break;
                    }
                    return Err(e.into());
                }
                // Keep ownership of the name between connections.
                let listening = listen(&name, &sd, false)?;
                let connected = Arc::new(Connection {
                    #[cfg(test)]
                    fixture,
                    pipe: std::mem::replace(&mut next, listening),
                    busy: false.into(),
                    cancel: false.into(),
                });
                clients.lock().unwrap().push(Arc::downgrade(&connected));
                std::thread::Builder::new().spawn_scoped(scope, move || {
                    let _ = handle(&connected, manager, stop);
                })?;
            }
            Ok(())
        })();
        stop.store(true, Ordering::Relaxed);
        drop(done);
        result
    })
}

#[derive(Deserialize)]
struct Reply<T> {
    id: u64,
    ok: bool,
    result: Option<T>,
    error: Option<String>,
    version: Option<String>,
    protocol_version: Option<u32>,
}
struct MftClient {
    pipe: Pipe,
    next: u64,
}
#[derive(Debug)]
struct QueryError(String);
impl std::fmt::Display for QueryError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for QueryError {}
impl MftClient {
    fn connect(name: &str, timeout: u32, expected_pid: Option<u32>) -> Result<Self> {
        let name = wide(name);
        let open = || {
            owned(unsafe {
                CreateFileW(
                    name.as_ptr(),
                    GENERIC_READ | GENERIC_WRITE,
                    0,
                    null_mut(),
                    OPEN_EXISTING,
                    FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IMPERSONATION,
                    null_mut(),
                )
            })
        };
        let end = Instant::now() + Duration::from_millis(timeout.into());
        let handle = loop {
            match open() {
                Err(e)
                    if e.raw_os_error() == Some(ERROR_PIPE_BUSY as i32) && Instant::now() < end =>
                {
                    let remaining = end
                        .saturating_duration_since(Instant::now())
                        .as_millis()
                        .max(1) as u32;
                    ok(unsafe { WaitNamedPipeW(name.as_ptr(), remaining) })?;
                }
                other => break other?,
            }
        };
        let mut pid = 0;
        ok(unsafe { GetNamedPipeServerProcessId(handle.as_raw_handle().cast(), &mut pid) })?;
        // A local user can reserve a pipe name while the service is stopped.
        // Only trust the live SCM process (or the explicitly supplied test server).
        let expected = match expected_pid {
            Some(p) => p,
            None => {
                service_process()?
                    .context("Metadata service is not installed")?
                    .dwProcessId
            }
        };
        ensure!(
            pid != 0 && pid == expected,
            "Unexpected metadata pipe server"
        );
        Ok(Self {
            pipe: Pipe::new(handle)?,
            next: 0,
        })
    }
    fn request<T: DeserializeOwned>(
        &mut self,
        mut req: Value,
        budget: Budget<'_>,
    ) -> Result<Reply<T>> {
        self.next = self.next.wrapping_add(1);
        req["id"] = json!(self.next);
        let transfer = Transfer {
            pipe: &self.pipe,
            budget,
        };
        let mut frame = serde_json::to_vec(&req)?;
        frame.push(b'\n');
        let mut writer = transfer;
        writer.write_all(&frame)?;
        let mut reader = BufReader::with_capacity(64 * 1024, transfer);
        let reply =
            Reply::<T>::deserialize(&mut serde_json::Deserializer::from_reader(&mut reader))?;
        let mut newline = [0];
        reader.read_exact(&mut newline)?;
        ensure!(
            newline == *b"\n" && reply.id == self.next,
            "Invalid metadata response frame"
        );
        if !reply.ok {
            return Err(QueryError(
                reply
                    .error
                    .unwrap_or_else(|| "Metadata query failed".into()),
            )
            .into());
        }
        Ok(reply)
    }
    fn ping(&mut self, deadline: Instant) -> Result<String> {
        let r = self.request::<Value>(
            json!({"op":"ping"}),
            Budget {
                deadline: Some(deadline),
                cancel: None,
            },
        )?;
        ensure!(
            r.protocol_version == Some(1),
            "Unsupported metadata protocol"
        );
        r.version.context("Missing service version")
    }
}

fn remote<T: DeserializeOwned>(request: Value, cancel: &AtomicBool) -> Result<Option<T>> {
    thread_local! { static CLIENT:RefCell<Option<MftClient>> = const {RefCell::new(None)}; }
    CLIENT.with_borrow_mut(|slot| {
        for _ in 0..2 {
            check_cancel(cancel)?;
            if slot.is_none() {
                *slot = MftClient::connect(PIPE_NAME, CONNECT_MS, None).ok();
            }
            let Some(client) = slot.as_mut() else { break };
            match client.request::<T>(
                request.clone(),
                Budget {
                    cancel: Some(cancel),
                    deadline: None,
                },
            ) {
                Ok(reply) => return Ok(reply.result),
                Err(e) if e.is::<QueryError>() => return Ok(None),
                Err(_) => *slot = None,
            }
        }
        check_cancel(cancel)?;
        Ok(None)
    })
}
pub(super) fn with_volume_stats(mut stats: Value, cancel: &AtomicBool) -> Result<Value> {
    let volume = if elevated() {
        Some(ntfs_mft::local().stats())
    } else {
        remote::<Value>(json!({"op":"stats"}), cancel)?
    };
    if let Some(volume) = volume {
        if volume["loaded_volumes"].as_u64().is_some_and(|n| n > 0) {
            stats["backend"] = volume["backend"].clone();
        }
        stats["volume"] = volume;
    }
    Ok(stats)
}
pub(super) fn query_tree(
    path: &Path,
    opts: &TreeQueryOptions,
    cancel: &AtomicBool,
) -> Result<Option<TreeQueryResult>> {
    let mut request = serde_json::to_value(opts)?;
    // An older service would silently fold SYSTEM into HIDDEN, even on returned entries.
    request["op"] = json!("query_tree_attrs");
    request["path"] = json!(path);
    if let Some(result) = remote(request, cancel)? {
        return Ok(Some(result));
    }
    if elevated() {
        let result = ntfs_mft::local()
            .query(path, cancel, |g| g.query_tree(path, opts, cancel))
            .ok()
            .flatten();
        check_cancel(cancel)?;
        return Ok(result);
    }
    Ok(None)
}
pub(super) fn du(path: &Path, opts: &DuOptions, cancel: &AtomicBool) -> Result<Option<Du>> {
    let mut request = serde_json::to_value(opts)?;
    // Older v1 services ignore unknown option fields. A distinct verb makes those services decline.
    request["op"] = json!(if opts.skip_hidden || opts.skip_root_hidden == Some(true) {
        "shell_du_attrs"
    } else {
        "shell_du"
    });
    request["path"] = json!(path);
    if let Some(result) = remote(request, cancel)? {
        return Ok(Some(result));
    }
    if elevated() {
        let result = ntfs_mft::local()
            .query(path, cancel, |g| g.du(path, opts, cancel))
            .ok()
            .flatten();
        check_cancel(cancel)?;
        return Ok(result);
    }
    Ok(None)
}
pub(super) fn walk(
    path: &Path,
    cancel: &AtomicBool,
) -> Result<Option<(Vec<MftTreeEntry>, &'static str)>> {
    if let Some(entries) = remote(json!({"op":"walk_dir","path":path}), cancel)? {
        return Ok(Some((entries, "mft_service")));
    }
    if elevated() {
        let result = ntfs_mft::local()
            .query(path, cancel, |g| g.walk_tree(path, cancel))
            .ok()
            .flatten();
        check_cancel(cancel)?;
        return Ok(result.map(|entries| (entries, "mft")));
    }
    Ok(None)
}

struct Sc(SC_HANDLE);
struct ServiceConfig {
    command: Vec<u16>,
    account: Vec<u16>,
    kind: u32,
    start: u32,
    error_control: u32,
}
// The caller owns the Win32 buffer containing this terminated string.
unsafe fn from_wide_z(p: *const u16) -> OsString {
    if p.is_null() {
        return OsString::new();
    }
    let mut len = 0;
    unsafe {
        while *p.add(len) != 0 {
            len += 1;
        }
        OsString::from_wide(std::slice::from_raw_parts(p, len))
    }
}
impl ServiceConfig {
    fn metadata(target: &Path, sid: &str) -> Self {
        Self {
            command: quoted(&[
                target.as_os_str(),
                "--fs-service".as_ref(),
                "--user-sid".as_ref(),
                sid.as_ref(),
            ]),
            account: wide("LocalSystem"),
            kind: SERVICE_WIN32_OWN_PROCESS,
            start: SERVICE_AUTO_START,
            error_control: SERVICE_ERROR_NORMAL,
        }
    }
    // An administrator may have repurposed the SCM entry. Its configuration
    // can be replaced, but only an identifiable installed copy is ours to remove.
    fn installed_copy(&self) -> Option<PathBuf> {
        let mut argc = 0;
        let argv = unsafe { (shell32().ok()?.argv)(self.command.as_ptr(), &mut argc) };
        if argv.is_null() {
            return None;
        }
        let _release = Local(argv.cast());
        let args: Vec<_> = unsafe { std::slice::from_raw_parts(argv, argc as usize) }
            .iter()
            .map(|&arg| unsafe { from_wide_z(arg) })
            .collect();
        if !matches!(args.len(), 2 | 4)
            || args[1] != "--fs-service"
            || (args.len() == 4
                && (args[2] != "--user-sid"
                    || !args[3].to_str().is_some_and(|s| canonical_sid(s).is_ok())))
        {
            return None;
        }
        let path = PathBuf::from(&args[0]);
        valid_target(&path).ok()?;
        Some(path)
    }
}
impl Sc {
    fn new(h: SC_HANDLE) -> io::Result<Self> {
        if h.is_null() {
            Err(io::Error::last_os_error())
        } else {
            Ok(Self(h))
        }
    }
    fn manager(access: u32) -> io::Result<Self> {
        Self::new(unsafe { OpenSCManagerW(null(), null(), access) })
    }
    fn service(&self, access: u32) -> io::Result<Option<Self>> {
        match Self::new(unsafe { OpenServiceW(self.0, wide(SERVICE).as_ptr(), access) }) {
            Err(e) if e.raw_os_error() == Some(ERROR_SERVICE_DOES_NOT_EXIST as i32) => Ok(None),
            v => v.map(Some),
        }
    }
    fn status(&self) -> io::Result<SERVICE_STATUS_PROCESS> {
        let mut state = std::mem::MaybeUninit::<SERVICE_STATUS_PROCESS>::uninit();
        ok(unsafe {
            QueryServiceStatusEx(
                self.0,
                SC_STATUS_PROCESS_INFO,
                state.as_mut_ptr().cast(),
                size_of::<SERVICE_STATUS_PROCESS>() as u32,
                &mut 0,
            )
        })?;
        Ok(unsafe { state.assume_init() })
    }
    fn stop(&self) -> Result<()> {
        let end = Instant::now() + Duration::from_secs(30);
        let mut proc_handle: Option<OwnedHandle> = None;
        loop {
            let status = self.status()?;
            if proc_handle.is_none() && status.dwProcessId != 0 {
                proc_handle =
                    owned(unsafe { OpenProcess(SYNCHRONIZE, 0, status.dwProcessId) }).ok();
            }
            let state = status.dwCurrentState;
            if state == SERVICE_STOPPED {
                if let Some(h) = proc_handle {
                    unsafe {
                        WaitForSingleObject(h.as_raw_handle().cast(), 5000);
                    }
                }
                return Ok(());
            }
            ensure!(Instant::now() < end, "Timed out stopping metadata service");
            if state != SERVICE_STOP_PENDING && state != SERVICE_START_PENDING {
                let mut reply = std::mem::MaybeUninit::uninit();
                if let Err(e) =
                    ok(unsafe { ControlService(self.0, SERVICE_CONTROL_STOP, reply.as_mut_ptr()) })
                    && !matches!(
                        e.raw_os_error().map(|v| v as u32),
                        Some(ERROR_SERVICE_NOT_ACTIVE | ERROR_SERVICE_CANNOT_ACCEPT_CTRL)
                    )
                {
                    return Err(e.into());
                }
            }
            std::thread::sleep(Duration::from_millis(40));
        }
    }
    fn config(&self) -> Result<ServiceConfig> {
        let mut needed = 0;
        unsafe {
            QueryServiceConfigW(self.0, null_mut(), 0, &mut needed);
        }
        ensure!(
            needed as usize >= size_of::<QUERY_SERVICE_CONFIGW>(),
            "Cannot query installed service configuration"
        );
        let mut storage = vec![0usize; (needed as usize).div_ceil(size_of::<usize>())];
        let config = storage.as_mut_ptr().cast::<QUERY_SERVICE_CONFIGW>();
        ok(unsafe { QueryServiceConfigW(self.0, config, needed, &mut needed) })?;
        let c = unsafe { &*config };
        Ok(ServiceConfig {
            command: wide(unsafe { from_wide_z(c.lpBinaryPathName) }),
            account: wide(unsafe { from_wide_z(c.lpServiceStartName) }),
            kind: c.dwServiceType,
            start: c.dwStartType,
            error_control: c.dwErrorControl,
        })
    }
    fn configure(&self, c: &ServiceConfig) -> io::Result<()> {
        ok(unsafe {
            ChangeServiceConfigW(
                self.0,
                c.kind,
                c.start,
                c.error_control,
                c.command.as_ptr(),
                null(),
                null_mut(),
                null(),
                c.account.as_ptr(),
                null(),
                null(),
            )
        })
    }
}
impl Drop for Sc {
    fn drop(&mut self) {
        unsafe {
            CloseServiceHandle(self.0);
        }
    }
}
fn service_process() -> io::Result<Option<SERVICE_STATUS_PROCESS>> {
    Sc::manager(SC_MANAGER_CONNECT)?
        .service(SERVICE_QUERY_STATUS)?
        .map(|s| s.status())
        .transpose()
}
pub(super) fn status() -> Value {
    let deadline = Instant::now() + Duration::from_millis(4);
    let process = service_process();
    let installed = match &process {
        Ok(p) => p.is_some(),
        Err(e) => e.raw_os_error() == Some(ERROR_ACCESS_DENIED as i32),
    };
    let running = process
        .ok()
        .flatten()
        .filter(|p| p.dwCurrentState == SERVICE_RUNNING);
    let version = running.as_ref().and_then(|p| {
        MftClient::connect(PIPE_NAME, 0, Some(p.dwProcessId))
            .ok()?
            .ping(deadline)
            .ok()
    });
    json!({"supported":true,"installed":installed,"running":running.is_some(),"reachable":version.is_some(),
        "version":version,"binary_version":VERSION,"elevated":elevated(),"pipe":PIPE_NAME})
}

static STOP: AtomicBool = AtomicBool::new(false);
static REGISTRATION: Mutex<(usize, u32)> = Mutex::new((0, SERVICE_START_PENDING));
static SERVICE_SID: OnceLock<String> = OnceLock::new();
static SERVICE_RESULT: OnceLock<std::result::Result<(), String>> = OnceLock::new();
fn report(state: u32, code: u32) -> io::Result<()> {
    let mut reg = REGISTRATION.lock().unwrap();
    if reg.0 == 0 {
        return Ok(());
    }
    let state = if state == 0 { reg.1 } else { state };
    let pending = matches!(state, SERVICE_START_PENDING | SERVICE_STOP_PENDING);
    let mut status = SERVICE_STATUS {
        dwServiceType: SERVICE_WIN32_OWN_PROCESS,
        dwCurrentState: state,
        dwControlsAccepted: if state == SERVICE_RUNNING {
            SERVICE_ACCEPT_STOP | SERVICE_ACCEPT_SHUTDOWN
        } else {
            0
        },
        dwWin32ExitCode: code,
        dwServiceSpecificExitCode: u32::from(code != 0),
        dwCheckPoint: u32::from(pending),
        dwWaitHint: if pending { 30000 } else { 0 },
    };
    ok(unsafe { SetServiceStatus(reg.0 as SERVICE_STATUS_HANDLE, &mut status) })?;
    reg.1 = state;
    Ok(())
}
unsafe extern "system" fn control(
    code: u32,
    _event: u32,
    _data: winapi::shared::minwindef::LPVOID,
    _ctx: winapi::shared::minwindef::LPVOID,
) -> u32 {
    match code {
        SERVICE_CONTROL_STOP | SERVICE_CONTROL_SHUTDOWN => {
            STOP.store(true, Ordering::Relaxed);
            let _ = report(SERVICE_STOP_PENDING, 0);
        }
        SERVICE_CONTROL_INTERROGATE => {
            let _ = report(0, 0);
        }
        _ => return ERROR_CALL_NOT_IMPLEMENTED,
    }
    0
}
unsafe extern "system" fn service_main(_argc: u32, _argv: *mut *mut u16) {
    let result = (|| -> Result<()> {
        let h = unsafe {
            RegisterServiceCtrlHandlerExW(wide(SERVICE).as_ptr(), Some(control), null_mut())
        };
        ensure!(
            !h.is_null(),
            "Cannot register service control handler: {}",
            io::Error::last_os_error()
        );
        REGISTRATION.lock().unwrap().0 = h as usize;
        report(SERVICE_START_PENDING, 0)?;
        serve(
            PIPE_NAME,
            SERVICE_SID.get().context("Missing service SID")?,
            ntfs_mft::local(),
            &STOP,
            || Ok(report(SERVICE_RUNNING, 0)?),
        )
    })();
    let code = if result.is_err() {
        ERROR_SERVICE_SPECIFIC_ERROR
    } else {
        0
    };
    let _ = SERVICE_RESULT.set(result.map_err(|e| format!("{e:#}")));
    let _ = report(SERVICE_STOPPED, code);
}
fn dispatch(sid: String) -> Result<()> {
    SERVICE_SID
        .set(sid)
        .map_err(|_| anyhow!("Service dispatcher already running"))?;
    let mut name = wide(SERVICE);
    let table = [
        SERVICE_TABLE_ENTRYW {
            lpServiceName: name.as_mut_ptr(),
            lpServiceProc: Some(service_main),
        },
        SERVICE_TABLE_ENTRYW {
            lpServiceName: null_mut(),
            lpServiceProc: None,
        },
    ];
    ok(unsafe { StartServiceCtrlDispatcherW(table.as_ptr()) })
        .context("Cannot enter the Windows service dispatcher")?;
    if let Some(Err(e)) = SERVICE_RESULT.get() {
        bail!("{e}");
    }
    Ok(())
}

fn quoted(args: &[&OsStr]) -> Vec<u16> {
    let mut out = Vec::new();
    for (i, arg) in args.iter().enumerate() {
        if i > 0 {
            out.push(32);
            if !arg.is_empty() && arg.encode_wide().all(|c| c > 32 && c != 34) {
                out.extend(arg.encode_wide());
                continue;
            }
        }
        out.push(34);
        let mut slashes = 0;
        for c in arg.encode_wide() {
            if c == 92 {
                slashes += 1;
                continue;
            }
            out.extend(std::iter::repeat_n(
                92,
                if c == 34 { 2 * slashes + 1 } else { slashes },
            ));
            out.push(c);
            slashes = 0;
        }
        out.extend(std::iter::repeat_n(92, 2 * slashes));
        out.push(34);
    }
    out.push(0);
    out
}
fn elevate(args: &[&OsStr]) -> Result<()> {
    let program = wide(std::env::current_exe()?);
    let verb = wide("runas");
    let params = quoted(args);
    let mut info: SHELLEXECUTEINFOW = unsafe { std::mem::zeroed() };
    info.cbSize = size_of::<SHELLEXECUTEINFOW>() as u32;
    info.fMask = SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI;
    info.lpVerb = verb.as_ptr();
    info.lpFile = program.as_ptr();
    info.lpParameters = params.as_ptr();
    info.nShow = SW_HIDE;
    if let Err(e) = ok(unsafe { (shell32()?.execute)(&mut info) }) {
        if e.raw_os_error() == Some(ERROR_CANCELLED as i32) {
            bail!("UAC elevation was cancelled by the user");
        }
        return Err(e.into());
    }
    let child = owned(info.hProcess)?;
    ensure!(
        unsafe { WaitForSingleObject(child.as_raw_handle().cast(), INFINITE) } == WAIT_OBJECT_0,
        "Waiting for elevated installer failed"
    );
    let mut code = 0;
    ok(unsafe { GetExitCodeProcess(child.as_raw_handle().cast(), &mut code) })?;
    ensure!(
        code == 0,
        "Elevated service command failed (exit code {code})"
    );
    Ok(())
}
fn default_target() -> Result<PathBuf> {
    use winapi::um::shlobj::CSIDL_COMMON_APPDATA;
    let mut buf = [0u16; 260];
    ensure!(
        unsafe {
            (shell32()?.folder)(
                null_mut(),
                CSIDL_COMMON_APPDATA,
                null_mut(),
                0,
                buf.as_mut_ptr(),
            )
        } >= 0,
        "Cannot resolve ProgramData"
    );
    let n = buf
        .iter()
        .position(|c| *c == 0)
        .context("Invalid ProgramData path")?;
    Ok(PathBuf::from(OsString::from_wide(&buf[..n]))
        .join("pi-prime")
        .join("pi-prime-fs-svc.exe"))
}
fn valid_target(path: &Path) -> Result<()> {
    let mut parts = path.components();
    ensure!(
        matches!(parts.next(),Some(Component::Prefix(p)) if matches!(p.kind(),Prefix::Disk(_)|Prefix::VerbatimDisk(_)))
            && parts.next() == Some(Component::RootDir)
            && parts.all(|p| matches!(p,Component::Normal(s)
            if !s.encode_wide().any(|c|matches!(c,0|34|47|58|92))))
            && path
                .extension()
                .is_some_and(|s| s.eq_ignore_ascii_case("exe")),
        "Service target must be a local absolute .exe path"
    );
    Ok(())
}

// Pin every ancestor during installation and reject directories where an ordinary
// account could replace a component of the LocalSystem image path.
fn protected_parent(target: &Path, create: bool) -> Result<Vec<OwnedHandle>> {
    use winapi::um::{accctrl::SE_FILE_OBJECT, aclapi::GetSecurityInfo};
    let parent = target.parent().context("Missing service image directory")?;
    let root = wide(parent.ancestors().last().unwrap());
    let mut volume = [0; 64];
    ensure!(
        unsafe { GetDriveTypeW(root.as_ptr()) } == DRIVE_FIXED
            && unsafe {
                GetVolumeNameForVolumeMountPointW(
                    root.as_ptr(),
                    volume.as_mut_ptr(),
                    volume.len() as u32,
                )
            } != 0,
        "The service image requires a fixed, locally mounted volume"
    );
    let mut guards = Vec::new();
    let sd = descriptor("O:BAG:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;GRGX;;;BU)")?;
    let trusted = |sid: PSID| -> Result<bool> {
        Ok(matches!(
            sid_text(sid)?.as_str(),
            "S-1-5-18"
                | "S-1-5-32-544"
                | "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464"
        ))
    };
    for dir in parent.ancestors().collect::<Vec<_>>().into_iter().rev() {
        let path = wide(dir);
        let open = || {
            owned(unsafe {
                CreateFileW(
                    path.as_ptr(),
                    READ_CONTROL | FILE_READ_ATTRIBUTES,
                    FILE_SHARE_READ | FILE_SHARE_WRITE,
                    null_mut(),
                    OPEN_EXISTING,
                    FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS,
                    null_mut(),
                )
            })
        };
        let h = match open() {
            Err(e) if create && e.kind() == io::ErrorKind::NotFound => {
                if let Err(e) = ok(unsafe { CreateDirectoryW(path.as_ptr(), &mut security(&sd)) })
                    && e.kind() != io::ErrorKind::AlreadyExists
                {
                    return Err(e.into());
                }
                open()?
            }
            other => other?,
        };
        let mut info = std::mem::MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::uninit();
        ok(unsafe { GetFileInformationByHandle(h.as_raw_handle().cast(), info.as_mut_ptr()) })?;
        ensure!(
            unsafe { info.assume_init() }.dwFileAttributes
                & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)
                == FILE_ATTRIBUTE_DIRECTORY,
            "Service image directories must be local directories without reparse points"
        );
        let (mut owner, mut acl, mut security_descriptor) = (null_mut(), null_mut(), null_mut());
        let err = unsafe {
            GetSecurityInfo(
                h.as_raw_handle().cast(),
                SE_FILE_OBJECT,
                OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
                &mut owner,
                null_mut(),
                &mut acl,
                null_mut(),
                &mut security_descriptor,
            )
        };
        if err != 0 {
            return Err(io::Error::from_raw_os_error(err as i32).into());
        }
        let _release = Local(security_descriptor);
        ensure!(
            !owner.is_null() && !acl.is_null() && trusted(owner)?,
            "Service image directory requires an administrator or system owner"
        );
        let mut dangerous = DELETE | WRITE_DAC | WRITE_OWNER | FILE_DELETE_CHILD | GENERIC_ALL;
        if dir == parent {
            dangerous |=
                FILE_ADD_FILE | FILE_ADD_SUBDIRECTORY | GENERIC_WRITE | FILE_WRITE_ATTRIBUTES;
        }
        for i in 0..unsafe { (*acl).AceCount } {
            let mut ace = null_mut();
            ok(unsafe { GetAce(acl, i.into(), &mut ace) })?;
            let header = unsafe { &*ace.cast::<ACE_HEADER>() };
            if header.AceFlags & INHERIT_ONLY_ACE != 0 {
                continue;
            }
            match header.AceType {
                ACCESS_ALLOWED_ACE_TYPE => {
                    let a = unsafe { &*ace.cast::<ACCESS_ALLOWED_ACE>() };
                    if a.Mask & dangerous != 0 {
                        ensure!(
                            trusted(std::ptr::addr_of!(a.SidStart).cast_mut().cast())?,
                            "Service image path permits modification by a non-administrator"
                        );
                    }
                }
                ACCESS_ALLOWED_OBJECT_ACE_TYPE
                | ACCESS_ALLOWED_CALLBACK_ACE_TYPE
                | ACCESS_ALLOWED_CALLBACK_OBJECT_ACE_TYPE
                | ACCESS_ALLOWED_COMPOUND_ACE_TYPE => {
                    bail!("Cannot verify service image directory access rules")
                }
                _ => {}
            }
        }
        guards.push(h);
    }
    Ok(guards)
}
fn identical_path(a: &Path, b: &Path) -> bool {
    a == b || matches!((fs::canonicalize(a),fs::canonicalize(b)),(Ok(a),Ok(b)) if a==b)
}

struct Staged(PathBuf);
impl Staged {
    fn publish(&self, target: &Path, replace: bool) -> io::Result<()> {
        let flags = MOVEFILE_WRITE_THROUGH
            | if replace {
                MOVEFILE_REPLACE_EXISTING
            } else {
                0
            };
        let src = wide(&self.0);
        let dst = wide(target);
        let end = Instant::now() + Duration::from_secs(3);
        loop {
            match ok(unsafe { MoveFileExW(src.as_ptr(), dst.as_ptr(), flags) }) {
                Ok(()) => return Ok(()),
                Err(e)
                    if replace
                        && Instant::now() < end
                        && matches!(
                            e.raw_os_error().map(|v| v as u32),
                            Some(ERROR_ACCESS_DENIED | ERROR_SHARING_VIOLATION)
                        ) =>
                {
                    std::thread::sleep(Duration::from_millis(25));
                }
                Err(e) => return Err(e),
            }
        }
    }
}
impl Drop for Staged {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}
fn stage(source: &Path, target: &Path) -> Result<Staged> {
    let mut input = File::open(source)?;
    let parent = target.parent().unwrap();
    let sd = descriptor("O:BAG:BAD:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;GRGX;;;BU)")?;
    static NEXT: AtomicU64 = AtomicU64::new(0);
    loop {
        let path = parent.join(format!(
            ".pi-prime-{}-{}.tmp",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        let handle = owned(unsafe {
            CreateFileW(
                wide(&path).as_ptr(),
                GENERIC_WRITE,
                0,
                &mut security(&sd),
                CREATE_NEW,
                FILE_ATTRIBUTE_NORMAL,
                null_mut(),
            )
        });
        let mut file = match handle {
            Ok(h) => File::from(h),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e.into()),
        };
        let temp = Staged(path);
        let result = io::copy(&mut input, &mut file).and_then(|_| file.sync_all());
        drop(file);
        result?;
        return Ok(temp);
    }
}
fn start(service: &Sc) -> Result<()> {
    ok(unsafe { StartServiceW(service.0, 0, null_mut()) })?;
    let end = Instant::now() + Duration::from_secs(5);
    while Instant::now() < end {
        let state = service.status()?;
        if state.dwCurrentState == SERVICE_RUNNING
            && let Ok(mut client) = MftClient::connect(PIPE_NAME, 0, Some(state.dwProcessId))
            && client.ping(end).is_ok_and(|v| v == VERSION)
        {
            return Ok(());
        }
        ensure!(
            state.dwCurrentState != SERVICE_STOPPED,
            "Metadata service stopped during startup (code {})",
            state.dwWin32ExitCode
        );
        std::thread::sleep(Duration::from_millis(20));
    }
    bail!("Metadata service did not answer ping within 5 seconds")
}

// The mutex spans file publication, SCM configuration and the startup probe.
struct Maintenance(OwnedHandle);
impl Maintenance {
    fn lock() -> Result<Self> {
        let sd = descriptor("D:P(A;;GA;;;SY)(A;;GA;;;BA)")?;
        let h = owned(unsafe {
            CreateMutexW(
                &mut security(&sd),
                0,
                wide(r"Global\pi-prime-fs-svc-maintenance").as_ptr(),
            )
        })?;
        ensure!(
            matches!(
                unsafe { WaitForSingleObject(h.as_raw_handle().cast(), 30000) },
                WAIT_OBJECT_0 | WAIT_ABANDONED
            ),
            "Timed out waiting for another service installation"
        );
        Ok(Self(h))
    }
}
impl Drop for Maintenance {
    fn drop(&mut self) {
        unsafe {
            ReleaseMutex(self.0.as_raw_handle().cast());
        }
    }
}

fn install(target: &Path, sid: &str) -> Result<()> {
    use std::os::windows::fs::MetadataExt;
    let _maintenance = Maintenance::lock()?;
    let source = std::env::current_exe()?;
    let _guards = protected_parent(target, true)?;
    let scm = Sc::manager(SC_MANAGER_CONNECT | SC_MANAGER_CREATE_SERVICE)?;
    let access = DELETE
        | SERVICE_QUERY_STATUS
        | SERVICE_QUERY_CONFIG
        | SERVICE_START
        | SERVICE_STOP
        | SERVICE_CHANGE_CONFIG;
    let mut service = scm.service(access)?;
    let old = service.as_ref().map(Sc::config).transpose()?;
    let old_copy = old.as_ref().and_then(ServiceConfig::installed_copy);
    let replacing = old_copy.as_ref().is_some_and(|p| identical_path(p, target));
    let present = match fs::symlink_metadata(target) {
        Ok(m) => {
            ensure!(
                replacing && m.is_file() && m.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0,
                "Service target already exists and is not a regular installed copy"
            );
            true
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => false,
        Err(e) => return Err(e.into()),
    };
    let staged = (!identical_path(&source, target))
        .then(|| stage(&source, target))
        .transpose()?;
    let backup = (present && staged.is_some())
        .then(|| stage(target, target))
        .transpose()?;
    let mut was_running = false;
    if let Some(s) = &service {
        was_running = s.status()?.dwCurrentState != SERVICE_STOPPED;
        s.stop()?;
    }
    let config = ServiceConfig::metadata(target, sid);
    let mut published = false;
    let apply = (|| -> Result<()> {
        if let Some(temp) = &staged {
            temp.publish(target, replacing)?;
            published = true;
        }
        if let Some(s) = &service {
            s.configure(&config)?;
        } else {
            let name = wide(SERVICE);
            service = Some(Sc::new(unsafe {
                CreateServiceW(
                    scm.0,
                    name.as_ptr(),
                    name.as_ptr(),
                    access,
                    config.kind,
                    config.start,
                    config.error_control,
                    config.command.as_ptr(),
                    null(),
                    null_mut(),
                    null(),
                    config.account.as_ptr(),
                    null(),
                )
            })?);
        }
        start(service.as_ref().unwrap())
    })();
    if let Err(e) = apply {
        let rollback = (|| -> Result<()> {
            if let Some(s) = &service {
                s.stop()?;
            }
            if published {
                if let Some(backup) = &backup {
                    backup.publish(target, true)?;
                } else {
                    fs::remove_file(target)?;
                }
            }
            if let Some(s) = &service {
                if let Some(old) = &old {
                    s.configure(old)?;
                    if was_running {
                        ok(unsafe { StartServiceW(s.0, 0, null_mut()) })?;
                    }
                } else {
                    ok(unsafe { DeleteService(s.0) })?;
                }
            }
            Ok(())
        })();
        if let Err(rollback) = rollback {
            return Err(e.context(format!("Service rollback failed: {rollback:#}")));
        }
        return Err(e);
    }
    if let Some(old) = old_copy
        && !replacing
        && !identical_path(&old, &source)
        && let Ok(_guards) = protected_parent(&old, false)
    {
        let _ = fs::remove_file(old);
    }
    Ok(())
}
fn uninstall() -> Result<()> {
    let _maintenance = Maintenance::lock()?;
    let scm = Sc::manager(SC_MANAGER_CONNECT)?;
    if let Some(service) =
        scm.service(DELETE | SERVICE_QUERY_STATUS | SERVICE_QUERY_CONFIG | SERVICE_STOP)?
    {
        let image = service.config()?.installed_copy();
        service.stop()?;
        ok(unsafe { DeleteService(service.0) })?;
        drop(service);
        if let Some(image) = image
            && let Ok(_guards) = protected_parent(&image, false)
        {
            let _ = fs::remove_file(image);
        }
    }
    Ok(())
}
pub(crate) fn run(mode: &str, args: &[OsString]) -> Result<()> {
    let (mut target, mut sid, mut attempted) = (None, None, false);
    let mut args = args.iter();
    while let Some(flag) = args.next() {
        match flag.to_str() {
            Some("--target") if mode == "--install-service" && target.is_none() => {
                target = Some(PathBuf::from(args.next().context("Missing --target path")?))
            }
            Some("--user-sid")
                if matches!(mode, "--install-service" | "--fs-service") && sid.is_none() =>
            {
                sid = Some(canonical_sid(
                    args.next()
                        .and_then(|v| v.to_str())
                        .context("Missing --user-sid")?,
                )?)
            }
            Some("--elevated-child")
                if matches!(mode, "--install-service" | "--uninstall-service") && !attempted =>
            {
                attempted = true
            }
            _ => bail!("Unexpected argument for {mode}"),
        }
    }
    ensure!(
        !attempted || elevated(),
        "Service command requires an elevated token"
    );
    match mode {
        "--fs-service" => dispatch(sid.map_or_else(user_sid, Ok)?),
        "--install-service" => {
            let target = std::path::absolute(target.map_or_else(default_target, Ok)?)?;
            valid_target(&target)?;
            let sid = if elevated() {
                sid.map_or_else(user_sid, Ok)?
            } else {
                user_sid()?
            };
            if elevated() {
                install(&target, &sid)
            } else {
                elevate(&[
                    mode.as_ref(),
                    "--target".as_ref(),
                    target.as_os_str(),
                    "--user-sid".as_ref(),
                    sid.as_ref(),
                    "--elevated-child".as_ref(),
                ])
            }
        }
        "--uninstall-service" => {
            if elevated() {
                uninstall()
            } else {
                elevate(&[mode.as_ref(), "--elevated-child".as_ref()])
            }
        }
        _ => bail!("Unexpected arguments for {mode}"),
    }
}

#[cfg(test)]
mod tests {
    use super::super::{ntfs_mft::tests::fixture_manager, platform::DirEntryInfo};
    use super::*;
    use std::sync::Barrier;
    #[test]
    fn pipe_round_trip_concurrency_read_only_protocol_and_shutdown() {
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let name = format!(r"\\.\pipe\pi-prime-fs-test-{}-{nonce}", std::process::id());
        let sid = user_sid().unwrap();
        let manager = fixture_manager();
        let stop = AtomicBool::new(false);
        let connect = || MftClient::connect(&name, CONNECT_MS, Some(std::process::id())).unwrap();
        struct Shutdown<'a>(&'a AtomicBool);
        impl Drop for Shutdown<'_> {
            fn drop(&mut self) {
                self.0.store(true, Ordering::Relaxed);
            }
        }
        std::thread::scope(|s| {
            let (ready, rx) = mpsc::sync_channel(1);
            let server =
                s.spawn(|| serve(&name, &sid, &manager, &stop, move || Ok(ready.send(())?)));
            let shutdown = Shutdown(&stop);
            rx.recv_timeout(Duration::from_secs(5)).unwrap();
            let mut client = connect();
            let end = Instant::now() + Duration::from_secs(5);
            let budget = Budget {
                deadline: Some(end),
                cancel: None,
            };
            assert_eq!(client.ping(end).unwrap(), VERSION);
            let du = client
                .request::<Du>(json!({"op":"du","path":r"Q:\Lab","max_depth":0}), budget)
                .unwrap()
                .result
                .unwrap();
            assert_eq!(du.backend, "mft_service");
            assert_eq!(du.totals.file_count, 5);
            assert!(du.entries.is_empty());
            for mode in ["entries", "count", "measure", "group_ext"] {
                let result = client
                    .request::<TreeQueryResult>(
                        json!({"op":"query_tree","path":r"Q:\Lab","mode":mode,
                    "sort_by":"size","descending":true,"limit":1}),
                        budget,
                    )
                    .unwrap()
                    .result
                    .unwrap();
                assert_eq!(result.backend, "mft_service");
                assert!(result.total_matched > 1);
                assert_eq!(result.entries.len(), usize::from(mode == "entries"));
            }
            let ls = client
                .request::<Vec<DirEntryInfo>>(json!({"op":"ls_dir","path":r"Q:\Lab"}), budget)
                .unwrap()
                .result
                .unwrap();
            assert!(
                ls.iter()
                    .any(|e| e.name == "large" && e.allocated_size == 1024)
            );
            let walk = client
                .request::<Vec<MftTreeEntry>>(json!({"op":"walk_dir","path":r"Q:\Lab"}), budget)
                .unwrap()
                .result
                .unwrap();
            assert_eq!(walk.len(), 8);
            assert!(
                walk.iter()
                    .any(|row| row.parent != 0 && row.info.name == "alias")
            );
            for p in [r"\\server\share", r"Q:\Lab\junction"] {
                assert!(
                    client
                        .request::<Vec<MftTreeEntry>>(json!({"op":"walk_dir","path":p}), budget)
                        .unwrap()
                        .result
                        .is_none()
                );
            }
            for op in ["write", "read_file", "exec", "notify_write"] {
                assert!(
                    client
                        .request::<Value>(json!({"op":op,"path":r"Q:\Lab"}), budget)
                        .is_err()
                );
            }
            let barrier = Barrier::new(8);
            std::thread::scope(|clients| {
                for _ in 0..8 {
                    clients.spawn(|| {
                        barrier.wait();
                        let mut c = connect();
                        let stats = c
                            .request::<Value>(json!({"op":"stats"}), budget)
                            .unwrap()
                            .result
                            .unwrap();
                        assert_eq!(stats["backend"], "mft_service");
                        assert_eq!(stats["loaded_volumes"], 1);
                        assert!(stats["total_mft_nodes"].as_u64().unwrap() > 0);
                        assert!(stats["usn_sync_count"].is_number());
                    });
                }
            });
            assert!(MftClient::connect(&name, CONNECT_MS, Some(0)).is_err());
            drop(shutdown);
            // An idle persistent client must not keep the SCM worker alive.
            server.join().unwrap().unwrap();
            assert!(client.ping(end).is_err());
        });
    }
    #[test]
    fn service_arguments_round_trip_and_reject_unsafe_paths_and_sids() {
        let args = [
            OsStr::new(r"C:\Program Files\tool.exe"),
            OsStr::new("--fs-service"),
            OsStr::new(r#"a\"b c\\"#),
            OsStr::new(""),
        ];
        let cmd = quoted(&args);
        let mut n = 0;
        let argv = unsafe { (shell32().unwrap().argv)(cmd.as_ptr(), &mut n) };
        assert!(!argv.is_null());
        let _release = Local(argv.cast());
        assert_eq!(n as usize, args.len());
        for (i, arg) in args.iter().enumerate() {
            let expected = wide(arg);
            assert_eq!(
                unsafe { std::slice::from_raw_parts(*argv.add(i), expected.len()) },
                expected
            );
        }
        assert!(canonical_sid("S-1-5-18)(A;;GA;;;WD)").is_err());
        assert!(valid_target(Path::new(r"\\server\share\svc.exe")).is_err());
        assert!(valid_target(Path::new(r"C:\bin\other:svc.exe")).is_err());
        assert!(valid_target(Path::new("relative.exe")).is_err());
        assert!(valid_target(Path::new(r"C:\ProgramData\pi-prime\svc.exe")).is_ok());
    }
}
