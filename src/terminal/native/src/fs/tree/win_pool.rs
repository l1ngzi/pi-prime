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
use std::time::Duration;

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

    fn before_step(&self, _pool: &WinWalkPool<Self>, _has_local_pending: bool) -> bool {
        true
    }

    fn step(&self, task: Self::Task, ctx: WinStepCtx<'_, Self>) -> bool;

    fn finish_scratch(&self, query: &Query, scratch: Self::Scratch) -> Result<()>;
}

struct PoolState {
    done: bool,
    closed: bool,
    cancelled: bool,
    active_workers: usize,
    spawned_helpers: usize,
    err: Option<anyhow::Error>,
}

struct HelperTicket<S: WinWalkStrategy> {
    pool: Weak<WinWalkPool<S>>,
    armed: bool,
}

impl<S: WinWalkStrategy> Drop for HelperTicket<S> {
    fn drop(&mut self) {
        if self.armed
            && let Some(pool) = self.pool.upgrade()
        {
            let mut st = pool.state.lock().unwrap();
            st.spawned_helpers -= 1;
            pool.spawned_hint.store(st.spawned_helpers, Release);
            pool.state_cv.notify_all();
        }
    }
}

pub(super) struct WinWalkPool<S: WinWalkStrategy> {
    pub(super) query: Query,
    pub(super) strategy: S,
    global: Mutex<VecDeque<S::Task>>,
    global_len: AtomicUsize,
    remaining_dirs: AtomicUsize,
    spawned_hint: AtomicUsize,
    max_workers: usize,
    pub(super) stop: AtomicBool,
    state: Mutex<PoolState>,
    state_cv: Condvar,
}

impl<S: WinWalkStrategy> WinWalkPool<S> {
    fn mark_done(&self) {
        let mut st = self.state.lock().unwrap();
        st.done = true;
        self.state_cv.notify_all();
    }

    pub(super) fn fail(&self, err: anyhow::Error) {
        let mut st = self.state.lock().unwrap();
        if st.err.is_none() {
            st.err = Some(err);
        }
        st.done = true;
        self.stop.store(true, Release);
        self.state_cv.notify_all();
    }

    pub(super) fn cancel_walk(&self) {
        let mut st = self.state.lock().unwrap();
        st.cancelled = true;
        st.done = true;
        self.stop.store(true, Release);
        self.state_cv.notify_all();
    }

    pub(super) fn finish_early(&self, local_has_more: bool) {
        let has_global = !self.global.lock().unwrap().is_empty();
        if local_has_more || has_global {
            self.query.mark_early_stopped();
        }
        let mut st = self.state.lock().unwrap();
        st.done = true;
        self.stop.store(true, Release);
        self.state_cv.notify_all();
    }

    pub(super) fn finish_zero_children(&self) {
        if self.remaining_dirs.fetch_sub(1, AcqRel) == 1 {
            self.mark_done();
        }
    }

    pub(super) fn add_children(&self, extra: usize) {
        self.remaining_dirs.fetch_add(extra, AcqRel);
    }

    fn clear_global(&self) {
        let drained = {
            let mut g = self.global.lock().unwrap();
            self.global_len.store(0, Release);
            std::mem::take(&mut *g)
        };
        drop(drained);
    }

    fn try_spawn_workers(self: &Arc<Self>, rayon_pool: Option<&rayon::ThreadPool>) {
        if self.stop.load(Relaxed)
            || self.global_len.load(Acquire) == 0
            || self.spawned_hint.load(Acquire) >= self.max_workers
        {
            return;
        }
        let tickets: Vec<HelperTicket<S>> = {
            let mut st = self.state.lock().unwrap();
            if st.closed || st.done || self.stop.load(Acquire) {
                return;
            }
            let queued = self.global_len.load(Acquire);
            let avail = self.max_workers.saturating_sub(st.spawned_helpers);
            let to_spawn = avail.min(queued);
            if to_spawn == 0 {
                return;
            }
            st.spawned_helpers += to_spawn;
            self.spawned_hint.store(st.spawned_helpers, Release);
            (0..to_spawn)
                .map(|_| HelperTicket {
                    pool: Arc::downgrade(self),
                    armed: true,
                })
                .collect()
        };
        for mut ticket in tickets {
            let job = move || {
                if let Some(pool) = ticket.pool.upgrade() {
                    pool.run_helper(&mut ticket);
                }
            };
            if let Some(rp) = rayon_pool {
                rp.spawn(job);
            } else {
                rayon::spawn(job);
            }
        }
    }

    pub(super) fn donate_and_replenish(
        self: &Arc<Self>,
        local: &mut Vec<S::Task>,
        rayon_pool: Option<&rayon::ThreadPool>,
    ) {
        if self.stop.load(Acquire) {
            return;
        }
        if local.len() >= 2 && self.global_len.load(Relaxed) < self.max_workers * 4 {
            let split_at = local.len() / 2;
            let mut donated_count = 0;
            {
                let mut g = self.global.lock().unwrap();
                if !self.stop.load(Acquire) {
                    donated_count = local.len() - split_at;
                    for t in local.drain(split_at..) {
                        g.push_back(t);
                    }
                    self.global_len.store(g.len(), Release);
                }
            }
            if donated_count > 0 {
                self.try_spawn_workers(rayon_pool);
            }
        } else if self.global_len.load(Relaxed) > 0
            && self.spawned_hint.load(Acquire) < self.max_workers
        {
            self.try_spawn_workers(rayon_pool);
        }
    }

    fn steal_batch(&self, local: &mut Vec<S::Task>) -> Option<S::Task> {
        if self.stop.load(Acquire) {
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

    fn run_helper(self: &Arc<Self>, ticket: &mut HelperTicket<S>) {
        ticket.armed = false;
        {
            let mut st = self.state.lock().unwrap();
            if st.closed || st.done || self.stop.load(Acquire) {
                st.spawned_helpers -= 1;
                self.spawned_hint.store(st.spawned_helpers, Release);
                return;
            }
            st.active_workers += 1;
        }
        self.run_worker_body(None, None, true);
    }

    fn run_worker_body(
        self: &Arc<Self>,
        cancel: Option<&AtomicBool>,
        rayon_pool: Option<&rayon::ThreadPool>,
        is_helper: bool,
    ) {
        struct WorkerGuard<'a, S: WinWalkStrategy> {
            pool: &'a WinWalkPool<S>,
            is_helper: bool,
        }
        impl<S: WinWalkStrategy> Drop for WorkerGuard<'_, S> {
            fn drop(&mut self) {
                let mut st = self.pool.state.lock().unwrap();
                st.active_workers -= 1;
                if self.is_helper {
                    st.spawned_helpers -= 1;
                    self.pool.spawned_hint.store(st.spawned_helpers, Release);
                }
                if st.active_workers == 0 {
                    self.pool.state_cv.notify_all();
                }
            }
        }
        let _guard = WorkerGuard {
            pool: self.as_ref(),
            is_helper,
        };

        let mut scratch = self.strategy.new_scratch(&self.query);
        let mut local: Vec<S::Task> = Vec::with_capacity(64);
        let mut current: Option<S::Task> = None;

        loop {
            if self.stop.load(Acquire) {
                break;
            }
            if cancel.is_some_and(|c| c.load(Relaxed)) {
                self.cancel_walk();
                break;
            }
            if !self
                .strategy
                .before_step(self, current.is_some() || !local.is_empty())
            {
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

        if (current.is_some() || !local.is_empty()) && self.query.unordered_early_stop_reached() {
            self.query.mark_early_stopped();
        }
        drop(current);
        drop(local);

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
            spawned_hint: AtomicUsize::new(0),
            max_workers,
            stop: AtomicBool::new(false),
            state: Mutex::new(PoolState {
                done: initial_dirs == 0,
                closed: false,
                cancelled: false,
                active_workers: 1,
                spawned_helpers: 0,
                err: None,
            }),
            state_cv: Condvar::new(),
        });

        walk_pool.try_spawn_workers(Some(pool));
        walk_pool.run_worker_body(Some(cancel), Some(pool), false);

        let (was_cancelled, err) = {
            let mut st = walk_pool.state.lock().unwrap();
            while !st.done {
                if cancel.load(Relaxed) {
                    st.cancelled = true;
                    st.done = true;
                    walk_pool.stop.store(true, Release);
                    break;
                }
                let (next, _) = walk_pool
                    .state_cv
                    .wait_timeout(st, Duration::from_millis(5))
                    .unwrap();
                st = next;
            }
            st.closed = true;
            walk_pool.stop.store(true, Release);
            drop(st);

            // Reclaim queued DirHandles immediately while waiting for in-flight workers to unwind.
            walk_pool.clear_global();

            let mut st = walk_pool.state.lock().unwrap();
            while st.active_workers > 0 {
                st = walk_pool.state_cv.wait(st).unwrap();
            }
            (st.cancelled, st.err.take())
        };

        walk_pool.clear_global();

        if was_cancelled || cancel.load(Relaxed) {
            drop(walk_pool);
            check_cancel(cancel)?;
            anyhow::bail!("Operation aborted");
        }
        if let Some(err) = err {
            drop(walk_pool);
            return Err(err);
        }

        let res = walk_pool
            .query
            .finish_locked(platform::DIRECTORY_BACKEND, cancel);
        drop(walk_pool);
        res
    }
}
