mod scan;
#[cfg(test)]
mod tests;

use super::tree::TreeQueryOptions;
use super::{check_cancel, default_true};
use anyhow::{Result, ensure};
use regex::bytes::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
use std::cell::RefCell;
use std::collections::VecDeque;
use std::fs;
use std::io::Read;
use std::sync::atomic::AtomicBool;

pub use scan::shell_grep;

pub(super) const CHUNK_BYTES: usize = 64 * 1024;
pub(super) const MAX_LINE_BYTES: usize = 16 * 1024 * 1024;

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
    // Default ripgrep treats only LF as the terminator, even on Windows.
    pub lf_only: bool,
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
            lf_only: false,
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
pub(super) enum Matcher<'a> {
    Fixed(Box<memchr::memmem::Finder<'a>>),
    Regex { line: Regex, buffer: Option<Regex> },
}
impl<'a> Matcher<'a> {
    pub(super) fn new(pattern: &'a str, o: &ShellGrepOptions) -> Result<Self> {
        if o.literal && !o.ignore_case && !o.word_regexp && !o.line_regexp {
            return Ok(Self::Fixed(Box::new(memchr::memmem::Finder::new(pattern))));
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
            // The prefilter must use the same terminator as the per-line matcher.
            // Let dot include CR as it does inside an isolated line; verify hits there.
            Some(
                builder
                    .multi_line(true)
                    .crlf(!o.lf_only)
                    .dot_matches_new_line(true)
                    .build()?,
            )
        };
        Ok(Self::Regex { line, buffer })
    }
    pub(super) fn matches(&self, line: &[u8]) -> bool {
        match self {
            Self::Fixed(f) => f.find(line).is_some(),
            Self::Regex { line: r, .. } => r.is_match(line),
        }
    }
    // Only a per-line match is definitive: a buffer match may span a line break.
    pub(super) fn fast_check(&self, data: &[u8], locate: bool) -> Option<usize> {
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
pub(super) struct FileRows {
    pub(super) rows: Vec<ShellGrepRow>,
    pub(super) bytes: usize,
    pub(super) count: usize,
    pub(super) truncated: bool,
}
impl FileRows {
    pub(super) fn push(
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

pub(super) struct ScanScratch {
    pub(super) raw: Vec<u8>,
    pub(super) decoded: Vec<u8>,
}
impl ScanScratch {
    pub(super) fn new() -> Self {
        Self {
            raw: Vec::with_capacity(CHUNK_BYTES),
            decoded: Vec::new(),
        }
    }
    pub(super) fn reset(&mut self) {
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
pub(super) enum TextEncoding {
    Raw,
    Utf16Le,
    Utf16Be,
}

pub(super) fn read_more(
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

pub(in crate::fs) fn decode_utf16_lossy(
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
    for &pair in src[..even].as_chunks::<2>().0 {
        let unit = if be {
            u16::from_be_bytes(pair)
        } else {
            u16::from_le_bytes(pair)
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

pub(super) fn strip_eol(raw: &[u8]) -> &[u8] {
    raw.strip_suffix(b"\n")
        .map_or(raw, |s| s.strip_suffix(b"\r").unwrap_or(s))
}

pub(super) fn push_before(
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

pub(super) fn fast_skip_chunk(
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

pub(super) struct LineState<'a> {
    pub(super) label: &'a str,
    pub(super) o: &'a ShellGrepOptions,
    pub(super) m: &'a Matcher<'a>,
    pub(super) cancel: &'a AtomicBool,
    pub(super) list: bool,
    pub(super) per_file: usize,
    pub(super) out: FileRows,
    pub(super) before: VecDeque<(usize, Vec<u8>)>,
    pub(super) number: usize,
    pub(super) trailing: usize,
    pub(super) before_bytes: usize,
}
impl LineState<'_> {
    pub(super) fn on_line(&mut self, raw_line: &[u8]) -> Result<bool> {
        check_cancel(self.cancel)?;
        self.number += 1;
        let line = strip_eol(raw_line);
        // Keep the terminal row free of CRLF even when the regex must see CR.
        let subject = if self.o.lf_only {
            raw_line.strip_suffix(b"\n").unwrap_or(raw_line)
        } else {
            line
        };
        let hit = self.out.count < self.per_file && self.m.matches(subject) != self.o.invert_match;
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
