use super::super::platform::{self, DirEntryInfo};
use super::super::spill::SpillOptions;
use std::path::Path;
use std::sync::atomic::AtomicBool;

use super::accumulator::*;
use super::query::*;
use super::types::*;
use crate::fs::{pool, tests::Temp};
static RUN: AtomicBool = AtomicBool::new(false);
#[test]
fn full_listing_sorts_once_above_one_hundred_thousand_and_keeps_a_bounded_sorted_prefix() {
    let mut o = TreeQueryOptions {
        sort_by: "size".into(),
        ..Default::default()
    };
    assert_eq!(o.max_collect, Some(2_000_000));
    let mut file = DirEntryInfo {
        name: "row".into(),
        is_file: true,
        ..Default::default()
    };
    for (n, cap) in [(150_001usize, 2_000_000usize), (10, 3)] {
        o.max_collect = Some(cap);
        let q = Query::new(Path::new("."), &o).unwrap();
        for i in (0..n).rev() {
            file.logical_size = i as u64;
            q.record(Path::new("row"), &file, 1, &[i], || Ok(false))
                .unwrap();
        }
        assert_eq!(
            matches!(q.result.lock().unwrap().rows, Rows::All(_)),
            n <= cap
        );
        let r = q.finish("test").unwrap();
        assert_eq!(r.total_matched, n as u64);
        assert_eq!(r.truncated, n > cap);
        assert_eq!(r.entries.len(), n.min(cap));
        assert!(
            r.entries
                .iter()
                .enumerate()
                .all(|(i, e)| e.size == i as u64)
        );
    }
}

#[cfg(windows)]
#[test]
fn system_only_entries_are_visible_unless_cmd_excludes_them() {
    use std::os::windows::ffi::OsStrExt;
    use winapi::um::{
        fileapi::SetFileAttributesW,
        winnt::{FILE_ATTRIBUTE_ARCHIVE, FILE_ATTRIBUTE_HIDDEN, FILE_ATTRIBUTE_SYSTEM},
    };
    let t = Temp::new();
    for (name, attrs) in [
        ("system", FILE_ATTRIBUTE_SYSTEM),
        ("archived", FILE_ATTRIBUTE_SYSTEM | FILE_ATTRIBUTE_ARCHIVE),
        ("hidden", FILE_ATTRIBUTE_SYSTEM | FILE_ATTRIBUTE_HIDDEN),
    ] {
        let path = t.write(name, "");
        let wide: Vec<_> = path.as_os_str().encode_wide().chain(Some(0)).collect();
        assert_ne!(unsafe { SetFileAttributesW(wide.as_ptr(), attrs) }, 0);
        let info = platform::entry_info(&path).unwrap();
        assert!(info.is_system());
        assert_eq!(info.is_hidden, name == "hidden");
    }
    t.write("visible", "");
    let pool = pool("attributes").unwrap();
    let mut o = TreeQueryOptions {
        skip_win_hidden: true,
        respect_gitignore: true,
        sort_by: "path".into(),
        ..Default::default()
    };
    let names = |o: &TreeQueryOptions| {
        tree_query(&t.0, o, &RUN, &pool)
            .unwrap()
            .entries
            .into_iter()
            .map(|e| e.rel_path)
            .collect::<Vec<_>>()
    };
    assert_eq!(names(&o), ["archived", "system", "visible"]);
    o.skip_win_system = true;
    assert_eq!(names(&o), ["visible"]);
    o.skip_win_hidden = false;
    o.skip_win_system = false;
    assert_eq!(names(&o), ["archived", "hidden", "system", "visible"]);
}

#[test]
fn tree_aggregation_pruning_ignore_depth_hidden_and_bounded_top_k() {
    let t = Temp::new();
    for (name, n) in [
        ("src/a.ts", 9),
        ("src/b.ts", 6),
        ("src/c.ts", 7),
        ("skip/x.ts", 100),
        ("node_modules/y.ts", 77),
        (".git/object", 2),
        (".dot.ts", 1),
    ] {
        t.write(name, vec![b'a'; n]);
    }
    t.write(".gitignore", "node_modules/\n");
    let pool = pool("tree-test").unwrap();
    let mut o = TreeQueryOptions {
        entry_kind: "files".into(),
        sort_by: "size".into(),
        descending: true,
        skip: 1,
        limit: Some(1),
        extensions: vec![".TS".into()],
        exclude_dir_globs: vec![GlobFilter {
            pattern: "skip".into(),
            case_sensitive: true,
            negate: false,
        }],
        skip_dotfiles: true,
        respect_gitignore: true,
        ..Default::default()
    };
    let query = |o: &TreeQueryOptions| tree_query(&t.0, o, &RUN, &pool).unwrap();
    let r = query(&o);
    assert_eq!(r.total_matched, 3);
    assert_eq!(r.entries[0].rel_path, "src/c.ts");
    assert!(!r.truncated);
    o.mode = "measure".into();
    let r = query(&o);
    assert!(r.entries.is_empty());
    let m = r.measure.unwrap();
    assert_eq!((m.count, m.sum, m.min, m.max), (3, 22, Some(6), Some(9)));
    o.mode = "group_ext".into();
    let g = query(&o).groups;
    assert_eq!(
        (&g[0].key, g[0].count, g[0].total_size),
        (&".ts".to_string(), 3, 22)
    );
    o.mode = "count".into();
    o.respect_gitignore = false;
    assert_eq!(query(&o).total_matched, 4);
    o.max_depth = Some(1);
    o.skip_dotfiles = false;
    assert_eq!(query(&o).total_matched, 1);
    o.max_depth = None;
    o.mode = "entries".into();
    o.limit = None;
    o.skip = 0;
    o.max_collect = Some(2);
    let r = query(&o);
    assert!(r.truncated);
    assert_eq!(r.entries.len(), 2);
    o.limit = Some(1);
    o.skip = 1;
    o.max_collect = None;
    let q = Query::new(&t.0, &o).unwrap();
    let mut info = platform::entry_info(&t.0.join("src/a.ts")).unwrap();
    for n in 0..5000 {
        info.logical_size = n;
        q.record(Path::new("x.ts"), &info, 1, &[n as usize], || Ok(false))
            .unwrap();
    }
    assert_eq!(q.result.lock().unwrap().rows.len(), 2);
    assert_eq!(q.finish("test").unwrap().entries[0].size, 4998);
}
#[test]
fn non_unicode_entries_do_not_abort_aggregates_or_evicted_top_k() {
    use std::ffi::OsString;
    #[cfg(windows)]
    let weird_name = {
        use std::os::windows::ffi::OsStringExt;
        OsString::from_wide(&[
            b'b' as u16,
            0xD800,
            b'.' as u16,
            b't' as u16,
            b'x' as u16,
            b't' as u16,
        ])
    };
    #[cfg(unix)]
    let weird_name = {
        use std::os::unix::ffi::OsStringExt;
        OsString::from_vec(vec![b'b', 0xFF, b'.', b't', b'x', b't'])
    };
    #[cfg(windows)]
    let weird_dot = {
        use std::os::windows::ffi::OsStringExt;
        OsString::from_wide(&[b'.' as u16, 0xD800])
    };
    #[cfg(unix)]
    let weird_dot = {
        use std::os::unix::ffi::OsStringExt;
        OsString::from_vec(vec![b'.', 0xFF])
    };
    let root = Path::new(".");
    let normal = DirEntryInfo {
        name: OsString::from("big.txt"),
        is_file: true,
        logical_size: 1000,
        ..Default::default()
    };
    let weird_small = DirEntryInfo {
        name: weird_name.clone(),
        is_file: true,
        logical_size: 25,
        ..Default::default()
    };
    let weird_hidden = DirEntryInfo {
        name: weird_dot,
        is_file: true,
        logical_size: 5,
        ..Default::default()
    };

    // 1. prune() must handle dotfile detection without rejecting non-Unicode names.
    let prune_opts = TreeQueryOptions {
        skip_dotfiles: true,
        ..Default::default()
    };
    let pq = Query::new(root, &prune_opts).unwrap();
    assert!(!pq.prune(Path::new(&weird_name), &weird_small).unwrap());
    assert!(
        pq.prune(Path::new(&weird_hidden.name), &weird_hidden)
            .unwrap()
    );

    // 2. measure / count / group_ext succeed across non-Unicode files.
    for mode in ["measure", "count", "group_ext"] {
        let opts = TreeQueryOptions {
            mode: mode.into(),
            entry_kind: "ps_files".into(),
            powershell_order: true,
            ..Default::default()
        };
        let q = Query::new(root, &opts).unwrap();
        q.record(Path::new(&weird_name), &weird_small, 1, &[0], || Ok(false))
            .unwrap();
        q.record(Path::new("big.txt"), &normal, 1, &[1], || Ok(false))
            .unwrap();
        let res = q.finish("test").unwrap();
        assert_eq!(res.total_matched, 2);
        if mode == "measure" {
            let m = res.measure.unwrap();
            assert_eq!(
                (m.count, m.sum, m.min, m.max),
                (2, 1025, Some(25), Some(1000))
            );
        } else if mode == "group_ext" {
            assert_eq!(res.groups.len(), 1);
            assert_eq!(
                (res.groups[0].key.as_str(), res.groups[0].count),
                (".txt", 2)
            );
        }
    }

    // 3. Top-K entries succeeds if the non-Unicode entry is evicted before finish().
    let top1_opts = TreeQueryOptions {
        mode: "entries".into(),
        sort_by: "size".into(),
        descending: true,
        limit: Some(1),
        ..Default::default()
    };
    let q = Query::new(root, &top1_opts).unwrap();
    // Visit the small weird file FIRST so it enters the heap, then gets evicted by `normal`.
    q.record(Path::new(&weird_name), &weird_small, 1, &[0], || Ok(false))
        .unwrap();
    q.record(Path::new("big.txt"), &normal, 1, &[1], || Ok(false))
        .unwrap();
    let res = q.finish("test").unwrap();
    assert_eq!(res.entries.len(), 1);
    assert_eq!(res.entries[0].rel_path, "big.txt");

    // 4. If a non-Unicode file actually survives into returned entries, finish() rejects safely.
    let weird_huge = DirEntryInfo {
        name: weird_name.clone(),
        is_file: true,
        logical_size: 5000,
        ..Default::default()
    };
    let q2 = Query::new(root, &top1_opts).unwrap();
    q2.record(Path::new("big.txt"), &normal, 1, &[0], || Ok(false))
        .unwrap();
    q2.record(Path::new(&weird_name), &weird_huge, 1, &[1], || Ok(false))
        .unwrap();
    assert!(q2.finish("test").is_err());
}
#[test]
fn spill_mode_bypasses_max_collect_in_both_streaming_and_ordered_modes() {
    let t = Temp::new();
    let logs = Temp::new();
    for i in 0..25 {
        t.write(&format!("f{i:02}.txt"), "x");
    }
    let p = pool("spill-tree").unwrap();
    for (ordered, log_name) in [(false, "stream.log"), (true, "ordered.log")] {
        let log = logs.0.join(log_name);
        let o = TreeQueryOptions {
            entry_kind: "files".into(),
            max_collect: Some(5), // intentionally far below 25 files
            powershell_order: ordered,
            spill: Some(SpillOptions {
                log_path: log.clone(),
                max_output_bytes: 32,
                max_log_bytes: 64 * 1024,
                prefix: String::new(),
                empty_rel: String::new(),
                use_root_prefix: false,
                use_root_basename: false,
                sep: "/".into(),
                dir_suffix: String::new(),
                eol: "\n".into(),
            }),
            ..Default::default()
        };
        let r = tree_query(&t.0, &o, &RUN, &p).unwrap();
        assert!(!r.truncated);
        assert!(r.entries.is_empty());
        assert_eq!(r.total_matched, 25);
        let spill = r.spill.expect("spill result");
        assert!(spill.log_written);
        assert!(!spill.log_truncated);
        let logged = std::fs::read_to_string(&log).unwrap();
        let mut lines: Vec<_> = logged.lines().collect();
        assert_eq!(lines.len(), 25);
        if ordered {
            let mut sorted = lines.clone();
            sorted.sort();
            assert_eq!(lines, sorted);
        } else {
            lines.sort();
            assert_eq!(lines[0], "f00.txt");
            assert_eq!(lines[24], "f24.txt");
        }
    }
}

#[test]
fn empty_directories_keep_their_real_child_count_and_stat_hidden_flags() {
    let t = Temp::new();
    let file = t.write(".hidden", "");
    t.write("parent/.child", "");
    std::fs::create_dir(t.0.join("empty")).unwrap();
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use winapi::um::{fileapi::SetFileAttributesW, winnt::FILE_ATTRIBUTE_HIDDEN};
        let name: Vec<u16> = file.as_os_str().encode_wide().chain(Some(0)).collect();
        assert_ne!(
            unsafe { SetFileAttributesW(name.as_ptr(), FILE_ATTRIBUTE_HIDDEN) },
            0
        );
    }
    assert!(platform::entry_info(&file).unwrap().is_hidden);
    assert!(
        platform::scan_dir_entries(&t.0, true)
            .unwrap()
            .iter()
            .find(|i| i.name == ".hidden")
            .unwrap()
            .is_hidden
    );
    let o = TreeQueryOptions {
        empty_only: true,
        skip_win_hidden: true,
        entry_kind: "dirs".into(),
        ..Default::default()
    };
    let r = tree_query(&t.0, &o, &RUN, &pool("empty").unwrap()).unwrap();
    assert_eq!(r.total_matched, 1);
    assert_eq!(r.entries[0].rel_path, "empty");
}

#[test]
fn single_thread_pool_promotes_past_inline_threshold_and_groups_ext_deterministically() {
    let t = Temp::new();
    for i in 0..80 {
        let ext = if i % 2 == 0 { "TXT" } else { "txt" };
        t.write(&format!("d{i:02}/f.{ext}"), "abcd");
    }
    let one = crate::fs::pool_sized("single-tree", 1).unwrap();
    let mut o = TreeQueryOptions {
        mode: "count".into(),
        ..Default::default()
    };
    let r = tree_query(&t.0, &o, &RUN, &one).unwrap();
    assert_eq!(r.total_matched, 160);
    o.mode = "group_ext".into();
    o.entry_kind = "files".into();
    let g = tree_query(&t.0, &o, &RUN, &one).unwrap();
    assert_eq!(g.groups.len(), 1);
    assert!(matches!(g.groups[0].key.as_str(), ".txt" | ".TXT"));
    assert_eq!((g.groups[0].count, g.groups[0].total_size), (80, 320));
    #[cfg(windows)]
    if g.backend != "mft_service" {
        assert_eq!(g.groups[0].key.as_str(), ".TXT");
    }
    // Mid-walk cancellation must abort cleanly.
    let cancelled = AtomicBool::new(true);
    assert!(tree_query(&t.0, &o, &cancelled, &one).is_err());
}

#[cfg(windows)]
#[test]
fn fast_windows_walk_traverses_trailing_dot_siblings() {
    let t = Temp::new();
    let plain = t.0.join("pkg");
    let dotted = std::fs::canonicalize(&t.0).unwrap().join("pkg.");
    std::fs::create_dir(&plain).unwrap();
    std::fs::create_dir(&dotted).unwrap();
    std::fs::write(plain.join("a.bin"), b"123").unwrap();
    std::fs::write(dotted.join("b.bin"), b"4567").unwrap();
    let pool = pool("trailing-dot").unwrap();
    let o = TreeQueryOptions {
        mode: "measure".into(),
        entry_kind: "files".into(),
        ..Default::default()
    };
    let r = tree_query(&t.0, &o, &RUN, &pool).unwrap();
    assert_eq!(r.total_matched, 2);
    assert_eq!(r.measure.unwrap().sum, 7);
    let _ = std::fs::remove_file(dotted.join("b.bin"));
    let _ = std::fs::remove_dir(&dotted);
}

#[test]
fn tail_only_selects_last_items_across_inline_and_parallel_walks() {
    let t = Temp::new();
    t.write("a/a.txt", "x");
    t.write("b/z.txt", "123456789");
    let p = pool("tail-inline").unwrap();
    let o = TreeQueryOptions {
        entry_kind: "files".into(),
        sort_by: "name".into(),
        tail: Some(1),
        ..Default::default()
    };
    let r = tree_query(&t.0, &o, &RUN, &p).unwrap();
    assert_eq!(r.total_matched, 2);
    assert!(!r.truncated);
    assert_eq!(r.entries.len(), 1);
    assert_eq!(r.entries[0].rel_path, "b/z.txt");

    let by_size = TreeQueryOptions {
        entry_kind: "files".into(),
        sort_by: "size".into(),
        tail: Some(1),
        ..Default::default()
    };
    let r2 = tree_query(&t.0, &by_size, &RUN, &p).unwrap();
    assert_eq!(r2.total_matched, 2);
    assert_eq!(r2.entries[0].size, 9);

    // Also exercise parallel promotion (> INLINE_DIRS directories) with tail_only.
    let big = Temp::new();
    for i in 0..80usize {
        big.write(&format!("d{i:02}/f.bin"), vec![b'x'; i + 1]);
    }
    let tail3 = TreeQueryOptions {
        entry_kind: "files".into(),
        sort_by: "size".into(),
        tail: Some(3),
        ..Default::default()
    };
    let r3 = tree_query(&big.0, &tail3, &RUN, &p).unwrap();
    assert_eq!(r3.total_matched, 80);
    assert!(!r3.truncated);
    let sizes: Vec<u64> = r3.entries.iter().map(|e| e.size).collect();
    assert_eq!(sizes, vec![78, 79, 80]);
}

#[test]
fn group_ext_preserves_first_seen_casing() {
    let o = TreeQueryOptions {
        mode: "group_ext".into(),
        entry_kind: "files".into(),
        powershell_order: true,
        ..Default::default()
    };
    let lower = DirEntryInfo {
        name: "a.txt".into(),
        is_file: true,
        logical_size: 2,
        ..Default::default()
    };
    let upper = DirEntryInfo {
        name: "b.TXT".into(),
        is_file: true,
        logical_size: 3,
        ..Default::default()
    };
    // Verify first-seen spelling wins both within an accumulator and across merges,
    // independent of OS readdir hash order.
    let q1 = Query::new(Path::new("."), &o).unwrap();
    q1.record(Path::new("a.txt"), &lower, 1, &[], || Ok(false))
        .unwrap();
    let mut batch = q1.new_accumulator();
    q1.record_into(&mut batch, Path::new("b.TXT"), &upper, 1, &[], || Ok(false))
        .unwrap();
    q1.merge_directory(batch).unwrap();
    let r1 = q1.finish("test").unwrap();
    assert_eq!(r1.groups.len(), 1);
    assert_eq!(
        (
            r1.groups[0].key.as_str(),
            r1.groups[0].count,
            r1.groups[0].total_size
        ),
        (".txt", 2, 5)
    );

    let q2 = Query::new(Path::new("."), &o).unwrap();
    q2.record(Path::new("b.TXT"), &upper, 1, &[], || Ok(false))
        .unwrap();
    q2.record(Path::new("a.txt"), &lower, 1, &[], || Ok(false))
        .unwrap();
    let r2 = q2.finish("test").unwrap();
    assert_eq!(r2.groups[0].key.as_str(), ".TXT");

    // On Windows NTFS, directory enumeration yields `a.txt` before `b.TXT`.
    #[cfg(windows)]
    {
        let t = Temp::new();
        t.write("a.txt", "12");
        t.write("b.TXT", "345");
        let p = pool("group-ext-case").unwrap();
        let r = tree_query(&t.0, &o, &RUN, &p).unwrap();
        assert_eq!(r.groups.len(), 1);
        assert_eq!(
            (
                r.groups[0].key.as_str(),
                r.groups[0].count,
                r.groups[0].total_size
            ),
            (".txt", 2, 5)
        );
    }
}

#[cfg(windows)]
#[test]
fn ordered_empty_only_distinguishes_trailing_dot_siblings() {
    let t = Temp::new();
    let plain = t.0.join("node");
    let dotted = std::fs::canonicalize(&t.0).unwrap().join("node.");
    std::fs::create_dir(&plain).unwrap();
    std::fs::create_dir(&dotted).unwrap();
    std::fs::write(dotted.join("inside.txt"), b"x").unwrap();
    let p = pool("empty-dot").unwrap();
    for sort_by in ["none", "path"] {
        let o = TreeQueryOptions {
            entry_kind: "dirs".into(),
            empty_only: true,
            max_depth: Some(1),
            sort_by: sort_by.into(),
            ..Default::default()
        };
        let r = tree_query(&t.0, &o, &RUN, &p).unwrap();
        let names: Vec<_> = r.entries.into_iter().map(|e| e.rel_path).collect();
        assert_eq!(names, vec!["node"], "sort_by={sort_by}");
    }
    let _ = std::fs::remove_file(dotted.join("inside.txt"));
    let _ = std::fs::remove_dir(&dotted);
}

#[cfg(windows)]
#[test]
fn gitignore_reads_exact_file_inside_trailing_dot_sibling_dir() {
    let t = Temp::new();
    std::fs::create_dir(t.0.join(".git")).unwrap();
    let plain = t.0.join("pkg");
    let dotted = std::fs::canonicalize(&t.0).unwrap().join("pkg.");
    std::fs::create_dir(&plain).unwrap();
    std::fs::create_dir(&dotted).unwrap();
    std::fs::write(plain.join(".gitignore"), "plain.txt\n").unwrap();
    std::fs::write(plain.join("plain.txt"), "1").unwrap();
    std::fs::write(plain.join("dotted.txt"), "2").unwrap();
    std::fs::write(dotted.join(".gitignore"), "dotted.txt\n").unwrap();
    std::fs::write(dotted.join("plain.txt"), "1").unwrap();
    std::fs::write(dotted.join("dotted.txt"), "2").unwrap();
    let p = pool("ignore-dot").unwrap();
    let o = TreeQueryOptions {
        entry_kind: "files".into(),
        respect_gitignore: true,
        require_git: true,
        extensions: vec!["txt".into()],
        sort_by: "path".into(),
        ..Default::default()
    };
    let r = tree_query(&t.0, &o, &RUN, &p).unwrap();
    let names: Vec<_> = r.entries.into_iter().map(|e| e.rel_path).collect();
    assert_eq!(names, vec!["pkg./plain.txt", "pkg/dotted.txt"]);
    let _ = std::fs::remove_file(dotted.join(".gitignore"));
    let _ = std::fs::remove_file(dotted.join("plain.txt"));
    let _ = std::fs::remove_file(dotted.join("dotted.txt"));
    let _ = std::fs::remove_dir(&dotted);
}

#[cfg(windows)]
#[test]
fn fast_walk_error_releases_handles_immediately_even_when_pool_is_saturated() {
    use std::os::windows::ffi::OsStrExt;
    use std::sync::{Arc, Barrier};
    use winapi::um::{
        fileapi::{CreateFileW, OPEN_EXISTING},
        handleapi::{CloseHandle, INVALID_HANDLE_VALUE},
        winbase::FILE_FLAG_BACKUP_SEMANTICS,
        winnt::GENERIC_READ,
    };

    let t = Temp::new();
    let target = t.0.join("target");
    std::fs::create_dir(&target).unwrap();
    for i in 0..80 {
        t.write(&format!("d{i:02}/f.txt"), "x");
    }
    // Place a directory link deep enough that walk_windows_fast promotes into the pool
    // before encountering `reject_links`.
    t.dir_link(&target, "d79/link");

    let p = crate::fs::pool_sized("saturated-fast", 2).unwrap();
    let entered = Arc::new(Barrier::new(3));
    let release = Arc::new(Barrier::new(3));
    for _ in 0..2 {
        let e = Arc::clone(&entered);
        let r = Arc::clone(&release);
        p.spawn(move || {
            e.wait();
            r.wait();
        });
    }
    entered.wait();

    let o = TreeQueryOptions {
        mode: "count".into(),
        reject_links: true,
        ..Default::default()
    };
    let err = tree_query(&t.0, &o, &RUN, &p).err().unwrap();
    assert!(
        err.to_string().contains("Link requires shell traversal"),
        "unexpected err: {err}"
    );

    // Before unblocking the saturated pool, exclusive open of a child dir must succeed
    // (proving queued Weak-backed closures hold zero directory handles).
    let wide: Vec<u16> =
        t.0.join("d70")
            .as_os_str()
            .encode_wide()
            .chain(Some(0))
            .collect();
    let exclusive = unsafe {
        CreateFileW(
            wide.as_ptr(),
            GENERIC_READ,
            0,
            std::ptr::null_mut(),
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS,
            std::ptr::null_mut(),
        )
    };
    assert_ne!(
        exclusive,
        INVALID_HANDLE_VALUE,
        "lingering handle kept directory open: {:?}",
        std::io::Error::last_os_error()
    );
    unsafe { CloseHandle(exclusive) };

    release.wait();
}

#[cfg(windows)]
#[test]
fn ordered_windows_walk_early_stop_matches_full_scan_and_handles_skip_and_cutoff() {
    let t = Temp::new();
    for i in 0..85usize {
        let dir_name = format!("g{i:02}");
        std::fs::create_dir_all(t.0.join(&dir_name).join("nested")).unwrap();
        t.write(&format!("{dir_name}/plain.txt"), "x");
        if i % 3 == 0 {
            std::fs::create_dir_all(t.0.join(&dir_name).join("nested").join("hit_sovits")).unwrap();
        }
        if i % 7 == 0 {
            std::fs::create_dir_all(t.0.join(&dir_name).join("hit_cosyvoice")).unwrap();
        }
    }
    let p = pool("ordered-early").unwrap();
    let pred = Predicate::Text {
        field: "name".into(),
        filter: GlobFilter {
            pattern: "sovits|cosyvoice".into(),
            case_sensitive: false,
            negate: false,
        },
        regex: true,
        exact: None,
    };
    let full_opts = TreeQueryOptions {
        entry_kind: "ps_dirs".into(),
        max_depth: Some(4),
        powershell_order: true,
        ignore_errors: true,
        predicate: Some(pred.clone()),
        ..Default::default()
    };
    let full = tree_query(&t.0, &full_opts, &RUN, &p).unwrap();
    assert!(!full.truncated);
    assert!(full.entries.len() > 20);
    let full_paths: Vec<String> = full.entries.iter().map(|e| e.rel_path.clone()).collect();

    for (skip, limit) in [(0, 1), (0, 10), (7, 5), (0, full_paths.len())] {
        let mut o = full_opts.clone();
        o.skip = skip;
        o.limit = Some(limit);
        o.early_stop = true;
        let got = tree_query(&t.0, &o, &RUN, &p).unwrap();
        assert!(!got.truncated, "skip={skip} limit={limit}");
        if skip + limit < full_paths.len() {
            assert!(got.early_stopped, "skip={skip} limit={limit}");
        }
        let got_paths: Vec<String> = got.entries.iter().map(|e| e.rel_path.clone()).collect();
        assert_eq!(
            got_paths,
            full_paths[skip..(skip + limit).min(full_paths.len())],
            "skip={skip} limit={limit}"
        );
    }

    // max_collect < skip + limit must NOT early-stop and must preserve truncated=true.
    let mut trunc_opts = full_opts.clone();
    trunc_opts.limit = Some(5);
    trunc_opts.max_collect = Some(2);
    trunc_opts.early_stop = true;
    let trunc = tree_query(&t.0, &trunc_opts, &RUN, &p).unwrap();
    assert!(trunc.truncated);
    assert_eq!(trunc.entries.len(), 2);

    // limit=0 returns empty and is not truncated.
    let mut zero_opts = full_opts.clone();
    zero_opts.limit = Some(0);
    zero_opts.early_stop = true;
    let zero = tree_query(&t.0, &zero_opts, &RUN, &p).unwrap();
    assert!(!zero.truncated);
    assert!(zero.entries.is_empty());

    // min_depth=0 with limit=1 stops immediately on matching root.
    let root_opts = TreeQueryOptions {
        min_depth: 0,
        entry_kind: "ps_dirs".into(),
        powershell_order: true,
        ignore_errors: true,
        limit: Some(1),
        early_stop: true,
        ..Default::default()
    };
    let root_hit = tree_query(&t.0, &root_opts, &RUN, &p).unwrap();
    assert!(!root_hit.truncated);
    assert!(root_hit.early_stopped);
    assert_eq!(root_hit.entries.len(), 1);
    assert_eq!(root_hit.entries[0].rel_path, "");
}

#[test]
fn basename_and_ps_regex_unicode_parity_guards() {
    let t = Temp::new();
    t.write(".env", "a");
    t.write("a.b.txt", "b");
    t.write("plain", "c");
    t.write("a.txt", "d");
    t.write("abz.txt", "e");
    std::fs::create_dir(t.0.join("dir.v1")).unwrap();
    let p = pool("basename-regex").unwrap();

    let base_re = |pat: &str, cs: bool| TreeQueryOptions {
        powershell_order: true,
        predicate: Some(Predicate::Text {
            field: "basename".into(),
            filter: GlobFilter {
                pattern: pat.into(),
                case_sensitive: cs,
                negate: false,
            },
            regex: true,
            exact: None,
        }),
        ..Default::default()
    };
    let run_names = |dir: &Path, o: &TreeQueryOptions| {
        tree_query(dir, o, &RUN, &p).map(|r| {
            r.entries
                .into_iter()
                .map(|e| e.rel_path)
                .collect::<Vec<_>>()
        })
    };
    assert_eq!(
        run_names(&t.0, &base_re("^$", false)).unwrap(),
        vec![".env"]
    );
    assert_eq!(
        run_names(&t.0, &base_re("^a\\.b$", false)).unwrap(),
        vec!["a.b.txt"]
    );
    assert_eq!(
        run_names(&t.0, &base_re("^dir\\.v1$", false)).unwrap(),
        vec!["dir.v1"]
    );
    // Dot, .* and negated classes must compile and run cleanly on ASCII filenames (R1-008/R1-009).
    assert_eq!(
        run_names(&t.0, &base_re("^.$", true)).unwrap(),
        vec!["a.txt"]
    );
    assert_eq!(
        run_names(&t.0, &base_re("^a.*z$", false)).unwrap(),
        vec!["abz.txt"]
    );
    assert!(
        run_names(&t.0, &base_re("^[^x]$", true))
            .unwrap()
            .contains(&"a.txt".to_string())
    );
    // .NET character-class subtraction, nested quantifiers, and Rust class set operators must fail closed.
    assert!(run_names(&t.0, &base_re("^[a-z-[aeiou]]+$", true)).is_err());
    assert!(run_names(&t.0, &base_re("[a&&b]", true)).is_err());
    assert!(run_names(&t.0, &base_re("[a--b]", true)).is_err());
    assert!(run_names(&t.0, &base_re("[a~~b]", true)).is_err());
    assert!(run_names(&t.0, &base_re("^a++$", true)).is_err());
    assert!(run_names(&t.0, &base_re("^a*+$", true)).is_err());
    assert!(run_names(&t.0, &base_re("^a{1,2}+$", true)).is_err());
    assert!(run_names(&t.0, &base_re("^a???$", true)).is_err());
    // Valid lazy quantifiers stay supported.
    assert_eq!(
        run_names(&t.0, &base_re("^a.+?z$", false)).unwrap(),
        vec!["abz.txt"]
    );
    // Double-star `**/` in PowerShell -like must fail closed (globset matches zero dirs, pwsh requires `/`).
    let dbl_star = TreeQueryOptions {
        powershell_order: true,
        predicate: Some(Predicate::Text {
            field: "name".into(),
            filter: GlobFilter {
                pattern: "**/a.txt".into(),
                case_sensitive: false,
                negate: false,
            },
            regex: false,
            exact: None,
        }),
        ..Default::default()
    };
    assert!(run_names(&t.0, &dbl_star).is_err());

    // CJK + ASCII directory stays on fast path for case-insensitive regex.
    let t_cjk = Temp::new();
    t_cjk.write("多模态.txt", "cjk");
    t_cjk.write("sovits_ok.txt", "hit");
    let lit_o = TreeQueryOptions {
        powershell_order: true,
        predicate: Some(Predicate::Text {
            field: "name".into(),
            filter: GlobFilter {
                pattern: "sovits".into(),
                case_sensitive: false,
                negate: false,
            },
            regex: true,
            exact: None,
        }),
        ..Default::default()
    };
    assert_eq!(run_names(&t_cjk.0, &lit_o).unwrap(), vec!["sovits_ok.txt"]);

    // Long s (U+017F) and Kelvin sign (U+212A) fail closed under case-insensitive ASCII regex.
    let t2 = Temp::new();
    t2.write("\u{017F}.txt", "longs");
    t2.write("sovits_ok.txt", "hit");
    let s_o = TreeQueryOptions {
        powershell_order: true,
        predicate: Some(Predicate::Text {
            field: "name".into(),
            filter: GlobFilter {
                pattern: "^s".into(),
                case_sensitive: false,
                negate: false,
            },
            regex: true,
            exact: None,
        }),
        ..Default::default()
    };
    assert!(run_names(&t2.0, &s_o).is_err());

    let t4 = Temp::new();
    t4.write("\u{212A}.txt", "kelvin");
    let k_o = TreeQueryOptions {
        powershell_order: true,
        predicate: Some(Predicate::Text {
            field: "name".into(),
            filter: GlobFilter {
                pattern: "k".into(),
                case_sensitive: false,
                negate: false,
            },
            regex: true,
            exact: None,
        }),
        ..Default::default()
    };
    assert!(run_names(&t4.0, &k_o).is_err());

    // Emoji (non-BMP surrogate pair) must fail closed on `.` / `[^...]` patterns,
    // yet succeed cleanly on literal alternation patterns without `.` / `[^...]`.
    let t3 = Temp::new();
    t3.write("\u{1F600}", "emoji");
    t3.write("sovits", "hit");
    assert_eq!(run_names(&t3.0, &lit_o).unwrap(), vec!["sovits"]);
    let dot_o = TreeQueryOptions {
        powershell_order: true,
        predicate: Some(Predicate::Text {
            field: "name".into(),
            filter: GlobFilter {
                pattern: "^.$".into(),
                case_sensitive: true,
                negate: false,
            },
            regex: true,
            exact: None,
        }),
        ..Default::default()
    };
    assert!(run_names(&t3.0, &dot_o).is_err());

    // Exact (-eq/-ceq) and wildcard (-like/-clike) fail closed on non-ASCII candidates
    // such as soft hyphen U+00AD, café, and CJK (R1-001/R1-003/R1-010).
    let t5 = Temp::new();
    t5.write("a\u{00AD}b.txt", "shy");
    let exact_o = TreeQueryOptions {
        powershell_order: true,
        predicate: Some(Predicate::Text {
            field: "basename".into(),
            filter: GlobFilter {
                pattern: "^ab$".into(),
                case_sensitive: true,
                negate: false,
            },
            regex: true,
            exact: Some("ab".into()),
        }),
        ..Default::default()
    };
    assert!(run_names(&t5.0, &exact_o).is_err());
    assert_eq!(run_names(&t.0, &exact_o).unwrap(), Vec::<String>::new());

    let t6 = Temp::new();
    t6.write("caf\u{00E9}", "cafe");
    let like_o = TreeQueryOptions {
        powershell_order: true,
        predicate: Some(Predicate::Text {
            field: "basename".into(),
            filter: GlobFilter {
                pattern: "caf?".into(),
                case_sensitive: true,
                negate: false,
            },
            regex: false,
            exact: None,
        }),
        ..Default::default()
    };
    assert!(run_names(&t6.0, &like_o).is_err());
    // Pure ASCII -like succeeds cleanly.
    let like_ascii = TreeQueryOptions {
        powershell_order: true,
        predicate: Some(Predicate::Text {
            field: "basename".into(),
            filter: GlobFilter {
                pattern: "a?z".into(),
                case_sensitive: false,
                negate: false,
            },
            regex: false,
            exact: None,
        }),
        ..Default::default()
    };
    assert_eq!(run_names(&t.0, &like_ascii).unwrap(), vec!["abz.txt"]);
}

#[test]
fn unordered_and_traversal_early_stop_halt_without_scanning_full_tree() {
    let t = Temp::new();
    for d in 0..80 {
        for f in 0..5 {
            t.write(&format!("d{d:02}/f{f}.ts"), "x");
        }
    }
    let p = pool("unordered-early-stop").unwrap();

    // Unordered (rg --files / fd style): sort_by = "none", early_stop = true
    let o = TreeQueryOptions {
        entry_kind: "files".into(),
        limit: Some(7),
        early_stop: true,
        omit_metadata: true,
        ..Default::default()
    };
    let r = tree_query(&t.0, &o, &RUN, &p).unwrap();
    assert_eq!(r.entries.len(), 7);
    assert!(!r.truncated);
    assert!(r.early_stopped);
    assert!(r.total_matched < 400, "should not scan all 400 files");

    // Unordered with skip + limit + spill
    let log = t.0.join("spill.log");
    let o_spill = TreeQueryOptions {
        entry_kind: "files".into(),
        skip: 3,
        limit: Some(5),
        early_stop: true,
        omit_metadata: true,
        spill: Some(SpillOptions {
            log_path: log,
            max_output_bytes: 8192,
            max_log_bytes: 65536,
            prefix: "".into(),
            empty_rel: ".".into(),
            use_root_prefix: false,
            use_root_basename: false,
            sep: "/".into(),
            dir_suffix: "".into(),
            eol: "\n".into(),
        }),
        ..Default::default()
    };
    let rs = tree_query(&t.0, &o_spill, &RUN, &p).unwrap();
    assert!(!rs.truncated);
    assert!(rs.early_stopped);
    let spill = rs.spill.expect("spill result");
    let text = String::from_utf8(
        base64::Engine::decode(&base64::engine::general_purpose::STANDARD, &spill.head_b64)
            .unwrap(),
    )
    .unwrap();
    assert_eq!(text.lines().count(), 5);

    // Traversal (unsorted find | head style): sort_by = "traversal", early_stop = true
    // Must match full traversal order entry-for-entry even when sibling files appear
    // alongside earlier subdirectories.
    let nested = Temp::new();
    nested.write("a_sub/deep/first.ts", "1");
    nested.write("a_sub/second.ts", "2");
    nested.write("m_sibling.ts", "3");
    nested.write("z_sub/last.ts", "4");
    nested.write("z_tail.ts", "5");
    let o_find_full = TreeQueryOptions {
        sort_by: "traversal".into(),
        entry_kind: "files".into(),
        omit_metadata: true,
        ..Default::default()
    };
    let full_order: Vec<String> = tree_query(&nested.0, &o_find_full, &RUN, &p)
        .unwrap()
        .entries
        .into_iter()
        .map(|e| e.rel_path)
        .collect();
    assert_eq!(full_order.len(), 5);
    for (skip, limit) in [(0, 1), (0, 2), (0, 3), (1, 2), (2, 2), (0, 5)] {
        let o_es = TreeQueryOptions {
            sort_by: "traversal".into(),
            entry_kind: "files".into(),
            skip,
            limit: Some(limit),
            early_stop: true,
            omit_metadata: true,
            ..Default::default()
        };
        let res = tree_query(&nested.0, &o_es, &RUN, &p).unwrap();
        let got: Vec<String> = res.entries.into_iter().map(|e| e.rel_path).collect();
        let want = &full_order[skip..(skip + limit).min(full_order.len())];
        assert_eq!(
            got, want,
            "traversal early_stop mismatch for skip={skip} limit={limit}"
        );
        assert_eq!(res.early_stopped, skip + limit < full_order.len());
    }

    let o_find = TreeQueryOptions {
        sort_by: "traversal".into(),
        entry_kind: "files".into(),
        limit: Some(10),
        early_stop: true,
        omit_metadata: true,
        ..Default::default()
    };
    let rf = tree_query(&t.0, &o_find, &RUN, &p).unwrap();
    assert_eq!(rf.entries.len(), 10);
    assert!(!rf.truncated);
    assert!(rf.early_stopped);
    assert!(rf.total_matched < 400);

    // Rare-filter traversal spillover (> 256 dirs) must still match full traversal order.
    let wide = Temp::new();
    for d in 0..270 {
        if d == 265 {
            wide.write(&format!("d{d:03}/unicorn.ts"), "hit");
        } else {
            wide.write(&format!("d{d:03}/other.ts"), "x");
        }
    }
    let o_rare = TreeQueryOptions {
        sort_by: "traversal".into(),
        entry_kind: "files".into(),
        name_globs: vec![GlobFilter {
            pattern: "unicorn.ts".into(),
            case_sensitive: true,
            negate: false,
        }],
        limit: Some(1),
        early_stop: true,
        omit_metadata: true,
        ..Default::default()
    };
    let rr = tree_query(&wide.0, &o_rare, &RUN, &p).unwrap();
    assert_eq!(rr.entries.len(), 1);
    assert_eq!(rr.entries[0].rel_path, "d265/unicorn.ts");

    // Exhausting all matches leaves early_stopped = false when nothing is skipped.
    let small = Temp::new();
    for f in 0..3 {
        small.write(&format!("only{f}.ts"), "x");
    }
    let o_exact = TreeQueryOptions {
        entry_kind: "files".into(),
        limit: Some(3),
        early_stop: true,
        omit_metadata: true,
        ..Default::default()
    };
    let re = tree_query(&small.0, &o_exact, &RUN, &p).unwrap();
    assert_eq!(re.entries.len(), 3);
    assert!(!re.early_stopped);
}

#[cfg(windows)]
#[test]
fn win_pool_cancel_while_caller_waits_and_worker_is_scanning_aborts_without_deadlock() {
    use super::win_pool::{WinStepCtx, WinWalkPool, WinWalkStrategy};
    use std::sync::{
        Arc, Condvar, Mutex,
        atomic::Ordering::{Acquire, Release},
    };
    use std::time::{Duration, Instant};

    struct CancelWhileWaitingStrategy {
        worker_active: Arc<(Mutex<bool>, Condvar)>,
    }

    impl WinWalkStrategy for CancelWhileWaitingStrategy {
        type Task = ();
        type Scratch = ();

        fn new_scratch(&self, _query: &Query) {}

        fn before_step(&self, _pool: &WinWalkPool<Self>, _has_local_pending: bool) -> bool {
            // Force the calling thread out of `run_worker_body` immediately so it blocks inside
            // `WinWalkPool::execute`'s `Condvar` wait loop while the Rayon helper scans.
            rayon::current_thread_index().is_some()
        }

        fn step(&self, _task: (), ctx: WinStepCtx<'_, Self>) -> bool {
            {
                let mut active = self.worker_active.0.lock().unwrap();
                *active = true;
                self.worker_active.1.notify_all();
            }
            let deadline = Instant::now() + Duration::from_secs(3);
            while !ctx.pool.stop.load(Acquire) {
                assert!(
                    Instant::now() < deadline,
                    "timed out waiting for execute() to propagate stop on cancel"
                );
                std::thread::sleep(Duration::from_millis(1));
            }
            false
        }

        fn finish_scratch(&self, _query: &Query, _scratch: ()) -> anyhow::Result<()> {
            Ok(())
        }
    }

    let t = Temp::new();
    let p = crate::fs::pool_sized("win-pool-cancel-wait", 2).unwrap();
    let cancel = Arc::new(AtomicBool::new(false));
    let worker_active = Arc::new((Mutex::new(false), Condvar::new()));

    let cancel_trigger = Arc::clone(&cancel);
    let active_wait = Arc::clone(&worker_active);
    let trigger = std::thread::spawn(move || {
        let mut active = active_wait.0.lock().unwrap();
        while !*active {
            active = active_wait.1.wait(active).unwrap();
        }
        drop(active);
        // Allow calling thread to settle inside `state_cv.wait_timeout`.
        std::thread::sleep(Duration::from_millis(15));
        cancel_trigger.store(true, Release);
    });

    let q = Query::new(&t.0, &TreeQueryOptions::default()).unwrap();
    let started = Instant::now();
    let err = match WinWalkPool::execute(
        q,
        vec![()],
        CancelWhileWaitingStrategy { worker_active },
        &cancel,
        &p,
    ) {
        Ok(_) => panic!("expected cancelled walk to return Err"),
        Err(err) => err,
    };
    trigger.join().unwrap();
    assert!(
        err.to_string().contains("Operation aborted"),
        "unexpected error: {err}"
    );
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "cancellation took too long: {:?}",
        started.elapsed()
    );
}

#[cfg(windows)]
fn assert_dir_exclusively_openable(path: &Path) {
    use std::os::windows::ffi::OsStrExt;
    use winapi::um::{
        fileapi::{CreateFileW, OPEN_EXISTING},
        handleapi::{CloseHandle, INVALID_HANDLE_VALUE},
        winbase::FILE_FLAG_BACKUP_SEMANTICS,
        winnt::GENERIC_READ,
    };

    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    let exclusive = unsafe {
        CreateFileW(
            wide.as_ptr(),
            GENERIC_READ,
            0,
            std::ptr::null_mut(),
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS,
            std::ptr::null_mut(),
        )
    };
    assert_ne!(
        exclusive,
        INVALID_HANDLE_VALUE,
        "lingering handle kept directory {:?} open: {:?}",
        path,
        std::io::Error::last_os_error()
    );
    unsafe { CloseHandle(exclusive) };
}

#[cfg(windows)]
struct SaturatedPoolGuard {
    release: std::sync::Arc<(std::sync::Mutex<bool>, std::sync::Condvar)>,
}

#[cfg(windows)]
impl SaturatedPoolGuard {
    fn saturate(pool: &rayon::ThreadPool, slots: usize) -> Self {
        use std::sync::{Arc, Condvar, Mutex};
        use std::time::{Duration, Instant};

        let entered = Arc::new((Mutex::new(0usize), Condvar::new()));
        let release = Arc::new((Mutex::new(false), Condvar::new()));
        for _ in 0..slots {
            let e = Arc::clone(&entered);
            let r = Arc::clone(&release);
            pool.spawn(move || {
                {
                    let mut n = e.0.lock().unwrap();
                    *n += 1;
                    e.1.notify_all();
                }
                let deadline = Instant::now() + Duration::from_secs(10);
                let mut released = r.0.lock().unwrap();
                while !*released {
                    let rem = deadline.saturating_duration_since(Instant::now());
                    if rem.is_zero() {
                        break;
                    }
                    let (next, _) = r.1.wait_timeout(released, rem).unwrap();
                    released = next;
                }
            });
        }
        let guard = Self { release };
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut count = entered.0.lock().unwrap();
        while *count < slots {
            let rem = deadline.saturating_duration_since(Instant::now());
            assert!(
                !rem.is_zero(),
                "timed out waiting to saturate Rayon test pool"
            );
            let (next, _) = entered.1.wait_timeout(count, rem).unwrap();
            count = next;
        }
        drop(count);
        guard
    }
}

#[cfg(windows)]
impl Drop for SaturatedPoolGuard {
    fn drop(&mut self) {
        let mut released = self.release.0.lock().unwrap();
        *released = true;
        self.release.1.notify_all();
    }
}

#[cfg(windows)]
#[test]
fn saturated_pool_walk_completed_by_caller_returns_immediately_without_waiting_for_queued_helpers()
{
    use super::walk_windows_fast::{FastStrategy, FastTask};
    use super::win_pool::WinWalkPool;
    use std::path::PathBuf;
    use std::sync::{Arc, mpsc};
    use std::time::Duration;

    let t = Temp::new();
    for i in 0..80 {
        t.write(&format!("d{i:02}/f.txt"), "payload");
    }

    let p = Arc::new(crate::fs::pool_sized("saturated-complete", 2).unwrap());
    let sat = SaturatedPoolGuard::saturate(&p, 2);

    // Call `WinWalkPool::execute` directly on a bounded thread so this test always
    // exercises `WinWalkPool` (independent of process-global `ACTIVE_DISK_WALKS`) and
    // fails cleanly on timeout without hanging the test runner.
    let (tx, rx) = mpsc::channel();
    let root = t.0.clone();
    let p_worker = Arc::clone(&p);
    let worker = std::thread::spawn(move || {
        let opts = TreeQueryOptions {
            entry_kind: "files".into(),
            mode: "count".into(),
            ..Default::default()
        };
        let q = Query::new(&root, &opts).unwrap();
        let root_handle = Arc::new(platform::open_dir_root(&root).unwrap());
        let pending: Vec<FastTask> = (0..80)
            .map(|i| {
                let name = format!("d{i:02}");
                FastTask::Child {
                    parent: Arc::clone(&root_handle),
                    name_utf16: name.encode_utf16().collect(),
                    rel: PathBuf::from(name),
                    depth: 1,
                }
            })
            .collect();
        drop(root_handle);
        let res = WinWalkPool::execute(
            q,
            pending,
            FastStrategy {
                needs_rel: false,
                step_hook: None,
            },
            &RUN,
            &p_worker,
        );
        let _ = tx.send(res);
    });

    let r = match rx.recv_timeout(Duration::from_secs(5)) {
        Ok(res) => res.unwrap(),
        Err(e) => {
            drop(sat);
            panic!("saturated WinWalkPool::execute timed out: {e}");
        }
    };
    worker.join().unwrap();
    assert_eq!(r.backend, platform::DIRECTORY_BACKEND);
    assert_eq!(r.total_matched, 80);

    // While all Rayon threads are still blocked on `sat`, queued unstarted closures
    // must hold zero open directory handles on BOTH the parent/root directory and children.
    assert_dir_exclusively_openable(&t.0);
    assert_dir_exclusively_openable(&t.0.join("d75"));

    drop(sat);
}

#[cfg(windows)]
#[test]
fn win_pool_error_waits_for_peer_worker_to_drop_local_dir_handles_before_returning() {
    use super::win_pool::{WinStepCtx, WinWalkPool, WinWalkStrategy};
    use std::sync::{Arc, Condvar, Mutex, atomic::Ordering::Acquire};
    use std::time::{Duration, Instant};

    struct HeldPair {
        _parent: Arc<platform::DirHandle>,
        _child: platform::DirHandle,
    }

    enum ErrHandleTask {
        Hold {
            active: HeldPair,
            extra_local: HeldPair,
            extra_global: HeldPair,
        },
        Fail,
        Inert(HeldPair),
    }

    struct ErrHandleStrategy {
        holding: Arc<(Mutex<bool>, Condvar)>,
    }

    impl WinWalkStrategy for ErrHandleStrategy {
        type Task = ErrHandleTask;
        type Scratch = ();

        fn new_scratch(&self, _query: &Query) {}

        fn before_step(&self, _pool: &WinWalkPool<Self>, _has_local_pending: bool) -> bool {
            rayon::current_thread_index().is_some()
        }

        fn step(&self, task: ErrHandleTask, ctx: WinStepCtx<'_, Self>) -> bool {
            match task {
                ErrHandleTask::Hold {
                    active,
                    extra_local,
                    extra_global,
                } => {
                    ctx.pool.add_children(2);
                    ctx.local.push(ErrHandleTask::Inert(extra_local));
                    ctx.local.push(ErrHandleTask::Inert(extra_global));
                    ctx.pool.donate_and_replenish(ctx.local, ctx.rayon_pool);
                    {
                        let mut g = self.holding.0.lock().unwrap();
                        *g = true;
                        self.holding.1.notify_all();
                    }
                    let deadline = Instant::now() + Duration::from_secs(3);
                    while !ctx.pool.stop.load(Acquire) {
                        assert!(Instant::now() < deadline, "timed out waiting for peer stop");
                        std::thread::sleep(Duration::from_millis(1));
                    }
                    // Simulate in-flight directory page unwind while still holding `active`
                    // on stack and `extra_local` in `ctx.local`.
                    std::thread::sleep(Duration::from_millis(35));
                    drop(active);
                    false
                }
                ErrHandleTask::Fail => {
                    let mut g = self.holding.0.lock().unwrap();
                    while !*g {
                        g = self.holding.1.wait(g).unwrap();
                    }
                    drop(g);
                    ctx.pool.fail(anyhow::anyhow!("boom-handle-test"));
                    false
                }
                ErrHandleTask::Inert(h) => {
                    drop(h);
                    ctx.pool.finish_zero_children();
                    true
                }
            }
        }

        fn finish_scratch(&self, _query: &Query, _scratch: ()) -> anyhow::Result<()> {
            Ok(())
        }
    }

    let t = Temp::new();
    let locked_dir = t.0.join("locked");
    std::fs::create_dir(&locked_dir).unwrap();
    let root_parent = Arc::new(platform::open_dir_root(&t.0).unwrap());
    let h_active = HeldPair {
        _parent: Arc::clone(&root_parent),
        _child: platform::open_dir_root(&locked_dir).unwrap(),
    };
    let h_local = HeldPair {
        _parent: Arc::clone(&root_parent),
        _child: platform::open_dir_root(&locked_dir).unwrap(),
    };
    let h_global = HeldPair {
        _parent: Arc::clone(&root_parent),
        _child: platform::open_dir_root(&locked_dir).unwrap(),
    };
    drop(root_parent);

    let p = crate::fs::pool_sized("win-pool-err-handles", 2).unwrap();
    let holding = Arc::new((Mutex::new(false), Condvar::new()));
    let q = Query::new(&t.0, &TreeQueryOptions::default()).unwrap();
    let err = match WinWalkPool::execute(
        q,
        vec![
            ErrHandleTask::Fail,
            ErrHandleTask::Hold {
                active: h_active,
                extra_local: h_local,
                extra_global: h_global,
            },
        ],
        ErrHandleStrategy { holding },
        &RUN,
        &p,
    ) {
        Ok(_) => panic!("expected walk to fail"),
        Err(err) => err,
    };
    assert!(
        err.to_string().contains("boom-handle-test"),
        "unexpected err: {err}"
    );

    // Every worker's stack, `local`, and `global` `DirHandle` on BOTH the parent/root
    // directory and child directory must already be closed BEFORE `execute()` returned `Err`.
    assert_dir_exclusively_openable(&t.0);
    assert_dir_exclusively_openable(&locked_dir);
}

#[cfg(windows)]
#[test]
fn finish_early_marks_early_stopped_when_only_global_queue_has_unscanned_dirs() {
    use super::walk_windows_fast::{FastStrategy, FastTask};
    use super::win_pool::WinWalkPool;
    use std::path::PathBuf;
    use std::sync::{Arc, mpsc};
    use std::time::Duration;

    let t = Temp::new();
    t.write("z_hit1/a.txt", "1");
    t.write("z_hit2/b.txt", "2");

    // Saturate a 1-thread Rayon pool so no helper steals `z_hit2` from `pool.global`.
    // Calling `WinWalkPool::execute` directly guarantees pool execution regardless of
    // process-global `ACTIVE_DISK_WALKS`.
    let p = Arc::new(crate::fs::pool_sized("early-global-only", 1).unwrap());
    let sat = SaturatedPoolGuard::saturate(&p, 1);

    let run_direct = |limit: usize| -> TreeQueryResult {
        let (tx, rx) = mpsc::channel();
        let root = t.0.clone();
        let p_worker = Arc::clone(&p);
        let worker = std::thread::spawn(move || {
            let opts = TreeQueryOptions {
                entry_kind: "files".into(),
                limit: Some(limit),
                early_stop: true,
                omit_metadata: true,
                ..Default::default()
            };
            let q = Query::new(&root, &opts).unwrap();
            let root_handle = Arc::new(platform::open_dir_root(&root).unwrap());
            // `execute` pushes `pending.into_iter().rev()`, so `z_hit1` is popped first
            // (`local` empty, `scratch.subdirs` empty) while `z_hit2` stays in `pool.global`.
            let pending = vec![
                FastTask::Child {
                    parent: Arc::clone(&root_handle),
                    name_utf16: "z_hit2".encode_utf16().collect(),
                    rel: PathBuf::from("z_hit2"),
                    depth: 1,
                },
                FastTask::Child {
                    parent: Arc::clone(&root_handle),
                    name_utf16: "z_hit1".encode_utf16().collect(),
                    rel: PathBuf::from("z_hit1"),
                    depth: 1,
                },
            ];
            drop(root_handle);
            let res = WinWalkPool::execute(
                q,
                pending,
                FastStrategy {
                    needs_rel: true,
                    step_hook: None,
                },
                &RUN,
                &p_worker,
            );
            let _ = tx.send(res);
        });
        let res = rx
            .recv_timeout(Duration::from_secs(5))
            .expect("WinWalkPool::execute timed out")
            .unwrap();
        worker.join().unwrap();
        res
    };

    let r1 = run_direct(1);
    assert_eq!(r1.backend, platform::DIRECTORY_BACKEND);
    assert_eq!(r1.entries.len(), 1);
    assert!(
        r1.early_stopped,
        "expected early_stopped=true when global queue still held z_hit2"
    );

    // Exhausting both `z_hit1` and `z_hit2` (`limit: Some(2)`) must keep `early_stopped = false`.
    let r2 = run_direct(2);
    assert_eq!(r2.backend, platform::DIRECTORY_BACKEND);
    assert_eq!(r2.entries.len(), 2);
    assert!(
        !r2.early_stopped,
        "expected early_stopped=false when entire tree was exhausted"
    );

    assert_dir_exclusively_openable(&t.0);
    drop(sat);
}

#[cfg(windows)]
#[test]
fn fast_walk_marks_early_stopped_when_dequeued_child_or_discovered_subdirs_abort_on_peer_stop() {
    use super::walk_windows_fast::{FastHookPhase, FastStepHook, FastStrategy, FastTask};
    use super::win_pool::WinWalkPool;
    use std::path::{Path, PathBuf};
    use std::sync::{Arc, Condvar, Mutex, atomic::Ordering::Acquire};
    use std::time::{Duration, Instant};

    let p = crate::fs::pool_sized("fast-peer-stop-early", 2).unwrap();

    // 1. Dequeued `FastTask::Child`: `global`, `local`, and `current` are all empty when
    // Worker A calls `finish_early(false)`, while Worker B already popped `"skipped"` and
    // sees `pool.stop` before `open_dir_child`.
    let t1 = Temp::new();
    t1.write("hit/a.txt", "1");
    t1.write("skipped/b.txt", "2");
    let dequeued = Arc::new((Mutex::new(false), Condvar::new()));
    let dequeued_hook = Arc::clone(&dequeued);
    let hook1: FastStepHook = Arc::new(move |phase, pool| {
        let FastHookPhase::BeforeOpen(FastTask::Child { rel, .. }) = phase else {
            return;
        };
        let deadline = Instant::now() + Duration::from_secs(3);
        if rel == Path::new("skipped") {
            {
                let mut d = dequeued_hook.0.lock().unwrap();
                *d = true;
                dequeued_hook.1.notify_all();
            }
            while !pool.stop.load(Acquire) {
                assert!(Instant::now() < deadline, "timed out waiting for peer stop");
                std::thread::sleep(Duration::from_millis(1));
            }
        } else if rel == Path::new("hit") {
            let mut d = dequeued_hook.0.lock().unwrap();
            while !*d {
                let rem = deadline.saturating_duration_since(Instant::now());
                assert!(!rem.is_zero(), "timed out waiting for peer dequeue");
                let (next, _) = dequeued_hook.1.wait_timeout(d, rem).unwrap();
                d = next;
            }
        }
    });
    let opts1 = TreeQueryOptions {
        entry_kind: "files".into(),
        limit: Some(1),
        early_stop: true,
        omit_metadata: true,
        ..Default::default()
    };
    let root1 = Arc::new(platform::open_dir_root(&t1.0).unwrap());
    let pending1 = vec![
        FastTask::Child {
            parent: Arc::clone(&root1),
            name_utf16: "skipped".encode_utf16().collect(),
            rel: PathBuf::from("skipped"),
            depth: 1,
        },
        FastTask::Child {
            parent: Arc::clone(&root1),
            name_utf16: "hit".encode_utf16().collect(),
            rel: PathBuf::from("hit"),
            depth: 1,
        },
    ];
    drop(root1);
    let r1 = WinWalkPool::execute(
        Query::new(&t1.0, &opts1).unwrap(),
        pending1,
        FastStrategy {
            needs_rel: true,
            step_hook: Some(hook1),
        },
        &RUN,
        &p,
    )
    .unwrap();
    assert_eq!(r1.entries.len(), 1);
    assert_eq!(r1.entries[0].rel_path, "hit/a.txt");
    assert!(
        r1.early_stopped,
        "dequeued FastTask::Child dropped on peer stop must mark early_stopped=true"
    );

    // 2. Discovered `scratch.subdirs` dropped after `scan_fast_dir` when a peer triggers
    // `finish_early(false)` right after `unordered_early_stop_reached()` returned false.
    let t2 = Temp::new();
    t2.write("hit/a.txt", "1");
    t2.write("branch/nested/b.txt", "2");
    let after_scan = Arc::new((Mutex::new(false), Condvar::new()));
    let after_scan_hook = Arc::clone(&after_scan);
    let hook2: FastStepHook = Arc::new(move |phase, pool| {
        let deadline = Instant::now() + Duration::from_secs(3);
        match phase {
            FastHookPhase::BeforeOpen(FastTask::Child { rel, .. }) if rel == Path::new("hit") => {
                let mut ready = after_scan_hook.0.lock().unwrap();
                while !*ready {
                    let rem = deadline.saturating_duration_since(Instant::now());
                    assert!(!rem.is_zero(), "timed out waiting for branch scan");
                    let (next, _) = after_scan_hook.1.wait_timeout(ready, rem).unwrap();
                    ready = next;
                }
            }
            FastHookPhase::AfterScan(subdirs) if !subdirs.is_empty() => {
                {
                    let mut ready = after_scan_hook.0.lock().unwrap();
                    *ready = true;
                    after_scan_hook.1.notify_all();
                }
                while !pool.stop.load(Acquire) {
                    assert!(Instant::now() < deadline, "timed out waiting for peer stop");
                    std::thread::sleep(Duration::from_millis(1));
                }
            }
            _ => {}
        }
    });
    let root2 = Arc::new(platform::open_dir_root(&t2.0).unwrap());
    let pending2 = vec![
        FastTask::Child {
            parent: Arc::clone(&root2),
            name_utf16: "branch".encode_utf16().collect(),
            rel: PathBuf::from("branch"),
            depth: 1,
        },
        FastTask::Child {
            parent: Arc::clone(&root2),
            name_utf16: "hit".encode_utf16().collect(),
            rel: PathBuf::from("hit"),
            depth: 1,
        },
    ];
    drop(root2);
    let r2 = WinWalkPool::execute(
        Query::new(&t2.0, &opts1).unwrap(),
        pending2,
        FastStrategy {
            needs_rel: true,
            step_hook: Some(hook2),
        },
        &RUN,
        &p,
    )
    .unwrap();
    assert_eq!(r2.entries.len(), 1);
    assert_eq!(r2.entries[0].rel_path, "hit/a.txt");
    assert!(
        r2.early_stopped,
        "scratch.subdirs dropped on peer stop must mark early_stopped=true"
    );

    // 3. Genuine exhaustion of all directories with 0 skipped tasks keeps `early_stopped = false`.
    let opts_all = TreeQueryOptions {
        limit: Some(2),
        ..opts1
    };
    let root3 = Arc::new(platform::open_dir_root(&t1.0).unwrap());
    let pending3 = vec![
        FastTask::Child {
            parent: Arc::clone(&root3),
            name_utf16: "skipped".encode_utf16().collect(),
            rel: PathBuf::from("skipped"),
            depth: 1,
        },
        FastTask::Child {
            parent: Arc::clone(&root3),
            name_utf16: "hit".encode_utf16().collect(),
            rel: PathBuf::from("hit"),
            depth: 1,
        },
    ];
    drop(root3);
    let r3 = WinWalkPool::execute(
        Query::new(&t1.0, &opts_all).unwrap(),
        pending3,
        FastStrategy {
            needs_rel: true,
            step_hook: None,
        },
        &RUN,
        &p,
    )
    .unwrap();
    assert_eq!(r3.entries.len(), 2);
    assert!(
        !r3.early_stopped,
        "genuinely exhausted walk must leave early_stopped=false"
    );
}

#[cfg(windows)]
#[test]
fn win_pool_helper_thread_spawns_additional_workers_via_rayon_spawn_on_wide_subtree() {
    use super::win_pool::{WinStepCtx, WinWalkPool, WinWalkStrategy};
    use std::collections::HashSet;
    use std::sync::{Arc, Condvar, Mutex};
    use std::time::{Duration, Instant};

    enum WideTask {
        Hub,
        Leaf,
    }

    struct HelperWideStrategy {
        seen_threads: Arc<(Mutex<HashSet<usize>>, Condvar)>,
    }

    impl WinWalkStrategy for HelperWideStrategy {
        type Task = WideTask;
        type Scratch = ();

        fn new_scratch(&self, _query: &Query) {}

        fn before_step(&self, _pool: &WinWalkPool<Self>, _has_local_pending: bool) -> bool {
            // Exit immediately on the calling thread so ONLY the single initial Rayon helper
            // discovers `WideTask::Hub` (with `ctx.rayon_pool == None`).
            rayon::current_thread_index().is_some()
        }

        fn step(&self, task: WideTask, ctx: WinStepCtx<'_, Self>) -> bool {
            match task {
                WideTask::Hub => {
                    assert!(
                        ctx.rayon_pool.is_none(),
                        "Hub must be expanded by a Rayon helper with rayon_pool=None"
                    );
                    ctx.pool.add_children(7);
                    *ctx.current = Some(WideTask::Leaf);
                    for _ in 0..7 {
                        ctx.local.push(WideTask::Leaf);
                    }
                    ctx.pool.donate_and_replenish(ctx.local, ctx.rayon_pool);
                    true
                }
                WideTask::Leaf => {
                    let idx = rayon::current_thread_index().expect("must run on Rayon thread");
                    let deadline = Instant::now() + Duration::from_secs(3);
                    let mut seen = self.seen_threads.0.lock().unwrap();
                    seen.insert(idx);
                    self.seen_threads.1.notify_all();
                    while seen.len() < 2 {
                        let rem = deadline.saturating_duration_since(Instant::now());
                        assert!(
                            !rem.is_zero(),
                            "helper failed to replenish sibling workers via rayon::spawn"
                        );
                        let (next, _) = self.seen_threads.1.wait_timeout(seen, rem).unwrap();
                        seen = next;
                    }
                    drop(seen);
                    ctx.pool.finish_zero_children();
                    true
                }
            }
        }

        fn finish_scratch(&self, _query: &Query, _scratch: ()) -> anyhow::Result<()> {
            Ok(())
        }
    }

    let t = Temp::new();
    let p = crate::fs::pool_sized("helper-rayon-spawn", 4).unwrap();
    let seen_threads = Arc::new((Mutex::new(HashSet::new()), Condvar::new()));
    let q = Query::new(&t.0, &TreeQueryOptions::default()).unwrap();
    WinWalkPool::execute(
        q,
        vec![WideTask::Hub],
        HelperWideStrategy {
            seen_threads: Arc::clone(&seen_threads),
        },
        &RUN,
        &p,
    )
    .unwrap();
    assert!(seen_threads.0.lock().unwrap().len() >= 2);
}
