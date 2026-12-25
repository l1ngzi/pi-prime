// Head/tail retention follows OpenAI Codex b8dceb0d, Apache-2.0.
use std::collections::VecDeque;
use std::io::Write;

pub const MAX_BYTES: usize = 1024 * 1024;

/// Both native bridges send standard padded Base64. Detect CPU support once.
pub fn encode_base64(bytes: &[u8]) -> String {
    use base64::Engine;
    #[cfg(any(
        target_arch = "x86_64",
        all(target_arch = "aarch64", target_feature = "neon")
    ))]
    {
        use base64::engine::{Simd, general_purpose::PAD};
        use std::sync::LazyLock;
        static ENCODER: LazyLock<Simd> = LazyLock::new(|| Simd::standard(PAD));
        ENCODER.encode(bytes)
    }
    #[cfg(not(any(
        target_arch = "x86_64",
        all(target_arch = "aarch64", target_feature = "neon")
    )))]
    {
        base64::engine::general_purpose::STANDARD.encode(bytes)
    }
}

pub fn utf8_floor_boundary(bytes: &[u8], limit: usize) -> usize {
    let limit = limit.min(bytes.len());
    if limit == 0 {
        return 0;
    }
    let mut lead = limit - 1;
    let floor = limit.saturating_sub(4);
    while lead > floor && (bytes[lead] & 0xC0) == 0x80 {
        lead -= 1;
    }
    let b = bytes[lead];
    let width = if b < 0x80 {
        1
    } else if (0xC2..=0xDF).contains(&b) {
        2
    } else if (0xE0..=0xEF).contains(&b) {
        3
    } else if (0xF0..=0xF4).contains(&b) {
        4
    } else {
        return limit;
    };
    if lead + width > limit { lead } else { limit }
}

pub struct BoundedUtf8Log<W> {
    writer: Option<W>,
    max_bytes: usize,
    prefix_limit: usize,
    tail_cap: usize,
    written: usize,
    total_bytes: u64,
    tail: Vec<u8>,
    overflow: VecDeque<u8>,
    prefix_full: bool,
    write_failed: bool,
    closed: bool,
}

impl<W> Default for BoundedUtf8Log<W> {
    fn default() -> Self {
        Self::new(None, 0)
    }
}

impl<W> BoundedUtf8Log<W> {
    pub fn new(writer: Option<W>, max_bytes: usize) -> Self {
        Self::with_tail_reserve(writer, max_bytes, 0)
    }

    pub fn with_tail_reserve(writer: Option<W>, max_bytes: usize, tail_reserve: usize) -> Self {
        let reserve = tail_reserve.min(max_bytes);
        Self {
            writer,
            max_bytes,
            prefix_limit: max_bytes - reserve,
            // The last UTF-8 code point may straddle the end of the prefix.
            tail_cap: if reserve > 0 { reserve + 3 } else { 0 },
            written: 0,
            total_bytes: 0,
            tail: Vec::new(),
            overflow: VecDeque::new(),
            prefix_full: false,
            write_failed: false,
            closed: false,
        }
    }

    #[cfg(test)]
    pub fn with_written(writer: Option<W>, max_bytes: usize, written: usize) -> Self {
        Self {
            written,
            total_bytes: written as u64,
            ..Self::new(writer, max_bytes)
        }
    }

    pub fn set_writer(&mut self, writer: W) {
        self.writer = Some(writer);
    }

    pub fn take_writer(&mut self) -> Option<W> {
        self.writer.take()
    }

    pub fn has_writer(&self) -> bool {
        self.writer.is_some()
    }

    pub fn truncated(&self) -> bool {
        self.write_failed
            || self.total_bytes > self.max_bytes as u64
            || (!self.closed && self.prefix_full)
    }

    pub fn mark_truncated(&mut self) {
        self.write_failed = true;
    }

    fn retain_overflow(&mut self, bytes: &[u8]) {
        if self.tail_cap == 0 {
            return;
        }
        let keep = &bytes[bytes.len().saturating_sub(self.tail_cap)..];
        let drop = (self.overflow.len() + keep.len()).saturating_sub(self.tail_cap);
        self.overflow.drain(..drop);
        self.overflow.extend(keep);
    }
}

impl<W: Write> BoundedUtf8Log<W> {
    pub fn write_chunk(&mut self, chunk: &[u8]) -> std::io::Result<()> {
        if chunk.is_empty() || self.closed || self.writer.is_none() {
            return Ok(());
        }
        self.total_bytes = self.total_bytes.saturating_add(chunk.len() as u64);
        if self.tail_cap > 0 && self.total_bytes >= self.prefix_limit.saturating_sub(4) as u64 {
            self.retain_overflow(chunk);
        }
        if self.write_failed || self.prefix_full || self.written >= self.prefix_limit {
            self.prefix_full = true;
            self.tail.clear();
            return Ok(());
        }
        let remaining = self.prefix_limit - self.written;
        // Fast path: well below prefix_limit with no pending UTF-8 tail.
        if self.tail.is_empty() && chunk.len() + 4 <= remaining {
            if let Some(writer) = &mut self.writer {
                if let Err(err) = writer.write_all(chunk) {
                    self.write_failed = true;
                    self.prefix_full = true;
                    self.overflow.clear();
                    return Err(err);
                }
                self.written += chunk.len();
            }
            return Ok(());
        }
        // Near or crossing prefix_limit: preserve UTF-8 codepoint boundaries across chunks.
        let mut combined = std::mem::take(&mut self.tail);
        combined.extend_from_slice(chunk);
        if combined.len() <= remaining {
            let complete = utf8_floor_boundary(&combined, combined.len());
            if complete > 0
                && let Some(writer) = &mut self.writer
            {
                if let Err(err) = writer.write_all(&combined[..complete]) {
                    self.write_failed = true;
                    self.prefix_full = true;
                    self.overflow.clear();
                    return Err(err);
                }
                self.written += complete;
            }
            self.tail.extend_from_slice(&combined[complete..]);
        } else {
            let cut = utf8_floor_boundary(&combined, remaining);
            let res = if cut > 0
                && let Some(writer) = &mut self.writer
            {
                writer.write_all(&combined[..cut])
            } else {
                Ok(())
            };
            self.prefix_full = true;
            if let Err(err) = res {
                self.write_failed = true;
                self.overflow.clear();
                return Err(err);
            }
            self.written += cut;
        }
        Ok(())
    }

    pub fn finish(&mut self) -> std::io::Result<()> {
        if self.closed {
            return Ok(());
        }
        self.closed = true;
        if self.write_failed {
            self.tail.clear();
            self.overflow.clear();
            return Ok(());
        }
        if self.prefix_full {
            self.tail.clear();
            if self.overflow.is_empty() {
                return Ok(());
            }
            let Some(writer) = &mut self.writer else {
                self.overflow.clear();
                return Ok(());
            };
            let remaining = self.max_bytes.saturating_sub(self.written);
            let missing = self.total_bytes.saturating_sub(self.written as u64);
            let tail = self.overflow.make_contiguous();
            if missing <= remaining as u64 && missing <= tail.len() as u64 {
                let slice = &tail[tail.len() - missing as usize..];
                if let Err(err) = writer.write_all(slice) {
                    self.write_failed = true;
                    self.overflow.clear();
                    return Err(err);
                }
                self.written += slice.len();
                self.overflow.clear();
                return Ok(());
            }
            let marker = b"\n... terminal log truncated ...\n";
            if remaining >= marker.len() {
                let mut start = tail
                    .len()
                    .saturating_sub(remaining.saturating_sub(marker.len()));
                while start < tail.len() && tail[start] & 0xc0 == 0x80 {
                    start += 1;
                }
                if let Err(err) = writer
                    .write_all(marker)
                    .and_then(|()| writer.write_all(&tail[start..]))
                {
                    self.write_failed = true;
                    self.overflow.clear();
                    return Err(err);
                }
                self.written += marker.len() + (tail.len() - start);
            }
            self.overflow.clear();
            return Ok(());
        }
        if self.tail.is_empty() {
            return Ok(());
        }
        let tail = std::mem::take(&mut self.tail);
        let available = self.prefix_limit.saturating_sub(self.written);
        let take = tail.len().min(available);
        if take > 0
            && let Some(writer) = &mut self.writer
        {
            if let Err(err) = writer.write_all(&tail[..take]) {
                self.write_failed = true;
                return Err(err);
            }
            self.written += take;
        }
        if take < tail.len() {
            self.prefix_full = true;
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Default, PartialEq, Eq)]
enum OscState {
    #[default]
    Normal,
    Esc,
    C2,
    InOsc,
    InOscEsc,
    InOscC2,
}

impl OscState {
    fn step(&mut self, byte: u8) {
        *self = match (*self, byte) {
            (Self::Normal, 0x1b) => Self::Esc,
            (Self::Normal, 0xc2) => Self::C2,
            (Self::Normal, _) => Self::Normal,
            (Self::Esc, b']') => Self::InOsc,
            (Self::Esc, 0x1b) => Self::Esc,
            (Self::Esc, 0xc2) => Self::C2,
            (Self::Esc, _) => Self::Normal,
            (Self::C2, 0x9d) => Self::InOsc,
            (Self::C2, 0x1b) => Self::Esc,
            (Self::C2, 0xc2) => Self::C2,
            (Self::C2, _) => Self::Normal,
            (Self::InOsc, 0x07) => Self::Normal,
            (Self::InOsc, 0x1b) => Self::InOscEsc,
            (Self::InOsc, 0xc2) => Self::InOscC2,
            (Self::InOsc, _) => Self::InOsc,
            (Self::InOscEsc, b'\\') => Self::Normal,
            (Self::InOscEsc, b']') => Self::InOsc,
            (Self::InOscEsc, 0x1b) => Self::Esc,
            (Self::InOscEsc, 0xc2) => Self::C2,
            (Self::InOscEsc, _) => Self::Normal,
            (Self::InOscC2, 0x9c | 0x07) => Self::Normal,
            (Self::InOscC2, 0x1b) => Self::InOscEsc,
            (Self::InOscC2, 0xc2) => Self::InOscC2,
            (Self::InOscC2, _) => Self::InOsc,
        };
    }

    fn advance(&mut self, bytes: &[u8]) {
        for &byte in bytes {
            self.step(byte);
        }
    }
}

#[derive(Default)]
pub struct Output {
    pub head: Vec<u8>,
    pub tail: VecDeque<u8>,
    pub omitted_bytes: usize,
    pub original_bytes: usize,
    fold_cr: bool,
    offset: usize,
    line_start: Option<usize>,
    last_byte: u8,
    tail_start_osc: OscState,
    end_osc: OscState,
}

impl Output {
    pub fn new(fold_cr: bool) -> Self {
        Self {
            fold_cr,
            line_start: Some(0),
            ..Self::default()
        }
    }

    /// Pending OSC opener to restore on `tail` when mid-stream truncation omitted bytes.
    pub fn tail_osc(&self) -> Option<&'static str> {
        if self.omitted_bytes == 0 {
            return None;
        }
        match (self.tail_start_osc, self.tail.front().copied()) {
            (OscState::InOscC2, Some(0x9c)) => None,
            (OscState::InOsc | OscState::InOscC2, _) => Some("\x1b]"),
            (OscState::InOscEsc, Some(b'\\')) => Some("\x1b]\x1b"),
            (OscState::InOscEsc | OscState::Esc, Some(b']' | b'[')) => Some("\x1b"),
            (OscState::C2, Some(0x9d)) => Some("\x1b]"),
            (OscState::C2, Some(0x9b)) => Some("\u{9b}"),
            _ => None,
        }
    }

    fn position(&self) -> usize {
        self.offset + self.head.len() + self.omitted_bytes + self.tail.len()
    }

    pub fn take(&mut self) -> Self {
        let next = Self {
            offset: self.position(),
            line_start: self.line_start,
            last_byte: self.last_byte,
            fold_cr: self.fold_cr,
            tail_start_osc: self.end_osc,
            end_osc: self.end_osc,
            ..Self::default()
        };
        std::mem::replace(self, next)
    }

    pub fn push(&mut self, bytes: &[u8]) {
        self.original_bytes += bytes.len();
        if !self.fold_cr {
            self.retain(bytes);
            return;
        }
        let mut start = 0;
        for (i, &byte) in bytes.iter().enumerate() {
            if byte == b'\r' && bytes.get(i + 1) != Some(&b'\n') {
                self.append_run(&bytes[start..i]);
                if self.line_start.is_none() {
                    self.retain(b"\r");
                }
                self.last_byte = b'\r';
                start = i + 1;
            }
        }
        self.append_run(&bytes[start..]);
    }

    pub fn finish(&mut self) {
        // A foldable CR waits for the next byte to distinguish a redraw from CRLF.
        if self.fold_cr && self.last_byte == b'\r' && self.line_start.is_some() {
            self.retain(b"\r");
            self.last_byte = 0;
        }
    }

    fn append_run(&mut self, bytes: &[u8]) {
        let Some(&first) = bytes.first() else { return };
        if self.last_byte == b'\r' {
            let text = first == b'\t'
                || (first >= b' '
                    && first != 0x7f
                    && !matches!(bytes, [0xc2] | [0xc2, 0x80..=0x9f, ..]));
            match self.line_start {
                None => self.line_start = Some(self.position()),
                Some(start) if text => {
                    let end = start.saturating_sub(self.offset);
                    self.head.truncate(end);
                    let rest = end - self.head.len();
                    self.omitted_bytes = self.omitted_bytes.min(rest);
                    self.tail.truncate(rest - self.omitted_bytes);
                    self.end_osc = OscState::Normal;
                    if self.tail.is_empty() {
                        self.tail_start_osc = OscState::Normal;
                    }
                    // Forward the redraw if part of the line went out in an earlier poll.
                    if start < self.offset {
                        self.retain(b"\r");
                    }
                }
                Some(_) => self.retain(b"\r"),
            }
        }
        self.retain(bytes);
        if self.end_osc != OscState::Normal {
            self.line_start = None;
        } else {
            for (i, &b) in bytes.iter().enumerate().rev() {
                if b == b'\n' {
                    self.line_start = Some(self.position() - (bytes.len() - i - 1));
                    break;
                }
                let previous = if i == 0 { self.last_byte } else { bytes[i - 1] };
                if matches!(b, 7 | 0x1b) || (previous == 0xc2 && (0x80..=0x9f).contains(&b)) {
                    self.line_start = None;
                    break;
                }
            }
        }
        self.last_byte = bytes[bytes.len() - 1];
    }

    fn retain(&mut self, bytes: &[u8]) {
        self.end_osc.advance(bytes);
        let fill = if self.omitted_bytes == 0 {
            bytes.len().min(MAX_BYTES / 2 - self.head.len())
        } else {
            0
        };
        if fill > 0 {
            self.head.extend_from_slice(&bytes[..fill]);
            self.tail_start_osc.advance(&bytes[..fill]);
        }
        let bytes = &bytes[fill..];
        let budget = MAX_BYTES - MAX_BYTES / 2;
        if bytes.len() >= budget {
            for &byte in &self.tail {
                self.tail_start_osc.step(byte);
            }
            let skip = bytes.len() - budget;
            self.tail_start_osc.advance(&bytes[..skip]);
            self.omitted_bytes += self.tail.len() + skip;
            self.tail = bytes[skip..].iter().copied().collect();
        } else {
            let excess = (self.tail.len() + bytes.len()).saturating_sub(budget);
            for byte in self.tail.drain(..excess) {
                self.tail_start_osc.step(byte);
            }
            self.omitted_bytes += excess;
            self.tail.extend(bytes);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn archived_tail_preserves_utf8_and_only_marks_actual_gaps() {
        for count in [1, 4, 15, 16, 17, 150] {
            let data = format!("{}END", "中🙂".repeat(count));
            let limit = 115;
            for step in [1, 7, data.len()] {
                let mut log = BoundedUtf8Log::with_tail_reserve(Some(Vec::new()), limit, 90);
                for chunk in data.as_bytes().chunks(step) {
                    log.write_chunk(chunk).unwrap();
                }
                for _ in 0..2 {
                    log.finish().unwrap();
                }
                let kept = String::from_utf8(log.take_writer().unwrap()).unwrap();
                assert!(kept.len() <= limit);
                assert!(kept.ends_with("END"));
                assert_eq!(log.truncated(), data.len() > limit);
                if log.truncated() {
                    assert!(kept.starts_with("中🙂"));
                    assert!(kept.contains("terminal log truncated"));
                } else {
                    assert_eq!(kept, data);
                }
            }
        }
    }

    #[test]
    fn bridge_encoding_agrees_with_padded_base64_across_block_boundaries() {
        use base64::{Engine, engine::general_purpose::STANDARD};
        let bytes: Vec<u8> = (0..=255).cycle().take(MAX_BYTES / 2 + 1).collect();
        for len in (0..=256).chain([4095, 4096, 4097, MAX_BYTES / 2]) {
            let input = &bytes[1..][..len];
            assert_eq!(encode_base64(input), STANDARD.encode(input), "{len} bytes");
        }
    }

    #[test]
    fn pipe_redraws_fold_before_truncation() {
        let mut raw = b"\rDownloading 1000/2000 [50%]".repeat(40_000);
        raw.extend_from_slice(b"\rDownloading 2000/2000 [100%]\nDONE\n");
        assert!(raw.len() > MAX_BYTES);
        let mut output = Output::new(true);
        for chunk in raw.chunks(8192) {
            output.push(chunk);
        }
        assert_eq!(output.head, b"Downloading 2000/2000 [100%]\nDONE\n");
        assert!(output.tail.is_empty());
        assert_eq!(output.omitted_bytes, 0);
        assert_eq!(output.original_bytes, raw.len());
    }

    #[test]
    fn polls_preserve_split_crlf_and_forward_redraws() {
        let mut output = Output::new(true);
        output.push(b"first\r");
        assert_eq!(output.take().head, b"first");
        output.push(b"\npart");
        assert_eq!(output.take().head, b"\r\npart");
        output.push(b"ial\rnew\rlatest");
        let last = output.take();
        assert_eq!(last.head, b"\rlatest");
        assert_eq!(last.original_bytes, b"ial\rnew\rlatest".len());
    }

    #[test]
    fn giant_pipe_lines_stay_bounded_and_tty_redraws_stay_raw() {
        let mut pipe = Output::new(true);
        let chunk = [b'x'; 8192];
        for _ in 0..(2 * MAX_BYTES / chunk.len()) {
            pipe.push(&chunk);
            assert!(pipe.head.len() + pipe.tail.len() <= MAX_BYTES);
        }
        assert_eq!(pipe.omitted_bytes, MAX_BYTES);
        assert_eq!(pipe.original_bytes, 2 * MAX_BYTES);

        let mut tty = Output::new(false);
        let raw = b"\x1b[Hfirst\r\nsecond\x1b[3;1Hold\rnew\r";
        tty.push(raw);
        assert_eq!(tty.take().head, raw);
    }

    #[test]
    fn omitted_osc_state_tracks_whether_tail_resumes_inside_osc() {
        // Case 1: OSC opens in head and terminates inside tail.
        let mut inside = Output::new(false);
        inside.push(b"HEAD\x1b]0;");
        inside.push(&vec![b'h'; MAX_BYTES]);
        inside.push(b"\x07TAIL");
        let taken = inside.take();
        assert!(taken.omitted_bytes > 0);
        assert_eq!(taken.tail_osc(), Some("\x1b]"));

        // Case 2: OSC opens in head and terminates inside the omitted gap.
        let mut closed = Output::new(false);
        closed.push(b"HEAD\x1b]0;");
        closed.push(&vec![b'h'; MAX_BYTES / 2 + 16]);
        closed.push(b"\x07");
        closed.push(&vec![b'v'; MAX_BYTES / 2 + 16]);
        let taken = closed.take();
        assert!(taken.omitted_bytes > 0);
        assert_eq!(taken.tail_osc(), None);

        // Case 3: OSC terminates on ST (\x1b\\) split right across the omit/tail boundary.
        let mut split_st = Output::new(false);
        split_st.push(b"HEAD\x1b]0;");
        split_st.push(&vec![b'h'; MAX_BYTES / 2]);
        split_st.push(b"\x1b");
        let mut tail = vec![b'\\'];
        tail.extend_from_slice(&vec![b'x'; MAX_BYTES / 2 - 1]);
        split_st.push(&tail);
        let taken = split_st.take();
        assert!(taken.omitted_bytes > 0);
        assert_eq!(taken.tail_osc(), Some("\x1b]\x1b"));

        // Case 4: Multiline OSC 52 keeps InOsc across newlines through the omitted gap.
        let mut multiline = Output::new(true);
        multiline.push(&vec![b'X'; MAX_BYTES / 2]);
        multiline.push(b"\x1b]52;c;");
        let chunk = format!("{}\n", "B".repeat(76));
        for _ in 0..8000 {
            multiline.push(chunk.as_bytes());
        }
        multiline.push(b"\x07END");
        let taken = multiline.take();
        assert!(taken.omitted_bytes > 0);
        assert_eq!(taken.tail_osc(), Some("\x1b]"));

        // Case 5: Unterminated OSC aborted by CSI color reset exits InOsc so tail diagnostics stay visible.
        let mut aborted = Output::new(true);
        aborted.push(&vec![b'X'; MAX_BYTES / 2]);
        aborted.push(b"\x1b]0;title\x1b[0m");
        aborted.push(&vec![b'B'; MAX_BYTES / 2 + 64]);
        aborted.push(b"ERROR");
        let taken = aborted.take();
        assert!(taken.omitted_bytes > 0);
        assert_eq!(taken.tail_osc(), None);

        // Case 6: CSI opener (\x1b[) split right across the omit/tail boundary after an aborted OSC.
        let mut split_csi = Output::new(false);
        split_csi.push(b"HEAD\x1b]0;");
        split_csi.push(&vec![b'h'; MAX_BYTES / 2]);
        split_csi.push(b"\x1b");
        let mut csi_tail = b"[0mOK".to_vec();
        csi_tail.extend_from_slice(&vec![b'x'; MAX_BYTES / 2 - csi_tail.len()]);
        split_csi.push(&csi_tail);
        let taken = split_csi.take();
        assert!(taken.omitted_bytes > 0);
        assert_eq!(taken.tail_osc(), Some("\x1b"));
    }
}
