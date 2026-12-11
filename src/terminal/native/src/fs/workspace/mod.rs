mod index;
mod manager;
#[cfg(test)]
mod tests;

use super::platform::{self, DirEntryInfo};
use super::trigram::{
    BINARY_PREFIX, CandidateSet, Document, MAX_INDEXED_FILE_BYTES, QueryPlan, TrigramIndex, binary,
};
use super::check_cancel;
use anyhow::Result;
use ignore::gitignore::{Gitignore, GitignoreBuilder};
use notify::{Event, EventKind};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, atomic::AtomicBool};
use std::time::Duration;

pub use manager::WorkspaceManager;


pub(super) const MAX_WORKSPACES: usize = 8;
pub(super) const IDLE: Duration = Duration::from_secs(15 * 60);
pub(super) const WALK_BATCH: usize = 8;

// Keep the original spelling for display. Compare paths component-wise, with
// Windows case folding, including when a deleted path can no longer be resolved.
pub(super) fn path_key(path: &Path) -> PathBuf {
    #[cfg(windows)]
    if let Some(s) = path.to_str() {
        return PathBuf::from(s.to_lowercase());
    }
    path.to_owned()
}

pub(super) fn absolute_node(path: &Path) -> io::Result<PathBuf> {
    let absolute = std::path::absolute(path)?;
    if let Ok(meta) = fs::symlink_metadata(&absolute)
        && !meta.is_symlink()
        && let Ok(real) = fs::canonicalize(&absolute)
    {
        return Ok(real);
    }
    // A deletion or a symlink refers to the directory entry, not its target.
    let mut missing = Vec::new();
    for ancestor in absolute.ancestors() {
        if !missing.is_empty()
            && let Ok(mut real) = fs::canonicalize(ancestor)
        {
            for name in missing.into_iter().rev() {
                real.push(name);
            }
            return Ok(real);
        }
        if let Some(name) = ancestor.file_name() {
            missing.push(name);
        }
    }
    Ok(absolute)
}

pub(in crate::fs) fn workspace_root(path: &Path) -> PathBuf {
    path.ancestors()
        .find(|p| p.join(".git").exists())
        .unwrap_or(path)
        .to_owned()
}

pub(super) fn git_exclude(dir: &Path) -> PathBuf {
    let dot = dir.join(".git");
    let gitdir = if dot.is_file() {
        fs::read_to_string(&dot)
            .ok()
            .and_then(|s| s.trim().strip_prefix("gitdir:").map(|p| dir.join(p.trim())))
            .unwrap_or(dot)
    } else {
        dot
    };
    let common = fs::read_to_string(gitdir.join("commondir"))
        .ok()
        .map(|s| gitdir.join(s.trim()))
        .unwrap_or(gitdir);
    common.join("info").join("exclude")
}

#[derive(Clone, Default)]
pub(in crate::fs) struct Rules(Vec<Arc<Gitignore>>);
impl Rules {
    pub(super) fn inherited(root: &Path) -> Self {
        let mut rules = Self::default();
        if !root.join(".git").exists() {
            let ancestors: Vec<_> = root.ancestors().skip(1).collect();
            for dir in ancestors.into_iter().rev() {
                let file = dir.join(".gitignore");
                if file.is_file() {
                    rules.add(dir, &file);
                }
            }
        }
        rules
    }
    pub(super) fn add(&mut self, dir: &Path, file: &Path) {
        let mut builder = GitignoreBuilder::new(dir);
        #[cfg(windows)]
        let exact = file
            .is_absolute()
            .then(|| platform::exact_path(file))
            .flatten();
        #[cfg(windows)]
        builder.add(exact.as_deref().unwrap_or(file)); // Valid patterns still apply if another line is invalid.
        #[cfg(not(windows))]
        builder.add(file); // Valid patterns still apply if another line is invalid.
        if let Ok(rules) = builder.build()
            && !rules.is_empty()
        {
            self.0.push(Arc::new(rules));
        }
    }

    pub(in crate::fs) fn enter(mut self, dir: &Path, git: bool, ignore: bool) -> Self {
        if git {
            self.0.clear();
            self.add(dir, &git_exclude(dir));
        }
        if ignore {
            self.add(dir, &dir.join(".gitignore"));
        }
        self
    }

    pub(in crate::fs) fn ignored(&self, path: &Path, dir: bool) -> bool {
        self.0
            .iter()
            .rev()
            .map(|g| g.matched(path, dir))
            .find(|m| !m.is_none())
            .is_some_and(|m| m.is_ignore())
    }

    // Load the same chain that walking here from the workspace root would use,
    // including pruning of ignored parents (a child negation cannot revive one).
    pub(super) fn before(root: &Path, path: &Path) -> Option<Self> {
        let mut current = root.to_owned();
        let mut rules = Self::inherited(root);
        for component in path.strip_prefix(root).ok()?.components() {
            rules = rules.enter(
                &current,
                current.join(".git").exists(),
                current.join(".gitignore").is_file(),
            );
            current.push(component);
            if component.as_os_str() == ".git" || rules.ignored(&current, true) {
                return None;
            }
        }
        Some(rules)
    }
}

pub(super) struct DirectorySource {
    pub(super) backend: &'static str,
    #[cfg(windows)]
    pub(super) groups: Option<Mutex<HashMap<PathBuf, Vec<DirEntryInfo>>>>,
}
impl DirectorySource {
    pub(super) fn load(path: &Path, allow_volume: bool, cancel: &AtomicBool) -> Result<Self> {
        #[cfg(windows)]
        if allow_volume && let Some((rows, backend)) = crate::fs::win_service::walk(path, cancel)? {
            return Self::from_rows(path, rows, backend, cancel);
        }
        #[cfg(not(windows))]
        let _ = (path, allow_volume, cancel);
        Ok(Self::disk())
    }
    pub(super) fn disk() -> Self {
        Self {
            backend: platform::DIRECTORY_BACKEND,
            #[cfg(windows)]
            groups: None,
        }
    }
    #[cfg(windows)]
    pub(super) fn from_rows(
        path: &Path,
        rows: Vec<crate::fs::ntfs_mft::MftTreeEntry>,
        backend: &'static str,
        cancel: &AtomicBool,
    ) -> Result<Self> {
        let mut dirs = HashMap::from([(0u32, path.to_owned())]);
        let mut groups: HashMap<PathBuf, Vec<DirEntryInfo>> = HashMap::new();
        for (i, row) in rows.into_iter().enumerate() {
            check_cancel(cancel)?;
            let parent = dirs
                .get(&row.parent)
                .ok_or_else(|| anyhow::anyhow!("Missing parent in NTFS tree"))?;
            let name = Path::new(&row.info.name);
            anyhow::ensure!(
                name.file_name() == Some(row.info.name.as_os_str()),
                "Invalid name in NTFS tree"
            );
            let child = row.info.traversable().then(|| parent.join(name));
            groups.entry(parent.clone()).or_default().push(row.info);
            if let Some(child) = child {
                dirs.insert(u32::try_from(i + 1)?, child);
            }
        }
        Ok(Self {
            backend,
            groups: Some(Mutex::new(groups)),
        })
    }
    pub(super) fn entries(&self, path: &Path, metadata: bool) -> io::Result<Vec<DirEntryInfo>> {
        #[cfg(windows)]
        if let Some(groups) = &self.groups {
            return Ok(groups.lock().unwrap().remove(path).unwrap_or_default());
        }
        platform::scan_dir_entries_fast(path, metadata)
    }
}

pub(super) struct Directory {
    pub(super) path: PathBuf,
    pub(super) inherited: Rules,
}
impl Directory {
    pub(super) fn entries(
        self,
        source: &DirectorySource,
        metadata: bool,
        gitfile: impl FnOnce(&Path),
    ) -> io::Result<(Rules, Vec<(PathBuf, DirEntryInfo)>, bool, bool)> {
        let infos = source.entries(&self.path, metadata)?;
        let custom_ignore = infos
            .iter()
            .any(|e| matches!(e.name.to_str(), Some(".ignore" | ".rgignore" | ".fdignore")));
        let marker = infos.iter().find(|e| e.name == ".git");
        let has_git = marker.is_some();
        if marker.is_some_and(|m| m.searchable()) {
            gitfile(&self.path);
        }
        let rules = self.inherited.enter(
            &self.path,
            has_git,
            infos
                .iter()
                .any(|e| e.name == ".gitignore" && e.searchable()),
        );
        let entries = infos
            .into_iter()
            .filter_map(|info| {
                if info.name == ".git" {
                    return None;
                }
                let path = self.path.join(&info.name);
                (!rules.ignored(&path, info.traversable())).then_some((path, info))
            })
            .collect();
        Ok((rules, entries, custom_ignore, has_git))
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Stamp {
    pub mtime_ns: i128,
    pub size: u64,
    pub(super) id: Option<(u64, u64)>,
}
impl From<&DirEntryInfo> for Stamp {
    fn from(e: &DirEntryInfo) -> Self {
        Self {
            mtime_ns: e.mtime_ns,
            size: e.logical_size,
            id: e.file_id,
        }
    }
}

#[derive(Clone)]
pub struct SearchEntry {
    pub path: Arc<Path>,
    pub dir: bool,
    pub file: bool,
    pub is_hidden: bool,
    pub stamp: Option<Stamp>,
}
impl SearchEntry {
    pub(super) fn new(path: PathBuf, info: &DirEntryInfo, metadata: bool) -> Self {
        Self {
            path: path.into(),
            dir: info.traversable(),
            file: info.searchable(),
            is_hidden: info.is_hidden,
            stamp: metadata.then(|| info.into()),
        }
    }
}

pub(super) fn document(path: &Path, size: u64) -> Document {
    let cap = if size > MAX_INDEXED_FILE_BYTES {
        BINARY_PREFIX as u64
    } else {
        MAX_INDEXED_FILE_BYTES + 1
    };
    let mut bytes = Vec::with_capacity(size.min(cap) as usize);
    if platform::open_file(path)
        .and_then(|f| f.take(cap).read_to_end(&mut bytes))
        .is_err()
    {
        return Document::Unindexed;
    }
    let utf16_be = if bytes.starts_with(b"\xff\xfe")
        && !(bytes.len() >= 4 && bytes[2] == 0 && bytes[3] == 0)
    {
        Some(false)
    } else if bytes.starts_with(b"\xfe\xff") {
        Some(true)
    } else {
        None
    };
    if let Some(be) = utf16_be {
        let eof = size <= MAX_INDEXED_FILE_BYTES;
        if bytes.len() == 2 || (bytes.len() >= 4 && (!eof || bytes.len() % 2 == 0)) {
            let mut pending = None;
            let mut decoded = Vec::new();
            if super::shell_grep::decode_utf16_lossy(
                &bytes[2..],
                be,
                &mut pending,
                &mut decoded,
                eof,
            )
            .is_some()
            {
                return if size > MAX_INDEXED_FILE_BYTES {
                    Document::Unindexed
                } else {
                    Document::from_bytes(&decoded)
                };
            }
        }
    }
    if size > MAX_INDEXED_FILE_BYTES && !binary(&bytes) {
        Document::Unindexed
    } else {
        Document::from_bytes(&bytes)
    }
}

pub(super) struct Record {
    pub(super) entry: SearchEntry,
    pub(super) seen: bool,
}
pub(super) type PathKey = (usize, PathBuf);
pub(super) fn order_key(path: &Path) -> PathKey {
    (path.components().count(), path_key(path))
}

#[derive(Default)]
pub(super) struct Tree {
    pub(super) paths: BTreeMap<PathKey, u32>,
    pub(super) records: HashMap<u32, Record>,
    pub(super) grams: TrigramIndex,
    pub(super) next_id: u32,
    pub(super) files: usize,
}
impl Tree {
    pub(super) fn put(&mut self, key: PathKey, entry: SearchEntry, content: Option<Document>) {
        let id = *self.paths.entry(key).or_insert_with(|| {
            let id = self.next_id;
            self.next_id = self
                .next_id
                .checked_add(1)
                .expect("workspace document ID space exhausted");
            id
        });
        if let Some(doc) = content {
            self.grams.add_doc(id, doc);
        } else {
            self.grams.remove_doc(id);
        }
        self.files += usize::from(entry.file);
        if let Some(old) = self.records.insert(id, Record { entry, seen: true }) {
            self.files -= usize::from(old.entry.file);
        }
    }
    pub(super) fn remove(&mut self, key: &PathKey) -> Option<SearchEntry> {
        let id = self.paths.remove(key)?;
        let record = self.records.remove(&id).unwrap();
        self.grams.remove_doc(id);
        self.files -= usize::from(record.entry.file);
        Some(record.entry)
    }

    pub(super) fn is_hidden_under(
        &self,
        search: &Path,
        entry: &SearchEntry,
        hidden_cache: &mut HashMap<PathBuf, bool>,
    ) -> Result<bool> {
        let Ok(rel) = entry.path.strip_prefix(search) else {
            return Ok(false);
        };
        if rel
            .components()
            .any(|c| c.as_os_str().as_encoded_bytes().starts_with(b"."))
        {
            return Ok(true);
        }
        #[cfg(windows)]
        {
            if entry.is_hidden {
                return Ok(true);
            }
            for ancestor in rel
                .ancestors()
                .skip(1)
                .take_while(|p| !p.as_os_str().is_empty())
            {
                if let Some(&h) = hidden_cache.get(ancestor) {
                    if h {
                        return Ok(true);
                    }
                    continue;
                }
                let full = search.join(ancestor);
                let h = if let Some(&id) = self.paths.get(&order_key(&full)) {
                    self.records[&id].entry.is_hidden
                } else {
                    platform::entry_info(&full)?.is_hidden
                };
                hidden_cache.insert(ancestor.to_owned(), h);
                if h {
                    return Ok(true);
                }
            }
        }
        #[cfg(not(windows))]
        let _ = hidden_cache;
        Ok(false)
    }

    pub(super) fn select(
        &self,
        search: &Path,
        plan: Option<&QueryPlan>,
        limit: usize,
        skip_hidden: bool,
        filter: &impl Fn(&SearchEntry) -> bool,
        cancel: &AtomicBool,
    ) -> Result<Vec<SearchEntry>> {
        let mut out = Vec::new();
        let base = path_key(search);
        let mut hidden_cache = HashMap::new();
        if let Some(plan) = plan
            && let CandidateSet::Docs(ids) = self.grams.query_candidates(plan)
        {
            for id in ids {
                check_cancel(cancel)?;
                let e = &self.records[&id].entry;
                if path_key(&e.path).starts_with(&base)
                    && filter(e)
                    && (!skip_hidden || !self.is_hidden_under(search, e, &mut hidden_cache)?)
                {
                    out.push(e.clone());
                    if out.len() == limit {
                        return Ok(out);
                    }
                }
            }
        } else {
            let max_depth = self.paths.last_key_value().map_or(0, |((d, _), _)| *d);
            for depth in base.components().count() + 1..=max_depth {
                for ((d, path), id) in self.paths.range((depth, base.clone())..) {
                    if *d != depth || !path.starts_with(&base) {
                        break;
                    }
                    check_cancel(cancel)?;
                    let e = &self.records[id].entry;
                    if (plan.is_none() || !self.grams.is_binary(*id))
                        && filter(e)
                        && (!skip_hidden || !self.is_hidden_under(search, e, &mut hidden_cache)?)
                    {
                        out.push(e.clone());
                        if out.len() == limit {
                            return Ok(out);
                        }
                    }
                }
            }
        }
        Ok(out)
    }
}

#[derive(Default)]
pub(super) struct Dirty {
    pub(super) paths: HashSet<PathBuf>,
    pub(super) reconcile: bool,
}
pub(super) fn rules_changed(path: &Path) -> bool {
    path.file_name().is_some_and(|n| {
        matches!(
            n.to_str(),
            Some(".gitignore" | ".git" | ".ignore" | ".rgignore" | ".fdignore")
        )
    }) || path.ends_with(".git/info")
        || path.ends_with("info/exclude")
}
impl Dirty {
    pub(super) fn push(&mut self, path: PathBuf) {
        if rules_changed(&path) {
            self.reconcile = true;
        } else if !path.components().any(|c| c.as_os_str() == ".git") {
            self.paths.insert(path);
        }
    }
    pub(super) fn event(
        &mut self,
        event: notify::Result<Event>,
        root: &Path,
        external: &Mutex<HashSet<PathBuf>>,
    ) {
        match event {
            Ok(e) if e.need_rescan() || matches!(e.kind, EventKind::Other | EventKind::Any) => {
                self.reconcile = true
            }
            Ok(e)
                if !matches!(e.kind, EventKind::Access(_))
                    || matches!(
                        e.kind,
                        EventKind::Access(notify::event::AccessKind::Close(
                            notify::event::AccessMode::Write
                        ))
                    ) =>
            {
                for path in e.paths {
                    if path.starts_with(root) {
                        self.push(path);
                    } else if external
                        .lock()
                        .unwrap()
                        .iter()
                        .any(|file| file.starts_with(&path))
                    {
                        self.reconcile = true;
                    }
                }
            }
            Err(_) => self.reconcile = true,
            _ => {}
        }
    }
}
