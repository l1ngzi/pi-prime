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
struct Accumulator {
    count: u64,
    stats: MeasureStats,
    groups: BTreeMap<String, GroupRow>,
    rows: Rows,
    spill_buf: Vec<u8>,
    sink: Option<SpillSink>,
}
struct Directory {
    rel: PathBuf,
    depth: usize,
    order: Vec<usize>,
    rules: Option<Rules>,
}
pub(super) struct Query<'a> {
    opts: &'a TreeQueryOptions,
    root: &'a Path,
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

impl<'a> Query<'a> {
    pub fn new(root: &'a Path, opts: &'a TreeQueryOptions) -> Result<Self> {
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
            root,
            opts,
            cap,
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
    pub fn prune(&self, rel: &Path, info: &DirEntryInfo) -> Result<bool> {
        Ok(
            self.opts.skip_dotfiles && info.name.as_encoded_bytes().starts_with(b".")
                || self.opts.skip_win_hidden && info.is_hidden
                || self.opts.skip_win_system && info.is_system()
                || info.traversable() && !self.dir_excludes.is_empty() && {
                    let name = info.name.to_string_lossy();
                    let path = lossy_normalized(rel);
                    self.dir_excludes
                        .iter()
                        .any(|f| f.matches_either(&name, &path))
                },
        )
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
    fn record_into(
        &self,
        a: &mut Accumulator,
        rel: &Path,
        info: &DirEntryInfo,
        depth: usize,
        order: &[usize],
        empty: impl FnOnce() -> Result<bool>,
    ) -> Result<()> {
        let o = self.opts;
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
        if self.needs_text {
            let path = lossy_normalized(rel);
            let name = info.name.to_string_lossy();
            let s = Subject {
                info,
                root: self.root,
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
                root: self.root,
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
    fn merge_directory(&self, batch: Accumulator) -> Result<()> {
        if batch.count == 0 {
            return Ok(());
        }
        let mut a = self.result.lock().unwrap();
        a.count += batch.count;
        match self.opts.mode.as_str() {
            "entries" => {
                if let Some(sink) = &mut a.sink {
                    sink.write_bytes(&batch.spill_buf)?;
                    return Ok(());
                }
                let rows = batch.rows.into_vec();
                if let Rows::All(v) = &mut a.rows
                    && rows.len() <= self.cap - v.len()
                {
                    v.extend(rows);
                } else {
                    for row in rows {
                        a.rows.push(row, self.cap, self.ordered);
                    }
                }
            }
            "measure" => {
                let m = &mut a.stats;
                m.count += batch.stats.count;
                m.sum += batch.stats.sum;
                if let (Some(min), Some(max)) = (batch.stats.min, batch.stats.max) {
                    m.min = Some(m.min.unwrap_or(min).min(min));
                    m.max = Some(m.max.unwrap_or(max).max(max));
                }
            }
            "group_ext" => {
                for (key, group) in batch.groups {
                    a.groups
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
    pub fn finish(self, backend: &str) -> Result<TreeQueryResult> {
        self.finish_with_cancel(backend, &AtomicBool::new(false))
    }
    fn finish_with_cancel(self, backend: &str, cancel: &AtomicBool) -> Result<TreeQueryResult> {
        check_cancel(cancel)?;
        let a = self.result.into_inner().unwrap();
        let o = self.opts;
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
    fn visit_directory(&self, dir: Directory, cancel: &AtomicBool) -> Result<Vec<Directory>> {
        check_cancel(cancel)?;
        let Directory {
            rel,
            depth,
            order,
            rules,
        } = dir;
        let dir = self.root.join(&rel);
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
        let mut batch = Accumulator::default();
        let parent_len = order.len();
        let mut position = order;
        for i in 0..items.len() {
            check_cancel(cancel)?;
            let raw_index = display_order.as_ref().map_or(i, |indices| indices[i]);
            let info = &items[raw_index];
            let child = rel.join(&info.name);
            if self.prune(&child, info)?
                || rules.as_ref().is_some_and(|r| {
                    info.name == ".git" || r.ignored(&self.root.join(&child), info.traversable())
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
            self.record_into(&mut batch, &child, info, depth + 1, &position, || {
                Ok(std::fs::read_dir(self.root.join(&child))?.next().is_none())
            })?;
            if info.traversable() && self.opts.max_depth.is_none_or(|d| depth + 1 < d) {
                if per_dir {
                    position[parent_len] = 1;
                    // GCI sorts what it emits here, then recurses in filesystem enumeration order.
                    if self.opts.powershell_order {
                        position[parent_len + 1] = raw_index;
                    }
                }
                children.push(Directory {
                    rel: child,
                    depth: depth + 1,
                    order: position.clone(),
                    rules: rules.clone(),
                });
            }
        }
        self.merge_directory(batch)?;
        Ok(children)
    }
    fn walk_parallel(&self, dir: Directory, cancel: &AtomicBool) -> Result<()> {
        self.visit_directory(dir, cancel)?
            .into_par_iter()
            .try_for_each(|child| self.walk_parallel(child, cancel))
    }
    fn walk(
        self,
        rules: Option<Rules>,
        cancel: &AtomicBool,
        pool: &rayon::ThreadPool,
    ) -> Result<TreeQueryResult> {
        let mut pending = vec![Directory {
            rel: PathBuf::new(),
            depth: 0,
            order: Vec::new(),
            rules,
        }];
        while let Some(dir) = pending.pop() {
            let visited = self.inline_dirs.fetch_add(1, Relaxed);
            // Only fan out onto the shared disk pool when it isn't already saturated;
            // under heavy concurrency each request runs on its own thread with zero HOL wait,
            // and automatically promotes into the pool the instant the active bulk scan finishes.
            if visited >= INLINE_DIRS && ACTIVE_DISK_WALKS.load(Relaxed) == 0 {
                // Keep the elevated SYSTEM service strictly read-only; spill writes stay in-process.
                #[cfg(windows)]
                if !self.opts.respect_gitignore
                    && self.opts.spill.is_none()
                    && let Some(result) =
                        super::win_service::query_tree(self.root, self.opts, cancel)?
                {
                    return Ok(result);
                }
                pending.push(dir);
                // Spill the whole frontier, including siblings of the last inline directory.
                let _walk_guard = DiskWalkGuard::enter();
                pool.install(|| {
                    pending
                        .into_par_iter()
                        .try_for_each(|dir| self.walk_parallel(dir, cancel))
                })?;
                break;
            }
            pending.extend(self.visit_directory(dir, cancel)?.into_iter().rev());
        }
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
