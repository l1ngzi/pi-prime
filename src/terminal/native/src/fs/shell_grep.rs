use super::tree::{Excludes, GlobFilter, TreeQueryOptions, normalized, tree_query};
use super::workspace::WorkspaceManager;
use super::{check_cancel, platform, trigram};
use anyhow::{Result, ensure};
use rayon::prelude::*;
use regex::bytes::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::fs;
use std::io::{BufReader, Read, Seek};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;

#[derive(Deserialize)]
#[serde(default)]
pub struct ShellGrepOptions {
    pub include_globs: Vec<String>,
    pub exclude_globs: Vec<String>,
    pub exclude_dirs: Vec<String>,
    pub respect_gitignore: bool,
    pub require_git: bool,
    pub include_hidden: bool,
    pub max_depth: Option<usize>,
    pub ignore_case: bool,
    pub literal: bool,
    pub word_regexp: bool,
    pub line_regexp: bool,
    pub invert_match: bool,
    pub before_context: usize,
    pub after_context: usize,
    pub max_per_file: Option<usize>,
    pub mode: String,
    pub limit: Option<usize>,
    pub max_output_bytes: Option<usize>,
    pub ignore_errors: bool,
    pub binary_fallback: bool,
    pub require_utf8: bool,
    pub reject_links: bool,
    pub candidates: Option<TreeQueryOptions>,
}
impl Default for ShellGrepOptions {
    fn default() -> Self {
        Self {
            include_globs: vec![],
            exclude_globs: vec![],
            exclude_dirs: vec![],
            respect_gitignore: false,
            require_git: false,
            include_hidden: false,
            max_depth: None,
            ignore_case: false,
            literal: false,
            word_regexp: false,
            line_regexp: false,
            invert_match: false,
            before_context: 0,
            after_context: 0,
            max_per_file: None,
            mode: "lines".into(),
            limit: None,
            max_output_bytes: Some(2 * 1024 * 1024),
            ignore_errors: false,
            binary_fallback: false,
            require_utf8: false,
            reject_links: false,
            candidates: None,
        }
    }
}
#[derive(Serialize)]
pub struct ShellGrepRow {
    pub path: String,
    pub line_number: usize,
    pub text: String,
    pub is_match: bool,
    pub count: usize,
}
#[derive(Default, Serialize)]
pub struct ShellGrepResult {
    pub backend: String,
    pub indexed: bool,
    pub matched_files: usize,
    pub total_matches: usize,
    pub rows: Vec<ShellGrepRow>,
    pub truncated: bool,
}
enum Matcher<'a> {
    Fixed(memchr::memmem::Finder<'a>),
    Regex(Regex),
}
impl<'a> Matcher<'a> {
    fn new(pattern: &'a str, o: &ShellGrepOptions) -> Result<Self> {
        if o.literal && !o.ignore_case && !o.word_regexp && !o.line_regexp {
            return Ok(Self::Fixed(memchr::memmem::Finder::new(pattern)));
        }
        let mut expr = if o.literal {
            regex::escape(pattern)
        } else {
            pattern.into()
        };
        if o.word_regexp && !o.line_regexp {
            expr = format!(r"(?:^|[^\w])(?:{expr})(?:$|[^\w])");
        }
        if o.line_regexp {
            expr = format!(r"\A(?:{expr})\z");
        }
        Ok(Self::Regex(
            RegexBuilder::new(&expr)
                .case_insensitive(o.ignore_case)
                .build()?,
        ))
    }
    fn matches(&self, line: &[u8]) -> bool {
        match self {
            Self::Fixed(f) => f.find(line).is_some(),
            Self::Regex(r) => r.is_match(line),
        }
    }
}
struct FileRows {
    rows: Vec<ShellGrepRow>,
    bytes: usize,
    count: usize,
    truncated: bool,
}
impl FileRows {
    fn push(&mut self, path: &str, n: usize, line: &[u8], hit: bool, opts: &ShellGrepOptions) {
        if self.truncated || self.rows.len() >= opts.limit.unwrap_or(usize::MAX) {
            return;
        }
        let size = path.len() + line.len() + 24;
        if self.bytes.saturating_add(size) > opts.max_output_bytes.unwrap_or(usize::MAX) {
            self.truncated = true;
            return;
        }
        self.bytes += size;
        self.rows.push(ShellGrepRow {
            path: path.into(),
            line_number: n,
            text: String::from_utf8_lossy(line).into_owned(),
            is_match: hit,
            count: self.count,
        });
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::fs::{pool, tests::Temp};
    #[test]
    fn recursive_grep_filters_context_per_file_inversion_and_wire_budget() {
        let t = Temp::new();
        t.write("a.ts", "before\nneedle\nlater\nother\nNEEDLE\n");
        t.write("b.ts", "nothing\n");
        t.write("skip/deep.ts", "needle");
        t.write("a.js", "needle");
        t.write(".hidden.ts", "needle");
        let manager = WorkspaceManager::new().unwrap();
        let disk = pool("grep-test").unwrap();
        let run = AtomicBool::new(false);
        let mut o = ShellGrepOptions {
            include_globs: vec!["*.ts".into()],
            exclude_dirs: vec!["skip".into()],
            ignore_case: true,
            literal: true,
            before_context: 1,
            after_context: 1,
            max_per_file: Some(1),
            ..Default::default()
        };
        let query =
            |o: &ShellGrepOptions| shell_grep(&manager, &t.0, "needle", o, &run, &disk).unwrap();
        let r = query(&o);
        assert_eq!((r.matched_files, r.total_matches), (1, 1));
        assert_eq!(
            r.rows
                .iter()
                .map(|r| (r.line_number, r.is_match, r.text.as_str()))
                .collect::<Vec<_>>(),
            [
                (1, false, "before"),
                (2, true, "needle"),
                (3, false, "later")
            ]
        );
        o.max_per_file = None;
        o.mode = "files_without_match".into();
        assert_eq!(query(&o).rows[0].path, "b.ts");
        o.mode = "count".into();
        o.invert_match = true;
        let r = query(&o);
        assert_eq!(r.total_matches, 4);
        assert_eq!(r.rows.iter().map(|r| r.count).collect::<Vec<_>>(), [3, 1]);
        o.max_output_bytes = Some(1);
        assert!(query(&o).truncated);
    }
    #[test]
    fn warmed_shell_search_uses_index_and_honors_hidden_and_ignore() {
        let t = Temp::new();
        t.write("src/x", "trigram hit");
        t.write("ignored/x", "trigram hit");
        t.write(".hidden/x", "trigram hit");
        t.write(".gitignore", "ignored/\n");
        let manager = WorkspaceManager::new().unwrap();
        let pool = pool("indexed-shell").unwrap();
        let o = ShellGrepOptions {
            respect_gitignore: true,
            ..Default::default()
        };
        let end = std::time::Instant::now() + std::time::Duration::from_secs(8);
        loop {
            let r = shell_grep(
                &manager,
                &t.0,
                "trigram",
                &o,
                &AtomicBool::new(false),
                &pool,
            )
            .unwrap();
            assert_eq!(r.rows.len(), 1);
            assert_eq!(r.rows[0].path, "src/x");
            if r.indexed {
                break;
            }
            assert!(std::time::Instant::now() < end);
            std::thread::yield_now();
        }
    }
}
fn scan(
    path: &Path,
    label: &str,
    o: &ShellGrepOptions,
    m: &Matcher,
    cancel: &AtomicBool,
) -> Result<FileRows> {
    let mut out = FileRows {
        rows: vec![],
        bytes: 0,
        count: 0,
        truncated: false,
    };
    let file = platform::open_file(path)?;
    ensure!(
        file.metadata()?.is_file(),
        "Candidate is no longer a regular file"
    );
    let mut reader = BufReader::with_capacity(64 * 1024, file);
    let mut prefix = Vec::new();
    reader
        .by_ref()
        .take(trigram::BINARY_PREFIX as u64)
        .read_to_end(&mut prefix)?;
    if trigram::binary(&prefix) {
        ensure!(!o.binary_fallback, "Binary file requires shell handling");
        return Ok(out);
    }
    reader.rewind()?;
    let mut line = Vec::new();
    let mut before = VecDeque::<(usize, Vec<u8>)>::new();
    let (mut number, mut trailing, mut before_bytes) = (0usize, 0usize, 0usize);
    let per_file = o.max_per_file.unwrap_or(usize::MAX);
    while out.count < per_file || number < trailing {
        check_cancel(cancel)?;
        line.clear();
        let read = super::ops::read_line(&mut reader, &mut line, 16 * 1024 * 1024, cancel)?;
        if read == 0 {
            break;
        }
        ensure!(line.len() == read, "Long line requires shell streaming");
        number += 1;
        if line.last() == Some(&b'\n') {
            line.pop();
            if line.last() == Some(&b'\r') {
                line.pop();
            }
        }
        if o.require_utf8 {
            std::str::from_utf8(&line)?;
            ensure!(
                !line.starts_with(b"\xef\xbb\xbf"),
                "BOM requires shell decoding"
            );
        }
        let hit = out.count < per_file && m.matches(&line) != o.invert_match;
        if hit {
            out.count += 1;
        }
        if o.mode != "lines" {
            continue;
        }
        if hit {
            for (n, text) in before.drain(..) {
                out.push(label, n, &text, false, o);
            }
            before_bytes = 0;
            trailing = number.saturating_add(o.after_context);
        }
        if hit || number <= trailing {
            out.push(label, number, &line, hit, o);
        } else if o.before_context > 0 {
            if before.len() == o.before_context {
                before_bytes -= before.pop_front().unwrap().1.len() + 24;
            }
            before_bytes += line.len() + 24;
            ensure!(
                before_bytes <= o.max_output_bytes.unwrap_or(usize::MAX),
                "Context exceeds output budget"
            );
            before.push_back((number, line.clone()));
        }
    }
    if o.mode == "count"
        || o.mode == "files_with_matches" && out.count > 0
        || o.mode == "files_without_match" && out.count == 0
    {
        out.push(label, 0, b"", out.count > 0, o);
    }
    Ok(out)
}

pub fn shell_grep(
    manager: &WorkspaceManager,
    path: &Path,
    pattern: &str,
    o: &ShellGrepOptions,
    cancel: &AtomicBool,
    pool: &rayon::ThreadPool,
) -> Result<ShellGrepResult> {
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
    let mut out = ShellGrepResult {
        backend: platform::DIRECTORY_BACKEND.into(),
        ..Default::default()
    };
    let mut files: Vec<(PathBuf, String)> = Vec::new();
    if !dir {
        let name = path.file_name().unwrap_or_default();
        if accepts(Path::new(name)) {
            files.push((root.clone(), normalized(Path::new(name))?.into_owned()));
        }
    } else if o.respect_gitignore
        && (!o.require_git
            || super::workspace::workspace_root(&root)
                .join(".git")
                .exists())
        && !o.invert_match
        && o.max_depth.is_none()
        && o.exclude_dirs.is_empty()
        && o.include_globs.len() <= 1
        && o.mode != "files_without_match"
        && o.candidates.is_none()
        && !o.reject_links
    {
        let plan = trigram::plan_query(pattern, o.literal, o.ignore_case);
        let (entries, indexed, backend) = manager.candidates(
            &root,
            path,
            Some(&plan),
            usize::MAX,
            |e| e.file && e.path.strip_prefix(&root).is_ok_and(&accepts),
            true,
            cancel,
        )?;
        out.indexed = indexed;
        out.backend = backend.into();
        let mut hidden = std::collections::HashMap::new();
        for e in entries {
            let rel = e.path.strip_prefix(&root)?;
            if !o.include_hidden {
                if rel
                    .components()
                    .any(|c| c.as_os_str().as_encoded_bytes().starts_with(b"."))
                {
                    continue;
                }
                if cfg!(windows) {
                    let mut skip = false;
                    for ancestor in rel.ancestors().take_while(|p| !p.as_os_str().is_empty()) {
                        if !hidden.contains_key(ancestor) {
                            hidden.insert(
                                ancestor.to_owned(),
                                platform::entry_info(&root.join(ancestor))?.is_hidden,
                            );
                        }
                        if hidden[ancestor] {
                            skip = true;
                            break;
                        }
                    }
                    if skip {
                        continue;
                    }
                }
            }
            files.push((e.path.to_path_buf(), normalized(rel)?.into_owned()));
        }
    } else {
        let mut options = o.candidates.clone().unwrap_or_default();
        if o.candidates.is_none() {
            options.skip_dotfiles = !o.include_hidden;
            options.skip_win_hidden = !o.include_hidden;
            options.max_depth = o.max_depth;
            options.respect_gitignore = o.respect_gitignore;
            options.require_git = o.require_git;
        }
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
        out.backend = tree.backend;
        for e in tree.entries {
            if accepts(Path::new(&e.rel_path)) {
                files.push((root.join(&e.rel_path), e.rel_path));
            }
        }
    }
    // A piped Get-ChildItem supplies its own enumeration and sort order.
    if o.candidates.is_none() {
        files.sort_unstable_by(|a, b| a.1.cmp(&b.1));
    }
    let mut bytes = 0usize;
    for batch in files.chunks(pool.current_num_threads().max(1)) {
        check_cancel(cancel)?;
        let found: Vec<_> = pool.install(|| {
            batch
                .par_iter()
                .map(|(p, label)| scan(p, label, o, &matcher, cancel))
                .collect()
        });
        for result in found {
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
    }
    Ok(out)
}
