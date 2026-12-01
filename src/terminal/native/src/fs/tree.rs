use super::check_cancel;
use super::platform::{self, DirEntryInfo};
use super::workspace::Rules;
use anyhow::{Result, ensure};
use globset::{GlobBuilder, GlobMatcher};
use rayon::prelude::*;
use regex::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::collections::{BTreeMap, BinaryHeap};
use std::path::Path;
use std::sync::{Mutex, atomic::AtomicBool};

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
}
impl Default for TreeQueryOptions {
    fn default() -> Self {
        Self {
            min_depth: 1,
            max_depth: None,
            entry_kind: "all".into(),
            skip_dotfiles: false,
            skip_win_hidden: false,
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
            max_collect: Some(100_000),
            predicate: None,
            powershell_order: false,
            directory_order: false,
            sort_directory_names: false,
            ignore_errors: false,
            path_prefix: None,
            reject_links: false,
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
        self.info.mtime_ns.div_euclid(1_000_000) as i64
    }
    fn kind(&self, k: &str) -> bool {
        match k {
            "all" => true,
            "files" => self.info.searchable(),
            "dirs" => self.info.traversable(),
            "symlinks" => self.info.is_symlink,
            "ps_dirs" => self.info.is_dir,
            "ps_files" => !self.info.is_dir,
            _ => false,
        }
    }
    fn extension(&self) -> &str {
        self.name
            .rfind('.')
            .filter(|&i| i + 1 < self.name.len())
            .map_or("", |i| &self.name[i..])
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
    entry: TreeQueryEntry,
}
impl Ord for Ranked {
    fn cmp(&self, other: &Self) -> Ordering {
        let cmp = self.key.cmp(&other.key);
        (if self.descending { cmp.reverse() } else { cmp })
            .then_with(|| self.order.cmp(&other.order))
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
#[derive(Default)]
struct Accumulator {
    count: u64,
    stats: MeasureStats,
    groups: BTreeMap<String, GroupRow>,
    rows: BinaryHeap<Ranked>,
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
                "none" | "name" | "path" | "size" | "allocated" | "mtime"
            ),
            "Unknown sort"
        );
        let list = |v: &[GlobFilter], regex| {
            v.iter()
                .map(|f| Filter::build(f, regex))
                .collect::<Result<Vec<_>>>()
        };
        let predicate = opts.predicate.as_ref().map(Expr::compile).transpose()?;
        Ok(Self {
            root,
            opts,
            needs_empty: opts.empty_only || predicate.as_ref().is_some_and(Expr::needs_empty),
            predicate,
            names: list(&opts.name_globs, false)?,
            all: list(&opts.all_name_globs, false)?,
            paths: list(&opts.path_globs, false)?,
            dir_excludes: list(&opts.exclude_dir_globs, false)?,
            excluded: list(&opts.exclude_path_regex, true)?,
            name_regex: opts
                .name_regex
                .as_ref()
                .map(|f| Filter::build(f, true))
                .transpose()?,
            path_regex: opts
                .path_regex
                .as_ref()
                .map(|f| Filter::build(f, true))
                .transpose()?,
            result: Default::default(),
        })
    }
    pub fn prune(&self, rel: &Path, info: &DirEntryInfo) -> Result<bool> {
        let name = info
            .name
            .to_str()
            .ok_or_else(|| anyhow::anyhow!("Non-Unicode filename"))?;
        Ok(self.opts.skip_dotfiles && name.starts_with('.')
            || self.opts.skip_win_hidden && info.is_hidden
            || info.traversable() && !self.dir_excludes.is_empty() && {
                let path = normalized(rel)?;
                self.dir_excludes
                    .iter()
                    .any(|f| f.matches_either(name, &path))
            })
    }
    pub fn record(
        &self,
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
        if depth < o.min_depth {
            return Ok(());
        }
        let path = normalized(rel)?;
        let name = info
            .name
            .to_str()
            .ok_or_else(|| anyhow::anyhow!("Non-Unicode filename"))?;
        let empty = self.needs_empty
            && if info.traversable() {
                empty()?
            } else {
                info.searchable() && info.logical_size == 0
            };
        let s = Subject {
            info,
            root: self.root,
            rel: &path,
            native_rel: rel,
            name,
            empty,
            prefix: o.path_prefix.as_deref(),
        };
        let size = info.logical_size;
        let ext = s.extension().trim_start_matches('.');
        let has_ext = |v: &[String]| {
            v.iter()
                .any(|e| ext.eq_ignore_ascii_case(e.trim_start_matches('.')))
        };
        if !s.kind(&o.entry_kind)
            || o.empty_only && !empty
            || o.min_size.is_some_and(|v| size < v)
            || o.max_size.is_some_and(|v| size > v)
            || o.min_mtime_ms.is_some_and(|v| s.mtime() < v)
            || o.max_mtime_ms.is_some_and(|v| s.mtime() > v)
            || !o.extensions.is_empty() && !has_ext(&o.extensions)
            || has_ext(&o.exclude_extensions)
            || !self.names.is_empty() && !self.names.iter().any(|f| f.matches(name))
            || !self.all.iter().all(|f| f.matches(name))
            || !self.paths.iter().all(|f| f.matches(&path))
            || self.name_regex.as_ref().is_some_and(|f| !f.matches(name))
            || self.path_regex.as_ref().is_some_and(|f| !f.matches(&path))
            || self
                .excluded
                .iter()
                .any(|f| f.matches_either(&path, &self.root.join(rel).to_string_lossy()))
            || self.predicate.as_ref().is_some_and(|p| !p.matches(&s))
        {
            return Ok(());
        }
        let mut a = self.result.lock().unwrap();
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
                let key = s.extension();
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
                let cap = o
                    .max_collect
                    .unwrap_or(usize::MAX)
                    .min(if o.tail.is_none() {
                        o.limit.map_or(usize::MAX, |n| o.skip.saturating_add(n))
                    } else {
                        usize::MAX
                    });
                if cap == 0 {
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
                    "name" => text_key(name),
                    "path" => text_key(&path),
                    "size" => SortKey::Number(if o.powershell_order && info.is_dir {
                        -1
                    } else {
                        size.into()
                    }),
                    "allocated" => SortKey::Number(info.allocated_size.into()),
                    "mtime" => SortKey::Number(info.mtime_ns),
                    _ => SortKey::Order,
                };
                let row = Ranked {
                    key,
                    order: order.to_vec(),
                    descending: o.descending,
                    entry: TreeQueryEntry {
                        mtime_ms: s.mtime(),
                        rel_path: path.into_owned(),
                        is_dir: info.is_dir,
                        is_symlink: info.is_symlink,
                        is_hidden: info.is_hidden,
                        #[cfg(windows)]
                        attributes: info.attributes,
                        size,
                        allocated_bytes: info.allocated_size,
                    },
                };
                if a.rows.len() < cap {
                    a.rows.push(row)
                } else if a.rows.peek().is_some_and(|last| row < *last) {
                    *a.rows.peek_mut().unwrap() = row;
                }
            }
        }
        Ok(())
    }
    pub fn finish(self, backend: &str) -> TreeQueryResult {
        let a = self.result.into_inner().unwrap();
        let o = self.opts;
        let requested = if o.tail.is_some() {
            a.count as usize
        } else {
            o.limit.map_or(a.count as usize, |n| {
                n.saturating_add(o.skip).min(a.count as usize)
            })
        };
        let truncated = o.mode == "entries" && requested > a.rows.len();
        let mut entries: Vec<_> = a
            .rows
            .into_sorted_vec()
            .into_iter()
            .skip(o.skip)
            .take(o.limit.unwrap_or(usize::MAX))
            .map(|r| r.entry)
            .collect();
        if let Some(n) = o.tail {
            entries.drain(..entries.len().saturating_sub(n));
        }
        let mut stats = a.stats;
        stats.avg = (stats.count > 0).then(|| stats.sum as f64 / stats.count as f64);
        TreeQueryResult {
            backend: backend.into(),
            root: self.root.to_string_lossy().into_owned(),
            entries,
            total_matched: a.count,
            measure: (o.mode == "measure").then_some(stats),
            groups: a.groups.into_values().collect(),
            truncated,
        }
    }
    fn walk(
        &self,
        rel: &Path,
        depth: usize,
        order: &[usize],
        rules: Option<Rules>,
        cancel: &AtomicBool,
    ) -> Result<()> {
        check_cancel(cancel)?;
        let dir = self.root.join(rel);
        let mut items = match platform::scan_dir_entries(&dir, true) {
            Err(_) if self.opts.ignore_errors && depth > 0 => return Ok(()),
            result => result?,
        };
        let ordered = self.opts.mode == "entries";
        let per_dir = ordered && (self.opts.powershell_order || self.opts.directory_order);
        if ordered && (self.opts.powershell_order || self.opts.sort_directory_names) {
            items.sort_by_cached_key(|i| {
                (
                    self.opts.powershell_order && !i.is_dir,
                    if self.opts.powershell_order {
                        platform::ps_sort_key(&i.name.to_string_lossy())
                    } else {
                        i.name.to_string_lossy().to_lowercase().into_bytes()
                    },
                )
            });
        }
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
        for (i, info) in items.iter().enumerate() {
            check_cancel(cancel)?;
            let child = rel.join(&info.name);
            if self.prune(&child, info)?
                || rules.as_ref().is_some_and(|r| {
                    info.name == ".git" || r.ignored(&self.root.join(&child), info.traversable())
                })
            {
                continue;
            }
            let mut position = order.to_vec();
            if per_dir {
                position.push(0);
            }
            if ordered {
                position.push(i);
            }
            self.record(&child, info, depth + 1, &position, || {
                Ok(std::fs::read_dir(self.root.join(&child))?.next().is_none())
            })?;
            if info.traversable() && self.opts.max_depth.is_none_or(|d| depth + 1 < d) {
                if per_dir {
                    position[order.len()] = 1;
                }
                children.push((child, position));
            }
        }
        children
            .into_par_iter()
            .try_for_each(|(child, pos)| self.walk(&child, depth + 1, &pos, rules.clone(), cancel))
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
    #[cfg(windows)]
    if !opts.respect_gitignore
        && let Some(result) = super::win_service::query_tree(&root, opts, cancel)?
    {
        return Ok(result);
    }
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
                    return Ok(query.finish(platform::DIRECTORY_BACKEND));
                };
                Some(rules)
            } else {
                None
            };
        pool.install(|| query.walk(Path::new(""), 0, &[], rules, cancel))?;
    }
    Ok(query.finish(platform::DIRECTORY_BACKEND))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fs::{pool, tests::Temp};
    static RUN: AtomicBool = AtomicBool::new(false);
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
        assert_eq!(q.finish("test").entries[0].size, 4998);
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
