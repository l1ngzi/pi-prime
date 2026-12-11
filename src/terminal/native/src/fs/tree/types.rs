use super::super::spill::{SpillOptions, SpillResult};
use anyhow::Result;
use globset::{GlobBuilder, GlobMatcher};
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};


pub(in crate::fs) const INLINE_DIRS: usize = 64;
pub(super) const MAX_PARALLEL_DISK_WALKS: usize = 4;
pub(super) const STREAMING_SPILL_FLUSH_BYTES: usize = 64 * 1024;
pub(in crate::fs) static ACTIVE_DISK_WALKS: AtomicUsize = AtomicUsize::new(0);

pub(in crate::fs) struct DiskWalkGuard;
impl DiskWalkGuard {
    pub(in crate::fs) fn enter() -> Self {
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

// Compile once per request; both disk and volume walks use the same pruning rules.
pub(in crate::fs) struct Excludes(Vec<GlobMatcher>);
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
