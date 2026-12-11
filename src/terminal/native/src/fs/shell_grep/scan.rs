use super::super::tree::{Excludes, GlobFilter, INLINE_DIRS, normalized, tree_query};
use super::super::workspace::{Rules, WorkspaceManager};
use super::super::{check_cancel, platform, trigram};
use super::*;
use anyhow::{Result, bail, ensure};
use rayon::prelude::*;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{
    Mutex,
    atomic::{AtomicBool, AtomicUsize, Ordering::Relaxed},
};

pub(super) fn scan(
    path: &Path,
    label: &str,
    known_size: Option<u64>,
    o: &ShellGrepOptions,
    m: &Matcher,
    cancel: &AtomicBool,
) -> Result<FileRows> {
    check_cancel(cancel)?;
    let mut out = FileRows::default();
    let list = o.mode == "files_with_matches";
    let per_file = o
        .max_per_file
        .unwrap_or(usize::MAX)
        .min(if list { 1 } else { usize::MAX });
    let mut file = platform::open_file(path)?;
    let size = match known_size {
        Some(sz) => sz,
        None => {
            let meta = file.metadata()?;
            ensure!(meta.is_file(), "Candidate is no longer a regular file");
            meta.len()
        }
    };
    if per_file == 0 {
        if o.mode == "count" || o.mode == "files_without_match" {
            out.push(label, 0, b"", false, o)?;
        }
        return Ok(out);
    }

    SCRATCH.with(|cell| {
        let mut scratch_guard = cell.borrow_mut();
        scratch_guard.reset();
        let ScanScratch { raw, decoded } = &mut *scratch_guard;
        let single_shot = usize::try_from(size)
            .ok()
            .filter(|&sz| sz > 0 && sz < CHUNK_BYTES);
        let mut eof = read_more(&mut file, raw, CHUNK_BYTES, single_shot, cancel)?;
        if raw.is_empty() {
            if o.mode == "count" || o.mode == "files_without_match" {
                out.push(label, 0, b"", false, o)?;
            }
            return Ok(out);
        }

        // Detect BOM and binary prefix once on the opening block without rewinding.
        let mut encoding = TextEncoding::Raw;
        let mut pending_high: Option<u16> = None;
        let mut utf16_carry = 0usize;
        let mut raw_start = 0usize;

        if o.decode_bom && raw.starts_with(b"\xef\xbb\xbf") {
            raw_start = 3;
            let sample_end = (raw_start + trigram::BINARY_PREFIX).min(raw.len());
            if trigram::binary(&raw[raw_start..sample_end]) {
                ensure!(!o.binary_fallback, "Binary file requires shell handling");
                return Ok(out);
            }
        } else if o.decode_bom
            && ((raw.starts_with(b"\xff\xfe") && !(raw.len() >= 4 && raw[2] == 0 && raw[3] == 0))
                || raw.starts_with(b"\xfe\xff"))
            && (raw.len() == 2 || (raw.len() >= 4 && (!eof || raw.len() % 2 == 0)))
        {
            let be = raw[0] == 0xfe;
            let mut probe_high = None;
            decoded.clear();
            if let Some(consumed) = decode_utf16_lossy(&raw[2..], be, &mut probe_high, decoded, eof)
            {
                encoding = if be {
                    TextEncoding::Utf16Be
                } else {
                    TextEncoding::Utf16Le
                };
                pending_high = probe_high;
                let leftover = raw.len() - (2 + consumed);
                if leftover > 0 {
                    raw.copy_within(2 + consumed.., 0);
                }
                raw.truncate(leftover);
                utf16_carry = leftover;
            } else {
                decoded.clear();
                let sample_end = trigram::BINARY_PREFIX.min(raw.len());
                if trigram::binary(&raw[..sample_end]) {
                    ensure!(!o.binary_fallback, "Binary file requires shell handling");
                    return Ok(out);
                }
            }
        } else {
            let sample_end = trigram::BINARY_PREFIX.min(raw.len());
            if trigram::binary(&raw[..sample_end]) {
                ensure!(!o.binary_fallback, "Binary file requires shell handling");
                return Ok(out);
            }
        }

        if encoding == TextEncoding::Raw && raw_start > 0 {
            let len = raw.len() - raw_start;
            raw.copy_within(raw_start.., 0);
            raw.truncate(len);
        }

        let mut state = LineState {
            label,
            o,
            m,
            cancel,
            list,
            per_file,
            out,
            before: VecDeque::new(),
            number: 0,
            trailing: 0,
            before_bytes: 0,
        };

        let mut done = false;
        loop {
            check_cancel(cancel)?;
            // Ensure the active work buffer holds at least one full line or reaches EOF.
            loop {
                let work: &[u8] = if encoding == TextEncoding::Raw {
                    raw
                } else {
                    decoded
                };
                if eof || memchr::memrchr(b'\n', work).is_some() {
                    break;
                }
                ensure!(
                    work.len() < MAX_LINE_BYTES,
                    "Long line requires shell streaming"
                );
                if encoding == TextEncoding::Raw {
                    let want = raw
                        .len()
                        .max(CHUNK_BYTES)
                        .min(MAX_LINE_BYTES + 1 - raw.len());
                    eof = read_more(&mut file, raw, want, None, cancel)?;
                } else {
                    raw.truncate(utf16_carry);
                    eof = read_more(&mut file, raw, CHUNK_BYTES, None, cancel)?;
                    let Some(consumed) = decode_utf16_lossy(
                        raw,
                        encoding == TextEncoding::Utf16Be,
                        &mut pending_high,
                        decoded,
                        eof,
                    ) else {
                        ensure!(!o.binary_fallback, "Binary file requires shell handling");
                        eof = true;
                        break;
                    };
                    let leftover = raw.len() - consumed;
                    if leftover > 0 {
                        raw.copy_within(consumed.., 0);
                    }
                    raw.truncate(leftover);
                    utf16_carry = leftover;
                }
            }

            let work: &mut Vec<u8> = if encoding == TextEncoding::Raw {
                raw
            } else {
                decoded
            };
            if work.is_empty() {
                break;
            }
            let split = if eof {
                work.len()
            } else {
                memchr::memrchr(b'\n', work).map_or(work.len(), |pos| pos + 1)
            };
            if split > MAX_LINE_BYTES && memchr::memchr(b'\n', &work[..split]).is_none() {
                bail!("Long line requires shell streaming");
            }
            let chunk = &work[..split];

            if !o.invert_match && !o.line_regexp && state.trailing == 0 {
                match m.fast_check(chunk, list) {
                    None => {
                        fast_skip_chunk(
                            chunk,
                            &mut state.number,
                            &mut state.before,
                            &mut state.before_bytes,
                            o,
                        )?;
                    }
                    Some(offset) => {
                        let start = if list {
                            memchr::memrchr(b'\n', &chunk[..offset]).map_or(0, |i| i + 1)
                        } else {
                            0
                        };
                        let mut remaining = &chunk[start..];
                        while !remaining.is_empty() {
                            let end =
                                memchr::memchr(b'\n', remaining).map_or(remaining.len(), |i| i + 1);
                            let (line, rest) = remaining.split_at(end);
                            ensure!(
                                line.len() <= MAX_LINE_BYTES,
                                "Long line requires shell streaming"
                            );
                            if !state.on_line(line)? {
                                done = true;
                                break;
                            }
                            remaining = rest;
                        }
                    }
                }
            } else {
                let mut remaining = chunk;
                while !remaining.is_empty() {
                    let end = memchr::memchr(b'\n', remaining).map_or(remaining.len(), |i| i + 1);
                    let (line, rest) = remaining.split_at(end);
                    ensure!(
                        line.len() <= MAX_LINE_BYTES,
                        "Long line requires shell streaming"
                    );
                    if !state.on_line(line)? {
                        done = true;
                        break;
                    }
                    remaining = rest;
                }
            }

            if done || eof {
                break;
            }
            let carry = work.len() - split;
            if carry > 0 {
                work.copy_within(split.., 0);
            }
            work.truncate(carry);

            if encoding == TextEncoding::Raw {
                eof = read_more(&mut file, raw, CHUNK_BYTES, None, cancel)?;
            } else {
                raw.truncate(utf16_carry);
                eof = read_more(&mut file, raw, CHUNK_BYTES, None, cancel)?;
                let Some(consumed) = decode_utf16_lossy(
                    raw,
                    encoding == TextEncoding::Utf16Be,
                    &mut pending_high,
                    decoded,
                    eof,
                ) else {
                    ensure!(!o.binary_fallback, "Binary file requires shell handling");
                    break;
                };
                let leftover = raw.len() - consumed;
                if leftover > 0 {
                    raw.copy_within(consumed.., 0);
                }
                raw.truncate(leftover);
                utf16_carry = leftover;
            }
        }

        if o.mode == "count"
            || o.mode == "files_with_matches" && state.out.count > 0
            || o.mode == "files_without_match" && state.out.count == 0
        {
            state.out.push(label, 0, b"", state.out.count > 0, o)?;
        }
        Ok(state.out)
    })
}

pub(super) fn lossy_normalized(path: &Path) -> String {
    let s = path.to_string_lossy();
    if cfg!(windows) && s.contains('\\') {
        s.replace('\\', "/")
    } else {
        s.into_owned()
    }
}

pub(super) struct WalkDir {
    pub(super) rel: PathBuf,
    pub(super) depth: usize,
    pub(super) rules: Option<Rules>,
}

pub(super) struct FusedGrep<'a> {
    pub(super) root: &'a Path,
    pub(super) opts: &'a ShellGrepOptions,
    pub(super) matcher: &'a Matcher<'a>,
    pub(super) includes: &'a Excludes,
    pub(super) excludes: &'a Excludes,
    pub(super) dir_excludes: &'a Excludes,
    pub(super) manager: &'a WorkspaceManager,
    pub(super) warm_plan: Option<trigram::QueryPlan>,
    pub(super) inline_dirs: AtomicUsize,
    pub(super) overflow: AtomicBool,
    pub(super) total_bytes: AtomicUsize,
    pub(super) matched_files: AtomicUsize,
    pub(super) total_matches: AtomicUsize,
    pub(super) used_index: AtomicBool,
    pub(super) matched: Mutex<Vec<(String, FileRows)>>,
}

impl<'a> FusedGrep<'a> {
    pub(super) fn accepts(&self, rel: &Path) -> bool {
        (self.opts.include_globs.is_empty() || self.includes.matches(rel))
            && !self.excludes.matches(rel)
    }

    pub(super) fn record_hit(&self, label: String, non_unicode: bool, f: FileRows) -> Result<()> {
        if f.rows.is_empty() && f.count == 0 && !f.truncated {
            return Ok(());
        }
        ensure!(!non_unicode, "Non-Unicode path");
        if f.count > 0 {
            self.matched_files.fetch_add(1, Relaxed);
            self.total_matches.fetch_add(f.count, Relaxed);
        }
        if f.truncated {
            self.overflow.store(true, Relaxed);
        }
        if self.opts.limit.is_none()
            && let Some(max_bytes) = self.opts.max_output_bytes
            && self.total_bytes.fetch_add(f.bytes, Relaxed) + f.bytes > max_bytes
        {
            self.overflow.store(true, Relaxed);
        }
        if f.rows.is_empty() {
            return Ok(());
        }
        let mut guard = self.matched.lock().unwrap();
        if let Some(limit) = self.opts.limit
            && limit > 0
            && guard.len() >= limit
        {
            // Keep at most `limit` lexicographically smallest matching files so memory stays
            // bounded while preserving exact deterministic order for the first `limit` rows.
            if let Some((max_idx, _)) = guard
                .iter()
                .enumerate()
                .max_by(|(_, a), (_, b)| a.0.cmp(&b.0))
            {
                if label < guard[max_idx].0 {
                    guard[max_idx] = (label, f);
                }
            }
            return Ok(());
        }
        guard.push((label, f));
        Ok(())
    }

    pub(super) fn scan_file(
        &self,
        full: &Path,
        label: String,
        non_unicode: bool,
        size: Option<u64>,
        cancel: &AtomicBool,
    ) -> Result<()> {
        if self.overflow.load(Relaxed) {
            return Ok(());
        }
        match scan(full, &label, size, self.opts, self.matcher, cancel) {
            Err(e) if self.opts.ignore_errors && e.is::<std::io::Error>() => Ok(()),
            Err(e) => Err(e),
            Ok(f) => self.record_hit(label, non_unicode, f),
        }
    }

    pub(super) fn try_warm_subrepo(&self, dir_path: &Path, cancel: &AtomicBool) -> Result<bool> {
        let Some(plan) = &self.warm_plan else {
            return Ok(false);
        };
        let Some((entries, _)) = self.manager.warm_candidates(
            dir_path,
            Some(plan),
            usize::MAX,
            !self.opts.include_hidden,
            |e| {
                e.file
                    && e.path.starts_with(dir_path)
                    && e.path
                        .strip_prefix(self.root)
                        .is_ok_and(|rel| self.accepts(Path::new(&lossy_normalized(rel))))
            },
            true,
            cancel,
        )?
        else {
            return Ok(false);
        };
        self.used_index.store(true, Relaxed);
        for e in entries {
            if self.overflow.load(Relaxed) {
                break;
            }
            let rel = e.path.strip_prefix(self.root)?;
            let non_unicode = rel.to_str().is_none();
            let label = lossy_normalized(rel);
            self.scan_file(&e.path, label, non_unicode, None, cancel)?;
        }
        Ok(true)
    }

    pub(super) fn visit_dir(
        &self,
        dir: WalkDir,
        cancel: &AtomicBool,
    ) -> Result<(Vec<(PathBuf, String, bool, Option<u64>)>, Vec<WalkDir>)> {
        check_cancel(cancel)?;
        if self.overflow.load(Relaxed) {
            return Ok((Vec::new(), Vec::new()));
        }
        let WalkDir { rel, depth, rules } = dir;
        let dir_path = self.root.join(&rel);
        // Windows NtQueryDirectoryFile returns logical_size in the directory buffer for free;
        // on Unix avoid per-entry lstat syscalls and let `scan()` fstat only matched files.
        let items = match platform::scan_dir_entries_fast(&dir_path, cfg!(windows)) {
            Err(_) if self.opts.ignore_errors && depth > 0 => return Ok((Vec::new(), Vec::new())),
            result => result?,
        };
        let git = items.iter().any(|i| i.name == ".git");
        if depth > 0 && git && self.try_warm_subrepo(&dir_path, cancel)? {
            return Ok((Vec::new(), Vec::new()));
        }
        if self.opts.require_git
            && items
                .iter()
                .any(|i| matches!(i.name.to_str(), Some(".rgignore" | ".fdignore" | ".ignore")))
        {
            bail!("Custom ignore file requires the original binary");
        }
        let rules = rules
            .or_else(|| (git && self.opts.respect_gitignore).then(Rules::default))
            .map(|r| {
                r.enter(
                    &dir_path,
                    git,
                    items
                        .iter()
                        .any(|i| i.name == ".gitignore" && i.searchable()),
                )
            });

        let mut files = Vec::new();
        let mut subdirs = Vec::new();
        for info in items {
            check_cancel(cancel)?;
            if self.overflow.load(Relaxed) {
                break;
            }
            if !self.opts.include_hidden
                && (info.name.as_encoded_bytes().starts_with(b".") || info.is_hidden)
            {
                continue;
            }
            let child = rel.join(&info.name);
            if info.traversable() && self.dir_excludes.matches(&child) {
                continue;
            }
            if rules.as_ref().is_some_and(|r| {
                info.name == ".git" || r.ignored(&self.root.join(&child), info.traversable())
            }) {
                continue;
            }
            ensure!(
                !self.opts.reject_links || !info.is_reparse_point && !info.is_symlink,
                "Link requires shell traversal"
            );
            if info.traversable() && self.opts.max_depth.is_none_or(|d| depth + 1 < d) {
                subdirs.push(WalkDir {
                    rel: child,
                    depth: depth + 1,
                    rules: rules.clone(),
                });
            } else if info.searchable() {
                let non_unicode = child.to_str().is_none();
                let label = lossy_normalized(&child);
                if self.accepts(Path::new(&label)) {
                    files.push((
                        dir_path.join(&info.name),
                        label,
                        non_unicode,
                        cfg!(windows).then_some(info.logical_size),
                    ));
                }
            }
        }
        Ok((files, subdirs))
    }

    pub(super) fn walk_parallel(&self, dir: WalkDir, cancel: &AtomicBool) -> Result<()> {
        let (files, subdirs) = self.visit_dir(dir, cancel)?;
        let (r1, r2) = rayon::join(
            || {
                files
                    .into_par_iter()
                    .try_for_each(|(p, label, nu, sz)| self.scan_file(&p, label, nu, sz, cancel))
            },
            || {
                subdirs
                    .into_par_iter()
                    .try_for_each(|sub| self.walk_parallel(sub, cancel))
            },
        );
        r1?;
        r2
    }

    pub(super) fn run(
        self,
        initial_rules: Option<Rules>,
        cancel: &AtomicBool,
    ) -> Result<ShellGrepResult> {
        if self.opts.max_depth == Some(0) {
            return Ok(ShellGrepResult {
                backend: platform::DIRECTORY_BACKEND.into(),
                ..Default::default()
            });
        }
        let mut pending = vec![WalkDir {
            rel: PathBuf::new(),
            depth: 0,
            rules: initial_rules,
        }];
        while let Some(dir) = pending.pop() {
            if self.overflow.load(Relaxed) {
                break;
            }
            if self.inline_dirs.fetch_add(1, Relaxed) >= INLINE_DIRS {
                pending.push(dir);
                self.manager.search_pool.install(|| {
                    pending
                        .into_par_iter()
                        .try_for_each(|d| self.walk_parallel(d, cancel))
                })?;
                break;
            }
            let (files, subdirs) = self.visit_dir(dir, cancel)?;
            for (p, label, nu, sz) in files {
                self.scan_file(&p, label, nu, sz, cancel)?;
                if self.overflow.load(Relaxed) {
                    break;
                }
            }
            pending.extend(subdirs.into_iter().rev());
        }
        let mut matched = self.matched.into_inner().unwrap();
        matched.sort_unstable_by(|a, b| a.0.cmp(&b.0));
        let mut out = assemble_result(
            platform::DIRECTORY_BACKEND,
            self.used_index.load(Relaxed),
            matched.into_iter().map(|(_, f)| f),
            self.opts,
        );
        out.matched_files = self.matched_files.load(Relaxed);
        out.total_matches = self.total_matches.load(Relaxed);
        out.truncated |= self.overflow.load(Relaxed);
        Ok(out)
    }
}

pub(super) fn scan_bounded_batches(
    pool: &rayon::ThreadPool,
    backend: &str,
    indexed: bool,
    files: &[(PathBuf, String, Option<u64>)],
    o: &ShellGrepOptions,
    matcher: &Matcher,
    cancel: &AtomicBool,
) -> Result<ShellGrepResult> {
    let mut out = ShellGrepResult {
        backend: backend.into(),
        indexed,
        ..Default::default()
    };
    let mut bytes = 0usize;
    let batch_size = if o.limit.is_some() {
        (pool.current_num_threads() * 4).max(16)
    } else {
        (pool.current_num_threads() * 32).max(128)
    };
    for batch in files.chunks(batch_size) {
        check_cancel(cancel)?;
        let scanned: Vec<_> = pool.install(|| {
            batch
                .par_iter()
                .map(|(p, label, sz)| scan(p, label, *sz, o, matcher, cancel))
                .collect()
        });
        for result in scanned {
            let f = match result {
                Err(e) if o.ignore_errors && e.is::<std::io::Error>() => continue,
                other => other?,
            };
            out.matched_files += usize::from(f.count > 0);
            out.total_matches += f.count;
            out.truncated |= f.truncated;
            for row in f.rows {
                if out.rows.len() >= o.limit.unwrap_or(usize::MAX) {
                    continue;
                }
                let size = row.path.len() + row.text.len() + 24;
                if bytes.saturating_add(size) > o.max_output_bytes.unwrap_or(usize::MAX) {
                    out.truncated = true;
                    continue;
                }
                bytes += size;
                out.rows.push(row);
            }
        }
        if out.truncated
            || (o.limit.is_some_and(|n| n > 0 && out.rows.len() >= n) && o.mode == "lines")
        {
            break;
        }
    }
    Ok(out)
}

pub(super) fn assemble_result(
    backend: &str,
    indexed: bool,
    items: impl IntoIterator<Item = FileRows>,
    o: &ShellGrepOptions,
) -> ShellGrepResult {
    let mut out = ShellGrepResult {
        backend: backend.into(),
        indexed,
        ..Default::default()
    };
    let mut bytes = 0usize;
    for f in items {
        out.matched_files += usize::from(f.count > 0);
        out.total_matches += f.count;
        out.truncated |= f.truncated;
        for row in f.rows {
            if out.rows.len() >= o.limit.unwrap_or(usize::MAX) {
                continue;
            }
            let size = row.path.len() + row.text.len() + 24;
            if bytes.saturating_add(size) > o.max_output_bytes.unwrap_or(usize::MAX) {
                out.truncated = true;
                continue;
            }
            bytes += size;
            out.rows.push(row);
        }
    }
    out
}

pub fn shell_grep(
    manager: &WorkspaceManager,
    path: &Path,
    pattern: &str,
    o: &ShellGrepOptions,
    cancel: &AtomicBool,
) -> Result<ShellGrepResult> {
    let pool = &manager.search_pool;
    ensure!(
        matches!(
            o.mode.as_str(),
            "lines" | "count" | "files_with_matches" | "files_without_match"
        ),
        "Unknown grep mode"
    );
    check_cancel(cancel)?;
    let matcher = Matcher::new(pattern, o)?;
    let root = fs::canonicalize(path)?;
    let dir = root.is_dir();
    let includes = Excludes::new(&o.include_globs)?;
    let excludes = Excludes::new(&o.exclude_globs)?;
    let accepts = |rel: &Path| {
        (o.include_globs.is_empty() || includes.matches(rel)) && !excludes.matches(rel)
    };

    // Single file target
    if !dir {
        let name = path.file_name().unwrap_or_default();
        let mut items = Vec::new();
        if accepts(Path::new(name)) {
            let label = normalized(Path::new(name))?.into_owned();
            match scan(&root, &label, None, o, &matcher, cancel) {
                Err(e) if o.ignore_errors && e.is::<std::io::Error>() => {}
                other => items.push(other?),
            }
        }
        return Ok(assemble_result(
            platform::DIRECTORY_BACKEND,
            false,
            items,
            o,
        ));
    }

    // Indexed single-workspace path (trigram-pruned candidates)
    let workspace = super::super::workspace::workspace_root(&root);
    let root_in_git = workspace.join(".git").exists();
    let trigram_eligible = o.respect_gitignore
        && !o.invert_match
        && o.max_depth.is_none()
        && o.exclude_dirs.is_empty()
        && o.include_globs.len() <= 1
        && o.mode != "files_without_match"
        && o.candidates.is_none()
        && !o.reject_links;

    if trigram_eligible && (!o.require_git || root_in_git) {
        let plan = trigram::plan_query(pattern, o.literal, o.ignore_case);
        if let Some((entries, backend)) = manager.warm_candidates_or_start(
            &root,
            path,
            Some(&plan),
            usize::MAX,
            !o.include_hidden,
            |e| e.file && e.path.strip_prefix(&root).is_ok_and(&accepts),
            true,
            cancel,
        )? {
            let mut files: Vec<(PathBuf, String, Option<u64>)> = Vec::with_capacity(entries.len());
            for e in entries {
                let rel = e.path.strip_prefix(&root)?;
                files.push((e.path.to_path_buf(), normalized(rel)?.into_owned(), None));
            }
            files.sort_unstable_by(|a, b| a.1.cmp(&b.1));
            return scan_bounded_batches(pool, backend, true, &files, o, &matcher, cancel);
        }
    }

    // Piped Get-ChildItem candidates preserve exact shell ordering and metadata filters.
    if let Some(mut options) = o.candidates.clone() {
        options.entry_kind = "files".into();
        options.max_collect = None;
        options.ignore_errors = o.ignore_errors;
        options.reject_links = o.reject_links;
        options
            .exclude_dir_globs
            .extend(o.exclude_dirs.iter().map(|p| GlobFilter {
                pattern: p.clone(),
                case_sensitive: true,
                negate: false,
            }));
        let tree = tree_query(path, &options, cancel, pool)?;
        ensure!(!tree.truncated, "Incomplete candidate listing");
        let files: Vec<_> = tree
            .entries
            .into_iter()
            .filter(|e| accepts(Path::new(&e.rel_path)))
            .map(|e| (root.join(&e.rel_path), e.rel_path, Some(e.size)))
            .collect();
        return scan_bounded_batches(pool, &tree.backend, false, &files, o, &matcher, cancel);
    }

    // Single-phase fused Walk + Grep: zero candidate path buffer, zero full-tree sort,
    // overlapped directory I/O + file I/O + SIMD, and opportunistic warm sub-repo reuse.
    let dir_excludes = Excludes::new(&o.exclude_dirs)?;
    let initial_rules = if o.respect_gitignore && (!o.require_git || root_in_git) {
        let Some(rules) = Rules::before(&workspace, &root) else {
            return Ok(ShellGrepResult {
                backend: platform::DIRECTORY_BACKEND.into(),
                ..Default::default()
            });
        };
        Some(rules)
    } else {
        None
    };
    let warm_plan =
        trigram_eligible.then(|| trigram::plan_query(pattern, o.literal, o.ignore_case));
    FusedGrep {
        root: &root,
        opts: o,
        matcher: &matcher,
        includes: &includes,
        excludes: &excludes,
        dir_excludes: &dir_excludes,
        manager,
        warm_plan,
        inline_dirs: AtomicUsize::new(0),
        overflow: AtomicBool::new(false),
        total_bytes: AtomicUsize::new(0),
        matched_files: AtomicUsize::new(0),
        total_matches: AtomicUsize::new(0),
        used_index: AtomicBool::new(false),
        matched: Mutex::new(Vec::new()),
    }
    .run(initial_rules, cancel)
}
