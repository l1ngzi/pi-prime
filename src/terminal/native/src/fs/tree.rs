use super::check_cancel;
use super::platform::{self, DirEntryInfo};
use super::spill::{SpillFormatter, SpillOptions, SpillResult, SpillSink};
use super::workspace::Rules;
use anyhow::{Result, ensure};
use globset::{GlobBuilder, GlobMatcher};
use rayon::prelude::*;
use regex::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
use std::cmp::{Ordering, Reverse};
use std::collections::{BTreeMap, BinaryHeap};
use std::path::{Path, PathBuf};
use std::sync::{
    Mutex,
    atomic::{AtomicBool, AtomicUsize, Ordering::Relaxed},
};

pub(super) const INLINE_DIRS: usize = 64;
const MAX_PARALLEL_DISK_WALKS: usize = 4;
const STREAMING_SPILL_FLUSH_BYTES: usize = 64 * 1024;
pub(super) static ACTIVE_DISK_WALKS: AtomicUsize = AtomicUsize::new(0);

pub(super) struct DiskWalkGuard;
impl DiskWalkGuard {
    pub(super) fn enter() -> Self {
        ACTIVE_DISK_WALKS.fetch_add(1, Relaxed);
        Self
    }
}
impl Drop for DiskWalkGuard {
    fn drop(&mut self) {
        ACTIVE_DISK_WALKS.fetch_sub(1, Relaxed);
    }
}

#[derive(Clone, Deserialize, Serialize)]
pub struct GlobFilter {
    pub pattern: String,
    pub case_sensitive: bool,
    #[serde(default)]
    pub negate: bool,
}
pub type RegexFilter = GlobFilter;

#[derive(Clone, Deserialize, Serialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum Predicate {
    All {
        terms: Vec<Predicate>,
    },
    Any {
        terms: Vec<Predicate>,
    },
    Not {
        term: Box<Predicate>,
    },
    Text {
        field: String,
        filter: GlobFilter,
        regex: bool,
    },
    Range {
        field: String,
        min: Option<i64>,
        max: Option<i64>,
    },
    Kind {
        value: String,
    },
    Empty,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(default)]
pub struct TreeQueryOptions {
    pub min_depth: usize,
    pub max_depth: Option<usize>,
    pub entry_kind: String,
    pub skip_dotfiles: bool,
    pub skip_win_hidden: bool,
    #[serde(default)]
    pub skip_win_system: bool,
    #[serde(default)]
    pub glob_overrides_hidden_files: bool,
    pub respect_gitignore: bool,
    pub require_git: bool,
    pub name_globs: Vec<GlobFilter>,
    pub all_name_globs: Vec<GlobFilter>,
    pub path_globs: Vec<GlobFilter>,
    pub name_regex: Option<RegexFilter>,
    pub path_regex: Option<RegexFilter>,
    pub exclude_path_regex: Vec<RegexFilter>,
    pub exclude_dir_globs: Vec<GlobFilter>,
    pub extensions: Vec<String>,
    pub exclude_extensions: Vec<String>,
    pub min_size: Option<u64>,
    pub max_size: Option<u64>,
    pub min_mtime_ms: Option<i64>,
    pub max_mtime_ms: Option<i64>,
    pub empty_only: bool,
    pub mode: String,
    pub sort_by: String,
    pub descending: bool,
    pub skip: usize,
    pub limit: Option<usize>,
    pub tail: Option<usize>,
    pub max_collect: Option<usize>,
    // Compound shell predicates retain their boolean structure through pushdown.
    pub predicate: Option<Predicate>,
    pub powershell_order: bool,
    pub directory_order: bool,
    pub sort_directory_names: bool,
    pub ignore_errors: bool,
    pub path_prefix: Option<String>,
    pub reject_links: bool,
    #[serde(default)]
    pub spill: Option<SpillOptions>,
}
impl Default for TreeQueryOptions {
    fn default() -> Self {
        Self {
            min_depth: 1,
            max_depth: None,
            entry_kind: "all".into(),
            skip_dotfiles: false,
            skip_win_hidden: false,
            skip_win_system: false,
            glob_overrides_hidden_files: false,
            respect_gitignore: false,
            require_git: false,
            name_globs: vec![],
            all_name_globs: vec![],
            path_globs: vec![],
            name_regex: None,
            path_regex: None,
            exclude_path_regex: vec![],
            exclude_dir_globs: vec![],
            extensions: vec![],
            exclude_extensions: vec![],
            min_size: None,
            max_size: None,
            min_mtime_ms: None,
            max_mtime_ms: None,
            empty_only: false,
            mode: "entries".into(),
            sort_by: "none".into(),
            descending: false,
            skip: 0,
            limit: None,
            tail: None,
            max_collect: Some(2_000_000),
            predicate: None,
            powershell_order: false,
            directory_order: false,
            sort_directory_names: false,
            ignore_errors: false,
            path_prefix: None,
            reject_links: false,
            spill: None,
        }
    }
}

#[derive(Serialize, Deserialize, Debug)]
pub struct TreeQueryEntry {
    pub rel_path: String,
    pub is_dir: bool,
    pub is_symlink: bool,
    pub is_hidden: bool,
    #[cfg(windows)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attributes: Option<u32>,
    pub size: u64,
    pub allocated_bytes: u64,
    pub mtime_ms: i64,
}
#[derive(Default, Serialize, Deserialize)]
pub struct MeasureStats {
    pub count: u64,
    pub sum: u64,
    pub min: Option<u64>,
    pub max: Option<u64>,
    pub avg: Option<f64>,
}
#[derive(Default, Serialize, Deserialize)]
pub struct GroupRow {
    pub key: String,
    pub count: u64,
    pub total_size: u64,
}
#[derive(Serialize, Deserialize)]
pub struct TreeQueryResult {
    pub backend: String,
    pub root: String,
    pub entries: Vec<TreeQueryEntry>,
    pub total_matched: u64,
    pub measure: Option<MeasureStats>,
    pub groups: Vec<GroupRow>,
    pub truncated: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spill: Option<SpillResult>,
}

enum Test {
    Glob(GlobMatcher),
    Regex(Regex),
}
struct Filter {
    test: Test,
    negate: bool,
}
impl Filter {
    fn build(f: &GlobFilter, regex: bool) -> Result<Self> {
        let test = if regex {
            Test::Regex(
                RegexBuilder::new(&f.pattern)
                    .case_insensitive(!f.case_sensitive)
                    .build()?,
            )
        } else {
            Test::Glob(
                GlobBuilder::new(&f.pattern)
                    .case_insensitive(!f.case_sensitive)
                    .backslash_escape(false)
                    .build()?
                    .compile_matcher(),
            )
        };
        Ok(Self {
            test,
            negate: f.negate,
        })
    }
    fn raw(&self, s: &str) -> bool {
        match &self.test {
            Test::Glob(g) => g.is_match(s),
            Test::Regex(r) => r.is_match(s),
        }
    }
    fn matches(&self, s: &str) -> bool {
        self.raw(s) != self.negate
    }
    fn matches_either(&self, a: &str, b: &str) -> bool {
        (self.raw(a) || self.raw(b)) != self.negate
    }
}
fn entry_mtime(info: &DirEntryInfo) -> i64 {
    info.mtime_ns.div_euclid(1_000_000) as i64
}
fn entry_kind_matches(info: &DirEntryInfo, k: &str) -> bool {
    match k {
        "all" => true,
        "files" => info.searchable(),
        "dirs" => info.traversable(),
        "symlinks" => info.is_symlink,
        "ps_dirs" => info.is_dir,
        "ps_files" => !info.is_dir,
        _ => false,
    }
}
fn extension_of(name: &str) -> &str {
    name.rfind('.')
        .filter(|&i| i + 1 < name.len())
        .map_or("", |i| &name[i..])
}

struct Subject<'a> {
    info: &'a DirEntryInfo,
    rel: &'a str,
    native_rel: &'a Path,
    name: &'a str,
    root: &'a Path,
    empty: bool,
    prefix: Option<&'a str>,
}
impl Subject<'_> {
    fn mtime(&self) -> i64 {
        entry_mtime(self.info)
    }
    fn kind(&self, k: &str) -> bool {
        entry_kind_matches(self.info, k)
    }
    fn extension(&self) -> &str {
        extension_of(self.name)
    }
    fn shell_path(&self) -> String {
        let base = self.prefix.unwrap_or(".");
        if self.rel.is_empty() {
            base.into()
        } else {
            format!(
                "{}{sep}{}",
                base,
                self.rel,
                sep = if base.ends_with('/') { "" } else { "/" }
            )
        }
    }
}
enum Expr {
    All(Vec<Self>),
    Any(Vec<Self>),
    Not(Box<Self>),
    Text(String, Filter),
    Range(String, Option<i64>, Option<i64>),
    Kind(String),
    Empty,
}
impl Expr {
    fn compile(p: &Predicate) -> Result<Self> {
        Ok(match p {
            Predicate::All { terms } => {
                Self::All(terms.iter().map(Self::compile).collect::<Result<_>>()?)
            }
            Predicate::Any { terms } => {
                Self::Any(terms.iter().map(Self::compile).collect::<Result<_>>()?)
            }
            Predicate::Not { term } => Self::Not(Box::new(Self::compile(term)?)),
            Predicate::Text {
                field,
                filter,
                regex,
            } => Self::Text(field.clone(), Filter::build(filter, *regex)?),
            Predicate::Range { field, min, max } => Self::Range(field.clone(), *min, *max),
            Predicate::Kind { value } => Self::Kind(value.clone()),
            Predicate::Empty => Self::Empty,
        })
    }
    fn needs_empty(&self) -> bool {
        match self {
            Self::Empty => true,
            Self::Not(e) => e.needs_empty(),
            Self::All(v) | Self::Any(v) => v.iter().any(Self::needs_empty),
            _ => false,
        }
    }
    fn needs_text(&self) -> bool {
        match self {
            Self::Text(_, _) => true,
            Self::Not(e) => e.needs_text(),
            Self::All(v) | Self::Any(v) => v.iter().any(Self::needs_text),
            _ => false,
        }
    }
    fn matches(&self, s: &Subject) -> bool {
        match self {
            Self::All(v) => v.iter().all(|e| e.matches(s)),
            Self::Any(v) => v.iter().any(|e| e.matches(s)),
            Self::Not(e) => !e.matches(s),
            Self::Kind(k) => s.kind(k),
            Self::Empty => s.empty,
            Self::Range(field, min, max) => {
                let n = match field.as_str() {
                    "mtime" => s.mtime(),
                    "length" if s.info.is_dir => return false,
                    _ => s.info.logical_size as i64,
                };
                min.is_none_or(|v| n >= v) && max.is_none_or(|v| n <= v)
            }
            Self::Text(field, f) => match field.as_str() {
                "name" => f.matches(s.name),
                "extension" => f.matches(s.extension()),
                "path" => f.matches(s.rel),
                "shell_path" => f.matches(&s.shell_path()),
                "fullname" => f.matches(&s.root.join(s.native_rel).to_string_lossy()),
                "directoryname" => {
                    !s.info.is_dir
                        && s.root
                            .join(s.native_rel)
                            .parent()
                            .is_some_and(|p| f.matches(&p.to_string_lossy()))
                }
                _ => false,
            },
        }
    }
}

#[derive(PartialEq, Eq, PartialOrd, Ord)]
enum SortKey {
    Order,
    Text(Vec<u8>),
    Number(i128),
}
struct Ranked {
    key: SortKey,
    order: Vec<usize>,
    descending: bool,
    non_unicode: bool,
    entry: TreeQueryEntry,
}
impl Ranked {
    fn cmp_parts(key: &SortKey, order: &[usize], descending: bool, other: &Self) -> Ordering {
        let cmp = key.cmp(&other.key);
        (if descending { cmp.reverse() } else { cmp }).then_with(|| order.cmp(&other.order))
    }
}
impl Ord for Ranked {
    fn cmp(&self, other: &Self) -> Ordering {
        Self::cmp_parts(&self.key, &self.order, self.descending, other)
    }
}
impl PartialOrd for Ranked {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}
impl PartialEq for Ranked {
    fn eq(&self, other: &Self) -> bool {
        self.cmp(other).is_eq()
    }
}
impl Eq for Ranked {}
enum Rows {
    All(Vec<Ranked>),
    Top(BinaryHeap<Ranked>),
    Bottom(BinaryHeap<Reverse<Ranked>>),
}
impl Rows {
    fn len(&self) -> usize {
        match self {
            Self::All(v) => v.len(),
            Self::Top(h) => h.len(),
            Self::Bottom(h) => h.len(),
        }
    }
    fn push(&mut self, row: Ranked, cap: usize, ordered: bool) {
        if let Self::All(v) = self {
            if v.len() < cap {
                v.push(row);
                return;
            }
            if !ordered {
                return;
            }
            // Only pay for a heap if a full listing actually exceeds its safety cap.
            *self = Self::Top(std::mem::take(v).into());
        }
        match self {
            Self::Top(h) => {
                if h.len() < cap {
                    h.push(row);
                } else if h.peek().is_some_and(|last| row < *last) {
                    *h.peek_mut().unwrap() = row;
                }
            }
            Self::Bottom(h) => {
                if h.len() < cap {
                    h.push(Reverse(row));
                } else if h.peek().is_some_and(|Reverse(first)| row > *first) {
                    *h.peek_mut().unwrap() = Reverse(row);
                }
            }
            Self::All(_) => {}
        }
    }
    fn into_vec(self) -> Vec<Ranked> {
        match self {
            Self::All(v) => v,
            Self::Top(h) => h.into_vec(),
            Self::Bottom(h) => h.into_vec().into_iter().map(|Reverse(r)| r).collect(),
        }
    }
}
impl Default for Rows {
    fn default() -> Self {
        Self::All(Vec::new())
    }
}
#[derive(Default)]
pub(super) struct Accumulator {
    count: u64,
    stats: MeasureStats,
    groups: BTreeMap<String, GroupRow>,
    rows: Rows,
    spill_buf: Vec<u8>,
    sink: Option<SpillSink>,
}
#[cfg(windows)]
pub(super) struct RawEntryView<'a> {
    pub name_utf16: &'a [u16],
    pub attributes: u32,
    pub is_dir: bool,
    pub is_reparse_point: bool,
    pub is_symlink: bool,
    pub is_hidden: bool,
    pub logical_size: u64,
    pub allocated_size: u64,
    pub mtime_ns: i128,
}
#[cfg(windows)]
impl<'a> RawEntryView<'a> {
    #[inline]
    pub fn from_platform(raw: &'a platform::RawDirEntry<'a>) -> Self {
        Self {
            name_utf16: raw.name_utf16,
            attributes: raw.attributes,
            is_dir: raw.is_dir(),
            is_reparse_point: raw.is_reparse_point(),
            is_symlink: raw.is_symlink(),
            is_hidden: raw.is_hidden(),
            logical_size: raw.logical_size,
            allocated_size: raw.allocated_size,
            mtime_ns: raw.mtime_ns,
        }
    }
    #[inline]
    pub fn is_system(&self) -> bool {
        self.attributes & winapi::um::winnt::FILE_ATTRIBUTE_SYSTEM != 0
    }
    #[inline]
    pub fn traversable(&self) -> bool {
        self.is_dir && !self.is_symlink && !self.is_reparse_point
    }
    #[inline]
    pub fn searchable(&self) -> bool {
        !self.is_dir && !self.is_symlink && !self.is_reparse_point
    }
    #[inline]
    fn kind_matches(&self, k: &str) -> bool {
        match k {
            "all" => true,
            "files" => self.searchable(),
            "dirs" => self.traversable(),
            "symlinks" => self.is_symlink,
            "ps_dirs" => self.is_dir,
            "ps_files" => !self.is_dir,
            _ => false,
        }
    }
    fn to_entry_info_without_name(&self) -> DirEntryInfo {
        DirEntryInfo {
            name: std::ffi::OsString::new(),
            attributes: Some(self.attributes),
            is_dir: self.is_dir,
            is_file: !self.is_dir,
            is_symlink: self.is_symlink,
            is_reparse_point: self.is_reparse_point,
            is_hidden: self.is_hidden,
            logical_size: self.logical_size,
            allocated_size: self.allocated_size,
            mtime_ns: self.mtime_ns,
            file_id: None,
            nlink: None,
        }
    }
    fn to_entry_info(&self) -> DirEntryInfo {
        use std::os::windows::ffi::OsStringExt;
        let mut info = self.to_entry_info_without_name();
        info.name = std::ffi::OsString::from_wide(self.name_utf16);
        info
    }
}
#[cfg(windows)]
fn record_group_ext_utf16(groups: &mut BTreeMap<String, GroupRow>, name_utf16: &[u16], size: u64) {
    let ext_slice = name_utf16
        .iter()
        .rposition(|&u| u == 46)
        .filter(|&i| i + 1 < name_utf16.len())
        .map(|i| &name_utf16[i..]);
    let Some(ext_units) = ext_slice else {
        if let Some(row) = groups.get_mut("") {
            row.count += 1;
            row.total_size += size;
        } else {
            groups.insert(
                String::new(),
                GroupRow {
                    key: String::new(),
                    count: 1,
                    total_size: size,
                },
            );
        }
        return;
    };
    if ext_units.len() <= 32 && ext_units.iter().all(|&u| u < 128) {
        let mut lower_buf = [0u8; 32];
        let mut raw_buf = [0u8; 32];
        for (i, &u) in ext_units.iter().enumerate() {
            let b = u as u8;
            raw_buf[i] = b;
            lower_buf[i] = b.to_ascii_lowercase();
        }
        // All bytes are validated ASCII (< 128).
        let lower = unsafe { std::str::from_utf8_unchecked(&lower_buf[..ext_units.len()]) };
        let raw = unsafe { std::str::from_utf8_unchecked(&raw_buf[..ext_units.len()]) };
        if let Some(row) = groups.get_mut(lower) {
            row.count += 1;
            row.total_size += size;
        } else {
            groups.insert(
                lower.to_owned(),
                GroupRow {
                    key: raw.to_owned(),
                    count: 1,
                    total_size: size,
                },
            );
        }
        return;
    }
    let raw = String::from_utf16_lossy(ext_units);
    let lower = raw.to_lowercase();
    let row = groups.entry(lower).or_insert_with(|| GroupRow {
        key: raw,
        ..Default::default()
    });
    row.count += 1;
    row.total_size += size;
}
struct Directory {
    rel: PathBuf,
    depth: usize,
    order: Vec<usize>,
    rules: Option<Rules>,
}
pub(super) struct Query {
    opts: TreeQueryOptions,
    root: PathBuf,
    predicate: Option<Expr>,
    names: Vec<Filter>,
    all: Vec<Filter>,
    paths: Vec<Filter>,
    dir_excludes: Vec<Filter>,
    name_regex: Option<Filter>,
    path_regex: Option<Filter>,
    excluded: Vec<Filter>,
    needs_empty: bool,
    needs_text: bool,
    cap: usize,
    tail_only: bool,
    pub(super) ordered: bool,
    spill: Option<SpillFormatter>,
    streaming_spill: bool,
    inline_dirs: AtomicUsize,
    result: Mutex<Accumulator>,
}

pub(super) fn normalized(path: &Path) -> Result<std::borrow::Cow<'_, str>> {
    let s = path
        .to_str()
        .ok_or_else(|| anyhow::anyhow!("Non-Unicode path"))?;
    Ok(if cfg!(windows) && s.contains('\\') {
        s.replace('\\', "/").into()
    } else {
        s.into()
    })
}

fn lossy_normalized(path: &Path) -> std::borrow::Cow<'_, str> {
    let s = path.to_string_lossy();
    if cfg!(windows) && s.contains('\\') {
        s.replace('\\', "/").into()
    } else {
        s
    }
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
        let list = |v: &[GlobFilter], regex| {
            v.iter()
                .map(|f| Filter::build(f, regex))
                .collect::<Result<Vec<_>>>()
        };
        let predicate = opts.predicate.as_ref().map(Expr::compile).transpose()?;
        let names = list(&opts.name_globs, false)?;
        let all = list(&opts.all_name_globs, false)?;
        let paths = list(&opts.path_globs, false)?;
        let dir_excludes = list(&opts.exclude_dir_globs, false)?;
        let excluded = list(&opts.exclude_path_regex, true)?;
        let name_regex = opts
            .name_regex
            .as_ref()
            .map(|f| Filter::build(f, true))
            .transpose()?;
        let path_regex = opts
            .path_regex
            .as_ref()
            .map(|f| Filter::build(f, true))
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
        let spill = (opts.mode == "entries")
            .then(|| opts.spill.as_ref().map(|s| SpillFormatter::new(root, s)))
            .flatten();
        let ordered = opts.mode == "entries"
            && (opts.sort_by != "none"
                || opts.powershell_order
                || opts.directory_order
                || opts.sort_directory_names
                || opts.limit.is_some()
                || opts.tail.is_some()
                || opts.skip > 0);
        let streaming_spill = spill.is_some() && !ordered;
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
        } else if cap < usize::MAX && (opts.limit.is_some() || opts.tail.is_some()) {
            result.rows = Rows::Top(BinaryHeap::new());
        }
        Ok(Self {
            root: root.to_path_buf(),
            opts: opts.clone(),
            cap,
            tail_only,
            ordered,
            spill,
            streaming_spill,
            inline_dirs: AtomicUsize::new(0),
            needs_empty: opts.empty_only || predicate.as_ref().is_some_and(Expr::needs_empty),
            needs_text,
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
    pub(super) fn new_accumulator(&self) -> Accumulator {
        let mut acc = Accumulator::default();
        if self.tail_only && self.cap < usize::MAX {
            acc.rows = Rows::Bottom(BinaryHeap::new());
        } else if !self.streaming_spill
            && self.cap < usize::MAX
            && (self.opts.limit.is_some() || self.opts.tail.is_some())
        {
            acc.rows = Rows::Top(BinaryHeap::new());
        }
        acc
    }
    pub fn prune(&self, rel: &Path, info: &DirEntryInfo) -> Result<bool> {
        let apply_hidden = !self.opts.glob_overrides_hidden_files || info.traversable();
        Ok(apply_hidden
            && self.opts.skip_dotfiles
            && info.name.as_encoded_bytes().starts_with(b".")
            || apply_hidden && self.opts.skip_win_hidden && info.is_hidden
            || self.opts.skip_win_system && info.is_system()
            || info.traversable() && !self.dir_excludes.is_empty() && {
                let name = info.name.to_string_lossy();
                let path = lossy_normalized(rel);
                self.dir_excludes
                    .iter()
                    .any(|f| f.matches_either(&name, &path))
            })
    }
    #[cfg(windows)]
    pub(super) fn needs_rel_path(&self) -> bool {
        self.needs_text || !self.dir_excludes.is_empty() || self.opts.mode == "entries"
    }
    #[cfg(windows)]
    pub(super) fn prune_raw(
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
                .any(|f| f.matches_either(&name, &path));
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
    pub(super) fn record_raw_into(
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
                if !predicate.matches(&s) {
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
    pub(super) fn record_into(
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
    #[allow(clippy::too_many_arguments)]
    fn record_into_checked(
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
            let ext = s.extension().trim_start_matches('.');
            let has_ext = |v: &[String]| {
                v.iter()
                    .any(|e| ext.eq_ignore_ascii_case(e.trim_start_matches('.')))
            };
            if !o.extensions.is_empty() && !has_ext(&o.extensions)
                || has_ext(&o.exclude_extensions)
                || !self.names.is_empty() && !self.names.iter().any(|f| f.matches(&name))
                || !self.all.iter().all(|f| f.matches(&name))
                || !self.paths.iter().all(|f| f.matches(&path))
                || self.name_regex.as_ref().is_some_and(|f| !f.matches(&name))
                || self.path_regex.as_ref().is_some_and(|f| !f.matches(&path))
                || self
                    .excluded
                    .iter()
                    .any(|f| f.matches_either(&path, &self.root.join(rel).to_string_lossy()))
                || self.predicate.as_ref().is_some_and(|p| !p.matches(&s))
            {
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
            if !predicate.matches(&s) {
                return Ok(());
            }
        }
        a.count += 1;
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
    pub(super) fn merge_into(&self, dst: &mut Accumulator, batch: Accumulator) -> Result<()> {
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
    fn flush_streaming_spill(&self, batch: &mut Accumulator) -> Result<()> {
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
    pub(super) fn merge_directory(&self, batch: Accumulator) -> Result<()> {
        if batch.count == 0 && batch.spill_buf.is_empty() {
            return Ok(());
        }
        let mut a = self.result.lock().unwrap();
        self.merge_into(&mut a, batch)
    }
    #[cfg_attr(not(any(windows, test)), allow(dead_code))]
    pub fn finish(self, backend: &str) -> Result<TreeQueryResult> {
        self.finish_with_cancel(backend, &AtomicBool::new(false))
    }
    fn finish_with_cancel(self, backend: &str, cancel: &AtomicBool) -> Result<TreeQueryResult> {
        self.finish_locked(backend, cancel)
    }
    fn finish_locked(&self, backend: &str, cancel: &AtomicBool) -> Result<TreeQueryResult> {
        check_cancel(cancel)?;
        let a = std::mem::take(&mut *self.result.lock().unwrap());
        let o = &self.opts;
        if let Some(sink) = a.sink {
            return Ok(TreeQueryResult {
                backend: backend.into(),
                root: self.root.to_string_lossy().into_owned(),
                entries: Vec::new(),
                total_matched: a.count,
                measure: None,
                groups: Vec::new(),
                truncated: false,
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
            return Ok(TreeQueryResult {
                backend: backend.into(),
                root: self.root.to_string_lossy().into_owned(),
                entries: Vec::new(),
                total_matched: a.count,
                measure: None,
                groups: Vec::new(),
                truncated,
                spill: Some(sink.finish()?),
            });
        }
        let entries = ranked
            .drain(start..end)
            .map(|row| {
                ensure!(!row.non_unicode, "Non-Unicode filename");
                Ok(row.entry)
            })
            .collect::<Result<_>>()?;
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
            spill: None,
        })
    }
    #[cfg(windows)]
    fn walk_windows_fast(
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
                    if let Err(err) = scan_res {
                        if ignore_errors && depth > 0 {
                            self.finish_zero_children();
                            continue;
                        }
                        self.fail(err);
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
            let visited = self.inline_dirs.fetch_add(1, Relaxed);
            if visited >= INLINE_DIRS {
                if !service_probed && !self.opts.respect_gitignore && self.opts.spill.is_none() {
                    service_probed = true;
                    let kind = platform::storage_kind(&self.root);
                    if kind != platform::StorageKind::Network {
                        let warm_only = kind != platform::StorageKind::Hdd;
                        if let Some(result) = super::win_service::query_tree(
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
            let scan_res = platform::scan_dir_handle_streaming(&handle, false, |raw| {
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
            if let Some(err) = visit_err {
                return Err(err);
            }
            if let Err(err) = scan_res {
                if self.opts.ignore_errors && depth > 0 {
                    continue;
                }
                return Err(err);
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

    fn visit_directory(
        &self,
        dir: Directory,
        cancel: &AtomicBool,
        acc: &mut Accumulator,
    ) -> Result<Vec<Directory>> {
        check_cancel(cancel)?;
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
        let items = match platform::scan_dir_entries(&dir, true) {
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
        Ok(children)
    }
    fn walk_parallel(
        &self,
        mut dir: Directory,
        cancel: &AtomicBool,
        acc: &mut Accumulator,
    ) -> Result<()> {
        let (depth, children) = loop {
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
    fn walk(
        self,
        rules: Option<Rules>,
        cancel: &AtomicBool,
        pool: &rayon::ThreadPool,
    ) -> Result<TreeQueryResult> {
        #[cfg(windows)]
        if !self.ordered && !self.opts.respect_gitignore && !self.opts.require_git {
            return self.walk_windows_fast(cancel, pool);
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
                        if let Some(result) = super::win_service::query_tree(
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
        let workspace = super::workspace::workspace_root(&root);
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fs::{pool, tests::Temp};
    static RUN: AtomicBool = AtomicBool::new(false);
    #[test]
    fn full_listing_sorts_once_above_one_hundred_thousand_and_keeps_a_bounded_sorted_prefix() {
        let mut o = TreeQueryOptions {
            sort_by: "size".into(),
            ..Default::default()
        };
        assert_eq!(o.max_collect, Some(2_000_000));
        let mut file = DirEntryInfo {
            name: "row".into(),
            is_file: true,
            ..Default::default()
        };
        for (n, cap) in [(150_001usize, 2_000_000usize), (10, 3)] {
            o.max_collect = Some(cap);
            let q = Query::new(Path::new("."), &o).unwrap();
            for i in (0..n).rev() {
                file.logical_size = i as u64;
                q.record(Path::new("row"), &file, 1, &[i], || Ok(false))
                    .unwrap();
            }
            assert_eq!(
                matches!(q.result.lock().unwrap().rows, Rows::All(_)),
                n <= cap
            );
            let r = q.finish("test").unwrap();
            assert_eq!(r.total_matched, n as u64);
            assert_eq!(r.truncated, n > cap);
            assert_eq!(r.entries.len(), n.min(cap));
            assert!(
                r.entries
                    .iter()
                    .enumerate()
                    .all(|(i, e)| e.size == i as u64)
            );
        }
    }

    #[cfg(windows)]
    #[test]
    fn system_only_entries_are_visible_unless_cmd_excludes_them() {
        use std::os::windows::ffi::OsStrExt;
        use winapi::um::{
            fileapi::SetFileAttributesW,
            winnt::{FILE_ATTRIBUTE_ARCHIVE, FILE_ATTRIBUTE_HIDDEN, FILE_ATTRIBUTE_SYSTEM},
        };
        let t = Temp::new();
        for (name, attrs) in [
            ("system", FILE_ATTRIBUTE_SYSTEM),
            ("archived", FILE_ATTRIBUTE_SYSTEM | FILE_ATTRIBUTE_ARCHIVE),
            ("hidden", FILE_ATTRIBUTE_SYSTEM | FILE_ATTRIBUTE_HIDDEN),
        ] {
            let path = t.write(name, "");
            let wide: Vec<_> = path.as_os_str().encode_wide().chain(Some(0)).collect();
            assert_ne!(unsafe { SetFileAttributesW(wide.as_ptr(), attrs) }, 0);
            let info = platform::entry_info(&path).unwrap();
            assert!(info.is_system());
            assert_eq!(info.is_hidden, name == "hidden");
        }
        t.write("visible", "");
        let pool = pool("attributes").unwrap();
        let mut o = TreeQueryOptions {
            skip_win_hidden: true,
            respect_gitignore: true,
            sort_by: "path".into(),
            ..Default::default()
        };
        let names = |o: &TreeQueryOptions| {
            tree_query(&t.0, o, &RUN, &pool)
                .unwrap()
                .entries
                .into_iter()
                .map(|e| e.rel_path)
                .collect::<Vec<_>>()
        };
        assert_eq!(names(&o), ["archived", "system", "visible"]);
        o.skip_win_system = true;
        assert_eq!(names(&o), ["visible"]);
        o.skip_win_hidden = false;
        o.skip_win_system = false;
        assert_eq!(names(&o), ["archived", "hidden", "system", "visible"]);
    }

    #[test]
    fn tree_aggregation_pruning_ignore_depth_hidden_and_bounded_top_k() {
        let t = Temp::new();
        for (name, n) in [
            ("src/a.ts", 9),
            ("src/b.ts", 6),
            ("src/c.ts", 7),
            ("skip/x.ts", 100),
            ("node_modules/y.ts", 77),
            (".git/object", 2),
            (".dot.ts", 1),
        ] {
            t.write(name, vec![b'a'; n]);
        }
        t.write(".gitignore", "node_modules/\n");
        let pool = pool("tree-test").unwrap();
        let mut o = TreeQueryOptions {
            entry_kind: "files".into(),
            sort_by: "size".into(),
            descending: true,
            skip: 1,
            limit: Some(1),
            extensions: vec![".TS".into()],
            exclude_dir_globs: vec![GlobFilter {
                pattern: "skip".into(),
                case_sensitive: true,
                negate: false,
            }],
            skip_dotfiles: true,
            respect_gitignore: true,
            ..Default::default()
        };
        let query = |o: &TreeQueryOptions| tree_query(&t.0, o, &RUN, &pool).unwrap();
        let r = query(&o);
        assert_eq!(r.total_matched, 3);
        assert_eq!(r.entries[0].rel_path, "src/c.ts");
        assert!(!r.truncated);
        o.mode = "measure".into();
        let r = query(&o);
        assert!(r.entries.is_empty());
        let m = r.measure.unwrap();
        assert_eq!((m.count, m.sum, m.min, m.max), (3, 22, Some(6), Some(9)));
        o.mode = "group_ext".into();
        let g = query(&o).groups;
        assert_eq!(
            (&g[0].key, g[0].count, g[0].total_size),
            (&".ts".to_string(), 3, 22)
        );
        o.mode = "count".into();
        o.respect_gitignore = false;
        assert_eq!(query(&o).total_matched, 4);
        o.max_depth = Some(1);
        o.skip_dotfiles = false;
        assert_eq!(query(&o).total_matched, 1);
        o.max_depth = None;
        o.mode = "entries".into();
        o.limit = None;
        o.skip = 0;
        o.max_collect = Some(2);
        let r = query(&o);
        assert!(r.truncated);
        assert_eq!(r.entries.len(), 2);
        o.limit = Some(1);
        o.skip = 1;
        o.max_collect = None;
        let q = Query::new(&t.0, &o).unwrap();
        let mut info = platform::entry_info(&t.0.join("src/a.ts")).unwrap();
        for n in 0..5000 {
            info.logical_size = n;
            q.record(Path::new("x.ts"), &info, 1, &[n as usize], || Ok(false))
                .unwrap();
        }
        assert_eq!(q.result.lock().unwrap().rows.len(), 2);
        assert_eq!(q.finish("test").unwrap().entries[0].size, 4998);
    }
    #[test]
    fn non_unicode_entries_do_not_abort_aggregates_or_evicted_top_k() {
        use std::ffi::OsString;
        #[cfg(windows)]
        let weird_name = {
            use std::os::windows::ffi::OsStringExt;
            OsString::from_wide(&[
                b'b' as u16,
                0xD800,
                b'.' as u16,
                b't' as u16,
                b'x' as u16,
                b't' as u16,
            ])
        };
        #[cfg(unix)]
        let weird_name = {
            use std::os::unix::ffi::OsStringExt;
            OsString::from_vec(vec![b'b', 0xFF, b'.', b't', b'x', b't'])
        };
        #[cfg(windows)]
        let weird_dot = {
            use std::os::windows::ffi::OsStringExt;
            OsString::from_wide(&[b'.' as u16, 0xD800])
        };
        #[cfg(unix)]
        let weird_dot = {
            use std::os::unix::ffi::OsStringExt;
            OsString::from_vec(vec![b'.', 0xFF])
        };
        let root = Path::new(".");
        let normal = DirEntryInfo {
            name: OsString::from("big.txt"),
            is_file: true,
            logical_size: 1000,
            ..Default::default()
        };
        let weird_small = DirEntryInfo {
            name: weird_name.clone(),
            is_file: true,
            logical_size: 25,
            ..Default::default()
        };
        let weird_hidden = DirEntryInfo {
            name: weird_dot,
            is_file: true,
            logical_size: 5,
            ..Default::default()
        };

        // 1. prune() must handle dotfile detection without rejecting non-Unicode names.
        let prune_opts = TreeQueryOptions {
            skip_dotfiles: true,
            ..Default::default()
        };
        let pq = Query::new(root, &prune_opts).unwrap();
        assert!(!pq.prune(Path::new(&weird_name), &weird_small).unwrap());
        assert!(
            pq.prune(Path::new(&weird_hidden.name), &weird_hidden)
                .unwrap()
        );

        // 2. measure / count / group_ext succeed across non-Unicode files.
        for mode in ["measure", "count", "group_ext"] {
            let opts = TreeQueryOptions {
                mode: mode.into(),
                entry_kind: "ps_files".into(),
                powershell_order: true,
                ..Default::default()
            };
            let q = Query::new(root, &opts).unwrap();
            q.record(Path::new(&weird_name), &weird_small, 1, &[0], || Ok(false))
                .unwrap();
            q.record(Path::new("big.txt"), &normal, 1, &[1], || Ok(false))
                .unwrap();
            let res = q.finish("test").unwrap();
            assert_eq!(res.total_matched, 2);
            if mode == "measure" {
                let m = res.measure.unwrap();
                assert_eq!(
                    (m.count, m.sum, m.min, m.max),
                    (2, 1025, Some(25), Some(1000))
                );
            } else if mode == "group_ext" {
                assert_eq!(res.groups.len(), 1);
                assert_eq!(
                    (res.groups[0].key.as_str(), res.groups[0].count),
                    (".txt", 2)
                );
            }
        }

        // 3. Top-K entries succeeds if the non-Unicode entry is evicted before finish().
        let top1_opts = TreeQueryOptions {
            mode: "entries".into(),
            sort_by: "size".into(),
            descending: true,
            limit: Some(1),
            ..Default::default()
        };
        let q = Query::new(root, &top1_opts).unwrap();
        // Visit the small weird file FIRST so it enters the heap, then gets evicted by `normal`.
        q.record(Path::new(&weird_name), &weird_small, 1, &[0], || Ok(false))
            .unwrap();
        q.record(Path::new("big.txt"), &normal, 1, &[1], || Ok(false))
            .unwrap();
        let res = q.finish("test").unwrap();
        assert_eq!(res.entries.len(), 1);
        assert_eq!(res.entries[0].rel_path, "big.txt");

        // 4. If a non-Unicode file actually survives into returned entries, finish() rejects safely.
        let weird_huge = DirEntryInfo {
            name: weird_name.clone(),
            is_file: true,
            logical_size: 5000,
            ..Default::default()
        };
        let q2 = Query::new(root, &top1_opts).unwrap();
        q2.record(Path::new("big.txt"), &normal, 1, &[0], || Ok(false))
            .unwrap();
        q2.record(Path::new(&weird_name), &weird_huge, 1, &[1], || Ok(false))
            .unwrap();
        assert!(q2.finish("test").is_err());
    }
    #[test]
    fn spill_mode_bypasses_max_collect_in_both_streaming_and_ordered_modes() {
        let t = Temp::new();
        let logs = Temp::new();
        for i in 0..25 {
            t.write(&format!("f{i:02}.txt"), "x");
        }
        let p = pool("spill-tree").unwrap();
        for (ordered, log_name) in [(false, "stream.log"), (true, "ordered.log")] {
            let log = logs.0.join(log_name);
            let o = TreeQueryOptions {
                entry_kind: "files".into(),
                max_collect: Some(5), // intentionally far below 25 files
                powershell_order: ordered,
                spill: Some(SpillOptions {
                    log_path: log.clone(),
                    max_output_bytes: 32,
                    max_log_bytes: 64 * 1024,
                    prefix: String::new(),
                    empty_rel: String::new(),
                    use_root_prefix: false,
                    use_root_basename: false,
                    sep: "/".into(),
                    dir_suffix: String::new(),
                    eol: "\n".into(),
                }),
                ..Default::default()
            };
            let r = tree_query(&t.0, &o, &RUN, &p).unwrap();
            assert!(!r.truncated);
            assert!(r.entries.is_empty());
            assert_eq!(r.total_matched, 25);
            let spill = r.spill.expect("spill result");
            assert!(spill.log_written);
            assert!(!spill.log_truncated);
            let logged = std::fs::read_to_string(&log).unwrap();
            let mut lines: Vec<_> = logged.lines().collect();
            assert_eq!(lines.len(), 25);
            if ordered {
                let mut sorted = lines.clone();
                sorted.sort();
                assert_eq!(lines, sorted);
            } else {
                lines.sort();
                assert_eq!(lines[0], "f00.txt");
                assert_eq!(lines[24], "f24.txt");
            }
        }
    }

    #[test]
    fn empty_directories_keep_their_real_child_count_and_stat_hidden_flags() {
        let t = Temp::new();
        let file = t.write(".hidden", "");
        t.write("parent/.child", "");
        std::fs::create_dir(t.0.join("empty")).unwrap();
        #[cfg(windows)]
        {
            use std::os::windows::ffi::OsStrExt;
            use winapi::um::{fileapi::SetFileAttributesW, winnt::FILE_ATTRIBUTE_HIDDEN};
            let name: Vec<u16> = file.as_os_str().encode_wide().chain(Some(0)).collect();
            assert_ne!(
                unsafe { SetFileAttributesW(name.as_ptr(), FILE_ATTRIBUTE_HIDDEN) },
                0
            );
        }
        assert!(platform::entry_info(&file).unwrap().is_hidden);
        assert!(
            platform::scan_dir_entries(&t.0, true)
                .unwrap()
                .iter()
                .find(|i| i.name == ".hidden")
                .unwrap()
                .is_hidden
        );
        let o = TreeQueryOptions {
            empty_only: true,
            skip_win_hidden: true,
            entry_kind: "dirs".into(),
            ..Default::default()
        };
        let r = tree_query(&t.0, &o, &RUN, &pool("empty").unwrap()).unwrap();
        assert_eq!(r.total_matched, 1);
        assert_eq!(r.entries[0].rel_path, "empty");
    }

    #[test]
    fn single_thread_pool_promotes_past_inline_threshold_and_groups_ext_deterministically() {
        let t = Temp::new();
        for i in 0..80 {
            let ext = if i % 2 == 0 { "TXT" } else { "txt" };
            t.write(&format!("d{i:02}/f.{ext}"), "abcd");
        }
        let one = crate::fs::pool_sized("single-tree", 1).unwrap();
        let mut o = TreeQueryOptions {
            mode: "count".into(),
            ..Default::default()
        };
        let r = tree_query(&t.0, &o, &RUN, &one).unwrap();
        assert_eq!(r.total_matched, 160);
        o.mode = "group_ext".into();
        o.entry_kind = "files".into();
        let g = tree_query(&t.0, &o, &RUN, &one).unwrap();
        assert_eq!(g.groups.len(), 1);
        assert!(matches!(g.groups[0].key.as_str(), ".txt" | ".TXT"));
        assert_eq!((g.groups[0].count, g.groups[0].total_size), (80, 320));
        #[cfg(windows)]
        assert_eq!(g.groups[0].key.as_str(), ".TXT");
        // Mid-walk cancellation must abort cleanly.
        let cancelled = AtomicBool::new(true);
        assert!(tree_query(&t.0, &o, &cancelled, &one).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn fast_windows_walk_traverses_trailing_dot_siblings() {
        let t = Temp::new();
        let plain = t.0.join("pkg");
        let dotted = std::fs::canonicalize(&t.0).unwrap().join("pkg.");
        std::fs::create_dir(&plain).unwrap();
        std::fs::create_dir(&dotted).unwrap();
        std::fs::write(plain.join("a.bin"), b"123").unwrap();
        std::fs::write(dotted.join("b.bin"), b"4567").unwrap();
        let pool = pool("trailing-dot").unwrap();
        let o = TreeQueryOptions {
            mode: "measure".into(),
            entry_kind: "files".into(),
            ..Default::default()
        };
        let r = tree_query(&t.0, &o, &RUN, &pool).unwrap();
        assert_eq!(r.total_matched, 2);
        assert_eq!(r.measure.unwrap().sum, 7);
        let _ = std::fs::remove_file(dotted.join("b.bin"));
        let _ = std::fs::remove_dir(&dotted);
    }

    #[test]
    fn tail_only_selects_last_items_across_inline_and_parallel_walks() {
        let t = Temp::new();
        t.write("a/a.txt", "x");
        t.write("b/z.txt", "123456789");
        let p = pool("tail-inline").unwrap();
        let o = TreeQueryOptions {
            entry_kind: "files".into(),
            sort_by: "name".into(),
            tail: Some(1),
            ..Default::default()
        };
        let r = tree_query(&t.0, &o, &RUN, &p).unwrap();
        assert_eq!(r.total_matched, 2);
        assert!(!r.truncated);
        assert_eq!(r.entries.len(), 1);
        assert_eq!(r.entries[0].rel_path, "b/z.txt");

        let by_size = TreeQueryOptions {
            entry_kind: "files".into(),
            sort_by: "size".into(),
            tail: Some(1),
            ..Default::default()
        };
        let r2 = tree_query(&t.0, &by_size, &RUN, &p).unwrap();
        assert_eq!(r2.total_matched, 2);
        assert_eq!(r2.entries[0].size, 9);

        // Also exercise parallel promotion (> INLINE_DIRS directories) with tail_only.
        let big = Temp::new();
        for i in 0..80usize {
            big.write(&format!("d{i:02}/f.bin"), vec![b'x'; i + 1]);
        }
        let tail3 = TreeQueryOptions {
            entry_kind: "files".into(),
            sort_by: "size".into(),
            tail: Some(3),
            ..Default::default()
        };
        let r3 = tree_query(&big.0, &tail3, &RUN, &p).unwrap();
        assert_eq!(r3.total_matched, 80);
        assert!(!r3.truncated);
        let sizes: Vec<u64> = r3.entries.iter().map(|e| e.size).collect();
        assert_eq!(sizes, vec![78, 79, 80]);
    }

    #[test]
    fn group_ext_preserves_first_seen_casing() {
        let o = TreeQueryOptions {
            mode: "group_ext".into(),
            entry_kind: "files".into(),
            powershell_order: true,
            ..Default::default()
        };
        let lower = DirEntryInfo {
            name: "a.txt".into(),
            is_file: true,
            logical_size: 2,
            ..Default::default()
        };
        let upper = DirEntryInfo {
            name: "b.TXT".into(),
            is_file: true,
            logical_size: 3,
            ..Default::default()
        };
        // Verify first-seen spelling wins both within an accumulator and across merges,
        // independent of OS readdir hash order.
        let q1 = Query::new(Path::new("."), &o).unwrap();
        q1.record(Path::new("a.txt"), &lower, 1, &[], || Ok(false))
            .unwrap();
        let mut batch = q1.new_accumulator();
        q1.record_into(&mut batch, Path::new("b.TXT"), &upper, 1, &[], || Ok(false))
            .unwrap();
        q1.merge_directory(batch).unwrap();
        let r1 = q1.finish("test").unwrap();
        assert_eq!(r1.groups.len(), 1);
        assert_eq!(
            (
                r1.groups[0].key.as_str(),
                r1.groups[0].count,
                r1.groups[0].total_size
            ),
            (".txt", 2, 5)
        );

        let q2 = Query::new(Path::new("."), &o).unwrap();
        q2.record(Path::new("b.TXT"), &upper, 1, &[], || Ok(false))
            .unwrap();
        q2.record(Path::new("a.txt"), &lower, 1, &[], || Ok(false))
            .unwrap();
        let r2 = q2.finish("test").unwrap();
        assert_eq!(r2.groups[0].key.as_str(), ".TXT");

        // On Windows NTFS, directory enumeration yields `a.txt` before `b.TXT`.
        #[cfg(windows)]
        {
            let t = Temp::new();
            t.write("a.txt", "12");
            t.write("b.TXT", "345");
            let p = pool("group-ext-case").unwrap();
            let r = tree_query(&t.0, &o, &RUN, &p).unwrap();
            assert_eq!(r.groups.len(), 1);
            assert_eq!(
                (
                    r.groups[0].key.as_str(),
                    r.groups[0].count,
                    r.groups[0].total_size
                ),
                (".txt", 2, 5)
            );
        }
    }

    #[cfg(windows)]
    #[test]
    fn ordered_empty_only_distinguishes_trailing_dot_siblings() {
        let t = Temp::new();
        let plain = t.0.join("node");
        let dotted = std::fs::canonicalize(&t.0).unwrap().join("node.");
        std::fs::create_dir(&plain).unwrap();
        std::fs::create_dir(&dotted).unwrap();
        std::fs::write(dotted.join("inside.txt"), b"x").unwrap();
        let p = pool("empty-dot").unwrap();
        for sort_by in ["none", "path"] {
            let o = TreeQueryOptions {
                entry_kind: "dirs".into(),
                empty_only: true,
                max_depth: Some(1),
                sort_by: sort_by.into(),
                ..Default::default()
            };
            let r = tree_query(&t.0, &o, &RUN, &p).unwrap();
            let names: Vec<_> = r.entries.into_iter().map(|e| e.rel_path).collect();
            assert_eq!(names, vec!["node"], "sort_by={sort_by}");
        }
        let _ = std::fs::remove_file(dotted.join("inside.txt"));
        let _ = std::fs::remove_dir(&dotted);
    }

    #[cfg(windows)]
    #[test]
    fn gitignore_reads_exact_file_inside_trailing_dot_sibling_dir() {
        let t = Temp::new();
        std::fs::create_dir(t.0.join(".git")).unwrap();
        let plain = t.0.join("pkg");
        let dotted = std::fs::canonicalize(&t.0).unwrap().join("pkg.");
        std::fs::create_dir(&plain).unwrap();
        std::fs::create_dir(&dotted).unwrap();
        std::fs::write(plain.join(".gitignore"), "plain.txt\n").unwrap();
        std::fs::write(plain.join("plain.txt"), "1").unwrap();
        std::fs::write(plain.join("dotted.txt"), "2").unwrap();
        std::fs::write(dotted.join(".gitignore"), "dotted.txt\n").unwrap();
        std::fs::write(dotted.join("plain.txt"), "1").unwrap();
        std::fs::write(dotted.join("dotted.txt"), "2").unwrap();
        let p = pool("ignore-dot").unwrap();
        let o = TreeQueryOptions {
            entry_kind: "files".into(),
            respect_gitignore: true,
            require_git: true,
            extensions: vec!["txt".into()],
            sort_by: "path".into(),
            ..Default::default()
        };
        let r = tree_query(&t.0, &o, &RUN, &p).unwrap();
        let names: Vec<_> = r.entries.into_iter().map(|e| e.rel_path).collect();
        assert_eq!(names, vec!["pkg./plain.txt", "pkg/dotted.txt"]);
        let _ = std::fs::remove_file(dotted.join(".gitignore"));
        let _ = std::fs::remove_file(dotted.join("plain.txt"));
        let _ = std::fs::remove_file(dotted.join("dotted.txt"));
        let _ = std::fs::remove_dir(&dotted);
    }

    #[cfg(windows)]
    #[test]
    fn fast_walk_error_releases_handles_immediately_even_when_pool_is_saturated() {
        use std::os::windows::ffi::OsStrExt;
        use std::sync::{Arc, Barrier};
        use winapi::um::{
            fileapi::{CreateFileW, OPEN_EXISTING},
            handleapi::{CloseHandle, INVALID_HANDLE_VALUE},
            winbase::FILE_FLAG_BACKUP_SEMANTICS,
            winnt::GENERIC_READ,
        };

        let t = Temp::new();
        let target = t.0.join("target");
        std::fs::create_dir(&target).unwrap();
        for i in 0..80 {
            t.write(&format!("d{i:02}/f.txt"), "x");
        }
        // Place a directory link deep enough that walk_windows_fast promotes into the pool
        // before encountering `reject_links`.
        t.dir_link(&target, "d79/link");

        let p = crate::fs::pool_sized("saturated-fast", 2).unwrap();
        let entered = Arc::new(Barrier::new(3));
        let release = Arc::new(Barrier::new(3));
        for _ in 0..2 {
            let e = Arc::clone(&entered);
            let r = Arc::clone(&release);
            p.spawn(move || {
                e.wait();
                r.wait();
            });
        }
        entered.wait();

        let o = TreeQueryOptions {
            mode: "count".into(),
            reject_links: true,
            ..Default::default()
        };
        let err = tree_query(&t.0, &o, &RUN, &p).err().unwrap();
        assert!(
            err.to_string().contains("Link requires shell traversal"),
            "unexpected err: {err}"
        );

        // Before unblocking the saturated pool, exclusive open of a child dir must succeed
        // (proving queued Weak-backed closures hold zero directory handles).
        let wide: Vec<u16> =
            t.0.join("d70")
                .as_os_str()
                .encode_wide()
                .chain(Some(0))
                .collect();
        let exclusive = unsafe {
            CreateFileW(
                wide.as_ptr(),
                GENERIC_READ,
                0,
                std::ptr::null_mut(),
                OPEN_EXISTING,
                FILE_FLAG_BACKUP_SEMANTICS,
                std::ptr::null_mut(),
            )
        };
        assert_ne!(
            exclusive,
            INVALID_HANDLE_VALUE,
            "lingering handle kept directory open: {:?}",
            std::io::Error::last_os_error()
        );
        unsafe { CloseHandle(exclusive) };

        release.wait();
    }
}
// Compile once per request; both disk and volume walks use the same pruning rules.
pub(super) struct Excludes(Vec<GlobMatcher>);
impl Excludes {
    pub fn new(patterns: &[String]) -> Result<Self> {
        Ok(Self(
            patterns
                .iter()
                .map(|g| {
                    GlobBuilder::new(g)
                        .backslash_escape(false)
                        .build()
                        .map(|p| p.compile_matcher())
                })
                .collect::<Result<_, _>>()?,
        ))
    }
    pub fn matches(&self, rel: &Path) -> bool {
        self.0
            .iter()
            .any(|g| g.is_match(rel) || rel.file_name().is_some_and(|n| g.is_match(n)))
    }
}
