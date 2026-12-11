use super::super::check_cancel;
use super::super::platform;
use super::super::trigram::{self, BINARY_PREFIX};
use super::super::workspace::{SearchEntry, WorkspaceManager};
use super::{Pattern, existing, relative};
use anyhow::{Context, Result};
use rayon::prelude::*;
use regex::bytes::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::atomic::AtomicBool;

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
pub(super) struct Line {
    pub(super) path: String,
    pub(super) line_number: usize,
    pub(super) text: String,
    pub(super) is_match: bool,
}
#[derive(Default, Serialize)]
pub struct Grep {
    pub(super) backend: String,
    pub(super) lines: Vec<Line>,
    pub(super) match_limit_reached: bool,
    pub(super) lines_truncated: bool,
    pub(super) total_lines: usize,
    pub(super) total_bytes: usize,
    pub(super) indexed: bool,
    #[serde(skip)]
    pub(super) matches: usize,
}
pub(super) const DISPLAY_LIMIT: usize = 50 * 1024;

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
pub(in crate::fs) fn read_line(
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
