use super::super::check_cancel;
use super::super::platform::{self, DirEntryInfo};
use anyhow::Result;
use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use rayon::prelude::*;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{
    Arc, Condvar, Mutex,
    atomic::{AtomicBool, Ordering},
};
use std::time::{Duration, Instant};

use super::*;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Phase {
    Warming,
    Ready,
    Reconciling,
}
pub(super) struct State {
    pub(super) phase: Phase,
    pub(super) backend: &'static str,
    pub(super) retry_at: Option<Instant>,
    pub(super) refreshing: bool,
}

pub(super) struct Background {
    pub(super) pool: rayon::ThreadPool,
    pub(super) active: Mutex<usize>,
    pub(super) idle: Condvar,
}
impl Background {
    pub(super) fn spawn(self: &Arc<Self>, work: impl FnOnce() + Send + 'static) {
        *self.active.lock().unwrap() += 1;
        let finish = Finish(self.clone());
        self.pool.spawn(move || {
            let _finish = finish;
            work();
        });
    }
}
pub(super) struct Finish(Arc<Background>);
impl Drop for Finish {
    fn drop(&mut self) {
        *self.0.active.lock().unwrap() -= 1;
        self.0.idle.notify_all();
    }
}

pub(super) struct WorkspaceIndex {
    pub(super) shell_fallback_dirs: Mutex<HashSet<PathBuf>>,
    pub(super) git_dirs: Mutex<HashSet<PathBuf>>,
    pub(super) root_id: Mutex<Option<(u64, u64)>>,
    pub(super) root: PathBuf,
    pub(super) allow_volume: bool,
    pub(super) state: Mutex<State>,
    pub(super) tree: Mutex<Tree>,
    pub(super) dirty: Arc<Mutex<Dirty>>,
    pub(super) watcher: Mutex<Option<RecommendedWatcher>>,
    pub(super) extra_dirs: Mutex<HashSet<PathBuf>>,
    pub(super) external_rules: Arc<Mutex<HashSet<PathBuf>>>,
    pub(super) watch_failed: AtomicBool,
    pub(super) stopped: AtomicBool,
    pub(super) background: Arc<Background>,
}

type DirChildMap = HashMap<PathKey, (PathBuf, DirEntryInfo)>;

impl WorkspaceIndex {
    pub(super) fn attach(&self) -> notify::Result<()> {
        let dirty = self.dirty.clone();
        let external = self.external_rules.clone();
        let root = self.root.clone();
        let mut watcher = RecommendedWatcher::new(
            move |e| dirty.lock().unwrap().event(e, &root, &external),
            notify::Config::default().with_follow_symlinks(false),
        )?;
        watcher.watch(&self.root, RecursiveMode::Recursive)?;
        self.extra_dirs.lock().unwrap().clear();
        self.external_rules.lock().unwrap().clear();
        *self.watcher.lock().unwrap() = Some(watcher);
        Ok(())
    }

    // Linked worktrees can store info/exclude outside the watched tree.
    // Non-repository searches can inherit a .gitignore above the search root.
    pub(super) fn watch_rule(&self, file: &Path) {
        let Ok(file) = absolute_node(file) else {
            self.watch_failed.store(true, Ordering::Relaxed);
            return;
        };
        if file.starts_with(&self.root) {
            return;
        }
        self.external_rules.lock().unwrap().insert(file.clone());
        let mut extra = self.extra_dirs.lock().unwrap();
        for dir in file.ancestors().skip(1) {
            if !dir.is_dir() {
                continue;
            }
            if !extra.contains(dir) {
                let mut watcher = self.watcher.lock().unwrap();
                if !watcher
                    .as_mut()
                    .is_some_and(|w| w.watch(dir, RecursiveMode::NonRecursive).is_ok())
                {
                    self.watch_failed.store(true, Ordering::Relaxed);
                    return;
                }
                extra.insert(dir.to_owned());
            }
            break;
        }
    }

    pub(super) fn start(self: &Arc<Self>) {
        let ws = self.clone();
        self.background.spawn(move || {
            if ws.stopped.load(Ordering::Relaxed) {
                return;
            }
            // A rescan can follow deletion/recreation of a watched directory.
            // Register the new watcher before replacing the old subscription.
            let id_before = platform::entry_info(&ws.root).ok().and_then(|e| e.file_id);
            let attached = ws.attach().is_ok();
            let id_after = if attached {
                platform::entry_info(&ws.root)
                    .ok()
                    .and_then(|info| info.file_id)
            } else {
                None
            };
            let verified_root_id = if id_before.is_some() && id_before == id_after {
                id_after
            } else {
                None
            };
            *ws.root_id.lock().unwrap() = verified_root_id;
            let scan = || -> Result<&'static str> {
                ws.shell_fallback_dirs.lock().unwrap().clear();
                ws.git_dirs.lock().unwrap().clear();
                anyhow::ensure!(attached, "watcher unavailable");
                anyhow::ensure!(
                    verified_root_id.is_some(),
                    "workspace root identity changed or unavailable during attach"
                );
                ws.watch_failed.store(false, Ordering::Relaxed);
                if !ws.root.join(".git").exists() {
                    for parent in ws.root.ancestors().skip(1) {
                        ws.watch_rule(&parent.join(".gitignore"));
                    }
                }
                for record in ws.tree.lock().unwrap().records.values_mut() {
                    record.seen = false;
                }
                let source = DirectorySource::load(&ws.root, ws.allow_volume, &ws.stopped)?;
                ws.build_dir(
                    &source,
                    Directory {
                        path: ws.root.clone(),
                        inherited: Rules::inherited(&ws.root),
                    },
                )?;
                anyhow::ensure!(
                    !ws.watch_failed.load(Ordering::Relaxed),
                    "ignore file watcher unavailable"
                );
                anyhow::ensure!(
                    platform::entry_info(&ws.root).ok().and_then(|e| e.file_id) == verified_root_id,
                    "workspace root changed during scan"
                );
                let mut tree = ws.tree.lock().unwrap();
                let removed: Vec<_> = tree
                    .records
                    .values()
                    .filter(|r| !r.seen)
                    .map(|r| order_key(&r.entry.path))
                    .collect();
                for key in removed {
                    tree.remove(&key);
                }
                Ok(source.backend)
            };
            let result = scan();
            let mut state = ws.state.lock().unwrap();
            if let Ok(backend) = result {
                state.backend = backend;
                state.phase = Phase::Ready;
                state.retry_at = None;
            } else {
                state.retry_at = Some(Instant::now() + Duration::from_secs(2));
            }
        });
    }

    pub(super) fn build_dir(&self, source: &DirectorySource, dir: Directory) -> Result<()> {
        check_cancel(&self.stopped)?;
        let top = dir.path == self.root;
        let listing = dir.path.clone();
        let (rules, entries, custom, has_git) =
            match dir.entries(source, true, |p| self.watch_rule(&git_exclude(p))) {
                Ok(e) => e,
                Err(e) if top => return Err(e.into()),
                Err(_) => {
                    self.shell_fallback_dirs.lock().unwrap().insert(listing);
                    return Ok(());
                }
            };
        if has_git {
            self.git_dirs.lock().unwrap().insert(listing.clone());
        }
        if custom {
            self.shell_fallback_dirs.lock().unwrap().insert(listing);
        }
        if entries.is_empty() {
            return Ok(());
        }
        let mut subdirs = Vec::new();
        let mut changed = Vec::new();
        {
            let mut tree = self.tree.lock().unwrap();
            for (path, info) in entries {
                let key = order_key(&path);
                let unchanged = tree
                    .paths
                    .get(&key)
                    .copied()
                    .and_then(|id| tree.records.get_mut(&id))
                    .is_some_and(|r| {
                        let same = r.entry.stamp == Some((&info).into())
                            && r.entry.dir == info.traversable()
                            && r.entry.file == info.searchable()
                            && r.entry.is_hidden == info.is_hidden
                            && *r.entry.path == *path;
                        r.seen = same;
                        same
                    });
                if info.traversable() {
                    subdirs.push(path.clone());
                }
                if !unchanged {
                    changed.push((key, path, info));
                }
            }
        }
        if !changed.is_empty() {
            // Chunk very large flat directories to bound peak in-flight memory and keep
            // cancellation responsive while still eliminating per-file mutex thrashing.
            const INDEX_BATCH: usize = 64;
            let mut rest = changed;
            while !rest.is_empty() {
                check_cancel(&self.stopped)?;
                let split = rest.len().saturating_sub(INDEX_BATCH);
                let batch = rest.split_off(split);
                let prepared: Vec<_> = batch
                    .into_par_iter()
                    .map(|(key, path, info)| -> Result<_> {
                        check_cancel(&self.stopped)?;
                        let content = info
                            .searchable()
                            .then(|| document(&path, info.logical_size));
                        let entry = SearchEntry::new(path, &info, true);
                        Ok((key, entry, content))
                    })
                    .collect::<Result<Vec<_>>>()?;
                let mut tree = self.tree.lock().unwrap();
                for (key, entry, content) in prepared {
                    tree.put(key, entry, content);
                }
            }
        }
        subdirs.into_par_iter().try_for_each(|path| -> Result<()> {
            self.build_dir(
                source,
                Directory {
                    path,
                    inherited: rules.clone(),
                },
            )
        })
    }

    pub(super) fn scan_dir_cancellable(
        dir_path: &Path,
        cancel: &AtomicBool,
    ) -> Result<Option<Vec<DirEntryInfo>>> {
        check_cancel(cancel)?;
        #[cfg(unix)]
        {
            let Ok(mut reader) = platform::UnixDirReader::open_full(dir_path) else {
                return Ok(None);
            };
            let mut infos = Vec::new();
            loop {
                check_cancel(cancel)?;
                match reader.next_entry() {
                    Ok(Some(info)) => infos.push(info),
                    Ok(None) => return Ok(Some(infos)),
                    Err(_) => return Ok(None),
                }
            }
        }
        #[cfg(windows)]
        {
            use std::ops::ControlFlow;
            let Ok(handle) = platform::open_dir_root(dir_path) else {
                return Ok(None);
            };
            let volume = platform::volume_serial(dir_path);
            let mut infos = Vec::new();
            match platform::scan_dir_handle_streaming(&handle, true, |raw| {
                if let Err(e) = check_cancel(cancel) {
                    return ControlFlow::Break(e);
                }
                infos.push(raw.to_dir_entry_info(volume));
                ControlFlow::Continue(())
            }) {
                Ok(ControlFlow::Continue(())) => Ok(Some(infos)),
                Ok(ControlFlow::Break(err)) => Err(err),
                Err(_) => Ok(None),
            }
        }
    }

    fn collect_filtered_dir_children(
        &self,
        dir_path: &Path,
        inherited: Rules,
        infos: Vec<DirEntryInfo>,
    ) -> Option<(bool, DirChildMap)> {
        let has_custom = infos
            .iter()
            .any(|e| matches!(e.name.to_str(), Some(".ignore" | ".rgignore" | ".fdignore")));
        if has_custom != self.shell_fallback_dirs.lock().unwrap().contains(dir_path) {
            return None;
        }
        let has_git = infos.iter().any(|e| e.name == ".git");
        let had_git = self.git_dirs.lock().unwrap().contains(dir_path);
        if has_git != had_git || (dir_path != self.root && has_git) {
            // Repository boundary changes or nested repositories alter ignore inheritance.
            return None;
        }
        let has_gitignore = infos
            .iter()
            .any(|e| e.name == ".gitignore" && e.searchable());
        let rules = inherited.enter(dir_path, has_git, has_gitignore);
        let mut current = HashMap::new();
        for info in infos {
            if info.name == ".git" {
                continue;
            }
            let child = dir_path.join(&info.name);
            if !rules.ignored(&child, info.traversable()) {
                current.insert(order_key(&child), (child, info));
            }
        }
        Some((has_gitignore, current))
    }

    fn diff_dir_against_tree(
        &self,
        dir_path: &Path,
        has_gitignore: bool,
        current: DirChildMap,
    ) -> Option<Vec<(PathKey, PathBuf, DirEntryInfo)>> {
        let gitignore_key = order_key(&dir_path.join(".gitignore"));
        let mut tree = self.tree.lock().unwrap();
        let prev_gitignore_stamp = tree
            .paths
            .get(&gitignore_key)
            .and_then(|id| tree.records.get(id))
            .and_then(|r| r.entry.stamp);
        let cur_gitignore_stamp = current
            .get(&gitignore_key)
            .filter(|(_, info)| info.searchable())
            .map(|(_, info)| Stamp::from(info));
        match (cur_gitignore_stamp, prev_gitignore_stamp) {
            (Some(cur), Some(prev)) if prev == cur => {}
            (None, None) if !has_gitignore => {}
            _ => return None,
        }

        let child_depth = dir_path.components().count() + 1;
        let base = path_key(dir_path);
        let existing: Vec<(PathKey, bool)> = tree
            .paths
            .range((child_depth, base.clone())..)
            .take_while(|((d, p), _)| *d == child_depth && p.starts_with(&base))
            .map(|(k, id)| (k.clone(), tree.records[id].entry.dir))
            .collect();

        // Fail-safe: any removed, added, replaced, case-renamed, or modified subdirectory
        // requires a full reconcile so its subtree never retains stale paths or entries.
        for (k, was_dir) in &existing {
            if *was_dir && !current.get(k).is_some_and(|(_, i)| i.traversable()) {
                return None;
            }
        }
        for (k, (child, info)) in &current {
            if !info.traversable() {
                continue;
            }
            let unchanged_dir = tree
                .paths
                .get(k)
                .and_then(|id| tree.records.get(id))
                .is_some_and(|rec| {
                    rec.entry.dir
                        && info.file_id.is_some()
                        && rec.entry.stamp == Some(Stamp::from(info))
                        && *rec.entry.path == *child
                });
            if !unchanged_dir {
                return None;
            }
        }

        // Apply pure leaf removals and verified same-identity subdirectory hidden updates.
        for (k, was_dir) in existing {
            if !was_dir && !current.contains_key(&k) {
                tree.remove(&k);
            }
        }
        let mut changed_leaves = Vec::new();
        for (k, (child, info)) in current {
            if info.traversable() {
                if let Some(&id) = tree.paths.get(&k)
                    && let Some(rec) = tree.records.get_mut(&id)
                {
                    rec.entry.is_hidden = info.is_hidden;
                }
                continue;
            }
            let unchanged = tree
                .paths
                .get(&k)
                .and_then(|id| tree.records.get(id))
                .is_some_and(|r| {
                    r.entry.stamp == Some((&info).into())
                        && !r.entry.dir
                        && r.entry.file == info.searchable()
                        && r.entry.is_hidden == info.is_hidden
                        && *r.entry.path == *child
                });
            if !unchanged {
                changed_leaves.push((k, child, info));
            }
        }
        Some(changed_leaves)
    }

    // Incrementally sync a single existing directory's immediate children without
    // invalidating the entire workspace. Returns Ok(true) whenever ignore rules,
    // repository boundaries, or subdirectory topology/identity/membership changed
    // and a full reconcile is required. Disk reads run outside `self.tree` and check `cancel`.
    pub(super) fn refresh_dir(&self, dir_path: &Path, cancel: &AtomicBool) -> Result<bool> {
        check_cancel(cancel)?;
        let Some(inherited) = Rules::before(&self.root, dir_path) else {
            return Ok(true);
        };
        let Some(infos) = Self::scan_dir_cancellable(dir_path, cancel)? else {
            return Ok(true);
        };
        check_cancel(cancel)?;
        let Some((has_gitignore, current)) =
            self.collect_filtered_dir_children(dir_path, inherited, infos)
        else {
            return Ok(true);
        };
        let Some(changed_leaves) = self.diff_dir_against_tree(dir_path, has_gitignore, current)
        else {
            return Ok(true);
        };

        const REFRESH_BATCH: usize = 8;
        let mut iter = changed_leaves.into_iter();
        loop {
            let mut batch = Vec::with_capacity(REFRESH_BATCH);
            for (k, child, info) in iter.by_ref().take(REFRESH_BATCH) {
                check_cancel(cancel)?;
                let doc = info
                    .searchable()
                    .then(|| document(&child, info.logical_size));
                batch.push((k, SearchEntry::new(child, &info, true), doc));
            }
            if batch.is_empty() {
                break;
            }
            let mut tree = self.tree.lock().unwrap();
            for (k, entry, doc) in batch {
                tree.put(k, entry, doc);
            }
        }
        Ok(false)
    }

    // Returns Ok(true) if a directory change also requires comparing the subtree
    // or reattaching the watcher.
    pub(super) fn refresh(&self, raw: &Path, cancel: &AtomicBool) -> Result<bool> {
        check_cancel(cancel)?;
        let Ok(path) = absolute_node(raw) else {
            return Ok(true);
        };
        let key = order_key(&path);
        if !key.1.starts_with(path_key(&self.root)) {
            return Ok(false);
        }
        if path == self.root {
            let Ok(info) = platform::entry_info(&self.root) else {
                return Ok(true);
            };
            let expected = *self.root_id.lock().unwrap();
            if !info.traversable() || expected.is_none() || info.file_id != expected {
                return Ok(true);
            }
            return self.refresh_dir(&path, cancel);
        }
        let Ok(info) = platform::entry_info(&path) else {
            return Ok(self
                .tree
                .lock()
                .unwrap()
                .remove(&key)
                .is_some_and(|e| e.dir));
        };
        let parent = path.parent().unwrap();
        let rules = Rules::before(&self.root, parent).map(|r| {
            r.enter(
                parent,
                parent.join(".git").exists(),
                parent.join(".gitignore").is_file(),
            )
        });
        if rules.is_none_or(|r| r.ignored(&path, info.traversable())) {
            return Ok(self
                .tree
                .lock()
                .unwrap()
                .remove(&key)
                .is_some_and(|e| e.dir));
        }
        if info.traversable() {
            {
                let mut tree = self.tree.lock().unwrap();
                let same_dir = tree
                    .paths
                    .get(&key)
                    .copied()
                    .and_then(|id| tree.records.get_mut(&id))
                    .is_some_and(|rec| {
                        if rec.entry.dir
                            && info.file_id.is_some()
                            && rec.entry.stamp.and_then(|s| s.id) == info.file_id
                            && *rec.entry.path == *path
                        {
                            rec.entry.is_hidden = info.is_hidden;
                            rec.entry.stamp = Some((&info).into());
                            true
                        } else {
                            false
                        }
                    });
                if !same_dir {
                    return Ok(true);
                }
            }
            return self.refresh_dir(&path, cancel);
        }
        check_cancel(cancel)?;
        let doc = info
            .searchable()
            .then(|| document(&path, info.logical_size));
        let mut tree = self.tree.lock().unwrap();
        let was_dir = tree
            .paths
            .get(&key)
            .is_some_and(|id| tree.records[id].entry.dir);
        let subtree =
            (parent != self.root && !tree.paths.contains_key(&order_key(parent))) || was_dir;
        tree.put(key, SearchEntry::new(path, &info, true), doc);
        Ok(subtree)
    }

    pub(super) fn ready_guard<'a>(
        self: &'a Arc<Self>,
        cancel: &AtomicBool,
    ) -> Result<Option<std::sync::MutexGuard<'a, State>>> {
        struct RefreshGuard<'b>(&'b WorkspaceIndex);
        impl Drop for RefreshGuard<'_> {
            fn drop(&mut self) {
                self.0.state.lock().unwrap().refreshing = false;
            }
        }
        let mut state = self.state.lock().unwrap();
        loop {
            if self.stopped.load(Ordering::Relaxed) {
                return Ok(None);
            }
            if state.phase != Phase::Ready {
                if state.retry_at.is_some_and(|t| Instant::now() >= t) {
                    state.retry_at = None;
                    self.start();
                }
                return Ok(None);
            }
            if state.refreshing {
                return Ok(None);
            }
            check_cancel(cancel)?;
            let dirty = std::mem::take(&mut *self.dirty.lock().unwrap());
            if dirty.reconcile {
                // Keep explicit changes as well: a write can preserve size and mtime.
                self.dirty.lock().unwrap().paths.extend(dirty.paths);
                state.phase = Phase::Reconciling;
                self.start();
                return Ok(None);
            }
            if dirty.paths.is_empty() {
                return Ok(Some(state));
            }
            // Drop `self.state` while running disk I/O so concurrent queries never block on
            // the state mutex and waiting callers can honor their own cancellation tokens.
            state.refreshing = true;
            drop(state);
            let _refresh_guard = RefreshGuard(self);
            let mut paths = dirty.paths.into_iter();
            while let Some(path) = paths.next() {
                if cancel.load(Ordering::Relaxed) {
                    self.dirty
                        .lock()
                        .unwrap()
                        .paths
                        .extend(std::iter::once(path).chain(paths));
                    anyhow::bail!("Operation aborted");
                }
                match self.refresh(&path, cancel) {
                    Ok(true) => self.dirty.lock().unwrap().reconcile = true,
                    Ok(false) => {}
                    Err(err) => {
                        self.dirty
                            .lock()
                            .unwrap()
                            .paths
                            .extend(std::iter::once(path).chain(paths));
                        return Err(err);
                    }
                }
            }
            drop(_refresh_guard);
            state = self.state.lock().unwrap();
        }
    }

    pub(super) fn retire(&self) {
        self.stopped.store(true, Ordering::Relaxed);
        self.watcher.lock().unwrap().take();
    }
}
