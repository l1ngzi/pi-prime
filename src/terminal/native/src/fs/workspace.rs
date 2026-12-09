use super::platform::{self, DirEntryInfo};
use super::trigram::{
    BINARY_PREFIX, CandidateSet, Document, MAX_INDEXED_FILE_BYTES, QueryPlan, TrigramIndex, binary,
};
use super::{
    check_cancel, env_threads, index_pool_threads, logical_cpus, pool_sized, search_pool_threads,
};
use anyhow::Result;
use ignore::gitignore::{Gitignore, GitignoreBuilder};
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use rayon::prelude::*;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::{
    Arc, Condvar, Mutex,
    atomic::{AtomicBool, AtomicUsize, Ordering},
};
use std::time::{Duration, Instant};

const MAX_WORKSPACES: usize = 8;
const IDLE: Duration = Duration::from_secs(15 * 60);
const WALK_BATCH: usize = 8;

// Keep the original spelling for display. Compare paths component-wise, with
// Windows case folding, including when a deleted path can no longer be resolved.
fn path_key(path: &Path) -> PathBuf {
    #[cfg(windows)]
    if let Some(s) = path.to_str() {
        return PathBuf::from(s.to_lowercase());
    }
    path.to_owned()
}

fn absolute_node(path: &Path) -> io::Result<PathBuf> {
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

pub(super) fn workspace_root(path: &Path) -> PathBuf {
    path.ancestors()
        .find(|p| p.join(".git").exists())
        .unwrap_or(path)
        .to_owned()
}

fn git_exclude(dir: &Path) -> PathBuf {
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
pub(super) struct Rules(Vec<Arc<Gitignore>>);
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
    fn add(&mut self, dir: &Path, file: &Path) {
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

    pub(super) fn enter(mut self, dir: &Path, git: bool, ignore: bool) -> Self {
        if git {
            self.0.clear();
            self.add(dir, &git_exclude(dir));
        }
        if ignore {
            self.add(dir, &dir.join(".gitignore"));
        }
        self
    }

    pub(super) fn ignored(&self, path: &Path, dir: bool) -> bool {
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

struct DirectorySource {
    backend: &'static str,
    #[cfg(windows)]
    groups: Option<Mutex<HashMap<PathBuf, Vec<DirEntryInfo>>>>,
}
impl DirectorySource {
    fn load(path: &Path, allow_volume: bool, cancel: &AtomicBool) -> Result<Self> {
        #[cfg(windows)]
        if allow_volume && let Some((rows, backend)) = super::win_service::walk(path, cancel)? {
            return Self::from_rows(path, rows, backend, cancel);
        }
        #[cfg(not(windows))]
        let _ = (path, allow_volume, cancel);
        Ok(Self::disk())
    }
    fn disk() -> Self {
        Self {
            backend: platform::DIRECTORY_BACKEND,
            #[cfg(windows)]
            groups: None,
        }
    }
    #[cfg(windows)]
    fn from_rows(
        path: &Path,
        rows: Vec<super::ntfs_mft::MftTreeEntry>,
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
    fn entries(&self, path: &Path, metadata: bool) -> io::Result<Vec<DirEntryInfo>> {
        #[cfg(windows)]
        if let Some(groups) = &self.groups {
            return Ok(groups.lock().unwrap().remove(path).unwrap_or_default());
        }
        platform::scan_dir_entries_fast(path, metadata)
    }
}

struct Directory {
    path: PathBuf,
    inherited: Rules,
}
impl Directory {
    fn entries(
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
    id: Option<(u64, u64)>,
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
    fn new(path: PathBuf, info: &DirEntryInfo, metadata: bool) -> Self {
        Self {
            path: path.into(),
            dir: info.traversable(),
            file: info.searchable(),
            is_hidden: info.is_hidden,
            stamp: metadata.then(|| info.into()),
        }
    }
}

fn document(path: &Path, size: u64) -> Document {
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

struct Record {
    entry: SearchEntry,
    seen: bool,
}
type PathKey = (usize, PathBuf);
fn order_key(path: &Path) -> PathKey {
    (path.components().count(), path_key(path))
}

#[derive(Default)]
struct Tree {
    paths: BTreeMap<PathKey, u32>,
    records: HashMap<u32, Record>,
    grams: TrigramIndex,
    next_id: u32,
    files: usize,
}
impl Tree {
    fn put(&mut self, key: PathKey, entry: SearchEntry, content: Option<Document>) {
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
    fn remove(&mut self, key: &PathKey) -> Option<SearchEntry> {
        let id = self.paths.remove(key)?;
        let record = self.records.remove(&id).unwrap();
        self.grams.remove_doc(id);
        self.files -= usize::from(record.entry.file);
        Some(record.entry)
    }

    fn is_hidden_under(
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

    fn select(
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
struct Dirty {
    paths: HashSet<PathBuf>,
    reconcile: bool,
}
fn rules_changed(path: &Path) -> bool {
    path.file_name().is_some_and(|n| {
        matches!(
            n.to_str(),
            Some(".gitignore" | ".git" | ".ignore" | ".rgignore" | ".fdignore")
        )
    }) || path.ends_with(".git/info")
        || path.ends_with("info/exclude")
}
impl Dirty {
    fn push(&mut self, path: PathBuf) {
        if rules_changed(&path) {
            self.reconcile = true;
        } else if !path.components().any(|c| c.as_os_str() == ".git") {
            self.paths.insert(path);
        }
    }
    fn event(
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
                let folder_change = matches!(
                    e.kind,
                    EventKind::Create(notify::event::CreateKind::Folder)
                        | EventKind::Remove(notify::event::RemoveKind::Folder)
                );
                for path in e.paths {
                    if path.starts_with(root) {
                        if folder_change && !path.components().any(|c| c.as_os_str() == ".git") {
                            self.reconcile = true;
                        } else {
                            self.push(path);
                        }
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

#[derive(Clone, Copy, PartialEq, Eq)]
enum Phase {
    Warming,
    Ready,
    Reconciling,
}
struct State {
    phase: Phase,
    backend: &'static str,
    retry_at: Option<Instant>,
    refreshing: bool,
}

struct Background {
    pool: rayon::ThreadPool,
    active: Mutex<usize>,
    idle: Condvar,
}
impl Background {
    fn spawn(self: &Arc<Self>, work: impl FnOnce() + Send + 'static) {
        *self.active.lock().unwrap() += 1;
        let finish = Finish(self.clone());
        self.pool.spawn(move || {
            let _finish = finish;
            work();
        });
    }
}
struct Finish(Arc<Background>);
impl Drop for Finish {
    fn drop(&mut self) {
        *self.0.active.lock().unwrap() -= 1;
        self.0.idle.notify_all();
    }
}

struct WorkspaceIndex {
    shell_fallback_dirs: Mutex<HashSet<PathBuf>>,
    git_dirs: Mutex<HashSet<PathBuf>>,
    root_id: Mutex<Option<(u64, u64)>>,
    root: PathBuf,
    allow_volume: bool,
    state: Mutex<State>,
    state_cv: Condvar,
    tree: Mutex<Tree>,
    refresh_scheduled: AtomicBool,
    dirty: Arc<Mutex<Dirty>>,
    watcher: Mutex<Option<RecommendedWatcher>>,
    extra_dirs: Mutex<HashSet<PathBuf>>,
    external_rules: Arc<Mutex<HashSet<PathBuf>>>,
    watch_failed: AtomicBool,
    stopped: AtomicBool,
    background: Arc<Background>,
}

impl WorkspaceIndex {
    fn attach(&self) -> notify::Result<()> {
        let dirty = self.dirty.clone();
        let external = self.external_rules.clone();
        let root = self.root.clone();
        let mut watcher = RecommendedWatcher::new(
            move |e| dirty.lock().unwrap().event(e, &root, &external),
            notify::Config::default().with_follow_symlinks(false),
        )?;
        watcher.watch(&self.root, RecursiveMode::Recursive)?;
        self.extra_dirs.lock().unwrap().clear();
        self.external_rules.lock().unwrap().clear();
        *self.watcher.lock().unwrap() = Some(watcher);
        Ok(())
    }

    // Linked worktrees can store info/exclude outside the watched tree.
    // Non-repository searches can inherit a .gitignore above the search root.
    fn watch_rule(&self, file: &Path) {
        let Ok(file) = absolute_node(file) else {
            self.watch_failed.store(true, Ordering::Relaxed);
            return;
        };
        if file.starts_with(&self.root) {
            return;
        }
        self.external_rules.lock().unwrap().insert(file.clone());
        let mut extra = self.extra_dirs.lock().unwrap();
        for dir in file.ancestors().skip(1) {
            if !dir.is_dir() {
                continue;
            }
            if !extra.contains(dir) {
                let mut watcher = self.watcher.lock().unwrap();
                if !watcher
                    .as_mut()
                    .is_some_and(|w| w.watch(dir, RecursiveMode::NonRecursive).is_ok())
                {
                    self.watch_failed.store(true, Ordering::Relaxed);
                    return;
                }
                extra.insert(dir.to_owned());
            }
            break;
        }
    }

    fn start(self: &Arc<Self>) {
        let ws = self.clone();
        self.background.spawn(move || {
            if ws.stopped.load(Ordering::Relaxed) {
                return;
            }
            // A rescan can follow deletion/recreation of a watched directory.
            // Register the new watcher before replacing the old subscription.
            let id_before = platform::entry_info(&ws.root).ok().and_then(|e| e.file_id);
            let attached = ws.attach().is_ok();
            let id_after = attached
                .then(|| platform::entry_info(&ws.root).ok().and_then(|e| e.file_id))
                .flatten();
            let verified_root_id = if id_before.is_some() && id_before == id_after {
                id_after
            } else {
                None
            };
            *ws.root_id.lock().unwrap() = verified_root_id;
            let scan = || -> Result<&'static str> {
                ws.shell_fallback_dirs.lock().unwrap().clear();
                ws.git_dirs.lock().unwrap().clear();
                anyhow::ensure!(attached, "watcher unavailable");
                anyhow::ensure!(
                    verified_root_id.is_some(),
                    "workspace root identity changed or unavailable during attach"
                );
                ws.watch_failed.store(false, Ordering::Relaxed);
                if !ws.root.join(".git").exists() {
                    for parent in ws.root.ancestors().skip(1) {
                        ws.watch_rule(&parent.join(".gitignore"));
                    }
                }
                for record in ws.tree.lock().unwrap().records.values_mut() {
                    record.seen = false;
                }
                let source = DirectorySource::load(&ws.root, ws.allow_volume, &ws.stopped)?;
                ws.build_dir(
                    &source,
                    Directory {
                        path: ws.root.clone(),
                        inherited: Rules::inherited(&ws.root),
                    },
                )?;
                anyhow::ensure!(
                    !ws.watch_failed.load(Ordering::Relaxed),
                    "ignore file watcher unavailable"
                );
                anyhow::ensure!(
                    platform::entry_info(&ws.root).ok().and_then(|e| e.file_id) == verified_root_id,
                    "workspace root changed during scan"
                );
                let mut tree = ws.tree.lock().unwrap();
                let removed: Vec<_> = tree
                    .records
                    .values()
                    .filter(|r| !r.seen)
                    .map(|r| order_key(&r.entry.path))
                    .collect();
                for key in removed {
                    tree.remove(&key);
                }
                Ok(source.backend)
            };
            let result = scan();
            let mut state = ws.state.lock().unwrap();
            if let Ok(backend) = result {
                state.backend = backend;
                state.phase = Phase::Ready;
                state.retry_at = None;
            } else {
                state.retry_at = Some(Instant::now() + Duration::from_secs(2));
            }
        });
    }

    fn build_dir(&self, source: &DirectorySource, dir: Directory) -> Result<()> {
        check_cancel(&self.stopped)?;
        let top = dir.path == self.root;
        let listing = dir.path.clone();
        let (rules, entries, custom, has_git) =
            match dir.entries(source, true, |p| self.watch_rule(&git_exclude(p))) {
                Ok(e) => e,
                Err(e) if top => return Err(e.into()),
                Err(_) => {
                    self.shell_fallback_dirs.lock().unwrap().insert(listing);
                    return Ok(());
                }
            };
        if has_git {
            self.git_dirs.lock().unwrap().insert(listing.clone());
        }
        if custom {
            self.shell_fallback_dirs.lock().unwrap().insert(listing);
        }
        if entries.is_empty() {
            return Ok(());
        }
        let mut subdirs = Vec::new();
        let mut changed = Vec::new();
        {
            let mut tree = self.tree.lock().unwrap();
            for (path, info) in entries {
                let key = order_key(&path);
                let unchanged = tree
                    .paths
                    .get(&key)
                    .copied()
                    .and_then(|id| tree.records.get_mut(&id))
                    .is_some_and(|r| {
                        let same = r.entry.stamp == Some((&info).into())
                            && r.entry.dir == info.traversable()
                            && r.entry.file == info.searchable()
                            && r.entry.is_hidden == info.is_hidden
                            && *r.entry.path == *path;
                        r.seen = same;
                        same
                    });
                if info.traversable() {
                    subdirs.push(path.clone());
                }
                if !unchanged {
                    changed.push((key, path, info));
                }
            }
        }
        if !changed.is_empty() {
            // Chunk very large flat directories to bound peak in-flight memory and keep
            // cancellation responsive while still eliminating per-file mutex thrashing.
            const INDEX_BATCH: usize = 64;
            let mut rest = changed;
            while !rest.is_empty() {
                check_cancel(&self.stopped)?;
                let split = rest.len().saturating_sub(INDEX_BATCH);
                let batch = rest.split_off(split);
                let prepared: Vec<_> = batch
                    .into_par_iter()
                    .map(|(key, path, info)| -> Result<_> {
                        check_cancel(&self.stopped)?;
                        let content = info
                            .searchable()
                            .then(|| document(&path, info.logical_size));
                        let entry = SearchEntry::new(path, &info, true);
                        Ok((key, entry, content))
                    })
                    .collect::<Result<Vec<_>>>()?;
                let mut tree = self.tree.lock().unwrap();
                for (key, entry, content) in prepared {
                    tree.put(key, entry, content);
                }
            }
        }
        subdirs.into_par_iter().try_for_each(|path| -> Result<()> {
            self.build_dir(
                source,
                Directory {
                    path,
                    inherited: rules.clone(),
                },
            )
        })
    }

    fn scan_dir_cancellable(
        dir_path: &Path,
        cancel: &AtomicBool,
    ) -> Result<Option<Vec<DirEntryInfo>>> {
        check_cancel(cancel)?;
        #[cfg(unix)]
        {
            let Ok(mut reader) = platform::UnixDirReader::open_full(dir_path) else {
                return Ok(None);
            };
            let mut infos = Vec::new();
            loop {
                check_cancel(cancel)?;
                match reader.next_entry() {
                    Ok(Some(info)) => infos.push(info),
                    Ok(None) => return Ok(Some(infos)),
                    Err(_) => return Ok(None),
                }
            }
        }
        #[cfg(windows)]
        {
            let Ok(handle) = platform::open_dir_root(dir_path) else {
                return Ok(None);
            };
            let volume = platform::volume_serial(dir_path);
            let mut infos = Vec::new();
            match platform::scan_dir_handle_streaming(&handle, true, |raw| {
                check_cancel(cancel)?;
                infos.push(raw.to_dir_entry_info(volume));
                Ok(())
            }) {
                Ok(()) => Ok(Some(infos)),
                Err(e) if cancel.load(Ordering::Relaxed) => Err(e),
                Err(_) => Ok(None),
            }
        }
    }

    // Incrementally sync a single existing directory's immediate children without
    // invalidating the entire workspace. Returns Ok(true) whenever ignore rules,
    // repository boundaries, or subdirectory topology/identity/membership changed
    // and a full reconcile is required. Disk reads run outside `self.tree` and check `cancel`.
    fn refresh_dir(&self, dir_path: &Path, cancel: &AtomicBool) -> Result<bool> {
        check_cancel(cancel)?;
        let Some(inherited) = Rules::before(&self.root, dir_path) else {
            return Ok(true);
        };
        let Some(infos) = Self::scan_dir_cancellable(dir_path, cancel)? else {
            return Ok(true);
        };
        check_cancel(cancel)?;
        let has_custom = infos
            .iter()
            .any(|e| matches!(e.name.to_str(), Some(".ignore" | ".rgignore" | ".fdignore")));
        if has_custom != self.shell_fallback_dirs.lock().unwrap().contains(dir_path) {
            return Ok(true);
        }
        let has_git = infos.iter().any(|e| e.name == ".git");
        let had_git = self.git_dirs.lock().unwrap().contains(dir_path);
        if has_git != had_git || (dir_path != self.root && has_git) {
            // Repository boundary changes or nested repositories alter ignore inheritance.
            return Ok(true);
        }
        let has_gitignore = infos
            .iter()
            .any(|e| e.name == ".gitignore" && e.searchable());
        let gitignore_key = order_key(&dir_path.join(".gitignore"));

        let rules = inherited.enter(dir_path, has_git, has_gitignore);
        let mut current: HashMap<PathKey, (PathBuf, DirEntryInfo)> = HashMap::new();
        for info in infos {
            if info.name == ".git" {
                continue;
            }
            let child = dir_path.join(&info.name);
            if rules.ignored(&child, info.traversable()) {
                continue;
            }
            current.insert(order_key(&child), (child, info));
        }

        let mut changed_leaves: Vec<(PathKey, PathBuf, DirEntryInfo)> = Vec::new();
        {
            let mut tree = self.tree.lock().unwrap();
            let prev_gitignore_stamp = tree
                .paths
                .get(&gitignore_key)
                .and_then(|id| tree.records.get(id))
                .and_then(|r| r.entry.stamp);
            let cur_gitignore_stamp = current
                .get(&gitignore_key)
                .filter(|(_, info)| info.searchable())
                .map(|(_, info)| Stamp::from(info));
            match (cur_gitignore_stamp, prev_gitignore_stamp) {
                (Some(cur), Some(prev)) if prev == cur => {}
                (None, None) if !has_gitignore => {}
                _ => return Ok(true),
            }

            let child_depth = dir_path.components().count() + 1;
            let base = path_key(dir_path);
            let existing: Vec<(PathKey, bool)> = tree
                .paths
                .range((child_depth, base.clone())..)
                .take_while(|((d, p), _)| *d == child_depth && p.starts_with(&base))
                .map(|(k, id)| (k.clone(), tree.records[id].entry.dir))
                .collect();

            // Fail-safe: any removed, added, replaced, case-renamed, or modified subdirectory
            // requires a full reconcile so its subtree never retains stale paths or entries.
            for (k, was_dir) in &existing {
                if *was_dir && !current.get(k).is_some_and(|(_, i)| i.traversable()) {
                    return Ok(true);
                }
            }
            for (k, (child, info)) in &current {
                if !info.traversable() {
                    continue;
                }
                let unchanged_dir = tree
                    .paths
                    .get(k)
                    .and_then(|id| tree.records.get(id))
                    .is_some_and(|rec| {
                        rec.entry.dir
                            && info.file_id.is_some()
                            && rec.entry.stamp == Some(Stamp::from(info))
                            && *rec.entry.path == *child
                    });
                if !unchanged_dir {
                    return Ok(true);
                }
            }

            // Apply pure leaf removals and verified same-identity subdirectory hidden updates.
            for (k, was_dir) in existing {
                if !was_dir && !current.contains_key(&k) {
                    tree.remove(&k);
                }
            }
            for (k, (child, info)) in current {
                if info.traversable() {
                    if let Some(&id) = tree.paths.get(&k)
                        && let Some(rec) = tree.records.get_mut(&id)
                    {
                        rec.entry.is_hidden = info.is_hidden;
                    }
                    continue;
                }
                let unchanged = tree
                    .paths
                    .get(&k)
                    .and_then(|id| tree.records.get(id))
                    .is_some_and(|r| {
                        r.entry.stamp == Some((&info).into())
                            && !r.entry.dir
                            && r.entry.file == info.searchable()
                            && r.entry.is_hidden == info.is_hidden
                            && *r.entry.path == *child
                    });
                if !unchanged {
                    changed_leaves.push((k, child, info));
                }
            }
        }

        const REFRESH_BATCH: usize = 8;
        let mut iter = changed_leaves.into_iter();
        loop {
            let mut batch = Vec::with_capacity(REFRESH_BATCH);
            for (k, child, info) in iter.by_ref().take(REFRESH_BATCH) {
                check_cancel(cancel)?;
                let doc = info
                    .searchable()
                    .then(|| document(&child, info.logical_size));
                batch.push((k, SearchEntry::new(child, &info, true), doc));
            }
            if batch.is_empty() {
                break;
            }
            let mut tree = self.tree.lock().unwrap();
            for (k, entry, doc) in batch {
                tree.put(k, entry, doc);
            }
        }
        Ok(false)
    }

    // Returns Ok(true) if a directory change also requires comparing the subtree
    // or reattaching the watcher.
    fn refresh(&self, raw: &Path, cancel: &AtomicBool) -> Result<bool> {
        check_cancel(cancel)?;
        let Ok(path) = absolute_node(raw) else {
            return Ok(true);
        };
        let key = order_key(&path);
        if !key.1.starts_with(path_key(&self.root)) {
            return Ok(false);
        }
        if path == self.root {
            let Ok(info) = platform::entry_info(&self.root) else {
                return Ok(true);
            };
            let expected = *self.root_id.lock().unwrap();
            if !info.traversable() || expected.is_none() || info.file_id != expected {
                return Ok(true);
            }
            return self.refresh_dir(&path, cancel);
        }
        let Ok(info) = platform::entry_info(&path) else {
            return Ok(self
                .tree
                .lock()
                .unwrap()
                .remove(&key)
                .is_some_and(|e| e.dir));
        };
        let parent = path.parent().unwrap();
        let rules = Rules::before(&self.root, parent).map(|r| {
            r.enter(
                parent,
                parent.join(".git").exists(),
                parent.join(".gitignore").is_file(),
            )
        });
        if rules.is_none_or(|r| r.ignored(&path, info.traversable())) {
            return Ok(self
                .tree
                .lock()
                .unwrap()
                .remove(&key)
                .is_some_and(|e| e.dir));
        }
        if info.traversable() {
            {
                let mut tree = self.tree.lock().unwrap();
                let same_dir = tree
                    .paths
                    .get(&key)
                    .copied()
                    .and_then(|id| tree.records.get_mut(&id))
                    .is_some_and(|rec| {
                        if rec.entry.dir
                            && info.file_id.is_some()
                            && rec.entry.stamp.and_then(|s| s.id) == info.file_id
                            && *rec.entry.path == *path
                        {
                            rec.entry.is_hidden = info.is_hidden;
                            rec.entry.stamp = Some((&info).into());
                            true
                        } else {
                            false
                        }
                    });
                if !same_dir {
                    return Ok(true);
                }
            }
            return self.refresh_dir(&path, cancel);
        }
        check_cancel(cancel)?;
        let doc = info
            .searchable()
            .then(|| document(&path, info.logical_size));
        let mut tree = self.tree.lock().unwrap();
        let was_dir = tree
            .paths
            .get(&key)
            .is_some_and(|id| tree.records[id].entry.dir);
        let subtree =
            (parent != self.root && !tree.paths.contains_key(&order_key(parent))) || was_dir;
        tree.put(key, SearchEntry::new(path, &info, true), doc);
        Ok(subtree)
    }

    fn ready_guard<'a>(
        self: &'a Arc<Self>,
        cancel: &AtomicBool,
        wait_if_refreshing: bool,
    ) -> Result<Option<std::sync::MutexGuard<'a, State>>> {
        struct RefreshGuard<'b>(&'b WorkspaceIndex);
        impl Drop for RefreshGuard<'_> {
            fn drop(&mut self) {
                self.0.state.lock().unwrap().refreshing = false;
                self.0.state_cv.notify_all();
            }
        }
        let mut state = self.state.lock().unwrap();
        loop {
            if self.stopped.load(Ordering::Relaxed) {
                return Ok(None);
            }
            if state.phase != Phase::Ready {
                if state.retry_at.is_some_and(|t| Instant::now() >= t) {
                    state.retry_at = None;
                    self.start();
                }
                return Ok(None);
            }
            if state.refreshing {
                if !wait_if_refreshing {
                    return Ok(None);
                }
                check_cancel(cancel)?;
                let (next, _) = self
                    .state_cv
                    .wait_timeout(state, Duration::from_millis(10))
                    .unwrap();
                state = next;
                continue;
            }
            check_cancel(cancel)?;
            let dirty = std::mem::take(&mut *self.dirty.lock().unwrap());
            if dirty.reconcile {
                // Keep explicit changes as well: a write can preserve size and mtime.
                self.dirty.lock().unwrap().paths.extend(dirty.paths);
                state.phase = Phase::Reconciling;
                self.start();
                return Ok(None);
            }
            if dirty.paths.is_empty() {
                return Ok(Some(state));
            }
            // Drop `self.state` while running disk I/O so concurrent queries never block on
            // the state mutex and waiting callers can honor their own cancellation tokens.
            state.refreshing = true;
            drop(state);
            let _refresh_guard = RefreshGuard(self);
            let mut paths = dirty.paths.into_iter();
            while let Some(path) = paths.next() {
                if cancel.load(Ordering::Relaxed) {
                    self.dirty
                        .lock()
                        .unwrap()
                        .paths
                        .extend(std::iter::once(path).chain(paths));
                    anyhow::bail!("Operation aborted");
                }
                match self.refresh(&path, cancel) {
                    Ok(true) => self.dirty.lock().unwrap().reconcile = true,
                    Ok(false) => {}
                    Err(err) => {
                        self.dirty
                            .lock()
                            .unwrap()
                            .paths
                            .extend(std::iter::once(path).chain(paths));
                        return Err(err);
                    }
                }
            }
            drop(_refresh_guard);
            state = self.state.lock().unwrap();
        }
    }

    fn retire(&self) {
        self.stopped.store(true, Ordering::Relaxed);
        self.state_cv.notify_all();
        self.watcher.lock().unwrap().take();
    }
}

pub struct WorkspaceManager {
    cache: Mutex<VecDeque<(Instant, Arc<WorkspaceIndex>)>>,
    background: Arc<Background>,
    trigram_bytes: Arc<AtomicUsize>,
    pub search_pool: rayon::ThreadPool,
}
impl WorkspaceManager {
    pub fn new() -> Result<Self> {
        let cpus = logical_cpus();
        let over = env_threads();
        Ok(Self {
            cache: Default::default(),
            trigram_bytes: Default::default(),
            background: Arc::new(Background {
                pool: pool_sized("fs-index", index_pool_threads(cpus, over))?,
                active: Mutex::new(0),
                idle: Condvar::new(),
            }),
            search_pool: pool_sized("fs-search", search_pool_threads(cpus, over))?,
        })
    }

    pub fn evict_idle(&self) {
        let mut cache = self.cache.lock().unwrap();
        while cache
            .front()
            .is_some_and(|(time, _)| time.elapsed() >= IDLE)
        {
            cache.pop_front().unwrap().1.retire();
        }
    }

    fn workspace(&self, dir: &Path, allow_volume: bool) -> Arc<WorkspaceIndex> {
        let root = workspace_root(dir);
        self.evict_idle();
        let mut cache = self.cache.lock().unwrap();
        let ws = if let Some(pos) = cache
            .iter()
            .position(|(_, ws)| ws.root == root && ws.allow_volume == allow_volume)
        {
            cache.remove(pos).unwrap().1
        } else {
            if cache.len() == MAX_WORKSPACES {
                cache.pop_front().unwrap().1.retire();
            }
            let ws = Arc::new(WorkspaceIndex {
                shell_fallback_dirs: Default::default(),
                git_dirs: Default::default(),
                root_id: Default::default(),
                root,
                allow_volume,
                dirty: Default::default(),
                state: Mutex::new(State {
                    phase: Phase::Warming,
                    backend: platform::DIRECTORY_BACKEND,
                    retry_at: None,
                    refreshing: false,
                }),
                state_cv: Condvar::new(),
                tree: Mutex::new(Tree {
                    grams: TrigramIndex::sharing(self.trigram_bytes.clone()),
                    ..Default::default()
                }),
                refresh_scheduled: AtomicBool::new(false),
                watcher: Default::default(),
                extra_dirs: Default::default(),
                external_rules: Default::default(),
                watch_failed: AtomicBool::new(false),
                stopped: false.into(),
                background: self.background.clone(),
            });
            ws.start();
            ws
        };
        cache.push_back((Instant::now(), ws.clone()));
        ws
    }

    pub fn candidates(
        &self,
        search: &Path,
        original: &Path,
        plan: Option<&QueryPlan>,
        limit: usize,
        filter: impl Fn(&SearchEntry) -> bool,
        strict_shell: bool,
        cancel: &AtomicBool,
    ) -> Result<(Vec<SearchEntry>, bool, &'static str)> {
        #[cfg(windows)]
        let allow_volume = super::ntfs_mft::same_route(original, search);
        #[cfg(not(windows))]
        let allow_volume = {
            let _ = original;
            false
        };
        let ws = self.workspace(search, allow_volume);
        if let Some(state) = ws.ready_guard(cancel, true)? {
            anyhow::ensure!(
                !strict_shell
                    || !ws
                        .shell_fallback_dirs
                        .lock()
                        .unwrap()
                        .iter()
                        .any(|p| p.starts_with(search) || search.starts_with(p)),
                "Workspace requires shell traversal"
            );
            return Ok((
                ws.tree
                    .lock()
                    .unwrap()
                    .select(search, plan, limit, false, &filter, cancel)?,
                true,
                state.backend,
            ));
        }
        // Process parallel batches in breadth-first, name-sorted order. This
        // gives the same first N entries as the warm depth/path B-tree.
        let mut found = Vec::new();
        let Some(inherited) = Rules::before(&ws.root, search) else {
            return Ok((found, false, platform::DIRECTORY_BACKEND));
        };
        let disk = DirectorySource::disk();
        let mut bulk_source = None;
        let mut todo = VecDeque::from([Directory {
            path: search.to_owned(),
            inherited,
        }]);
        let mut inline_left = if strict_shell {
            super::tree::INLINE_DIRS
        } else {
            0
        };
        while !todo.is_empty() {
            check_cancel(cancel)?;
            let source = if inline_left > 0 {
                &disk
            } else {
                match &mut bulk_source {
                    Some(source) => source,
                    slot @ None => {
                        slot.insert(DirectorySource::load(search, allow_volume, cancel)?)
                    }
                }
            };
            let read = |dir: Directory| {
                let top = dir.path == search;
                (top, dir.entries(source, false, |_| {}))
            };
            let dirs: Vec<_> = if inline_left > 0 {
                inline_left -= 1;
                vec![read(todo.pop_front().unwrap())]
            } else {
                let batch: Vec<_> = todo.drain(..todo.len().min(WALK_BATCH)).collect();
                self.search_pool
                    .install(|| batch.into_par_iter().map(read).collect())
            };
            for (top, result) in dirs {
                let (rules, mut entries, custom, _) = match result {
                    Ok(entries) => entries,
                    Err(e) if top || strict_shell => return Err(e.into()),
                    Err(_) => continue,
                };
                anyhow::ensure!(
                    !custom || !strict_shell,
                    "Custom ignore file requires the original binary"
                );
                entries.sort_by_cached_key(|(_, i)| path_key(Path::new(&i.name)));
                for (path, info) in entries {
                    check_cancel(cancel)?;
                    let e = SearchEntry::new(path.clone(), &info, false);
                    if filter(&e) {
                        found.push(e);
                        if found.len() == limit {
                            return Ok((found, false, source.backend));
                        }
                    }
                    if info.traversable() {
                        todo.push_back(Directory {
                            path,
                            inherited: rules.clone(),
                        });
                    }
                }
            }
        }
        Ok((
            found,
            false,
            bulk_source.map_or(disk.backend, |source| source.backend),
        ))
    }

    /// Return trigram-pruned candidates if the workspace is already warm; otherwise
    /// kick off background indexing and return `None` so callers can use fused streaming scans.
    #[allow(clippy::too_many_arguments)]
    pub fn warm_candidates_or_start(
        &self,
        search: &Path,
        original: &Path,
        plan: Option<&QueryPlan>,
        limit: usize,
        skip_hidden: bool,
        filter: impl Fn(&SearchEntry) -> bool,
        strict_shell: bool,
        cancel: &AtomicBool,
    ) -> Result<Option<(Vec<SearchEntry>, &'static str)>> {
        #[cfg(windows)]
        let allow_volume = super::ntfs_mft::same_route(original, search);
        #[cfg(not(windows))]
        let allow_volume = {
            let _ = original;
            false
        };
        let ws = self.workspace(search, allow_volume);
        let Some(state) = ws.ready_guard(cancel, false)? else {
            return Ok(None);
        };
        anyhow::ensure!(
            !strict_shell
                || !ws
                    .shell_fallback_dirs
                    .lock()
                    .unwrap()
                    .iter()
                    .any(|p| p.starts_with(search) || search.starts_with(p)),
            "Workspace requires shell traversal"
        );
        let entries =
            ws.tree
                .lock()
                .unwrap()
                .select(search, plan, limit, skip_hidden, &filter, cancel)?;
        Ok(Some((entries, state.backend)))
    }

    /// Opportunistically query an already-warm workspace without starting new background indexing.
    #[allow(clippy::too_many_arguments)]
    pub fn warm_candidates(
        &self,
        search: &Path,
        plan: Option<&QueryPlan>,
        limit: usize,
        skip_hidden: bool,
        filter: impl Fn(&SearchEntry) -> bool,
        strict_shell: bool,
        cancel: &AtomicBool,
    ) -> Result<Option<(Vec<SearchEntry>, &'static str)>> {
        let ws = {
            let cache = self.cache.lock().unwrap();
            cache
                .iter()
                .rev()
                .find(|(_, ws)| ws.root == search)
                .map(|(_, ws)| ws.clone())
        };
        let Some(ws) = ws else {
            return Ok(None);
        };
        let Some(state) = ws.ready_guard(cancel, false)? else {
            return Ok(None);
        };
        if strict_shell
            && ws
                .shell_fallback_dirs
                .lock()
                .unwrap()
                .iter()
                .any(|p| p.starts_with(search) || search.starts_with(p))
        {
            return Ok(None);
        }
        let entries =
            ws.tree
                .lock()
                .unwrap()
                .select(search, plan, limit, skip_hidden, &filter, cancel)?;
        Ok(Some((entries, state.backend)))
    }

    fn active(&self) -> Vec<Arc<WorkspaceIndex>> {
        self.evict_idle();
        self.cache
            .lock()
            .unwrap()
            .iter()
            .map(|(_, ws)| ws.clone())
            .collect()
    }

    pub fn notify_write(&self, path: &Path, cancel: &AtomicBool) -> Result<bool> {
        let path = absolute_node(path)?;
        let key = path_key(&path);
        let mut updated = false;
        for ws in self.active() {
            check_cancel(cancel)?;
            if !key.starts_with(path_key(&ws.root))
                && !ws.external_rules.lock().unwrap().contains(&path)
            {
                continue;
            }
            updated = true;
            if rules_changed(&path) {
                ws.dirty.lock().unwrap().reconcile = true;
                let _ = ws.ready_guard(cancel, true)?;
            } else {
                struct RefreshGuard<'b>(&'b WorkspaceIndex);
                impl Drop for RefreshGuard<'_> {
                    fn drop(&mut self) {
                        self.0.state.lock().unwrap().refreshing = false;
                        self.0.state_cv.notify_all();
                    }
                }
                let mut state = ws.state.lock().unwrap();
                while state.refreshing {
                    check_cancel(cancel)?;
                    let (next, _) = ws
                        .state_cv
                        .wait_timeout(state, Duration::from_millis(10))
                        .unwrap();
                    state = next;
                }
                let was_ready = state.phase == Phase::Ready;
                state.refreshing = true;
                drop(state);
                let _refresh_guard = RefreshGuard(&ws);
                let res = ws.refresh(&path, cancel);
                drop(_refresh_guard);
                match res {
                    Ok(true) => {
                        ws.dirty.lock().unwrap().reconcile = true;
                        let _ = ws.ready_guard(cancel, true)?;
                    }
                    Ok(false) => {
                        // A builder may have read the previous contents just before
                        // this write. Replay the path before publishing its result.
                        if !was_ready || ws.state.lock().unwrap().phase != Phase::Ready {
                            ws.dirty.lock().unwrap().push(path.clone());
                        }
                    }
                    Err(err) => {
                        ws.dirty.lock().unwrap().push(path);
                        return Err(err);
                    }
                }
            }
        }
        Ok(updated)
    }

    pub fn stale(&self, path: &Path) {
        for ws in self.active() {
            if path.starts_with(&ws.root) {
                ws.dirty.lock().unwrap().push(path.to_owned());
                if !ws.refresh_scheduled.swap(true, Ordering::Relaxed) {
                    self.background.spawn(move || {
                        ws.refresh_scheduled.store(false, Ordering::Relaxed);
                        let _ = ws.ready_guard(&ws.stopped, false);
                    });
                }
            }
        }
    }

    pub fn stats(&self) -> Value {
        let workspaces = self.active();
        let (mut ready, mut warming, mut files, mut fallback) = (0, 0, 0, 0);
        let mut backend = platform::DIRECTORY_BACKEND;
        let mut backends = BTreeMap::new();
        for ws in &workspaces {
            let state = ws.state.lock().unwrap();
            if state.phase == Phase::Ready {
                backend = state.backend;
                *backends.entry(backend).or_insert(0usize) += 1;
            }
            ready += usize::from(state.phase == Phase::Ready);
            warming += usize::from(state.phase == Phase::Warming);
            let tree = ws.tree.lock().unwrap();
            files += tree.files;
            fallback += tree.grams.unindexed_text_docs.len();
        }
        let bytes = self.trigram_bytes.load(Ordering::Relaxed);
        json!({"backend":backend,"workspace_backends":backends,"workspaces":workspaces.len(),"ready":ready,"warming":warming,
            "reconciling":workspaces.len()-ready-warming,"total_files":files,"trigram_bytes":bytes,"unindexed_text_docs":fallback})
    }
}

impl Drop for WorkspaceManager {
    fn drop(&mut self) {
        for (_, ws) in self.cache.get_mut().unwrap().drain(..) {
            ws.retire();
        }
        drop(
            self.background
                .idle
                .wait_while(self.background.active.lock().unwrap(), |active| {
                    *active != 0
                })
                .unwrap(),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::super::{ops, tests::Temp};
    use super::*;
    use std::fs::File;
    static RUN: AtomicBool = AtomicBool::new(false);
    fn find(m: &WorkspaceManager, p: &Path, pattern: &str) -> Value {
        serde_json::to_value(ops::find(m, p, pattern, None, &RUN).unwrap()).unwrap()
    }
    fn grep(m: &WorkspaceManager, p: &Path, needle: &str) -> Value {
        serde_json::to_value(ops::grep(m, p, needle, &ops::GrepOptions::default(), &RUN).unwrap())
            .unwrap()
    }
    fn eventually(mut check: impl FnMut() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(12);
        while !check() {
            assert!(Instant::now() < deadline, "workspace did not converge");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn warm_subpath_write_through_survives_same_size_and_mtime_and_removal() {
        let t = Temp::new();
        t.write(".git/info/exclude", "");
        let file = t.write("src/file", "aaaaa");
        t.write("other/file", "bbbbb");
        let m = WorkspaceManager::new().unwrap();
        eventually(|| find(&m, &t.0, "*")["indexed"] == true);
        let stamp = fs::metadata(&file).unwrap().modified().unwrap();
        fs::write(&file, "bbbbb").unwrap();
        File::options()
            .write(true)
            .open(&file)
            .unwrap()
            .set_modified(stamp)
            .unwrap();
        assert!(m.notify_write(&file, &RUN).unwrap());
        let sub = t.0.join("src");
        let hits = grep(&m, &sub, "bbbbb");
        assert_eq!(hits["lines"][0]["path"], "file");
        assert_eq!(hits["total_lines"], 1);
        assert_eq!(m.stats()["workspaces"], 1);
        let new = t.write("src/new", "ccccc");
        assert!(m.notify_write(&new, &RUN).unwrap());
        assert_eq!(find(&m, &sub, "new")["entries"], json!(["new"]));
        assert_eq!(grep(&m, &sub, "ccccc")["total_lines"], 1);
        fs::remove_file(&file).unwrap();
        assert!(m.notify_write(&file, &RUN).unwrap());
        assert_eq!(grep(&m, &sub, "bbbbb")["total_lines"], 0);
        assert!(
            find(&m, &sub, "file")["entries"]
                .as_array()
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn directory_events_refresh_leaves_without_full_reconcile() {
        let t = Temp::new();
        t.write(".git/info/exclude", "");
        let a = t.write("src/a.ts", "alpha_token");
        t.write("src/b.ts", "beta_token");
        let m = WorkspaceManager::new().unwrap();
        eventually(|| find(&m, &t.0, "*")["indexed"] == true);
        let ws = m.active().into_iter().next().unwrap();

        // Simulate a delayed directory-level event (as emitted by macOS FSEvents or
        // Windows ReadDirectoryChangesW) after a leaf file edit.
        fs::write(&a, "gamma_token_updated").unwrap();
        let src_dir = t.0.join("src");
        ws.dirty.lock().unwrap().push(src_dir.clone());
        {
            let guard = ws.ready_guard(&RUN, true).unwrap();
            assert!(
                guard.is_some(),
                "directory leaf update must stay Ready without full reconcile"
            );
            assert!(guard.unwrap().phase == Phase::Ready);
        }
        assert_eq!(grep(&m, &src_dir, "gamma_token_updated")["indexed"], true);
        assert_eq!(grep(&m, &src_dir, "gamma_token_updated")["total_lines"], 1);
        assert_eq!(grep(&m, &src_dir, "alpha_token")["total_lines"], 0);

        // Creating a new subdirectory must still trigger a fail-safe reconcile.
        t.write("src/nested/c.ts", "delta_nested_token");
        ws.dirty.lock().unwrap().push(src_dir);
        {
            let guard = ws.ready_guard(&RUN, true).unwrap();
            assert!(
                guard.is_none() || ws.state.lock().unwrap().phase == Phase::Reconciling,
                "new subdirectory must trigger reconcile"
            );
        }
        eventually(|| {
            let r = grep(&m, &t.0, "delta_nested_token");
            r["indexed"] == true && r["total_lines"] == 1
        });
    }

    #[test]
    fn replaced_directories_and_root_trigger_reconcile_and_refresh_honors_cancel() {
        let outer = Temp::new();
        let repo = outer.0.join("repo");
        fs::create_dir_all(repo.join(".git/info")).unwrap();
        fs::write(repo.join(".git/info/exclude"), "").unwrap();
        fs::create_dir_all(repo.join("pkg/sub")).unwrap();
        fs::write(repo.join("pkg/sub/old.txt"), "old_subtree_token").unwrap();

        let m = WorkspaceManager::new().unwrap();
        eventually(|| find(&m, &repo, "*")["indexed"] == true);
        let ws = m.active().into_iter().next().unwrap();

        // Replace `pkg` with another directory containing a same-named `sub` child.
        let replacement = outer.0.join("replacement_pkg");
        fs::create_dir_all(replacement.join("sub")).unwrap();
        fs::write(replacement.join("sub/new.txt"), "new_subtree_token").unwrap();
        let moved_old = outer.0.join("old_pkg");
        fs::rename(repo.join("pkg"), &moved_old).unwrap();
        fs::rename(&replacement, repo.join("pkg")).unwrap();

        // Even if only the parent directory event is delivered, differing file_id must reconcile.
        assert!(
            ws.refresh(&repo.join("pkg"), &RUN).unwrap(),
            "replaced subdirectory with same-named child must require reconcile"
        );
        assert!(
            ws.refresh(&repo, &RUN).unwrap(),
            "parent refresh seeing a replaced child directory must require reconcile"
        );
        ws.dirty.lock().unwrap().reconcile = true;
        eventually(|| {
            let new_hit = grep(&m, &repo, "new_subtree_token");
            let old_hit = grep(&m, &repo, "old_subtree_token");
            new_hit["indexed"] == true && new_hit["total_lines"] == 1 && old_hit["total_lines"] == 0
        });

        // Cancelling a directory refresh preserves the dirty path for the next caller.
        let many_dir = repo.join("pkg");
        for i in 0..16 {
            fs::write(many_dir.join(format!("extra_{i}.txt")), "cancel_resume_tok").unwrap();
        }
        ws.dirty.lock().unwrap().push(many_dir.clone());
        let canceled = AtomicBool::new(true);
        assert!(ws.ready_guard(&canceled, true).is_err());
        assert!(
            ws.dirty.lock().unwrap().paths.contains(&many_dir),
            "cancelled refresh must requeue directory for subsequent query"
        );
        eventually(|| {
            let r = grep(&m, &repo, "cancel_resume_tok");
            r["indexed"] == true && r["total_lines"] == 16
        });

        // While a refresh is active, non-blocking warm queries return None immediately and
        // cancelled waiters abort instead of blocking on ws.state.
        ws.state.lock().unwrap().refreshing = true;
        let nonblocking = m
            .warm_candidates_or_start(&repo, &repo, None, 10, false, |_| true, true, &RUN)
            .unwrap();
        assert!(nonblocking.is_none());
        assert!(ws.ready_guard(&canceled, true).is_err());
        ws.state.lock().unwrap().refreshing = false;
        ws.state_cv.notify_all();

        // Unrelated folder create/remove events outside ws.root must not force reconcile.
        let mut dirty = Dirty::default();
        let external = Mutex::new(HashSet::from([outer.0.join(".gitignore")]));
        let outside_folder = Event::new(EventKind::Create(notify::event::CreateKind::Folder))
            .add_path(outer.0.join("unrelated_dir"));
        dirty.event(Ok(outside_folder), &ws.root, &external);
        assert!(!dirty.reconcile);

        // Replacing the workspace root itself must fail the root_id check and trigger reconcile.
        let new_root = outer.0.join("repo_replacement");
        fs::create_dir_all(new_root.join(".git/info")).unwrap();
        fs::write(new_root.join(".git/info/exclude"), "").unwrap();
        fs::write(new_root.join("fresh.txt"), "replaced_root_token").unwrap();
        let moved_root = outer.0.join("repo_old");
        // Retire watcher temporarily only if Windows holds a handle on `repo`, or test
        // `refresh(&ws.root)` directly against a moved-away root_id mismatch.
        let replaced_on_disk = fs::rename(&repo, &moved_root).is_ok();
        if replaced_on_disk {
            fs::rename(&new_root, &repo).unwrap();
            assert!(
                ws.refresh(&repo, &RUN).unwrap(),
                "replaced workspace root must require reconcile and watcher reattach"
            );
            assert!(m.notify_write(&repo, &RUN).unwrap());
            eventually(|| {
                let r = grep(&m, &repo, "replaced_root_token");
                r["indexed"] == true && r["total_lines"] == 1
            });
        } else {
            // On Windows, ReadDirectoryChangesW holds an open handle preventing rename of
            // the watched root while live; simulate root_id divergence directly.
            *ws.root_id.lock().unwrap() = Some((u64::MAX, u64::MAX));
            assert!(
                ws.refresh(&repo, &RUN).unwrap(),
                "mismatched root_id must require reconcile and watcher reattach"
            );
        }
    }

    #[cfg(windows)]
    #[test]
    fn volume_walk_and_index_build_share_ignore_rules_and_keep_virtual_entries() {
        use super::super::ntfs_mft::MftTreeEntry;
        let t = Temp::new();
        t.write(".git/info/exclude", "excluded\n");
        t.write(".gitignore", "*.log\nignored/\n");
        t.write("nested/.gitignore", "!keep.log\n");
        t.write("nested/keep.log", "indexed");
        t.write("nested/drop.log", "ignored");
        t.write("ignored/child", "ignored");
        t.write("excluded", "ignored");
        let snapshot = || {
            let mut rows = Vec::new();
            let mut todo = vec![(0, t.0.clone())];
            while let Some((parent, dir)) = todo.pop() {
                for info in platform::scan_dir_entries(&dir, true).unwrap() {
                    if info.traversable() {
                        todo.push((rows.len() as u32 + 1, dir.join(&info.name)));
                    }
                    rows.push(MftTreeEntry { parent, info });
                }
            }
            rows.push(MftTreeEntry {
                parent: 0,
                info: DirEntryInfo {
                    name: "only-in-mft".into(),
                    is_file: true,
                    ..Default::default()
                },
            });
            DirectorySource::from_rows(&t.0, rows, "mft_service", &RUN).unwrap()
        };
        let start = || Directory {
            path: t.0.clone(),
            inherited: Rules::inherited(&t.0),
        };
        let source = snapshot();
        let mut cold = Vec::new();
        let mut todo = vec![start()];
        while let Some(dir) = todo.pop() {
            let (rules, entries, _, _) = dir.entries(&source, false, |_| {}).unwrap();
            for (path, info) in entries {
                if info.traversable() {
                    todo.push(Directory {
                        path: path.clone(),
                        inherited: rules.clone(),
                    });
                }
                cold.push(path);
            }
        }
        cold.sort();
        assert!(
            cold.contains(&t.0.join("only-in-mft")) && cold.contains(&t.0.join("nested/keep.log"))
        );
        for ignored in [
            "excluded",
            "ignored",
            "ignored/child",
            "nested/drop.log",
            ".git",
        ] {
            assert!(!cold.contains(&t.0.join(ignored)));
        }
        let m = WorkspaceManager::new().unwrap();
        let gate = pause_builders(&m);
        let ws = m.workspace(&t.0, true);
        ws.build_dir(&snapshot(), start()).unwrap();
        let mut warm: Vec<_> = ws
            .tree
            .lock()
            .unwrap()
            .records
            .values()
            .map(|r| r.entry.path.to_path_buf())
            .collect();
        warm.sort();
        assert_eq!(cold, warm);
        drop(gate);
    }

    #[test]
    fn watcher_refreshes_external_creates_edits_renames_and_ignore_rules() {
        let t = Temp::new();
        t.write("sample", "original");
        t.write(".git/info/exclude", "hidden-by-repo\n");
        let m = WorkspaceManager::new().unwrap();
        eventually(|| find(&m, &t.0, "*")["indexed"] == true);
        let fresh = t.write("fresh", "brand-new");
        eventually(|| grep(&m, &t.0, "brand-new")["total_lines"] == 1);
        fs::write(&fresh, "other-content").unwrap();
        eventually(|| grep(&m, &t.0, "other-content")["total_lines"] == 1);
        fs::rename(&fresh, t.0.join("renamed")).unwrap();
        eventually(|| find(&m, &t.0, "renamed")["entries"] == json!(["renamed"]));
        t.write(".gitignore", "renamed\n");
        eventually(|| find(&m, &t.0, "renamed")["entries"] == json!([]));
        let ignore = t.write(".gitignore", "");
        assert!(m.notify_write(&ignore, &RUN).unwrap());
        assert_eq!(grep(&m, &t.0, "other-content")["total_lines"], 1);
        t.write("hidden-by-repo", "secret");
        assert_eq!(find(&m, &t.0, "hidden-by-repo")["entries"], json!([]));
        t.write(".git/info/exclude", "");
        eventually(|| find(&m, &t.0, "hidden-by-repo")["entries"] == json!(["hidden-by-repo"]));
    }

    #[test]
    fn nested_repositories_restart_ignore_precedence_and_nonrepos_honor_rules() {
        let t = Temp::new();
        t.write(".git/info/exclude", "repo-excluded\n");
        t.write(".gitignore", "*.log\n!keep.log\n");
        t.write("parent.log", "x");
        t.write("repo-excluded", "x");
        t.write("keep.log", "x");
        t.write(".github/workflows/ci.yml", "x");
        t.write("sub/.gitignore", "!local.log\n");
        t.write("sub/local.log", "x");
        t.write("inner/.git/info/exclude", "inner-skip\n");
        t.write("inner/inner-skip", "x");
        t.write("inner/child.log", "x");
        let m = WorkspaceManager::new().unwrap();
        for _ in 0..2 {
            assert_eq!(
                find(&m, &t.0, "*.log")["entries"],
                json!(["inner/child.log", "keep.log", "sub/local.log"])
            );
            let entries = find(&m, &t.0, "*")["entries"].as_array().unwrap().clone();
            assert!(entries.contains(&json!(".github/workflows/ci.yml")));
            for excluded in [".git/", "inner/.git/", "repo-excluded", "inner/inner-skip"] {
                assert!(!entries.contains(&json!(excluded)));
            }
            eventually(|| find(&m, &t.0, "*")["indexed"] == true);
        }
        assert_eq!(
            find(&m, &t.0.join("inner"), "*.log")["entries"],
            json!(["child.log"])
        );
        assert_eq!(m.stats()["workspaces"], 2);
        let plain = Temp::new();
        plain.write(".gitignore", "*.log\n");
        plain.write("foo.log", "ignore");
        plain.write("sub/.gitignore", "!keep.log\n");
        plain.write("sub/keep.log", "include");
        assert_eq!(
            find(&m, &plain.0, "*.log")["entries"],
            json!(["sub/keep.log"])
        );
    }

    struct Gate(Arc<(Mutex<bool>, Condvar)>);
    impl Drop for Gate {
        fn drop(&mut self) {
            *self.0.0.lock().unwrap() = true;
            self.0.1.notify_all();
        }
    }
    fn pause_builders(m: &WorkspaceManager) -> Gate {
        let gate = Gate(Default::default());
        let shared = gate.0.clone();
        let (tx, rx) = std::sync::mpsc::channel();
        m.background.pool.spawn_broadcast(move |_| {
            tx.send(()).unwrap();
            drop(
                shared
                    .1
                    .wait_while(shared.0.lock().unwrap(), |open| !*open)
                    .unwrap(),
            );
        });
        for _ in 0..m.background.pool.current_num_threads() {
            rx.recv_timeout(Duration::from_secs(5)).unwrap();
        }
        gate
    }

    #[test]
    fn cold_and_reconciling_queries_finish_while_every_builder_is_paused() {
        let t = Temp::new();
        t.write("nested/entry", "first");
        let m = WorkspaceManager::new().unwrap();
        let gate = pause_builders(&m);
        let cold = find(&m, &t.0, "entry");
        assert_eq!(cold["indexed"], false);
        assert_eq!(cold["entries"], json!(["nested/entry"]));
        let new = t.write("nested/next", "hit");
        m.notify_write(&new, &RUN).unwrap();
        assert_eq!(grep(&m, &t.0, "hit")["total_lines"], 1);
        drop(gate);
        eventually(|| grep(&m, &t.0, "hit")["indexed"] == true);
        let gate = pause_builders(&m);
        let rules = t.write(".gitignore", "next\n");
        m.notify_write(&rules, &RUN).unwrap();
        let cold = grep(&m, &t.0, "hit");
        assert_eq!(cold["indexed"], false);
        assert_eq!(cold["total_lines"], 0);
        drop(gate);
        eventually(|| find(&m, &t.0, "next")["indexed"] == true);
        assert_eq!(find(&m, &t.0, "next")["entries"], json!([]));
    }

    #[test]
    fn lru_and_idle_eviction_release_watchers() {
        let dirs: Vec<_> = (0..9).map(|_| Temp::new()).collect();
        let m = WorkspaceManager::new().unwrap();
        for t in &dirs[..8] {
            m.workspace(&t.0, cfg!(windows));
        }
        m.workspace(&dirs[0].0, cfg!(windows));
        m.workspace(&dirs[8].0, cfg!(windows));
        assert_eq!(m.stats()["workspaces"], 8);
        assert!(!m.active().iter().any(|w| w.root == dirs[1].0));
        m.cache.lock().unwrap().front_mut().unwrap().0 = Instant::now() - IDLE;
        m.evict_idle();
        assert_eq!(m.stats()["workspaces"], 7);
    }

    #[test]
    fn replays_events_after_a_file_was_indexed_before_publishing_ready() {
        let t = Temp::new();
        t.write(".git/info/exclude", "");
        let file = t.write("sample", "before");
        let m = WorkspaceManager::new().unwrap();
        let gate = pause_builders(&m);
        let ws = m.workspace(&t.0, cfg!(windows));
        let publishing = ws.state.lock().unwrap();
        drop(gate);
        eventually(|| {
            ws.tree
                .lock()
                .unwrap()
                .paths
                .contains_key(&order_key(&file))
        });
        fs::write(&file, "after!").unwrap();
        eventually(|| {
            ws.dirty
                .lock()
                .unwrap()
                .paths
                .iter()
                .any(|p| p.ends_with("sample"))
        });
        drop(publishing);
        eventually(|| grep(&m, &t.0, "after!")["indexed"] == true);
        assert_eq!(grep(&m, &t.0, "after!")["total_lines"], 1);
        assert_eq!(grep(&m, &t.0, "before")["total_lines"], 0);
    }

    #[test]
    fn observes_external_worktree_excludes_and_nonrepo_parent_rules() {
        let t = Temp::new();
        let m = WorkspaceManager::new().unwrap();
        t.write(".gitignore", "*.tmp\n");
        let file = t.write("plain/file.tmp", "found");
        let plain = file.parent().unwrap();
        eventually(|| find(&m, plain, "*")["indexed"] == true);
        assert_eq!(find(&m, plain, "*")["entries"], json!([]));
        t.write(".gitignore", "");
        eventually(|| find(&m, plain, "*")["entries"] == json!(["file.tmp"]));

        let git = Temp::new();
        let exclude = git.write("info/exclude", "outside\n");
        t.write("outer/.git/info/exclude", "");
        t.write(
            "outer/nested/.git",
            format!("gitdir: {}\n", git.0.display()),
        );
        t.write("outer/nested/outside", "found");
        let outer = t.0.join("outer");
        eventually(|| find(&m, &outer, "outside")["indexed"] == true);
        assert_eq!(find(&m, &outer, "outside")["entries"], json!([]));
        fs::write(exclude, "").unwrap();
        eventually(|| find(&m, &outer, "outside")["entries"] == json!(["nested/outside"]));
    }
}
