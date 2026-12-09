use super::check_cancel;
use super::platform::{self, DirEntryInfo};
pub(super) use super::shell_grep::{ShellGrepOptions, shell_grep};
use super::tree::Excludes;
pub(super) use super::tree::{TreeQueryOptions, tree_query};
use super::trigram::{self, BINARY_PREFIX};
use super::workspace::{SearchEntry, WorkspaceManager};
use anyhow::{Context, Result, ensure};
use globset::{GlobBuilder, GlobMatcher};
use rayon::prelude::*;
use regex::bytes::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
use std::cmp::{Ordering, Reverse};
use std::collections::{BinaryHeap, HashSet};
use std::fs;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::{Mutex, atomic::AtomicBool};
use std::time::Instant;

fn existing(path: &Path) -> Result<fs::Metadata> {
    fs::metadata(path).map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            anyhow::anyhow!("Path not found: {}", path.display())
        } else {
            err.into()
        }
    })
}
fn relative(path: &Path, root: &Path) -> String {
    display_path(path.strip_prefix(root).unwrap_or(path))
}
fn display_path(path: &Path) -> String {
    let s = path.to_string_lossy();
    if cfg!(windows) {
        s.replace('\\', "/")
    } else {
        s.into_owned()
    }
}

#[derive(Serialize)]
pub struct Ls {
    backend: String,
    entries: Vec<String>,
    entry_limit_reached: bool,
}

pub fn ls(path: &Path, limit: Option<usize>, cancel: &AtomicBool) -> Result<Ls> {
    check_cancel(cancel)?;
    ensure!(
        existing(path)?.is_dir(),
        "Not a directory: {}",
        path.display()
    );
    let mut infos = platform::scan_dir_entries(path, false).context("Cannot read directory")?;
    infos.sort_by_cached_key(|e| (e.name.to_string_lossy().to_lowercase(), e.name.clone()));
    let limit = limit.unwrap_or(500).max(1);
    let mut entries = Vec::new();
    for info in infos {
        check_cancel(cancel)?;
        let Some(dir) = info.listing_dir(path) else {
            continue;
        };
        if entries.len() == limit {
            return Ok(Ls {
                backend: platform::DIRECTORY_BACKEND.into(),
                entries,
                entry_limit_reached: true,
            });
        }
        let mut name = info.name.to_string_lossy().into_owned();
        if dir {
            name.push('/');
        }
        entries.push(name);
    }
    Ok(Ls {
        backend: platform::DIRECTORY_BACKEND.into(),
        entries,
        entry_limit_reached: false,
    })
}

struct Pattern {
    glob: GlobMatcher,
    basename: bool,
    absolute: bool,
    negative: bool,
}
#[cfg(windows)]
fn strip_verbatim(path: &str) -> std::borrow::Cow<'_, str> {
    if let Some(unc) = path.strip_prefix("//?/UNC/") {
        format!("//{unc}").into()
    } else {
        path.strip_prefix("//?/").unwrap_or(path).into()
    }
}
impl Pattern {
    fn new(source: &str, find: bool) -> Result<Self> {
        let normalized = if cfg!(windows) {
            source.replace('\\', "/")
        } else {
            source.to_owned()
        };
        let negative = !find && normalized.starts_with('!');
        let mut pattern = normalized[usize::from(negative)..]
            .trim_start_matches("./")
            .to_owned();
        let basename = !pattern.contains('/');
        let absolute = find && Path::new(&pattern).is_absolute();
        let fold = find && pattern == pattern.to_lowercase();
        #[cfg(windows)]
        if absolute {
            pattern = strip_verbatim(&pattern).into_owned();
        }
        if find && pattern.ends_with("/**") {
            pattern.push_str("/*");
        }
        let glob = GlobBuilder::new(&pattern)
            .literal_separator(true)
            .case_insensitive(fold)
            .backslash_escape(!cfg!(windows))
            .build()?
            .compile_matcher();
        Ok(Self {
            glob,
            basename,
            absolute,
            negative,
        })
    }
    fn matches(&self, path: &Path, root: &Path) -> bool {
        #[cfg(windows)]
        if self.absolute {
            return self
                .glob
                .is_match(strip_verbatim(&path.to_string_lossy().replace('\\', "/")).as_ref());
        }
        let subject = if self.basename {
            Path::new(path.file_name().unwrap_or_default())
        } else if self.absolute {
            path
        } else {
            path.strip_prefix(root).unwrap_or(path)
        };
        self.glob.is_match(subject) != self.negative
    }
}

#[derive(Serialize)]
pub struct Find {
    backend: String,
    entries: Vec<String>,
    result_limit_reached: bool,
    indexed: bool,
}
pub fn find(
    manager: &WorkspaceManager,
    path: &Path,
    pattern: &str,
    limit: Option<usize>,
    cancel: &AtomicBool,
) -> Result<Find> {
    check_cancel(cancel)?;
    let dir = existing(path)?.is_dir();
    let root = fs::canonicalize(path)?;
    let glob = Pattern::new(pattern, true)?;
    let limit = limit.unwrap_or(1000).max(1);
    let (mut hits, indexed, backend) = if dir {
        manager.candidates(
            &root,
            path,
            None,
            limit.saturating_add(1),
            |e| glob.matches(&e.path, &root),
            false,
            cancel,
        )?
    } else {
        (Vec::new(), false, platform::DIRECTORY_BACKEND)
    };
    let result_limit_reached = hits.len() > limit;
    hits.truncate(limit);
    let mut entries: Vec<_> = hits
        .iter()
        .map(|e| {
            let mut name = relative(&e.path, &root);
            if e.dir {
                name.push('/');
            }
            name
        })
        .collect();
    entries.sort_unstable();
    Ok(Find {
        backend: backend.into(),
        entries,
        result_limit_reached,
        indexed,
    })
}

#[derive(Default, Deserialize)]
#[serde(default)]
pub struct GrepOptions {
    pub glob: Option<String>,
    pub ignore_case: bool,
    pub literal: bool,
    pub context: usize,
    pub limit: Option<usize>,
}
enum Matcher<'a> {
    Fixed(Box<memchr::memmem::Finder<'a>>),
    Regex(Regex),
}
impl Matcher<'_> {
    fn matches(&self, line: &[u8]) -> bool {
        match self {
            Self::Fixed(f) => f.find(line).is_some(),
            Self::Regex(r) => r.is_match(line),
        }
    }
}

#[derive(Serialize)]
struct Line {
    path: String,
    line_number: usize,
    text: String,
    is_match: bool,
}
#[derive(Default, Serialize)]
pub struct Grep {
    backend: String,
    lines: Vec<Line>,
    match_limit_reached: bool,
    lines_truncated: bool,
    total_lines: usize,
    total_bytes: usize,
    indexed: bool,
    #[serde(skip)]
    matches: usize,
}
const DISPLAY_LIMIT: usize = 50 * 1024;

fn line_body(line: &[u8]) -> &[u8] {
    if let Some(line) = line.strip_suffix(b"\n") {
        line.strip_suffix(b"\r").unwrap_or(line)
    } else {
        line
    }
}
fn display_line(bytes: &[u8]) -> (String, bool) {
    // Even with invalid UTF-8, this prefix is sufficient for 500 UTF-16 units.
    let text = String::from_utf8_lossy(&bytes[..bytes.len().min(2004)]);
    let mut units = 0;
    for (i, ch) in text.char_indices() {
        units += ch.len_utf16();
        if units > 500 {
            return (format!("{}... [truncated]", &text[..i]), true);
        }
    }
    (text.into_owned(), false)
}
impl Grep {
    fn push(&mut self, path: &str, number: usize, raw: &[u8], is_match: bool) {
        let (text, cut) = display_line(line_body(raw));
        self.lines_truncated |= cut;
        let size = path.len() + number.ilog10() as usize + 1 + 3 + text.len();
        if self.total_bytes <= DISPLAY_LIMIT {
            self.lines.push(Line {
                path: path.to_owned(),
                line_number: number,
                text,
                is_match,
            });
        }
        self.total_bytes += size + usize::from(self.total_lines > 0);
        self.total_lines += 1;
    }

    fn append(&mut self, other: Self) {
        let mut display = self.total_bytes;
        for row in other.lines {
            if display > DISPLAY_LIMIT {
                break;
            }
            display +=
                row.path.len() + row.line_number.ilog10() as usize + 1 + 3 + row.text.len() + 1;
            self.lines.push(row);
        }
        self.total_bytes +=
            other.total_bytes + usize::from(self.total_lines > 0 && other.total_lines > 0);
        self.total_lines += other.total_lines;
        self.matches += other.matches;
        self.match_limit_reached |= other.match_limit_reached;
        self.lines_truncated |= other.lines_truncated;
    }
}

struct FileSearch<'a> {
    manager: &'a WorkspaceManager,
    matcher: Matcher<'a>,
    root: &'a Path,
    context: usize,
    cancel: &'a AtomicBool,
    single_name: Option<&'a std::ffi::OsStr>,
}

// Check cancellation between buffer fills even in newline-free files. When
// revisiting context only the printable prefix of each line needs storage.
pub(super) fn read_line(
    reader: &mut impl BufRead,
    line: &mut Vec<u8>,
    keep: usize,
    cancel: &AtomicBool,
) -> Result<usize> {
    line.clear();
    let mut total = 0;
    loop {
        check_cancel(cancel)?;
        let buf = reader.fill_buf()?;
        if buf.is_empty() {
            return Ok(total);
        }
        let newline = memchr::memchr(b'\n', buf);
        let len = newline.map_or(buf.len(), |i| i + 1);
        line.extend_from_slice(&buf[..len.min(keep - line.len())]);
        reader.consume(len);
        total += len;
        if newline.is_some() {
            return Ok(total);
        }
    }
}
impl FileSearch<'_> {
    fn scan(&self, e: &SearchEntry, limit: usize) -> Result<Grep> {
        check_cancel(self.cancel)?;
        let mut out = Grep::default();
        let file = match platform::open_file(&e.path) {
            Ok(f) => f,
            Err(err) if self.single_name.is_some() => return Err(err.into()),
            Err(_) => return Ok(out),
        };
        let meta = file.metadata()?;
        if !meta.is_file() {
            return Ok(out);
        }
        if e.stamp
            .is_some_and(|s| s.size != meta.len() || s.mtime_ns != platform::mtime_ns(&meta))
        {
            self.manager.stale(&e.path);
        }
        let path = self
            .single_name
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_else(|| relative(&e.path, self.root));
        let mut reader = BufReader::with_capacity(64 * 1024, file);
        let prefix = reader.fill_buf()?;
        if prefix.len() < BINARY_PREFIX && (prefix.len() as u64) < meta.len() {
            let mut prefix = Vec::new();
            reader
                .by_ref()
                .take(BINARY_PREFIX as u64)
                .read_to_end(&mut prefix)?;
            if trigram::binary(&prefix) {
                return Ok(out);
            }
            reader.rewind()?;
        } else if trigram::binary(prefix) {
            return Ok(out);
        }

        let (mut number, mut offset, mut emitted, mut emitted_offset, mut trailing) =
            (0usize, 0u64, 0usize, 0u64, 0usize);
        let mut line = Vec::new();
        let mut context_line = Vec::new();
        loop {
            let read = read_line(&mut reader, &mut line, usize::MAX, self.cancel)?;
            if read == 0 {
                break;
            }
            number += 1;
            offset += read as u64;
            let hit = self.matcher.matches(line_body(&line));
            let accepted = hit && out.matches < limit;
            if accepted {
                if self.context != 0 && emitted + 1 < number {
                    // Revisit earlier lines on this same open file. A billion
                    // lines of requested context needs no pending-line queue.
                    let start = number.saturating_sub(self.context).max(1);
                    reader.seek(SeekFrom::Start(emitted_offset))?;
                    for before in emitted + 1..number {
                        let keep = if before < start { 0 } else { 2004 };
                        if read_line(&mut reader, &mut context_line, keep, self.cancel)? == 0 {
                            break;
                        }
                        if before >= start {
                            out.push(&path, before, &context_line, false);
                        }
                    }
                    reader.seek(SeekFrom::Start(offset))?;
                }
                out.matches += 1;
                trailing = number.saturating_add(self.context);
            } else if hit {
                out.match_limit_reached = true;
            }
            if accepted || number <= trailing {
                out.push(&path, number, &line, accepted);
                emitted = number;
                emitted_offset = offset;
            }
            if out.match_limit_reached && number >= trailing {
                break;
            }
        }
        Ok(out)
    }
}

pub fn grep(
    manager: &WorkspaceManager,
    path: &Path,
    pattern: &str,
    opts: &GrepOptions,
    cancel: &AtomicBool,
) -> Result<Grep> {
    check_cancel(cancel)?;
    let dir = existing(path)?.is_dir();
    let target = fs::canonicalize(path)?;
    let matcher = if opts.literal && !opts.ignore_case {
        Matcher::Fixed(Box::new(memchr::memmem::Finder::new(pattern.as_bytes())))
    } else {
        let source = if opts.literal {
            regex::escape(pattern)
        } else {
            pattern.to_owned()
        };
        Matcher::Regex(
            RegexBuilder::new(&source)
                .case_insensitive(opts.ignore_case)
                .multi_line(true)
                .build()
                .context("Invalid regex")?,
        )
    };
    let glob = opts
        .glob
        .as_deref()
        .filter(|s| !s.is_empty())
        .map(|g| Pattern::new(g, false))
        .transpose()?;
    let root = if dir {
        target.as_path()
    } else {
        target.parent().unwrap_or(&target)
    };
    let accepts =
        |e: &SearchEntry| e.file && glob.as_ref().is_none_or(|g| g.matches(&e.path, root));
    let (mut candidates, indexed, backend) = if dir {
        let plan = trigram::plan_query(pattern, opts.literal, opts.ignore_case);
        manager.candidates(root, path, Some(&plan), usize::MAX, accepts, false, cancel)?
    } else {
        let entry = SearchEntry {
            path: target.clone().into(),
            dir: false,
            file: true,
            is_hidden: false,
            stamp: None,
        };
        (vec![entry], false, platform::DIRECTORY_BACKEND) // An explicitly named file can be ignored.
    };
    candidates.sort_unstable_by(|a, b| a.path.cmp(&b.path));
    let search = FileSearch {
        manager,
        root,
        matcher,
        context: opts.context,
        cancel,
        single_name: if dir {
            None
        } else {
            path.file_name().or(target.file_name())
        },
    };
    let limit = opts.limit.unwrap_or(100).max(1);
    let mut out = Grep {
        backend: backend.into(),
        indexed,
        ..Default::default()
    };
    for chunk in candidates.chunks(manager.search_pool.current_num_threads()) {
        check_cancel(cancel)?;
        let budget = limit - out.matches;
        let results: Vec<_> = manager
            .search_pool
            .install(|| chunk.par_iter().map(|e| search.scan(e, budget)).collect());
        for (e, result) in chunk.iter().zip(results) {
            let mut file = result?;
            let remaining = limit - out.matches;
            if remaining == 0 {
                out.match_limit_reached |= file.matches > 0 || file.match_limit_reached;
            } else {
                // Only the file crossing the global boundary needs a smaller
                // context window than the speculative per-file budget.
                if file.matches > remaining {
                    file = search.scan(e, remaining)?;
                }
                out.append(file);
            }
            if out.match_limit_reached {
                return Ok(out);
            }
        }
    }
    Ok(out)
}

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
    pub(super) fn add(&mut self, child: Self) {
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
pub(super) struct DuRows(BinaryHeap<Reverse<DuRow>>);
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
            path: display_path(path),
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
                super::win_service::du(&absolute, opts, warm_only, true, cancel)?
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
        let _walk_guard = super::tree::DiskWalkGuard::enter();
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

#[cfg(test)]
mod tests {
    use super::super::tests::Temp;
    use super::*;
    static RUN: AtomicBool = AtomicBool::new(false);

    #[test]
    fn ls_sorts_resolves_directory_links_skips_broken_and_checks_one_more() {
        let t = Temp::new();
        t.write("Z-file", "x");
        t.write(".env", "x");
        t.write("alpha", "x");
        let dir = t.0.join("B-dir");
        fs::create_dir(&dir).unwrap();
        t.dir_link(&dir, "link");
        let doomed = t.0.join("doomed");
        fs::create_dir(&doomed).unwrap();
        t.dir_link(&doomed, "zz-broken");
        fs::remove_dir(doomed).unwrap();
        let exact = ls(&t.0, Some(5), &RUN).unwrap();
        assert_eq!(
            exact.entries,
            [".env", "alpha", "B-dir/", "link/", "Z-file"]
        );
        assert!(!exact.entry_limit_reached);
        let one = ls(&t.0, Some(0), &RUN).unwrap();
        assert_eq!(one.entries, [".env"]);
        assert!(one.entry_limit_reached);
        assert!(
            ls(&t.0.join("alpha"), None, &RUN)
                .err()
                .unwrap()
                .to_string()
                .starts_with("Not a directory:")
        );
        assert!(
            ls(&t.0.join("missing"), None, &RUN)
                .err()
                .unwrap()
                .to_string()
                .starts_with("Path not found:")
        );
    }

    #[test]
    fn find_anchors_path_globs_matches_dotfiles_and_uses_smart_case() {
        let t = Temp::new();
        for f in [
            "src/a.ts",
            "src/.hidden.ts",
            "src/sub/b.ts",
            "src/sub/Z.TS",
            "pkg/src/c.ts",
        ] {
            t.write(f, "text");
        }
        let m = WorkspaceManager::new().unwrap();
        let get = |g| find(&m, &t.0, g, None, &RUN).unwrap().entries;
        assert_eq!(get("././src/*.ts"), ["src/.hidden.ts", "src/a.ts"]);
        assert_eq!(
            get("src/**/*.ts"),
            ["src/.hidden.ts", "src/a.ts", "src/sub/Z.TS", "src/sub/b.ts"]
        );
        assert_eq!(get("*.TS"), ["src/sub/Z.TS"]);
        assert_eq!(get("*.ts").len(), 5);
        assert_eq!(
            get("src/**"),
            [
                "src/.hidden.ts",
                "src/a.ts",
                "src/sub/",
                "src/sub/Z.TS",
                "src/sub/b.ts"
            ]
        );
        assert_eq!(get("src"), ["pkg/src/", "src/"]);
        let absolute = t.0.join("src").join("*.ts");
        assert_eq!(
            get(absolute.to_str().unwrap()),
            ["src/.hidden.ts", "src/a.ts"]
        );
        #[cfg(windows)]
        assert_eq!(get(r".\src\*.ts"), ["src/.hidden.ts", "src/a.ts"]);
        let limited = find(&m, &t.0, "*.ts", Some(3), &RUN).unwrap();
        assert!(limited.result_limit_reached);
        assert_eq!(limited.entries.len(), 3);
        assert!(
            !find(&m, &t.0, "*.ts", Some(5), &RUN)
                .unwrap()
                .result_limit_reached
        );
    }

    #[test]
    fn grep_matches_binary_globs_nonunicode_context_and_limits() {
        let t = Temp::new();
        let file = t.write(
            "src/a.rs",
            b"zero\r\nMe+ one\nmiddle\rinside\nme+ two\nme+ three\n\xfflast\n",
        );
        t.write("src/b.txt", "me+ other\n");
        t.write("src/binary.rs", b"me+\0\n");
        t.write("other/a.rs", "me+ else\n");
        let m = WorkspaceManager::new().unwrap();
        let mut opts = GrepOptions {
            literal: true,
            ignore_case: true,
            context: 1,
            limit: Some(2),
            glob: Some("././src/*.rs".into()),
        };
        let result = grep(&m, &t.0, "me+", &opts, &RUN).unwrap();
        assert!(result.match_limit_reached);
        assert_eq!(
            result
                .lines
                .iter()
                .map(|l| (l.line_number, l.text.as_str(), l.is_match))
                .collect::<Vec<_>>(),
            [
                (1, "zero", false),
                (2, "Me+ one", true),
                (3, "middle\rinside", false),
                (4, "me+ two", true),
                (5, "me+ three", false)
            ]
        );
        assert!(result.lines.iter().all(|l| l.path == "src/a.rs"));
        opts.glob = Some("!./src/*.rs".into());
        opts.context = 0;
        let without = grep(&m, &t.0, "me+", &opts, &RUN).unwrap();
        assert_eq!(without.matches, 2);
        assert!(!without.match_limit_reached);
        opts.glob = Some("*.rs".into());
        opts.literal = false;
        opts.ignore_case = false;
        opts.limit = None;
        let regex = grep(&m, &t.0, r"^me\+ (two|else)$", &opts, &RUN).unwrap();
        assert_eq!(regex.matches, 2);
        opts.context = 1;
        let single = grep(&m, &file, "three", &opts, &RUN).unwrap();
        assert_eq!(single.lines.last().unwrap().text, "�last");
        assert_eq!(single.lines[0].path, "a.rs");
        assert!(!single.indexed);
        let invalid = grep(&m, &file, "(", &opts, &RUN).err().unwrap();
        assert!(format!("{invalid:#}").contains("unclosed"));
        let ignored = t.write("ignored", "specific");
        t.write(".gitignore", "ignored\n");
        assert_eq!(
            grep(&m, &ignored, "specific", &GrepOptions::default(), &RUN)
                .unwrap()
                .matches,
            1
        );
        t.write("lone-cr", b"keep\r");
        assert_eq!(
            grep(
                &m,
                &t.0.join("lone-cr"),
                "keep",
                &GrepOptions::default(),
                &RUN
            )
            .unwrap()
            .lines[0]
                .text,
            "keep\r"
        );
    }

    #[test]
    fn grep_preserves_the_last_global_matches_context_across_parallel_files() {
        let t = Temp::new();
        t.write("a", "yes\n");
        t.write("b", "before\nyes\nyes\nafter\n");
        t.write("c", "yes");
        let m = WorkspaceManager::new().unwrap();
        let opts = GrepOptions {
            limit: Some(2),
            context: 2,
            ..Default::default()
        };
        let result = grep(&m, &t.0, "yes", &opts, &RUN).unwrap();
        assert!(result.match_limit_reached);
        let rows: Vec<_> = result
            .lines
            .iter()
            .map(|l| (l.path.as_str(), l.line_number, l.is_match))
            .collect();
        assert_eq!(
            rows,
            [
                ("a", 1, true),
                ("b", 1, false),
                ("b", 2, true),
                ("b", 3, false),
                ("b", 4, false)
            ]
        );
        let exact = grep(
            &m,
            &t.0,
            "yes",
            &GrepOptions {
                limit: Some(4),
                context: 2,
                ..Default::default()
            },
            &RUN,
        )
        .unwrap();
        assert!(!exact.match_limit_reached);
        assert_eq!(exact.matches, 4);
    }

    #[cfg(unix)]
    #[test]
    fn explicit_file_links_keep_their_display_name_and_fifos_do_not_block() {
        use std::ffi::CString;
        use std::os::unix::{ffi::OsStrExt, fs::symlink};
        let t = Temp::new();
        let file = t.write("target", "needle");
        let link = t.0.join("alias");
        symlink(file, &link).unwrap();
        let m = WorkspaceManager::new().unwrap();
        let result = grep(&m, &link, "needle", &GrepOptions::default(), &RUN).unwrap();
        assert_eq!(result.lines[0].path, "alias");
        let fifo = t.0.join("fifo");
        let cpath = CString::new(fifo.as_os_str().as_bytes()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(cpath.as_ptr(), 0o600) }, 0);
        assert_eq!(
            grep(&m, &fifo, "needle", &GrepOptions::default(), &RUN)
                .unwrap()
                .matches,
            0
        );
    }

    #[test]
    fn grep_large_context_bounds_the_wire_and_counts_all_display_bytes() {
        let t = Temp::new();
        let long = format!("{}😀tail", "x".repeat(499));
        let file = t.write("x", format!("{long}\nhit\n{}", "z\n".repeat(18000)));
        let m = WorkspaceManager::new().unwrap();
        let result = grep(
            &m,
            &file,
            "hit",
            &GrepOptions {
                context: usize::MAX,
                ..Default::default()
            },
            &RUN,
        )
        .unwrap();
        assert!(result.lines_truncated);
        assert_eq!(
            result.lines[0].text,
            format!("{}... [truncated]", "x".repeat(499))
        );
        assert_eq!(result.total_lines, 18002);
        let bytes = format!("x-1- {}... [truncated]\nx:2: hit", "x".repeat(499)).len()
            + (3..=18002)
                .map(|n| format!("\nx-{n}- z").len())
                .sum::<usize>();
        assert_eq!(result.total_bytes, bytes);
        assert!(result.lines.len() < result.total_lines);
        let displayed: usize = result
            .lines
            .iter()
            .enumerate()
            .map(|(i, row)| {
                row.path.len()
                    + row.line_number.ilog10() as usize
                    + 1
                    + 3
                    + row.text.len()
                    + usize::from(i > 0)
            })
            .sum();
        assert!(displayed > DISPLAY_LIMIT);
        assert!(displayed - result.lines.last().unwrap().text.len() <= DISPLAY_LIMIT + 32);
    }

    #[test]
    fn large_text_with_unique_matches_is_searchable_when_warm() {
        let t = Temp::new();
        let mut data = vec![b'x'; trigram::MAX_INDEXED_FILE_BYTES as usize];
        data.extend_from_slice(b"\nunique-at-the-end\n");
        t.write("large", data);
        let m = WorkspaceManager::new().unwrap();
        let deadline = Instant::now() + std::time::Duration::from_secs(12);
        loop {
            let result =
                grep(&m, &t.0, "unique-at-the-end", &GrepOptions::default(), &RUN).unwrap();
            assert_eq!(result.matches, 1);
            assert_eq!(result.lines[0].line_number, 2);
            if result.indexed {
                break;
            }
            assert!(Instant::now() < deadline);
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        assert_eq!(m.stats()["unindexed_text_docs"], 1);
    }

    #[test]
    fn du_excludes_match_basename_and_relative_path() {
        let t = Temp::new();
        t.write("src/cache/x", vec![0; 555]);
        t.write("src/keep", "ok");
        t.write("node_modules/mod", "discard");
        let o = DuOptions {
            exclude_globs: vec!["src/ca*".into(), "node_modules".into()],
            ..Default::default()
        };
        let r = du(&t.0, &o, &RUN, &super::super::pool("du-exclude").unwrap()).unwrap();
        assert_eq!(r.totals.file_count, 1);
        assert_eq!(r.totals.dir_count, 2);
    }

    #[test]
    fn du_counts_all_physical_entries_once_skips_link_cycles_and_ranks() {
        let t = Temp::new();
        let file = t.write("sub/a", vec![b'a'; 8192]);
        fs::hard_link(&file, t.0.join("b-link")).unwrap();
        t.write(".gitignore", "sub\n");
        t.write(".git/object", "git");
        t.write("node_modules/dep", "dep");
        let link = t.dir_link(&t.0, "sub/loop");
        let pool = super::super::pool("du-test").unwrap();
        let opts = DuOptions {
            max_depth: 2,
            limit: 99,
            apparent_size: true,
            include_files: true,
            ..Default::default()
        };
        let result = du(&t.0, &opts, &RUN, &pool).unwrap();
        assert_eq!(result.totals.file_count, 5);
        assert_eq!(result.totals.dir_count, 4);
        assert_eq!(result.totals.error_count, 0);
        assert!(result.entries.iter().any(|e| e.path == ".git/object"));
        assert!(result.entries.iter().any(|e| e.path == "node_modules/dep"));
        assert!(
            result
                .entries
                .windows(2)
                .all(|p| p[0].logical_bytes > p[1].logical_bytes
                    || p[0].logical_bytes == p[1].logical_bytes && p[0].path < p[1].path)
        );
        let listed = du(
            &t.0,
            &DuOptions {
                include_files: false,
                limit: 2,
                ..Default::default()
            },
            &RUN,
            &pool,
        )
        .unwrap();
        assert_eq!(listed.totals.logical_bytes, result.totals.logical_bytes);
        assert!(
            listed
                .entries
                .iter()
                .all(|e| e.is_dir && !e.path.contains('/'))
        );
        assert_eq!(listed.entries.len(), 2);
        assert!(listed.entries[0].allocated_bytes >= listed.entries[1].allocated_bytes);
        assert!(
            du(
                &t.0,
                &DuOptions {
                    max_depth: 0,
                    ..Default::default()
                },
                &RUN,
                &pool
            )
            .unwrap()
            .entries
            .is_empty()
        );
        assert_eq!(du(&link, &opts, &RUN, &pool).unwrap().totals.file_count, 1);
        assert_eq!(
            du(&link.join(""), &opts, &RUN, &pool)
                .unwrap()
                .totals
                .file_count,
            1
        );
        let one = du(&file, &opts, &RUN, &pool).unwrap();
        assert_eq!(one.totals.logical_bytes, 8192);
        assert_eq!(one.totals.file_count, 1);
        assert!(one.entries.is_empty());
        assert!(du(&t.0, &opts, &AtomicBool::new(true), &pool).is_err());
    }

    #[test]
    fn du_handles_deep_directory_chain_without_stack_overflow() {
        let t = Temp::new();
        let base = fs::canonicalize(&t.0).unwrap();
        let depth = 160usize;
        let mut cur = base.clone();
        let mut created = Vec::with_capacity(depth * 2);
        for i in 0..depth {
            // Create a sibling directory at every level to force branching parallel traversal
            // across the parallel->iterative cutoff (depth 32).
            let sib = cur.join("s");
            fs::create_dir(&sib).unwrap();
            created.push(sib);
            cur.push("d");
            fs::create_dir(&cur).unwrap();
            created.push(cur.clone());
            if i == depth - 1 {
                fs::write(cur.join("leaf.bin"), vec![b'z'; 123]).unwrap();
            }
        }
        let leaf = cur.join("leaf.bin");

        let root_for_thread = base.clone();
        let res = std::thread::Builder::new()
            .name("du-deep-stack".into())
            .stack_size(512 * 1024)
            .spawn(move || {
                let pool = super::super::pool_sized("du-deep", 2).unwrap();
                let opts = DuOptions {
                    max_depth: usize::MAX,
                    limit: 500,
                    apparent_size: true,
                    files_only_size: true,
                    ..Default::default()
                };
                du(&root_for_thread, &opts, &RUN, &pool).unwrap()
            })
            .unwrap()
            .join()
            .unwrap();

        assert_eq!(res.totals.file_count, 1);
        assert_eq!(res.totals.dir_count, (depth * 2 + 1) as u64);
        assert_eq!(res.totals.logical_bytes, 123);
        assert_eq!(res.totals.error_count, 0);
        // 160 spine dirs + 160 sibling dirs + 1 leaf file.
        assert_eq!(res.entries.len(), depth * 2 + 1);

        let _ = fs::remove_file(&leaf);
        for dir in created.into_iter().rev() {
            let _ = fs::remove_dir(&dir);
        }
    }
}
