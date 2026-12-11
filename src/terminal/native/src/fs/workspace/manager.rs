use super::super::platform::{self};
use super::super::trigram::{
    QueryPlan, TrigramIndex,
};
use super::super::{
    check_cancel, env_threads, index_pool_threads, logical_cpus, pool_sized, search_pool_threads,
};
use anyhow::Result;
use rayon::prelude::*;
use serde_json::{Value, json};
use std::collections::{BTreeMap, VecDeque};
use std::path::Path;
use std::sync::{
    Arc, Condvar, Mutex,
    atomic::{AtomicBool, AtomicUsize, Ordering},
};
use std::time::{Duration, Instant};

use super::*;
use super::index::*;

pub struct WorkspaceManager {
    pub(super) cache: Mutex<VecDeque<(Instant, Arc<WorkspaceIndex>)>>,
    pub(super) background: Arc<Background>,
    pub(super) trigram_bytes: Arc<AtomicUsize>,
    pub search_pool: rayon::ThreadPool,
}
impl WorkspaceManager {
    pub fn new() -> Result<Self> {
        let cpus = logical_cpus();
        let over = env_threads();
        Ok(Self {
            cache: Default::default(),
            trigram_bytes: Default::default(),
            background: Arc::new(Background {
                pool: pool_sized("fs-index", index_pool_threads(cpus, over))?,
                active: Mutex::new(0),
                idle: Condvar::new(),
            }),
            search_pool: pool_sized("fs-search", search_pool_threads(cpus, over))?,
        })
    }

    pub fn evict_idle(&self) {
        let mut cache = self.cache.lock().unwrap();
        while cache
            .front()
            .is_some_and(|(time, _)| time.elapsed() >= IDLE)
        {
            cache.pop_front().unwrap().1.retire();
        }
    }

    pub(super) fn workspace(&self, dir: &Path, allow_volume: bool) -> Arc<WorkspaceIndex> {
        let root = workspace_root(dir);
        self.evict_idle();
        let mut cache = self.cache.lock().unwrap();
        let ws = if let Some(pos) = cache
            .iter()
            .position(|(_, ws)| ws.root == root && ws.allow_volume == allow_volume)
        {
            cache.remove(pos).unwrap().1
        } else {
            if cache.len() == MAX_WORKSPACES {
                cache.pop_front().unwrap().1.retire();
            }
            let ws = Arc::new(WorkspaceIndex {
                shell_fallback_dirs: Default::default(),
                git_dirs: Default::default(),
                root_id: Default::default(),
                root,
                allow_volume,
                dirty: Default::default(),
                state: Mutex::new(State {
                    phase: Phase::Warming,
                    backend: platform::DIRECTORY_BACKEND,
                    retry_at: None,
                    refreshing: false,
                }),
                state_cv: Condvar::new(),
                tree: Mutex::new(Tree {
                    grams: TrigramIndex::sharing(self.trigram_bytes.clone()),
                    ..Default::default()
                }),
                refresh_scheduled: AtomicBool::new(false),
                watcher: Default::default(),
                extra_dirs: Default::default(),
                external_rules: Default::default(),
                watch_failed: AtomicBool::new(false),
                stopped: false.into(),
                background: self.background.clone(),
            });
            ws.start();
            ws
        };
        cache.push_back((Instant::now(), ws.clone()));
        ws
    }

    pub fn candidates(
        &self,
        search: &Path,
        original: &Path,
        plan: Option<&QueryPlan>,
        limit: usize,
        filter: impl Fn(&SearchEntry) -> bool,
        strict_shell: bool,
        cancel: &AtomicBool,
    ) -> Result<(Vec<SearchEntry>, bool, &'static str)> {
        #[cfg(windows)]
        let allow_volume = crate::fs::ntfs_mft::same_route(original, search);
        #[cfg(not(windows))]
        let allow_volume = {
            let _ = original;
            false
        };
        let ws = self.workspace(search, allow_volume);
        if let Some(state) = ws.ready_guard(cancel, true)? {
            anyhow::ensure!(
                !strict_shell
                    || !ws
                        .shell_fallback_dirs
                        .lock()
                        .unwrap()
                        .iter()
                        .any(|p| p.starts_with(search) || search.starts_with(p)),
                "Workspace requires shell traversal"
            );
            return Ok((
                ws.tree
                    .lock()
                    .unwrap()
                    .select(search, plan, limit, false, &filter, cancel)?,
                true,
                state.backend,
            ));
        }
        // Process parallel batches in breadth-first, name-sorted order. This
        // gives the same first N entries as the warm depth/path B-tree.
        let mut found = Vec::new();
        let Some(inherited) = Rules::before(&ws.root, search) else {
            return Ok((found, false, platform::DIRECTORY_BACKEND));
        };
        let disk = DirectorySource::disk();
        let mut bulk_source = None;
        let mut todo = VecDeque::from([Directory {
            path: search.to_owned(),
            inherited,
        }]);
        let mut inline_left = if strict_shell {
            crate::fs::tree::INLINE_DIRS
        } else {
            0
        };
        while !todo.is_empty() {
            check_cancel(cancel)?;
            let source = if inline_left > 0 {
                &disk
            } else {
                match &mut bulk_source {
                    Some(source) => source,
                    slot @ None => {
                        slot.insert(DirectorySource::load(search, allow_volume, cancel)?)
                    }
                }
            };
            let read = |dir: Directory| {
                let top = dir.path == search;
                (top, dir.entries(source, false, |_| {}))
            };
            let dirs: Vec<_> = if inline_left > 0 {
                inline_left -= 1;
                vec![read(todo.pop_front().unwrap())]
            } else {
                let batch: Vec<_> = todo.drain(..todo.len().min(WALK_BATCH)).collect();
                self.search_pool
                    .install(|| batch.into_par_iter().map(read).collect())
            };
            for (top, result) in dirs {
                let (rules, mut entries, custom, _) = match result {
                    Ok(entries) => entries,
                    Err(e) if top || strict_shell => return Err(e.into()),
                    Err(_) => continue,
                };
                anyhow::ensure!(
                    !custom || !strict_shell,
                    "Custom ignore file requires the original binary"
                );
                entries.sort_by_cached_key(|(_, i)| path_key(Path::new(&i.name)));
                for (path, info) in entries {
                    check_cancel(cancel)?;
                    let e = SearchEntry::new(path.clone(), &info, false);
                    if filter(&e) {
                        found.push(e);
                        if found.len() == limit {
                            return Ok((found, false, source.backend));
                        }
                    }
                    if info.traversable() {
                        todo.push_back(Directory {
                            path,
                            inherited: rules.clone(),
                        });
                    }
                }
            }
        }
        Ok((
            found,
            false,
            bulk_source.map_or(disk.backend, |source| source.backend),
        ))
    }

    /// Return trigram-pruned candidates if the workspace is already warm; otherwise
    /// kick off background indexing and return `None` so callers can use fused streaming scans.
    #[allow(clippy::too_many_arguments)]
    pub fn warm_candidates_or_start(
        &self,
        search: &Path,
        original: &Path,
        plan: Option<&QueryPlan>,
        limit: usize,
        skip_hidden: bool,
        filter: impl Fn(&SearchEntry) -> bool,
        strict_shell: bool,
        cancel: &AtomicBool,
    ) -> Result<Option<(Vec<SearchEntry>, &'static str)>> {
        #[cfg(windows)]
        let allow_volume = crate::fs::ntfs_mft::same_route(original, search);
        #[cfg(not(windows))]
        let allow_volume = {
            let _ = original;
            false
        };
        let ws = self.workspace(search, allow_volume);
        let Some(state) = ws.ready_guard(cancel, false)? else {
            return Ok(None);
        };
        anyhow::ensure!(
            !strict_shell
                || !ws
                    .shell_fallback_dirs
                    .lock()
                    .unwrap()
                    .iter()
                    .any(|p| p.starts_with(search) || search.starts_with(p)),
            "Workspace requires shell traversal"
        );
        let entries =
            ws.tree
                .lock()
                .unwrap()
                .select(search, plan, limit, skip_hidden, &filter, cancel)?;
        Ok(Some((entries, state.backend)))
    }

    /// Opportunistically query an already-warm workspace without starting new background indexing.
    #[allow(clippy::too_many_arguments)]
    pub fn warm_candidates(
        &self,
        search: &Path,
        plan: Option<&QueryPlan>,
        limit: usize,
        skip_hidden: bool,
        filter: impl Fn(&SearchEntry) -> bool,
        strict_shell: bool,
        cancel: &AtomicBool,
    ) -> Result<Option<(Vec<SearchEntry>, &'static str)>> {
        let ws = {
            let cache = self.cache.lock().unwrap();
            cache
                .iter()
                .rev()
                .find(|(_, ws)| ws.root == search)
                .map(|(_, ws)| ws.clone())
        };
        let Some(ws) = ws else {
            return Ok(None);
        };
        let Some(state) = ws.ready_guard(cancel, false)? else {
            return Ok(None);
        };
        if strict_shell
            && ws
                .shell_fallback_dirs
                .lock()
                .unwrap()
                .iter()
                .any(|p| p.starts_with(search) || search.starts_with(p))
        {
            return Ok(None);
        }
        let entries =
            ws.tree
                .lock()
                .unwrap()
                .select(search, plan, limit, skip_hidden, &filter, cancel)?;
        Ok(Some((entries, state.backend)))
    }

    pub(super) fn active(&self) -> Vec<Arc<WorkspaceIndex>> {
        self.evict_idle();
        self.cache
            .lock()
            .unwrap()
            .iter()
            .map(|(_, ws)| ws.clone())
            .collect()
    }

    pub fn notify_write(&self, path: &Path, cancel: &AtomicBool) -> Result<bool> {
        let path = absolute_node(path)?;
        let key = path_key(&path);
        let mut updated = false;
        for ws in self.active() {
            check_cancel(cancel)?;
            if !key.starts_with(path_key(&ws.root))
                && !ws.external_rules.lock().unwrap().contains(&path)
            {
                continue;
            }
            updated = true;
            if rules_changed(&path) {
                ws.dirty.lock().unwrap().reconcile = true;
                let _ = ws.ready_guard(cancel, true)?;
            } else {
                struct RefreshGuard<'b>(&'b WorkspaceIndex);
                impl Drop for RefreshGuard<'_> {
                    fn drop(&mut self) {
                        self.0.state.lock().unwrap().refreshing = false;
                        self.0.state_cv.notify_all();
                    }
                }
                let mut state = ws.state.lock().unwrap();
                while state.refreshing {
                    check_cancel(cancel)?;
                    let (next, _) = ws
                        .state_cv
                        .wait_timeout(state, Duration::from_millis(10))
                        .unwrap();
                    state = next;
                }
                let was_ready = state.phase == Phase::Ready;
                state.refreshing = true;
                drop(state);
                let _refresh_guard = RefreshGuard(&ws);
                let res = ws.refresh(&path, cancel);
                drop(_refresh_guard);
                match res {
                    Ok(true) => {
                        ws.dirty.lock().unwrap().reconcile = true;
                        let _ = ws.ready_guard(cancel, true)?;
                    }
                    Ok(false) => {
                        // A builder may have read the previous contents just before
                        // this write. Replay the path before publishing its result.
                        if !was_ready || ws.state.lock().unwrap().phase != Phase::Ready {
                            ws.dirty.lock().unwrap().push(path.clone());
                        }
                    }
                    Err(err) => {
                        ws.dirty.lock().unwrap().push(path);
                        return Err(err);
                    }
                }
            }
        }
        Ok(updated)
    }

    pub fn stale(&self, path: &Path) {
        for ws in self.active() {
            if path.starts_with(&ws.root) {
                ws.dirty.lock().unwrap().push(path.to_owned());
                if !ws.refresh_scheduled.swap(true, Ordering::Relaxed) {
                    self.background.spawn(move || {
                        ws.refresh_scheduled.store(false, Ordering::Relaxed);
                        let _ = ws.ready_guard(&ws.stopped, false);
                    });
                }
            }
        }
    }

    pub fn stats(&self) -> Value {
        let workspaces = self.active();
        let (mut ready, mut warming, mut files, mut fallback) = (0, 0, 0, 0);
        let mut backend = platform::DIRECTORY_BACKEND;
        let mut backends = BTreeMap::new();
        for ws in &workspaces {
            let state = ws.state.lock().unwrap();
            if state.phase == Phase::Ready {
                backend = state.backend;
                *backends.entry(backend).or_insert(0usize) += 1;
            }
            ready += usize::from(state.phase == Phase::Ready);
            warming += usize::from(state.phase == Phase::Warming);
            let tree = ws.tree.lock().unwrap();
            files += tree.files;
            fallback += tree.grams.unindexed_text_docs.len();
        }
        let bytes = self.trigram_bytes.load(Ordering::Relaxed);
        json!({"backend":backend,"workspace_backends":backends,"workspaces":workspaces.len(),"ready":ready,"warming":warming,
            "reconciling":workspaces.len()-ready-warming,"total_files":files,"trigram_bytes":bytes,"unindexed_text_docs":fallback})
    }
}

impl Drop for WorkspaceManager {
    fn drop(&mut self) {
        for (_, ws) in self.cache.get_mut().unwrap().drain(..) {
            ws.retire();
        }
        drop(
            self.background
                .idle
                .wait_while(self.background.active.lock().unwrap(), |active| {
                    *active != 0
                })
                .unwrap(),
        );
    }
}
