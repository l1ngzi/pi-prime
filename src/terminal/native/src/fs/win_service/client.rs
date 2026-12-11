use super::super::ntfs_mft::{self, MftTreeEntry, QueryPolicy};
use super::super::ops::{Du, DuOptions};
use super::super::tree::{TreeQueryOptions, TreeQueryResult};
use super::super::{PIPE_NAME, check_cancel};
use super::*;
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::cell::RefCell;
use std::io::{BufReader, Read, Write};
use std::os::windows::io::AsRawHandle;
use std::path::Path;
use std::ptr::null_mut;
use std::sync::atomic::AtomicBool;
use std::time::{Duration, Instant};
use winapi::shared::winerror::*;
use winapi::um::{fileapi::*, namedpipeapi::*, winbase::*};

use super::ipc::access_denied;
use super::scm::{service_process, service_process_and_config};
use super::win_api::*;

#[derive(Deserialize)]
pub(super) struct Reply<T> {
    id: u64,
    ok: bool,
    pub(super) result: Option<T>,
    error: Option<String>,
    #[serde(default)]
    code: Option<String>,
    version: Option<String>,
    pub(super) protocol_version: Option<u32>,
    #[serde(default)]
    #[cfg_attr(not(test), expect(dead_code))]
    pub(super) ops_version: Option<u32>,
    #[serde(default)]
    strict_acl: Option<bool>,
}
pub(super) struct MftClient {
    pipe: Pipe,
    next: u64,
}
#[derive(Debug)]
pub(super) struct QueryError {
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
    pub(super) fn connect(name: &str, timeout: u32, expected_pid: Option<u32>) -> Result<Self> {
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
    pub(super) fn request<T: DeserializeOwned>(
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
    pub(super) fn ping_info(&mut self, deadline: Instant) -> Result<(String, Option<bool>)> {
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
    pub(super) fn ping(&mut self, deadline: Instant) -> Result<String> {
        self.ping_info(deadline).map(|(v, _)| v)
    }
}

pub(super) enum RemoteOutcome<T> {
    Value(T),
    /// Service responded cleanly with `null` (e.g. cold warm_only miss or unsupported volume).
    Miss,
    /// Service was unreachable or failed during transport.
    Unavailable,
    AuthDenied,
    AccessDenied,
}

pub(super) fn remote_outcome<T: DeserializeOwned>(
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

pub(super) fn installed_service_strict_acl() -> bool {
    match service_process_and_config() {
        Ok(None) => false,
        Ok(Some((_, Some(cfg)))) => cfg.strict_acl(),
        // Fail closed whenever SCM status or service configuration cannot be verified.
        Ok(Some((_, None))) | Err(_) => true,
    }
}

fn build_service_request(
    op: &str,
    path_str: &str,
    client_strict: bool,
    warm_only: bool,
    trigger_warm: bool,
    mut base: Value,
) -> Value {
    base["op"] = json!(op);
    base["path"] = json!(path_str);
    base["strict_acl"] = json!(client_strict);
    base["warm_only"] = json!(warm_only);
    base["trigger_warm"] = json!(trigger_warm);
    base
}

fn query_service_or_local<R>(
    path: &Path,
    op: &str,
    base_request: Value,
    (warm_only, trigger_warm, fail_on_access_denied): (bool, bool, bool),
    cancel: &AtomicBool,
    local_query: impl FnOnce(&ntfs_mft::VolumeIndex, &CallerAuth, bool) -> Result<Option<R>>,
) -> Result<Option<(R, &'static str)>>
where
    R: DeserializeOwned,
{
    let Some(path_str) = path.to_str() else {
        return Ok(None);
    };
    let client_strict = env_strict_acl();
    let request = build_service_request(
        op,
        path_str,
        client_strict,
        warm_only,
        trigger_warm,
        base_request,
    );
    match remote_outcome::<R>(request, !warm_only, cancel)? {
        RemoteOutcome::Value(result) => return Ok(Some((result, "mft_service"))),
        RemoteOutcome::AccessDenied if fail_on_access_denied => {
            return Err(access_denied().into());
        }
        // Service already processed warm_only miss (including background warm-up) or auth/ACL denial.
        RemoteOutcome::AuthDenied | RemoteOutcome::AccessDenied | RemoteOutcome::Miss => {
            return Ok(None);
        }
        RemoteOutcome::Unavailable => {}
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
                local_query(g, &auth, strict)
            })
            .ok()
            .flatten();
        check_cancel(cancel)?;
        return Ok(result.map(|v| (v, "mft")));
    }
    Ok(None)
}

pub(in crate::fs) fn query_tree(
    path: &Path,
    opts: &TreeQueryOptions,
    warm_only: bool,
    trigger_warm: bool,
    cancel: &AtomicBool,
) -> Result<Option<TreeQueryResult>> {
    query_service_or_local(
        path,
        "query_tree_v2",
        serde_json::to_value(opts)?,
        (warm_only, trigger_warm, true),
        cancel,
        |g, auth, strict| g.query_tree(path, opts, auth, strict, cancel),
    )
    .map(|opt| opt.map(|(r, _)| r))
}
pub(in crate::fs) fn du(
    path: &Path,
    opts: &DuOptions,
    warm_only: bool,
    trigger_warm: bool,
    cancel: &AtomicBool,
) -> Result<Option<Du>> {
    query_service_or_local(
        path,
        "shell_du_v2",
        serde_json::to_value(opts)?,
        (warm_only, trigger_warm, false),
        cancel,
        |g, auth, strict| g.du(path, opts, auth, strict, cancel),
    )
    .map(|opt| opt.map(|(r, _)| r))
}
pub(in crate::fs) fn walk(
    path: &Path,
    cancel: &AtomicBool,
) -> Result<Option<(Vec<MftTreeEntry>, &'static str)>> {
    let kind = crate::fs::platform::storage_kind(path);
    if kind == crate::fs::platform::StorageKind::Network {
        return Ok(None);
    }
    let warm_only = kind != crate::fs::platform::StorageKind::Hdd;
    query_service_or_local(
        path,
        "walk_dir_v2",
        json!({}),
        (warm_only, true, false),
        cancel,
        |g, auth, strict| g.walk_tree(path, auth, strict, cancel),
    )
}
