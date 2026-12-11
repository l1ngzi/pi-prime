use super::super::display_path;
#[cfg(windows)]
use super::super::platform::{self, DirEntryInfo};
use super::super::shell_grep::{ShellGrepOptions, ShellGrepResult, shell_grep};
use super::super::trigram::QueryPlan;
use notify::{Event, EventKind};
use std::collections::HashSet;
use std::fs::{self, File};
use std::path::Path;
use std::sync::{Arc, Condvar, Mutex, atomic::AtomicBool};
use std::time::{Duration, Instant};

use super::index::*;
use super::manager::*;
use super::*;
use crate::fs::tests::Temp;

static RUN: AtomicBool = AtomicBool::new(false);

fn grep_opts(include_hidden: bool) -> ShellGrepOptions {
    ShellGrepOptions {
        respect_gitignore: true,
        literal: true,
        include_hidden,
        ..Default::default()
    }
}

fn grep(m: &WorkspaceManager, p: &Path, needle: &str) -> ShellGrepResult {
    shell_grep(m, p, needle, &grep_opts(false), &RUN).unwrap()
}

fn warm_files(m: &WorkspaceManager, p: &Path) -> Option<Vec<String>> {
    let root = fs::canonicalize(p).unwrap();
    let (entries, _) = m
        .warm_candidates_or_start(&root, p, &QueryPlan::FullScan, false, |e| e.file, &RUN)
        .unwrap()?;
    let mut files: Vec<String> = entries
        .into_iter()
        .map(|e| display_path(e.path.strip_prefix(&root).unwrap()).into_owned())
        .collect();
    files.sort_unstable();
    Some(files)
}

fn eventually(mut check: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(12);
    while !check() {
        assert!(Instant::now() < deadline, "workspace did not converge");
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn detach_watcher_when_ready(ws: &Arc<WorkspaceIndex>) {
    // Stop live OS watcher callbacks once Ready so delayed setup events (such as
    // macOS FSEvents for `.git/info/exclude`) cannot race with synthetic dirty tests.
    eventually(|| {
        ws.watcher.lock().unwrap().take();
        let _ = std::mem::take(&mut *ws.dirty.lock().unwrap());
        ws.state.lock().unwrap().phase == Phase::Ready && ws.watcher.lock().unwrap().is_none()
    });
    let _ = std::mem::take(&mut *ws.dirty.lock().unwrap());
}

#[test]
fn directory_events_refresh_leaves_without_full_reconcile() {
    let t = Temp::new();
    t.write(".git/info/exclude", "");
    let a = t.write("src/a.ts", "alpha_token");
    t.write("src/b.ts", "beta_token");
    let m = WorkspaceManager::new().unwrap();
    eventually(|| warm_files(&m, &t.0).is_some());
    let ws = m.active().into_iter().next().unwrap();
    detach_watcher_when_ready(&ws);

    // Simulate a delayed directory-level event (as emitted by macOS FSEvents or
    // Windows ReadDirectoryChangesW) after a leaf file edit.
    fs::write(&a, "gamma_token_updated").unwrap();
    let src_dir = t.0.join("src");
    ws.dirty.lock().unwrap().push(src_dir.clone());
    {
        let guard = ws.ready_guard(&RUN).unwrap();
        assert!(
            guard.is_some(),
            "directory leaf update must stay Ready without full reconcile"
        );
        assert!(guard.unwrap().phase == Phase::Ready);
    }
    let hit = grep(&m, &src_dir, "gamma_token_updated");
    assert!(hit.indexed);
    assert_eq!(hit.total_matches, 1);
    assert_eq!(grep(&m, &src_dir, "alpha_token").total_matches, 0);

    // Explicit file-level dirty event refreshes even when size and mtime are preserved,
    // and removes deleted leaves cleanly.
    let stamp = fs::metadata(&a).unwrap().modified().unwrap();
    fs::write(&a, "omega_token_same_ln").unwrap();
    File::options()
        .write(true)
        .open(&a)
        .unwrap()
        .set_modified(stamp)
        .unwrap();
    ws.dirty.lock().unwrap().push(a.clone());
    assert!(ws.ready_guard(&RUN).unwrap().is_some());
    assert_eq!(grep(&m, &src_dir, "omega_token_same_ln").total_matches, 1);

    let extra = t.write("src/new.ts", "new_leaf_token");
    ws.dirty.lock().unwrap().push(extra.clone());
    assert!(ws.ready_guard(&RUN).unwrap().is_some());
    assert_eq!(grep(&m, &src_dir, "new_leaf_token").total_matches, 1);
    fs::remove_file(&extra).unwrap();
    ws.dirty.lock().unwrap().push(extra);
    assert!(ws.ready_guard(&RUN).unwrap().is_some());
    assert_eq!(grep(&m, &src_dir, "new_leaf_token").total_matches, 0);

    // Creating a new subdirectory must still trigger a fail-safe reconcile.
    t.write("src/nested/c.ts", "delta_nested_token");
    ws.dirty.lock().unwrap().push(src_dir);
    {
        let guard = ws.ready_guard(&RUN).unwrap();
        assert!(
            guard.is_none() || ws.state.lock().unwrap().phase == Phase::Reconciling,
            "new subdirectory must trigger reconcile"
        );
    }
    eventually(|| {
        let r = grep(&m, &t.0, "delta_nested_token");
        r.indexed && r.total_matches == 1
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
    eventually(|| warm_files(&m, &repo).is_some());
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
        new_hit.indexed && new_hit.total_matches == 1 && old_hit.total_matches == 0
    });

    // Cancelling a directory refresh preserves the dirty path for the next caller.
    detach_watcher_when_ready(&ws);
    let many_dir = repo.join("pkg");
    for i in 0..16 {
        fs::write(many_dir.join(format!("extra_{i}.txt")), "cancel_resume_tok").unwrap();
    }
    ws.dirty.lock().unwrap().push(many_dir.clone());
    let canceled = AtomicBool::new(true);
    assert!(ws.ready_guard(&canceled).is_err());
    assert!(
        ws.dirty.lock().unwrap().paths.contains(&many_dir),
        "cancelled refresh must requeue directory for subsequent query"
    );
    eventually(|| {
        let r = grep(&m, &repo, "cancel_resume_tok");
        r.indexed && r.total_matches == 16
    });

    // While a refresh is active, non-blocking warm queries return None immediately.
    ws.state.lock().unwrap().refreshing = true;
    let nonblocking = m
        .warm_candidates_or_start(&repo, &repo, &QueryPlan::FullScan, false, |_| true, &RUN)
        .unwrap();
    assert!(nonblocking.is_none());
    ws.state.lock().unwrap().refreshing = false;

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
    let replaced_on_disk = fs::rename(&repo, &moved_root).is_ok();
    if replaced_on_disk {
        fs::rename(&new_root, &repo).unwrap();
        assert!(
            ws.refresh(&repo, &RUN).unwrap(),
            "replaced workspace root must require reconcile and watcher reattach"
        );
        ws.dirty.lock().unwrap().reconcile = true;
        eventually(|| {
            let r = grep(&m, &repo, "replaced_root_token");
            r.indexed && r.total_matches == 1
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
    assert!(cold.contains(&t.0.join("only-in-mft")) && cold.contains(&t.0.join("nested/keep.log")));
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
    eventually(|| warm_files(&m, &t.0).is_some());
    let fresh = t.write("fresh", "brand-new");
    eventually(|| grep(&m, &t.0, "brand-new").total_matches == 1);
    fs::write(&fresh, "other-content").unwrap();
    eventually(|| grep(&m, &t.0, "other-content").total_matches == 1);
    fs::rename(&fresh, t.0.join("renamed")).unwrap();
    eventually(|| warm_files(&m, &t.0).is_some_and(|files| files == ["renamed", "sample"]));
    t.write(".gitignore", "renamed\n");
    eventually(|| warm_files(&m, &t.0).is_some_and(|files| !files.iter().any(|f| f == "renamed")));
    t.write(".gitignore", "");
    eventually(|| {
        let r = grep(&m, &t.0, "other-content");
        r.indexed && r.total_matches == 1
    });
    t.write("hidden-by-repo", "secret");
    assert_eq!(grep(&m, &t.0, "secret").total_matches, 0);
    t.write(".git/info/exclude", "");
    eventually(|| {
        let r = grep(&m, &t.0, "secret");
        r.indexed && r.total_matches == 1 && r.rows[0].path == "hidden-by-repo"
    });
}

#[test]
fn nested_repositories_restart_ignore_precedence_and_nonrepos_honor_rules() {
    let t = Temp::new();
    t.write(".git/info/exclude", "repo-excluded\n");
    t.write(".gitignore", "*.log\n!keep.log\n");
    t.write("parent.log", "marker\n");
    t.write("repo-excluded", "marker\n");
    t.write("keep.log", "marker\n");
    t.write(".github/workflows/ci.yml", "marker\n");
    t.write("sub/.gitignore", "!local.log\n");
    t.write("sub/local.log", "marker\n");
    t.write("inner/.git/info/exclude", "inner-skip\n");
    t.write("inner/inner-skip", "marker\n");
    t.write("inner/child.log", "marker\n");
    let m = WorkspaceManager::new().unwrap();
    let opts = grep_opts(true);
    for pass in 0..2 {
        let res = if pass == 0 {
            shell_grep(&m, &t.0, "marker", &opts, &RUN).unwrap()
        } else {
            let mut warm = None;
            eventually(|| {
                let candidate = shell_grep(&m, &t.0, "marker", &opts, &RUN).unwrap();
                if candidate.indexed {
                    warm = Some(candidate);
                    true
                } else {
                    false
                }
            });
            warm.unwrap()
        };
        let mut paths: Vec<_> = res.rows.iter().map(|r| r.path.as_str()).collect();
        paths.sort_unstable();
        assert_eq!(
            paths,
            [
                ".github/workflows/ci.yml",
                "inner/child.log",
                "keep.log",
                "sub/local.log",
            ]
        );
        if pass == 0 {
            eventually(|| shell_grep(&m, &t.0, "marker", &opts, &RUN).unwrap().indexed);
        } else {
            assert!(res.indexed);
        }
    }
    let inner_res = shell_grep(&m, &t.0.join("inner"), "marker", &opts, &RUN).unwrap();
    assert_eq!(
        inner_res
            .rows
            .iter()
            .map(|r| r.path.as_str())
            .collect::<Vec<_>>(),
        ["child.log"]
    );
    assert_eq!(m.active().len(), 2);

    let plain = Temp::new();
    plain.write(".gitignore", "*.log\n");
    plain.write("foo.log", "marker\n");
    plain.write("sub/.gitignore", "!keep.log\n");
    plain.write("sub/keep.log", "marker\n");
    let plain_res = shell_grep(&m, &plain.0, "marker", &opts, &RUN).unwrap();
    assert_eq!(
        plain_res
            .rows
            .iter()
            .map(|r| r.path.as_str())
            .collect::<Vec<_>>(),
        ["sub/keep.log"]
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
    let cold = grep(&m, &t.0, "first");
    assert!(!cold.indexed);
    assert_eq!(cold.rows[0].path, "nested/entry");
    t.write("nested/next", "hit");
    assert_eq!(grep(&m, &t.0, "hit").total_matches, 1);
    drop(gate);
    eventually(|| grep(&m, &t.0, "hit").indexed);
    let gate = pause_builders(&m);
    let rules = t.write(".gitignore", "next\n");
    let ws = m.active().into_iter().next().unwrap();
    ws.dirty.lock().unwrap().push(rules);
    let cold = grep(&m, &t.0, "hit");
    assert!(!cold.indexed);
    assert_eq!(cold.total_matches, 0);
    drop(gate);
    eventually(|| {
        warm_files(&m, &t.0).is_some_and(|files| !files.iter().any(|f| f == "nested/next"))
    });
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
    assert_eq!(m.active().len(), 8);
    assert!(!m.active().iter().any(|w| w.root == dirs[1].0));
    m.cache.lock().unwrap().front_mut().unwrap().0 = Instant::now() - IDLE;
    m.evict_idle();
    assert_eq!(m.active().len(), 7);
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
    eventually(|| grep(&m, &t.0, "after!").indexed);
    assert_eq!(grep(&m, &t.0, "after!").total_matches, 1);
    assert_eq!(grep(&m, &t.0, "before").total_matches, 0);
}

#[test]
fn observes_external_worktree_excludes_and_nonrepo_parent_rules() {
    let t = Temp::new();
    let m = WorkspaceManager::new().unwrap();
    t.write(".gitignore", "*.tmp\n");
    let file = t.write("plain/file.tmp", "found");
    let plain = file.parent().unwrap();
    eventually(|| warm_files(&m, plain).is_some());
    assert_eq!(grep(&m, plain, "found").total_matches, 0);
    t.write(".gitignore", "");
    eventually(|| {
        let r = grep(&m, plain, "found");
        r.indexed && r.total_matches == 1 && r.rows[0].path == "file.tmp"
    });

    let git = Temp::new();
    let exclude = git.write("info/exclude", "outside\n");
    t.write("outer/.git/info/exclude", "");
    t.write(
        "outer/nested/.git",
        format!("gitdir: {}\n", git.0.display()),
    );
    t.write("outer/nested/outside", "found");
    let outer = t.0.join("outer");
    eventually(|| warm_files(&m, &outer).is_some());
    assert_eq!(grep(&m, &outer, "found").total_matches, 0);
    fs::write(exclude, "").unwrap();
    eventually(|| {
        let r = grep(&m, &outer, "found");
        r.indexed && r.total_matches == 1 && r.rows[0].path == "nested/outside"
    });
}
