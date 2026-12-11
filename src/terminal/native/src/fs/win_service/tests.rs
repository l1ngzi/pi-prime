use super::super::ntfs_mft::tests::fixture_manager;
use super::super::ntfs_mft::{self, MftTreeEntry};
use super::super::ops::{Du, DuOptions};
use super::super::tree::{TreeQueryOptions, TreeQueryResult};
use super::client::*;
use super::ipc::*;
use super::lifecycle::*;
use super::scm::*;
use super::win_api::*;
use super::*;
use serde_json::{Value, json};
use std::ffi::{OsStr, OsString};
use std::io::{self};
use std::os::windows::ffi::OsStringExt;
use std::os::windows::io::AsRawHandle;
use std::path::{Path, PathBuf};
use std::ptr::null_mut;
use std::sync::Barrier;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
    mpsc,
};
use std::time::{Duration, Instant};
use winapi::shared::{sddl::*, winerror::*};
use winapi::um::{processthreadsapi::*, securitybaseapi::*, winnt::*};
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
        let raw_ping = client
            .request::<Value>(json!({"op":"ping"}), budget)
            .unwrap();
        assert_eq!(raw_ping.protocol_version, Some(1));
        assert_eq!(raw_ping.ops_version, Some(2));
        let du = client
            .request::<Du>(
                json!({"op":"shell_du_v2","path":r"Q:\Lab","max_depth":0,"strict_acl":false,"warm_only":true}),
                budget,
            )
            .unwrap()
            .result
            .unwrap();
        assert_eq!(du.backend, "mft_service");
        assert_eq!(du.totals.file_count, 5);
        assert!(du.entries.is_empty());
        for mode in ["entries", "count", "measure", "group_ext"] {
            let result = client
                .request::<TreeQueryResult>(
                    json!({"op":"query_tree_v2","path":r"Q:\Lab","mode":mode,"strict_acl":false,"warm_only":true,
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
        let walk = client
            .request::<Vec<MftTreeEntry>>(
                json!({"op":"walk_dir_v2","path":r"Q:\Lab","strict_acl":false}),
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
        let stats = client
            .request::<Value>(json!({"op":"stats"}), budget)
            .unwrap()
            .result
            .unwrap();
        assert_eq!(stats["backend"], "mft_service");
        assert_eq!(stats["strict_acl"], false);
        assert_eq!(stats["loaded_volumes"], 1);
        assert!(stats["total_mft_nodes"].as_u64().unwrap() > 0);
        for p in [r"\\server\share", r"Q:\Lab\junction"] {
            assert!(
                client
                    .request::<Vec<MftTreeEntry>>(
                        json!({"op":"walk_dir_v2","path":p,"strict_acl":false}),
                        budget
                    )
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
                    let tree = c
                        .request::<TreeQueryResult>(
                            json!({"op":"query_tree_v2","path":r"Q:\Lab","mode":"count","strict_acl":false}),
                            budget,
                        )
                        .unwrap()
                        .result
                        .unwrap();
                    assert_eq!(tree.backend, "mft_service");
                    assert!(tree.total_matched > 1);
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
        let mut client = MftClient::connect(&name, CONNECT_MS, Some(std::process::id())).unwrap();
        let (ver, live_strict) = client
            .ping_info(Instant::now() + Duration::from_secs(5))
            .unwrap();
        assert_eq!(ver, VERSION);
        assert_eq!(live_strict, Some(true));
        drop(_shutdown);
        server.join().unwrap().unwrap();
    });
}

#[test]
fn stats_op_round_trips_with_live_pipe_impersonation_auth() {
    use std::io::{BufRead, BufReader, Write};
    use winapi::um::{
        fileapi::{CreateFileW, OPEN_EXISTING},
        namedpipeapi::ConnectNamedPipe,
        winbase::{SECURITY_ANONYMOUS, SECURITY_SQOS_PRESENT},
        winnt::{GENERIC_READ, GENERIC_WRITE},
    };

    let sid = user_sid().unwrap();
    let sddl = pipe_sddl(&sid).unwrap();
    let sd = descriptor(&sddl).unwrap();
    let manager = fixture_manager();
    let stop = AtomicBool::new(false);
    let end = Instant::now() + Duration::from_secs(5);
    let budget = Budget {
        deadline: Some(end),
        cancel: None,
    };

    // 1. Authenticated named-pipe client (`fixture: false` forces real `caller_auth()`
    // impersonation + `validate_client_token`).
    let nonce = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let auth_name = format!(
        r"\\.\pipe\pi-prime-fs-stats-auth-{}-{nonce}",
        std::process::id()
    );
    let server_pipe = listen(&wide(&auth_name), &sd, true).unwrap();
    std::thread::scope(|s| {
        let srv = s.spawn(|| {
            server_pipe
                .io(budget, |ov| unsafe {
                    ConnectNamedPipe(server_pipe.raw(), ov)
                })
                .unwrap();
            let conn = Connection {
                fixture: false,
                pipe: server_pipe,
                busy: false.into(),
                cancel: false.into(),
            };
            let _ = handle(&conn, true, &manager, &stop, None);
        });
        let mut client =
            MftClient::connect(&auth_name, CONNECT_MS, Some(std::process::id())).unwrap();
        let stats = client
            .request::<Value>(json!({"op":"stats"}), budget)
            .unwrap()
            .result
            .unwrap();
        assert_eq!(stats["backend"], "mft_service");
        assert_eq!(stats["strict_acl"], true);
        assert_eq!(stats["loaded_volumes"], 1);
        assert!(stats["total_mft_nodes"].as_u64().unwrap() > 0);
        drop(client);
        srv.join().unwrap();
    });

    // 2. Anonymous named-pipe client (`SECURITY_ANONYMOUS`) must fail `caller_auth()`
    // with `code: "auth_denied"` on `op: "stats"`.
    let anon_name = format!(
        r"\\.\pipe\pi-prime-fs-stats-anon-{}-{nonce}",
        std::process::id()
    );
    let server_pipe = listen(&wide(&anon_name), &sd, true).unwrap();
    std::thread::scope(|s| {
        let srv = s.spawn(|| {
            server_pipe
                .io(budget, |ov| unsafe {
                    ConnectNamedPipe(server_pipe.raw(), ov)
                })
                .unwrap();
            let conn = Connection {
                fixture: false,
                pipe: server_pipe,
                busy: false.into(),
                cancel: false.into(),
            };
            let _ = handle(&conn, true, &manager, &stop, None);
        });
        let wide_name = wide(&anon_name);
        let raw_client = owned(unsafe {
            CreateFileW(
                wide_name.as_ptr(),
                GENERIC_READ | GENERIC_WRITE,
                0,
                null_mut(),
                OPEN_EXISTING,
                SECURITY_SQOS_PRESENT | SECURITY_ANONYMOUS,
                null_mut(),
            )
        })
        .unwrap();
        let mut file = std::fs::File::from(raw_client);
        file.write_all(b"{\"id\":7,\"op\":\"stats\"}\n").unwrap();
        file.flush().unwrap();
        let mut reply_line = String::new();
        BufReader::new(&file).read_line(&mut reply_line).unwrap();
        let reply: Value = serde_json::from_str(&reply_line).unwrap();
        assert_eq!(reply["id"], 7);
        assert_eq!(reply["ok"], false);
        assert_eq!(reply["code"], "auth_denied");
        drop(file);
        srv.join().unwrap();
    });
}
