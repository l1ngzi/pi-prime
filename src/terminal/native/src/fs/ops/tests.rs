use super::super::trigram;
use super::super::workspace::WorkspaceManager;
use std::fs;
use std::sync::atomic::AtomicBool;
use std::time::Instant;
use crate::fs::tests::Temp;
use super::*;
use super::du::*;
use super::grep::*;
static RUN: AtomicBool = AtomicBool::new(false);

#[test]
fn ls_sorts_resolves_directory_links_skips_broken_and_checks_one_more() {
    let t = Temp::new();
    t.write("Z-file", "x");
    t.write(".env", "x");
    t.write("alpha", "x");
    let dir = t.0.join("B-dir");
    fs::create_dir(&dir).unwrap();
    t.dir_link(&dir, "link");
    let doomed = t.0.join("doomed");
    fs::create_dir(&doomed).unwrap();
    t.dir_link(&doomed, "zz-broken");
    fs::remove_dir(doomed).unwrap();
    let exact = ls(&t.0, Some(5), &RUN).unwrap();
    assert_eq!(
        exact.entries,
        [".env", "alpha", "B-dir/", "link/", "Z-file"]
    );
    assert!(!exact.entry_limit_reached);
    let one = ls(&t.0, Some(0), &RUN).unwrap();
    assert_eq!(one.entries, [".env"]);
    assert!(one.entry_limit_reached);
    assert!(
        ls(&t.0.join("alpha"), None, &RUN)
            .err()
            .unwrap()
            .to_string()
            .starts_with("Not a directory:")
    );
    assert!(
        ls(&t.0.join("missing"), None, &RUN)
            .err()
            .unwrap()
            .to_string()
            .starts_with("Path not found:")
    );
}

#[test]
fn find_anchors_path_globs_matches_dotfiles_and_uses_smart_case() {
    let t = Temp::new();
    for f in [
        "src/a.ts",
        "src/.hidden.ts",
        "src/sub/b.ts",
        "src/sub/Z.TS",
        "pkg/src/c.ts",
    ] {
        t.write(f, "text");
    }
    let m = WorkspaceManager::new().unwrap();
    let get = |g| find(&m, &t.0, g, None, &RUN).unwrap().entries;
    assert_eq!(get("././src/*.ts"), ["src/.hidden.ts", "src/a.ts"]);
    assert_eq!(
        get("src/**/*.ts"),
        ["src/.hidden.ts", "src/a.ts", "src/sub/Z.TS", "src/sub/b.ts"]
    );
    assert_eq!(get("*.TS"), ["src/sub/Z.TS"]);
    assert_eq!(get("*.ts").len(), 5);
    assert_eq!(
        get("src/**"),
        [
            "src/.hidden.ts",
            "src/a.ts",
            "src/sub/",
            "src/sub/Z.TS",
            "src/sub/b.ts"
        ]
    );
    assert_eq!(get("src"), ["pkg/src/", "src/"]);
    let absolute = t.0.join("src").join("*.ts");
    assert_eq!(
        get(absolute.to_str().unwrap()),
        ["src/.hidden.ts", "src/a.ts"]
    );
    #[cfg(windows)]
    assert_eq!(get(r".\src\*.ts"), ["src/.hidden.ts", "src/a.ts"]);
    let limited = find(&m, &t.0, "*.ts", Some(3), &RUN).unwrap();
    assert!(limited.result_limit_reached);
    assert_eq!(limited.entries.len(), 3);
    assert!(
        !find(&m, &t.0, "*.ts", Some(5), &RUN)
            .unwrap()
            .result_limit_reached
    );
}

#[test]
fn grep_matches_binary_globs_nonunicode_context_and_limits() {
    let t = Temp::new();
    let file = t.write(
        "src/a.rs",
        b"zero\r\nMe+ one\nmiddle\rinside\nme+ two\nme+ three\n\xfflast\n",
    );
    t.write("src/b.txt", "me+ other\n");
    t.write("src/binary.rs", b"me+\0\n");
    t.write("other/a.rs", "me+ else\n");
    let m = WorkspaceManager::new().unwrap();
    let mut opts = GrepOptions {
        literal: true,
        ignore_case: true,
        context: 1,
        limit: Some(2),
        glob: Some("././src/*.rs".into()),
    };
    let result = grep(&m, &t.0, "me+", &opts, &RUN).unwrap();
    assert!(result.match_limit_reached);
    assert_eq!(
        result
            .lines
            .iter()
            .map(|l| (l.line_number, l.text.as_str(), l.is_match))
            .collect::<Vec<_>>(),
        [
            (1, "zero", false),
            (2, "Me+ one", true),
            (3, "middle\rinside", false),
            (4, "me+ two", true),
            (5, "me+ three", false)
        ]
    );
    assert!(result.lines.iter().all(|l| l.path == "src/a.rs"));
    opts.glob = Some("!./src/*.rs".into());
    opts.context = 0;
    let without = grep(&m, &t.0, "me+", &opts, &RUN).unwrap();
    assert_eq!(without.matches, 2);
    assert!(!without.match_limit_reached);
    opts.glob = Some("*.rs".into());
    opts.literal = false;
    opts.ignore_case = false;
    opts.limit = None;
    let regex = grep(&m, &t.0, r"^me\+ (two|else)$", &opts, &RUN).unwrap();
    assert_eq!(regex.matches, 2);
    opts.context = 1;
    let single = grep(&m, &file, "three", &opts, &RUN).unwrap();
    assert_eq!(single.lines.last().unwrap().text, "�last");
    assert_eq!(single.lines[0].path, "a.rs");
    assert!(!single.indexed);
    let invalid = grep(&m, &file, "(", &opts, &RUN).err().unwrap();
    assert!(format!("{invalid:#}").contains("unclosed"));
    let ignored = t.write("ignored", "specific");
    t.write(".gitignore", "ignored\n");
    assert_eq!(
        grep(&m, &ignored, "specific", &GrepOptions::default(), &RUN)
            .unwrap()
            .matches,
        1
    );
    t.write("lone-cr", b"keep\r");
    assert_eq!(
        grep(
            &m,
            &t.0.join("lone-cr"),
            "keep",
            &GrepOptions::default(),
            &RUN
        )
        .unwrap()
        .lines[0]
            .text,
        "keep\r"
    );
}

#[test]
fn grep_preserves_the_last_global_matches_context_across_parallel_files() {
    let t = Temp::new();
    t.write("a", "yes\n");
    t.write("b", "before\nyes\nyes\nafter\n");
    t.write("c", "yes");
    let m = WorkspaceManager::new().unwrap();
    let opts = GrepOptions {
        limit: Some(2),
        context: 2,
        ..Default::default()
    };
    let result = grep(&m, &t.0, "yes", &opts, &RUN).unwrap();
    assert!(result.match_limit_reached);
    let rows: Vec<_> = result
        .lines
        .iter()
        .map(|l| (l.path.as_str(), l.line_number, l.is_match))
        .collect();
    assert_eq!(
        rows,
        [
            ("a", 1, true),
            ("b", 1, false),
            ("b", 2, true),
            ("b", 3, false),
            ("b", 4, false)
        ]
    );
    let exact = grep(
        &m,
        &t.0,
        "yes",
        &GrepOptions {
            limit: Some(4),
            context: 2,
            ..Default::default()
        },
        &RUN,
    )
    .unwrap();
    assert!(!exact.match_limit_reached);
    assert_eq!(exact.matches, 4);
}

#[cfg(unix)]
#[test]
fn explicit_file_links_keep_their_display_name_and_fifos_do_not_block() {
    use std::ffi::CString;
    use std::os::unix::{ffi::OsStrExt, fs::symlink};
    let t = Temp::new();
    let file = t.write("target", "needle");
    let link = t.0.join("alias");
    symlink(file, &link).unwrap();
    let m = WorkspaceManager::new().unwrap();
    let result = grep(&m, &link, "needle", &GrepOptions::default(), &RUN).unwrap();
    assert_eq!(result.lines[0].path, "alias");
    let fifo = t.0.join("fifo");
    let cpath = CString::new(fifo.as_os_str().as_bytes()).unwrap();
    assert_eq!(unsafe { libc::mkfifo(cpath.as_ptr(), 0o600) }, 0);
    assert_eq!(
        grep(&m, &fifo, "needle", &GrepOptions::default(), &RUN)
            .unwrap()
            .matches,
        0
    );
}

#[test]
fn grep_large_context_bounds_the_wire_and_counts_all_display_bytes() {
    let t = Temp::new();
    let long = format!("{}😀tail", "x".repeat(499));
    let file = t.write("x", format!("{long}\nhit\n{}", "z\n".repeat(18000)));
    let m = WorkspaceManager::new().unwrap();
    let result = grep(
        &m,
        &file,
        "hit",
        &GrepOptions {
            context: usize::MAX,
            ..Default::default()
        },
        &RUN,
    )
    .unwrap();
    assert!(result.lines_truncated);
    assert_eq!(
        result.lines[0].text,
        format!("{}... [truncated]", "x".repeat(499))
    );
    assert_eq!(result.total_lines, 18002);
    let bytes = format!("x-1- {}... [truncated]\nx:2: hit", "x".repeat(499)).len()
        + (3..=18002)
            .map(|n| format!("\nx-{n}- z").len())
            .sum::<usize>();
    assert_eq!(result.total_bytes, bytes);
    assert!(result.lines.len() < result.total_lines);
    let displayed: usize = result
        .lines
        .iter()
        .enumerate()
        .map(|(i, row)| {
            row.path.len()
                + row.line_number.ilog10() as usize
                + 1
                + 3
                + row.text.len()
                + usize::from(i > 0)
        })
        .sum();
    assert!(displayed > DISPLAY_LIMIT);
    assert!(displayed - result.lines.last().unwrap().text.len() <= DISPLAY_LIMIT + 32);
}

#[test]
fn large_text_with_unique_matches_is_searchable_when_warm() {
    let t = Temp::new();
    let mut data = vec![b'x'; trigram::MAX_INDEXED_FILE_BYTES as usize];
    data.extend_from_slice(b"\nunique-at-the-end\n");
    t.write("large", data);
    let m = WorkspaceManager::new().unwrap();
    let deadline = Instant::now() + std::time::Duration::from_secs(12);
    loop {
        let result =
            grep(&m, &t.0, "unique-at-the-end", &GrepOptions::default(), &RUN).unwrap();
        assert_eq!(result.matches, 1);
        assert_eq!(result.lines[0].line_number, 2);
        if result.indexed {
            break;
        }
        assert!(Instant::now() < deadline);
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    assert_eq!(m.stats()["unindexed_text_docs"], 1);
}

#[test]
fn du_excludes_match_basename_and_relative_path() {
    let t = Temp::new();
    t.write("src/cache/x", vec![0; 555]);
    t.write("src/keep", "ok");
    t.write("node_modules/mod", "discard");
    let o = DuOptions {
        exclude_globs: vec!["src/ca*".into(), "node_modules".into()],
        ..Default::default()
    };
    let r = du(&t.0, &o, &RUN, &super::super::pool("du-exclude").unwrap()).unwrap();
    assert_eq!(r.totals.file_count, 1);
    assert_eq!(r.totals.dir_count, 2);
}

#[test]
fn du_counts_all_physical_entries_once_skips_link_cycles_and_ranks() {
    let t = Temp::new();
    let file = t.write("sub/a", vec![b'a'; 8192]);
    fs::hard_link(&file, t.0.join("b-link")).unwrap();
    t.write(".gitignore", "sub\n");
    t.write(".git/object", "git");
    t.write("node_modules/dep", "dep");
    let link = t.dir_link(&t.0, "sub/loop");
    let pool = super::super::pool("du-test").unwrap();
    let opts = DuOptions {
        max_depth: 2,
        limit: 99,
        apparent_size: true,
        include_files: true,
        ..Default::default()
    };
    let result = du(&t.0, &opts, &RUN, &pool).unwrap();
    assert_eq!(result.totals.file_count, 5);
    assert_eq!(result.totals.dir_count, 4);
    assert_eq!(result.totals.error_count, 0);
    assert!(result.entries.iter().any(|e| e.path == ".git/object"));
    assert!(result.entries.iter().any(|e| e.path == "node_modules/dep"));
    assert!(
        result
            .entries
            .windows(2)
            .all(|p| p[0].logical_bytes > p[1].logical_bytes
                || p[0].logical_bytes == p[1].logical_bytes && p[0].path < p[1].path)
    );
    let listed = du(
        &t.0,
        &DuOptions {
            include_files: false,
            limit: 2,
            ..Default::default()
        },
        &RUN,
        &pool,
    )
    .unwrap();
    assert_eq!(listed.totals.logical_bytes, result.totals.logical_bytes);
    assert!(
        listed
            .entries
            .iter()
            .all(|e| e.is_dir && !e.path.contains('/'))
    );
    assert_eq!(listed.entries.len(), 2);
    assert!(listed.entries[0].allocated_bytes >= listed.entries[1].allocated_bytes);
    assert!(
        du(
            &t.0,
            &DuOptions {
                max_depth: 0,
                ..Default::default()
            },
            &RUN,
            &pool
        )
        .unwrap()
        .entries
        .is_empty()
    );
    assert_eq!(du(&link, &opts, &RUN, &pool).unwrap().totals.file_count, 1);
    assert_eq!(
        du(&link.join(""), &opts, &RUN, &pool)
            .unwrap()
            .totals
            .file_count,
        1
    );
    let one = du(&file, &opts, &RUN, &pool).unwrap();
    assert_eq!(one.totals.logical_bytes, 8192);
    assert_eq!(one.totals.file_count, 1);
    assert!(one.entries.is_empty());
    assert!(du(&t.0, &opts, &AtomicBool::new(true), &pool).is_err());
}

#[test]
fn du_handles_deep_directory_chain_without_stack_overflow() {
    let t = Temp::new();
    let base = fs::canonicalize(&t.0).unwrap();
    let depth = 160usize;
    let mut cur = base.clone();
    let mut created = Vec::with_capacity(depth * 2);
    for i in 0..depth {
        // Create a sibling directory at every level to force branching parallel traversal
        // across the parallel->iterative cutoff (depth 32).
        let sib = cur.join("s");
        fs::create_dir(&sib).unwrap();
        created.push(sib);
        cur.push("d");
        fs::create_dir(&cur).unwrap();
        created.push(cur.clone());
        if i == depth - 1 {
            fs::write(cur.join("leaf.bin"), vec![b'z'; 123]).unwrap();
        }
    }
    let leaf = cur.join("leaf.bin");

    let root_for_thread = base.clone();
    let res = std::thread::Builder::new()
        .name("du-deep-stack".into())
        .stack_size(512 * 1024)
        .spawn(move || {
            let pool = super::super::pool_sized("du-deep", 2).unwrap();
            let opts = DuOptions {
                max_depth: usize::MAX,
                limit: 500,
                apparent_size: true,
                files_only_size: true,
                ..Default::default()
            };
            du(&root_for_thread, &opts, &RUN, &pool).unwrap()
        })
        .unwrap()
        .join()
        .unwrap();

    assert_eq!(res.totals.file_count, 1);
    assert_eq!(res.totals.dir_count, (depth * 2 + 1) as u64);
    assert_eq!(res.totals.logical_bytes, 123);
    assert_eq!(res.totals.error_count, 0);
    // 160 spine dirs + 160 sibling dirs + 1 leaf file.
    assert_eq!(res.entries.len(), depth * 2 + 1);

    let _ = fs::remove_file(&leaf);
    for dir in created.into_iter().rev() {
        let _ = fs::remove_dir(&dir);
    }
}
