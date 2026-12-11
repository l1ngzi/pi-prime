use super::super::platform::{self, DirEntryInfo};
use super::super::tree::Excludes;
use super::super::{check_cancel, display_path};
use anyhow::Result;
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::cmp::{Ordering, Reverse};
use std::collections::{BinaryHeap, HashSet};
use std::path::Path;
use std::sync::{Mutex, atomic::AtomicBool};
use std::time::Instant;

#[derive(Deserialize, Serialize)]
#[serde(default)]
pub struct DuOptions {
    pub max_depth: usize,
    pub limit: usize,
    pub apparent_size: bool,
    pub include_files: bool,
    #[serde(default)]
    pub exclude_globs: Vec<String>,
    pub skip_hidden: bool,
    pub count_links: bool,
    pub files_only_size: bool,
    pub shell_order: bool,
    pub detect_links: bool,
    pub skip_root_hidden: Option<bool>,
    pub skip_root_dotfiles: bool,
}
impl Default for DuOptions {
    fn default() -> Self {
        Self {
            max_depth: 1,
            limit: 30,
            apparent_size: false,
            include_files: true,
            exclude_globs: vec![],
            skip_hidden: false,
            count_links: false,
            files_only_size: false,
            shell_order: false,
            detect_links: false,
            skip_root_hidden: None,
            skip_root_dotfiles: false,
        }
    }
}

#[derive(Default, Deserialize, Serialize, Clone, Copy)]
pub struct Totals {
    pub allocated_bytes: u64,
    pub logical_bytes: u64,
    pub file_count: u64,
    pub dir_count: u64,
    pub error_count: u64,
    #[serde(default)]
    pub multiple_links: bool,
}
impl Totals {
    pub(super) fn entry(e: &DirEntryInfo) -> Self {
        Self {
            allocated_bytes: e.allocated_size,
            logical_bytes: e.logical_size,
            file_count: u64::from(!e.traversable()),
            dir_count: u64::from(e.traversable()),
            error_count: 0,
            multiple_links: !e.traversable() && e.nlink.is_some_and(|n| n > 1),
        }
    }
    pub(in crate::fs) fn add(&mut self, child: Self) {
        self.allocated_bytes += child.allocated_bytes;
        self.logical_bytes += child.logical_bytes;
        self.file_count += child.file_count;
        self.dir_count += child.dir_count;
        self.error_count += child.error_count;
        self.multiple_links |= child.multiple_links;
    }
}
#[derive(Deserialize, Serialize, Eq, PartialEq)]
pub struct DuRow {
    pub path: String,
    pub is_dir: bool,
    pub allocated_bytes: u64,
    pub logical_bytes: u64,
    pub file_count: u64,
    #[serde(skip)]
    rank: u64,
    #[serde(skip)]
    order: Vec<usize>,
}
impl Ord for DuRow {
    fn cmp(&self, other: &Self) -> Ordering {
        self.rank
            .cmp(&other.rank)
            .then_with(|| other.path.cmp(&self.path))
    }
}
impl PartialOrd for DuRow {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

#[derive(Deserialize, Serialize)]
pub struct Du {
    pub backend: String,
    pub path: String,
    #[serde(flatten)]
    pub totals: Totals,
    pub elapsed_ms: u64,
    pub entries: Vec<DuRow>,
}
struct DiskWalk<'a> {
    root: &'a Path,
    opts: &'a DuOptions,
    cancel: &'a AtomicBool,
    excludes: Excludes,
    links: [Mutex<HashSet<(u64, u64)>>; 64],
    top: Mutex<DuRows>,
}
#[derive(Default)]
pub(in crate::fs) struct DuRows(BinaryHeap<Reverse<DuRow>>);
impl DuRows {
    pub fn collect(
        &mut self,
        opts: &DuOptions,
        path: &Path,
        depth: usize,
        dir: bool,
        total: Totals,
        order: &[usize],
    ) {
        if depth > opts.max_depth || opts.limit == 0 || (!dir && !opts.include_files) {
            return;
        }
        let row = DuRow {
            path: display_path(path).into_owned(),
            is_dir: dir,
            allocated_bytes: total.allocated_bytes,
            logical_bytes: total.logical_bytes,
            file_count: total.file_count,
            order: order.to_vec(),
            rank: if opts.apparent_size {
                total.logical_bytes
            } else {
                total.allocated_bytes
            },
        };
        let heap = &mut self.0;
        if heap.len() < opts.limit {
            heap.push(Reverse(row));
        } else if heap.peek().is_some_and(|r| row > r.0) {
            *heap.peek_mut().unwrap() = Reverse(row);
        }
    }
    pub fn finish(self) -> Vec<DuRow> {
        let mut rows: Vec<_> = self.0.into_sorted_vec().into_iter().map(|r| r.0).collect();
        if rows.first().is_some_and(|r| !r.order.is_empty()) {
            rows.sort_unstable_by(|a, b| a.order.cmp(&b.order));
        }
        rows
    }
}
impl DiskWalk<'_> {
    fn collect(&self, path: &Path, depth: usize, dir: bool, total: Totals, order: &[usize]) {
        self.top.lock().unwrap().collect(
            self.opts,
            path.strip_prefix(self.root).unwrap_or(path),
            depth,
            dir,
            total,
            order,
        );
    }
    #[cfg(windows)]
    fn collect_rel(&self, rel: &Path, depth: usize, dir: bool, total: Totals, order: &[usize]) {
        self.top
            .lock()
            .unwrap()
            .collect(self.opts, rel, depth, dir, total, order);
    }
    fn counted(&self, e: &DirEntryInfo) -> bool {
        if self.opts.count_links || cfg!(unix) && e.nlink.is_none_or(|n| n <= 1) {
            return true;
        }
        let Some((vol, id)) = e.file_id else {
            return true;
        };
        self.links[(id as usize) % self.links.len()]
            .lock()
            .unwrap()
            .insert((vol, id))
    }
    #[cfg(windows)]
    fn counted_id(&self, vol: u64, id: u64) -> bool {
        if self.opts.count_links || id == 0 {
            return true;
        }
        self.links[(id as usize) % self.links.len()]
            .lock()
            .unwrap()
            .insert((vol, id))
    }
    #[cfg(windows)]
    #[allow(clippy::too_many_arguments)]
    fn scan_windows_dir(
        &self,
        handle: &platform::DirHandle,
        rel: &Path,
        mut totals: Totals,
        depth: usize,
        order: &[usize],
        volume: u64,
    ) -> Result<(Totals, Vec<u16>, Vec<(u32, u32, Totals, usize)>)> {
        use std::os::windows::ffi::OsStringExt;
        use std::path::PathBuf;
        check_cancel(self.cancel)?;
        if self.opts.files_only_size {
            totals.logical_bytes = 0;
            totals.allocated_bytes = 0;
        }
        let has_excludes = !self.opts.exclude_globs.is_empty();
        let skip_hidden = if depth == 0 {
            self.opts.skip_root_hidden.unwrap_or(self.opts.skip_hidden)
        } else {
            self.opts.skip_hidden
        };
        let mut names_buf: Vec<u16> = Vec::new();
        let mut dirs: Vec<(u32, u32, Totals, usize)> = Vec::new();
        let mut scratch_rel = PathBuf::new();
        let mut index: usize = 0;
        let mut visit_err: Option<anyhow::Error> = None;
        let scan_res = platform::scan_dir_handle_streaming(handle, !self.opts.count_links, |raw| {
            let entry_index = index;
            index += 1;
            if entry_index & 1023 == 0 {
                if let Err(e) = check_cancel(self.cancel) {
                    visit_err = Some(e);
                    return Err(anyhow::anyhow!("__stop__"));
                }
            }
            if depth == 0 && self.opts.skip_root_dotfiles && raw.name_utf16.first() == Some(&46)
                || skip_hidden && raw.is_hidden()
            {
                return Ok(());
            }
            if has_excludes {
                scratch_rel.clear();
                if !rel.as_os_str().is_empty() {
                    scratch_rel.push(rel);
                }
                scratch_rel.push(std::ffi::OsString::from_wide(raw.name_utf16));
                if self.excludes.matches(&scratch_rel) {
                    return Ok(());
                }
            }
            let traversable = raw.traversable();
            let mut item = Totals {
                allocated_bytes: raw.allocated_size,
                logical_bytes: raw.logical_size,
                file_count: u64::from(!traversable),
                dir_count: u64::from(traversable),
                error_count: 0,
                multiple_links: false,
            };
            if traversable {
                let start = names_buf.len() as u32;
                names_buf.extend_from_slice(raw.name_utf16);
                dirs.push((start, names_buf.len() as u32, item, entry_index));
            } else if self.counted_id(volume, raw.file_id) {
                if self.opts.detect_links {
                    if !has_excludes {
                        scratch_rel.clear();
                        if !rel.as_os_str().is_empty() {
                            scratch_rel.push(rel);
                        }
                        scratch_rel.push(std::ffi::OsString::from_wide(raw.name_utf16));
                    }
                    match platform::entry_info(&self.root.join(&scratch_rel)) {
                        Ok(exact) => item.multiple_links = exact.nlink.is_none_or(|n| n > 1),
                        Err(e) => {
                            visit_err = Some(e.into());
                            return Err(anyhow::anyhow!("__stop__"));
                        }
                    }
                }
                totals.add(item);
                if depth < self.opts.max_depth && self.opts.include_files {
                    if !has_excludes && !self.opts.detect_links {
                        scratch_rel.clear();
                        if !rel.as_os_str().is_empty() {
                            scratch_rel.push(rel);
                        }
                        scratch_rel.push(std::ffi::OsString::from_wide(raw.name_utf16));
                    }
                    let mut position = order.to_vec();
                    if self.opts.shell_order {
                        position.push(entry_index);
                    }
                    self.collect_rel(&scratch_rel, depth + 1, false, item, &position);
                }
            } else {
                totals.multiple_links = true;
            }
            Ok(())
        });
        if let Some(err) = visit_err {
            return Err(err);
        }
        if scan_res.is_err() {
            totals.error_count += 1;
            return Ok((totals, Vec::new(), Vec::new()));
        }
        Ok((totals, names_buf, dirs))
    }
    #[cfg(windows)]
    #[allow(clippy::too_many_arguments)]
    fn visit_windows_iterative(
        &self,
        handle: platform::DirHandle,
        rel: &Path,
        totals: Totals,
        depth: usize,
        order: &[usize],
        volume: u64,
    ) -> Result<Totals> {
        use std::os::windows::ffi::OsStringExt;
        use std::path::PathBuf;
        struct Frame {
            handle: Option<platform::DirHandle>,
            rel: PathBuf,
            depth: usize,
            order: Vec<usize>,
            totals: Totals,
            names_buf: Vec<u16>,
            dirs: Vec<(u32, u32, Totals, usize)>,
            next_dir: usize,
        }
        let has_excludes = !self.opts.exclude_globs.is_empty();
        let (totals, names_buf, dirs) =
            self.scan_windows_dir(&handle, rel, totals, depth, order, volume)?;
        let handle = if dirs.is_empty() { None } else { Some(handle) };
        let mut stack = vec![Frame {
            handle,
            rel: rel.to_path_buf(),
            depth,
            order: order.to_vec(),
            totals,
            names_buf,
            dirs,
            next_dir: 0,
        }];
        while let Some(top) = stack.last_mut() {
            if top.next_dir < top.dirs.len() {
                let (start, end, mut item, entry_index) = top.dirs[top.next_dir];
                top.next_dir += 1;
                let is_last = top.next_dir == top.dirs.len();
                let parent_depth = top.depth;
                let need_child_rel =
                    has_excludes || parent_depth < self.opts.max_depth || self.opts.detect_links;
                let child_rel = if need_child_rel {
                    top.rel.join(std::ffi::OsString::from_wide(
                        &top.names_buf[start as usize..end as usize],
                    ))
                } else {
                    PathBuf::new()
                };
                let mut child_order = if self.opts.shell_order {
                    let mut p = top.order.clone();
                    p.push(entry_index);
                    p
                } else {
                    Vec::new()
                };
                check_cancel(self.cancel)?;
                let child_res = platform::open_dir_child(
                    top.handle.as_ref().unwrap(),
                    &top.names_buf[start as usize..end as usize],
                );
                if is_last {
                    // Drop parent handle & name buffer before descending (O(1) handles on linear chains).
                    top.handle = None;
                    top.names_buf = Vec::new();
                    top.dirs = Vec::new();
                    top.next_dir = 0;
                }
                match child_res {
                    Ok(child_handle) => {
                        let (child_totals, child_names, child_dirs) = self.scan_windows_dir(
                            &child_handle,
                            &child_rel,
                            item,
                            parent_depth + 1,
                            &child_order,
                            volume,
                        )?;
                        let child_handle = if child_dirs.is_empty() {
                            None
                        } else {
                            Some(child_handle)
                        };
                        stack.push(Frame {
                            handle: child_handle,
                            rel: child_rel,
                            depth: parent_depth + 1,
                            order: child_order,
                            totals: child_totals,
                            names_buf: child_names,
                            dirs: child_dirs,
                            next_dir: 0,
                        });
                    }
                    Err(_) => {
                        if self.opts.files_only_size {
                            item.logical_bytes = 0;
                            item.allocated_bytes = 0;
                        }
                        item.error_count += 1;
                        if parent_depth < self.opts.max_depth {
                            if self.opts.shell_order {
                                child_order.push(usize::MAX);
                            }
                            self.collect_rel(
                                &child_rel,
                                parent_depth + 1,
                                true,
                                item,
                                &child_order,
                            );
                        }
                        top.totals.add(item);
                    }
                }
            } else {
                let mut finished = stack.pop().unwrap();
                if let Some(parent) = stack.last_mut() {
                    if parent.depth < self.opts.max_depth {
                        if self.opts.shell_order {
                            finished.order.push(usize::MAX);
                        }
                        self.collect_rel(
                            &finished.rel,
                            finished.depth,
                            true,
                            finished.totals,
                            &finished.order,
                        );
                    }
                    parent.totals.add(finished.totals);
                } else {
                    return Ok(finished.totals);
                }
            }
        }
        unreachable!()
    }
    #[cfg(windows)]
    #[allow(clippy::too_many_arguments)]
    fn visit_windows_handle(
        &self,
        handle: platform::DirHandle,
        rel: &Path,
        totals: Totals,
        depth: usize,
        order: &[usize],
        volume: u64,
    ) -> Result<Totals> {
        use std::os::windows::ffi::OsStringExt;
        use std::path::PathBuf;
        // Nested Rayon `into_par_iter` frames consume ~12 KiB each on Windows; switch to a
        // heap-backed iterative DFS at depth 32 to stay well below the 2 MiB worker stack.
        if depth >= 32 {
            return self.visit_windows_iterative(handle, rel, totals, depth, order, volume);
        }
        let has_excludes = !self.opts.exclude_globs.is_empty();
        let need_child_rel = has_excludes || depth < self.opts.max_depth || self.opts.detect_links;
        let (mut totals, names_buf, dirs) =
            self.scan_windows_dir(&handle, rel, totals, depth, order, volume)?;
        if dirs.is_empty() {
            return Ok(totals);
        }
        let open_and_visit = |parent: &platform::DirHandle,
                              child_name: &[u16],
                              mut item: Totals,
                              entry_index: usize|
         -> Result<Totals> {
            check_cancel(self.cancel)?;
            let child_rel = if need_child_rel {
                rel.join(std::ffi::OsString::from_wide(child_name))
            } else {
                PathBuf::new()
            };
            let mut position = if self.opts.shell_order {
                let mut p = order.to_vec();
                p.push(entry_index);
                p
            } else {
                Vec::new()
            };
            let total = match platform::open_dir_child(parent, child_name) {
                Ok(child_handle) => self.visit_windows_handle(
                    child_handle,
                    &child_rel,
                    item,
                    depth + 1,
                    &position,
                    volume,
                )?,
                Err(_) => {
                    if self.opts.files_only_size {
                        item.logical_bytes = 0;
                        item.allocated_bytes = 0;
                    }
                    item.error_count += 1;
                    item
                }
            };
            if depth < self.opts.max_depth {
                if self.opts.shell_order {
                    position.push(usize::MAX);
                }
                self.collect_rel(&child_rel, depth + 1, true, total, &position);
            }
            Ok(total)
        };
        if dirs.len() == 1 {
            check_cancel(self.cancel)?;
            let (start, end, mut item, entry_index) = dirs[0];
            let child_name = &names_buf[start as usize..end as usize];
            let child_rel = if need_child_rel {
                rel.join(std::ffi::OsString::from_wide(child_name))
            } else {
                PathBuf::new()
            };
            let mut position = if self.opts.shell_order {
                let mut p = order.to_vec();
                p.push(entry_index);
                p
            } else {
                Vec::new()
            };
            let child_res = platform::open_dir_child(&handle, child_name);
            drop(handle);
            let total = match child_res {
                Ok(child_handle) => self.visit_windows_handle(
                    child_handle,
                    &child_rel,
                    item,
                    depth + 1,
                    &position,
                    volume,
                )?,
                Err(_) => {
                    if self.opts.files_only_size {
                        item.logical_bytes = 0;
                        item.allocated_bytes = 0;
                    }
                    item.error_count += 1;
                    item
                }
            };
            if depth < self.opts.max_depth {
                if self.opts.shell_order {
                    position.push(usize::MAX);
                }
                self.collect_rel(&child_rel, depth + 1, true, total, &position);
            }
            totals.add(total);
            return Ok(totals);
        }
        let names_buf = &names_buf;
        let parent_handle = &handle;
        let children = dirs
            .into_par_iter()
            .map(|(start, end, item, entry_index)| -> Result<Totals> {
                let child_name = &names_buf[start as usize..end as usize];
                open_and_visit(parent_handle, child_name, item, entry_index)
            })
            .try_reduce(Totals::default, |mut a, b| {
                a.add(b);
                Ok(a)
            })?;
        totals.add(children);
        Ok(totals)
    }
    #[cfg_attr(windows, allow(dead_code))]
    fn scan_unix_dir(
        &self,
        path: &Path,
        info: &DirEntryInfo,
        depth: usize,
        order: &[usize],
    ) -> Result<(Totals, Vec<(DirEntryInfo, usize)>)> {
        check_cancel(self.cancel)?;
        let mut totals = Totals::entry(info);
        if self.opts.files_only_size {
            totals.logical_bytes = 0;
            totals.allocated_bytes = 0;
        }
        let entries = match platform::scan_dir_entries(path, true) {
            Ok(entries) => entries,
            Err(_) => {
                totals.error_count += 1;
                return Ok((totals, Vec::new()));
            }
        };
        let mut dirs = Vec::new();
        for (index, info) in entries.into_iter().enumerate() {
            check_cancel(self.cancel)?;
            let skip_hidden = if depth == 0 {
                self.opts.skip_root_hidden.unwrap_or(self.opts.skip_hidden)
            } else {
                self.opts.skip_hidden
            };
            if depth == 0
                && self.opts.skip_root_dotfiles
                && info.name.as_encoded_bytes().starts_with(b".")
                || skip_hidden && info.is_hidden
                || self
                    .excludes
                    .matches(&path.strip_prefix(self.root)?.join(&info.name))
            {
                continue;
            }
            if info.traversable() {
                dirs.push((info, index));
            } else if self.counted(&info) {
                let mut item = Totals::entry(&info);
                if self.opts.detect_links && info.nlink.is_none() {
                    item.multiple_links = platform::entry_info(&path.join(&info.name))?
                        .nlink
                        .is_none_or(|n| n > 1);
                }
                totals.add(item);
                if depth < self.opts.max_depth && self.opts.include_files {
                    let mut position = order.to_vec();
                    if self.opts.shell_order {
                        position.push(index);
                    }
                    self.collect(&path.join(&info.name), depth + 1, false, item, &position);
                }
            } else {
                totals.multiple_links = true;
            }
        }
        Ok((totals, dirs))
    }
    #[cfg_attr(windows, allow(dead_code))]
    fn visit_iterative(
        &self,
        path: &Path,
        info: &DirEntryInfo,
        depth: usize,
        order: &[usize],
    ) -> Result<Totals> {
        struct Frame {
            path: std::path::PathBuf,
            depth: usize,
            order: Vec<usize>,
            totals: Totals,
            dirs: Vec<(DirEntryInfo, usize)>,
            next_dir: usize,
        }
        let (totals, dirs) = self.scan_unix_dir(path, info, depth, order)?;
        let mut stack = vec![Frame {
            path: path.to_path_buf(),
            depth,
            order: order.to_vec(),
            totals,
            dirs,
            next_dir: 0,
        }];
        while let Some(top) = stack.last_mut() {
            if top.next_dir < top.dirs.len() {
                let (child_info, index) = std::mem::take(&mut top.dirs[top.next_dir]);
                top.next_dir += 1;
                let parent_depth = top.depth;
                let child_path = top.path.join(&child_info.name);
                let child_order = if self.opts.shell_order {
                    let mut p = top.order.clone();
                    p.push(index);
                    p
                } else {
                    Vec::new()
                };
                if top.next_dir == top.dirs.len() {
                    top.dirs = Vec::new();
                    top.next_dir = 0;
                }
                let (child_totals, child_dirs) =
                    self.scan_unix_dir(&child_path, &child_info, parent_depth + 1, &child_order)?;
                stack.push(Frame {
                    path: child_path,
                    depth: parent_depth + 1,
                    order: child_order,
                    totals: child_totals,
                    dirs: child_dirs,
                    next_dir: 0,
                });
            } else {
                let mut finished = stack.pop().unwrap();
                if let Some(parent) = stack.last_mut() {
                    if self.opts.shell_order {
                        finished.order.push(usize::MAX);
                    }
                    self.collect(
                        &finished.path,
                        finished.depth,
                        true,
                        finished.totals,
                        &finished.order,
                    );
                    parent.totals.add(finished.totals);
                } else {
                    return Ok(finished.totals);
                }
            }
        }
        unreachable!()
    }
    #[cfg_attr(windows, allow(dead_code))]
    fn visit(
        &self,
        path: &Path,
        info: &DirEntryInfo,
        depth: usize,
        order: &[usize],
    ) -> Result<Totals> {
        if depth >= 32 {
            return self.visit_iterative(path, info, depth, order);
        }
        let (mut totals, dirs) = self.scan_unix_dir(path, info, depth, order)?;
        if dirs.is_empty() {
            return Ok(totals);
        }
        let children = dirs
            .into_par_iter()
            .map(|(info, index)| -> Result<Totals> {
                let child = path.join(&info.name);
                let mut position = order.to_vec();
                if self.opts.shell_order {
                    position.push(index);
                }
                let total = self.visit(&child, &info, depth + 1, &position)?;
                if self.opts.shell_order {
                    position.push(usize::MAX);
                }
                self.collect(&child, depth + 1, true, total, &position);
                Ok(total)
            })
            .try_reduce(Totals::default, |mut a, b| {
                a.add(b);
                Ok(a)
            })?;
        totals.add(children);
        Ok(totals)
    }
}

pub fn du(
    path: &Path,
    opts: &DuOptions,
    cancel: &AtomicBool,
    pool: &rayon::ThreadPool,
) -> Result<Du> {
    let start = Instant::now();
    check_cancel(cancel)?;
    // Preserve a symlink or junction at the root itself while expanding 8.3 short names.
    let absolute: std::path::PathBuf = platform::long_path(&std::path::absolute(path)?)
        .components()
        .collect();
    // On SSDs/NVMe, try a ready-only resident `$MFT` query (triggering background warm-up if cold,
    // never stalling the foreground walk); on spinning HDDs wait synchronously for `$MFT`.
    #[cfg(windows)]
    {
        let kind = platform::storage_kind(&absolute);
        if kind != platform::StorageKind::Network {
            let warm_only = kind != platform::StorageKind::Hdd;
            if let Some(mut result) =
                crate::fs::win_service::du(&absolute, opts, warm_only, true, cancel)?
            {
                result.path = path.to_string_lossy().into_owned();
                result.elapsed_ms = start.elapsed().as_millis() as u64;
                return Ok(result);
            }
        }
    }
    let info = platform::entry_info(&absolute).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            anyhow::anyhow!("Path not found: {}", path.display())
        } else {
            e.into()
        }
    })?;
    let walk = DiskWalk {
        root: &absolute,
        opts,
        cancel,
        excludes: Excludes::new(&opts.exclude_globs)?,
        links: std::array::from_fn(|_| Mutex::default()),
        top: Default::default(),
    };
    let totals = if info.traversable() {
        let _walk_guard = crate::fs::tree::DiskWalkGuard::enter();
        #[cfg(windows)]
        {
            match platform::open_dir_root(&absolute) {
                Ok(root_handle) => {
                    let volume = platform::volume_serial(&absolute);
                    pool.install(|| {
                        walk.visit_windows_handle(
                            root_handle,
                            Path::new(""),
                            Totals::entry(&info),
                            0,
                            &[],
                            volume,
                        )
                    })?
                }
                Err(_) => {
                    let mut t = Totals::entry(&info);
                    if opts.files_only_size {
                        t.logical_bytes = 0;
                        t.allocated_bytes = 0;
                    }
                    t.error_count += 1;
                    t
                }
            }
        }
        #[cfg(not(windows))]
        {
            pool.install(|| walk.visit(&absolute, &info, 0, &[]))?
        }
    } else {
        Totals::entry(&info)
    };
    check_cancel(cancel)?;
    let entries = walk.top.into_inner().unwrap().finish();
    Ok(Du {
        backend: platform::DIRECTORY_BACKEND.into(),
        path: path.to_string_lossy().into_owned(),
        totals,
        entries,
        elapsed_ms: start.elapsed().as_millis() as u64,
    })
}
