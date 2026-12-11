use super::super::check_cancel;
use super::super::platform;
use anyhow::Result;
use std::collections::BinaryHeap;
use std::ops::ControlFlow;
use std::os::windows::ffi::OsStringExt;
use std::path::{Path, PathBuf};
use std::sync::{
    Arc, Mutex,
    atomic::{
        AtomicBool,
        Ordering::{Acquire, Relaxed, Release},
    },
};

use super::accumulator::*;
use super::query::Query;
use super::types::*;
use super::win_pool::{WinStepCtx, WinWalkPool, WinWalkStrategy};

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

enum OrderedScanStop {
    PeerStopped,
    Failed(anyhow::Error),
}

struct OrderedScratch {
    acc: Accumulator,
    scratch_rel: PathBuf,
    scratch_name: String,
    dir_matches: Vec<MatchedRaw>,
    dir_subdirs: Vec<(Vec<u16>, usize)>,
    committed_orders: Vec<Vec<usize>>,
}

struct OrderedStrategy {
    cutoff_k: Option<usize>,
    cutoff_active: AtomicBool,
    cutoff_heap: Mutex<BinaryHeap<Vec<usize>>>,
}

impl OrderedStrategy {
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
}

fn child_order(parent_order: &[usize], tag: usize, idx: usize) -> Vec<usize> {
    let mut out = Vec::with_capacity(parent_order.len() + 2);
    out.extend_from_slice(parent_order);
    out.push(tag);
    out.push(idx);
    out
}

fn scan_ordered_dir(
    query: &Query,
    handle: &platform::DirHandle,
    rel: &Path,
    (depth, can_descend): (usize, bool),
    scratch: &mut OrderedScratch,
    peer_stop: Option<&AtomicBool>,
    cancel: Option<&AtomicBool>,
) -> std::io::Result<ControlFlow<OrderedScanStop>> {
    let OrderedScratch {
        scratch_rel,
        scratch_name,
        dir_matches,
        dir_subdirs,
        ..
    } = scratch;
    dir_matches.clear();
    dir_subdirs.clear();
    let mut entries_seen: usize = 0;
    platform::scan_dir_handle_streaming(handle, false, |raw| {
        let raw_index = entries_seen;
        entries_seen += 1;
        if entries_seen & 1023 == 0 {
            if peer_stop.is_some_and(|s| s.load(Relaxed)) {
                return ControlFlow::Break(OrderedScanStop::PeerStopped);
            }
            if cancel.is_some_and(|c| c.load(Relaxed)) {
                return ControlFlow::Break(OrderedScanStop::Failed(anyhow::anyhow!(
                    "Operation aborted"
                )));
            }
        }
        let view = RawEntryView::from_platform(raw);
        if query.prune_raw(rel, scratch_rel, &view) {
            return ControlFlow::Continue(());
        }
        match query.match_raw_pure(rel, scratch_rel, scratch_name, &view, depth + 1) {
            Ok(Some(m)) => dir_matches.push(m),
            Ok(None) => {}
            Err(e) => return ControlFlow::Break(OrderedScanStop::Failed(e)),
        }
        if can_descend && view.traversable() {
            dir_subdirs.push((raw.name_utf16.to_vec(), raw_index));
        }
        ControlFlow::Continue(())
    })
}

fn sort_ps_display_order(
    matches: &[MatchedRaw],
    peer_stop: Option<&AtomicBool>,
    cancel: Option<&AtomicBool>,
) -> Result<Option<Vec<usize>>> {
    let mut keys = Vec::with_capacity(matches.len());
    for (idx, m) in matches.iter().enumerate() {
        if idx & 1023 == 0 {
            if peer_stop.is_some_and(|s| s.load(Relaxed)) {
                return Ok(None);
            }
            if let Some(c) = cancel {
                check_cancel(c)?;
            }
        }
        keys.push((!m.is_dir, platform::ps_sort_key(&m.name)));
    }
    let mut order_idx: Vec<usize> = (0..matches.len()).collect();
    order_idx.sort_by(|&a, &b| keys[a].cmp(&keys[b]));
    if peer_stop.is_some_and(|s| s.load(Relaxed)) {
        return Ok(None);
    }
    if let Some(c) = cancel {
        check_cancel(c)?;
    }
    Ok(Some(order_idx))
}

impl WinWalkStrategy for OrderedStrategy {
    type Task = OrderedTask;
    type Scratch = OrderedScratch;

    fn new_scratch(&self, query: &Query) -> Self::Scratch {
        OrderedScratch {
            acc: query.new_accumulator(),
            scratch_rel: PathBuf::new(),
            scratch_name: String::with_capacity(128),
            dir_matches: Vec::new(),
            dir_subdirs: Vec::new(),
            committed_orders: Vec::new(),
        }
    }

    fn step(&self, task: Self::Task, ctx: WinStepCtx<'_, Self>) -> bool {
        let WinStepCtx {
            pool,
            scratch,
            current,
            local,
            cancel,
            rayon_pool,
        } = ctx;
        if self.is_pruned(task.order()) {
            pool.query.mark_early_stopped();
            drop(task);
            pool.finish_zero_children();
            return true;
        }

        let ignore_errors = pool.query.opts.ignore_errors;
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
                if pool.stop.load(Relaxed) {
                    return false;
                }
                let res = platform::open_dir_child(&parent, &name_utf16);
                drop(parent);
                match res {
                    Ok(h) => (h, rel, depth, order),
                    Err(_) if ignore_errors => {
                        pool.finish_zero_children();
                        return true;
                    }
                    Err(e) => {
                        pool.fail(e.into());
                        return false;
                    }
                }
            }
        };

        let can_descend = pool.query.opts.max_depth.is_none_or(|d| depth + 1 < d);
        match scan_ordered_dir(
            &pool.query,
            &handle,
            &rel,
            (depth, can_descend),
            scratch,
            Some(&pool.stop),
            cancel,
        ) {
            Ok(ControlFlow::Continue(())) => {}
            Ok(ControlFlow::Break(OrderedScanStop::PeerStopped)) => return false,
            Ok(ControlFlow::Break(OrderedScanStop::Failed(err))) => {
                pool.fail(err);
                return false;
            }
            Err(_) if ignore_errors && depth > 0 => {
                pool.finish_zero_children();
                return true;
            }
            Err(err) => {
                pool.fail(err.into());
                return false;
            }
        }

        // Commit this directory atomically only after all pages succeeded.
        scratch.committed_orders.clear();
        if scratch.dir_matches.len() > 1 {
            let order_idx =
                match sort_ps_display_order(&scratch.dir_matches, Some(&pool.stop), cancel) {
                    Ok(Some(idx)) => idx,
                    Ok(None) => return false,
                    Err(_) => {
                        pool.cancel_walk();
                        return false;
                    }
                };
            let mut slots: Vec<Option<MatchedRaw>> =
                scratch.dir_matches.drain(..).map(Some).collect();
            let mut entry_order = Vec::with_capacity(order.len() + 2);
            for (display_idx, i) in order_idx.into_iter().enumerate() {
                if display_idx & 1023 == 0 {
                    if pool.stop.load(Relaxed) {
                        return false;
                    }
                    if cancel.is_some_and(|c| c.load(Relaxed)) {
                        pool.cancel_walk();
                        return false;
                    }
                }
                let m = slots[i].take().unwrap();
                entry_order.clear();
                entry_order.extend_from_slice(&order);
                entry_order.push(0);
                entry_order.push(display_idx);
                if let Err(e) = pool
                    .query
                    .record_matched_into(&mut scratch.acc, m, &entry_order)
                {
                    pool.fail(e);
                    return false;
                }
                if self.cutoff_k.is_some() {
                    scratch.committed_orders.push(entry_order.clone());
                }
            }
        } else if let Some(m) = scratch.dir_matches.pop() {
            let entry_order = child_order(&order, 0, 0);
            if let Err(e) = pool
                .query
                .record_matched_into(&mut scratch.acc, m, &entry_order)
            {
                pool.fail(e);
                return false;
            }
            if self.cutoff_k.is_some() {
                scratch.committed_orders.push(entry_order);
            }
        }

        if !scratch.committed_orders.is_empty() {
            self.record_committed_orders(&scratch.committed_orders);
        }
        if !scratch.dir_subdirs.is_empty()
            && let Some(w) = self.cutoff_snapshot()
        {
            let before_len = scratch.dir_subdirs.len();
            let mut probe = Vec::with_capacity(order.len() + 2);
            scratch.dir_subdirs.retain(|(_, raw_index)| {
                probe.clear();
                probe.extend_from_slice(&order);
                probe.push(1);
                probe.push(*raw_index);
                probe.as_slice() <= w.as_slice()
            });
            if scratch.dir_subdirs.len() < before_len {
                pool.query.mark_early_stopped();
            }
        }

        if pool.stop.load(Relaxed) {
            return false;
        }

        match scratch.dir_subdirs.len() {
            0 => {
                drop(handle);
                pool.finish_zero_children();
            }
            1 => {
                let (child_name, raw_index) = scratch.dir_subdirs.pop().unwrap();
                let child_res = platform::open_dir_child(&handle, &child_name);
                drop(handle);
                match child_res {
                    Ok(child_handle) => {
                        *current = Some(OrderedTask::Open {
                            handle: child_handle,
                            rel: rel.join(std::ffi::OsString::from_wide(&child_name)),
                            depth: depth + 1,
                            order: child_order(&order, 1, raw_index),
                        });
                    }
                    Err(_) if ignore_errors => pool.finish_zero_children(),
                    Err(e) => {
                        pool.fail(e.into());
                        return false;
                    }
                }
            }
            k => {
                pool.add_children(k - 1);
                let parent = Arc::new(handle);
                // Keep earliest sibling for `current` so DFS plunges into low-order branches first.
                let (first_name, first_raw_index) = scratch.dir_subdirs.remove(0);
                for (name_utf16, raw_index) in scratch.dir_subdirs.drain(..).rev() {
                    local.push(OrderedTask::Child {
                        parent: Arc::clone(&parent),
                        rel: rel.join(std::ffi::OsString::from_wide(&name_utf16)),
                        name_utf16,
                        depth: depth + 1,
                        order: child_order(&order, 1, raw_index),
                    });
                }
                *current = Some(OrderedTask::Child {
                    parent,
                    rel: rel.join(std::ffi::OsString::from_wide(&first_name)),
                    name_utf16: first_name,
                    depth: depth + 1,
                    order: child_order(&order, 1, first_raw_index),
                });
                pool.donate_and_replenish(local, rayon_pool);
            }
        }
        true
    }

    fn finish_scratch(&self, query: &Query, scratch: Self::Scratch) -> Result<()> {
        query.merge_directory(scratch.acc)
    }
}

impl Query {
    pub(super) fn walk_windows_ordered(
        self,
        cancel: &AtomicBool,
        pool: &rayon::ThreadPool,
    ) -> Result<TreeQueryResult> {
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
        let mut pending = vec![OrderedTask::Open {
            handle: root_handle,
            rel: PathBuf::new(),
            depth: 0,
            order: Vec::new(),
        }];
        let mut inline_scratch = OrderedScratch {
            acc: self.new_accumulator(),
            scratch_rel: PathBuf::new(),
            scratch_name: String::with_capacity(128),
            dir_matches: Vec::new(),
            dir_subdirs: Vec::new(),
            committed_orders: Vec::new(),
        };
        let mut service_probed = false;

        while let Some(task) = pending.pop() {
            check_cancel(cancel)?;
            let visited = self.inline_dirs.fetch_add(1, Relaxed);
            if visited >= INLINE_DIRS {
                if let Some(result) = self.try_service_query(&mut service_probed, cancel)? {
                    return Ok(result);
                }
                if ACTIVE_DISK_WALKS.load(Relaxed) < MAX_PARALLEL_DISK_WALKS {
                    pending.push(task);
                    self.merge_directory(std::mem::take(&mut inline_scratch.acc))?;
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
                    return WinWalkPool::execute(
                        self,
                        pending,
                        OrderedStrategy {
                            cutoff_k,
                            cutoff_active: AtomicBool::new(active),
                            cutoff_heap: Mutex::new(initial_heap),
                        },
                        cancel,
                        pool,
                    );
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
                } => match platform::open_dir_child(&parent, &name_utf16) {
                    Ok(h) => (h, rel, depth, order),
                    Err(_) if self.opts.ignore_errors => continue,
                    Err(e) => return Err(e.into()),
                },
            };
            let can_descend = self.opts.max_depth.is_none_or(|d| depth + 1 < d);
            match scan_ordered_dir(
                &self,
                &handle,
                &rel,
                (depth, can_descend),
                &mut inline_scratch,
                None,
                Some(cancel),
            ) {
                Ok(ControlFlow::Continue(())) => {}
                Ok(ControlFlow::Break(OrderedScanStop::PeerStopped)) => unreachable!(),
                Ok(ControlFlow::Break(OrderedScanStop::Failed(err))) => return Err(err),
                Err(_) if self.opts.ignore_errors && depth > 0 => continue,
                Err(err) => return Err(err.into()),
            }

            if inline_scratch.dir_matches.len() > 1 {
                let order_idx =
                    sort_ps_display_order(&inline_scratch.dir_matches, None, Some(cancel))?
                        .unwrap();
                let dir_total = order_idx.len();
                let mut slots: Vec<Option<MatchedRaw>> =
                    inline_scratch.dir_matches.drain(..).map(Some).collect();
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
                    self.record_matched_into(&mut inline_scratch.acc, m, &entry_order)?;
                    if cutoff_k.is_some() {
                        inline_orders.push(entry_order.clone());
                    }
                    if early_stop_k
                        .is_some_and(|k| root_matched + inline_scratch.acc.count as usize >= k)
                    {
                        if display_idx + 1 < dir_total
                            || !inline_scratch.dir_subdirs.is_empty()
                            || !pending.is_empty()
                        {
                            self.mark_early_stopped();
                        }
                        self.merge_directory(inline_scratch.acc)?;
                        return self.finish_with_cancel(platform::DIRECTORY_BACKEND, cancel);
                    }
                }
            } else if let Some(m) = inline_scratch.dir_matches.pop() {
                let entry_order = child_order(&order, 0, 0);
                self.record_matched_into(&mut inline_scratch.acc, m, &entry_order)?;
                if cutoff_k.is_some() {
                    inline_orders.push(entry_order);
                }
                if early_stop_k
                    .is_some_and(|k| root_matched + inline_scratch.acc.count as usize >= k)
                {
                    if !inline_scratch.dir_subdirs.is_empty() || !pending.is_empty() {
                        self.mark_early_stopped();
                    }
                    self.merge_directory(inline_scratch.acc)?;
                    return self.finish_with_cancel(platform::DIRECTORY_BACKEND, cancel);
                }
            }

            if !inline_scratch.dir_subdirs.is_empty() {
                let parent = Arc::new(handle);
                for (name_utf16, raw_index) in inline_scratch.dir_subdirs.drain(..).rev() {
                    pending.push(OrderedTask::Child {
                        parent: Arc::clone(&parent),
                        rel: rel.join(std::ffi::OsString::from_wide(&name_utf16)),
                        name_utf16,
                        depth: depth + 1,
                        order: child_order(&order, 1, raw_index),
                    });
                }
            }
        }
        self.merge_directory(inline_scratch.acc)?;
        self.finish_with_cancel(platform::DIRECTORY_BACKEND, cancel)
    }
}
