use super::super::check_cancel;
use super::super::platform::{self, DirEntryInfo};
use super::super::spill::{SpillFormatter, SpillSink};
use super::super::workspace::Rules;
use anyhow::{Result, ensure};
use std::cmp::Reverse;
use std::collections::BinaryHeap;
use std::path::{Path, PathBuf};
use std::sync::{
    Mutex,
    atomic::{AtomicBool, AtomicUsize, Ordering::Relaxed},
};

use super::accumulator::*;
use super::filter::*;
use super::types::*;

pub(in crate::fs) struct Query {
    pub(super) opts: TreeQueryOptions,
    pub(super) root: PathBuf,
    pub(super) predicate: Option<Expr>,
    pub(super) names: Vec<Filter>,
    pub(super) all: Vec<Filter>,
    pub(super) paths: Vec<Filter>,
    pub(super) dir_excludes: Vec<Filter>,
    pub(super) name_regex: Option<Filter>,
    pub(super) path_regex: Option<Filter>,
    pub(super) excluded: Vec<Filter>,
    pub(super) needs_empty: bool,
    pub(super) needs_text: bool,
    #[cfg(not(windows))]
    pub(super) needs_metadata: bool,
    #[cfg(windows)]
    pub(super) needs_path_for_filter: bool,
    pub(super) cap: usize,
    pub(super) tail_only: bool,
    pub(in crate::fs) ordered: bool,
    pub(super) spill: Option<SpillFormatter>,
    pub(super) streaming_spill: bool,
    pub(super) inline_dirs: AtomicUsize,
    pub(super) early_stop_target: Option<usize>,
    pub(super) traversal_early_stop_target: Option<usize>,
    pub(super) early_stop_count: AtomicUsize,
    pub(super) early_stop_reached: AtomicBool,
    pub(super) early_stopped: AtomicBool,
    pub(super) result: Mutex<Accumulator>,
}

impl Query {
    pub fn new(root: &Path, opts: &TreeQueryOptions) -> Result<Self> {
        ensure!(
            matches!(
                opts.mode.as_str(),
                "entries" | "count" | "measure" | "group_ext"
            ),
            "Unknown tree query mode"
        );
        ensure!(
            matches!(
                opts.sort_by.as_str(),
                "none" | "traversal" | "name" | "path" | "size" | "allocated" | "mtime"
            ),
            "Unknown sort"
        );
        let ps_regex_compat = opts.powershell_order;
        let list = |v: &[GlobFilter], regex| {
            v.iter()
                .map(|f| Filter::build(f, regex, None, ps_regex_compat, false))
                .collect::<Result<Vec<_>>>()
        };
        let predicate = opts
            .predicate
            .as_ref()
            .map(|p| Expr::compile(p, ps_regex_compat))
            .transpose()?;
        let names = list(&opts.name_globs, false)?;
        let all = list(&opts.all_name_globs, false)?;
        let paths = list(&opts.path_globs, false)?;
        let dir_excludes = list(&opts.exclude_dir_globs, false)?;
        let excluded = list(&opts.exclude_path_regex, true)?;
        let name_regex = opts
            .name_regex
            .as_ref()
            .map(|f| Filter::build(f, true, None, ps_regex_compat, false))
            .transpose()?;
        let path_regex = opts
            .path_regex
            .as_ref()
            .map(|f| Filter::build(f, true, None, ps_regex_compat, false))
            .transpose()?;
        let needs_text = !opts.extensions.is_empty()
            || !opts.exclude_extensions.is_empty()
            || !names.is_empty()
            || !all.is_empty()
            || !paths.is_empty()
            || !excluded.is_empty()
            || name_regex.is_some()
            || path_regex.is_some()
            || predicate.as_ref().is_some_and(Expr::needs_text);
        #[cfg(windows)]
        let needs_path_for_filter = !paths.is_empty()
            || !excluded.is_empty()
            || path_regex.is_some()
            || predicate.as_ref().is_some_and(Expr::needs_path);
        let spill = (opts.mode == "entries")
            .then(|| opts.spill.as_ref().map(|s| SpillFormatter::new(root, s)))
            .flatten();
        let early_stop_target = unordered_early_stop_limit(opts);
        let traversal_early_stop_target = traversal_early_stop_limit(opts);
        let unordered_fast_early_stop = early_stop_target.is_some();
        let ordered = opts.mode == "entries"
            && !unordered_fast_early_stop
            && (opts.sort_by != "none"
                || opts.powershell_order
                || opts.directory_order
                || opts.sort_directory_names
                || opts.limit.is_some()
                || opts.tail.is_some()
                || opts.skip > 0);
        let streaming_spill = spill.is_some()
            && !ordered
            && opts.limit.is_none()
            && opts.tail.is_none()
            && opts.skip == 0;
        let tail_only = opts.tail.is_some() && opts.limit.is_none() && opts.skip == 0;
        let cap = if spill.is_some() {
            match (opts.limit, opts.tail) {
                (Some(n), None) => opts.skip.saturating_add(n),
                (None, Some(n)) if opts.skip == 0 => n,
                _ => usize::MAX,
            }
        } else {
            opts.max_collect
                .unwrap_or(usize::MAX)
                .min(match (opts.limit, opts.tail) {
                    (Some(n), None) => opts.skip.saturating_add(n),
                    (None, Some(n)) if opts.skip == 0 => n,
                    _ => usize::MAX,
                })
        };
        let mut result = Accumulator::default();
        if streaming_spill {
            result.sink = opts.spill.as_ref().map(SpillSink::new);
        } else if tail_only && cap < usize::MAX {
            result.rows = Rows::Bottom(BinaryHeap::new());
        } else if ordered && cap < usize::MAX && (opts.limit.is_some() || opts.tail.is_some()) {
            result.rows = Rows::Top(BinaryHeap::new());
        }
        #[cfg(not(windows))]
        let needs_metadata = opts.min_size.is_some()
            || opts.max_size.is_some()
            || opts.min_mtime_ms.is_some()
            || opts.max_mtime_ms.is_some()
            || opts.empty_only
            || matches!(opts.sort_by.as_str(), "size" | "allocated" | "mtime")
            || opts.mode == "measure"
            || (opts.mode == "group_ext" && !opts.omit_metadata)
            || (opts.mode == "entries" && !opts.omit_metadata && spill.is_none())
            || predicate.as_ref().is_some_and(Expr::needs_metadata);
        Ok(Self {
            root: root.to_path_buf(),
            opts: opts.clone(),
            cap,
            tail_only,
            ordered,
            spill,
            streaming_spill,
            inline_dirs: AtomicUsize::new(0),
            early_stop_target,
            traversal_early_stop_target,
            early_stop_count: AtomicUsize::new(0),
            early_stop_reached: AtomicBool::new(false),
            early_stopped: AtomicBool::new(false),
            needs_empty: opts.empty_only || predicate.as_ref().is_some_and(Expr::needs_empty),
            needs_text,
            #[cfg(not(windows))]
            needs_metadata,
            #[cfg(windows)]
            needs_path_for_filter,
            predicate,
            names,
            all,
            paths,
            dir_excludes,
            excluded,
            name_regex,
            path_regex,
            result: Mutex::new(result),
        })
    }
    pub(in crate::fs) fn new_accumulator(&self) -> Accumulator {
        let mut acc = Accumulator::default();
        if self.tail_only && self.cap < usize::MAX {
            acc.rows = Rows::Bottom(BinaryHeap::new());
        } else if !self.streaming_spill
            && self.ordered
            && self.cap < usize::MAX
            && (self.opts.limit.is_some() || self.opts.tail.is_some())
        {
            acc.rows = Rows::Top(BinaryHeap::new());
        }
        acc
    }
    #[inline]
    pub(in crate::fs) fn unordered_early_stop_reached(&self) -> bool {
        self.early_stop_reached
            .load(std::sync::atomic::Ordering::Acquire)
    }
    #[inline]
    pub(in crate::fs) fn note_early_stop_skip(&self) {
        self.early_stopped.store(true, Relaxed);
    }
    pub fn prune(&self, rel: &Path, info: &DirEntryInfo) -> Result<bool> {
        let apply_hidden = !self.opts.glob_overrides_hidden_files || info.traversable();
        if apply_hidden && self.opts.skip_dotfiles && info.name.as_encoded_bytes().starts_with(b".")
            || apply_hidden && self.opts.skip_win_hidden && info.is_hidden
            || self.opts.skip_win_system && info.is_system()
        {
            return Ok(true);
        }
        if info.traversable() && !self.dir_excludes.is_empty() {
            let name = info.name.to_string_lossy();
            let path = lossy_normalized(rel);
            for f in &self.dir_excludes {
                if f.matches_either(&name, &path)? {
                    return Ok(true);
                }
            }
        }
        Ok(false)
    }
    #[cfg(windows)]
    pub(in crate::fs) fn needs_rel_path(&self) -> bool {
        self.needs_text || !self.dir_excludes.is_empty() || self.opts.mode == "entries"
    }
    #[cfg(windows)]
    pub(in crate::fs) fn needs_empty(&self) -> bool {
        self.needs_empty
    }
    #[cfg(windows)]
    pub(in crate::fs) fn matched_count(&self) -> usize {
        self.result.lock().unwrap().count as usize
    }
    #[cfg(windows)]
    pub(in crate::fs) fn early_stop_limit(&self) -> Option<usize> {
        let o = &self.opts;
        if !o.early_stop
            || o.mode != "entries"
            || !o.powershell_order
            || o.sort_by != "none"
            || o.tail.is_some()
            || self.needs_empty
        {
            return None;
        }
        let limit = o.limit.filter(|&n| n > 0)?;
        let k = o.skip.checked_add(limit)?;
        if o.max_collect.is_some_and(|mc| mc < k) {
            return None;
        }
        Some(k)
    }
    #[cfg(windows)]
    pub(in crate::fs) fn prune_raw(
        &self,
        parent_rel: &Path,
        scratch_rel: &mut PathBuf,
        raw: &RawEntryView<'_>,
    ) -> bool {
        let apply_hidden = !self.opts.glob_overrides_hidden_files || raw.traversable();
        if apply_hidden && self.opts.skip_dotfiles && raw.name_utf16.first() == Some(&46)
            || apply_hidden && self.opts.skip_win_hidden && raw.is_hidden
            || self.opts.skip_win_system && raw.is_system()
        {
            return true;
        }
        if raw.traversable() && !self.dir_excludes.is_empty() {
            use std::os::windows::ffi::OsStringExt;
            let name_os = std::ffi::OsString::from_wide(raw.name_utf16);
            scratch_rel.clear();
            if !parent_rel.as_os_str().is_empty() {
                scratch_rel.push(parent_rel);
            }
            scratch_rel.push(&name_os);
            let name = name_os.to_string_lossy();
            let path = lossy_normalized(scratch_rel);
            return self
                .dir_excludes
                .iter()
                .any(|f| f.matches_either(&name, &path).unwrap_or(false));
        }
        false
    }
    pub fn record(
        &self,
        rel: &Path,
        info: &DirEntryInfo,
        depth: usize,
        order: &[usize],
        empty: impl FnOnce() -> Result<bool>,
    ) -> Result<()> {
        self.record_into(
            &mut self.result.lock().unwrap(),
            rel,
            info,
            depth,
            order,
            empty,
        )
    }
    #[cfg(windows)]
    pub(in crate::fs) fn record_raw_into(
        &self,
        a: &mut Accumulator,
        parent_rel: &Path,
        scratch_rel: &mut PathBuf,
        raw: &RawEntryView<'_>,
        depth: usize,
        order: &[usize],
        empty: impl FnOnce() -> Result<bool>,
    ) -> Result<()> {
        let o = &self.opts;
        ensure!(
            !o.reject_links || !raw.is_reparse_point && !raw.is_symlink,
            "Link requires shell traversal"
        );
        if depth < o.min_depth || !raw.kind_matches(&o.entry_kind) {
            return Ok(());
        }
        let size = raw.logical_size;
        if o.min_size.is_some_and(|v| size < v) || o.max_size.is_some_and(|v| size > v) {
            return Ok(());
        }
        let mtime = raw.mtime_ns.div_euclid(1_000_000) as i64;
        if o.min_mtime_ms.is_some_and(|v| mtime < v) || o.max_mtime_ms.is_some_and(|v| mtime > v) {
            return Ok(());
        }
        let empty = self.needs_empty
            && if raw.traversable() {
                empty()?
            } else {
                raw.searchable() && size == 0
            };
        if o.empty_only && !empty {
            return Ok(());
        }
        if !self.needs_text && o.mode != "entries" {
            if let Some(predicate) = &self.predicate {
                let info = raw.to_entry_info_without_name();
                let s = Subject {
                    info: &info,
                    root: &self.root,
                    rel: "",
                    native_rel: Path::new(""),
                    name: "",
                    empty,
                    prefix: o.path_prefix.as_deref(),
                };
                if !predicate.matches(&s)? {
                    return Ok(());
                }
            }
            a.count += 1;
            match o.mode.as_str() {
                "count" => {}
                "measure" => {
                    let m = &mut a.stats;
                    if !o.powershell_order || !raw.is_dir {
                        m.count += 1;
                        m.sum += size;
                        m.min = Some(m.min.unwrap_or(size).min(size));
                        m.max = Some(m.max.unwrap_or(size).max(size));
                    }
                }
                "group_ext" => record_group_ext_utf16(&mut a.groups, raw.name_utf16, size),
                _ => {}
            }
            return Ok(());
        }
        let info = raw.to_entry_info();
        scratch_rel.clear();
        if !parent_rel.as_os_str().is_empty() {
            scratch_rel.push(parent_rel);
        }
        scratch_rel.push(&info.name);
        self.record_into_checked(a, scratch_rel, &info, order, size, mtime, empty)
    }
    pub(in crate::fs) fn record_into(
        &self,
        a: &mut Accumulator,
        rel: &Path,
        info: &DirEntryInfo,
        depth: usize,
        order: &[usize],
        empty: impl FnOnce() -> Result<bool>,
    ) -> Result<()> {
        let o = &self.opts;
        ensure!(
            !o.reject_links || !info.is_reparse_point && !info.is_symlink,
            "Link requires shell traversal"
        );
        if depth < o.min_depth || !entry_kind_matches(info, &o.entry_kind) {
            return Ok(());
        }
        let size = info.logical_size;
        if o.min_size.is_some_and(|v| size < v) || o.max_size.is_some_and(|v| size > v) {
            return Ok(());
        }
        let mtime = entry_mtime(info);
        if o.min_mtime_ms.is_some_and(|v| mtime < v) || o.max_mtime_ms.is_some_and(|v| mtime > v) {
            return Ok(());
        }
        let empty = self.needs_empty
            && if info.traversable() {
                empty()?
            } else {
                info.searchable() && size == 0
            };
        if o.empty_only && !empty {
            return Ok(());
        }
        self.record_into_checked(a, rel, info, order, size, mtime, empty)
    }
    pub(super) fn matches_text_filters(&self, s: &Subject<'_>) -> Result<bool> {
        let o = &self.opts;
        let ext = s.extension().trim_start_matches('.');
        let has_ext = |v: &[String]| {
            v.iter()
                .any(|e| ext.eq_ignore_ascii_case(e.trim_start_matches('.')))
        };
        if !o.extensions.is_empty() && !has_ext(&o.extensions) || has_ext(&o.exclude_extensions) {
            return Ok(false);
        }
        if !self.names.is_empty() {
            let mut hit = false;
            for f in &self.names {
                if f.matches(s.name)? {
                    hit = true;
                    break;
                }
            }
            if !hit {
                return Ok(false);
            }
        }
        for f in &self.all {
            if !f.matches(s.name)? {
                return Ok(false);
            }
        }
        for f in &self.paths {
            if !f.matches(s.rel)? {
                return Ok(false);
            }
        }
        if let Some(f) = &self.name_regex
            && !f.matches(s.name)?
        {
            return Ok(false);
        }
        if let Some(f) = &self.path_regex
            && !f.matches(s.rel)?
        {
            return Ok(false);
        }
        if !self.excluded.is_empty() {
            let full = self.root.join(s.native_rel);
            let full_lossy = full.to_string_lossy();
            for f in &self.excluded {
                if f.matches_either(s.rel, &full_lossy)? {
                    return Ok(false);
                }
            }
        }
        if let Some(p) = &self.predicate
            && !p.matches(s)?
        {
            return Ok(false);
        }
        Ok(true)
    }
    #[cfg(windows)]
    pub(in crate::fs) fn match_raw_pure(
        &self,
        parent_rel: &Path,
        scratch_rel: &mut PathBuf,
        scratch_name: &mut String,
        raw: &RawEntryView<'_>,
        depth: usize,
    ) -> Result<Option<MatchedRaw>> {
        let o = &self.opts;
        ensure!(
            !o.reject_links || !raw.is_reparse_point && !raw.is_symlink,
            "Link requires shell traversal"
        );
        if depth < o.min_depth || !raw.kind_matches(&o.entry_kind) {
            return Ok(None);
        }
        let size = raw.logical_size;
        if o.min_size.is_some_and(|v| size < v) || o.max_size.is_some_and(|v| size > v) {
            return Ok(None);
        }
        let mtime = raw.mtime_ns.div_euclid(1_000_000) as i64;
        if o.min_mtime_ms.is_some_and(|v| mtime < v) || o.max_mtime_ms.is_some_and(|v| mtime > v) {
            return Ok(None);
        }
        let info = raw.to_entry_info_without_name();
        let name_non_unicode = decode_utf16_into(raw.name_utf16, scratch_name);
        let mut built_rel = false;
        if self.needs_text {
            if self.needs_path_for_filter {
                use std::os::windows::ffi::OsStringExt;
                scratch_rel.clear();
                if !parent_rel.as_os_str().is_empty() {
                    scratch_rel.push(parent_rel);
                }
                scratch_rel.push(std::ffi::OsString::from_wide(raw.name_utf16));
                built_rel = true;
                let rel_norm = lossy_normalized(scratch_rel);
                let s = Subject {
                    info: &info,
                    root: &self.root,
                    rel: &rel_norm,
                    native_rel: scratch_rel,
                    name: scratch_name.as_str(),
                    empty: false,
                    prefix: o.path_prefix.as_deref(),
                };
                if !self.matches_text_filters(&s)? {
                    return Ok(None);
                }
            } else {
                let s = Subject {
                    info: &info,
                    root: &self.root,
                    rel: "",
                    native_rel: Path::new(""),
                    name: scratch_name.as_str(),
                    empty: false,
                    prefix: o.path_prefix.as_deref(),
                };
                if !self.matches_text_filters(&s)? {
                    return Ok(None);
                }
            }
        } else if let Some(predicate) = &self.predicate {
            let s = Subject {
                info: &info,
                root: &self.root,
                rel: "",
                native_rel: Path::new(""),
                name: "",
                empty: false,
                prefix: o.path_prefix.as_deref(),
            };
            if !predicate.matches(&s)? {
                return Ok(None);
            }
        }
        let parent_non_unicode = parent_rel.to_str().is_none();
        let non_unicode = parent_non_unicode || name_non_unicode;
        let rel_path = if parent_rel.as_os_str().is_empty() {
            scratch_name.clone()
        } else if built_rel {
            lossy_normalized(scratch_rel).into_owned()
        } else if !non_unicode {
            let parent_norm = lossy_normalized(parent_rel);
            let mut out = String::with_capacity(parent_norm.len() + 1 + scratch_name.len());
            out.push_str(&parent_norm);
            out.push('/');
            out.push_str(scratch_name);
            out
        } else {
            use std::os::windows::ffi::OsStringExt;
            scratch_rel.clear();
            scratch_rel.push(parent_rel);
            scratch_rel.push(std::ffi::OsString::from_wide(raw.name_utf16));
            lossy_normalized(scratch_rel).into_owned()
        };
        Ok(Some(MatchedRaw {
            rel_path,
            name: scratch_name.clone(),
            name_utf16: raw.name_utf16.to_vec(),
            is_dir: raw.is_dir,
            is_symlink: raw.is_symlink,
            is_hidden: raw.is_hidden,
            attributes: raw.attributes,
            size,
            allocated_bytes: raw.allocated_size,
            mtime_ns: raw.mtime_ns,
            mtime_ms: mtime,
            non_unicode,
        }))
    }
    #[cfg(windows)]
    pub(in crate::fs) fn record_matched_into(
        &self,
        a: &mut Accumulator,
        m: MatchedRaw,
        order: &[usize],
    ) -> Result<()> {
        let o = &self.opts;
        a.count += 1;
        if self.cap == 0 {
            return Ok(());
        }
        let text_key = |s: &str| {
            SortKey::Text(if o.powershell_order {
                platform::ps_sort_key(s)
            } else {
                s.as_bytes().to_vec()
            })
        };
        let key = match o.sort_by.as_str() {
            "name" => text_key(&m.name),
            "path" => text_key(&m.rel_path),
            "size" => SortKey::Number(if o.powershell_order && m.is_dir {
                -1
            } else {
                m.size.into()
            }),
            "allocated" => SortKey::Number(m.allocated_bytes.into()),
            "mtime" => SortKey::Number(m.mtime_ns),
            _ => SortKey::Order,
        };
        match &a.rows {
            Rows::Top(h)
                if h.len() == self.cap
                    && h.peek().is_some_and(|last| {
                        Ranked::cmp_parts(&key, order, o.descending, last).is_ge()
                    }) =>
            {
                return Ok(());
            }
            Rows::Bottom(h)
                if h.len() == self.cap
                    && h.peek().is_some_and(|Reverse(first)| {
                        Ranked::cmp_parts(&key, order, o.descending, first).is_le()
                    }) =>
            {
                return Ok(());
            }
            _ => {}
        }
        let row = Ranked {
            key,
            order: order.to_vec(),
            descending: o.descending,
            non_unicode: m.non_unicode,
            entry: TreeQueryEntry {
                mtime_ms: m.mtime_ms,
                rel_path: m.rel_path,
                is_dir: m.is_dir,
                is_symlink: m.is_symlink,
                is_hidden: m.is_hidden,
                attributes: Some(m.attributes),
                size: m.size,
                allocated_bytes: m.allocated_bytes,
            },
        };
        a.rows.push(row, self.cap, self.ordered);
        Ok(())
    }
    #[allow(clippy::too_many_arguments)]
    pub(super) fn record_into_checked(
        &self,
        a: &mut Accumulator,
        rel: &Path,
        info: &DirEntryInfo,
        order: &[usize],
        size: u64,
        mtime: i64,
        empty: bool,
    ) -> Result<()> {
        let o = &self.opts;
        if self.needs_text {
            let path = lossy_normalized(rel);
            let name = info.name.to_string_lossy();
            let s = Subject {
                info,
                root: &self.root,
                rel: &path,
                native_rel: rel,
                name: &name,
                empty,
                prefix: o.path_prefix.as_deref(),
            };
            if !self.matches_text_filters(&s)? {
                return Ok(());
            }
        } else if let Some(predicate) = &self.predicate {
            let s = Subject {
                info,
                root: &self.root,
                rel: "",
                native_rel: rel,
                name: "",
                empty,
                prefix: o.path_prefix.as_deref(),
            };
            if !predicate.matches(&s)? {
                return Ok(());
            }
        }
        a.count += 1;
        if let Some(target) = self.early_stop_target
            && self
                .early_stop_count
                .fetch_add(1, std::sync::atomic::Ordering::AcqRel)
                + 1
                >= target
        {
            self.early_stop_reached
                .store(true, std::sync::atomic::Ordering::Release);
        }
        match o.mode.as_str() {
            "count" => {}
            "measure" => {
                let m = &mut a.stats;
                if !o.powershell_order || !info.is_dir {
                    m.count += 1;
                    m.sum += size;
                    m.min = Some(m.min.unwrap_or(size).min(size));
                    m.max = Some(m.max.unwrap_or(size).max(size));
                }
            }
            "group_ext" => {
                let name = info.name.to_string_lossy();
                let key = extension_of(&name);
                let row = a
                    .groups
                    .entry(key.to_lowercase())
                    .or_insert_with(|| GroupRow {
                        key: key.into(),
                        ..Default::default()
                    });
                row.count += 1;
                row.total_size += size;
            }
            _ => {
                if self.streaming_spill {
                    #[cfg(unix)]
                    ensure!(
                        rel.to_str().is_some() && info.name.to_str().is_some(),
                        "Non-Unicode filename"
                    );
                    let formatter = self.spill.as_ref().unwrap();
                    let rel_str = lossy_normalized(rel);
                    #[cfg(unix)]
                    ensure!(
                        !rel_str.contains('\r'),
                        "Carriage return in filename requires terminal folding"
                    );
                    if let Some(sink) = &mut a.sink {
                        a.spill_buf.clear();
                        formatter.push_entry(&rel_str, info.is_dir, &mut a.spill_buf);
                        sink.write_bytes(&a.spill_buf)?;
                    } else {
                        formatter.push_entry(&rel_str, info.is_dir, &mut a.spill_buf);
                    }
                    return Ok(());
                }
                if self.cap == 0 {
                    return Ok(());
                }
                let text_key = |s: &str| {
                    SortKey::Text(if o.powershell_order {
                        platform::ps_sort_key(s)
                    } else {
                        s.as_bytes().to_vec()
                    })
                };
                let key = match o.sort_by.as_str() {
                    "name" => text_key(&info.name.to_string_lossy()),
                    "path" => text_key(&lossy_normalized(rel)),
                    "size" => SortKey::Number(if o.powershell_order && info.is_dir {
                        -1
                    } else {
                        size.into()
                    }),
                    "allocated" => SortKey::Number(info.allocated_size.into()),
                    "mtime" => SortKey::Number(info.mtime_ns),
                    _ => SortKey::Order,
                };
                match &a.rows {
                    Rows::Top(h)
                        if h.len() == self.cap
                            && h.peek().is_some_and(|last| {
                                Ranked::cmp_parts(&key, order, o.descending, last).is_ge()
                            }) =>
                    {
                        return Ok(());
                    }
                    Rows::Bottom(h)
                        if h.len() == self.cap
                            && h.peek().is_some_and(|Reverse(first)| {
                                Ranked::cmp_parts(&key, order, o.descending, first).is_le()
                            }) =>
                    {
                        return Ok(());
                    }
                    _ => {}
                }
                let non_unicode = rel.to_str().is_none() || info.name.to_str().is_none();
                let row = Ranked {
                    key,
                    order: order.to_vec(),
                    descending: o.descending,
                    non_unicode,
                    entry: TreeQueryEntry {
                        mtime_ms: mtime,
                        rel_path: lossy_normalized(rel).into_owned(),
                        is_dir: info.is_dir,
                        is_symlink: info.is_symlink,
                        is_hidden: info.is_hidden,
                        #[cfg(windows)]
                        attributes: info.attributes,
                        size,
                        allocated_bytes: info.allocated_size,
                    },
                };
                a.rows.push(row, self.cap, self.ordered);
            }
        }
        Ok(())
    }
    pub(in crate::fs) fn merge_into(
        &self,
        dst: &mut Accumulator,
        batch: Accumulator,
    ) -> Result<()> {
        if batch.count == 0 && batch.spill_buf.is_empty() {
            return Ok(());
        }
        dst.count += batch.count;
        match self.opts.mode.as_str() {
            "entries" => {
                if self.streaming_spill {
                    if let Some(sink) = &mut dst.sink {
                        if !batch.spill_buf.is_empty() {
                            sink.write_bytes(&batch.spill_buf)?;
                        }
                    } else if !batch.spill_buf.is_empty() {
                        if batch.spill_buf.len() > dst.spill_buf.len() {
                            let mut combined = batch.spill_buf;
                            combined.extend_from_slice(&dst.spill_buf);
                            dst.spill_buf = combined;
                        } else {
                            dst.spill_buf.extend_from_slice(&batch.spill_buf);
                        }
                    }
                    return Ok(());
                }
                match (&mut dst.rows, batch.rows) {
                    (Rows::All(dst_v), Rows::All(mut src_v))
                        if src_v.len() <= self.cap.saturating_sub(dst_v.len()) =>
                    {
                        if src_v.len() > dst_v.len() {
                            std::mem::swap(dst_v, &mut src_v);
                        }
                        dst_v.extend(src_v);
                    }
                    (_, src) => {
                        for row in src.into_vec() {
                            dst.rows.push(row, self.cap, self.ordered);
                        }
                    }
                }
            }
            "measure" => {
                let m = &mut dst.stats;
                m.count += batch.stats.count;
                m.sum += batch.stats.sum;
                if let (Some(min), Some(max)) = (batch.stats.min, batch.stats.max) {
                    m.min = Some(m.min.unwrap_or(min).min(min));
                    m.max = Some(m.max.unwrap_or(max).max(max));
                }
            }
            "group_ext" => {
                for (key, group) in batch.groups {
                    dst.groups
                        .entry(key)
                        .and_modify(|g| {
                            g.count += group.count;
                            g.total_size += group.total_size;
                        })
                        .or_insert(group);
                }
            }
            _ => {}
        }
        Ok(())
    }
    pub(super) fn flush_streaming_spill(&self, batch: &mut Accumulator) -> Result<()> {
        if self.streaming_spill && batch.spill_buf.len() >= STREAMING_SPILL_FLUSH_BYTES {
            let mut a = self.result.lock().unwrap();
            a.count += batch.count;
            batch.count = 0;
            if let Some(sink) = &mut a.sink {
                sink.write_bytes(&batch.spill_buf)?;
            }
            batch.spill_buf.clear();
        }
        Ok(())
    }
    pub(in crate::fs) fn merge_directory(&self, batch: Accumulator) -> Result<()> {
        if batch.count == 0 && batch.spill_buf.is_empty() {
            return Ok(());
        }
        let mut a = self.result.lock().unwrap();
        self.merge_into(&mut a, batch)
    }
    #[cfg(windows)]
    pub(in crate::fs) fn mark_early_stopped(&self) {
        self.early_stopped.store(true, Relaxed);
    }
    #[cfg(test)]
    pub fn finish(self, backend: &str) -> Result<TreeQueryResult> {
        self.finish_with_cancel(backend, &AtomicBool::new(false))
    }
    pub(in crate::fs) fn finish_with_cancel(
        self,
        backend: &str,
        cancel: &AtomicBool,
    ) -> Result<TreeQueryResult> {
        self.finish_locked(backend, cancel)
    }
    pub(super) fn finish_locked(
        &self,
        backend: &str,
        cancel: &AtomicBool,
    ) -> Result<TreeQueryResult> {
        check_cancel(cancel)?;
        let a = std::mem::take(&mut *self.result.lock().unwrap());
        let o = &self.opts;
        let early_stopped = self.early_stopped.load(Relaxed);
        if let Some(sink) = a.sink {
            return Ok(TreeQueryResult {
                backend: backend.into(),
                root: self.root.to_string_lossy().into_owned(),
                entries: Vec::new(),
                total_matched: a.count,
                measure: None,
                groups: Vec::new(),
                truncated: false,
                early_stopped,
                spill: Some(sink.finish()?),
            });
        }
        let requested = if let (Some(n), None, 0) = (o.tail, o.limit, o.skip) {
            n.min(a.count as usize)
        } else if o.tail.is_some() {
            a.count as usize
        } else {
            o.limit.map_or(a.count as usize, |n| {
                n.saturating_add(o.skip).min(a.count as usize)
            })
        };
        let truncated = o.mode == "entries" && requested > a.rows.len();
        let mut ranked = a.rows.into_vec();
        if self.ordered {
            check_cancel(cancel)?;
            ranked.sort_unstable();
            check_cancel(cancel)?;
        }
        let end = ranked
            .len()
            .min(o.skip.saturating_add(o.limit.unwrap_or(usize::MAX)));
        let start = o
            .skip
            .min(end)
            .max(end.saturating_sub(o.tail.unwrap_or(usize::MAX)));
        if let (Some(spill_opts), Some(formatter)) = (o.spill.as_ref(), self.spill.as_ref()) {
            let mut sink = SpillSink::new(spill_opts);
            let mut line = Vec::with_capacity(256);
            for (idx, row) in ranked.drain(start..end).enumerate() {
                if idx & 1023 == 0 {
                    check_cancel(cancel)?;
                }
                #[cfg(unix)]
                {
                    ensure!(!row.non_unicode, "Non-Unicode filename");
                    ensure!(
                        !row.entry.rel_path.contains('\r'),
                        "Carriage return in filename requires terminal folding"
                    );
                }
                line.clear();
                formatter.push_entry(&row.entry.rel_path, row.entry.is_dir, &mut line);
                sink.write_bytes(&line)?;
            }
            check_cancel(cancel)?;
            return Ok(TreeQueryResult {
                backend: backend.into(),
                root: self.root.to_string_lossy().into_owned(),
                entries: Vec::new(),
                total_matched: a.count,
                measure: None,
                groups: Vec::new(),
                truncated,
                early_stopped,
                spill: Some(sink.finish()?),
            });
        }
        let mut entries = Vec::with_capacity(end.saturating_sub(start));
        for (idx, row) in ranked.drain(start..end).enumerate() {
            if idx & 1023 == 0 {
                check_cancel(cancel)?;
            }
            ensure!(!row.non_unicode, "Non-Unicode filename");
            entries.push(row.entry);
        }
        check_cancel(cancel)?;
        let mut stats = a.stats;
        stats.avg = (stats.count > 0).then(|| stats.sum as f64 / stats.count as f64);
        Ok(TreeQueryResult {
            backend: backend.into(),
            root: self.root.to_string_lossy().into_owned(),
            entries,
            total_matched: a.count,
            measure: (o.mode == "measure").then_some(stats),
            groups: a.groups.into_values().collect(),
            truncated,
            early_stopped,
            spill: None,
        })
    }
}

pub fn tree_query(
    path: &Path,
    opts: &TreeQueryOptions,
    cancel: &AtomicBool,
    pool: &rayon::ThreadPool,
) -> Result<TreeQueryResult> {
    check_cancel(cancel)?;
    let root = platform::long_path(&std::path::absolute(path)?);
    let info = platform::entry_info(&root)?;
    let query = Query::new(&root, opts)?;
    if opts.min_depth == 0 {
        query.record(Path::new(""), &info, 0, &[], || {
            Ok(std::fs::read_dir(&root)?.next().is_none())
        })?;
    }
    if info.traversable() && opts.max_depth != Some(0) {
        if query.unordered_early_stop_reached()
            || query
                .traversal_early_stop_target
                .is_some_and(|k| query.result.lock().unwrap().count as usize >= k)
        {
            query.note_early_stop_skip();
            return query.finish_with_cancel(platform::DIRECTORY_BACKEND, cancel);
        }
        let workspace = super::super::workspace::workspace_root(&root);
        let rules =
            if opts.respect_gitignore && (!opts.require_git || workspace.join(".git").exists()) {
                let Some(rules) = Rules::before(&workspace, &root) else {
                    return query.finish_with_cancel(platform::DIRECTORY_BACKEND, cancel);
                };
                Some(rules)
            } else {
                None
            };
        return query.walk(rules, cancel, pool);
    }
    query.finish_with_cancel(platform::DIRECTORY_BACKEND, cancel)
}
