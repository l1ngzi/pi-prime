use super::super::check_cancel;
use super::super::platform;
use anyhow::Result;
use std::ops::ControlFlow;
use std::os::windows::ffi::OsStringExt;
use std::path::{Path, PathBuf};
use std::sync::{
    Arc,
    atomic::{
        AtomicBool,
        Ordering::{Acquire, Relaxed},
    },
};

use super::accumulator::*;
use super::query::Query;
use super::types::*;
use super::win_pool::{WinStepCtx, WinWalkPool, WinWalkStrategy};

pub(super) enum FastTask {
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

enum FastScanStop {
    PeerStopped,
    EarlyStop,
    Failed(anyhow::Error),
}

pub(super) struct FastScratch {
    acc: Accumulator,
    scratch_rel: PathBuf,
    subdirs: Vec<Vec<u16>>,
}

#[cfg(test)]
pub(super) enum FastHookPhase<'a> {
    BeforeOpen(&'a FastTask),
    AfterScan(&'a [Vec<u16>]),
}

#[cfg(test)]
pub(super) type FastStepHook =
    Arc<dyn Fn(FastHookPhase<'_>, &WinWalkPool<FastStrategy>) + Send + Sync>;

pub(super) struct FastStrategy {
    pub(super) needs_rel: bool,
    #[cfg(test)]
    pub(super) step_hook: Option<FastStepHook>,
}

fn child_rel_path(needs_rel: bool, parent_rel: &Path, name_utf16: &[u16]) -> PathBuf {
    if needs_rel {
        parent_rel.join(std::ffi::OsString::from_wide(name_utf16))
    } else {
        PathBuf::new()
    }
}

fn scan_fast_dir(
    query: &Query,
    handle: &platform::DirHandle,
    rel: &Path,
    (depth, can_descend): (usize, bool),
    scratch: &mut FastScratch,
    peer_stop: Option<&AtomicBool>,
    cancel: Option<&AtomicBool>,
) -> std::io::Result<ControlFlow<FastScanStop>> {
    let FastScratch {
        acc,
        scratch_rel,
        subdirs,
    } = scratch;
    subdirs.clear();
    let mut entries_seen: usize = 0;
    platform::scan_dir_handle_streaming(handle, false, |raw| {
        entries_seen += 1;
        if entries_seen & 1023 == 0 {
            if peer_stop.is_some_and(|s| s.load(Acquire)) {
                return ControlFlow::Break(FastScanStop::PeerStopped);
            }
            if cancel.is_some_and(|c| c.load(Relaxed)) {
                return ControlFlow::Break(FastScanStop::Failed(anyhow::anyhow!(
                    "Operation aborted"
                )));
            }
        }
        if query.unordered_early_stop_reached() {
            query.mark_early_stopped();
            return ControlFlow::Break(FastScanStop::EarlyStop);
        }
        let view = RawEntryView::from_platform(raw);
        if query.prune_raw(rel, scratch_rel, &view) {
            return ControlFlow::Continue(());
        }
        if let Err(e) =
            query.record_raw_into(acc, rel, scratch_rel, &view, (depth + 1, &[]), || {
                platform::dir_handle_is_empty(handle, raw.name_utf16).map_err(Into::into)
            })
        {
            return ControlFlow::Break(FastScanStop::Failed(e));
        }
        if query.streaming_spill
            && acc.spill_buf.len() >= STREAMING_SPILL_FLUSH_BYTES
            && let Err(e) = query.flush_streaming_spill(acc)
        {
            return ControlFlow::Break(FastScanStop::Failed(e));
        }
        if can_descend && view.traversable() {
            subdirs.push(raw.name_utf16.to_vec());
        }
        ControlFlow::Continue(())
    })
}

impl WinWalkStrategy for FastStrategy {
    type Task = FastTask;
    type Scratch = FastScratch;

    fn new_scratch(&self, query: &Query) -> Self::Scratch {
        FastScratch {
            acc: query.new_accumulator(),
            scratch_rel: PathBuf::new(),
            subdirs: Vec::new(),
        }
    }

    fn before_step(&self, pool: &WinWalkPool<Self>, has_pending: bool) -> bool {
        if pool.query.unordered_early_stop_reached() {
            pool.finish_early(has_pending);
            return false;
        }
        true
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
        #[cfg(test)]
        if let Some(hook) = &self.step_hook {
            hook(FastHookPhase::BeforeOpen(&task), pool);
        }
        if pool.stop.load(Acquire) {
            if pool.query.unordered_early_stop_reached() {
                pool.query.mark_early_stopped();
            }
            return false;
        }
        let ignore_errors = pool.query.opts.ignore_errors;
        let (handle, rel, depth) = match task {
            FastTask::Open { handle, rel, depth } => (handle, rel, depth),
            FastTask::Child {
                parent,
                name_utf16,
                rel,
                depth,
            } => {
                let res = platform::open_dir_child(&parent, &name_utf16);
                drop(parent);
                match res {
                    Ok(h) => (h, rel, depth),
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
        match scan_fast_dir(
            &pool.query,
            &handle,
            &rel,
            (depth, can_descend),
            scratch,
            Some(&pool.stop),
            cancel,
        ) {
            Ok(ControlFlow::Continue(())) => {}
            Ok(ControlFlow::Break(FastScanStop::PeerStopped)) => {
                if pool.query.unordered_early_stop_reached() {
                    pool.query.mark_early_stopped();
                }
                return false;
            }
            Ok(ControlFlow::Break(FastScanStop::EarlyStop)) => {
                pool.finish_early(true);
                return false;
            }
            Ok(ControlFlow::Break(FastScanStop::Failed(err))) => {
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

        if pool.query.unordered_early_stop_reached() {
            pool.finish_early(!scratch.subdirs.is_empty() || !local.is_empty());
            return false;
        }
        #[cfg(test)]
        if let Some(hook) = &self.step_hook {
            hook(FastHookPhase::AfterScan(&scratch.subdirs), pool);
        }
        if pool.stop.load(Acquire) {
            if !scratch.subdirs.is_empty() && pool.query.unordered_early_stop_reached() {
                pool.query.mark_early_stopped();
            }
            return false;
        }

        match scratch.subdirs.len() {
            0 => {
                drop(handle);
                pool.finish_zero_children();
            }
            1 => {
                let child_name = scratch.subdirs.pop().unwrap();
                let child_res = platform::open_dir_child(&handle, &child_name);
                // Linear chain fast-path: release parent handle immediately (0 Arc, 0 atomic ops).
                drop(handle);
                match child_res {
                    Ok(child_handle) => {
                        *current = Some(FastTask::Open {
                            handle: child_handle,
                            rel: child_rel_path(self.needs_rel, &rel, &child_name),
                            depth: depth + 1,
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
                // Add (k - 1) BEFORE publishing children so remaining_dirs never prematurely hits 0.
                pool.add_children(k - 1);
                let parent = Arc::new(handle);
                let first_name = scratch.subdirs.pop().unwrap();
                for name_utf16 in scratch.subdirs.drain(..).rev() {
                    local.push(FastTask::Child {
                        parent: Arc::clone(&parent),
                        rel: child_rel_path(self.needs_rel, &rel, &name_utf16),
                        name_utf16,
                        depth: depth + 1,
                    });
                }
                *current = Some(FastTask::Child {
                    parent,
                    rel: child_rel_path(self.needs_rel, &rel, &first_name),
                    name_utf16: first_name,
                    depth: depth + 1,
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
    pub(super) fn walk_windows_fast(
        self,
        cancel: &AtomicBool,
        pool: &rayon::ThreadPool,
    ) -> Result<TreeQueryResult> {
        let root_handle = platform::open_dir_root(&self.root)?;
        let needs_rel = self.needs_rel_path();
        let mut pending = vec![FastTask::Open {
            handle: root_handle,
            rel: PathBuf::new(),
            depth: 0,
        }];
        let strategy = FastStrategy {
            needs_rel,
            #[cfg(test)]
            step_hook: None,
        };
        let mut inline_scratch = strategy.new_scratch(&self);
        let mut service_probed = false;

        while let Some(task) = pending.pop() {
            check_cancel(cancel)?;
            if self.unordered_early_stop_reached() {
                self.mark_early_stopped();
                break;
            }
            let visited = self.inline_dirs.fetch_add(1, Relaxed);
            if visited >= INLINE_DIRS {
                if let Some(result) = self.try_service_query(&mut service_probed, cancel)? {
                    return Ok(result);
                }
                if ACTIVE_DISK_WALKS.load(Relaxed) < MAX_PARALLEL_DISK_WALKS {
                    pending.push(task);
                    self.merge_directory(std::mem::take(&mut inline_scratch.acc))?;
                    return WinWalkPool::execute(self, pending, strategy, cancel, pool);
                }
            }
            let (handle, rel, depth) = match task {
                FastTask::Open { handle, rel, depth } => (handle, rel, depth),
                FastTask::Child {
                    parent,
                    name_utf16,
                    rel,
                    depth,
                } => match platform::open_dir_child(&parent, &name_utf16) {
                    Ok(h) => (h, rel, depth),
                    Err(_) if self.opts.ignore_errors => continue,
                    Err(e) => return Err(e.into()),
                },
            };
            let can_descend = self.opts.max_depth.is_none_or(|d| depth + 1 < d);
            match scan_fast_dir(
                &self,
                &handle,
                &rel,
                (depth, can_descend),
                &mut inline_scratch,
                None,
                Some(cancel),
            ) {
                Ok(ControlFlow::Continue(())) => {}
                Ok(ControlFlow::Break(FastScanStop::EarlyStop)) => break,
                Ok(ControlFlow::Break(FastScanStop::PeerStopped)) => unreachable!(),
                Ok(ControlFlow::Break(FastScanStop::Failed(err))) => return Err(err),
                Err(_) if self.opts.ignore_errors && depth > 0 => continue,
                Err(err) => return Err(err.into()),
            }
            if self.unordered_early_stop_reached() {
                if !inline_scratch.subdirs.is_empty() || !pending.is_empty() {
                    self.mark_early_stopped();
                }
                break;
            }
            if !inline_scratch.subdirs.is_empty() {
                let parent = Arc::new(handle);
                for name_utf16 in inline_scratch.subdirs.drain(..).rev() {
                    pending.push(FastTask::Child {
                        parent: Arc::clone(&parent),
                        rel: child_rel_path(needs_rel, &rel, &name_utf16),
                        name_utf16,
                        depth: depth + 1,
                    });
                }
            }
        }
        self.merge_directory(inline_scratch.acc)?;
        self.finish_with_cancel(platform::DIRECTORY_BACKEND, cancel)
    }
}
