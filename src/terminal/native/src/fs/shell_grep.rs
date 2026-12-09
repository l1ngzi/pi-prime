use super::tree::{Excludes, GlobFilter, INLINE_DIRS, TreeQueryOptions, normalized, tree_query};
use super::workspace::{Rules, WorkspaceManager};
use super::{check_cancel, platform, trigram};
use anyhow::{Result, bail, ensure};
use rayon::prelude::*;
use regex::bytes::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
use std::cell::RefCell;
use std::collections::VecDeque;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{
    Mutex,
    atomic::{AtomicBool, AtomicUsize, Ordering::Relaxed},
};

const CHUNK_BYTES: usize = 64 * 1024;
const MAX_LINE_BYTES: usize = 16 * 1024 * 1024;

fn default_true() -> bool {
    true
}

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
    #[serde(default = "default_true")]
    pub decode_bom: bool,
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
            decode_bom: true,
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
    Regex { line: Regex, buffer: Option<Regex> },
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
        let mut builder = RegexBuilder::new(&expr);
        builder.case_insensitive(o.ignore_case);
        let line = builder.build()?;
        // Absolute anchors and inline flag overrides can match an isolated line
        // even when the multiline expression cannot match the containing buffer.
        let line_only = !o.literal
            && (pattern.contains(r"\A")
                || pattern.contains(r"\z")
                || pattern.contains("(?") && pattern.contains('-'));
        let buffer = if o.line_regexp || o.invert_match || line_only {
            None
        } else {
            // CRLF anchors account for the terminator removed from each line. Let
            // dot include CR as it does inside an isolated line; verify hits there.
            Some(
                builder
                    .multi_line(true)
                    .crlf(true)
                    .dot_matches_new_line(true)
                    .build()?,
            )
        };
        Ok(Self::Regex { line, buffer })
    }
    fn matches(&self, line: &[u8]) -> bool {
        match self {
            Self::Fixed(f) => f.find(line).is_some(),
            Self::Regex { line: r, .. } => r.is_match(line),
        }
    }
    // Only a per-line match is definitive: a buffer match may span a line break.
    fn fast_check(&self, data: &[u8], locate: bool) -> Option<usize> {
        match self {
            Self::Fixed(f) => f.find(data),
            Self::Regex {
                buffer: Some(r), ..
            } if locate => r.find(data).map(|m| m.start()),
            Self::Regex {
                buffer: Some(r), ..
            } => r.is_match(data).then_some(0),
            Self::Regex { buffer: None, .. } => Some(0),
        }
    }
}
#[derive(Default)]
struct FileRows {
    rows: Vec<ShellGrepRow>,
    bytes: usize,
    count: usize,
    truncated: bool,
}
impl FileRows {
    fn push(
        &mut self,
        path: &str,
        n: usize,
        line: &[u8],
        hit: bool,
        opts: &ShellGrepOptions,
    ) -> Result<()> {
        if self.truncated || self.rows.len() >= opts.limit.unwrap_or(usize::MAX) {
            return Ok(());
        }
        let size = path.len() + line.len() + 24;
        if self.bytes.saturating_add(size) > opts.max_output_bytes.unwrap_or(usize::MAX) {
            self.truncated = true;
            return Ok(());
        }
        self.bytes += size;
        self.rows.push(ShellGrepRow {
            path: path.into(),
            line_number: n,
            text: if opts.require_utf8 {
                std::str::from_utf8(line)?.to_owned()
            } else {
                String::from_utf8_lossy(line).into_owned()
            },
            is_match: hit,
            count: self.count,
        });
        Ok(())
    }
}

struct ScanScratch {
    raw: Vec<u8>,
    decoded: Vec<u8>,
}
impl ScanScratch {
    fn new() -> Self {
        Self {
            raw: Vec::with_capacity(CHUNK_BYTES),
            decoded: Vec::new(),
        }
    }
    fn reset(&mut self) {
        if self.raw.capacity() > 4 * CHUNK_BYTES {
            self.raw = Vec::with_capacity(CHUNK_BYTES);
        } else {
            self.raw.clear();
        }
        if self.decoded.capacity() > 4 * CHUNK_BYTES {
            self.decoded = Vec::new();
        } else {
            self.decoded.clear();
        }
    }
}
thread_local! {
    static SCRATCH: RefCell<ScanScratch> = RefCell::new(ScanScratch::new());
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum TextEncoding {
    Raw,
    Utf16Le,
    Utf16Be,
}

fn read_more(
    file: &mut fs::File,
    buf: &mut Vec<u8>,
    want: usize,
    single_shot_size: Option<usize>,
    cancel: &AtomicBool,
) -> Result<bool> {
    let start = buf.len();
    let target = start.saturating_add(want);
    if buf.len() < target {
        buf.resize(target, 0);
    }
    let mut pos = start;
    while pos < target {
        check_cancel(cancel)?;
        let n = match file.read(&mut buf[pos..target]) {
            Ok(n) => n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e.into()),
        };
        if n == 0 {
            buf.truncate(pos);
            return Ok(true);
        }
        pos += n;
        // On Windows synchronous local files, reading exactly `sz < target` bytes into a
        // larger buffer proves EOF in one ReadFile syscall without a second EOF probe.
        #[cfg(windows)]
        if start == 0 && single_shot_size.is_some_and(|sz| sz > 0 && pos == sz && sz < target) {
            buf.truncate(pos);
            return Ok(true);
        }
        #[cfg(not(windows))]
        let _ = single_shot_size;
    }
    buf.truncate(pos);
    Ok(false)
}

pub(super) fn decode_utf16_lossy(
    src: &[u8],
    be: bool,
    pending_high: &mut Option<u16>,
    out: &mut Vec<u8>,
    eof: bool,
) -> Option<usize> {
    let even = src.len() & !1;
    let mut tmp = [0u8; 4];
    let replacement = char::REPLACEMENT_CHARACTER.encode_utf8(&mut tmp);
    let rep_bytes = replacement.as_bytes().to_vec();
    for pair in src[..even].chunks_exact(2) {
        let unit = if be {
            u16::from_be_bytes([pair[0], pair[1]])
        } else {
            u16::from_le_bytes([pair[0], pair[1]])
        };
        if let Some(high) = pending_high.take() {
            if (0xDC00..=0xDFFF).contains(&unit) {
                let code =
                    0x10000 + (((u32::from(high) - 0xD800) << 10) | (u32::from(unit) - 0xDC00));
                if let Some(ch) = char::from_u32(code) {
                    out.extend_from_slice(ch.encode_utf8(&mut tmp).as_bytes());
                } else {
                    out.extend_from_slice(&rep_bytes);
                }
                continue;
            }
            // Emit replacement for the unpaired high surrogate, then process `unit`.
            out.extend_from_slice(&rep_bytes);
        }
        if unit == 0 {
            return None;
        }
        if (0xD800..=0xDBFF).contains(&unit) {
            *pending_high = Some(unit);
        } else if (0xDC00..=0xDFFF).contains(&unit) {
            out.extend_from_slice(&rep_bytes);
        } else if let Some(ch) = char::from_u32(u32::from(unit)) {
            out.extend_from_slice(ch.encode_utf8(&mut tmp).as_bytes());
        } else {
            out.extend_from_slice(&rep_bytes);
        }
    }
    if eof {
        if pending_high.take().is_some() {
            out.extend_from_slice(&rep_bytes);
        }
        if even != src.len() {
            out.extend_from_slice(&rep_bytes);
            return Some(src.len());
        }
    }
    Some(even)
}

fn strip_eol(raw: &[u8]) -> &[u8] {
    raw.strip_suffix(b"\n")
        .map_or(raw, |s| s.strip_suffix(b"\r").unwrap_or(s))
}

fn push_before(
    before: &mut VecDeque<(usize, Vec<u8>)>,
    before_bytes: &mut usize,
    number: usize,
    line: &[u8],
    o: &ShellGrepOptions,
) -> Result<()> {
    if before.len() == o.before_context {
        *before_bytes -= before.pop_front().unwrap().1.len() + 24;
    }
    *before_bytes += line.len() + 24;
    ensure!(
        *before_bytes <= o.max_output_bytes.unwrap_or(usize::MAX),
        "Context exceeds output budget"
    );
    before.push_back((number, line.to_vec()));
    Ok(())
}

fn fast_skip_chunk(
    chunk: &[u8],
    number: &mut usize,
    before: &mut VecDeque<(usize, Vec<u8>)>,
    before_bytes: &mut usize,
    o: &ShellGrepOptions,
) -> Result<()> {
    if chunk.is_empty() || o.mode != "lines" {
        return Ok(());
    }
    let has_trailing_nl = chunk.ends_with(b"\n");
    let lines = memchr::memchr_iter(b'\n', chunk).count() + usize::from(!has_trailing_nl);
    let end_number = *number + lines;
    if o.before_context > 0 && lines > 0 {
        let keep = lines.min(o.before_context);
        let search_end = if has_trailing_nl {
            chunk.len() - 1
        } else {
            chunk.len()
        };
        let mut start = 0usize;
        let mut seen = 0usize;
        for pos in memchr::memrchr_iter(b'\n', &chunk[..search_end]) {
            seen += 1;
            if seen == keep {
                start = pos + 1;
                break;
            }
        }
        let mut cur_no = end_number - keep;
        let mut rest = &chunk[start..];
        while !rest.is_empty() {
            let end = memchr::memchr(b'\n', rest).map_or(rest.len(), |i| i + 1);
            let (raw_line, tail) = rest.split_at(end);
            cur_no += 1;
            push_before(before, before_bytes, cur_no, strip_eol(raw_line), o)?;
            rest = tail;
        }
    }
    *number = end_number;
    Ok(())
}

struct LineState<'a> {
    label: &'a str,
    o: &'a ShellGrepOptions,
    m: &'a Matcher<'a>,
    cancel: &'a AtomicBool,
    list: bool,
    per_file: usize,
    out: FileRows,
    before: VecDeque<(usize, Vec<u8>)>,
    number: usize,
    trailing: usize,
    before_bytes: usize,
}
impl LineState<'_> {
    fn on_line(&mut self, raw_line: &[u8]) -> Result<bool> {
        check_cancel(self.cancel)?;
        self.number += 1;
        let line = strip_eol(raw_line);
        let hit = self.out.count < self.per_file && self.m.matches(line) != self.o.invert_match;
        if hit {
            self.out.count += 1;
            if self.list && self.o.require_utf8 {
                std::str::from_utf8(line)?;
            }
        }
        if self.o.mode != "lines" {
            return Ok(self.out.count < self.per_file);
        }
        if hit {
            for (n, text) in self.before.drain(..) {
                self.out.push(self.label, n, &text, false, self.o)?;
            }
            self.before_bytes = 0;
            self.trailing = self.number.saturating_add(self.o.after_context);
        }
        if hit || self.number <= self.trailing {
            self.out.push(self.label, self.number, line, hit, self.o)?;
        } else if self.o.before_context > 0 {
            push_before(
                &mut self.before,
                &mut self.before_bytes,
                self.number,
                line,
                self.o,
            )?;
        }
        Ok(self.out.count < self.per_file || self.number < self.trailing)
    }
}

fn scan(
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

fn lossy_normalized(path: &Path) -> String {
    let s = path.to_string_lossy();
    if cfg!(windows) && s.contains('\\') {
        s.replace('\\', "/")
    } else {
        s.into_owned()
    }
}

struct WalkDir {
    rel: PathBuf,
    depth: usize,
    rules: Option<Rules>,
}

struct FusedGrep<'a> {
    root: &'a Path,
    opts: &'a ShellGrepOptions,
    matcher: &'a Matcher<'a>,
    includes: &'a Excludes,
    excludes: &'a Excludes,
    dir_excludes: &'a Excludes,
    manager: &'a WorkspaceManager,
    warm_plan: Option<trigram::QueryPlan>,
    inline_dirs: AtomicUsize,
    overflow: AtomicBool,
    total_bytes: AtomicUsize,
    matched_files: AtomicUsize,
    total_matches: AtomicUsize,
    used_index: AtomicBool,
    matched: Mutex<Vec<(String, FileRows)>>,
}

impl<'a> FusedGrep<'a> {
    fn accepts(&self, rel: &Path) -> bool {
        (self.opts.include_globs.is_empty() || self.includes.matches(rel))
            && !self.excludes.matches(rel)
    }

    fn record_hit(&self, label: String, non_unicode: bool, f: FileRows) -> Result<()> {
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

    fn scan_file(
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

    fn try_warm_subrepo(&self, dir_path: &Path, cancel: &AtomicBool) -> Result<bool> {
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

    fn visit_dir(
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

    fn walk_parallel(&self, dir: WalkDir, cancel: &AtomicBool) -> Result<()> {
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

    fn run(self, initial_rules: Option<Rules>, cancel: &AtomicBool) -> Result<ShellGrepResult> {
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

fn scan_bounded_batches(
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

fn assemble_result(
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
    let workspace = super::workspace::workspace_root(&root);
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fs::tests::Temp;

    #[test]
    fn bom_crlf_and_regex_anchors_match_in_buffered_and_streaming_files() {
        let t = Temp::new();
        let o = ShellGrepOptions {
            require_utf8: true,
            ..Default::default()
        };
        let run = AtomicBool::new(false);
        for size in [0, CHUNK_BYTES + 1, 3 * CHUNK_BYTES + 17] {
            let mut bytes = b"\xef\xbb\xbfneedle\r\nother\nneedle\r\na\rb\r\n".to_vec();
            bytes.resize(bytes.len().max(size), b'x');
            bytes.extend_from_slice(b"\nneedle");
            let path = t.write("sample", bytes);
            for pattern in ["^needle$", r"\Aneedle\z", "(?i-m:^NEEDLE$)"] {
                let m = Matcher::new(pattern, &o).unwrap();
                let r = scan(&path, "sample", None, &o, &m, &run).unwrap();
                assert_eq!(
                    r.rows
                        .iter()
                        .map(|r| (r.line_number, r.text.as_str()))
                        .collect::<Vec<_>>(),
                    [(1, "needle"), (3, "needle"), (6, "needle")]
                );
            }
            let m = Matcher::new(r"other\s+needle", &o).unwrap();
            assert_eq!(scan(&path, "sample", None, &o, &m, &run).unwrap().count, 0);
            let m = Matcher::new("^a.b$", &o).unwrap();
            assert_eq!(
                scan(&path, "sample", None, &o, &m, &run).unwrap().rows[0].line_number,
                4
            );
        }
    }

    #[test]
    fn utf16_le_and_be_bom_files_match_across_chunk_boundaries() {
        let t = Temp::new();
        let run = AtomicBool::new(false);
        let o = ShellGrepOptions {
            literal: true,
            require_utf8: true,
            ..Default::default()
        };
        let m = Matcher::new("needle😀", &o).unwrap();
        let mut text = String::from("head\r\n");
        for _ in 0..45_000 {
            text.push('a');
        }
        text.push_str("\r\nneedle😀\r\ntail\r\n");
        for (name, be) in [("le.txt", false), ("be.txt", true)] {
            let mut bytes = if be {
                vec![0xFE, 0xFF]
            } else {
                vec![0xFF, 0xFE]
            };
            for unit in text.encode_utf16() {
                bytes.extend_from_slice(&if be {
                    unit.to_be_bytes()
                } else {
                    unit.to_le_bytes()
                });
            }
            let path = t.write(name, bytes);
            let r = scan(&path, name, None, &o, &m, &run).unwrap();
            assert_eq!(r.count, 1);
            assert_eq!(r.rows[0].line_number, 3);
            assert_eq!(r.rows[0].text, "needle😀");
        }
    }

    #[test]
    fn before_context_survives_fast_skip_across_chunk_boundaries() {
        let t = Temp::new();
        let mut bytes = Vec::new();
        for i in 1..=5_000 {
            bytes.extend_from_slice(format!("filler line number {i:05}\n").as_bytes());
        }
        bytes.extend_from_slice(b"needle hit line\nafter line\n");
        let path = t.write("big.txt", bytes);
        let o = ShellGrepOptions {
            literal: true,
            before_context: 2,
            after_context: 1,
            ..Default::default()
        };
        let m = Matcher::new("needle hit", &o).unwrap();
        let r = scan(&path, "big.txt", None, &o, &m, &AtomicBool::new(false)).unwrap();
        assert_eq!(r.count, 1);
        assert_eq!(
            r.rows
                .iter()
                .map(|r| (r.line_number, r.is_match, r.text.as_str()))
                .collect::<Vec<_>>(),
            [
                (4999, false, "filler line number 04999"),
                (5000, false, "filler line number 05000"),
                (5001, true, "needle hit line"),
                (5002, false, "after line"),
            ]
        );
    }

    #[test]
    fn invalid_utf8_is_checked_only_when_a_line_is_emitted() {
        let t = Temp::new();
        t.write("unrelated", b"\xff\xfe\n");
        t.write("match", b"\xff\ncontext\nneedle\n");
        t.write("binary", b"needle\0");
        let manager = WorkspaceManager::new().unwrap();
        let run = AtomicBool::new(false);
        let mut o = ShellGrepOptions {
            literal: true,
            require_utf8: true,
            before_context: 1,
            ..Default::default()
        };
        let search = |o: &ShellGrepOptions| shell_grep(&manager, &t.0, "needle", o, &run);
        let r = search(&o).unwrap();
        assert_eq!(r.total_matches, 1);
        assert_eq!(
            r.rows
                .iter()
                .map(|r| (r.path.as_str(), r.text.as_str()))
                .collect::<Vec<_>>(),
            [("match", "context"), ("match", "needle")]
        );
        o.mode = "count".into();
        assert_eq!(
            search(&o)
                .unwrap()
                .rows
                .iter()
                .map(|r| r.count)
                .collect::<Vec<_>>(),
            [1, 0]
        );
        o.mode = "files_without_match".into();
        assert_eq!(search(&o).unwrap().rows[0].path, "unrelated");
        o.mode = "lines".into();
        o.before_context = 2;
        assert!(search(&o).is_err());
        t.write("match", b"needle\xff\n");
        assert!(search(&o).is_err());
    }

    #[test]
    fn files_with_matches_stops_at_the_first_matching_line() {
        let t = Temp::new();
        let run = AtomicBool::new(false);
        let mut o = ShellGrepOptions {
            mode: "files_with_matches".into(),
            require_utf8: true,
            after_context: 8,
            ..Default::default()
        };
        for large in [false, true] {
            let mut bytes = b"other\nneedle\nneedle\xff\nneedle\n".to_vec();
            if large {
                bytes.resize(3 * CHUNK_BYTES + 1, b'x');
            }
            let path = t.write("list", bytes);
            for literal in [false, true] {
                o.literal = literal;
                let m = Matcher::new("needle", &o).unwrap();
                let r = scan(&path, "list", None, &o, &m, &run).unwrap();
                assert_eq!((r.count, r.rows.len(), r.rows[0].count), (1, 1, 1));
            }
        }
        let path = t.write("list", b"needle\xff\nneedle\n");
        let m = Matcher::new("needle", &o).unwrap();
        assert!(scan(&path, "list", None, &o, &m, &run).is_err());
        o.max_per_file = Some(0);
        assert!(
            scan(&path, "list", None, &o, &m, &run)
                .unwrap()
                .rows
                .is_empty()
        );
    }

    #[test]
    fn recursive_grep_filters_context_per_file_inversion_and_wire_budget() {
        let t = Temp::new();
        t.write("a.ts", "before\nneedle\nlater\nother\nNEEDLE\n");
        t.write("b.ts", "nothing\n");
        t.write("skip/deep.ts", "needle");
        t.write("a.js", "needle");
        t.write(".hidden.ts", "needle");
        let manager = WorkspaceManager::new().unwrap();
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
        let query = |o: &ShellGrepOptions| shell_grep(&manager, &t.0, "needle", o, &run).unwrap();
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
        let o = ShellGrepOptions {
            respect_gitignore: true,
            ..Default::default()
        };
        let end = std::time::Instant::now() + std::time::Duration::from_secs(8);
        loop {
            let r = shell_grep(&manager, &t.0, "trigram", &o, &AtomicBool::new(false)).unwrap();
            assert_eq!(r.rows.len(), 1);
            assert_eq!(r.rows[0].path, "src/x");
            if r.indexed {
                break;
            }
            assert!(std::time::Instant::now() < end);
            std::thread::yield_now();
        }
    }

    #[test]
    fn fused_walk_reuses_warm_subrepo_index_under_non_git_parent() {
        let t = Temp::new();
        t.write("repo_a/.git/HEAD", "ref: refs/heads/main\n");
        t.write("repo_a/.gitignore", "ignored/\n");
        t.write("repo_a/src/hit.rs", "unique_marker_xyz\n");
        t.write("repo_a/ignored/nope.rs", "unique_marker_xyz\n");
        t.write("plain/other.rs", "unique_marker_xyz\n");
        let manager = WorkspaceManager::new().unwrap();
        let run = AtomicBool::new(false);
        let o = ShellGrepOptions {
            respect_gitignore: true,
            require_git: true,
            literal: true,
            ..Default::default()
        };
        // Warm repo_a first.
        let repo_a = t.0.join("repo_a");
        let end = std::time::Instant::now() + std::time::Duration::from_secs(8);
        loop {
            let r = shell_grep(&manager, &repo_a, "unique_marker_xyz", &o, &run).unwrap();
            assert_eq!(r.rows.len(), 1);
            if r.indexed {
                break;
            }
            assert!(std::time::Instant::now() < end);
            std::thread::yield_now();
        }
        // Now search the non-git parent: repo_a hits warm trigram index, plain walks cold!
        let parent = shell_grep(&manager, &t.0, "unique_marker_xyz", &o, &run).unwrap();
        assert!(parent.indexed);
        assert_eq!(
            parent
                .rows
                .iter()
                .map(|r| r.path.as_str())
                .collect::<Vec<_>>(),
            ["plain/other.rs", "repo_a/src/hit.rs"]
        );
    }

    #[test]
    fn max_depth_zero_and_gnu_grep_bom_and_utf16_warm_parity() {
        let t = Temp::new();
        t.write("root.txt", "\u{feff}needle\n");
        let mut utf16 = vec![0xFF, 0xFE];
        for u in "needle\n".encode_utf16() {
            utf16.extend_from_slice(&u.to_le_bytes());
        }
        // Append an unpaired low surrogate after the valid matching line.
        utf16.extend_from_slice(&0xDC00u16.to_le_bytes());
        t.write("utf16.txt", utf16);

        let manager = WorkspaceManager::new().unwrap();
        let run = AtomicBool::new(false);

        // 1. max_depth = 0 matches nothing inside a directory (rg parity).
        let zero = shell_grep(
            &manager,
            &t.0,
            "needle",
            &ShellGrepOptions {
                max_depth: Some(0),
                ..Default::default()
            },
            &run,
        )
        .unwrap();
        assert_eq!((zero.matched_files, zero.total_matches), (0, 0));

        // 2. GNU grep (decode_bom = false) does not strip UTF-8 BOM before ^needle$.
        let gnu = shell_grep(
            &manager,
            &t.0.join("root.txt"),
            "^needle$",
            &ShellGrepOptions {
                decode_bom: false,
                ..Default::default()
            },
            &run,
        )
        .unwrap();
        assert_eq!(gnu.total_matches, 0);

        // 3. UTF-16 file with trailing lone surrogate matches BOTH cold and warm (indexed).
        let rg_opts = ShellGrepOptions {
            respect_gitignore: true,
            ..Default::default()
        };
        let end = std::time::Instant::now() + std::time::Duration::from_secs(8);
        loop {
            let r = shell_grep(&manager, &t.0, "^needle$", &rg_opts, &run).unwrap();
            let paths: Vec<_> = r.rows.iter().map(|row| row.path.as_str()).collect();
            assert_eq!(paths, ["root.txt", "utf16.txt"]);
            if r.indexed {
                break;
            }
            assert!(std::time::Instant::now() < end);
            std::thread::yield_now();
        }
    }

    #[test]
    fn files_with_matches_limit_preserves_exact_totals() {
        let t = Temp::new();
        t.write(".git/info/exclude", "");
        for i in 0..40 {
            t.write(&format!("f{i:02}.txt"), "common_match_token\n");
        }
        let manager = WorkspaceManager::new().unwrap();
        let run = AtomicBool::new(false);
        let opts = ShellGrepOptions {
            respect_gitignore: true,
            literal: true,
            mode: "files_with_matches".into(),
            limit: Some(1),
            ..Default::default()
        };
        let end = std::time::Instant::now() + std::time::Duration::from_secs(8);
        loop {
            let r = shell_grep(&manager, &t.0, "common_match_token", &opts, &run).unwrap();
            assert_eq!(r.rows.len(), 1);
            assert!(!r.truncated);
            assert_eq!(r.matched_files, 40);
            assert_eq!(r.total_matches, 40);
            if r.indexed {
                break;
            }
            assert!(std::time::Instant::now() < end);
            std::thread::yield_now();
        }

        // files_without_match must not let empty-row matching files consume limit slots.
        let inv = Temp::new();
        inv.write("a_match.txt", "needle\n");
        inv.write("b_match.txt", "needle\n");
        inv.write("z_unmatched.txt", "nothing here\n");
        let inv_opts = ShellGrepOptions {
            literal: true,
            mode: "files_without_match".into(),
            limit: Some(1),
            ..Default::default()
        };
        let inv_res = shell_grep(&manager, &inv.0, "needle", &inv_opts, &run).unwrap();
        assert!(!inv_res.truncated);
        assert_eq!(inv_res.matched_files, 2);
        assert_eq!(inv_res.total_matches, 2);
        assert_eq!(
            inv_res
                .rows
                .iter()
                .map(|r| r.path.as_str())
                .collect::<Vec<_>>(),
            ["z_unmatched.txt"]
        );
    }
}
