use super::super::workspace::WorkspaceManager;
use super::scan::*;
use super::*;
use crate::fs::tests::Temp;
use std::sync::atomic::AtomicBool;

#[test]
fn bom_crlf_and_regex_anchors_match_in_buffered_and_streaming_files() {
    let t = Temp::new();
    let o = ShellGrepOptions {
        require_utf8: true,
        ..Default::default()
    };
    let run = AtomicBool::new(false);
    for size in [0, CHUNK_BYTES + 1, 3 * CHUNK_BYTES + 17] {
        let mut bytes = b"\xef\xbb\xbfneedle\r\nother\nneedle\r\na\rb\r\n".to_vec();
        bytes.resize(bytes.len().max(size), b'x');
        bytes.extend_from_slice(b"\nneedle");
        let path = t.write("sample", bytes);
        for pattern in ["^needle$", r"\Aneedle\z", "(?i-m:^NEEDLE$)"] {
            let m = Matcher::new(pattern, &o).unwrap();
            let r = scan(&path, "sample", None, &o, &m, &run).unwrap();
            assert_eq!(
                r.rows
                    .iter()
                    .map(|r| (r.line_number, r.text.as_str()))
                    .collect::<Vec<_>>(),
                [(1, "needle"), (3, "needle"), (6, "needle")]
            );
        }
        let m = Matcher::new(r"other\s+needle", &o).unwrap();
        assert_eq!(scan(&path, "sample", None, &o, &m, &run).unwrap().count, 0);
        let m = Matcher::new("^a.b$", &o).unwrap();
        assert_eq!(
            scan(&path, "sample", None, &o, &m, &run).unwrap().rows[0].line_number,
            4
        );
    }
}

#[test]
fn ripgrep_matches_cr_before_lf_without_leaking_it_into_display_rows() {
    let t = Temp::new();
    let run = AtomicBool::new(false);
    for prefix in [0, CHUNK_BYTES - b"needle\r".len() - 1] {
        let mut bytes = vec![b'x'; prefix];
        bytes.extend_from_slice(b"\nneedle\r\nneedle\nneedle");
        let path = t.write("mixed", bytes);
        for (pattern, exact, expected) in [
            ("needle$", false, vec![3, 4]),
            (r"\r$", false, vec![2]),
            ("needle", true, vec![3, 4]),
            ("needle", false, vec![2, 3, 4]),
        ] {
            let opts = ShellGrepOptions {
                lf_only: true,
                line_regexp: exact,
                ..Default::default()
            };
            let m = Matcher::new(pattern, &opts).unwrap();
            let result = scan(&path, "mixed", None, &opts, &m, &run).unwrap();
            let lines: Vec<_> = result.rows.iter().map(|r| r.line_number).collect();
            assert_eq!(lines, expected, "{pattern}");
            assert!(result.rows.iter().all(|r| r.text == "needle"));
        }
    }
}

#[test]
fn utf16_le_and_be_bom_files_match_across_chunk_boundaries() {
    let t = Temp::new();
    let run = AtomicBool::new(false);
    let o = ShellGrepOptions {
        literal: true,
        require_utf8: true,
        ..Default::default()
    };
    let m = Matcher::new("needle😀", &o).unwrap();
    let mut text = String::from("head\r\n");
    for _ in 0..45_000 {
        text.push('a');
    }
    text.push_str("\r\nneedle😀\r\ntail\r\n");
    for (name, be) in [("le.txt", false), ("be.txt", true)] {
        let mut bytes = if be {
            vec![0xFE, 0xFF]
        } else {
            vec![0xFF, 0xFE]
        };
        for unit in text.encode_utf16() {
            bytes.extend_from_slice(&if be {
                unit.to_be_bytes()
            } else {
                unit.to_le_bytes()
            });
        }
        let path = t.write(name, bytes);
        let r = scan(&path, name, None, &o, &m, &run).unwrap();
        assert_eq!(r.count, 1);
        assert_eq!(r.rows[0].line_number, 3);
        assert_eq!(r.rows[0].text, "needle😀");
    }
}

#[test]
fn before_context_survives_fast_skip_across_chunk_boundaries() {
    let t = Temp::new();
    let mut bytes = Vec::new();
    for i in 1..=5_000 {
        bytes.extend_from_slice(format!("filler line number {i:05}\n").as_bytes());
    }
    bytes.extend_from_slice(b"needle hit line\nafter line\n");
    let path = t.write("big.txt", bytes);
    let o = ShellGrepOptions {
        literal: true,
        before_context: 2,
        after_context: 1,
        ..Default::default()
    };
    let m = Matcher::new("needle hit", &o).unwrap();
    let r = scan(&path, "big.txt", None, &o, &m, &AtomicBool::new(false)).unwrap();
    assert_eq!(r.count, 1);
    assert_eq!(
        r.rows
            .iter()
            .map(|r| (r.line_number, r.is_match, r.text.as_str()))
            .collect::<Vec<_>>(),
        [
            (4999, false, "filler line number 04999"),
            (5000, false, "filler line number 05000"),
            (5001, true, "needle hit line"),
            (5002, false, "after line"),
        ]
    );
}

#[test]
fn invalid_utf8_is_checked_only_when_a_line_is_emitted() {
    let t = Temp::new();
    t.write("unrelated", b"\xff\xfe\n");
    t.write("match", b"\xff\ncontext\nneedle\n");
    t.write("binary", b"needle\0");
    let manager = WorkspaceManager::new().unwrap();
    let run = AtomicBool::new(false);
    let mut o = ShellGrepOptions {
        literal: true,
        require_utf8: true,
        before_context: 1,
        ..Default::default()
    };
    let search = |o: &ShellGrepOptions| shell_grep(&manager, &t.0, "needle", o, &run);
    let r = search(&o).unwrap();
    assert_eq!(r.total_matches, 1);
    assert_eq!(
        r.rows
            .iter()
            .map(|r| (r.path.as_str(), r.text.as_str()))
            .collect::<Vec<_>>(),
        [("match", "context"), ("match", "needle")]
    );
    o.mode = "count".into();
    assert_eq!(
        search(&o)
            .unwrap()
            .rows
            .iter()
            .map(|r| r.count)
            .collect::<Vec<_>>(),
        [1, 0]
    );
    o.mode = "files_without_match".into();
    assert_eq!(search(&o).unwrap().rows[0].path, "unrelated");
    o.mode = "lines".into();
    o.before_context = 2;
    assert!(search(&o).is_err());
    t.write("match", b"needle\xff\n");
    assert!(search(&o).is_err());
}

#[test]
fn files_with_matches_stops_at_the_first_matching_line() {
    let t = Temp::new();
    let run = AtomicBool::new(false);
    let mut o = ShellGrepOptions {
        mode: "files_with_matches".into(),
        require_utf8: true,
        after_context: 8,
        ..Default::default()
    };
    for large in [false, true] {
        let mut bytes = b"other\nneedle\nneedle\xff\nneedle\n".to_vec();
        if large {
            bytes.resize(3 * CHUNK_BYTES + 1, b'x');
        }
        let path = t.write("list", bytes);
        for literal in [false, true] {
            o.literal = literal;
            let m = Matcher::new("needle", &o).unwrap();
            let r = scan(&path, "list", None, &o, &m, &run).unwrap();
            assert_eq!((r.count, r.rows.len(), r.rows[0].count), (1, 1, 1));
        }
    }
    let path = t.write("list", b"needle\xff\nneedle\n");
    let m = Matcher::new("needle", &o).unwrap();
    assert!(scan(&path, "list", None, &o, &m, &run).is_err());
    o.max_per_file = Some(0);
    assert!(
        scan(&path, "list", None, &o, &m, &run)
            .unwrap()
            .rows
            .is_empty()
    );
}

#[test]
fn recursive_grep_filters_context_per_file_inversion_and_wire_budget() {
    let t = Temp::new();
    t.write("a.ts", "before\nneedle\nlater\nother\nNEEDLE\n");
    t.write("b.ts", "nothing\n");
    t.write("skip/deep.ts", "needle");
    t.write("a.js", "needle");
    t.write(".hidden.ts", "needle");
    let manager = WorkspaceManager::new().unwrap();
    let run = AtomicBool::new(false);
    let mut o = ShellGrepOptions {
        include_globs: vec!["*.ts".into()],
        exclude_dirs: vec!["skip".into()],
        ignore_case: true,
        literal: true,
        before_context: 1,
        after_context: 1,
        max_per_file: Some(1),
        ..Default::default()
    };
    let query = |o: &ShellGrepOptions| shell_grep(&manager, &t.0, "needle", o, &run).unwrap();
    let r = query(&o);
    assert_eq!((r.matched_files, r.total_matches), (1, 1));
    assert_eq!(
        r.rows
            .iter()
            .map(|r| (r.line_number, r.is_match, r.text.as_str()))
            .collect::<Vec<_>>(),
        [
            (1, false, "before"),
            (2, true, "needle"),
            (3, false, "later")
        ]
    );
    o.max_per_file = None;
    o.mode = "files_without_match".into();
    assert_eq!(query(&o).rows[0].path, "b.ts");
    o.mode = "count".into();
    o.invert_match = true;
    let r = query(&o);
    assert_eq!(r.total_matches, 4);
    assert_eq!(r.rows.iter().map(|r| r.count).collect::<Vec<_>>(), [3, 1]);
    o.max_output_bytes = Some(1);
    assert!(query(&o).truncated);
}

#[test]
fn warmed_shell_search_uses_index_and_honors_hidden_and_ignore() {
    let t = Temp::new();
    t.write(".git/HEAD", "ref: refs/heads/main\n");
    t.write("src/x", "trigram hit");
    t.write("ignored/x", "trigram hit");
    t.write(".hidden/x", "trigram hit");
    t.write(".gitignore", "ignored/\n");
    let manager = WorkspaceManager::new().unwrap();
    let o = ShellGrepOptions {
        respect_gitignore: true,
        ..Default::default()
    };
    let ignored = t.0.join("ignored");
    let run = AtomicBool::new(false);
    // Explicitly addressing a pruned directory must never look like zero hits.
    // A depth limit forces the non-indexed path even on very fast machines.
    let cold = ShellGrepOptions {
        respect_gitignore: true,
        max_depth: Some(1),
        ..Default::default()
    };
    assert!(shell_grep(&manager, &ignored, "trigram", &cold, &run).is_err());
    let end = std::time::Instant::now() + std::time::Duration::from_secs(8);
    loop {
        let r = shell_grep(&manager, &t.0, "trigram", &o, &run).unwrap();
        assert_eq!(r.rows.len(), 1);
        assert_eq!(r.rows[0].path, "src/x");
        if r.indexed {
            break;
        }
        assert!(std::time::Instant::now() < end);
        std::thread::yield_now();
    }
    assert!(shell_grep(&manager, &ignored, "trigram", &o, &run).is_err());
}

#[test]
fn fused_walk_reuses_warm_subrepo_index_under_non_git_parent() {
    let t = Temp::new();
    t.write("repo_a/.git/HEAD", "ref: refs/heads/main\n");
    t.write("repo_a/.gitignore", "ignored/\n");
    t.write("repo_a/src/hit.rs", "unique_marker_xyz\n");
    t.write("repo_a/ignored/nope.rs", "unique_marker_xyz\n");
    t.write("plain/other.rs", "unique_marker_xyz\n");
    let manager = WorkspaceManager::new().unwrap();
    let run = AtomicBool::new(false);
    let o = ShellGrepOptions {
        respect_gitignore: true,
        require_git: true,
        literal: true,
        ..Default::default()
    };
    // Warm repo_a first.
    let repo_a = t.0.join("repo_a");
    let end = std::time::Instant::now() + std::time::Duration::from_secs(8);
    loop {
        let r = shell_grep(&manager, &repo_a, "unique_marker_xyz", &o, &run).unwrap();
        assert_eq!(r.rows.len(), 1);
        if r.indexed {
            break;
        }
        assert!(std::time::Instant::now() < end);
        std::thread::yield_now();
    }
    // Now search the non-git parent: repo_a hits warm trigram index, plain walks cold!
    // macOS FSEvents can deliver creation events from fixture setup right after initial warm,
    // briefly putting repo_a into refresh/reconcile; retry until the warm subrepo settles.
    let end = std::time::Instant::now() + std::time::Duration::from_secs(8);
    loop {
        let parent = shell_grep(&manager, &t.0, "unique_marker_xyz", &o, &run).unwrap();
        assert_eq!(
            parent
                .rows
                .iter()
                .map(|r| r.path.as_str())
                .collect::<Vec<_>>(),
            ["plain/other.rs", "repo_a/src/hit.rs"]
        );
        if parent.indexed {
            break;
        }
        assert!(
            std::time::Instant::now() < end,
            "parent search never reused warm repo_a index"
        );
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
}

#[test]
fn max_depth_zero_and_gnu_grep_bom_and_utf16_warm_parity() {
    let t = Temp::new();
    t.write("root.txt", "\u{feff}needle\n");
    let mut utf16 = vec![0xFF, 0xFE];
    for u in "needle\n".encode_utf16() {
        utf16.extend_from_slice(&u.to_le_bytes());
    }
    // Append an unpaired low surrogate after the valid matching line.
    utf16.extend_from_slice(&0xDC00u16.to_le_bytes());
    t.write("utf16.txt", utf16);

    let manager = WorkspaceManager::new().unwrap();
    let run = AtomicBool::new(false);

    // 1. max_depth = 0 matches nothing inside a directory (rg parity).
    let zero = shell_grep(
        &manager,
        &t.0,
        "needle",
        &ShellGrepOptions {
            max_depth: Some(0),
            ..Default::default()
        },
        &run,
    )
    .unwrap();
    assert_eq!((zero.matched_files, zero.total_matches), (0, 0));

    // 2. GNU grep (decode_bom = false) does not strip UTF-8 BOM before ^needle$.
    let gnu = shell_grep(
        &manager,
        &t.0.join("root.txt"),
        "^needle$",
        &ShellGrepOptions {
            decode_bom: false,
            ..Default::default()
        },
        &run,
    )
    .unwrap();
    assert_eq!(gnu.total_matches, 0);

    // 3. UTF-16 file with trailing lone surrogate matches BOTH cold and warm (indexed).
    let rg_opts = ShellGrepOptions {
        respect_gitignore: true,
        ..Default::default()
    };
    let end = std::time::Instant::now() + std::time::Duration::from_secs(8);
    loop {
        let r = shell_grep(&manager, &t.0, "^needle$", &rg_opts, &run).unwrap();
        let paths: Vec<_> = r.rows.iter().map(|row| row.path.as_str()).collect();
        assert_eq!(paths, ["root.txt", "utf16.txt"]);
        if r.indexed {
            break;
        }
        assert!(std::time::Instant::now() < end);
        std::thread::yield_now();
    }
}

#[test]
fn files_with_matches_limit_preserves_exact_totals() {
    let t = Temp::new();
    t.write(".git/info/exclude", "");
    for i in 0..40 {
        t.write(&format!("f{i:02}.txt"), "common_match_token\n");
    }
    let manager = WorkspaceManager::new().unwrap();
    let run = AtomicBool::new(false);
    let opts = ShellGrepOptions {
        respect_gitignore: true,
        literal: true,
        mode: "files_with_matches".into(),
        limit: Some(1),
        ..Default::default()
    };
    let end = std::time::Instant::now() + std::time::Duration::from_secs(8);
    loop {
        let r = shell_grep(&manager, &t.0, "common_match_token", &opts, &run).unwrap();
        assert_eq!(r.rows.len(), 1);
        assert!(!r.truncated);
        assert_eq!(r.matched_files, 40);
        assert_eq!(r.total_matches, 40);
        if r.indexed {
            break;
        }
        assert!(std::time::Instant::now() < end);
        std::thread::yield_now();
    }

    // files_without_match must not let empty-row matching files consume limit slots.
    let inv = Temp::new();
    inv.write("a_match.txt", "needle\n");
    inv.write("b_match.txt", "needle\n");
    inv.write("z_unmatched.txt", "nothing here\n");
    let inv_opts = ShellGrepOptions {
        literal: true,
        mode: "files_without_match".into(),
        limit: Some(1),
        ..Default::default()
    };
    let inv_res = shell_grep(&manager, &inv.0, "needle", &inv_opts, &run).unwrap();
    assert!(!inv_res.truncated);
    assert_eq!(inv_res.matched_files, 2);
    assert_eq!(inv_res.total_matches, 2);
    assert_eq!(
        inv_res
            .rows
            .iter()
            .map(|r| r.path.as_str())
            .collect::<Vec<_>>(),
        ["z_unmatched.txt"]
    );
}

#[cfg(unix)]
#[test]
fn explicit_file_links_keep_their_display_name_and_fifos_do_not_block() {
    use std::ffi::CString;
    use std::os::unix::{ffi::OsStrExt, fs::symlink};
    let t = Temp::new();
    let file = t.write("target", "needle\n");
    let link = t.0.join("alias");
    symlink(file, &link).unwrap();
    let run = AtomicBool::new(false);
    let m = WorkspaceManager::new().unwrap();
    let result = shell_grep(&m, &link, "needle", &ShellGrepOptions::default(), &run).unwrap();
    assert_eq!(result.rows[0].path, "alias");
    let fifo = t.0.join("fifo");
    let cpath = CString::new(fifo.as_os_str().as_bytes()).unwrap();
    assert_eq!(unsafe { libc::mkfifo(cpath.as_ptr(), 0o600) }, 0);
    // Direct open + explicit target + directory walk must never block on an unread FIFO.
    assert!(super::super::platform::open_file(&fifo).is_ok());
    assert!(shell_grep(&m, &fifo, "needle", &ShellGrepOptions::default(), &run).is_err());
    let dir_res = shell_grep(&m, &t.0, "needle", &ShellGrepOptions::default(), &run).unwrap();
    assert_eq!(dir_res.total_matches, 1);
    assert_eq!(dir_res.rows[0].path, "target");
}

#[test]
fn large_text_with_unique_matches_is_searchable_when_warm() {
    let t = Temp::new();
    let mut data = vec![b'x'; super::super::trigram::MAX_INDEXED_FILE_BYTES as usize];
    data.extend_from_slice(b"\nunique-at-the-end\n");
    t.write("large", data);
    let m = WorkspaceManager::new().unwrap();
    let run = AtomicBool::new(false);
    let opts = ShellGrepOptions {
        respect_gitignore: true,
        literal: true,
        ..Default::default()
    };
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(12);
    loop {
        let result = shell_grep(&m, &t.0, "unique-at-the-end", &opts, &run).unwrap();
        assert_eq!(result.total_matches, 1);
        assert_eq!(result.rows[0].line_number, 2);
        if result.indexed {
            break;
        }
        assert!(std::time::Instant::now() < deadline);
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    assert_eq!(m.unindexed_text_docs(), 1);
}
