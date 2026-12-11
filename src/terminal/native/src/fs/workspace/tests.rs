use super::super::platform::{self, DirEntryInfo};
use notify::{Event, EventKind};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::fs;
use std::path::Path;
use std::sync::{Arc, Condvar, Mutex, atomic::AtomicBool};
use std::time::{Duration, Instant};

use crate::fs::{ops, tests::Temp};
use super::*;
use super::index::*;
use super::manager::*;
use std::fs::File;
static RUN: AtomicBool = AtomicBool::new(false);
fn find(m: &WorkspaceManager, p: &Path, pattern: &str) -> Value {
    serde_json::to_value(ops::find(m, p, pattern, None, &RUN).unwrap()).unwrap()
}
fn grep(m: &WorkspaceManager, p: &Path, needle: &str) -> Value {
    serde_json::to_value(ops::grep(m, p, needle, &ops::GrepOptions::default(), &RUN).unwrap())
        .unwrap()
}
fn eventually(mut check: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(12);
    while !check() {
        assert!(Instant::now() < deadline, "workspace did not converge");
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[test]
fn warm_subpath_write_through_survives_same_size_and_mtime_and_removal() {
    let t = Temp::new();
    t.write(".git/info/exclude", "");
    let file = t.write("src/file", "aaaaa");
    t.write("other/file", "bbbbb");
    let m = WorkspaceManager::new().unwrap();
    eventually(|| find(&m, &t.0, "*")["indexed"] == true);
    let stamp = fs::metadata(&file).unwrap().modified().unwrap();
    fs::write(&file, "bbbbb").unwrap();
    File::options()
        .write(true)
        .open(&file)
        .unwrap()
        .set_modified(stamp)
        .unwrap();
    assert!(m.notify_write(&file, &RUN).unwrap());
    let sub = t.0.join("src");
    let hits = grep(&m, &sub, "bbbbb");
    assert_eq!(hits["lines"][0]["path"], "file");
    assert_eq!(hits["total_lines"], 1);
    assert_eq!(m.stats()["workspaces"], 1);
    let new = t.write("src/new", "ccccc");
    assert!(m.notify_write(&new, &RUN).unwrap());
    assert_eq!(find(&m, &sub, "new")["entries"], json!(["new"]));
    assert_eq!(grep(&m, &sub, "ccccc")["total_lines"], 1);
    fs::remove_file(&file).unwrap();
    assert!(m.notify_write(&file, &RUN).unwrap());
    assert_eq!(grep(&m, &sub, "bbbbb")["total_lines"], 0);
    assert!(
        find(&m, &sub, "file")["entries"]
            .as_array()
            .unwrap()
            .is_empty()
    );
}

#[test]
fn directory_events_refresh_leaves_without_full_reconcile() {
    let t = Temp::new();
    t.write(".git/info/exclude", "");
    let a = t.write("src/a.ts", "alpha_token");
    t.write("src/b.ts", "beta_token");
    let m = WorkspaceManager::new().unwrap();
    eventually(|| find(&m, &t.0, "*")["indexed"] == true);
    let ws = m.active().into_iter().next().unwrap();

    // Simulate a delayed directory-level event (as emitted by macOS FSEvents or
    // Windows ReadDirectoryChangesW) after a leaf file edit.
    fs::write(&a, "gamma_token_updated").unwrap();
    let src_dir = t.0.join("src");
    ws.dirty.lock().unwrap().push(src_dir.clone());
    {
        let guard = ws.ready_guard(&RUN, true).unwrap();
        assert!(
            guard.is_some(),
            "directory leaf update must stay Ready without full reconcile"
        );
        assert!(guard.unwrap().phase == Phase::Ready);
    }
    assert_eq!(grep(&m, &src_dir, "gamma_token_updated")["indexed"], true);
    assert_eq!(grep(&m, &src_dir, "gamma_token_updated")["total_lines"], 1);
    assert_eq!(grep(&m, &src_dir, "alpha_token")["total_lines"], 0);

    // Creating a new subdirectory must still trigger a fail-safe reconcile.
    t.write("src/nested/c.ts", "delta_nested_token");
    ws.dirty.lock().unwrap().push(src_dir);
    {
        let guard = ws.ready_guard(&RUN, true).unwrap();
        assert!(
            guard.is_none() || ws.state.lock().unwrap().phase == Phase::Reconciling,
            "new subdirectory must trigger reconcile"
        );
    }
    eventually(|| {
        let r = grep(&m, &t.0, "delta_nested_token");
        r["indexed"] == true && r["total_lines"] == 1
    });
}

#[test]
fn replaced_directories_and_root_trigger_reconcile_and_refresh_honors_cancel() {
    let outer = Temp::new();
    let repo = outer.0.join("repo");
    fs::create_dir_all(repo.join(".git/info")).unwrap();
    fs::write(repo.join(".git/info/exclude"), "").unwrap();
    fs::create_dir_all(repo.join("pkg/sub")).unwrap();
    fs::write(repo.join("pkg/sub/old.txt"), "old_subtree_token").unwrap();

    let m = WorkspaceManager::new().unwrap();
    eventually(|| find(&m, &repo, "*")["indexed"] == true);
    let ws = m.active().into_iter().next().unwrap();

    // Replace `pkg` with another directory containing a same-named `sub` child.
    let replacement = outer.0.join("replacement_pkg");
    fs::create_dir_all(replacement.join("sub")).unwrap();
    fs::write(replacement.join("sub/new.txt"), "new_subtree_token").unwrap();
    let moved_old = outer.0.join("old_pkg");
    fs::rename(repo.join("pkg"), &moved_old).unwrap();
    fs::rename(&replacement, repo.join("pkg")).unwrap();

    // Even if only the parent directory event is delivered, differing file_id must reconcile.
    assert!(
        ws.refresh(&repo.join("pkg"), &RUN).unwrap(),
        "replaced subdirectory with same-named child must require reconcile"
    );
    assert!(
        ws.refresh(&repo, &RUN).unwrap(),
        "parent refresh seeing a replaced child directory must require reconcile"
    );
    ws.dirty.lock().unwrap().reconcile = true;
    eventually(|| {
        let new_hit = grep(&m, &repo, "new_subtree_token");
        let old_hit = grep(&m, &repo, "old_subtree_token");
        new_hit["indexed"] == true && new_hit["total_lines"] == 1 && old_hit["total_lines"] == 0
    });

    // Cancelling a directory refresh preserves the dirty path for the next caller.
    let many_dir = repo.join("pkg");
    for i in 0..16 {
        fs::write(many_dir.join(format!("extra_{i}.txt")), "cancel_resume_tok").unwrap();
    }
    ws.dirty.lock().unwrap().push(many_dir.clone());
    let canceled = AtomicBool::new(true);
    assert!(ws.ready_guard(&canceled, true).is_err());
    assert!(
        ws.dirty.lock().unwrap().paths.contains(&many_dir),
        "cancelled refresh must requeue directory for subsequent query"
    );
    eventually(|| {
        let r = grep(&m, &repo, "cancel_resume_tok");
        r["indexed"] == true && r["total_lines"] == 16
    });

    // While a refresh is active, non-blocking warm queries return None immediately and
    // cancelled waiters abort instead of blocking on ws.state.
    ws.state.lock().unwrap().refreshing = true;
    let nonblocking = m
        .warm_candidates_or_start(&repo, &repo, None, 10, false, |_| true, true, &RUN)
        .unwrap();
    assert!(nonblocking.is_none());
    assert!(ws.ready_guard(&canceled, true).is_err());
    ws.state.lock().unwrap().refreshing = false;
    ws.state_cv.notify_all();

    // Unrelated folder create/remove events outside ws.root must not force reconcile.
    let mut dirty = Dirty::default();
    let external = Mutex::new(HashSet::from([outer.0.join(".gitignore")]));
    let outside_folder = Event::new(EventKind::Create(notify::event::CreateKind::Folder))
        .add_path(outer.0.join("unrelated_dir"));
    dirty.event(Ok(outside_folder), &ws.root, &external);
    assert!(!dirty.reconcile);

    // Replacing the workspace root itself must fail the root_id check and trigger reconcile.
    let new_root = outer.0.join("repo_replacement");
    fs::create_dir_all(new_root.join(".git/info")).unwrap();
    fs::write(new_root.join(".git/info/exclude"), "").unwrap();
    fs::write(new_root.join("fresh.txt"), "replaced_root_token").unwrap();
    let moved_root = outer.0.join("repo_old");
    // Retire watcher temporarily only if Windows holds a handle on `repo`, or test
    // `refresh(&ws.root)` directly against a moved-away root_id mismatch.
    let replaced_on_disk = fs::rename(&repo, &moved_root).is_ok();
    if replaced_on_disk {
        fs::rename(&new_root, &repo).unwrap();
        assert!(
            ws.refresh(&repo, &RUN).unwrap(),
            "replaced workspace root must require reconcile and watcher reattach"
        );
        assert!(m.notify_write(&repo, &RUN).unwrap());
        eventually(|| {
            let r = grep(&m, &repo, "replaced_root_token");
            r["indexed"] == true && r["total_lines"] == 1
        });
    } else {
        // On Windows, ReadDirectoryChangesW holds an open handle preventing rename of
        // the watched root while live; simulate root_id divergence directly.
        *ws.root_id.lock().unwrap() = Some((u64::MAX, u64::MAX));
        assert!(
            ws.refresh(&repo, &RUN).unwrap(),
            "mismatched root_id must require reconcile and watcher reattach"
        );
    }
}

#[cfg(windows)]
#[test]
fn volume_walk_and_index_build_share_ignore_rules_and_keep_virtual_entries() {
    use crate::fs::ntfs_mft::MftTreeEntry;
    let t = Temp::new();
    t.write(".git/info/exclude", "excluded\n");
    t.write(".gitignore", "*.log\nignored/\n");
    t.write("nested/.gitignore", "!keep.log\n");
    t.write("nested/keep.log", "indexed");
    t.write("nested/drop.log", "ignored");
    t.write("ignored/child", "ignored");
    t.write("excluded", "ignored");
    let snapshot = || {
        let mut rows = Vec::new();
        let mut todo = vec![(0, t.0.clone())];
        while let Some((parent, dir)) = todo.pop() {
            for info in platform::scan_dir_entries(&dir, true).unwrap() {
                if info.traversable() {
                    todo.push((rows.len() as u32 + 1, dir.join(&info.name)));
                }
                rows.push(MftTreeEntry { parent, info });
            }
        }
        rows.push(MftTreeEntry {
            parent: 0,
            info: DirEntryInfo {
                name: "only-in-mft".into(),
                is_file: true,
                ..Default::default()
            },
        });
        DirectorySource::from_rows(&t.0, rows, "mft_service", &RUN).unwrap()
    };
    let start = || Directory {
        path: t.0.clone(),
        inherited: Rules::inherited(&t.0),
    };
    let source = snapshot();
    let mut cold = Vec::new();
    let mut todo = vec![start()];
    while let Some(dir) = todo.pop() {
        let (rules, entries, _, _) = dir.entries(&source, false, |_| {}).unwrap();
        for (path, info) in entries {
            if info.traversable() {
                todo.push(Directory {
                    path: path.clone(),
                    inherited: rules.clone(),
                });
            }
            cold.push(path);
        }
    }
    cold.sort();
    assert!(
        cold.contains(&t.0.join("only-in-mft")) && cold.contains(&t.0.join("nested/keep.log"))
    );
    for ignored in [
        "excluded",
        "ignored",
        "ignored/child",
        "nested/drop.log",
        ".git",
    ] {
        assert!(!cold.contains(&t.0.join(ignored)));
    }
    let m = WorkspaceManager::new().unwrap();
    let gate = pause_builders(&m);
    let ws = m.workspace(&t.0, true);
    ws.build_dir(&snapshot(), start()).unwrap();
    let mut warm: Vec<_> = ws
        .tree
        .lock()
        .unwrap()
        .records
        .values()
        .map(|r| r.entry.path.to_path_buf())
        .collect();
    warm.sort();
    assert_eq!(cold, warm);
    drop(gate);
}

#[test]
fn watcher_refreshes_external_creates_edits_renames_and_ignore_rules() {
    let t = Temp::new();
    t.write("sample", "original");
    t.write(".git/info/exclude", "hidden-by-repo\n");
    let m = WorkspaceManager::new().unwrap();
    eventually(|| find(&m, &t.0, "*")["indexed"] == true);
    let fresh = t.write("fresh", "brand-new");
    eventually(|| grep(&m, &t.0, "brand-new")["total_lines"] == 1);
    fs::write(&fresh, "other-content").unwrap();
    eventually(|| grep(&m, &t.0, "other-content")["total_lines"] == 1);
    fs::rename(&fresh, t.0.join("renamed")).unwrap();
    eventually(|| find(&m, &t.0, "renamed")["entries"] == json!(["renamed"]));
    t.write(".gitignore", "renamed\n");
    eventually(|| find(&m, &t.0, "renamed")["entries"] == json!([]));
    let ignore = t.write(".gitignore", "");
    assert!(m.notify_write(&ignore, &RUN).unwrap());
    assert_eq!(grep(&m, &t.0, "other-content")["total_lines"], 1);
    t.write("hidden-by-repo", "secret");
    assert_eq!(find(&m, &t.0, "hidden-by-repo")["entries"], json!([]));
    t.write(".git/info/exclude", "");
    eventually(|| find(&m, &t.0, "hidden-by-repo")["entries"] == json!(["hidden-by-repo"]));
}

#[test]
fn nested_repositories_restart_ignore_precedence_and_nonrepos_honor_rules() {
    let t = Temp::new();
    t.write(".git/info/exclude", "repo-excluded\n");
    t.write(".gitignore", "*.log\n!keep.log\n");
    t.write("parent.log", "x");
    t.write("repo-excluded", "x");
    t.write("keep.log", "x");
    t.write(".github/workflows/ci.yml", "x");
    t.write("sub/.gitignore", "!local.log\n");
    t.write("sub/local.log", "x");
    t.write("inner/.git/info/exclude", "inner-skip\n");
    t.write("inner/inner-skip", "x");
    t.write("inner/child.log", "x");
    let m = WorkspaceManager::new().unwrap();
    for _ in 0..2 {
        assert_eq!(
            find(&m, &t.0, "*.log")["entries"],
            json!(["inner/child.log", "keep.log", "sub/local.log"])
        );
        let entries = find(&m, &t.0, "*")["entries"].as_array().unwrap().clone();
        assert!(entries.contains(&json!(".github/workflows/ci.yml")));
        for excluded in [".git/", "inner/.git/", "repo-excluded", "inner/inner-skip"] {
            assert!(!entries.contains(&json!(excluded)));
        }
        eventually(|| find(&m, &t.0, "*")["indexed"] == true);
    }
    assert_eq!(
        find(&m, &t.0.join("inner"), "*.log")["entries"],
        json!(["child.log"])
    );
    assert_eq!(m.stats()["workspaces"], 2);
    let plain = Temp::new();
    plain.write(".gitignore", "*.log\n");
    plain.write("foo.log", "ignore");
    plain.write("sub/.gitignore", "!keep.log\n");
    plain.write("sub/keep.log", "include");
    assert_eq!(
        find(&m, &plain.0, "*.log")["entries"],
        json!(["sub/keep.log"])
    );
}

struct Gate(Arc<(Mutex<bool>, Condvar)>);
impl Drop for Gate {
    fn drop(&mut self) {
        *self.0.0.lock().unwrap() = true;
        self.0.1.notify_all();
    }
}
fn pause_builders(m: &WorkspaceManager) -> Gate {
    let gate = Gate(Default::default());
    let shared = gate.0.clone();
    let (tx, rx) = std::sync::mpsc::channel();
    m.background.pool.spawn_broadcast(move |_| {
        tx.send(()).unwrap();
        drop(
            shared
                .1
                .wait_while(shared.0.lock().unwrap(), |open| !*open)
                .unwrap(),
        );
    });
    for _ in 0..m.background.pool.current_num_threads() {
        rx.recv_timeout(Duration::from_secs(5)).unwrap();
    }
    gate
}

#[test]
fn cold_and_reconciling_queries_finish_while_every_builder_is_paused() {
    let t = Temp::new();
    t.write("nested/entry", "first");
    let m = WorkspaceManager::new().unwrap();
    let gate = pause_builders(&m);
    let cold = find(&m, &t.0, "entry");
    assert_eq!(cold["indexed"], false);
    assert_eq!(cold["entries"], json!(["nested/entry"]));
    let new = t.write("nested/next", "hit");
    m.notify_write(&new, &RUN).unwrap();
    assert_eq!(grep(&m, &t.0, "hit")["total_lines"], 1);
    drop(gate);
    eventually(|| grep(&m, &t.0, "hit")["indexed"] == true);
    let gate = pause_builders(&m);
    let rules = t.write(".gitignore", "next\n");
    m.notify_write(&rules, &RUN).unwrap();
    let cold = grep(&m, &t.0, "hit");
    assert_eq!(cold["indexed"], false);
    assert_eq!(cold["total_lines"], 0);
    drop(gate);
    eventually(|| find(&m, &t.0, "next")["indexed"] == true);
    assert_eq!(find(&m, &t.0, "next")["entries"], json!([]));
}

#[test]
fn lru_and_idle_eviction_release_watchers() {
    let dirs: Vec<_> = (0..9).map(|_| Temp::new()).collect();
    let m = WorkspaceManager::new().unwrap();
    for t in &dirs[..8] {
        m.workspace(&t.0, cfg!(windows));
    }
    m.workspace(&dirs[0].0, cfg!(windows));
    m.workspace(&dirs[8].0, cfg!(windows));
    assert_eq!(m.stats()["workspaces"], 8);
    assert!(!m.active().iter().any(|w| w.root == dirs[1].0));
    m.cache.lock().unwrap().front_mut().unwrap().0 = Instant::now() - IDLE;
    m.evict_idle();
    assert_eq!(m.stats()["workspaces"], 7);
}

#[test]
fn replays_events_after_a_file_was_indexed_before_publishing_ready() {
    let t = Temp::new();
    t.write(".git/info/exclude", "");
    let file = t.write("sample", "before");
    let m = WorkspaceManager::new().unwrap();
    let gate = pause_builders(&m);
    let ws = m.workspace(&t.0, cfg!(windows));
    let publishing = ws.state.lock().unwrap();
    drop(gate);
    eventually(|| {
        ws.tree
            .lock()
            .unwrap()
            .paths
            .contains_key(&order_key(&file))
    });
    fs::write(&file, "after!").unwrap();
    eventually(|| {
        ws.dirty
            .lock()
            .unwrap()
            .paths
            .iter()
            .any(|p| p.ends_with("sample"))
    });
    drop(publishing);
    eventually(|| grep(&m, &t.0, "after!")["indexed"] == true);
    assert_eq!(grep(&m, &t.0, "after!")["total_lines"], 1);
    assert_eq!(grep(&m, &t.0, "before")["total_lines"], 0);
}

#[test]
fn observes_external_worktree_excludes_and_nonrepo_parent_rules() {
    let t = Temp::new();
    let m = WorkspaceManager::new().unwrap();
    t.write(".gitignore", "*.tmp\n");
    let file = t.write("plain/file.tmp", "found");
    let plain = file.parent().unwrap();
    eventually(|| find(&m, plain, "*")["indexed"] == true);
    assert_eq!(find(&m, plain, "*")["entries"], json!([]));
    t.write(".gitignore", "");
    eventually(|| find(&m, plain, "*")["entries"] == json!(["file.tmp"]));

    let git = Temp::new();
    let exclude = git.write("info/exclude", "outside\n");
    t.write("outer/.git/info/exclude", "");
    t.write(
        "outer/nested/.git",
        format!("gitdir: {}\n", git.0.display()),
    );
    t.write("outer/nested/outside", "found");
    let outer = t.0.join("outer");
    eventually(|| find(&m, &outer, "outside")["indexed"] == true);
    assert_eq!(find(&m, &outer, "outside")["entries"], json!([]));
    fs::write(exclude, "").unwrap();
    eventually(|| find(&m, &outer, "outside")["entries"] == json!(["nested/outside"]));
}
