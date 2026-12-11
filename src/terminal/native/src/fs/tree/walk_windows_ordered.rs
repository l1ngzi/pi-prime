use super::super::check_cancel;
use super::super::platform::{self};
use anyhow::Result;
use std::collections::BinaryHeap;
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
    pub(super) fn walk_windows_ordered(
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

        enum OrderedTask {
            Open {
                handle: platform::DirHandle,
                rel: PathBuf,
                depth: usize,
                order: Vec<usize>,
            },
            Child {
                parent: Arc<platform::DirHandle>,
                name_utf16: Vec<u16>,
                rel: PathBuf,
                depth: usize,
                order: Vec<usize>,
            },
        }
        impl OrderedTask {
            fn order(&self) -> &[usize] {
                match self {
                    Self::Open { order, .. } | Self::Child { order, .. } => order,
                }
            }
        }
        struct OrderedWalkInner {
            global: Vec<OrderedTask>,
            active_workers: usize,
            idle_workers: usize,
            live_helpers: usize,
            error: Option<anyhow::Error>,
            done: bool,
        }
        struct OrderedWalkState {
            query: Arc<Query>,
            pool_threads: usize,
            remaining_dirs: AtomicUsize,
            idle_hint: AtomicUsize,
            live_helpers_hint: AtomicUsize,
            stop: AtomicBool,
            cutoff_k: Option<usize>,
            cutoff_active: AtomicBool,
            cutoff_heap: Mutex<BinaryHeap<Vec<usize>>>,
            mutex: Mutex<OrderedWalkInner>,
            cv: Condvar,
            done_cv: Condvar,
        }
        struct HelperTicket {
            state: Weak<OrderedWalkState>,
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
        impl OrderedWalkState {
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
            fn is_pruned(&self, order: &[usize]) -> bool {
                if !self.cutoff_active.load(Acquire) {
                    return false;
                }
                let heap = self.cutoff_heap.lock().unwrap();
                heap.peek().is_some_and(|w| order > w.as_slice())
            }
            fn cutoff_snapshot(&self) -> Option<Vec<usize>> {
                if !self.cutoff_active.load(Acquire) {
                    return None;
                }
                self.cutoff_heap.lock().unwrap().peek().cloned()
            }
            fn record_committed_orders(&self, orders: &[Vec<usize>]) {
                let Some(k) = self.cutoff_k else {
                    return;
                };
                if orders.is_empty() {
                    return;
                }
                let mut heap = self.cutoff_heap.lock().unwrap();
                for order in orders {
                    if heap.len() < k {
                        heap.push(order.clone());
                        if heap.len() == k {
                            self.cutoff_active.store(true, Release);
                        }
                    } else if heap.peek().is_some_and(|w| order.as_slice() < w.as_slice()) {
                        *heap.peek_mut().unwrap() = order.clone();
                    }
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
                if !inner.done && inner.error.is_none() {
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
            fn finish_zero_children(&self) {
                if self.remaining_dirs.fetch_sub(1, AcqRel) == 1 {
                    let mut inner = self.mutex.lock().unwrap();
                    inner.done = true;
                    self.cv.notify_all();
                }
            }
            fn donate_and_replenish(
                self: &Arc<Self>,
                local: &mut Vec<OrderedTask>,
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
                    state: &'a OrderedWalkState,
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
                let mut local: Vec<OrderedTask> = Vec::with_capacity(64);
                let mut acc = self.query.new_accumulator();
                let mut scratch_rel = PathBuf::new();
                let mut scratch_name = String::with_capacity(128);
                let mut dir_matches: Vec<MatchedRaw> = Vec::new();
                let mut dir_subdirs: Vec<(Vec<u16>, usize)> = Vec::new();
                let mut committed_orders: Vec<Vec<usize>> = Vec::new();
                let mut current: Option<OrderedTask> = None;
                let ignore_errors = self.query.opts.ignore_errors;
                let max_depth = self.query.opts.max_depth;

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

                    if self.is_pruned(task.order()) {
                        self.query.mark_early_stopped();
                        drop(task);
                        self.finish_zero_children();
                        continue;
                    }

                    let (handle, rel, depth, order) = match task {
                        OrderedTask::Open {
                            handle,
                            rel,
                            depth,
                            order,
                        } => (handle, rel, depth, order),
                        OrderedTask::Child {
                            parent,
                            name_utf16,
                            rel,
                            depth,
                            order,
                        } => {
                            if self.stop.load(Relaxed) {
                                break;
                            }
                            let res = platform::open_dir_child(&parent, &name_utf16);
                            drop(parent);
                            match res {
                                Ok(h) => (h, rel, depth, order),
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
                    dir_matches.clear();
                    dir_subdirs.clear();
                    let mut entries_seen: usize = 0;
                    let mut visit_err: Option<anyhow::Error> = None;
                    let mut stopped_by_peer = false;
                    let scan_res = platform::scan_dir_handle_streaming(&handle, false, |raw| {
                        let raw_index = entries_seen;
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
                        let view = RawEntryView::from_platform(raw);
                        if self.query.prune_raw(&rel, &mut scratch_rel, &view) {
                            return Ok(());
                        }
                        match self.query.match_raw_pure(
                            &rel,
                            &mut scratch_rel,
                            &mut scratch_name,
                            &view,
                            depth + 1,
                        ) {
                            Ok(Some(m)) => dir_matches.push(m),
                            Ok(None) => {}
                            Err(e) => {
                                visit_err = Some(e);
                                return Err(anyhow::anyhow!("__stop__"));
                            }
                        }
                        if can_descend && view.traversable() {
                            dir_subdirs.push((raw.name_utf16.to_vec(), raw_index));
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
                    if let Err(err) = scan_res {
                        if ignore_errors && depth > 0 {
                            self.finish_zero_children();
                            continue;
                        }
                        self.fail(err);
                        break;
                    }
                    // Commit this directory atomically only after all pages succeeded.
                    if dir_matches.len() > 1 {
                        let mut keys = Vec::with_capacity(dir_matches.len());
                        for (idx, m) in dir_matches.iter().enumerate() {
                            if idx & 1023 == 0 {
                                if self.stop.load(Relaxed) {
                                    break 'outer;
                                }
                                if cancel.is_some_and(|c| c.load(Relaxed)) {
                                    self.cancel_walk();
                                    break 'outer;
                                }
                            }
                            keys.push((!m.is_dir, platform::ps_sort_key(&m.name)));
                        }
                        let mut order_idx: Vec<usize> = (0..dir_matches.len()).collect();
                        order_idx.sort_by(|&a, &b| keys[a].cmp(&keys[b]));
                        if self.stop.load(Relaxed) {
                            break 'outer;
                        }
                        if cancel.is_some_and(|c| c.load(Relaxed)) {
                            self.cancel_walk();
                            break 'outer;
                        }
                        let mut slots: Vec<Option<MatchedRaw>> =
                            dir_matches.drain(..).map(Some).collect();
                        committed_orders.clear();
                        let mut entry_order = Vec::with_capacity(order.len() + 2);
                        for (display_idx, i) in order_idx.into_iter().enumerate() {
                            if display_idx & 1023 == 0 {
                                if self.stop.load(Relaxed) {
                                    break 'outer;
                                }
                                if cancel.is_some_and(|c| c.load(Relaxed)) {
                                    self.cancel_walk();
                                    break 'outer;
                                }
                            }
                            let m = slots[i].take().unwrap();
                            entry_order.clear();
                            entry_order.extend_from_slice(&order);
                            entry_order.push(0);
                            entry_order.push(display_idx);
                            if let Err(e) =
                                self.query.record_matched_into(&mut acc, m, &entry_order)
                            {
                                self.fail(e);
                                break 'outer;
                            }
                            if self.cutoff_k.is_some() {
                                committed_orders.push(entry_order.clone());
                            }
                        }
                    } else if let Some(m) = dir_matches.pop() {
                        committed_orders.clear();
                        let mut entry_order = Vec::with_capacity(order.len() + 2);
                        entry_order.extend_from_slice(&order);
                        entry_order.push(0);
                        entry_order.push(0);
                        if let Err(e) = self.query.record_matched_into(&mut acc, m, &entry_order) {
                            self.fail(e);
                            break 'outer;
                        }
                        if self.cutoff_k.is_some() {
                            committed_orders.push(entry_order);
                        }
                    } else {
                        committed_orders.clear();
                    }
                    if !committed_orders.is_empty() {
                        self.record_committed_orders(&committed_orders);
                    }
                    if !dir_subdirs.is_empty()
                        && let Some(w) = self.cutoff_snapshot()
                    {
                        let before_len = dir_subdirs.len();
                        let mut probe = Vec::with_capacity(order.len() + 2);
                        dir_subdirs.retain(|(_, raw_index)| {
                            probe.clear();
                            probe.extend_from_slice(&order);
                            probe.push(1);
                            probe.push(*raw_index);
                            probe.as_slice() <= w.as_slice()
                        });
                        if dir_subdirs.len() < before_len {
                            self.query.mark_early_stopped();
                        }
                    }
                    match dir_subdirs.len() {
                        0 => {
                            drop(handle);
                            self.finish_zero_children();
                        }
                        1 => {
                            let (child_name, raw_index) = dir_subdirs.pop().unwrap();
                            let child_res = platform::open_dir_child(&handle, &child_name);
                            drop(handle);
                            match child_res {
                                Ok(child_handle) => {
                                    let child_rel =
                                        rel.join(std::ffi::OsString::from_wide(&child_name));
                                    let mut child_order = Vec::with_capacity(order.len() + 2);
                                    child_order.extend_from_slice(&order);
                                    child_order.push(1);
                                    child_order.push(raw_index);
                                    current = Some(OrderedTask::Open {
                                        handle: child_handle,
                                        rel: child_rel,
                                        depth: depth + 1,
                                        order: child_order,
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
                            self.remaining_dirs.fetch_add(k - 1, AcqRel);
                            let parent = Arc::new(handle);
                            // Keep earliest sibling for `current` so DFS plunges into low-order branches first.
                            let (first_name, first_raw_index) = dir_subdirs.remove(0);
                            for (name_utf16, raw_index) in dir_subdirs.drain(..).rev() {
                                let child_rel =
                                    rel.join(std::ffi::OsString::from_wide(&name_utf16));
                                let mut child_order = Vec::with_capacity(order.len() + 2);
                                child_order.extend_from_slice(&order);
                                child_order.push(1);
                                child_order.push(raw_index);
                                local.push(OrderedTask::Child {
                                    parent: Arc::clone(&parent),
                                    name_utf16,
                                    rel: child_rel,
                                    depth: depth + 1,
                                    order: child_order,
                                });
                            }
                            let first_rel = rel.join(std::ffi::OsString::from_wide(&first_name));
                            let mut first_order = Vec::with_capacity(order.len() + 2);
                            first_order.extend_from_slice(&order);
                            first_order.push(1);
                            first_order.push(first_raw_index);
                            current = Some(OrderedTask::Child {
                                parent,
                                name_utf16: first_name,
                                rel: first_rel,
                                depth: depth + 1,
                                order: first_order,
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

        let early_stop_k = self.early_stop_limit();
        let root_matched = self.matched_count();
        if early_stop_k.is_some_and(|k| root_matched >= k) {
            self.mark_early_stopped();
            return self.finish_with_cancel(platform::DIRECTORY_BACKEND, cancel);
        }
        let cutoff_k = if self.opts.ignore_errors {
            early_stop_k
        } else {
            None
        };
        let mut inline_orders: Vec<Vec<usize>> = Vec::new();
        if cutoff_k.is_some() && root_matched > 0 {
            inline_orders.push(Vec::new());
        }

        let root_handle = platform::open_dir_root(&self.root)?;
        let can_descend_root = self.opts.max_depth.is_none_or(|d| 1 < d);
        let mut pending = vec![OrderedTask::Open {
            handle: root_handle,
            rel: PathBuf::new(),
            depth: 0,
            order: Vec::new(),
        }];
        let mut inline_acc = self.new_accumulator();
        let mut scratch_rel = PathBuf::new();
        let mut scratch_name = String::with_capacity(128);
        let mut dir_matches: Vec<MatchedRaw> = Vec::new();
        let mut dir_subdirs: Vec<(Vec<u16>, usize)> = Vec::new();
        let mut service_probed = false;

        while let Some(task) = pending.pop() {
            check_cancel(cancel)?;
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
                    let mut initial_heap = BinaryHeap::new();
                    let mut active = false;
                    if let Some(k) = cutoff_k {
                        for o in inline_orders {
                            if initial_heap.len() < k {
                                initial_heap.push(o);
                            } else if initial_heap
                                .peek()
                                .is_some_and(|w| o.as_slice() < w.as_slice())
                            {
                                *initial_heap.peek_mut().unwrap() = o;
                            }
                        }
                        active = initial_heap.len() == k;
                    }
                    let query = Arc::new(self);
                    let state = Arc::new(OrderedWalkState {
                        query: Arc::clone(&query),
                        pool_threads,
                        remaining_dirs: AtomicUsize::new(initial_len),
                        idle_hint: AtomicUsize::new(0),
                        live_helpers_hint: AtomicUsize::new(0),
                        stop: AtomicBool::new(false),
                        cutoff_k,
                        cutoff_active: AtomicBool::new(active),
                        cutoff_heap: Mutex::new(initial_heap),
                        mutex: Mutex::new(OrderedWalkInner {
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
                        OrderedWalkState::spawn_tickets(tickets, Some(pool));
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

            let (handle, rel, depth, order) = match task {
                OrderedTask::Open {
                    handle,
                    rel,
                    depth,
                    order,
                } => (handle, rel, depth, order),
                OrderedTask::Child {
                    parent,
                    name_utf16,
                    rel,
                    depth,
                    order,
                } => {
                    let h = match platform::open_dir_child(&parent, &name_utf16) {
                        Ok(h) => h,
                        Err(_) if self.opts.ignore_errors => continue,
                        Err(e) => return Err(e.into()),
                    };
                    (h, rel, depth, order)
                }
            };
            let can_descend = if depth == 0 {
                can_descend_root
            } else {
                self.opts.max_depth.is_none_or(|d| depth + 1 < d)
            };
            dir_matches.clear();
            dir_subdirs.clear();
            let mut entries_seen: usize = 0;
            let mut visit_err: Option<anyhow::Error> = None;
            let scan_res = platform::scan_dir_handle_streaming(&handle, false, |raw| {
                let raw_index = entries_seen;
                entries_seen += 1;
                if entries_seen & 1023 == 0 {
                    if let Err(e) = check_cancel(cancel) {
                        visit_err = Some(e);
                        return Err(anyhow::anyhow!("__stop__"));
                    }
                }
                let view = RawEntryView::from_platform(raw);
                if self.prune_raw(&rel, &mut scratch_rel, &view) {
                    return Ok(());
                }
                match self.match_raw_pure(
                    &rel,
                    &mut scratch_rel,
                    &mut scratch_name,
                    &view,
                    depth + 1,
                ) {
                    Ok(Some(m)) => dir_matches.push(m),
                    Ok(None) => {}
                    Err(e) => {
                        visit_err = Some(e);
                        return Err(anyhow::anyhow!("__stop__"));
                    }
                }
                if can_descend && view.traversable() {
                    dir_subdirs.push((raw.name_utf16.to_vec(), raw_index));
                }
                Ok(())
            });
            if let Some(err) = visit_err {
                return Err(err);
            }
            if let Err(err) = scan_res {
                if self.opts.ignore_errors && depth > 0 {
                    continue;
                }
                return Err(err);
            }
            if dir_matches.len() > 1 {
                let mut keys = Vec::with_capacity(dir_matches.len());
                for (idx, m) in dir_matches.iter().enumerate() {
                    if idx & 1023 == 0 {
                        check_cancel(cancel)?;
                    }
                    keys.push((!m.is_dir, platform::ps_sort_key(&m.name)));
                }
                let mut order_idx: Vec<usize> = (0..dir_matches.len()).collect();
                order_idx.sort_by(|&a, &b| keys[a].cmp(&keys[b]));
                check_cancel(cancel)?;
                let dir_total = order_idx.len();
                let mut slots: Vec<Option<MatchedRaw>> = dir_matches.drain(..).map(Some).collect();
                let mut entry_order = Vec::with_capacity(order.len() + 2);
                for (display_idx, i) in order_idx.into_iter().enumerate() {
                    if display_idx & 1023 == 0 {
                        check_cancel(cancel)?;
                    }
                    let m = slots[i].take().unwrap();
                    entry_order.clear();
                    entry_order.extend_from_slice(&order);
                    entry_order.push(0);
                    entry_order.push(display_idx);
                    self.record_matched_into(&mut inline_acc, m, &entry_order)?;
                    if cutoff_k.is_some() {
                        inline_orders.push(entry_order.clone());
                    }
                    if early_stop_k.is_some_and(|k| root_matched + inline_acc.count as usize >= k) {
                        if display_idx + 1 < dir_total
                            || !dir_subdirs.is_empty()
                            || !pending.is_empty()
                        {
                            self.mark_early_stopped();
                        }
                        self.merge_directory(inline_acc)?;
                        return self.finish_with_cancel(platform::DIRECTORY_BACKEND, cancel);
                    }
                }
            } else if let Some(m) = dir_matches.pop() {
                let mut entry_order = Vec::with_capacity(order.len() + 2);
                entry_order.extend_from_slice(&order);
                entry_order.push(0);
                entry_order.push(0);
                self.record_matched_into(&mut inline_acc, m, &entry_order)?;
                if cutoff_k.is_some() {
                    inline_orders.push(entry_order);
                }
                if early_stop_k.is_some_and(|k| root_matched + inline_acc.count as usize >= k) {
                    if !dir_subdirs.is_empty() || !pending.is_empty() {
                        self.mark_early_stopped();
                    }
                    self.merge_directory(inline_acc)?;
                    return self.finish_with_cancel(platform::DIRECTORY_BACKEND, cancel);
                }
            }
            match dir_subdirs.len() {
                0 => {}
                1 => {
                    let (name_utf16, raw_index) = dir_subdirs.pop().unwrap();
                    let child_res = platform::open_dir_child(&handle, &name_utf16);
                    drop(handle);
                    match child_res {
                        Ok(child_handle) => {
                            let child_rel = rel.join(std::ffi::OsString::from_wide(&name_utf16));
                            let mut child_order = Vec::with_capacity(order.len() + 2);
                            child_order.extend_from_slice(&order);
                            child_order.push(1);
                            child_order.push(raw_index);
                            pending.push(OrderedTask::Open {
                                handle: child_handle,
                                rel: child_rel,
                                depth: depth + 1,
                                order: child_order,
                            });
                        }
                        Err(_) if self.opts.ignore_errors => {}
                        Err(e) => return Err(e.into()),
                    }
                }
                _ => {
                    let parent = Arc::new(handle);
                    for (name_utf16, raw_index) in dir_subdirs.drain(..).rev() {
                        let child_rel = rel.join(std::ffi::OsString::from_wide(&name_utf16));
                        let mut child_order = Vec::with_capacity(order.len() + 2);
                        child_order.extend_from_slice(&order);
                        child_order.push(1);
                        child_order.push(raw_index);
                        pending.push(OrderedTask::Child {
                            parent: Arc::clone(&parent),
                            name_utf16,
                            rel: child_rel,
                            depth: depth + 1,
                            order: child_order,
                        });
                    }
                }
            }
        }
        self.merge_directory(inline_acc)?;
        self.finish_with_cancel(platform::DIRECTORY_BACKEND, cancel)
    }
}
