use super::super::check_cancel;
use super::super::platform;
use anyhow::Result;
use std::collections::VecDeque;
use std::sync::{
    Arc, Condvar, Mutex, Weak,
    atomic::{
        AtomicBool, AtomicUsize,
        Ordering::{AcqRel, Acquire, Relaxed, Release},
    },
};

use super::query::Query;
use super::types::*;

pub(super) struct WinStepCtx<'a, S: WinWalkStrategy> {
    pub(super) pool: &'a Arc<WinWalkPool<S>>,
    pub(super) scratch: &'a mut S::Scratch,
    pub(super) current: &'a mut Option<S::Task>,
    pub(super) local: &'a mut Vec<S::Task>,
    pub(super) cancel: Option<&'a AtomicBool>,
    pub(super) rayon_pool: Option<&'a rayon::ThreadPool>,
}

pub(super) trait WinWalkStrategy: Sized + Send + Sync + 'static {
    type Task: Send + 'static;
    type Scratch;

    fn new_scratch(&self, query: &Query) -> Self::Scratch;

    fn before_step(&self, _pool: &WinWalkPool<Self>, _has_pending: bool) -> bool {
        true
    }

    fn step(&self, task: Self::Task, ctx: WinStepCtx<'_, Self>) -> bool;

    fn finish_scratch(&self, query: &Query, scratch: Self::Scratch) -> Result<()>;
}

pub(super) struct WinWalkPool<S: WinWalkStrategy> {
    pub(super) query: Query,
    pub(super) strategy: S,
    global: Mutex<VecDeque<S::Task>>,
    global_len: AtomicUsize,
    remaining_dirs: AtomicUsize,
    active_workers: AtomicUsize,
    max_workers: usize,
    pub(super) stop: AtomicBool,
    cancelled: AtomicBool,
    err: Mutex<Option<anyhow::Error>>,
    done_lock: Mutex<bool>,
    done_cv: Condvar,
}

impl<S: WinWalkStrategy> WinWalkPool<S> {
    fn mark_done(&self) {
        let mut g = self.done_lock.lock().unwrap();
        *g = true;
        self.done_cv.notify_all();
    }

    pub(super) fn fail(&self, err: anyhow::Error) {
        let mut slot = self.err.lock().unwrap();
        if slot.is_none() {
            *slot = Some(err);
        }
        drop(slot);
        self.stop.store(true, Release);
        self.mark_done();
    }

    pub(super) fn cancel_walk(&self) {
        self.cancelled.store(true, Release);
        self.stop.store(true, Release);
        self.mark_done();
    }

    pub(super) fn finish_early(&self, skipped: bool) {
        if skipped {
            self.query.mark_early_stopped();
        }
        self.stop.store(true, Release);
        self.mark_done();
    }

    pub(super) fn finish_zero_children(&self) {
        if self.remaining_dirs.fetch_sub(1, AcqRel) == 1 {
            self.mark_done();
        }
    }

    pub(super) fn add_children(&self, extra: usize) {
        self.remaining_dirs.fetch_add(extra, Relaxed);
    }

    fn try_spawn_workers(self: &Arc<Self>, rayon_pool: Option<&rayon::ThreadPool>) {
        let Some(rp) = rayon_pool else { return };
        loop {
            if self.stop.load(Relaxed) {
                return;
            }
            let queued = self.global_len.load(Relaxed);
            if queued == 0 {
                return;
            }
            let cur = self.active_workers.load(Relaxed);
            if cur >= self.max_workers {
                return;
            }
            if self
                .active_workers
                .compare_exchange_weak(cur, cur + 1, AcqRel, Relaxed)
                .is_ok()
            {
                let weak: Weak<Self> = Arc::downgrade(self);
                rp.spawn(move || {
                    if let Some(pool) = weak.upgrade() {
                        pool.run_worker(None, None);
                    }
                });
            }
        }
    }

    pub(super) fn donate_and_replenish(
        self: &Arc<Self>,
        local: &mut Vec<S::Task>,
        rayon_pool: Option<&rayon::ThreadPool>,
    ) {
        if local.len() >= 2 && self.global_len.load(Relaxed) < self.max_workers * 4 {
            let split_at = local.len() / 2;
            let donated_count = local.len() - split_at;
            {
                let mut g = self.global.lock().unwrap();
                for t in local.drain(split_at..) {
                    g.push_back(t);
                }
                self.global_len.store(g.len(), Release);
            }
            if donated_count > 0 {
                self.try_spawn_workers(rayon_pool);
            }
        } else if self.global_len.load(Relaxed) > 0
            && self.active_workers.load(Relaxed) < self.max_workers
        {
            self.try_spawn_workers(rayon_pool);
        }
    }

    fn steal_batch(&self, local: &mut Vec<S::Task>) -> Option<S::Task> {
        if self.global_len.load(Acquire) == 0 {
            return None;
        }
        let mut g = self.global.lock().unwrap();
        let first = g.pop_front()?;
        let extra = (g.len() / (self.max_workers * 2)).clamp(0, 15);
        for _ in 0..extra {
            if let Some(t) = g.pop_front() {
                local.push(t);
            } else {
                break;
            }
        }
        self.global_len.store(g.len(), Release);
        Some(first)
    }

    fn run_worker(
        self: &Arc<Self>,
        cancel: Option<&AtomicBool>,
        rayon_pool: Option<&rayon::ThreadPool>,
    ) {
        struct WorkerGuard<'a, S: WinWalkStrategy>(&'a WinWalkPool<S>);
        impl<S: WinWalkStrategy> Drop for WorkerGuard<'_, S> {
            fn drop(&mut self) {
                self.0.active_workers.fetch_sub(1, AcqRel);
            }
        }
        let _guard = WorkerGuard(self.as_ref());

        let mut scratch = self.strategy.new_scratch(&self.query);
        let mut local: Vec<S::Task> = Vec::with_capacity(64);
        let mut current: Option<S::Task> = None;

        loop {
            if self.stop.load(Relaxed) {
                break;
            }
            if cancel.is_some_and(|c| c.load(Relaxed)) {
                self.cancel_walk();
                break;
            }
            if !self.strategy.before_step(
                self,
                current.is_some() || !local.is_empty() || self.global_len.load(Relaxed) > 0,
            ) {
                break;
            }
            let task = match current
                .take()
                .or_else(|| local.pop())
                .or_else(|| self.steal_batch(&mut local))
            {
                Some(t) => t,
                None => break,
            };

            let ctx = WinStepCtx {
                pool: self,
                scratch: &mut scratch,
                current: &mut current,
                local: &mut local,
                cancel,
                rayon_pool,
            };
            if !self.strategy.step(task, ctx) {
                break;
            }
        }

        if let Err(e) = self.strategy.finish_scratch(&self.query, scratch) {
            self.fail(e);
        }
    }

    pub(super) fn execute(
        query: Query,
        pending: Vec<S::Task>,
        strategy: S,
        cancel: &AtomicBool,
        pool: &rayon::ThreadPool,
    ) -> Result<TreeQueryResult> {
        let _walk_guard = DiskWalkGuard::enter();
        let initial_dirs = pending.len();
        let max_workers = pool.current_num_threads().max(1);
        let mut deque = VecDeque::with_capacity(initial_dirs.max(32));
        for task in pending.into_iter().rev() {
            deque.push_back(task);
        }

        let walk_pool = Arc::new(Self {
            query,
            strategy,
            global: Mutex::new(deque),
            global_len: AtomicUsize::new(initial_dirs),
            remaining_dirs: AtomicUsize::new(initial_dirs),
            active_workers: AtomicUsize::new(1),
            max_workers,
            stop: AtomicBool::new(false),
            cancelled: AtomicBool::new(false),
            err: Mutex::new(None),
            done_lock: Mutex::new(initial_dirs == 0),
            done_cv: Condvar::new(),
        });

        walk_pool.try_spawn_workers(Some(pool));
        walk_pool.run_worker(Some(cancel), Some(pool));

        {
            let mut done = walk_pool.done_lock.lock().unwrap();
            while !*done {
                if cancel.load(Relaxed) {
                    walk_pool.cancel_walk();
                    break;
                }
                let (next, _) = walk_pool
                    .done_cv
                    .wait_timeout(done, std::time::Duration::from_millis(5))
                    .unwrap();
                done = next;
            }
        }

        // Reclaim the global queue immediately so stopped/cancelled walks release DirHandles promptly.
        walk_pool.global.lock().unwrap().clear();
        walk_pool.global_len.store(0, Release);

        if walk_pool.cancelled.load(Acquire) {
            check_cancel(cancel)?;
            anyhow::bail!("Operation aborted");
        }
        if let Some(err) = walk_pool.err.lock().unwrap().take() {
            return Err(err);
        }
        check_cancel(cancel)?;

        // Wait briefly for in-flight workers on the current directory page to merge their
        // thread-local accumulators before extracting `Query` without cloning.
        while walk_pool.active_workers.load(Acquire) > 0 {
            std::thread::yield_now();
        }
        if let Some(err) = walk_pool.err.lock().unwrap().take() {
            return Err(err);
        }

        let inner = match Arc::try_unwrap(walk_pool) {
            Ok(p) => p,
            Err(arc) => {
                while Arc::strong_count(&arc) > 1 {
                    std::thread::yield_now();
                }
                Arc::try_unwrap(arc)
                    .ok()
                    .expect("all workers exited; sole Arc owner")
            }
        };
        inner
            .query
            .finish_with_cancel(platform::DIRECTORY_BACKEND, cancel)
    }
}
