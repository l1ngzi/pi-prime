use super::super::check_cancel;
use super::super::platform::{self, DirEntryInfo};
use super::super::workspace::Rules;
use anyhow::Result;
use rayon::prelude::*;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering::Relaxed};

use super::accumulator::*;
use super::query::Query;
use super::types::*;

impl Query {
    fn visit_directory(
        &self,
        dir: Directory,
        cancel: &AtomicBool,
        acc: &mut Accumulator,
    ) -> Result<Vec<Directory>> {
        check_cancel(cancel)?;
        if self.unordered_early_stop_reached() {
            self.note_early_stop_skip();
            return Ok(Vec::new());
        }
        let Directory {
            rel,
            depth,
            order,
            rules,
        } = dir;
        let dir = self.root.join(&rel);
        #[cfg(windows)]
        let (dir_handle, items) = {
            let open_res = if depth == 0 {
                platform::open_dir_root(&dir)
            } else {
                platform::open_dir_exact(&dir)
            };
            let handle = match open_res {
                Err(_) if self.opts.ignore_errors && depth > 0 => return Ok(Vec::new()),
                result => result?,
            };
            let items = match platform::scan_dir_handle(&handle, false, 0) {
                Err(_) if self.opts.ignore_errors && depth > 0 => return Ok(Vec::new()),
                result => result?,
            };
            (handle, items)
        };
        #[cfg(not(windows))]
        if !self.ordered && self.early_stop_target.is_some() {
            let mut reader = match platform::UnixDirReader::open_fast(&dir, self.needs_metadata) {
                Err(_) if self.opts.ignore_errors && depth > 0 => return Ok(Vec::new()),
                result => result?,
            };
            let check_ignore = self.opts.respect_gitignore || self.opts.require_git;
            let git = check_ignore && reader.child_kind(c".git").is_some();
            let has_gitignore =
                check_ignore && reader.child_kind(c".gitignore").is_some_and(|(_, f)| f);
            let rules = rules
                .or_else(|| (git && self.opts.respect_gitignore).then(Rules::default))
                .map(|r| r.enter(&dir, git, has_gitignore));
            if self.opts.require_git
                && [c".rgignore", c".fdignore", c".ignore"]
                    .iter()
                    .any(|n| reader.child_kind(n).is_some())
            {
                anyhow::bail!("Custom ignore file requires the original binary");
            }
            let mut children = Vec::new();
            let mut scratch = PathBuf::new();
            loop {
                check_cancel(cancel)?;
                if self.unordered_early_stop_reached() {
                    if !children.is_empty() || matches!(reader.next_entry(), Ok(Some(_))) {
                        self.note_early_stop_skip();
                    }
                    return Ok(Vec::new());
                }
                let info = match reader.next_entry() {
                    Ok(Some(info)) => info,
                    Ok(None) => break,
                    Err(_) if self.opts.ignore_errors && depth > 0 => return Ok(children),
                    Err(e) => return Err(e.into()),
                };
                scratch.clear();
                if !rel.as_os_str().is_empty() {
                    scratch.push(&rel);
                }
                scratch.push(&info.name);
                if self.prune(&scratch, &info)?
                    || rules.as_ref().is_some_and(|r| {
                        info.name == ".git"
                            || r.ignored(&self.root.join(&scratch), info.traversable())
                    })
                {
                    continue;
                }
                let empty_check = || -> Result<bool> {
                    Ok(std::fs::read_dir(self.root.join(&scratch))?
                        .next()
                        .is_none())
                };
                self.record_into(acc, &scratch, &info, depth + 1, &[], empty_check)?;
                if self.streaming_spill && acc.spill_buf.len() >= STREAMING_SPILL_FLUSH_BYTES {
                    self.flush_streaming_spill(acc)?;
                }
                if info.traversable() && self.opts.max_depth.is_none_or(|d| depth + 1 < d) {
                    children.push(Directory {
                        rel: scratch.clone(),
                        depth: depth + 1,
                        order: Vec::new(),
                        rules: rules.clone(),
                    });
                }
            }
            if self.unordered_early_stop_reached() {
                if !children.is_empty() {
                    self.note_early_stop_skip();
                }
                return Ok(Vec::new());
            }
            return Ok(children);
        }
        #[cfg(not(windows))]
        let items = match platform::scan_dir_entries_fast(&dir, self.needs_metadata) {
            Err(_) if self.opts.ignore_errors && depth > 0 => return Ok(Vec::new()),
            result => result?,
        };
        let ordered = self.ordered;
        let per_dir = ordered && (self.opts.powershell_order || self.opts.directory_order);
        let display_order = (ordered
            && (self.opts.powershell_order || self.opts.sort_directory_names))
            .then(|| {
                let mut indices: Vec<_> = (0..items.len()).collect();
                indices.sort_by_cached_key(|&index| {
                    let i = &items[index];
                    (
                        self.opts.powershell_order && !i.is_dir,
                        if self.opts.powershell_order {
                            platform::ps_sort_key(&i.name.to_string_lossy())
                        } else {
                            i.name.to_string_lossy().to_lowercase().into_bytes()
                        },
                    )
                });
                indices
            });
        let git = items.iter().any(|i| i.name == ".git");
        let rules = rules
            .or_else(|| (git && self.opts.respect_gitignore).then(Rules::default))
            .map(|r| {
                r.enter(
                    &dir,
                    git,
                    items
                        .iter()
                        .any(|i| i.name == ".gitignore" && i.searchable()),
                )
            });
        if self.opts.require_git
            && items
                .iter()
                .any(|i| matches!(i.name.to_str(), Some(".rgignore" | ".fdignore" | ".ignore")))
        {
            anyhow::bail!("Custom ignore file requires the original binary");
        }
        let mut children = Vec::new();
        let parent_len = order.len();
        let mut position = order;
        let mut scratch = PathBuf::new();
        for i in 0..items.len() {
            if i & 1023 == 0 {
                check_cancel(cancel)?;
            }
            if self.unordered_early_stop_reached() {
                self.note_early_stop_skip();
                return Ok(Vec::new());
            }
            let raw_index = display_order.as_ref().map_or(i, |indices| indices[i]);
            let info = &items[raw_index];
            scratch.clear();
            if !rel.as_os_str().is_empty() {
                scratch.push(&rel);
            }
            scratch.push(&info.name);
            if self.prune(&scratch, info)?
                || rules.as_ref().is_some_and(|r| {
                    info.name == ".git" || r.ignored(&self.root.join(&scratch), info.traversable())
                })
            {
                continue;
            }
            position.truncate(parent_len);
            if per_dir {
                position.push(0);
            }
            if ordered {
                position.push(i);
            }
            #[cfg(windows)]
            let empty_check = || -> Result<bool> {
                use std::os::windows::ffi::OsStrExt;
                let name_utf16: Vec<u16> = info.name.encode_wide().collect();
                platform::dir_handle_is_empty(&dir_handle, &name_utf16).map_err(Into::into)
            };
            #[cfg(not(windows))]
            let empty_check = || -> Result<bool> {
                Ok(std::fs::read_dir(self.root.join(&scratch))?
                    .next()
                    .is_none())
            };
            self.record_into(acc, &scratch, info, depth + 1, &position, empty_check)?;
            if self.streaming_spill && acc.spill_buf.len() >= STREAMING_SPILL_FLUSH_BYTES {
                self.flush_streaming_spill(acc)?;
            }
            if info.traversable() && self.opts.max_depth.is_none_or(|d| depth + 1 < d) {
                if per_dir {
                    position[parent_len] = 1;
                    // GCI sorts what it emits here, then recurses in filesystem enumeration order.
                    if self.opts.powershell_order {
                        position[parent_len + 1] = raw_index;
                    }
                }
                children.push(Directory {
                    rel: scratch.clone(),
                    depth: depth + 1,
                    order: position.clone(),
                    rules: rules.clone(),
                });
            }
        }
        if self.unordered_early_stop_reached() {
            if !children.is_empty() {
                self.note_early_stop_skip();
            }
            return Ok(Vec::new());
        }
        Ok(children)
    }
    fn walk_parallel(
        &self,
        mut dir: Directory,
        cancel: &AtomicBool,
        acc: &mut Accumulator,
    ) -> Result<()> {
        let (depth, children) = loop {
            if self.unordered_early_stop_reached() {
                self.note_early_stop_skip();
                return Ok(());
            }
            let depth = dir.depth;
            let mut children = self.visit_directory(dir, cancel, acc)?;
            match children.len() {
                0 => return Ok(()),
                1 => dir = children.pop().unwrap(),
                _ => break (depth, children),
            }
        };
        // Nested Rayon `into_par_iter` frames consume ~12 KiB each on Windows; switch to a
        // heap-backed DFS well before deep branching trees can exhaust a 2 MiB worker stack.
        if depth >= 32 {
            let mut stack: Vec<Directory> = children.into_iter().rev().collect();
            while let Some(next) = stack.pop() {
                if self.unordered_early_stop_reached() {
                    self.note_early_stop_skip();
                    return Ok(());
                }
                let sub = self.visit_directory(next, cancel, acc)?;
                stack.extend(sub.into_iter().rev());
            }
            return Ok(());
        }
        let reduced = children
            .into_par_iter()
            .try_fold(
                || self.new_accumulator(),
                |mut local, child| -> Result<Accumulator> {
                    if self.unordered_early_stop_reached() {
                        self.note_early_stop_skip();
                        return Ok(local);
                    }
                    self.walk_parallel(child, cancel, &mut local)?;
                    Ok(local)
                },
            )
            .try_reduce(
                || self.new_accumulator(),
                |mut a, b| {
                    self.merge_into(&mut a, b)?;
                    self.flush_streaming_spill(&mut a)?;
                    Ok(a)
                },
            )?;
        self.merge_into(acc, reduced)?;
        self.flush_streaming_spill(acc)
    }
    // Exact pre-order DFS early-stop for `sort_by = "traversal"` (e.g. `find | head`):
    // visits entries in strictly increasing lexicographic traversal order so stopping at
    // `skip + limit` matches is bit-identical to a full traversal sort. If a rare filter
    // fails to fill the budget within `TRAVERSAL_INLINE_DIRS`, spills the remaining
    // frontier into the parallel walker preserving every exact traversal key.
    fn walk_traversal_early_stop(
        self,
        target_k: usize,
        rules: Option<Rules>,
        cancel: &AtomicBool,
        pool: &rayon::ThreadPool,
    ) -> Result<TreeQueryResult> {
        const TRAVERSAL_INLINE_DIRS: usize = 256;

        #[cfg(not(windows))]
        enum TraversalSource {
            Stream(platform::UnixDirReader),
            Buffered(std::vec::IntoIter<DirEntryInfo>),
        }

        struct TraversalFrame {
            rel: PathBuf,
            depth: usize,
            order: Vec<usize>,
            rules: Option<Rules>,
            next_idx: usize,
            peeked: Option<DirEntryInfo>,
            #[cfg(windows)]
            dir_handle: Option<platform::DirHandle>,
            #[cfg(windows)]
            items: std::vec::IntoIter<DirEntryInfo>,
            #[cfg(not(windows))]
            source: TraversalSource,
        }

        impl TraversalFrame {
            fn next_raw(&mut self) -> std::io::Result<Option<DirEntryInfo>> {
                #[cfg(windows)]
                {
                    Ok(self.items.next())
                }
                #[cfg(not(windows))]
                match &mut self.source {
                    TraversalSource::Stream(reader) => reader.next_entry(),
                    TraversalSource::Buffered(iter) => Ok(iter.next()),
                }
            }

            fn next_entry(&mut self) -> std::io::Result<Option<DirEntryInfo>> {
                if let Some(item) = self.peeked.take() {
                    return Ok(Some(item));
                }
                self.next_raw()
            }

            fn has_remaining(&mut self) -> bool {
                if self.peeked.is_some() {
                    return true;
                }
                match self.next_raw() {
                    Ok(Some(item)) => {
                        self.peeked = Some(item);
                        true
                    }
                    _ => false,
                }
            }
            #[cfg(not(windows))]
            fn is_stream(&self) -> bool {
                matches!(self.source, TraversalSource::Stream(_))
            }

            #[cfg(not(windows))]
            fn buffer_remaining(&mut self, ignore_errors: bool, cancel: &AtomicBool) -> Result<()> {
                let mut items = Vec::new();
                if let TraversalSource::Stream(reader) = &mut self.source {
                    loop {
                        check_cancel(cancel)?;
                        match reader.next_entry() {
                            Ok(Some(item)) => items.push(item),
                            Ok(None) => break,
                            Err(_) if ignore_errors && self.depth > 0 => break,
                            Err(e) => return Err(e.into()),
                        }
                    }
                }
                self.source = TraversalSource::Buffered(items.into_iter());
                Ok(())
            }
        }

        let open_frame = |dir: Directory| -> Result<Option<TraversalFrame>> {
            let Directory {
                rel,
                depth,
                order,
                rules,
            } = dir;
            let full = self.root.join(&rel);
            #[cfg(windows)]
            {
                let open_res = if depth == 0 {
                    platform::open_dir_root(&full)
                } else {
                    platform::open_dir_exact(&full)
                };
                let handle = match open_res {
                    Err(_) if self.opts.ignore_errors && depth > 0 => return Ok(None),
                    result => result?,
                };
                let items = match platform::scan_dir_handle(&handle, false, 0) {
                    Err(_) if self.opts.ignore_errors && depth > 0 => return Ok(None),
                    result => result?,
                };
                let git = items.iter().any(|i| i.name == ".git");
                let rules = rules
                    .or_else(|| (git && self.opts.respect_gitignore).then(Rules::default))
                    .map(|r| {
                        r.enter(
                            &full,
                            git,
                            items
                                .iter()
                                .any(|i| i.name == ".gitignore" && i.searchable()),
                        )
                    });
                if self.opts.require_git
                    && items.iter().any(|i| {
                        matches!(i.name.to_str(), Some(".rgignore" | ".fdignore" | ".ignore"))
                    })
                {
                    anyhow::bail!("Custom ignore file requires the original binary");
                }
                Ok(Some(TraversalFrame {
                    rel,
                    depth,
                    order,
                    rules,
                    next_idx: 0,
                    peeked: None,
                    dir_handle: self.needs_empty.then_some(handle),
                    items: items.into_iter(),
                }))
            }
            #[cfg(not(windows))]
            {
                let reader = match platform::UnixDirReader::open_fast(&full, self.needs_metadata) {
                    Err(_) if self.opts.ignore_errors && depth > 0 => return Ok(None),
                    result => result?,
                };
                let check_ignore = self.opts.respect_gitignore || self.opts.require_git;
                let git = check_ignore && reader.child_kind(c".git").is_some();
                let has_gitignore =
                    check_ignore && reader.child_kind(c".gitignore").is_some_and(|(_, f)| f);
                let rules = rules
                    .or_else(|| (git && self.opts.respect_gitignore).then(Rules::default))
                    .map(|r| r.enter(&full, git, has_gitignore));
                if self.opts.require_git
                    && [c".rgignore", c".fdignore", c".ignore"]
                        .iter()
                        .any(|n| reader.child_kind(n).is_some())
                {
                    anyhow::bail!("Custom ignore file requires the original binary");
                }
                Ok(Some(TraversalFrame {
                    rel,
                    depth,
                    order,
                    rules,
                    next_idx: 0,
                    peeked: None,
                    source: TraversalSource::Stream(reader),
                }))
            }
        };

        let base_matched = self.result.lock().unwrap().count as usize;
        let mut acc = self.new_accumulator();
        let mut stack: Vec<TraversalFrame> = Vec::new();
        #[cfg(not(windows))]
        let mut open_streams: usize = 0;
        if let Some(root_frame) = open_frame(Directory {
            rel: PathBuf::new(),
            depth: 0,
            order: Vec::new(),
            rules,
        })? {
            #[cfg(not(windows))]
            {
                open_streams += 1;
            }
            stack.push(root_frame);
        }
        let mut visited_dirs: usize = 1;
        let mut scratch = PathBuf::new();
        let mut position = Vec::new();
        let mut pending: Vec<Directory> = Vec::new();

        while let Some(frame) = stack.last_mut() {
            check_cancel(cancel)?;
            let info = match frame.next_entry() {
                Ok(Some(info)) => info,
                Ok(None) => {
                    let _popped = stack.pop();
                    #[cfg(not(windows))]
                    if _popped.as_ref().is_some_and(TraversalFrame::is_stream) {
                        open_streams -= 1;
                    }
                    continue;
                }
                Err(_) if self.opts.ignore_errors && frame.depth > 0 => {
                    let _popped = stack.pop();
                    #[cfg(not(windows))]
                    if _popped.as_ref().is_some_and(TraversalFrame::is_stream) {
                        open_streams -= 1;
                    }
                    continue;
                }
                Err(e) => return Err(e.into()),
            };
            let idx = frame.next_idx;
            frame.next_idx += 1;

            scratch.clear();
            if !frame.rel.as_os_str().is_empty() {
                scratch.push(&frame.rel);
            }
            scratch.push(&info.name);
            if self.prune(&scratch, &info)?
                || frame.rules.as_ref().is_some_and(|r| {
                    info.name == ".git" || r.ignored(&self.root.join(&scratch), info.traversable())
                })
            {
                continue;
            }
            position.clear();
            position.extend_from_slice(&frame.order);
            position.push(idx);
            #[cfg(windows)]
            let empty_check = || -> Result<bool> {
                use std::os::windows::ffi::OsStrExt;
                let name_utf16: Vec<u16> = info.name.encode_wide().collect();
                let handle = frame
                    .dir_handle
                    .as_ref()
                    .expect("dir handle retained when empty check is enabled");
                platform::dir_handle_is_empty(handle, &name_utf16).map_err(Into::into)
            };
            #[cfg(not(windows))]
            let empty_check = || -> Result<bool> {
                Ok(std::fs::read_dir(self.root.join(&scratch))?
                    .next()
                    .is_none())
            };
            self.record_into(
                &mut acc,
                &scratch,
                &info,
                frame.depth + 1,
                &position,
                empty_check,
            )?;
            let can_descend =
                info.traversable() && self.opts.max_depth.is_none_or(|d| frame.depth + 1 < d);
            if base_matched.saturating_add(acc.count as usize) >= target_k {
                if can_descend || stack.iter_mut().rev().any(TraversalFrame::has_remaining) {
                    self.note_early_stop_skip();
                }
                drop(stack);
                self.merge_directory(acc)?;
                return self.finish_with_cancel(platform::DIRECTORY_BACKEND, cancel);
            }
            if can_descend {
                let child_dir = Directory {
                    rel: scratch.clone(),
                    depth: frame.depth + 1,
                    order: position.clone(),
                    rules: frame.rules.clone(),
                };
                if visited_dirs < TRAVERSAL_INLINE_DIRS {
                    visited_dirs += 1;
                    // Keep active leaf directory streaming at any depth while capping live fds.
                    #[cfg(not(windows))]
                    {
                        const MAX_OPEN_STREAMS: usize = 64;
                        if open_streams >= MAX_OPEN_STREAMS
                            && let Some(oldest) = stack.iter_mut().find(|f| f.is_stream())
                        {
                            oldest.buffer_remaining(self.opts.ignore_errors, cancel)?;
                            open_streams -= 1;
                        }
                    }
                    if let Some(child_frame) = open_frame(child_dir)? {
                        #[cfg(not(windows))]
                        {
                            open_streams += 1;
                        }
                        stack.push(child_frame);
                    }
                } else {
                    pending.push(child_dir);
                    // Drain all remaining direct entries from active DFS frames so every entry
                    // is visited exactly once with its exact traversal key before parallelizing.
                    while let Some(mut open) = stack.pop() {
                        loop {
                            check_cancel(cancel)?;
                            let item = match open.next_entry() {
                                Ok(Some(item)) => item,
                                Ok(None) => break,
                                Err(_) if self.opts.ignore_errors && open.depth > 0 => break,
                                Err(e) => return Err(e.into()),
                            };
                            let i = open.next_idx;
                            open.next_idx += 1;
                            scratch.clear();
                            if !open.rel.as_os_str().is_empty() {
                                scratch.push(&open.rel);
                            }
                            scratch.push(&item.name);
                            if self.prune(&scratch, &item)?
                                || open.rules.as_ref().is_some_and(|r| {
                                    item.name == ".git"
                                        || r.ignored(&self.root.join(&scratch), item.traversable())
                                })
                            {
                                continue;
                            }
                            position.clear();
                            position.extend_from_slice(&open.order);
                            position.push(i);
                            #[cfg(windows)]
                            let empty_check = || -> Result<bool> {
                                use std::os::windows::ffi::OsStrExt;
                                let name_utf16: Vec<u16> = item.name.encode_wide().collect();
                                let handle = open
                                    .dir_handle
                                    .as_ref()
                                    .expect("dir handle retained when empty check is enabled");
                                platform::dir_handle_is_empty(handle, &name_utf16)
                                    .map_err(Into::into)
                            };
                            #[cfg(not(windows))]
                            let empty_check = || -> Result<bool> {
                                Ok(std::fs::read_dir(self.root.join(&scratch))?
                                    .next()
                                    .is_none())
                            };
                            self.record_into(
                                &mut acc,
                                &scratch,
                                &item,
                                open.depth + 1,
                                &position,
                                empty_check,
                            )?;
                            if item.traversable()
                                && self.opts.max_depth.is_none_or(|d| open.depth + 1 < d)
                            {
                                pending.push(Directory {
                                    rel: scratch.clone(),
                                    depth: open.depth + 1,
                                    order: position.clone(),
                                    rules: open.rules.clone(),
                                });
                            }
                        }
                    }
                    break;
                }
            }
        }

        self.merge_directory(acc)?;
        if !pending.is_empty() {
            if ACTIVE_DISK_WALKS.load(Relaxed) < MAX_PARALLEL_DISK_WALKS {
                let _walk_guard = DiskWalkGuard::enter();
                let reduced = pool.install(|| {
                    pending
                        .into_par_iter()
                        .try_fold(
                            || self.new_accumulator(),
                            |mut local, dir| -> Result<Accumulator> {
                                self.walk_parallel(dir, cancel, &mut local)?;
                                Ok(local)
                            },
                        )
                        .try_reduce(
                            || self.new_accumulator(),
                            |mut a, b| {
                                self.merge_into(&mut a, b)?;
                                self.flush_streaming_spill(&mut a)?;
                                Ok(a)
                            },
                        )
                })?;
                self.merge_directory(reduced)?;
            } else {
                let mut rest = self.new_accumulator();
                while let Some(dir) = pending.pop() {
                    pending.extend(
                        self.visit_directory(dir, cancel, &mut rest)?
                            .into_iter()
                            .rev(),
                    );
                }
                self.merge_directory(rest)?;
            }
        }
        self.finish_with_cancel(platform::DIRECTORY_BACKEND, cancel)
    }

    pub(super) fn walk(
        self,
        rules: Option<Rules>,
        cancel: &AtomicBool,
        pool: &rayon::ThreadPool,
    ) -> Result<TreeQueryResult> {
        if let Some(target_k) = self.traversal_early_stop_target {
            return self.walk_traversal_early_stop(target_k, rules, cancel, pool);
        }
        #[cfg(windows)]
        if !self.ordered && !self.opts.respect_gitignore && !self.opts.require_git {
            return self.walk_windows_fast(cancel, pool);
        }
        #[cfg(windows)]
        if self.ordered
            && self.opts.powershell_order
            && !self.opts.respect_gitignore
            && !self.opts.require_git
            && !self.needs_empty
        {
            return self.walk_windows_ordered(cancel, pool);
        }
        let mut pending = vec![Directory {
            rel: PathBuf::new(),
            depth: 0,
            order: Vec::new(),
            rules,
        }];
        let mut inline_acc = self.new_accumulator();
        #[cfg(windows)]
        let mut service_probed = false;
        while let Some(dir) = pending.pop() {
            if self.unordered_early_stop_reached() {
                self.note_early_stop_skip();
                break;
            }
            let visited = self.inline_dirs.fetch_add(1, Relaxed);
            if visited >= INLINE_DIRS {
                // Keep the elevated SYSTEM service strictly read-only; spill writes stay in-process.
                // On SSDs/NVMe, query only a warm resident `$MFT` (spawning a background warm-up if
                // cold so the foreground walk never stalls); on HDDs wait synchronously for `$MFT`.
                #[cfg(windows)]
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
                    pending.push(dir);
                    self.merge_directory(std::mem::take(&mut inline_acc))?;
                    // Spill the whole frontier, including siblings of the last inline directory.
                    let _walk_guard = DiskWalkGuard::enter();
                    let reduced = pool.install(|| {
                        pending
                            .into_par_iter()
                            .try_fold(
                                || self.new_accumulator(),
                                |mut local, dir| -> Result<Accumulator> {
                                    if self.unordered_early_stop_reached() {
                                        self.note_early_stop_skip();
                                        return Ok(local);
                                    }
                                    self.walk_parallel(dir, cancel, &mut local)?;
                                    Ok(local)
                                },
                            )
                            .try_reduce(
                                || self.new_accumulator(),
                                |mut a, b| {
                                    self.merge_into(&mut a, b)?;
                                    self.flush_streaming_spill(&mut a)?;
                                    Ok(a)
                                },
                            )
                    })?;
                    self.merge_directory(reduced)?;
                    break;
                }
            }
            pending.extend(
                self.visit_directory(dir, cancel, &mut inline_acc)?
                    .into_iter()
                    .rev(),
            );
        }
        self.merge_directory(inline_acc)?;
        self.finish_with_cancel(platform::DIRECTORY_BACKEND, cancel)
    }
}
