use super::super::check_cancel;
use super::super::platform::{self};
use anyhow::Result;
use std::path::PathBuf;
use std::sync::{
    Mutex,
    atomic::{AtomicBool, AtomicUsize, Ordering::Relaxed},
};

use super::accumulator::*;
use super::query::Query;
use super::types::*;

impl Query {
    #[cfg(windows)]
    pub(super) fn walk_windows_fast(
        self,
        cancel: &AtomicBool,
        pool: &rayon::ThreadPool,
    ) -> Result<TreeQueryResult> {
        use std::os::windows::ffi::OsStringExt;
        use std::sync::{
            Arc, Condvar, Weak,
            atomic::Ordering::{AcqRel, Acquire, Release},
        };
        use std::time::Duration;

        enum FastTask {
            Open {
                handle: platform::DirHandle,
                rel: PathBuf,
                depth: usize,
            },
            Child {
                parent: Arc<platform::DirHandle>,
                name_utf16: Vec<u16>,
                rel: PathBuf,
                depth: usize,
            },
        }
        struct FastWalkInner {
            global: Vec<FastTask>,
            active_workers: usize,
            idle_workers: usize,
            live_helpers: usize,
            error: Option<anyhow::Error>,
            done: bool,
        }
        struct FastWalkState {
            query: Arc<Query>,
            needs_rel: bool,
            pool_threads: usize,
            remaining_dirs: AtomicUsize,
            idle_hint: AtomicUsize,
            live_helpers_hint: AtomicUsize,
            stop: AtomicBool,
            mutex: Mutex<FastWalkInner>,
            cv: Condvar,
            done_cv: Condvar,
        }
        struct HelperTicket {
            state: Weak<FastWalkState>,
            armed: bool,
        }
        impl HelperTicket {
            fn disarm(&mut self) {
                self.armed = false;
            }
        }
        impl Drop for HelperTicket {
            fn drop(&mut self) {
                if self.armed
                    && let Some(state) = self.state.upgrade()
                {
                    let mut inner = state.mutex.lock().unwrap();
                    inner.live_helpers -= 1;
                    state.live_helpers_hint.store(inner.live_helpers, Relaxed);
                }
            }
        }
        impl FastWalkState {
            fn target_helpers(&self) -> usize {
                if self.pool_threads <= 1 {
                    return 0;
                }
                let active_walks = ACTIVE_DISK_WALKS.load(Relaxed).max(1);
                if active_walks == 1 {
                    self.pool_threads - 1
                } else {
                    (self.pool_threads / active_walks).min(self.pool_threads - 1)
                }
            }
            fn spawn_tickets(tickets: Vec<HelperTicket>, pool: Option<&rayon::ThreadPool>) {
                for mut ticket in tickets {
                    let job = move || {
                        if let Some(state) = ticket.state.upgrade() {
                            state.run_worker(None, None, Some(&mut ticket));
                        }
                    };
                    if let Some(p) = pool {
                        p.spawn(job);
                    } else {
                        rayon::spawn(job);
                    }
                }
            }
            fn fail(&self, err: anyhow::Error) {
                let mut inner = self.mutex.lock().unwrap();
                if inner.error.is_none() {
                    inner.error = Some(err);
                }
                inner.done = true;
                inner.global.clear();
                self.stop.store(true, Release);
                self.cv.notify_all();
            }
            fn cancel_walk(&self) {
                let mut inner = self.mutex.lock().unwrap();
                inner.done = true;
                inner.global.clear();
                self.stop.store(true, Release);
                self.cv.notify_all();
            }
            fn finish_early(&self, had_local_remaining: bool) {
                let mut inner = self.mutex.lock().unwrap();
                if had_local_remaining || !inner.global.is_empty() {
                    self.query.note_early_stop_skip();
                }
                inner.done = true;
                inner.global.clear();
                self.cv.notify_all();
            }
            fn finish_zero_children(&self) {
                if self.remaining_dirs.fetch_sub(1, AcqRel) == 1 {
                    let mut inner = self.mutex.lock().unwrap();
                    inner.done = true;
                    self.cv.notify_all();
                }
            }
            fn donate_and_replenish(
                self: &Arc<Self>,
                local: &mut Vec<FastTask>,
                pool: Option<&rayon::ThreadPool>,
            ) {
                let target = self.target_helpers();
                if local.is_empty()
                    || (self.idle_hint.load(Relaxed) == 0
                        && self.live_helpers_hint.load(Relaxed) >= target)
                {
                    return;
                }
                let tickets = {
                    let mut inner = self.mutex.lock().unwrap();
                    if inner.done || self.stop.load(Relaxed) {
                        return;
                    }
                    let need_spawn = target.saturating_sub(inner.live_helpers);
                    if inner.idle_workers == 0 && need_spawn == 0 {
                        return;
                    }
                    let share = (local.len() / 2).max(1);
                    inner.global.extend(local.drain(..share));
                    let to_spawn = need_spawn.min(inner.global.len());
                    let mut tickets = Vec::with_capacity(to_spawn);
                    if to_spawn > 0 {
                        inner.live_helpers += to_spawn;
                        self.live_helpers_hint.store(inner.live_helpers, Relaxed);
                        for _ in 0..to_spawn {
                            tickets.push(HelperTicket {
                                state: Arc::downgrade(self),
                                armed: true,
                            });
                        }
                    }
                    self.cv.notify_all();
                    tickets
                };
                if !tickets.is_empty() {
                    Self::spawn_tickets(tickets, pool);
                }
            }
            fn run_worker(
                self: &Arc<Self>,
                cancel: Option<&AtomicBool>,
                pool: Option<&rayon::ThreadPool>,
                ticket: Option<&mut HelperTicket>,
            ) {
                let is_pool_helper = ticket.is_some();
                {
                    let mut inner = self.mutex.lock().unwrap();
                    if let Some(t) = ticket {
                        t.disarm();
                    }
                    if inner.done || self.stop.load(Acquire) {
                        if is_pool_helper {
                            inner.live_helpers -= 1;
                            self.live_helpers_hint.store(inner.live_helpers, Relaxed);
                        }
                        return;
                    }
                    inner.active_workers += 1;
                }
                struct ExitGuard<'a> {
                    state: &'a FastWalkState,
                    is_pool_helper: bool,
                    slot_released: bool,
                }
                impl Drop for ExitGuard<'_> {
                    fn drop(&mut self) {
                        let mut inner = self.state.mutex.lock().unwrap();
                        inner.active_workers -= 1;
                        if self.is_pool_helper && !self.slot_released {
                            inner.live_helpers -= 1;
                            self.state
                                .live_helpers_hint
                                .store(inner.live_helpers, Relaxed);
                        }
                        if inner.active_workers == 0 {
                            self.state.done_cv.notify_all();
                        }
                    }
                }
                let mut exit = ExitGuard {
                    state: self,
                    is_pool_helper,
                    slot_released: false,
                };
                let mut local: Vec<FastTask> = Vec::with_capacity(64);
                let mut acc = self.query.new_accumulator();
                let mut scratch_rel = PathBuf::new();
                let mut subdirs: Vec<Vec<u16>> = Vec::new();
                let mut current: Option<FastTask> = None;
                let needs_rel = self.needs_rel;
                let ignore_errors = self.query.opts.ignore_errors;
                let max_depth = self.query.opts.max_depth;
                let streaming_spill = self.query.streaming_spill;

                'outer: loop {
                    if let Some(c) = cancel
                        && c.load(Relaxed)
                    {
                        self.cancel_walk();
                        break;
                    }
                    if self.stop.load(Relaxed) {
                        break;
                    }
                    if self.query.unordered_early_stop_reached() {
                        self.finish_early(current.is_some() || !local.is_empty());
                        break;
                    }
                    if is_pool_helper && current.is_none() {
                        let target = self.target_helpers();
                        if self.live_helpers_hint.load(Relaxed) > target {
                            let mut inner = self.mutex.lock().unwrap();
                            if inner.live_helpers > target {
                                inner.live_helpers -= 1;
                                self.live_helpers_hint.store(inner.live_helpers, Relaxed);
                                exit.slot_released = true;
                                if !local.is_empty() {
                                    inner.global.append(&mut local);
                                    self.cv.notify_all();
                                }
                                break;
                            }
                        }
                    }
                    self.donate_and_replenish(&mut local, pool);
                    let task = match current.take().or_else(|| local.pop()) {
                        Some(t) => t,
                        None => {
                            let mut inner = self.mutex.lock().unwrap();
                            let mut helper_waited = false;
                            loop {
                                if let Some(c) = cancel
                                    && c.load(Relaxed)
                                {
                                    inner.done = true;
                                    inner.global.clear();
                                    self.stop.store(true, Release);
                                    self.cv.notify_all();
                                    break 'outer;
                                }
                                if self.stop.load(Acquire) || inner.done {
                                    break 'outer;
                                }
                                if !inner.global.is_empty() {
                                    let share = (inner.global.len() / self.pool_threads.max(1))
                                        .clamp(1, 16);
                                    let split = inner.global.len() - share;
                                    local.extend(inner.global.drain(split..));
                                    break;
                                }
                                if self.remaining_dirs.load(Acquire) == 0 {
                                    inner.done = true;
                                    self.cv.notify_all();
                                    break 'outer;
                                }
                                // Pool helpers never pin Rayon threads waiting on a slow linear chain:
                                // release the pool thread immediately under contention, or after one
                                // brief grace wait when sole owner.
                                if is_pool_helper
                                    && (helper_waited || ACTIVE_DISK_WALKS.load(Relaxed) > 1)
                                {
                                    inner.live_helpers -= 1;
                                    self.live_helpers_hint.store(inner.live_helpers, Relaxed);
                                    exit.slot_released = true;
                                    break 'outer;
                                }
                                inner.idle_workers += 1;
                                self.idle_hint.fetch_add(1, Relaxed);
                                let timeout = if is_pool_helper {
                                    helper_waited = true;
                                    Duration::from_millis(2)
                                } else {
                                    Duration::from_millis(10)
                                };
                                let (next, _) = self.cv.wait_timeout(inner, timeout).unwrap();
                                inner = next;
                                inner.idle_workers -= 1;
                                self.idle_hint.fetch_sub(1, Relaxed);
                            }
                            match local.pop() {
                                Some(t) => t,
                                None => continue,
                            }
                        }
                    };

                    let (handle, rel, depth) = match task {
                        FastTask::Open { handle, rel, depth } => (handle, rel, depth),
                        FastTask::Child {
                            parent,
                            name_utf16,
                            rel,
                            depth,
                        } => {
                            if self.stop.load(Relaxed) {
                                break;
                            }
                            let res = platform::open_dir_child(&parent, &name_utf16);
                            drop(parent);
                            match res {
                                Ok(h) => (h, rel, depth),
                                Err(_) if ignore_errors => {
                                    self.finish_zero_children();
                                    continue;
                                }
                                Err(e) => {
                                    self.fail(e.into());
                                    break;
                                }
                            }
                        }
                    };

                    let can_descend = max_depth.is_none_or(|d| depth + 1 < d);
                    subdirs.clear();
                    let mut entries_seen: usize = 0;
                    let mut visit_err: Option<anyhow::Error> = None;
                    let mut stopped_by_peer = false;
                    let mut stopped_early = false;
                    let scan_res = platform::scan_dir_handle_streaming(&handle, false, |raw| {
                        entries_seen += 1;
                        if entries_seen & 1023 == 0 {
                            if self.stop.load(Relaxed) {
                                stopped_by_peer = true;
                                return Err(anyhow::anyhow!("__stop__"));
                            }
                            if cancel.is_some_and(|c| c.load(Relaxed)) {
                                visit_err = Some(anyhow::anyhow!("Operation aborted"));
                                return Err(anyhow::anyhow!("__stop__"));
                            }
                        }
                        if self.query.unordered_early_stop_reached() {
                            self.query.note_early_stop_skip();
                            stopped_early = true;
                            return Err(anyhow::anyhow!("__stop__"));
                        }
                        let view = RawEntryView::from_platform(raw);
                        if self.query.prune_raw(&rel, &mut scratch_rel, &view) {
                            return Ok(());
                        }
                        if let Err(e) = self.query.record_raw_into(
                            &mut acc,
                            &rel,
                            &mut scratch_rel,
                            &view,
                            depth + 1,
                            &[],
                            || {
                                platform::dir_handle_is_empty(&handle, raw.name_utf16)
                                    .map_err(Into::into)
                            },
                        ) {
                            visit_err = Some(e);
                            return Err(anyhow::anyhow!("__stop__"));
                        }
                        if streaming_spill && acc.spill_buf.len() >= STREAMING_SPILL_FLUSH_BYTES {
                            if let Err(e) = self.query.flush_streaming_spill(&mut acc) {
                                visit_err = Some(e);
                                return Err(anyhow::anyhow!("__stop__"));
                            }
                        }
                        if can_descend && view.traversable() {
                            subdirs.push(raw.name_utf16.to_vec());
                        }
                        Ok(())
                    });
                    if stopped_by_peer {
                        break;
                    }
                    if let Some(err) = visit_err {
                        self.fail(err);
                        break;
                    }
                    if stopped_early {
                        self.finish_early(true);
                        break;
                    }
                    if let Err(err) = scan_res {
                        if ignore_errors && depth > 0 {
                            self.finish_zero_children();
                            continue;
                        }
                        self.fail(err);
                        break;
                    }
                    if self.query.unordered_early_stop_reached() {
                        self.finish_early(!subdirs.is_empty() || !local.is_empty());
                        break;
                    }
                    match subdirs.len() {
                        0 => {
                            drop(handle);
                            self.finish_zero_children();
                        }
                        1 => {
                            let child_name = subdirs.pop().unwrap();
                            let child_res = platform::open_dir_child(&handle, &child_name);
                            // Linear chain fast-path: release parent handle immediately (0 Arc, 0 atomic ops).
                            drop(handle);
                            match child_res {
                                Ok(child_handle) => {
                                    let child_rel = if needs_rel {
                                        rel.join(std::ffi::OsString::from_wide(&child_name))
                                    } else {
                                        PathBuf::new()
                                    };
                                    current = Some(FastTask::Open {
                                        handle: child_handle,
                                        rel: child_rel,
                                        depth: depth + 1,
                                    });
                                }
                                Err(_) if ignore_errors => self.finish_zero_children(),
                                Err(e) => {
                                    self.fail(e.into());
                                    break;
                                }
                            }
                        }
                        k => {
                            // Add (k - 1) BEFORE publishing children so remaining_dirs never prematurely hits 0.
                            self.remaining_dirs.fetch_add(k - 1, AcqRel);
                            let parent = Arc::new(handle);
                            let first_name = subdirs.pop().unwrap();
                            for name_utf16 in subdirs.drain(..).rev() {
                                let child_rel = if needs_rel {
                                    rel.join(std::ffi::OsString::from_wide(&name_utf16))
                                } else {
                                    PathBuf::new()
                                };
                                local.push(FastTask::Child {
                                    parent: Arc::clone(&parent),
                                    name_utf16,
                                    rel: child_rel,
                                    depth: depth + 1,
                                });
                            }
                            let first_rel = if needs_rel {
                                rel.join(std::ffi::OsString::from_wide(&first_name))
                            } else {
                                PathBuf::new()
                            };
                            current = Some(FastTask::Child {
                                parent,
                                name_utf16: first_name,
                                rel: first_rel,
                                depth: depth + 1,
                            });
                            self.donate_and_replenish(&mut local, pool);
                        }
                    }
                }
                if !self.stop.load(Acquire) {
                    if let Err(e) = self.query.merge_directory(acc) {
                        self.fail(e);
                    }
                }
            }
        }

        let root_handle = platform::open_dir_root(&self.root)?;
        let needs_rel = self.needs_rel_path();
        let can_descend_root = self.opts.max_depth.is_none_or(|d| 1 < d);
        let mut pending = vec![FastTask::Open {
            handle: root_handle,
            rel: PathBuf::new(),
            depth: 0,
        }];
        let mut inline_acc = self.new_accumulator();
        let mut scratch_rel = PathBuf::new();
        let mut service_probed = false;
        while let Some(task) = pending.pop() {
            check_cancel(cancel)?;
            if self.unordered_early_stop_reached() {
                self.note_early_stop_skip();
                break;
            }
            let visited = self.inline_dirs.fetch_add(1, Relaxed);
            if visited >= INLINE_DIRS {
                if !service_probed && !self.opts.respect_gitignore && self.opts.spill.is_none() {
                    service_probed = true;
                    let kind = platform::storage_kind(&self.root);
                    if kind != platform::StorageKind::Network {
                        let warm_only = kind != platform::StorageKind::Hdd;
                        if let Some(result) = crate::fs::win_service::query_tree(
                            &self.root, &self.opts, warm_only, true, cancel,
                        )? {
                            return Ok(result);
                        }
                    }
                }
                if ACTIVE_DISK_WALKS.load(Relaxed) < MAX_PARALLEL_DISK_WALKS {
                    pending.push(task);
                    self.merge_directory(std::mem::take(&mut inline_acc))?;
                    let _walk_guard = DiskWalkGuard::enter();
                    let pool_threads = pool.current_num_threads().max(1);
                    let initial_len = pending.len();
                    let query = Arc::new(self);
                    let state = Arc::new(FastWalkState {
                        query: Arc::clone(&query),
                        needs_rel,
                        pool_threads,
                        remaining_dirs: AtomicUsize::new(initial_len),
                        idle_hint: AtomicUsize::new(0),
                        live_helpers_hint: AtomicUsize::new(0),
                        stop: AtomicBool::new(false),
                        mutex: Mutex::new(FastWalkInner {
                            global: pending,
                            active_workers: 0,
                            idle_workers: 0,
                            live_helpers: 0,
                            error: None,
                            done: false,
                        }),
                        cv: Condvar::new(),
                        done_cv: Condvar::new(),
                    });
                    let initial_helpers = state.target_helpers().min(initial_len.saturating_sub(1));
                    let tickets = if initial_helpers > 0 {
                        let mut inner = state.mutex.lock().unwrap();
                        inner.live_helpers = initial_helpers;
                        state.live_helpers_hint.store(initial_helpers, Relaxed);
                        (0..initial_helpers)
                            .map(|_| HelperTicket {
                                state: Arc::downgrade(&state),
                                armed: true,
                            })
                            .collect()
                    } else {
                        Vec::new()
                    };
                    if !tickets.is_empty() {
                        FastWalkState::spawn_tickets(tickets, Some(pool));
                    }
                    state.run_worker(Some(cancel), Some(pool), None);
                    let mut inner = state.mutex.lock().unwrap();
                    if cancel.load(Relaxed) && !state.stop.load(Acquire) {
                        inner.done = true;
                        inner.global.clear();
                        state.stop.store(true, Release);
                        state.cv.notify_all();
                    }
                    while inner.active_workers > 0 {
                        if cancel.load(Relaxed) && !state.stop.load(Acquire) {
                            inner.done = true;
                            inner.global.clear();
                            state.stop.store(true, Release);
                            state.cv.notify_all();
                        }
                        let (next, _) = state
                            .done_cv
                            .wait_timeout(inner, Duration::from_millis(10))
                            .unwrap();
                        inner = next;
                    }
                    // Drop any queued directory handles before returning, and drop `state`
                    // so queued Weak-backed pool closures exit immediately without pinning handles.
                    inner.global.clear();
                    let err = inner.error.take();
                    drop(inner);
                    drop(state);
                    if let Some(err) = err {
                        return Err(err);
                    }
                    return query.finish_locked(platform::DIRECTORY_BACKEND, cancel);
                }
            }
            let (handle, rel, depth) = match task {
                FastTask::Open { handle, rel, depth } => (handle, rel, depth),
                FastTask::Child {
                    parent,
                    name_utf16,
                    rel,
                    depth,
                } => {
                    let h = match platform::open_dir_child(&parent, &name_utf16) {
                        Ok(h) => h,
                        Err(_) if self.opts.ignore_errors => continue,
                        Err(e) => return Err(e.into()),
                    };
                    (h, rel, depth)
                }
            };
            let can_descend = if depth == 0 {
                can_descend_root
            } else {
                self.opts.max_depth.is_none_or(|d| depth + 1 < d)
            };
            let mut subdirs: Vec<Vec<u16>> = Vec::new();
            let mut entries_seen: usize = 0;
            let mut visit_err: Option<anyhow::Error> = None;
            let mut stopped_early = false;
            let scan_res = platform::scan_dir_handle_streaming(&handle, false, |raw| {
                entries_seen += 1;
                if entries_seen & 1023 == 0 {
                    if let Err(e) = check_cancel(cancel) {
                        visit_err = Some(e);
                        return Err(anyhow::anyhow!("__stop__"));
                    }
                }
                if self.unordered_early_stop_reached() {
                    self.note_early_stop_skip();
                    stopped_early = true;
                    return Err(anyhow::anyhow!("__stop__"));
                }
                let view = RawEntryView::from_platform(raw);
                if self.prune_raw(&rel, &mut scratch_rel, &view) {
                    return Ok(());
                }
                if let Err(e) = self.record_raw_into(
                    &mut inline_acc,
                    &rel,
                    &mut scratch_rel,
                    &view,
                    depth + 1,
                    &[],
                    || platform::dir_handle_is_empty(&handle, raw.name_utf16).map_err(Into::into),
                ) {
                    visit_err = Some(e);
                    return Err(anyhow::anyhow!("__stop__"));
                }
                if self.streaming_spill && inline_acc.spill_buf.len() >= STREAMING_SPILL_FLUSH_BYTES
                {
                    if let Err(e) = self.flush_streaming_spill(&mut inline_acc) {
                        visit_err = Some(e);
                        return Err(anyhow::anyhow!("__stop__"));
                    }
                }
                if can_descend && view.traversable() {
                    subdirs.push(raw.name_utf16.to_vec());
                }
                Ok(())
            });
            if stopped_early {
                break;
            }
            if let Some(err) = visit_err {
                return Err(err);
            }
            if let Err(err) = scan_res {
                if self.opts.ignore_errors && depth > 0 {
                    continue;
                }
                return Err(err);
            }
            if self.unordered_early_stop_reached() {
                if !subdirs.is_empty() || !pending.is_empty() {
                    self.note_early_stop_skip();
                }
                break;
            }
            if !subdirs.is_empty() {
                let parent = Arc::new(handle);
                for name_utf16 in subdirs.into_iter().rev() {
                    let child_rel = if needs_rel {
                        rel.join(std::ffi::OsString::from_wide(&name_utf16))
                    } else {
                        PathBuf::new()
                    };
                    pending.push(FastTask::Child {
                        parent: Arc::clone(&parent),
                        name_utf16,
                        rel: child_rel,
                        depth: depth + 1,
                    });
                }
            }
        }
        self.merge_directory(inline_acc)?;
        self.finish_with_cancel(platform::DIRECTORY_BACKEND, cancel)
    }
}
