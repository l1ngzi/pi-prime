use super::super::PIPE_NAME;
use super::super::ntfs_mft::{self};
use super::*;
use anyhow::{Context, Result, anyhow, bail, ensure};
use serde_json::{Value, json};
use std::ffi::OsStr;
use std::io;
use std::os::windows::io::{AsRawHandle, OwnedHandle};
use std::path::{Path, PathBuf};
use std::ptr::{null, null_mut};
use std::sync::{
    Mutex, OnceLock,
    atomic::{AtomicBool, Ordering},
};
use std::time::{Duration, Instant};
use winapi::shared::winerror::*;
use winapi::um::{processthreadsapi::*, synchapi::*, winnt::*, winsvc::*};

use super::client::MftClient;
use super::ipc::serve;
use super::lifecycle::{quoted, valid_target};
use super::win_api::*;

pub(super) struct Sc(pub(super) SC_HANDLE);

#[derive(Clone)]
struct ParsedServiceArgs {
    path: PathBuf,
    sid: Option<String>,
    strict_acl: bool,
}

type CachedParsedArgs = Option<(Vec<u16>, Option<ParsedServiceArgs>)>;

pub(super) struct ServiceConfig {
    pub(super) command: Vec<u16>,
    pub(super) account: Vec<u16>,
    pub(super) kind: u32,
    pub(super) start: u32,
    pub(super) error_control: u32,
    parsed_cache: Mutex<CachedParsedArgs>,
}

impl ServiceConfig {
    pub(super) fn metadata(target: &Path, sid: &str, strict_acl: bool) -> Self {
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
            parsed_cache: Mutex::new(None),
        }
    }

    fn parse_command(command: &[u16]) -> Option<ParsedServiceArgs> {
        let mut argc = 0;
        let argv = unsafe { (shell32().ok()?.argv)(command.as_ptr(), &mut argc) };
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
        Some(ParsedServiceArgs {
            path,
            sid,
            strict_acl,
        })
    }

    fn parsed_args(&self) -> Option<ParsedServiceArgs> {
        let mut guard = self.parsed_cache.lock().unwrap();
        if let Some((cached_cmd, parsed)) = guard.as_ref()
            && cached_cmd == &self.command
        {
            return parsed.clone();
        }
        let parsed = Self::parse_command(&self.command);
        *guard = Some((self.command.clone(), parsed.clone()));
        parsed
    }

    // An administrator may have repurposed the SCM entry. Its configuration
    // can be replaced, but only an identifiable installed copy is ours to remove.
    pub(super) fn installed_copy(&self) -> Option<PathBuf> {
        self.parsed_args().map(|p| p.path)
    }

    pub(super) fn user_sid(&self) -> Option<String> {
        self.parsed_args().and_then(|p| p.sid)
    }

    pub(super) fn strict_acl(&self) -> bool {
        self.parsed_args().is_some_and(|p| p.strict_acl)
    }

    pub(super) fn is_local_system(&self) -> bool {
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

    pub(super) fn is_managed_by(&self, caller_sid: &str) -> Option<PathBuf> {
        if self.kind != SERVICE_WIN32_OWN_PROCESS
            || self.start != SERVICE_AUTO_START
            || self.error_control != SERVICE_ERROR_NORMAL
            || !self.is_local_system()
        {
            return None;
        }
        let parsed = self.parsed_args()?;
        (parsed.sid.as_deref() == Some(caller_sid)).then_some(parsed.path)
    }
}
impl Sc {
    pub(super) fn new(h: SC_HANDLE) -> io::Result<Self> {
        if h.is_null() {
            Err(io::Error::last_os_error())
        } else {
            Ok(Self(h))
        }
    }
    pub(super) fn manager(access: u32) -> io::Result<Self> {
        Self::new(unsafe { OpenSCManagerW(null(), null(), access) })
    }
    pub(super) fn service(&self, access: u32) -> io::Result<Option<Self>> {
        match Self::new(unsafe { OpenServiceW(self.0, wide(SERVICE).as_ptr(), access) }) {
            Err(e) if e.raw_os_error() == Some(ERROR_SERVICE_DOES_NOT_EXIST as i32) => Ok(None),
            v => v.map(Some),
        }
    }
    pub(super) fn status(&self) -> io::Result<SERVICE_STATUS_PROCESS> {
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
    pub(super) fn stop(&self) -> Result<()> {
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
    pub(super) fn config(&self) -> Result<ServiceConfig> {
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
            parsed_cache: Mutex::new(None),
        })
    }
    pub(super) fn configure(&self, c: &ServiceConfig) -> io::Result<()> {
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
pub(super) fn service_process_and_config()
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
pub(super) fn service_process() -> io::Result<Option<SERVICE_STATUS_PROCESS>> {
    service_process_and_config().map(|opt| opt.map(|(st, _)| st))
}
pub(super) fn classify_pipe_error(err: &anyhow::Error) -> &'static str {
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

pub(super) fn parse_semver(input: &str) -> Option<([&str; 3], Option<Vec<&str>>)> {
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

pub(super) fn cmp_decimal(a: &str, b: &str) -> std::cmp::Ordering {
    a.len().cmp(&b.len()).then_with(|| a.cmp(b))
}

pub(super) fn compare_semver(a: &str, b: &str) -> Option<std::cmp::Ordering> {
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

pub(in crate::fs) fn status() -> Value {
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

pub(super) static STOP: AtomicBool = AtomicBool::new(false);
pub(super) static REGISTRATION: Mutex<(usize, u32)> = Mutex::new((0, SERVICE_START_PENDING));
pub(super) static SERVICE_SID: OnceLock<String> = OnceLock::new();
pub(super) static SERVICE_STRICT_ACL: OnceLock<bool> = OnceLock::new();
pub(super) static SERVICE_RESULT: OnceLock<std::result::Result<(), String>> = OnceLock::new();
pub(super) fn report(state: u32, code: u32) -> io::Result<()> {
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
pub(super) fn dispatch(sid: String, strict_acl: bool) -> Result<()> {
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
