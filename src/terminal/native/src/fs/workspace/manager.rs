use super::super::platform;
use super::super::trigram::{QueryPlan, TrigramIndex};
use super::super::{
    env_threads, index_pool_threads, logical_cpus, pool_sized, search_pool_threads,
};
use anyhow::Result;
use std::collections::VecDeque;
use std::path::Path;
use std::sync::{
    Arc, Condvar, Mutex,
    atomic::{AtomicBool, AtomicUsize},
};
use std::time::Instant;

use super::index::*;
use super::*;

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
                tree: Mutex::new(Tree {
                    grams: TrigramIndex::sharing(self.trigram_bytes.clone()),
                    ..Default::default()
                }),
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

    /// Return trigram-pruned candidates if the workspace is already warm; otherwise
    /// kick off background indexing and return `None` so callers can use fused streaming scans.
    pub fn warm_candidates_or_start(
        &self,
        search: &Path,
        original: &Path,
        plan: &QueryPlan,
        skip_hidden: bool,
        filter: impl Fn(&SearchEntry) -> bool,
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
        let Some(state) = ws.ready_guard(cancel)? else {
            return Ok(None);
        };
        anyhow::ensure!(
            !ws.shell_fallback_dirs
                .lock()
                .unwrap()
                .iter()
                .any(|p| p.starts_with(search) || search.starts_with(p)),
            "Workspace requires shell traversal"
        );
        let tree = ws.tree.lock().unwrap();
        // A subtree omitted by the workspace walk has no postings. Recheck
        // its own traversal rules instead of claiming a definitive empty result.
        if search != ws.root && !tree.paths.contains_key(&order_key(search)) {
            return Ok(None);
        }
        let entries = tree.select(search, plan, skip_hidden, &filter, cancel)?;
        Ok(Some((entries, state.backend)))
    }

    /// Opportunistically query an already-warm workspace without starting new background indexing.
    pub fn warm_candidates(
        &self,
        search: &Path,
        plan: &QueryPlan,
        skip_hidden: bool,
        filter: impl Fn(&SearchEntry) -> bool,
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
        let Some(state) = ws.ready_guard(cancel)? else {
            return Ok(None);
        };
        if ws
            .shell_fallback_dirs
            .lock()
            .unwrap()
            .iter()
            .any(|p| p.starts_with(search) || search.starts_with(p))
        {
            return Ok(None);
        }
        let entries = ws
            .tree
            .lock()
            .unwrap()
            .select(search, plan, skip_hidden, &filter, cancel)?;
        Ok(Some((entries, state.backend)))
    }

    #[cfg(test)]
    pub(super) fn active(&self) -> Vec<Arc<WorkspaceIndex>> {
        self.evict_idle();
        self.cache
            .lock()
            .unwrap()
            .iter()
            .map(|(_, ws)| ws.clone())
            .collect()
    }

    #[cfg(test)]
    pub(in crate::fs) fn unindexed_text_docs(&self) -> usize {
        self.active()
            .iter()
            .map(|ws| ws.tree.lock().unwrap().grams.unindexed_doc_count())
            .sum()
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
