// Head/tail retention follows OpenAI Codex b8dceb0d, Apache-2.0.
use std::collections::VecDeque;
use std::io::Write;

pub const MAX_BYTES: usize = 1024 * 1024;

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
    written: usize,
    tail: Vec<u8>,
    truncated: bool,
    closed: bool,
}

impl<W> Default for BoundedUtf8Log<W> {
    fn default() -> Self {
        Self::new(None, 0)
    }
}

impl<W> BoundedUtf8Log<W> {
    pub fn new(writer: Option<W>, max_bytes: usize) -> Self {
        Self {
            writer,
            max_bytes,
            written: 0,
            tail: Vec::new(),
            truncated: false,
            closed: false,
        }
    }

    #[cfg(test)]
    pub fn with_written(writer: Option<W>, max_bytes: usize, written: usize) -> Self {
        Self {
            written,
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
        self.truncated
    }

    pub fn mark_truncated(&mut self) {
        self.truncated = true;
    }
}

impl<W: Write> BoundedUtf8Log<W> {
    pub fn write_chunk(&mut self, chunk: &[u8]) -> std::io::Result<()> {
        if chunk.is_empty() || self.closed || self.writer.is_none() {
            return Ok(());
        }
        if self.truncated || self.written >= self.max_bytes {
            self.truncated = true;
            self.tail.clear();
            return Ok(());
        }
        let remaining = self.max_bytes - self.written;
        // Fast path: well below max_bytes with no pending UTF-8 tail.
        if self.tail.is_empty() && chunk.len() + 4 <= remaining {
            if let Some(writer) = &mut self.writer {
                if let Err(err) = writer.write_all(chunk) {
                    self.truncated = true;
                    self.written = self.max_bytes;
                    return Err(err);
                }
                self.written += chunk.len();
            }
            return Ok(());
        }
        // Near or crossing max_bytes: preserve UTF-8 codepoint boundaries across chunks.
        let mut combined = std::mem::take(&mut self.tail);
        combined.extend_from_slice(chunk);
        if combined.len() <= remaining {
            let complete = utf8_floor_boundary(&combined, combined.len());
            if complete > 0
                && let Some(writer) = &mut self.writer
            {
                if let Err(err) = writer.write_all(&combined[..complete]) {
                    self.truncated = true;
                    self.written = self.max_bytes;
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
            self.written = self.max_bytes;
            self.truncated = true;
            res?;
        }
        Ok(())
    }

    pub fn finish(&mut self) -> std::io::Result<()> {
        if self.closed {
            return Ok(());
        }
        self.closed = true;
        if self.tail.is_empty() || self.truncated {
            self.tail.clear();
            return Ok(());
        }
        let tail = std::mem::take(&mut self.tail);
        let available = self.max_bytes.saturating_sub(self.written);
        let take = tail.len().min(available);
        if take > 0
            && let Some(writer) = &mut self.writer
        {
            if let Err(err) = writer.write_all(&tail[..take]) {
                self.truncated = true;
                self.written = self.max_bytes;
                return Err(err);
            }
            self.written += take;
        }
        if take < tail.len() {
            self.truncated = true;
        }
        Ok(())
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
}

impl Output {
    pub fn new(fold_cr: bool) -> Self {
        Self {
            fold_cr,
            line_start: Some(0),
            ..Self::default()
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
                    // Forward the redraw if part of the line went out in an earlier poll.
                    if start < self.offset {
                        self.retain(b"\r");
                    }
                }
                Some(_) => self.retain(b"\r"),
            }
        }
        self.retain(bytes);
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
        self.last_byte = bytes[bytes.len() - 1];
    }

    fn retain(&mut self, bytes: &[u8]) {
        let fill = bytes.len().min(MAX_BYTES / 2 - self.head.len());
        self.head.extend_from_slice(&bytes[..fill]);
        let bytes = &bytes[fill..];
        let budget = MAX_BYTES - MAX_BYTES / 2;
        if bytes.len() >= budget {
            self.omitted_bytes += self.tail.len() + bytes.len() - budget;
            self.tail = bytes[bytes.len() - budget..].iter().copied().collect();
        } else {
            let excess = (self.tail.len() + bytes.len()).saturating_sub(budget);
            self.tail.drain(..excess);
            self.omitted_bytes += excess;
            self.tail.extend(bytes);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
}
