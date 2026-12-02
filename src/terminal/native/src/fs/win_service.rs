//! Local SCM lifecycle and the read-only metadata pipe. The service dispatches
//! only volume graph queries. Filesystem fallback and content indexing run in the client.
use super::ntfs_mft::{self, MftTreeEntry, NtfsVolumeManager, QueryPolicy};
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
// Explicit client access mask for the metadata named pipe WITHOUT FILE_CREATE_PIPE_INSTANCE (0x4):
// FILE_READ_DATA (0x1) | FILE_WRITE_DATA (0x2) | FILE_READ_ATTRIBUTES (0x80)
// | FILE_WRITE_ATTRIBUTES (0x100) | SYNCHRONIZE (0x100000).
// Server ACE grants 0x0012019b (adding FILE_READ_EA, FILE_WRITE_EA, READ_CONTROL, still excluding 0x4).
const PIPE_CLIENT_OPEN_ACCESS: u32 =
    FILE_READ_DATA | FILE_WRITE_DATA | FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES | SYNCHRONIZE;
const PIPE_OWNER_SDDL_MASK: &str = "0x0012019b";

fn default_true() -> bool {
    true
}

fn env_strict_acl() -> bool {
    std::env::var("PI_PRIME_MFT_STRICT_ACL")
        .ok()
        .is_some_and(|v| {
            matches!(
                v.trim().to_ascii_lowercase().as_str(),
                "1" | "true" | "yes" | "on"
            )
        })
}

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
    #[serde(rename = "shell_du_v2")]
    DuV2 {
        path: PathBuf,
        #[serde(default = "default_true")]
        strict_acl: bool,
        #[serde(default)]
        warm_only: bool,
        #[serde(default)]
        trigger_warm: bool,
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
    #[serde(rename = "query_tree_v2")]
    QueryTreeV2 {
        path: PathBuf,
        #[serde(default = "default_true")]
        strict_acl: bool,
        #[serde(default)]
        warm_only: bool,
        #[serde(default)]
        trigger_warm: bool,
        #[serde(flatten)]
        options: TreeQueryOptions,
    },
    LsDir {
        path: PathBuf,
    },
    WalkDir {
        path: PathBuf,
    },
    #[serde(rename = "walk_dir_v2")]
    WalkDirV2 {
        path: PathBuf,
        #[serde(default = "default_true")]
        strict_acl: bool,
        #[serde(default)]
        warm_only: bool,
        #[serde(default)]
        trigger_warm: bool,
    },
}
#[derive(Debug)]
struct AuthDenied(io::Error);
impl std::fmt::Display for AuthDenied {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.0)
    }
}
impl std::error::Error for AuthDenied {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        Some(&self.0)
    }
}
fn is_access_denied(err: &anyhow::Error) -> bool {
    err.chain().any(|cause| {
        cause.downcast_ref::<io::Error>().is_some_and(|io_err| {
            io_err.kind() == io::ErrorKind::PermissionDenied
                || io_err.raw_os_error() == Some(ERROR_ACCESS_DENIED as i32)
        })
    })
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
        Err(e) => {
            let code = if e.is::<AuthDenied>() {
                Some("auth_denied")
            } else if is_access_denied(&e) {
                Some("access_denied")
            } else {
                None
            };
            match code {
                Some(code) => send(
                    w,
                    &json!({"id":id,"ok":false,"code":code,"error":e.to_string()}),
                ),
                None => send(w, &json!({"id":id,"ok":false,"error":e.to_string()})),
            }
        }
    }
}

/// Explicit caller authorization context passed into every NTFS volume graph query.
/// Missing or un-impersonated worker contexts cannot compile or silently bypass checks.
#[derive(Clone)]
pub(super) enum CallerAuth {
    Token(Arc<OwnedHandle>),
    CurrentProcess,
    #[cfg(test)]
    TestBypass,
}

thread_local! {
    static ACTIVE_TOKENS: RefCell<Vec<Option<Arc<OwnedHandle>>>> = const { RefCell::new(Vec::new()) };
}

fn token_raw(tok: Option<&Arc<OwnedHandle>>) -> HANDLE {
    tok.map_or(null_mut(), |h| h.as_raw_handle().cast())
}

/// Non-`Send` RAII proof that the current OS thread is actively executing under `CallerAuth`.
/// Maintains a per-thread token stack so nested Rayon tasks and cross-client work stealing on
/// a shared thread pool always run under their own caller token and restore the enclosing token.
pub(super) struct ImpersonationGuard {
    #[cfg(test)]
    bypass: bool,
    _not_send: std::marker::PhantomData<*mut ()>,
}

impl Drop for ImpersonationGuard {
    fn drop(&mut self) {
        ACTIVE_TOKENS.with_borrow_mut(|stack| {
            let popped = stack.pop().flatten();
            let prev = stack.last().and_then(|t| t.as_ref());
            let popped_raw = token_raw(popped.as_ref());
            let prev_raw = token_raw(prev);
            if popped_raw != prev_raw && unsafe { SetThreadToken(null_mut(), prev_raw) } == 0 {
                std::process::abort();
            }
        });
    }
}

impl CallerAuth {
    pub(super) fn impersonate(&self) -> Result<ImpersonationGuard> {
        let (next, bypass) = match self {
            Self::Token(tok) => (Some(Arc::clone(tok)), false),
            Self::CurrentProcess => (None, false),
            #[cfg(test)]
            Self::TestBypass => (None, true),
        };
        #[cfg(not(test))]
        let _ = bypass;
        ACTIVE_TOKENS.with_borrow_mut(|stack| -> Result<()> {
            let prev_raw = token_raw(stack.last().and_then(|t| t.as_ref()));
            let next_raw = token_raw(next.as_ref());
            if prev_raw != next_raw {
                ok(unsafe { SetThreadToken(null_mut(), next_raw) })?;
            }
            stack.push(next);
            Ok(())
        })?;
        Ok(ImpersonationGuard {
            #[cfg(test)]
            bypass,
            _not_send: std::marker::PhantomData,
        })
    }
}

fn verify_handle_identity(handle: &OwnedHandle, serial: u64, reference: u64) -> Result<()> {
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

/// Authorize the root path against the caller's token using a verbatim `\\?\` path
/// (preserving trailing dots and >260-char paths) and return the verified handle for
/// relative child opens.
pub(super) fn open_client_root(
    guard: &ImpersonationGuard,
    path: &Path,
    serial: u64,
    reference: u64,
    dir: bool,
) -> Result<Option<OwnedHandle>> {
    #[cfg(test)]
    if guard.bypass {
        return Ok(None);
    }
    let _ = guard;
    let name = super::platform::wide_exact(path)?;
    let handle = owned(unsafe {
        CreateFileW(
            name.as_ptr(),
            if dir {
                FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | SYNCHRONIZE
            } else {
                FILE_READ_ATTRIBUTES | SYNCHRONIZE
            },
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            null_mut(),
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            null_mut(),
        )
    })?;
    verify_handle_identity(&handle, serial, reference)?;
    Ok(Some(handle))
}

/// Authorize a direct child relative to an already-verified parent directory handle via
/// NT native `NtOpenFile` (exact raw UTF-16 component, kernel ACL/TRAVERSE/reparse checks).
pub(super) fn open_client_child(
    guard: &ImpersonationGuard,
    parent: Option<&OwnedHandle>,
    name_utf16: &[u16],
    serial: u64,
    reference: u64,
    dir: bool,
) -> Result<Option<OwnedHandle>> {
    #[cfg(test)]
    if guard.bypass {
        return Ok(None);
    }
    let _ = guard;
    let parent = parent.context("Missing verified parent handle")?;
    let access = if dir {
        FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | SYNCHRONIZE
    } else {
        FILE_READ_ATTRIBUTES | SYNCHRONIZE
    };
    let handle = super::platform::open_dir_child_access(parent, name_utf16, access, dir)?;
    // Always verify volume serial, file reference, and absence of reparse attributes
    // (including catching cross-volume Shadow Bind Links which omit FILE_ATTRIBUTE_REPARSE_POINT).
    verify_handle_identity(&handle, serial, reference)?;
    Ok(Some(handle))
}

fn access_denied() -> io::Error {
    io::Error::from_raw_os_error(ERROR_ACCESS_DENIED as i32)
}

/// Fail-closed validation of an impersonated client token:
/// requires Mandatory Integrity Level >= Medium (S-1-16-8192), non-AppContainer,
/// and zero restricting SIDs (rejecting sandboxed/restricted tokens even for the owner SID,
/// while permitting standard Medium-IL UAC split tokens).
fn validate_client_token(tok: &OwnedHandle) -> io::Result<()> {
    let raw = tok.as_raw_handle().cast();

    // 1. Mandatory Integrity Level >= SECURITY_MANDATORY_MEDIUM_RID (0x2000).
    let mut size = 0u32;
    unsafe {
        GetTokenInformation(raw, TokenIntegrityLevel, null_mut(), 0, &mut size);
    }
    if (size as usize) < size_of::<TOKEN_MANDATORY_LABEL>() {
        return Err(access_denied());
    }
    let mut buf = vec![0usize; (size as usize).div_ceil(size_of::<usize>())];
    ok(unsafe {
        GetTokenInformation(
            raw,
            TokenIntegrityLevel,
            buf.as_mut_ptr().cast(),
            size,
            &mut size,
        )
    })
    .map_err(|_| access_denied())?;
    let label = unsafe { &*buf.as_ptr().cast::<TOKEN_MANDATORY_LABEL>() };
    let sid = label.Label.Sid;
    if sid.is_null() || unsafe { IsValidSid(sid) } == 0 {
        return Err(access_denied());
    }
    let auth = unsafe { &*GetSidIdentifierAuthority(sid) };
    if auth.Value != [0, 0, 0, 0, 0, 16] {
        return Err(access_denied());
    }
    let sub_count = unsafe { *GetSidSubAuthorityCount(sid) };
    if sub_count == 0 {
        return Err(access_denied());
    }
    let rid = unsafe { *GetSidSubAuthority(sid, u32::from(sub_count - 1)) };
    if rid < SECURITY_MANDATORY_MEDIUM_RID as u32 {
        return Err(access_denied());
    }

    // 2. Reject AppContainer tokens (UWP / MSIX / Edge / sandboxed workers).
    let mut is_app_container = 1u32;
    let mut app_size = size_of::<u32>() as u32;
    ok(unsafe {
        GetTokenInformation(
            raw,
            TokenIsAppContainer,
            (&mut is_app_container as *mut u32).cast(),
            app_size,
            &mut app_size,
        )
    })
    .map_err(|_| access_denied())?;
    if is_app_container != 0 {
        return Err(access_denied());
    }

    // 3. Reject tokens carrying restricting SIDs (fail-closed on query failure, unlike IsTokenRestricted).
    let mut rs_size = 0u32;
    unsafe {
        GetTokenInformation(raw, TokenRestrictedSids, null_mut(), 0, &mut rs_size);
    }
    if (rs_size as usize) < size_of::<u32>() {
        return Err(access_denied());
    }
    let mut rs_buf = vec![
        0usize;
        (rs_size as usize)
            .max(size_of::<TOKEN_GROUPS>())
            .div_ceil(size_of::<usize>())
    ];
    ok(unsafe {
        GetTokenInformation(
            raw,
            TokenRestrictedSids,
            rs_buf.as_mut_ptr().cast(),
            rs_size,
            &mut rs_size,
        )
    })
    .map_err(|_| access_denied())?;
    let restricted_count = unsafe { (*rs_buf.as_ptr().cast::<TOKEN_GROUPS>()).GroupCount };
    if restricted_count != 0 {
        return Err(access_denied());
    }

    Ok(())
}

impl Connection {
    fn caller_auth(&self) -> Result<CallerAuth> {
        #[cfg(test)]
        if self.fixture {
            return Ok(CallerAuth::TestBypass);
        }
        ok(unsafe { ImpersonateNamedPipeClient(self.pipe.raw()) }).map_err(AuthDenied)?;
        struct Revert;
        impl Drop for Revert {
            fn drop(&mut self) {
                if unsafe { RevertToSelf() } == 0 {
                    std::process::abort()
                }
            }
        }
        let _revert = Revert;
        let mut raw_tok = null_mut();
        ok(unsafe {
            OpenThreadToken(
                GetCurrentThread(),
                TOKEN_IMPERSONATE | TOKEN_DUPLICATE | TOKEN_QUERY,
                1,
                &mut raw_tok,
            )
        })
        .map_err(AuthDenied)?;
        let raw_tok = owned(raw_tok).map_err(AuthDenied)?;
        validate_client_token(&raw_tok).map_err(AuthDenied)?;
        let mut dup_tok = null_mut();
        ok(unsafe {
            DuplicateTokenEx(
                raw_tok.as_raw_handle().cast(),
                TOKEN_IMPERSONATE | TOKEN_QUERY,
                null_mut(),
                SecurityImpersonation,
                TokenImpersonation,
                &mut dup_tok,
            )
        })
        .map_err(AuthDenied)?;
        Ok(CallerAuth::Token(Arc::new(
            owned(dup_tok).map_err(AuthDenied)?,
        )))
    }
}
struct Connection {
    #[cfg(test)]
    fixture: bool,
    pipe: Pipe,
    busy: AtomicBool,
    cancel: AtomicBool,
}
fn handle(
    client: &Connection,
    service_strict_acl: bool,
    manager: &NtfsVolumeManager,
    stop: &AtomicBool,
    service_stop: Option<&'static AtomicBool>,
) -> Result<()> {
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
                &json!({"id":id,"ok":true,"protocol_version":1,"version":VERSION,"strict_acl":service_strict_acl}),
            )?,
            Operation::Stats => {
                let result = client.caller_auth().map(|_auth| {
                    let mut stats = manager.stats();
                    stats["backend"] = json!("mft_service");
                    stats["strict_acl"] = json!(service_strict_acl);
                    Some(stats)
                });
                answer(&mut writer, id, result)?;
            }
            Operation::Du { path, options } => {
                // Legacy v1 clients expect strict per-directory ACL checks and synchronous loads.
                let result = client
                    .caller_auth()
                    .and_then(|auth| {
                        manager.query(&path, cancel, |g| {
                            g.du(&path, &options, &auth, true, cancel)
                        })
                    })
                    .map(|r| {
                        r.map(|mut du| {
                            du.backend = "mft_service".into();
                            du
                        })
                    });
                answer(&mut writer, id, result)?;
            }
            Operation::DuV2 {
                path,
                strict_acl,
                warm_only,
                trigger_warm,
                options,
            } => {
                let effective_strict = service_strict_acl || strict_acl;
                let policy = QueryPolicy {
                    warm_only,
                    trigger_warm,
                };
                let result = client
                    .caller_auth()
                    .and_then(|auth| {
                        manager.query_with(&path, policy, cancel, service_stop, |g| {
                            g.du(&path, &options, &auth, effective_strict, cancel)
                        })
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
                let result = client.caller_auth().and_then(|auth| {
                    manager.query(&path, cancel, |g| {
                        g.query_tree(&path, &options, &auth, true, cancel)
                    })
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
                let result = client.caller_auth().and_then(|auth| {
                    manager.query(&path, cancel, |g| {
                        g.query_tree(&path, &options, &auth, true, cancel)
                    })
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
            Operation::QueryTreeV2 {
                path,
                strict_acl,
                warm_only,
                trigger_warm,
                options,
            } => {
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
                let effective_strict = service_strict_acl || strict_acl;
                let policy = QueryPolicy {
                    warm_only,
                    trigger_warm,
                };
                let result = client.caller_auth().and_then(|auth| {
                    manager.query_with(&path, policy, cancel, service_stop, |g| {
                        g.query_tree(&path, &options, &auth, effective_strict, cancel)
                    })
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
                client
                    .caller_auth()
                    .and_then(|auth| manager.query(&path, cancel, |g| g.ls_dir(&path, &auth))),
            )?,
            Operation::WalkDir { path } => answer(
                &mut writer,
                id,
                client.caller_auth().and_then(|auth| {
                    manager.query(&path, cancel, |g| g.walk_tree(&path, &auth, true, cancel))
                }),
            )?,
            Operation::WalkDirV2 {
                path,
                strict_acl,
                warm_only,
                trigger_warm,
            } => {
                let effective_strict = service_strict_acl || strict_acl;
                let policy = QueryPolicy {
                    warm_only,
                    trigger_warm,
                };
                answer(
                    &mut writer,
                    id,
                    client.caller_auth().and_then(|auth| {
                        manager.query_with(&path, policy, cancel, service_stop, |g| {
                            g.walk_tree(&path, &auth, effective_strict, cancel)
                        })
                    }),
                )?;
            }
        }
        client.busy.store(false, Ordering::Relaxed);
    }
}

fn pipe_sddl(sid: &str) -> Result<String> {
    Ok(format!(
        "D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;{PIPE_OWNER_SDDL_MASK};;;{})S:(ML;;NWNR;;;ME)",
        canonical_sid(sid)?
    ))
}

fn serve(
    name: &str,
    sid: &str,
    strict_acl: bool,
    manager: &NtfsVolumeManager,
    stop: &AtomicBool,
    service_stop: Option<&'static AtomicBool>,
    ready: impl FnOnce() -> Result<()>,
) -> Result<()> {
    #[cfg(test)]
    let fixture = name != PIPE_NAME;
    // In production the service runs as LocalSystem (granted GA), so the owner ACE excludes
    // FILE_CREATE_PIPE_INSTANCE (0x4). Unprivileged test fixtures run as the owner SID itself
    // and need to create multiple listening instances for concurrency tests.
    let sddl = {
        #[cfg(test)]
        if fixture && !elevated() {
            format!(
                "D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;{})S:(ML;;NWNR;;;ME)",
                canonical_sid(sid)?
            )
        } else {
            pipe_sddl(sid)?
        }
        #[cfg(not(test))]
        {
            pipe_sddl(sid)?
        }
    };
    let sd = descriptor(&sddl)?;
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
                let budget = Budget {
                    cancel: Some(stop),
                    deadline: None,
                };
                if let Err(e) = next.io(budget, |ov| unsafe { ConnectNamedPipe(next.raw(), ov) }) {
                    if stop.load(Ordering::Relaxed) {
                        break;
                    }
                    // A client may connect and immediately close the pipe before ConnectNamedPipe
                    // completes (ERROR_NO_DATA / ERROR_PIPE_NOT_CONNECTED / ERROR_BROKEN_PIPE).
                    // Swap in a fresh listening instance before dropping the dead handle so one
                    // transient client disconnect never tears down the service.
                    if matches!(
                        e.raw_os_error(),
                        Some(c)
                            if c == ERROR_NO_DATA as i32
                                || c == ERROR_PIPE_NOT_CONNECTED as i32
                                || c == ERROR_BROKEN_PIPE as i32
                                || c == ERROR_OPERATION_ABORTED as i32
                    ) {
                        let listening = listen(&name, &sd, false)?;
                        drop(std::mem::replace(&mut next, listening));
                        continue;
                    }
                    return Err(e.into());
                }
                // Keep ownership of the name between connections.
                let listening = listen(&name, &sd, false)?;
                let accepted = std::mem::replace(&mut next, listening);
                let at_capacity = {
                    let mut list = clients.lock().unwrap();
                    list.retain(|weak| weak.strong_count() > 0);
                    list.len() >= 64
                };
                if at_capacity {
                    // Fail fast when saturated instead of leaving a newly connected client blocked.
                    drop(accepted);
                    continue;
                }
                let connected = Arc::new(Connection {
                    #[cfg(test)]
                    fixture,
                    pipe: accepted,
                    busy: false.into(),
                    cancel: false.into(),
                });
                clients.lock().unwrap().push(Arc::downgrade(&connected));
                std::thread::Builder::new().spawn_scoped(scope, move || {
                    let _ = handle(&connected, strict_acl, manager, stop, service_stop);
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
    #[serde(default)]
    code: Option<String>,
    version: Option<String>,
    protocol_version: Option<u32>,
    #[serde(default)]
    strict_acl: Option<bool>,
}
struct MftClient {
    pipe: Pipe,
    next: u64,
}
#[derive(Debug)]
struct QueryError {
    message: String,
    code: Option<String>,
}
impl std::fmt::Display for QueryError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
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
                    PIPE_CLIENT_OPEN_ACCESS,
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
            return Err(QueryError {
                message: reply
                    .error
                    .unwrap_or_else(|| "Metadata query failed".into()),
                code: reply.code,
            }
            .into());
        }
        Ok(reply)
    }
    fn ping_info(&mut self, deadline: Instant) -> Result<(String, Option<bool>)> {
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
        let version = r.version.context("Missing service version")?;
        Ok((version, r.strict_acl))
    }
    #[cfg(test)]
    fn ping(&mut self, deadline: Instant) -> Result<String> {
        self.ping_info(deadline).map(|(v, _)| v)
    }
}

enum RemoteOutcome<T> {
    Value(T),
    /// Service responded cleanly with `null` (e.g. cold warm_only miss or unsupported volume).
    Miss,
    /// Service was unreachable or failed during transport.
    Unavailable,
    LegacyUnsupported,
    AuthDenied,
    AccessDenied,
}

fn remote_outcome<T: DeserializeOwned>(
    request: Value,
    retry_on_disconnect: bool,
    cancel: &AtomicBool,
) -> Result<RemoteOutcome<T>> {
    thread_local! { static CLIENT:RefCell<Option<MftClient>> = const {RefCell::new(None)}; }
    let attempts = if retry_on_disconnect { 2 } else { 1 };
    CLIENT.with_borrow_mut(|slot| {
        for _ in 0..attempts {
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
                Ok(reply) => {
                    return Ok(match reply.result {
                        Some(v) => RemoteOutcome::Value(v),
                        None => RemoteOutcome::Miss,
                    });
                }
                Err(e) => {
                    if let Some(qe) = e.downcast_ref::<QueryError>() {
                        return Ok(match qe.code.as_deref() {
                            Some("auth_denied") => RemoteOutcome::AuthDenied,
                            Some("access_denied") => RemoteOutcome::AccessDenied,
                            _ if qe.message == "Invalid metadata request" => {
                                RemoteOutcome::LegacyUnsupported
                            }
                            _ => RemoteOutcome::Unavailable,
                        });
                    }
                    *slot = None;
                }
            }
        }
        check_cancel(cancel)?;
        Ok(RemoteOutcome::Unavailable)
    })
}

fn remote<T: DeserializeOwned>(request: Value, cancel: &AtomicBool) -> Result<Option<T>> {
    match remote_outcome(request, true, cancel)? {
        RemoteOutcome::Value(v) => Ok(Some(v)),
        _ => Ok(None),
    }
}

fn installed_service_strict_acl() -> bool {
    match service_process_and_config() {
        Ok(None) => false,
        Ok(Some((_, Some(cfg)))) => cfg.strict_acl(),
        // Fail closed whenever SCM status or service configuration cannot be verified.
        Ok(Some((_, None))) | Err(_) => true,
    }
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
    warm_only: bool,
    trigger_warm: bool,
    cancel: &AtomicBool,
) -> Result<Option<TreeQueryResult>> {
    let Some(path_str) = path.to_str() else {
        return Ok(None);
    };
    let client_strict = env_strict_acl();
    let mut request = serde_json::to_value(opts)?;
    request["op"] = json!("query_tree_v2");
    request["path"] = json!(path_str);
    request["strict_acl"] = json!(client_strict);
    request["warm_only"] = json!(warm_only);
    request["trigger_warm"] = json!(trigger_warm);
    match remote_outcome(request, !warm_only, cancel)? {
        RemoteOutcome::Value(result) => return Ok(Some(result)),
        RemoteOutcome::AccessDenied => return Err(access_denied().into()),
        // Service already processed warm_only miss (including any background warm-up) or auth denial.
        RemoteOutcome::AuthDenied | RemoteOutcome::Miss => return Ok(None),
        RemoteOutcome::LegacyUnsupported if !warm_only => {
            // Backward compatibility with an older v0.1.10 service on HDDs.
            let mut legacy = serde_json::to_value(opts)?;
            legacy["op"] = json!("query_tree_attrs");
            legacy["path"] = json!(path_str);
            match remote_outcome(legacy, true, cancel)? {
                RemoteOutcome::Value(result) => return Ok(Some(result)),
                RemoteOutcome::AccessDenied => return Err(access_denied().into()),
                RemoteOutcome::AuthDenied | RemoteOutcome::Miss => return Ok(None),
                _ => {}
            }
        }
        RemoteOutcome::LegacyUnsupported | RemoteOutcome::Unavailable => {}
    }
    if elevated() {
        let auth = CallerAuth::CurrentProcess;
        let strict = client_strict || installed_service_strict_acl();
        let policy = QueryPolicy {
            warm_only,
            trigger_warm,
        };
        let result = ntfs_mft::local()
            .query_with(path, policy, cancel, None, |g| {
                g.query_tree(path, opts, &auth, strict, cancel)
            })
            .ok()
            .flatten();
        check_cancel(cancel)?;
        return Ok(result);
    }
    Ok(None)
}
pub(super) fn du(
    path: &Path,
    opts: &DuOptions,
    warm_only: bool,
    trigger_warm: bool,
    cancel: &AtomicBool,
) -> Result<Option<Du>> {
    let Some(path_str) = path.to_str() else {
        return Ok(None);
    };
    let client_strict = env_strict_acl();
    let mut request = serde_json::to_value(opts)?;
    request["op"] = json!("shell_du_v2");
    request["path"] = json!(path_str);
    request["strict_acl"] = json!(client_strict);
    request["warm_only"] = json!(warm_only);
    request["trigger_warm"] = json!(trigger_warm);
    match remote_outcome(request, !warm_only, cancel)? {
        RemoteOutcome::Value(result) => return Ok(Some(result)),
        // Preserve caller-token error_count handling in ops::du and avoid duplicate local warm-up.
        RemoteOutcome::AuthDenied | RemoteOutcome::AccessDenied | RemoteOutcome::Miss => {
            return Ok(None);
        }
        RemoteOutcome::LegacyUnsupported if !warm_only => {
            let mut legacy = serde_json::to_value(opts)?;
            legacy["op"] = json!(if opts.skip_hidden || opts.skip_root_hidden == Some(true) {
                "shell_du_attrs"
            } else {
                "shell_du"
            });
            legacy["path"] = json!(path_str);
            match remote_outcome(legacy, true, cancel)? {
                RemoteOutcome::Value(result) => return Ok(Some(result)),
                RemoteOutcome::AuthDenied | RemoteOutcome::AccessDenied | RemoteOutcome::Miss => {
                    return Ok(None);
                }
                _ => {}
            }
        }
        RemoteOutcome::LegacyUnsupported | RemoteOutcome::Unavailable => {}
    }
    if elevated() {
        let auth = CallerAuth::CurrentProcess;
        let strict = client_strict || installed_service_strict_acl();
        let policy = QueryPolicy {
            warm_only,
            trigger_warm,
        };
        let result = ntfs_mft::local()
            .query_with(path, policy, cancel, None, |g| {
                g.du(path, opts, &auth, strict, cancel)
            })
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
    let Some(path_str) = path.to_str() else {
        return Ok(None);
    };
    let kind = super::platform::storage_kind(path);
    if kind == super::platform::StorageKind::Network {
        return Ok(None);
    }
    let warm_only = kind != super::platform::StorageKind::Hdd;
    let trigger_warm = true;
    let client_strict = env_strict_acl();
    match remote_outcome(
        json!({
            "op":"walk_dir_v2",
            "path":path_str,
            "strict_acl":client_strict,
            "warm_only":warm_only,
            "trigger_warm":trigger_warm
        }),
        !warm_only,
        cancel,
    )? {
        RemoteOutcome::Value(entries) => return Ok(Some((entries, "mft_service"))),
        RemoteOutcome::AuthDenied | RemoteOutcome::AccessDenied | RemoteOutcome::Miss => {
            return Ok(None);
        }
        RemoteOutcome::LegacyUnsupported if !warm_only => {
            if let RemoteOutcome::Value(entries) =
                remote_outcome(json!({"op":"walk_dir","path":path_str}), true, cancel)?
            {
                return Ok(Some((entries, "mft_service")));
            }
        }
        RemoteOutcome::LegacyUnsupported | RemoteOutcome::Unavailable => {}
    }
    if elevated() {
        let auth = CallerAuth::CurrentProcess;
        let strict = client_strict || installed_service_strict_acl();
        let policy = QueryPolicy {
            warm_only,
            trigger_warm,
        };
        let result = ntfs_mft::local()
            .query_with(path, policy, cancel, None, |g| {
                g.walk_tree(path, &auth, strict, cancel)
            })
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
    fn metadata(target: &Path, sid: &str, strict_acl: bool) -> Self {
        let mut args: Vec<&OsStr> = vec![
            target.as_os_str(),
            "--fs-service".as_ref(),
            "--user-sid".as_ref(),
            sid.as_ref(),
        ];
        if strict_acl {
            args.push("--strict-acl".as_ref());
        }
        Self {
            command: quoted(&args),
            account: wide("LocalSystem"),
            kind: SERVICE_WIN32_OWN_PROCESS,
            start: SERVICE_AUTO_START,
            error_control: SERVICE_ERROR_NORMAL,
        }
    }
    fn parse_service_args(&self) -> Option<(PathBuf, Option<String>, bool)> {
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
        if args.len() < 2 || args[1] != "--fs-service" {
            return None;
        }
        let mut sid: Option<String> = None;
        let mut strict_acl = false;
        let mut i = 2;
        while i < args.len() {
            match args[i].to_str() {
                Some("--user-sid") if sid.is_none() => {
                    i += 1;
                    let raw = args.get(i)?.to_str()?;
                    sid = Some(canonical_sid(raw).ok()?);
                }
                Some("--strict-acl") if !strict_acl => {
                    strict_acl = true;
                }
                _ => return None,
            }
            i += 1;
        }
        let path = PathBuf::from(&args[0]);
        valid_target(&path).ok()?;
        Some((path, sid, strict_acl))
    }
    // An administrator may have repurposed the SCM entry. Its configuration
    // can be replaced, but only an identifiable installed copy is ours to remove.
    fn installed_copy(&self) -> Option<PathBuf> {
        self.parse_service_args().map(|(path, _, _)| path)
    }
    fn user_sid(&self) -> Option<String> {
        self.parse_service_args().and_then(|(_, sid, _)| sid)
    }
    fn strict_acl(&self) -> bool {
        self.parse_service_args()
            .is_some_and(|(_, _, strict)| strict)
    }
    fn is_local_system(&self) -> bool {
        let n = self
            .account
            .iter()
            .position(|&c| c == 0)
            .unwrap_or(self.account.len());
        let name = String::from_utf16_lossy(&self.account[..n]);
        let trimmed = name.trim();
        trimmed.is_empty()
            || trimmed.eq_ignore_ascii_case("LocalSystem")
            || trimmed.eq_ignore_ascii_case(r".\LocalSystem")
            || trimmed.eq_ignore_ascii_case(r"NT AUTHORITY\SYSTEM")
    }
    fn is_managed_by(&self, caller_sid: &str) -> Option<PathBuf> {
        if self.kind != SERVICE_WIN32_OWN_PROCESS
            || self.start != SERVICE_AUTO_START
            || self.error_control != SERVICE_ERROR_NORMAL
            || !self.is_local_system()
            || self.user_sid().as_deref() != Some(caller_sid)
        {
            return None;
        }
        self.installed_copy()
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
fn service_process_and_config()
-> io::Result<Option<(SERVICE_STATUS_PROCESS, Option<ServiceConfig>)>> {
    let scm = Sc::manager(SC_MANAGER_CONNECT)?;
    match scm.service(SERVICE_QUERY_STATUS | SERVICE_QUERY_CONFIG) {
        Ok(Some(s)) => {
            let st = s.status()?;
            let cfg = s.config().ok();
            Ok(Some((st, cfg)))
        }
        Ok(None) => Ok(None),
        Err(e) if e.raw_os_error() == Some(ERROR_ACCESS_DENIED as i32) => scm
            .service(SERVICE_QUERY_STATUS)?
            .map(|s| Ok((s.status()?, None)))
            .transpose(),
        Err(e) => Err(e),
    }
}
fn service_process() -> io::Result<Option<SERVICE_STATUS_PROCESS>> {
    service_process_and_config().map(|opt| opt.map(|(st, _)| st))
}
fn classify_pipe_error(err: &anyhow::Error) -> &'static str {
    for cause in err.chain() {
        if let Some(io_err) = cause.downcast_ref::<io::Error>() {
            if let Some(code) = io_err.raw_os_error() {
                let code = code as u32;
                if code == ERROR_ACCESS_DENIED {
                    return "access_denied";
                }
                if code == ERROR_PIPE_BUSY {
                    return "busy";
                }
                if code == ERROR_SEM_TIMEOUT || code == WAIT_TIMEOUT {
                    return "timeout";
                }
            }
            if io_err.kind() == io::ErrorKind::TimedOut {
                return "timeout";
            }
        }
    }
    let msg = err.to_string();
    if msg.contains("timed out") || msg.contains("Timed out") {
        return "timeout";
    }
    "unavailable"
}

fn parse_semver(input: &str) -> Option<([&str; 3], Option<Vec<&str>>)> {
    let trimmed = input.trim();
    let trimmed = trimmed.strip_prefix('v').unwrap_or(trimmed);
    let without_build = match trimmed.split_once('+') {
        Some((head, build)) => {
            if build.is_empty()
                || build.split('.').any(|id| {
                    id.is_empty() || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
                })
            {
                return None;
            }
            head
        }
        None => trimmed,
    };
    let (core, pre) = match without_build.split_once('-') {
        Some((c, p)) => (c, Some(p)),
        None => (without_build, None),
    };
    let mut parts = core.split('.');
    let major = parts.next()?;
    let minor = parts.next()?;
    let patch = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    let valid_num = |s: &str| {
        !s.is_empty()
            && s.bytes().all(|b| b.is_ascii_digit())
            && (s.len() == 1 || !s.starts_with('0'))
    };
    if !valid_num(major) || !valid_num(minor) || !valid_num(patch) {
        return None;
    }
    let prerelease = match pre {
        None => None,
        Some(p) => {
            let ids: Vec<&str> = p.split('.').collect();
            if ids.is_empty() {
                return None;
            }
            for id in &ids {
                if id.is_empty() || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
                    return None;
                }
                if id.bytes().all(|b| b.is_ascii_digit()) && id.len() > 1 && id.starts_with('0') {
                    return None;
                }
            }
            Some(ids)
        }
    };
    Some(([major, minor, patch], prerelease))
}

fn cmp_decimal(a: &str, b: &str) -> std::cmp::Ordering {
    a.len().cmp(&b.len()).then_with(|| a.cmp(b))
}

fn compare_semver(a: &str, b: &str) -> Option<std::cmp::Ordering> {
    use std::cmp::Ordering;
    let (ca, pa) = parse_semver(a)?;
    let (cb, pb) = parse_semver(b)?;
    for i in 0..3 {
        let ord = cmp_decimal(ca[i], cb[i]);
        if ord != Ordering::Equal {
            return Some(ord);
        }
    }
    match (pa, pb) {
        (None, None) => Some(Ordering::Equal),
        (None, Some(_)) => Some(Ordering::Greater),
        (Some(_), None) => Some(Ordering::Less),
        (Some(ia), Some(ib)) => {
            for (xa, xb) in ia.iter().zip(ib.iter()) {
                if xa == xb {
                    continue;
                }
                let na = xa.bytes().all(|c| c.is_ascii_digit());
                let nb = xb.bytes().all(|c| c.is_ascii_digit());
                return Some(match (na, nb) {
                    (true, true) => cmp_decimal(xa, xb),
                    (true, false) => Ordering::Less,
                    (false, true) => Ordering::Greater,
                    (false, false) => xa.cmp(xb),
                });
            }
            Some(ia.len().cmp(&ib.len()))
        }
    }
}

pub(super) fn status() -> Value {
    let mut query = service_process_and_config();
    if matches!(
        &query,
        Ok(Some((p, _))) if p.dwCurrentState == SERVICE_START_PENDING
    ) {
        let wait_end = Instant::now() + Duration::from_millis(500);
        while Instant::now() < wait_end {
            std::thread::sleep(Duration::from_millis(25));
            query = service_process_and_config();
            if !matches!(
                &query,
                Ok(Some((p, _))) if p.dwCurrentState == SERVICE_START_PENDING
            ) {
                break;
            }
        }
    }
    let current_sid = user_sid().ok();
    let managed = match &query {
        Ok(Some((_, Some(cfg)))) => current_sid
            .as_deref()
            .is_some_and(|sid| cfg.is_managed_by(sid).is_some()),
        // If the service exists but SCM denies SERVICE_QUERY_CONFIG, fail closed so we never
        // loop UAC against an administrator-locked or custom service.
        Ok(Some((_, None))) => false,
        _ => true,
    };
    let service_state = match &query {
        Ok(None) => "absent",
        Ok(Some((p, cfg))) => match p.dwCurrentState {
            SERVICE_RUNNING => "running",
            SERVICE_STOPPED => match cfg {
                Some(c) if c.start == SERVICE_DISABLED => "disabled",
                Some(c) if c.user_sid().as_deref() != current_sid.as_deref() => "other_account",
                Some(c)
                    if c.start != SERVICE_AUTO_START
                        || !c.is_local_system()
                        || c.kind != SERVICE_WIN32_OWN_PROCESS
                        || c.installed_copy().is_none() =>
                {
                    "custom"
                }
                _ => "stopped",
            },
            SERVICE_START_PENDING
            | SERVICE_STOP_PENDING
            | SERVICE_CONTINUE_PENDING
            | SERVICE_PAUSE_PENDING => "pending",
            _ => "unknown",
        },
        Err(_) => "unknown",
    };
    let installed = match &query {
        Ok(p) => p.is_some(),
        Err(e) => e.raw_os_error() == Some(ERROR_ACCESS_DENIED as i32),
    };
    let configured_strict_acl = match &query {
        Ok(Some((_, Some(cfg)))) => Some(cfg.strict_acl()),
        _ => None,
    };
    let running = query
        .ok()
        .flatten()
        .map(|(p, _)| p)
        .filter(|p| p.dwCurrentState == SERVICE_RUNNING);
    let (version, live_strict_acl, pipe_error) = match running.as_ref() {
        None => (None, None, None),
        Some(p) => {
            let overall = Instant::now() + Duration::from_millis(350);
            let mut last_err: Option<&'static str> = None;
            let mut got: Option<(String, Option<bool>)> = None;
            for attempt in 0..2 {
                let remaining = overall.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    break;
                }
                let connect_ms = remaining.as_millis().min(CONNECT_MS as u128).max(1) as u32;
                match MftClient::connect(PIPE_NAME, connect_ms, Some(p.dwProcessId))
                    .and_then(|mut client| client.ping_info(overall))
                {
                    Ok(info) => {
                        got = Some(info);
                        last_err = None;
                        break;
                    }
                    Err(e) => {
                        let kind = classify_pipe_error(&e);
                        last_err = Some(kind);
                        if kind == "access_denied" || attempt == 1 {
                            break;
                        }
                        if matches!(kind, "busy" | "timeout") {
                            std::thread::sleep(Duration::from_millis(35));
                        } else {
                            break;
                        }
                    }
                }
            }
            match got {
                Some((v, live_strict)) => (Some(v), live_strict, last_err),
                None => (None, None, last_err),
            }
        }
    };
    let strict_acl = live_strict_acl.or(configured_strict_acl);
    json!({"supported":true,"installed":installed,"running":running.is_some(),"reachable":version.is_some(),
        "service_state":service_state,"pipe_error":pipe_error,"supports_ensure":true,"managed":managed,
        "strict_acl":strict_acl,"configured_strict_acl":configured_strict_acl,"live_strict_acl":live_strict_acl,
        "version":version,"binary_version":VERSION,"elevated":elevated(),"pipe":PIPE_NAME})
}

static STOP: AtomicBool = AtomicBool::new(false);
static REGISTRATION: Mutex<(usize, u32)> = Mutex::new((0, SERVICE_START_PENDING));
static SERVICE_SID: OnceLock<String> = OnceLock::new();
static SERVICE_STRICT_ACL: OnceLock<bool> = OnceLock::new();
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
            SERVICE_STRICT_ACL.get().copied().unwrap_or(false),
            ntfs_mft::local(),
            &STOP,
            Some(&STOP),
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
fn dispatch(sid: String, strict_acl: bool) -> Result<()> {
    SERVICE_SID
        .set(sid)
        .map_err(|_| anyhow!("Service dispatcher already running"))?;
    let _ = SERVICE_STRICT_ACL.set(strict_acl);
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
    match unsafe { WaitForSingleObject(child.as_raw_handle().cast(), 120_000) } {
        WAIT_OBJECT_0 => {}
        WAIT_TIMEOUT => bail!("Elevated service command timed out after 120 seconds"),
        _ => bail!("Waiting for elevated installer failed"),
    }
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

fn trusted_sid(sid: PSID) -> Result<bool> {
    Ok(matches!(
        sid_text(sid)?.as_str(),
        "S-1-5-18"
            | "S-1-5-32-544"
            | "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464"
    ))
}

fn verify_trusted_security(h: &OwnedHandle, dangerous: u32) -> Result<()> {
    use winapi::um::{accctrl::SE_FILE_OBJECT, aclapi::GetSecurityInfo};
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
        !owner.is_null() && !acl.is_null() && trusted_sid(owner)?,
        "Service image path requires an administrator or system owner"
    );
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
                        trusted_sid(std::ptr::addr_of!(a.SidStart).cast_mut().cast())?,
                        "Service image path permits modification by a non-administrator"
                    );
                }
            }
            ACCESS_ALLOWED_OBJECT_ACE_TYPE
            | ACCESS_ALLOWED_CALLBACK_ACE_TYPE
            | ACCESS_ALLOWED_CALLBACK_OBJECT_ACE_TYPE
            | ACCESS_ALLOWED_COMPOUND_ACE_TYPE => {
                bail!("Cannot verify service image access rules")
            }
            _ => {}
        }
    }
    Ok(())
}

// Pin every ancestor during installation and reject directories where an ordinary
// account could replace a component of the LocalSystem image path.
fn protected_parent(target: &Path, create: bool) -> Result<Vec<OwnedHandle>> {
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
        let mut dangerous = DELETE | WRITE_DAC | WRITE_OWNER | FILE_DELETE_CHILD | GENERIC_ALL;
        if dir == parent {
            dangerous |=
                FILE_ADD_FILE | FILE_ADD_SUBDIRECTORY | GENERIC_WRITE | FILE_WRITE_ATTRIBUTES;
        }
        verify_trusted_security(&h, dangerous)?;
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
fn start_expecting(service: &Sc, expected_version: Option<&str>) -> Result<(String, Option<bool>)> {
    ok(unsafe { StartServiceW(service.0, 0, null_mut()) })?;
    let end = Instant::now() + Duration::from_secs(5);
    while Instant::now() < end {
        let state = service.status()?;
        if state.dwCurrentState == SERVICE_RUNNING
            && let Ok(mut client) = MftClient::connect(PIPE_NAME, 0, Some(state.dwProcessId))
            && let Ok((v, strict)) = client.ping_info(end)
            && expected_version.is_none_or(|want| v == want)
        {
            return Ok((v, strict));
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

fn start(service: &Sc) -> Result<()> {
    start_expecting(service, Some(VERSION)).map(|_| ())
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

struct LocalEnsureLock(OwnedHandle);
impl LocalEnsureLock {
    fn lock() -> Result<Self> {
        let h = owned(unsafe {
            CreateMutexW(
                null_mut(),
                0,
                wide(r"Local\pi-prime-fs-svc-ensure").as_ptr(),
            )
        })?;
        ensure!(
            matches!(
                unsafe { WaitForSingleObject(h.as_raw_handle().cast(), 60_000) },
                WAIT_OBJECT_0 | WAIT_ABANDONED
            ),
            "Timed out waiting for another startup service check"
        );
        Ok(Self(h))
    }
}
impl Drop for LocalEnsureLock {
    fn drop(&mut self) {
        unsafe {
            ReleaseMutex(self.0.as_raw_handle().cast());
        }
    }
}

fn verify_service_image(img: &Path) -> Result<Vec<OwnedHandle>> {
    valid_target(img)?;
    let mut guards = protected_parent(img, false)?;
    // Open the service executable itself with FILE_FLAG_OPEN_REPARSE_POINT and verify both
    // its file attributes and its own owner/DACL so a non-admin writable binary is never
    // started under LocalSystem.
    let h = owned(unsafe {
        CreateFileW(
            wide(img).as_ptr(),
            READ_CONTROL | FILE_READ_ATTRIBUTES,
            FILE_SHARE_READ,
            null_mut(),
            OPEN_EXISTING,
            FILE_FLAG_OPEN_REPARSE_POINT,
            null_mut(),
        )
    })?;
    let mut info = std::mem::MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::uninit();
    ok(unsafe { GetFileInformationByHandle(h.as_raw_handle().cast(), info.as_mut_ptr()) })?;
    let attrs = unsafe { info.assume_init() }.dwFileAttributes;
    ensure!(
        attrs & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT) == 0,
        "Service image must be a regular non-reparse file"
    );
    let dangerous = DELETE
        | WRITE_DAC
        | WRITE_OWNER
        | FILE_WRITE_DATA
        | FILE_APPEND_DATA
        | FILE_WRITE_ATTRIBUTES
        | FILE_WRITE_EA
        | GENERIC_WRITE
        | GENERIC_ALL;
    verify_trusted_security(&h, dangerous)?;
    guards.push(h);
    Ok(guards)
}

fn process_image_path(pid: u32) -> Option<PathBuf> {
    if pid == 0 {
        return None;
    }
    let h = owned(unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) }).ok()?;
    let mut buf = vec![0u16; 512];
    loop {
        let mut len = buf.len() as u32;
        if unsafe {
            QueryFullProcessImageNameW(h.as_raw_handle().cast(), 0, buf.as_mut_ptr(), &mut len)
        } != 0
        {
            return Some(PathBuf::from(OsString::from_wide(&buf[..len as usize])));
        }
        if io::Error::last_os_error().raw_os_error() == Some(ERROR_INSUFFICIENT_BUFFER as i32)
            && buf.len() < 32_768
        {
            buf.resize(buf.len() * 2, 0);
            continue;
        }
        return None;
    }
}

fn needs_ensure_elevation(request_strict_acl: bool) -> Result<bool> {
    use std::cmp::Ordering;
    let st = status();
    let strict_live = st["live_strict_acl"].as_bool() == Some(true);
    let fail_strict = |reason: &str| -> Result<bool> {
        if request_strict_acl && !strict_live {
            bail!("Cannot apply --strict-acl: {reason}");
        }
        Ok(false)
    };
    if st["managed"].as_bool() == Some(false) {
        return fail_strict("existing service uses a custom or unmanaged SCM configuration");
    }
    if let Some(state @ ("disabled" | "other_account" | "custom" | "pending" | "unknown")) =
        st["service_state"].as_str()
    {
        return fail_strict(&format!("service is in state '{state}'"));
    }
    if st["running"].as_bool() == Some(true) && st["reachable"].as_bool() != Some(true) {
        return fail_strict("running service pipe is unreachable");
    }
    if st["reachable"].as_bool() == Some(true)
        && let Some(ver) = st["version"].as_str()
    {
        return match compare_semver(ver, VERSION) {
            Some(Ordering::Less) => Ok(true),
            Some(Ordering::Equal) => {
                let effective_strict =
                    request_strict_acl || st["configured_strict_acl"].as_bool() == Some(true);
                Ok(effective_strict
                    && (st["live_strict_acl"].as_bool() != Some(true)
                        || st["configured_strict_acl"].as_bool() != Some(true)))
            }
            // Never prompt UAC or downgrade against a newer or non-semver service; fail closed if
            // the caller explicitly requested `--strict-acl` and the live service is not strict.
            _ => fail_strict(&format!(
                "cannot tighten newer or custom service {ver} from helper {VERSION}"
            )),
        };
    }
    Ok(true)
}

fn install(target: &Path, sid: &str, strict_acl: bool) -> Result<()> {
    let _maintenance = Maintenance::lock()?;
    install_locked(target, sid, None, strict_acl)
}

fn ensure_service(target: &Path, caller_sid: &str, request_strict_acl: bool) -> Result<()> {
    use std::cmp::Ordering;
    let _maintenance = Maintenance::lock()?;
    let scm = Sc::manager(SC_MANAGER_CONNECT | SC_MANAGER_CREATE_SERVICE)?;
    let access = SERVICE_QUERY_STATUS | SERVICE_QUERY_CONFIG | SERVICE_START;
    let Some(service) = scm.service(access)? else {
        drop(scm);
        return install_locked(target, caller_sid, None, request_strict_acl);
    };
    let Ok(cfg) = service.config() else {
        // Cannot inspect existing SCM configuration; never modify automatically.
        if request_strict_acl {
            bail!("Cannot apply --strict-acl: unable to query existing SCM service configuration");
        }
        return Ok(());
    };
    // Only manage standard pi-prime services owned by this caller (auto-start LocalSystem,
    // normal error control, `--fs-service --user-sid <caller_sid> [--strict-acl]`). Never touch
    // admin-disabled, manual-start, custom-account, or other-user registrations.
    let Some(img) = cfg.is_managed_by(caller_sid) else {
        if request_strict_acl {
            bail!(
                "Cannot apply --strict-acl: existing service is unmanaged or belongs to another account"
            );
        }
        return Ok(());
    };
    let existing_strict = cfg.strict_acl();
    let effective_strict = existing_strict || request_strict_acl;
    // Verify the registered image, its own owner/DACL, and its ancestor ACLs BEFORE starting or replacing it.
    let Ok(image_guards) = verify_service_image(&img) else {
        if request_strict_acl {
            bail!("Cannot apply --strict-acl: existing service image failed security verification");
        }
        return Ok(());
    };
    let mut state = service.status()?;
    if state.dwCurrentState == SERVICE_START_PENDING {
        let wait_end = Instant::now() + Duration::from_millis(1500);
        while Instant::now() < wait_end && state.dwCurrentState == SERVICE_START_PENDING {
            std::thread::sleep(Duration::from_millis(25));
            state = service.status()?;
        }
    }
    let live_info = match state.dwCurrentState {
        SERVICE_STOPPED => match start_expecting(&service, None) {
            Ok(info) => Some(info),
            // If starting failed or timed out before reporting its version, never overwrite
            // automatically (could downgrade a newer binary or fight an admin policy).
            Err(e) => {
                if request_strict_acl {
                    return Err(e.context("Cannot apply --strict-acl: failed to start service"));
                }
                return Ok(());
            }
        },
        SERVICE_RUNNING => {
            // Fail closed if we cannot confirm the running process matches SCM's configured image,
            // so a newer binary already staged pending restart is never overwritten.
            let Some(running_img) = process_image_path(state.dwProcessId) else {
                if request_strict_acl {
                    bail!("Cannot apply --strict-acl: unable to verify running service image");
                }
                return Ok(());
            };
            if !identical_path(&running_img, &img) {
                if request_strict_acl {
                    bail!(
                        "Cannot apply --strict-acl: running service binary does not match SCM config"
                    );
                }
                return Ok(());
            }
            let deadline = Instant::now() + Duration::from_millis(500);
            MftClient::connect(PIPE_NAME, CONNECT_MS, Some(state.dwProcessId))
                .and_then(|mut c| c.ping_info(deadline))
                .ok()
        }
        _ => {
            if request_strict_acl {
                bail!("Cannot apply --strict-acl: service is not in a manageable state");
            }
            return Ok(());
        }
    };
    let Some((live, live_strict)) = live_info else {
        if request_strict_acl {
            bail!("Cannot apply --strict-acl: running service pipe did not respond to ping");
        }
        return Ok(());
    };
    let needs_tighten = effective_strict && (!existing_strict || live_strict != Some(true));
    if live == VERSION && !needs_tighten {
        return Ok(());
    }
    match compare_semver(&live, VERSION) {
        Some(Ordering::Less) => {
            drop(image_guards);
            drop(service);
            drop(scm);
            // Upgrade in place at the existing verified image path so custom `--target` paths
            // and any existing `--strict-acl` policy are preserved.
            install_locked(&img, caller_sid, Some(caller_sid), effective_strict)
        }
        Some(Ordering::Equal) if needs_tighten => {
            drop(image_guards);
            drop(service);
            drop(scm);
            install_locked(&img, caller_sid, Some(caller_sid), true)
        }
        // Never downgrade a newer or non-semver custom service automatically; fail closed if
        // `--strict-acl` was explicitly requested and is not live.
        _ => {
            if request_strict_acl && live_strict != Some(true) {
                bail!(
                    "Cannot apply --strict-acl to newer or custom service {live} from helper {VERSION}"
                );
            }
            Ok(())
        }
    }
}

fn install_locked(
    target: &Path,
    sid: &str,
    require_managed_sid: Option<&str>,
    strict_acl: bool,
) -> Result<()> {
    use std::os::windows::fs::MetadataExt;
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
    if let (Some(required_sid), Some(old_cfg)) = (require_managed_sid, old.as_ref())
        && old_cfg.is_managed_by(required_sid).is_none()
    {
        return Ok(());
    }
    let old_copy = old.as_ref().and_then(ServiceConfig::installed_copy);
    // Preserve any existing `--strict-acl` policy across both `--ensure-service` and in-place
    // `--install-service` upgrades; relaxing back to default requires an explicit uninstall first.
    let effective_strict =
        strict_acl || (old_copy.is_some() && old.as_ref().is_some_and(ServiceConfig::strict_acl));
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
    let config = ServiceConfig::metadata(target, sid, effective_strict);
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
    let (mut target, mut sid, mut attempted, mut strict_acl) = (None, None, false, false);
    let mut args = args.iter();
    while let Some(flag) = args.next() {
        match flag.to_str() {
            Some("--target")
                if matches!(mode, "--install-service" | "--ensure-service") && target.is_none() =>
            {
                target = Some(PathBuf::from(args.next().context("Missing --target path")?))
            }
            Some("--user-sid")
                if matches!(
                    mode,
                    "--install-service" | "--ensure-service" | "--fs-service"
                ) && sid.is_none() =>
            {
                sid = Some(canonical_sid(
                    args.next()
                        .and_then(|v| v.to_str())
                        .context("Missing --user-sid")?,
                )?)
            }
            Some("--strict-acl")
                if matches!(
                    mode,
                    "--install-service" | "--ensure-service" | "--fs-service"
                ) && !strict_acl =>
            {
                strict_acl = true
            }
            Some("--elevated-child")
                if matches!(
                    mode,
                    "--install-service" | "--ensure-service" | "--uninstall-service"
                ) && !attempted =>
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
        "--fs-service" => dispatch(sid.map_or_else(user_sid, Ok)?, strict_acl),
        "--install-service" | "--ensure-service" => {
            let target = std::path::absolute(target.map_or_else(default_target, Ok)?)?;
            valid_target(&target)?;
            let sid = if elevated() {
                sid.map_or_else(user_sid, Ok)?
            } else {
                user_sid()?
            };
            if elevated() {
                if mode == "--ensure-service" {
                    ensure_service(&target, &sid, strict_acl)
                } else {
                    install(&target, &sid, strict_acl)
                }
            } else {
                // Serialize concurrent unprivileged `--ensure-service` startups per user session
                // so two Pi windows opening together only trigger one UAC prompt.
                let _ensure_guard = if mode == "--ensure-service" {
                    let guard = LocalEnsureLock::lock()?;
                    if !needs_ensure_elevation(strict_acl)? {
                        return Ok(());
                    }
                    Some(guard)
                } else {
                    None
                };
                let mut child_args: Vec<&OsStr> = vec![
                    mode.as_ref(),
                    "--target".as_ref(),
                    target.as_os_str(),
                    "--user-sid".as_ref(),
                    sid.as_ref(),
                    "--elevated-child".as_ref(),
                ];
                if strict_acl {
                    child_args.push("--strict-acl".as_ref());
                }
                elevate(&child_args)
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
            let server = s.spawn(|| {
                serve(&name, &sid, false, &manager, &stop, None, move || {
                    Ok(ready.send(())?)
                })
            });
            let shutdown = Shutdown(&stop);
            rx.recv_timeout(Duration::from_secs(5)).unwrap();
            let mut client = connect();
            let end = Instant::now() + Duration::from_secs(5);
            let budget = Budget {
                deadline: Some(end),
                cancel: None,
            };
            assert_eq!(client.ping(end).unwrap(), VERSION);
            for op in ["du", "shell_du_v2"] {
                let du = client
                    .request::<Du>(
                        json!({"op":op,"path":r"Q:\Lab","max_depth":0,"strict_acl":false,"warm_only":true}),
                        budget,
                    )
                    .unwrap()
                    .result
                    .unwrap();
                assert_eq!(du.backend, "mft_service");
                assert_eq!(du.totals.file_count, 5);
                assert!(du.entries.is_empty());
            }
            for op in ["query_tree", "query_tree_v2"] {
                for mode in ["entries", "count", "measure", "group_ext"] {
                    let result = client
                        .request::<TreeQueryResult>(
                            json!({"op":op,"path":r"Q:\Lab","mode":mode,"strict_acl":false,"warm_only":true,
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
            for op in ["walk_dir", "walk_dir_v2"] {
                let walk = client
                    .request::<Vec<MftTreeEntry>>(
                        json!({"op":op,"path":r"Q:\Lab","strict_acl":false}),
                        budget,
                    )
                    .unwrap()
                    .result
                    .unwrap();
                assert_eq!(walk.len(), 8);
                assert!(
                    walk.iter()
                        .any(|row| row.parent != 0 && row.info.name == "alias")
                );
            }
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

        let cfg = ServiceConfig::metadata(
            Path::new(r"C:\ProgramData\pi-prime\pi-prime-fs-svc.exe"),
            "S-1-5-18",
            false,
        );
        assert_eq!(cfg.user_sid().as_deref(), Some("S-1-5-18"));
        assert!(!cfg.strict_acl());
        assert!(cfg.is_local_system());
        assert!(cfg.is_managed_by("S-1-5-18").is_some());
        assert!(cfg.is_managed_by("S-1-5-21-1-2-3-1001").is_none());
        let strict_cfg = ServiceConfig::metadata(
            Path::new(r"C:\Program Files\pi prime\pi-prime-fs-svc.exe"),
            "S-1-5-18",
            true,
        );
        assert_eq!(strict_cfg.user_sid().as_deref(), Some("S-1-5-18"));
        assert!(strict_cfg.strict_acl());
        assert_eq!(
            strict_cfg.is_managed_by("S-1-5-18"),
            Some(PathBuf::from(
                r"C:\Program Files\pi prime\pi-prime-fs-svc.exe"
            ))
        );
        let mut unknown_flag = strict_cfg;
        unknown_flag.command = quoted(&[
            OsStr::new(r"C:\ProgramData\pi-prime\pi-prime-fs-svc.exe"),
            OsStr::new("--fs-service"),
            OsStr::new("--user-sid"),
            OsStr::new("S-1-5-18"),
            OsStr::new("--strict-acl"),
            OsStr::new("--strict-acl"),
        ]);
        assert!(unknown_flag.installed_copy().is_none());
        let mut custom_start = ServiceConfig::metadata(
            Path::new(r"C:\ProgramData\pi-prime\pi-prime-fs-svc.exe"),
            "S-1-5-18",
            false,
        );
        custom_start.start = SERVICE_DEMAND_START;
        assert!(custom_start.is_managed_by("S-1-5-18").is_none());
        let mut custom_acct = ServiceConfig::metadata(
            Path::new(r"C:\ProgramData\pi-prime\pi-prime-fs-svc.exe"),
            "S-1-5-18",
            false,
        );
        custom_acct.account = wide(r"NT AUTHORITY\LocalService");
        assert!(!custom_acct.is_local_system());
        assert!(custom_acct.is_managed_by("S-1-5-18").is_none());

        assert_eq!(
            compare_semver("0.1.8", "0.1.9"),
            Some(std::cmp::Ordering::Less)
        );
        assert_eq!(
            compare_semver("0.1.10", "0.1.9"),
            Some(std::cmp::Ordering::Greater)
        );
        assert_eq!(
            compare_semver("0.1.9-rc.1", "0.1.9"),
            Some(std::cmp::Ordering::Less)
        );
        assert_eq!(
            compare_semver("0.1.9-9007199254740992", "0.1.9-9007199254740993"),
            Some(std::cmp::Ordering::Less)
        );
        assert_eq!(compare_semver("0.1.8-rc..1", "0.1.8"), None);
        assert_eq!(compare_semver("0.01.8", "0.1.8"), None);
        assert_eq!(compare_semver("0.1.8-01", "0.1.8"), None);
        assert_eq!(compare_semver("custom", "0.1.8"), None);
        assert!(valid_target(Path::new(r"C:\ProgramData\pi-prime\svc.exe")).is_ok());
    }

    #[test]
    fn impersonation_guard_nests_and_restores_thread_token_cleanly() {
        let mut proc_tok = null_mut();
        ok(unsafe {
            OpenProcessToken(
                GetCurrentProcess(),
                TOKEN_DUPLICATE | TOKEN_QUERY,
                &mut proc_tok,
            )
        })
        .unwrap();
        let proc_tok = owned(proc_tok).unwrap();
        let dup = || {
            let mut h = null_mut();
            ok(unsafe {
                DuplicateTokenEx(
                    proc_tok.as_raw_handle().cast(),
                    TOKEN_IMPERSONATE | TOKEN_QUERY,
                    null_mut(),
                    SecurityImpersonation,
                    TokenImpersonation,
                    &mut h,
                )
            })
            .unwrap();
            CallerAuth::Token(Arc::new(owned(h).unwrap()))
        };
        let has_thread_token = || {
            let mut h = null_mut();
            let res = unsafe { OpenThreadToken(GetCurrentThread(), TOKEN_QUERY, 1, &mut h) };
            if res != 0 {
                let _ = owned(h);
                true
            } else {
                false
            }
        };
        assert!(!has_thread_token());
        let a = dup();
        let b = dup();
        {
            let _g1 = a.impersonate().unwrap();
            assert!(has_thread_token());
            {
                let _g2 = a.impersonate().unwrap();
                assert!(has_thread_token());
                {
                    let _g3 = b.impersonate().unwrap();
                    assert!(has_thread_token());
                }
                // Dropping inner token B must restore enclosing token A, NOT revert to NULL!
                assert!(has_thread_token());
            }
            assert!(has_thread_token());
        }
        assert!(!has_thread_token());
    }

    #[test]
    fn pipe_sddl_enforces_medium_mandatory_label_and_excludes_create_pipe_instance() {
        use winapi::um::{accctrl::SE_KERNEL_OBJECT, aclapi::GetSecurityInfo};
        let sid = user_sid().unwrap();
        let sddl = pipe_sddl(&sid).unwrap();
        let sd = descriptor(&sddl).unwrap();
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let name = format!(r"\\.\pipe\pi-prime-fs-sddl-{}-{nonce}", std::process::id());
        let pipe = listen(&wide(&name), &sd, true).unwrap();

        // Read back the kernel Mandatory Integrity Label on the live pipe handle.
        let mut label_sd = null_mut();
        let err = unsafe {
            GetSecurityInfo(
                pipe.raw(),
                SE_KERNEL_OBJECT,
                LABEL_SECURITY_INFORMATION,
                null_mut(),
                null_mut(),
                null_mut(),
                null_mut(),
                &mut label_sd,
            )
        };
        assert_eq!(err, 0);
        let _free_label_sd = Local(label_sd);
        let mut label_str = null_mut();
        ok(unsafe {
            ConvertSecurityDescriptorToStringSecurityDescriptorW(
                label_sd,
                SDDL_REVISION_1.into(),
                LABEL_SECURITY_INFORMATION,
                &mut label_str,
                null_mut(),
            )
        })
        .unwrap();
        let _free_label_str = Local(label_str.cast());
        let label_text = unsafe { from_wide_z(label_str) }
            .to_string_lossy()
            .into_owned();
        assert!(
            label_text.contains("(ML;;NWNR;;;ME)"),
            "expected Medium NWNR mandatory label, got {label_text}"
        );

        // Verify the owner ACE mask excludes FILE_CREATE_PIPE_INSTANCE (0x0004).
        let mut dacl = null_mut();
        let mut dacl_sd = null_mut();
        let err = unsafe {
            GetSecurityInfo(
                pipe.raw(),
                SE_KERNEL_OBJECT,
                DACL_SECURITY_INFORMATION,
                null_mut(),
                null_mut(),
                &mut dacl,
                null_mut(),
                &mut dacl_sd,
            )
        };
        assert_eq!(err, 0);
        let _free_dacl_sd = Local(dacl_sd);
        assert!(!dacl.is_null());
        let mut found_owner = false;
        for i in 0..unsafe { (*dacl).AceCount } {
            let mut ace = null_mut();
            ok(unsafe { GetAce(dacl, i.into(), &mut ace) }).unwrap();
            let header = unsafe { &*ace.cast::<ACE_HEADER>() };
            if header.AceType == ACCESS_ALLOWED_ACE_TYPE {
                let a = unsafe { &*ace.cast::<ACCESS_ALLOWED_ACE>() };
                let ace_sid = sid_text(std::ptr::addr_of!(a.SidStart).cast_mut().cast()).unwrap();
                if ace_sid == sid {
                    found_owner = true;
                    assert_eq!(a.Mask & FILE_CREATE_PIPE_INSTANCE, 0);
                    assert_eq!(a.Mask & PIPE_CLIENT_OPEN_ACCESS, PIPE_CLIENT_OPEN_ACCESS);
                }
            }
        }
        assert!(found_owner, "owner SID ACE missing from pipe DACL");

        // Live kernel enforcement check: an unprivileged owner cannot create a second
        // server instance against a pipe secured with `pipe_sddl` (no FILE_CREATE_PIPE_INSTANCE).
        if !elevated() {
            let err = listen(&wide(&name), &sd, false).err().unwrap();
            let io_err = err.downcast_ref::<io::Error>().unwrap();
            assert_eq!(io_err.raw_os_error(), Some(ERROR_ACCESS_DENIED as i32));
        }
    }

    #[test]
    fn validate_client_token_accepts_medium_and_rejects_low_il_and_restricted_tokens() {
        let mut proc_tok = null_mut();
        ok(unsafe {
            OpenProcessToken(
                GetCurrentProcess(),
                TOKEN_DUPLICATE | TOKEN_QUERY,
                &mut proc_tok,
            )
        })
        .unwrap();
        let proc_tok = owned(proc_tok).unwrap();
        // Normal Medium (or higher) interactive process token must pass.
        validate_client_token(&proc_tok).unwrap();

        // A token with a restricting SID must be rejected with ERROR_ACCESS_DENIED.
        let mut world_sid = null_mut();
        ok(unsafe { ConvertStringSidToSidW(wide("S-1-1-0").as_ptr(), &mut world_sid) }).unwrap();
        let _free_world = Local(world_sid);
        let mut restrict = SID_AND_ATTRIBUTES {
            Sid: world_sid,
            Attributes: 0,
        };
        let mut restricted = null_mut();
        ok(unsafe {
            CreateRestrictedToken(
                proc_tok.as_raw_handle().cast(),
                0,
                0,
                null_mut(),
                0,
                null_mut(),
                1,
                &mut restrict,
                &mut restricted,
            )
        })
        .unwrap();
        let restricted = owned(restricted).unwrap();
        let err = validate_client_token(&restricted).unwrap_err();
        assert_eq!(err.raw_os_error(), Some(ERROR_ACCESS_DENIED as i32));

        // A token lowered to Low Integrity Level (S-1-16-4096) must be rejected.
        let mut low_tok = null_mut();
        ok(unsafe {
            DuplicateTokenEx(
                proc_tok.as_raw_handle().cast(),
                TOKEN_QUERY | TOKEN_ADJUST_DEFAULT,
                null_mut(),
                SecurityImpersonation,
                TokenImpersonation,
                &mut low_tok,
            )
        })
        .unwrap();
        let low_tok = owned(low_tok).unwrap();
        let mut low_sid = null_mut();
        ok(unsafe { ConvertStringSidToSidW(wide("S-1-16-4096").as_ptr(), &mut low_sid) }).unwrap();
        let _free_low = Local(low_sid);
        let mut label = TOKEN_MANDATORY_LABEL {
            Label: SID_AND_ATTRIBUTES {
                Sid: low_sid,
                Attributes: SE_GROUP_INTEGRITY,
            },
        };
        ok(unsafe {
            SetTokenInformation(
                low_tok.as_raw_handle().cast(),
                TokenIntegrityLevel,
                (&mut label as *mut TOKEN_MANDATORY_LABEL).cast(),
                size_of::<TOKEN_MANDATORY_LABEL>() as u32 + GetLengthSid(low_sid),
            )
        })
        .unwrap();
        let err = validate_client_token(&low_tok).unwrap_err();
        assert_eq!(err.raw_os_error(), Some(ERROR_ACCESS_DENIED as i32));
    }

    #[test]
    fn ping_info_reports_live_strict_acl_and_surrogate_paths_fail_closed() {
        let bad = PathBuf::from(OsString::from_wide(&[
            b'C' as u16,
            b':' as u16,
            b'\\' as u16,
            0xD800,
        ]));
        let cancel = AtomicBool::new(false);
        assert!(
            query_tree(&bad, &TreeQueryOptions::default(), true, true, &cancel)
                .unwrap()
                .is_none()
        );
        assert!(
            du(&bad, &DuOptions::default(), true, true, &cancel)
                .unwrap()
                .is_none()
        );
        assert!(walk(&bad, &cancel).unwrap().is_none());

        let sid = user_sid().unwrap();
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let name = format!(
            r"\\.\pipe\pi-prime-fs-strict-{}-{nonce}",
            std::process::id()
        );
        let stop = AtomicBool::new(false);
        let ready = Arc::new((Mutex::new(false), std::sync::Condvar::new()));
        let ready_server = Arc::clone(&ready);
        let manager = ntfs_mft::tests::fixture_manager();
        std::thread::scope(|s| {
            let server = s.spawn(|| {
                serve(&name, &sid, true, &manager, &stop, None, || {
                    *ready_server.0.lock().unwrap() = true;
                    ready_server.1.notify_all();
                    Ok(())
                })
            });
            struct Stop<'a>(&'a AtomicBool, &'a str);
            impl Drop for Stop<'_> {
                fn drop(&mut self) {
                    self.0.store(true, Ordering::Relaxed);
                    let _ = MftClient::connect(self.1, 200, Some(std::process::id()));
                }
            }
            let _shutdown = Stop(&stop, &name);
            let mut started = ready.0.lock().unwrap();
            while !*started {
                started = ready.1.wait(started).unwrap();
            }
            let mut client =
                MftClient::connect(&name, CONNECT_MS, Some(std::process::id())).unwrap();
            let (ver, live_strict) = client
                .ping_info(Instant::now() + Duration::from_secs(5))
                .unwrap();
            assert_eq!(ver, VERSION);
            assert_eq!(live_strict, Some(true));
            drop(_shutdown);
            server.join().unwrap().unwrap();
        });
    }
}
