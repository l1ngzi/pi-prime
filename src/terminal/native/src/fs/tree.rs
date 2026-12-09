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
        #[serde(default)]
        exact: Option<String>,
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
    pub early_stop: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub omit_metadata: bool,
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
            early_stop: false,
            omit_metadata: false,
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
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub early_stopped: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spill: Option<SpillResult>,
}

fn is_ps_regex_portable(pat: &str) -> bool {
    if !pat.is_ascii() {
        return false;
    }
    let bytes = pat.as_bytes();
    let mut i = 0;
    let mut class_start: Option<usize> = None;
    let mut can_quantify = false;
    let mut prev_quant: u8 = 0; // 0 = none, 1 = greedy (*,+,?,{m,n}), 2 = lazy (*?,+?,??,{m,n}?)
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'\\' {
            i += 1;
            let Some(&next) = bytes.get(i) else {
                return false;
            };
            if !matches!(
                next,
                b'.' | b'*'
                    | b'+'
                    | b'?'
                    | b'^'
                    | b'$'
                    | b'{'
                    | b'}'
                    | b'('
                    | b')'
                    | b'|'
                    | b'['
                    | b']'
                    | b'\\'
                    | b'/'
                    | b'-'
            ) {
                return false;
            }
            if class_start.is_none() {
                can_quantify = true;
                prev_quant = 0;
            }
            i += 1;
            continue;
        }
        if let Some(start) = class_start {
            if b == b']' {
                if i == start {
                    return false;
                }
                class_start = None;
                can_quantify = true;
                prev_quant = 0;
                i += 1;
                continue;
            }
            if b == b'[' {
                return false;
            }
            if matches!(b, b'&' | b'-' | b'~') && bytes.get(i + 1) == Some(&b) {
                return false;
            }
        } else {
            if b == b'(' && bytes.get(i + 1) == Some(&b'?') {
                return false;
            }
            if b == b'[' {
                let mut start = i + 1;
                if bytes.get(start) == Some(&b'^') {
                    start += 1;
                }
                class_start = Some(start);
                can_quantify = false;
                prev_quant = 0;
            } else if matches!(b, b'*' | b'+') {
                if !can_quantify || prev_quant != 0 {
                    return false;
                }
                prev_quant = 1;
            } else if b == b'?' {
                if !can_quantify || prev_quant == 2 {
                    return false;
                }
                prev_quant = if prev_quant == 1 { 2 } else { 1 };
            } else if b == b'{' {
                if !can_quantify || prev_quant != 0 {
                    return false;
                }
                let mut j = i + 1;
                let d1_start = j;
                while bytes.get(j).is_some_and(u8::is_ascii_digit) {
                    j += 1;
                }
                if j == d1_start {
                    return false;
                }
                if bytes.get(j) == Some(&b',') {
                    j += 1;
                    while bytes.get(j).is_some_and(u8::is_ascii_digit) {
                        j += 1;
                    }
                }
                if bytes.get(j) != Some(&b'}') {
                    return false;
                }
                i = j + 1;
                prev_quant = 1;
                continue;
            } else if matches!(b, b'(' | b'|' | b'^' | b'$') {
                can_quantify = false;
                prev_quant = 0;
            } else {
                can_quantify = true;
                prev_quant = 0;
            }
        }
        i += 1;
    }
    class_start.is_none()
}

fn pattern_has_dot_or_neg_class(pat: &str) -> bool {
    let bytes = pat.as_bytes();
    let mut i = 0;
    let mut class_start: Option<usize> = None;
    while i < bytes.len() {
        match bytes[i] {
            b'\\' => i += 2,
            b'[' if class_start.is_none() => {
                if bytes.get(i + 1) == Some(&b'^') {
                    return true;
                }
                class_start = Some(i + 1);
                i += 1;
            }
            b']' if class_start.is_some_and(|start| i > start) => {
                class_start = None;
                i += 1;
            }
            b'.' if class_start.is_none() => return true,
            _ => i += 1,
        }
    }
    false
}

enum Test {
    Glob(GlobMatcher),
    Regex(Regex),
    Exact { value: String, case_sensitive: bool },
}
struct Filter {
    test: Test,
    negate: bool,
    ps_ascii_only: bool,
    ps_ci_ascii: bool,
    ps_dot_or_neg_class: bool,
}
impl Filter {
    fn build(
        f: &GlobFilter,
        regex: bool,
        exact: Option<&str>,
        ps_compat: bool,
        ps_glob_compat: bool,
    ) -> Result<Self> {
        let mut ps_ascii_only = false;
        let mut ps_ci_ascii = false;
        let mut ps_dot_or_neg_class = false;
        if ps_compat && !f.case_sensitive {
            ensure!(
                !platform::ps_has_nonstandard_ascii_case(),
                "Non-standard ASCII case-folding locale requires pwsh"
            );
        }
        let test = if let Some(val) = exact {
            if ps_compat {
                ensure!(val.is_ascii(), "Non-ASCII exact comparison requires pwsh");
                ps_ascii_only = true;
            }
            Test::Exact {
                value: val.to_owned(),
                case_sensitive: f.case_sensitive,
            }
        } else if regex {
            if ps_compat {
                ensure!(
                    is_ps_regex_portable(&f.pattern),
                    "PowerShell regex syntax requires pwsh"
                );
                ps_ci_ascii = !f.case_sensitive;
                ps_dot_or_neg_class = pattern_has_dot_or_neg_class(&f.pattern);
            }
            let mut builder = RegexBuilder::new(&f.pattern);
            builder.case_insensitive(!f.case_sensitive);
            Test::Regex(builder.build()?)
        } else {
            if ps_glob_compat {
                ensure!(
                    f.pattern.is_ascii()
                        && !f.pattern.contains("**")
                        && !f
                            .pattern
                            .bytes()
                            .any(|b| matches!(b, b'`' | b'[' | b']' | b'{' | b'}')),
                    "PowerShell wildcard syntax requires pwsh"
                );
                ps_ascii_only = true;
            }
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
            ps_ascii_only,
            ps_ci_ascii,
            ps_dot_or_neg_class,
        })
    }
    fn check_ps_compat(&self, s: &str) -> Result<()> {
        if s.is_ascii() {
            return Ok(());
        }
        if self.ps_ascii_only {
            anyhow::bail!("PowerShell Unicode string comparison requires pwsh");
        }
        if self.ps_ci_ascii
            && s.chars()
                .any(|c| matches!(c, '\u{0130}' | '\u{017F}' | '\u{212A}'))
        {
            anyhow::bail!("Regex Unicode case-folding parity requires pwsh");
        }
        if self.ps_dot_or_neg_class && s.chars().any(|c| (c as u32) > 0xFFFF) {
            anyhow::bail!("Regex UTF-16 surrogate parity requires pwsh");
        }
        Ok(())
    }
    fn raw(&self, s: &str) -> bool {
        match &self.test {
            Test::Glob(g) => g.is_match(s),
            Test::Regex(r) => r.is_match(s),
            Test::Exact {
                value,
                case_sensitive,
            } => {
                if *case_sensitive {
                    s == value
                } else {
                    s.eq_ignore_ascii_case(value)
                }
            }
        }
    }
    fn matches(&self, s: &str) -> Result<bool> {
        self.check_ps_compat(s)?;
        Ok(self.raw(s) != self.negate)
    }
    fn matches_either(&self, a: &str, b: &str) -> Result<bool> {
        self.check_ps_compat(a)?;
        self.check_ps_compat(b)?;
        Ok((self.raw(a) || self.raw(b)) != self.negate)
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
    fn compile(p: &Predicate, ps_regex_compat: bool) -> Result<Self> {
        Ok(match p {
            Predicate::All { terms } => Self::All(
                terms
                    .iter()
                    .map(|t| Self::compile(t, ps_regex_compat))
                    .collect::<Result<_>>()?,
            ),
            Predicate::Any { terms } => Self::Any(
                terms
                    .iter()
                    .map(|t| Self::compile(t, ps_regex_compat))
                    .collect::<Result<_>>()?,
            ),
            Predicate::Not { term } => Self::Not(Box::new(Self::compile(term, ps_regex_compat)?)),
            Predicate::Text {
                field,
                filter,
                regex,
                exact,
            } => Self::Text(
                field.clone(),
                Filter::build(
                    filter,
                    *regex,
                    exact.as_deref(),
                    ps_regex_compat,
                    ps_regex_compat,
                )?,
            ),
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
    #[cfg(not(windows))]
    fn needs_metadata(&self) -> bool {
        match self {
            Self::Range(_, _, _) | Self::Empty => true,
            Self::Not(e) => e.needs_metadata(),
            Self::All(v) | Self::Any(v) => v.iter().any(Self::needs_metadata),
            _ => false,
        }
    }
    #[cfg(windows)]
    fn needs_path(&self) -> bool {
        match self {
            Self::Text(field, _) => !matches!(field.as_str(), "name" | "extension" | "basename"),
            Self::Not(e) => e.needs_path(),
            Self::All(v) | Self::Any(v) => v.iter().any(Self::needs_path),
            _ => false,
        }
    }
    fn matches(&self, s: &Subject) -> Result<bool> {
        Ok(match self {
            Self::All(v) => {
                for e in v {
                    if !e.matches(s)? {
                        return Ok(false);
                    }
                }
                true
            }
            Self::Any(v) => {
                for e in v {
                    if e.matches(s)? {
                        return Ok(true);
                    }
                }
                false
            }
            Self::Not(e) => !e.matches(s)?,
            Self::Kind(k) => s.kind(k),
            Self::Empty => s.empty,
            Self::Range(field, min, max) => {
                let n = match field.as_str() {
                    "mtime" => s.mtime(),
                    "length" if s.info.is_dir => return Ok(false),
                    _ => s.info.logical_size as i64,
                };
                min.is_none_or(|v| n >= v) && max.is_none_or(|v| n <= v)
            }
            Self::Text(field, f) => match field.as_str() {
                "name" => f.matches(s.name)?,
                "extension" => f.matches(s.extension())?,
                "basename" => {
                    let base = if s.info.is_dir {
                        s.name
                    } else {
                        let ext = s.extension();
                        &s.name[..s.name.len() - ext.len()]
                    };
                    f.matches(base)?
                }
                "path" => f.matches(s.rel)?,
                "shell_path" => f.matches(&s.shell_path())?,
                "fullname" => f.matches(&s.root.join(s.native_rel).to_string_lossy())?,
                "directoryname" => {
                    if s.info.is_dir {
                        false
                    } else if let Some(p) = s.root.join(s.native_rel).parent() {
                        f.matches(&p.to_string_lossy())?
                    } else {
                        false
                    }
                }
                _ => false,
            },
        })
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
impl Accumulator {
    #[cfg(windows)]
    pub(super) fn count(&self) -> u64 {
        self.count
    }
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
#[cfg(windows)]
pub(super) struct MatchedRaw {
    pub rel_path: String,
    pub name: String,
    pub name_utf16: Vec<u16>,
    pub is_dir: bool,
    pub is_symlink: bool,
    pub is_hidden: bool,
    pub attributes: u32,
    pub size: u64,
    pub allocated_bytes: u64,
    pub mtime_ns: i128,
    pub mtime_ms: i64,
    pub non_unicode: bool,
}

#[cfg(windows)]
fn decode_utf16_into(units: &[u16], buf: &mut String) -> bool {
    buf.clear();
    if units.iter().all(|&u| u < 128) {
        buf.reserve(units.len());
        // SAFETY: every code unit is < 128 (valid single-byte ASCII/UTF-8).
        let vec = unsafe { buf.as_mut_vec() };
        for &u in units {
            vec.push(u as u8);
        }
        return false;
    }
    let mut non_unicode = false;
    for r in char::decode_utf16(units.iter().copied()) {
        match r {
            Ok(c) => buf.push(c),
            Err(_) => {
                non_unicode = true;
                buf.push(char::REPLACEMENT_CHARACTER);
            }
        }
    }
    non_unicode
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
    #[cfg(not(windows))]
    needs_metadata: bool,
    #[cfg(windows)]
    needs_path_for_filter: bool,
    cap: usize,
    tail_only: bool,
    pub(super) ordered: bool,
    spill: Option<SpillFormatter>,
    streaming_spill: bool,
    inline_dirs: AtomicUsize,
    early_stop_target: Option<usize>,
    traversal_early_stop_target: Option<usize>,
    early_stop_count: AtomicUsize,
    early_stop_reached: AtomicBool,
    early_stopped: AtomicBool,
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

fn unordered_early_stop_limit(opts: &TreeQueryOptions) -> Option<usize> {
    if !opts.early_stop
        || opts.mode != "entries"
        || opts.powershell_order
        || opts.directory_order
        || opts.sort_directory_names
        || opts.sort_by != "none"
        || opts.tail.is_some()
    {
        return None;
    }
    let limit = opts.limit.filter(|&n| n > 0)?;
    let k = opts.skip.checked_add(limit)?;
    if opts.max_collect.is_some_and(|mc| mc < k) {
        return None;
    }
    Some(k)
}

fn traversal_early_stop_limit(opts: &TreeQueryOptions) -> Option<usize> {
    if !opts.early_stop
        || opts.mode != "entries"
        || opts.powershell_order
        || opts.directory_order
        || opts.sort_directory_names
        || opts.sort_by != "traversal"
        || opts.tail.is_some()
    {
        return None;
    }
    let limit = opts.limit.filter(|&n| n > 0)?;
    let k = opts.skip.checked_add(limit)?;
    if opts.max_collect.is_some_and(|mc| mc < k) {
        return None;
    }
    Some(k)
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
    pub(super) fn new_accumulator(&self) -> Accumulator {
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
    pub(super) fn unordered_early_stop_reached(&self) -> bool {
        self.early_stop_reached
            .load(std::sync::atomic::Ordering::Acquire)
    }
    #[inline]
    pub(super) fn note_early_stop_skip(&self) {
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
    pub(super) fn needs_rel_path(&self) -> bool {
        self.needs_text || !self.dir_excludes.is_empty() || self.opts.mode == "entries"
    }
    #[cfg(windows)]
    pub(super) fn needs_empty(&self) -> bool {
        self.needs_empty
    }
    #[cfg(windows)]
    pub(super) fn matched_count(&self) -> usize {
        self.result.lock().unwrap().count as usize
    }
    #[cfg(windows)]
    pub(super) fn early_stop_limit(&self) -> Option<usize> {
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
    fn matches_text_filters(&self, s: &Subject<'_>) -> Result<bool> {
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
    pub(super) fn match_raw_pure(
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
    pub(super) fn record_matched_into(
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
    #[cfg(windows)]
    pub(super) fn mark_early_stopped(&self) {
        self.early_stopped.store(true, Relaxed);
    }
    #[cfg(test)]
    pub fn finish(self, backend: &str) -> Result<TreeQueryResult> {
        self.finish_with_cancel(backend, &AtomicBool::new(false))
    }
    pub(super) fn finish_with_cancel(
        self,
        backend: &str,
        cancel: &AtomicBool,
    ) -> Result<TreeQueryResult> {
        self.finish_locked(backend, cancel)
    }
    fn finish_locked(&self, backend: &str, cancel: &AtomicBool) -> Result<TreeQueryResult> {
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

    #[cfg(windows)]
    fn walk_windows_ordered(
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

    fn walk(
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
        if g.backend != "mft_service" {
            assert_eq!(g.groups[0].key.as_str(), ".TXT");
        }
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

    #[cfg(windows)]
    #[test]
    fn ordered_windows_walk_early_stop_matches_full_scan_and_handles_skip_and_cutoff() {
        let t = Temp::new();
        for i in 0..85usize {
            let dir_name = format!("g{i:02}");
            std::fs::create_dir_all(t.0.join(&dir_name).join("nested")).unwrap();
            t.write(&format!("{dir_name}/plain.txt"), "x");
            if i % 3 == 0 {
                std::fs::create_dir_all(t.0.join(&dir_name).join("nested").join("hit_sovits"))
                    .unwrap();
            }
            if i % 7 == 0 {
                std::fs::create_dir_all(t.0.join(&dir_name).join("hit_cosyvoice")).unwrap();
            }
        }
        let p = pool("ordered-early").unwrap();
        let pred = Predicate::Text {
            field: "name".into(),
            filter: GlobFilter {
                pattern: "sovits|cosyvoice".into(),
                case_sensitive: false,
                negate: false,
            },
            regex: true,
            exact: None,
        };
        let full_opts = TreeQueryOptions {
            entry_kind: "ps_dirs".into(),
            max_depth: Some(4),
            powershell_order: true,
            ignore_errors: true,
            predicate: Some(pred.clone()),
            ..Default::default()
        };
        let full = tree_query(&t.0, &full_opts, &RUN, &p).unwrap();
        assert!(!full.truncated);
        assert!(full.entries.len() > 20);
        let full_paths: Vec<String> = full.entries.iter().map(|e| e.rel_path.clone()).collect();

        for (skip, limit) in [(0, 1), (0, 10), (7, 5), (0, full_paths.len())] {
            let mut o = full_opts.clone();
            o.skip = skip;
            o.limit = Some(limit);
            o.early_stop = true;
            let got = tree_query(&t.0, &o, &RUN, &p).unwrap();
            assert!(!got.truncated, "skip={skip} limit={limit}");
            if skip + limit < full_paths.len() {
                assert!(got.early_stopped, "skip={skip} limit={limit}");
            }
            let got_paths: Vec<String> = got.entries.iter().map(|e| e.rel_path.clone()).collect();
            assert_eq!(
                got_paths,
                full_paths[skip..(skip + limit).min(full_paths.len())],
                "skip={skip} limit={limit}"
            );
        }

        // max_collect < skip + limit must NOT early-stop and must preserve truncated=true.
        let mut trunc_opts = full_opts.clone();
        trunc_opts.limit = Some(5);
        trunc_opts.max_collect = Some(2);
        trunc_opts.early_stop = true;
        let trunc = tree_query(&t.0, &trunc_opts, &RUN, &p).unwrap();
        assert!(trunc.truncated);
        assert_eq!(trunc.entries.len(), 2);

        // limit=0 returns empty and is not truncated.
        let mut zero_opts = full_opts.clone();
        zero_opts.limit = Some(0);
        zero_opts.early_stop = true;
        let zero = tree_query(&t.0, &zero_opts, &RUN, &p).unwrap();
        assert!(!zero.truncated);
        assert!(zero.entries.is_empty());

        // min_depth=0 with limit=1 stops immediately on matching root.
        let root_opts = TreeQueryOptions {
            min_depth: 0,
            entry_kind: "ps_dirs".into(),
            powershell_order: true,
            ignore_errors: true,
            limit: Some(1),
            early_stop: true,
            ..Default::default()
        };
        let root_hit = tree_query(&t.0, &root_opts, &RUN, &p).unwrap();
        assert!(!root_hit.truncated);
        assert!(root_hit.early_stopped);
        assert_eq!(root_hit.entries.len(), 1);
        assert_eq!(root_hit.entries[0].rel_path, "");
    }

    #[test]
    fn basename_and_ps_regex_unicode_parity_guards() {
        let t = Temp::new();
        t.write(".env", "a");
        t.write("a.b.txt", "b");
        t.write("plain", "c");
        t.write("a.txt", "d");
        t.write("abz.txt", "e");
        std::fs::create_dir(t.0.join("dir.v1")).unwrap();
        let p = pool("basename-regex").unwrap();

        let base_re = |pat: &str, cs: bool| TreeQueryOptions {
            powershell_order: true,
            predicate: Some(Predicate::Text {
                field: "basename".into(),
                filter: GlobFilter {
                    pattern: pat.into(),
                    case_sensitive: cs,
                    negate: false,
                },
                regex: true,
                exact: None,
            }),
            ..Default::default()
        };
        let run_names = |dir: &Path, o: &TreeQueryOptions| {
            tree_query(dir, o, &RUN, &p).map(|r| {
                r.entries
                    .into_iter()
                    .map(|e| e.rel_path)
                    .collect::<Vec<_>>()
            })
        };
        assert_eq!(
            run_names(&t.0, &base_re("^$", false)).unwrap(),
            vec![".env"]
        );
        assert_eq!(
            run_names(&t.0, &base_re("^a\\.b$", false)).unwrap(),
            vec!["a.b.txt"]
        );
        assert_eq!(
            run_names(&t.0, &base_re("^dir\\.v1$", false)).unwrap(),
            vec!["dir.v1"]
        );
        // Dot, .* and negated classes must compile and run cleanly on ASCII filenames (R1-008/R1-009).
        assert_eq!(
            run_names(&t.0, &base_re("^.$", true)).unwrap(),
            vec!["a.txt"]
        );
        assert_eq!(
            run_names(&t.0, &base_re("^a.*z$", false)).unwrap(),
            vec!["abz.txt"]
        );
        assert!(
            run_names(&t.0, &base_re("^[^x]$", true))
                .unwrap()
                .contains(&"a.txt".to_string())
        );
        // .NET character-class subtraction, nested quantifiers, and Rust class set operators must fail closed.
        assert!(run_names(&t.0, &base_re("^[a-z-[aeiou]]+$", true)).is_err());
        assert!(run_names(&t.0, &base_re("[a&&b]", true)).is_err());
        assert!(run_names(&t.0, &base_re("[a--b]", true)).is_err());
        assert!(run_names(&t.0, &base_re("[a~~b]", true)).is_err());
        assert!(run_names(&t.0, &base_re("^a++$", true)).is_err());
        assert!(run_names(&t.0, &base_re("^a*+$", true)).is_err());
        assert!(run_names(&t.0, &base_re("^a{1,2}+$", true)).is_err());
        assert!(run_names(&t.0, &base_re("^a???$", true)).is_err());
        // Valid lazy quantifiers stay supported.
        assert_eq!(
            run_names(&t.0, &base_re("^a.+?z$", false)).unwrap(),
            vec!["abz.txt"]
        );
        // Double-star `**/` in PowerShell -like must fail closed (globset matches zero dirs, pwsh requires `/`).
        let dbl_star = TreeQueryOptions {
            powershell_order: true,
            predicate: Some(Predicate::Text {
                field: "name".into(),
                filter: GlobFilter {
                    pattern: "**/a.txt".into(),
                    case_sensitive: false,
                    negate: false,
                },
                regex: false,
                exact: None,
            }),
            ..Default::default()
        };
        assert!(run_names(&t.0, &dbl_star).is_err());

        // CJK + ASCII directory stays on fast path for case-insensitive regex.
        let t_cjk = Temp::new();
        t_cjk.write("多模态.txt", "cjk");
        t_cjk.write("sovits_ok.txt", "hit");
        let lit_o = TreeQueryOptions {
            powershell_order: true,
            predicate: Some(Predicate::Text {
                field: "name".into(),
                filter: GlobFilter {
                    pattern: "sovits".into(),
                    case_sensitive: false,
                    negate: false,
                },
                regex: true,
                exact: None,
            }),
            ..Default::default()
        };
        assert_eq!(run_names(&t_cjk.0, &lit_o).unwrap(), vec!["sovits_ok.txt"]);

        // Long s (U+017F) and Kelvin sign (U+212A) fail closed under case-insensitive ASCII regex.
        let t2 = Temp::new();
        t2.write("\u{017F}.txt", "longs");
        t2.write("sovits_ok.txt", "hit");
        let s_o = TreeQueryOptions {
            powershell_order: true,
            predicate: Some(Predicate::Text {
                field: "name".into(),
                filter: GlobFilter {
                    pattern: "^s".into(),
                    case_sensitive: false,
                    negate: false,
                },
                regex: true,
                exact: None,
            }),
            ..Default::default()
        };
        assert!(run_names(&t2.0, &s_o).is_err());

        let t4 = Temp::new();
        t4.write("\u{212A}.txt", "kelvin");
        let k_o = TreeQueryOptions {
            powershell_order: true,
            predicate: Some(Predicate::Text {
                field: "name".into(),
                filter: GlobFilter {
                    pattern: "k".into(),
                    case_sensitive: false,
                    negate: false,
                },
                regex: true,
                exact: None,
            }),
            ..Default::default()
        };
        assert!(run_names(&t4.0, &k_o).is_err());

        // Emoji (non-BMP surrogate pair) must fail closed on `.` / `[^...]` patterns,
        // yet succeed cleanly on literal alternation patterns without `.` / `[^...]`.
        let t3 = Temp::new();
        t3.write("\u{1F600}", "emoji");
        t3.write("sovits", "hit");
        assert_eq!(run_names(&t3.0, &lit_o).unwrap(), vec!["sovits"]);
        let dot_o = TreeQueryOptions {
            powershell_order: true,
            predicate: Some(Predicate::Text {
                field: "name".into(),
                filter: GlobFilter {
                    pattern: "^.$".into(),
                    case_sensitive: true,
                    negate: false,
                },
                regex: true,
                exact: None,
            }),
            ..Default::default()
        };
        assert!(run_names(&t3.0, &dot_o).is_err());

        // Exact (-eq/-ceq) and wildcard (-like/-clike) fail closed on non-ASCII candidates
        // such as soft hyphen U+00AD, café, and CJK (R1-001/R1-003/R1-010).
        let t5 = Temp::new();
        t5.write("a\u{00AD}b.txt", "shy");
        let exact_o = TreeQueryOptions {
            powershell_order: true,
            predicate: Some(Predicate::Text {
                field: "basename".into(),
                filter: GlobFilter {
                    pattern: "^ab$".into(),
                    case_sensitive: true,
                    negate: false,
                },
                regex: true,
                exact: Some("ab".into()),
            }),
            ..Default::default()
        };
        assert!(run_names(&t5.0, &exact_o).is_err());
        assert_eq!(run_names(&t.0, &exact_o).unwrap(), Vec::<String>::new());

        let t6 = Temp::new();
        t6.write("caf\u{00E9}", "cafe");
        let like_o = TreeQueryOptions {
            powershell_order: true,
            predicate: Some(Predicate::Text {
                field: "basename".into(),
                filter: GlobFilter {
                    pattern: "caf?".into(),
                    case_sensitive: true,
                    negate: false,
                },
                regex: false,
                exact: None,
            }),
            ..Default::default()
        };
        assert!(run_names(&t6.0, &like_o).is_err());
        // Pure ASCII -like succeeds cleanly.
        let like_ascii = TreeQueryOptions {
            powershell_order: true,
            predicate: Some(Predicate::Text {
                field: "basename".into(),
                filter: GlobFilter {
                    pattern: "a?z".into(),
                    case_sensitive: false,
                    negate: false,
                },
                regex: false,
                exact: None,
            }),
            ..Default::default()
        };
        assert_eq!(run_names(&t.0, &like_ascii).unwrap(), vec!["abz.txt"]);
    }

    #[test]
    fn unordered_and_traversal_early_stop_halt_without_scanning_full_tree() {
        let t = Temp::new();
        for d in 0..80 {
            for f in 0..5 {
                t.write(&format!("d{d:02}/f{f}.ts"), "x");
            }
        }
        let p = pool("unordered-early-stop").unwrap();

        // Unordered (rg --files / fd style): sort_by = "none", early_stop = true
        let o = TreeQueryOptions {
            entry_kind: "files".into(),
            limit: Some(7),
            early_stop: true,
            omit_metadata: true,
            ..Default::default()
        };
        let r = tree_query(&t.0, &o, &RUN, &p).unwrap();
        assert_eq!(r.entries.len(), 7);
        assert!(!r.truncated);
        assert!(r.early_stopped);
        assert!(r.total_matched < 400, "should not scan all 400 files");

        // Unordered with skip + limit + spill
        let log = t.0.join("spill.log");
        let o_spill = TreeQueryOptions {
            entry_kind: "files".into(),
            skip: 3,
            limit: Some(5),
            early_stop: true,
            omit_metadata: true,
            spill: Some(SpillOptions {
                log_path: log,
                max_output_bytes: 8192,
                max_log_bytes: 65536,
                prefix: "".into(),
                empty_rel: ".".into(),
                use_root_prefix: false,
                use_root_basename: false,
                sep: "/".into(),
                dir_suffix: "".into(),
                eol: "\n".into(),
            }),
            ..Default::default()
        };
        let rs = tree_query(&t.0, &o_spill, &RUN, &p).unwrap();
        assert!(!rs.truncated);
        assert!(rs.early_stopped);
        let spill = rs.spill.expect("spill result");
        let text = String::from_utf8(
            base64::Engine::decode(&base64::engine::general_purpose::STANDARD, &spill.head_b64)
                .unwrap(),
        )
        .unwrap();
        assert_eq!(text.lines().count(), 5);

        // Traversal (unsorted find | head style): sort_by = "traversal", early_stop = true
        // Must match full traversal order entry-for-entry even when sibling files appear
        // alongside earlier subdirectories.
        let nested = Temp::new();
        nested.write("a_sub/deep/first.ts", "1");
        nested.write("a_sub/second.ts", "2");
        nested.write("m_sibling.ts", "3");
        nested.write("z_sub/last.ts", "4");
        nested.write("z_tail.ts", "5");
        let o_find_full = TreeQueryOptions {
            sort_by: "traversal".into(),
            entry_kind: "files".into(),
            omit_metadata: true,
            ..Default::default()
        };
        let full_order: Vec<String> = tree_query(&nested.0, &o_find_full, &RUN, &p)
            .unwrap()
            .entries
            .into_iter()
            .map(|e| e.rel_path)
            .collect();
        assert_eq!(full_order.len(), 5);
        for (skip, limit) in [(0, 1), (0, 2), (0, 3), (1, 2), (2, 2), (0, 5)] {
            let o_es = TreeQueryOptions {
                sort_by: "traversal".into(),
                entry_kind: "files".into(),
                skip,
                limit: Some(limit),
                early_stop: true,
                omit_metadata: true,
                ..Default::default()
            };
            let res = tree_query(&nested.0, &o_es, &RUN, &p).unwrap();
            let got: Vec<String> = res.entries.into_iter().map(|e| e.rel_path).collect();
            let want = &full_order[skip..(skip + limit).min(full_order.len())];
            assert_eq!(
                got, want,
                "traversal early_stop mismatch for skip={skip} limit={limit}"
            );
            assert_eq!(res.early_stopped, skip + limit < full_order.len());
        }

        let o_find = TreeQueryOptions {
            sort_by: "traversal".into(),
            entry_kind: "files".into(),
            limit: Some(10),
            early_stop: true,
            omit_metadata: true,
            ..Default::default()
        };
        let rf = tree_query(&t.0, &o_find, &RUN, &p).unwrap();
        assert_eq!(rf.entries.len(), 10);
        assert!(!rf.truncated);
        assert!(rf.early_stopped);
        assert!(rf.total_matched < 400);

        // Rare-filter traversal spillover (> 256 dirs) must still match full traversal order.
        let wide = Temp::new();
        for d in 0..270 {
            if d == 265 {
                wide.write(&format!("d{d:03}/unicorn.ts"), "hit");
            } else {
                wide.write(&format!("d{d:03}/other.ts"), "x");
            }
        }
        let o_rare = TreeQueryOptions {
            sort_by: "traversal".into(),
            entry_kind: "files".into(),
            name_globs: vec![GlobFilter {
                pattern: "unicorn.ts".into(),
                case_sensitive: true,
                negate: false,
            }],
            limit: Some(1),
            early_stop: true,
            omit_metadata: true,
            ..Default::default()
        };
        let rr = tree_query(&wide.0, &o_rare, &RUN, &p).unwrap();
        assert_eq!(rr.entries.len(), 1);
        assert_eq!(rr.entries[0].rel_path, "d265/unicorn.ts");

        // Exhausting all matches leaves early_stopped = false when nothing is skipped.
        let small = Temp::new();
        for f in 0..3 {
            small.write(&format!("only{f}.ts"), "x");
        }
        let o_exact = TreeQueryOptions {
            entry_kind: "files".into(),
            limit: Some(3),
            early_stop: true,
            omit_metadata: true,
            ..Default::default()
        };
        let re = tree_query(&small.0, &o_exact, &RUN, &p).unwrap();
        assert_eq!(re.entries.len(), 3);
        assert!(!re.early_stopped);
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
