#[cfg(test)]
use super::super::PIPE_NAME;
use super::super::ntfs_mft::{self, NtfsVolumeManager, QueryPolicy};
use super::super::ops::DuOptions;
use super::super::tree::{TreeQueryOptions, TreeQueryResult};
use super::*;
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::cell::RefCell;
use std::io::{self, BufRead, BufReader, BufWriter, Read, Write};
use std::os::windows::io::{AsRawHandle, OwnedHandle};
use std::path::{Path, PathBuf};
use std::ptr::null_mut;
use std::sync::{
    Arc, Mutex, Weak,
    atomic::{AtomicBool, Ordering},
    mpsc,
};
use std::time::{Duration, Instant};
use winapi::shared::winerror::*;
use winapi::um::{
    fileapi::*, namedpipeapi::*, processthreadsapi::*, securitybaseapi::*, winbase::*, winnt::*,
};

use super::win_api::*;

#[derive(Deserialize)]
pub(super) struct Request {
    id: u64,
    #[serde(flatten)]
    op: Operation,
}
#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub(super) enum Operation {
    Ping,
    Stats,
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
pub(super) struct AuthDenied(io::Error);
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
pub(super) fn is_access_denied(err: &anyhow::Error) -> bool {
    err.chain().any(|cause| {
        cause.downcast_ref::<io::Error>().is_some_and(|io_err| {
            io_err.kind() == io::ErrorKind::PermissionDenied
                || io_err.raw_os_error() == Some(ERROR_ACCESS_DENIED as i32)
        })
    })
}
pub(super) fn send(w: &mut impl Write, reply: &impl Serialize) -> Result<()> {
    serde_json::to_writer(&mut *w, reply)?;
    w.write_all(b"\n")?;
    w.flush()?;
    Ok(())
}
#[derive(Serialize)]
pub(super) struct Answer<T> {
    id: u64,
    ok: bool,
    result: T,
}
pub(super) fn answer<T: Serialize>(
    w: &mut impl Write,
    id: u64,
    result: Result<Option<T>>,
) -> Result<()> {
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
pub(in crate::fs) enum CallerAuth {
    Token(Arc<OwnedHandle>),
    CurrentProcess,
    #[cfg(test)]
    TestBypass,
}

thread_local! {
    static ACTIVE_TOKENS: RefCell<Vec<Option<Arc<OwnedHandle>>>> = const { RefCell::new(Vec::new()) };
}

pub(super) fn token_raw(tok: Option<&Arc<OwnedHandle>>) -> HANDLE {
    tok.map_or(null_mut(), |h| h.as_raw_handle().cast())
}

/// Non-`Send` RAII proof that the current OS thread is actively executing under `CallerAuth`.
/// Maintains a per-thread token stack so nested Rayon tasks and cross-client work stealing on
/// a shared thread pool always run under their own caller token and restore the enclosing token.
pub(in crate::fs) struct ImpersonationGuard {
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
    pub(in crate::fs) fn impersonate(&self) -> Result<ImpersonationGuard> {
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

pub(super) fn verify_handle_identity(
    handle: &OwnedHandle,
    serial: u64,
    reference: u64,
) -> Result<()> {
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
pub(in crate::fs) fn open_client_root(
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
    let name = crate::fs::platform::wide_exact(path)?;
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
pub(in crate::fs) fn open_client_child(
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
    let handle = crate::fs::platform::open_dir_child_access(parent, name_utf16, access, dir)?;
    // Always verify volume serial, file reference, and absence of reparse attributes
    // (including catching cross-volume Shadow Bind Links which omit FILE_ATTRIBUTE_REPARSE_POINT).
    verify_handle_identity(&handle, serial, reference)?;
    Ok(Some(handle))
}

pub(super) fn access_denied() -> io::Error {
    io::Error::from_raw_os_error(ERROR_ACCESS_DENIED as i32)
}

/// Fail-closed validation of an impersonated client token:
/// requires Mandatory Integrity Level >= Medium (S-1-16-8192), non-AppContainer,
/// and zero restricting SIDs (rejecting sandboxed/restricted tokens even for the owner SID,
/// while permitting standard Medium-IL UAC split tokens).
pub(super) fn validate_client_token(tok: &OwnedHandle) -> io::Result<()> {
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
pub(super) struct Connection {
    #[cfg(test)]
    fixture: bool,
    pipe: Pipe,
    busy: AtomicBool,
    cancel: AtomicBool,
}
pub(super) fn handle(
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
                &json!({"id":id,"ok":true,"protocol_version":1,"ops_version":2,"version":VERSION,"strict_acl":service_strict_acl}),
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

pub(super) fn serve(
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
