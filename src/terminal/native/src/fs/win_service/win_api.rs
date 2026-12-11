use super::*;
use anyhow::{Context, Result, ensure};
use std::ffi::{OsStr, OsString};
use std::io::{self, Read, Write};
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::ptr::{null, null_mut};
use std::sync::{
    OnceLock,
    atomic::{AtomicBool, Ordering},
};
use std::time::Instant;
use winapi::shared::{sddl::*, winerror::*};
use winapi::um::{
    fileapi::*, handleapi::INVALID_HANDLE_VALUE, ioapiset::*, minwinbase::*, namedpipeapi::*,
    processthreadsapi::*, securitybaseapi::*, shellapi::*, synchapi::*, winbase::*, winnt::*,
};

pub(super) fn env_strict_acl() -> bool {
    std::env::var("PI_PRIME_MFT_STRICT_ACL")
        .ok()
        .is_some_and(|v| {
            matches!(
                v.trim().to_ascii_lowercase().as_str(),
                "1" | "true" | "yes" | "on"
            )
        })
}

pub(super) fn wide(s: impl AsRef<OsStr>) -> Vec<u16> {
    s.as_ref().encode_wide().chain([0]).collect()
}

// The caller owns the Win32 buffer containing this NUL-terminated string.
pub(super) unsafe fn from_wide_z(p: *const u16) -> OsString {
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

// Only lifecycle commands need the Windows shell. Keep it off the startup
// path of the terminal, bridge and status probe.
pub(super) type Execute = unsafe extern "system" fn(*mut SHELLEXECUTEINFOW) -> i32;
pub(super) type Argv = unsafe extern "system" fn(*const u16, *mut i32) -> *mut *mut u16;
pub(super) type Folder =
    unsafe extern "system" fn(winapi::shared::windef::HWND, i32, HANDLE, u32, *mut u16) -> i32;

pub(super) struct Shell32 {
    pub(super) execute: Execute,
    pub(super) argv: Argv,
    pub(super) folder: Folder,
}

pub(super) fn shell32() -> io::Result<&'static Shell32> {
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

pub(super) fn ok(value: i32) -> io::Result<()> {
    if value == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

pub(super) fn owned(raw: HANDLE) -> io::Result<OwnedHandle> {
    if raw == INVALID_HANDLE_VALUE || raw.is_null() {
        Err(io::Error::last_os_error())
    } else {
        Ok(unsafe { OwnedHandle::from_raw_handle(raw.cast()) })
    }
}

pub(super) struct Local(pub(super) HANDLE);

impl Drop for Local {
    fn drop(&mut self) {
        unsafe {
            LocalFree(self.0);
        }
    }
}

pub(super) fn token() -> io::Result<OwnedHandle> {
    let mut h = null_mut();
    ok(unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut h) })?;
    owned(h)
}

pub(super) fn query_token_info(
    raw: HANDLE,
    class: TOKEN_INFORMATION_CLASS,
    min_bytes: usize,
    alloc_min_bytes: usize,
) -> io::Result<Vec<usize>> {
    let mut size = 0u32;
    unsafe {
        GetTokenInformation(raw, class, null_mut(), 0, &mut size);
    }
    if (size as usize) < min_bytes {
        return Err(io::Error::from_raw_os_error(ERROR_ACCESS_DENIED as i32));
    }
    let words = (size as usize)
        .max(alloc_min_bytes)
        .div_ceil(size_of::<usize>());
    let mut buf = vec![0usize; words];
    ok(unsafe { GetTokenInformation(raw, class, buf.as_mut_ptr().cast(), size, &mut size) })?;
    Ok(buf)
}

pub(super) fn elevated() -> bool {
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

pub(super) fn sid_text(sid: PSID) -> Result<String> {
    let mut s = null_mut();
    ok(unsafe { ConvertSidToStringSidW(sid, &mut s) })?;
    let _release = Local(s.cast());
    let os = unsafe { from_wide_z(s) };
    os.into_string()
        .map_err(|_| anyhow::anyhow!("Non-UTF-16 SID string"))
}

pub(super) fn user_sid() -> Result<String> {
    let token = token()?;
    let b = query_token_info(
        token.as_raw_handle().cast(),
        TokenUser,
        size_of::<TOKEN_USER>(),
        size_of::<TOKEN_USER>(),
    )
    .context("Cannot query token SID")?;
    sid_text(unsafe { (*b.as_ptr().cast::<TOKEN_USER>()).User.Sid })
}

pub(super) fn canonical_sid(s: &str) -> Result<String> {
    ensure!(
        s.starts_with("S-1-") && s[4..].bytes().all(|c| c == b'-' || c.is_ascii_digit()),
        "Invalid installing user SID"
    );
    let mut sid = null_mut();
    ok(unsafe { ConvertStringSidToSidW(wide(s).as_ptr(), &mut sid) })?;
    let _release = Local(sid);
    sid_text(sid)
}

pub(super) fn descriptor(s: &str) -> Result<Local> {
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

pub(super) fn security(sd: &Local) -> SECURITY_ATTRIBUTES {
    SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: sd.0,
        bInheritHandle: 0,
    }
}

#[derive(Clone, Copy, Default)]
pub(super) struct Budget<'a> {
    pub(super) cancel: Option<&'a AtomicBool>,
    pub(super) deadline: Option<Instant>,
}
impl Budget<'_> {
    pub(super) fn wait_ms(self) -> io::Result<u32> {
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
pub(super) struct Pipe {
    h: OwnedHandle,
    event: OwnedHandle,
}
impl Pipe {
    pub(super) fn new(h: OwnedHandle) -> io::Result<Self> {
        Ok(Self {
            h,
            event: owned(unsafe { CreateEventW(null_mut(), 1, 0, null()) })?,
        })
    }
    pub(super) fn raw(&self) -> HANDLE {
        self.h.as_raw_handle().cast()
    }
    pub(super) fn io(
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
pub(super) struct Transfer<'a> {
    pub(super) pipe: &'a Pipe,
    pub(super) budget: Budget<'a>,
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

pub(super) fn listen(name: &[u16], sd: &Local, first: bool) -> Result<Pipe> {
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
pub(super) fn pipe_sddl(sid: &str) -> Result<String> {
    Ok(format!(
        "D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;{PIPE_OWNER_SDDL_MASK};;;{})S:(ML;;NWNR;;;ME)",
        canonical_sid(sid)?
    ))
}
