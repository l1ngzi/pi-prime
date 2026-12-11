use super::super::PIPE_NAME;
use super::*;
use anyhow::{Context, Result, bail, ensure};
use std::ffi::{OsStr, OsString};
use std::fs::{self, File};
use std::io::{self};
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::os::windows::io::{AsRawHandle, OwnedHandle};
use std::path::{Component, Path, PathBuf, Prefix};
use std::ptr::{null, null_mut};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};
use winapi::shared::winerror::*;
use winapi::um::{
    fileapi::*, processthreadsapi::*, securitybaseapi::*, shellapi::*, synchapi::*, winbase::*,
    winnt::*, winsvc::*, winuser::SW_HIDE,
};

use super::client::MftClient;
use super::scm::*;
use super::win_api::*;

pub(super) fn quoted(args: &[&OsStr]) -> Vec<u16> {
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
pub(super) fn elevate(args: &[&OsStr]) -> Result<()> {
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
pub(super) fn default_target() -> Result<PathBuf> {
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
pub(super) fn valid_target(path: &Path) -> Result<()> {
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

pub(super) fn trusted_sid(sid: PSID) -> Result<bool> {
    Ok(matches!(
        sid_text(sid)?.as_str(),
        "S-1-5-18"
            | "S-1-5-32-544"
            | "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464"
    ))
}

pub(super) fn verify_trusted_security(h: &OwnedHandle, dangerous: u32) -> Result<()> {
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
pub(super) fn protected_parent(target: &Path, create: bool) -> Result<Vec<OwnedHandle>> {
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
pub(super) fn identical_path(a: &Path, b: &Path) -> bool {
    a == b || matches!((fs::canonicalize(a),fs::canonicalize(b)),(Ok(a),Ok(b)) if a==b)
}

pub(super) struct Staged(PathBuf);
impl Staged {
    pub(super) fn publish(&self, target: &Path, replace: bool) -> io::Result<()> {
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
pub(super) fn stage(source: &Path, target: &Path) -> Result<Staged> {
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
pub(super) fn start_expecting(
    service: &Sc,
    expected_version: Option<&str>,
) -> Result<(String, Option<bool>)> {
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

pub(super) fn start(service: &Sc) -> Result<()> {
    start_expecting(service, Some(VERSION)).map(|_| ())
}

// The mutex spans file publication, SCM configuration and the startup probe.
pub(super) struct Maintenance(OwnedHandle);
impl Maintenance {
    pub(super) fn lock() -> Result<Self> {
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

pub(super) struct LocalEnsureLock(OwnedHandle);
impl LocalEnsureLock {
    pub(super) fn lock() -> Result<Self> {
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

pub(super) fn verify_service_image(img: &Path) -> Result<Vec<OwnedHandle>> {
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

pub(super) fn process_image_path(pid: u32) -> Option<PathBuf> {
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

pub(super) fn needs_ensure_elevation(request_strict_acl: bool) -> Result<bool> {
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

pub(super) fn install(target: &Path, sid: &str, strict_acl: bool) -> Result<()> {
    let _maintenance = Maintenance::lock()?;
    install_locked(target, sid, None, strict_acl)
}

pub(super) fn ensure_service(
    target: &Path,
    caller_sid: &str,
    request_strict_acl: bool,
) -> Result<()> {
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

pub(super) fn install_locked(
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
pub(super) fn uninstall() -> Result<()> {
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
