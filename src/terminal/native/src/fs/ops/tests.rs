use super::*;
use crate::fs::tests::Temp;
use std::fs;
use std::sync::atomic::AtomicBool;
static RUN: AtomicBool = AtomicBool::new(false);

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
