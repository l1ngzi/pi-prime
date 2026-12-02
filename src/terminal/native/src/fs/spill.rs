use anyhow::Result;
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use std::fs::{File, OpenOptions};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct SpillOptions {
    pub log_path: PathBuf,
    pub max_output_bytes: usize,
    pub max_log_bytes: usize,
    #[serde(default)]
    pub prefix: String,
    #[serde(default)]
    pub empty_rel: String,
    #[serde(default)]
    pub use_root_prefix: bool,
    #[serde(default)]
    pub use_root_basename: bool,
    pub sep: String,
    #[serde(default)]
    pub dir_suffix: String,
    pub eol: String,
}

#[derive(Default, Debug, Serialize, Deserialize)]
pub struct SpillResult {
    pub head_b64: String,
    pub tail_b64: String,
    pub omitted_bytes: u64,
    pub total_bytes: u64,
    pub log_written: bool,
    pub log_truncated: bool,
}

pub(super) struct SpillFormatter {
    prefix: String,
    empty_rel: String,
    sep: String,
    dir_suffix: String,
    eol: String,
}

impl SpillFormatter {
    pub fn new(root: &Path, opts: &SpillOptions) -> Self {
        let mut root_text = root.to_string_lossy().into_owned();
        if root.parent().is_some() {
            #[cfg(windows)]
            while root_text.ends_with('/') || root_text.ends_with('\\') {
                root_text.pop();
            }
            #[cfg(not(windows))]
            while root_text.ends_with('/') {
                root_text.pop();
            }
        }
        let prefix = if opts.use_root_prefix {
            if root_text.ends_with(&opts.sep) {
                root_text.clone()
            } else {
                format!("{root_text}{}", opts.sep)
            }
        } else if opts.use_root_basename {
            String::new()
        } else {
            opts.prefix.clone()
        };
        let empty_rel = if opts.use_root_prefix {
            root_text
        } else if opts.use_root_basename {
            root.file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or(root_text)
        } else {
            opts.empty_rel.clone()
        };
        Self {
            prefix,
            empty_rel,
            sep: opts.sep.clone(),
            dir_suffix: opts.dir_suffix.clone(),
            eol: opts.eol.clone(),
        }
    }

    pub fn push_entry(&self, rel_path: &str, is_dir: bool, dst: &mut Vec<u8>) {
        if rel_path.is_empty() {
            dst.extend_from_slice(self.empty_rel.as_bytes());
        } else {
            dst.extend_from_slice(self.prefix.as_bytes());
            if self.sep == "/" {
                dst.extend_from_slice(rel_path.as_bytes());
            } else {
                let mut rest = rel_path.as_bytes();
                let sep = self.sep.as_bytes();
                while let Some(slash) = memchr::memchr(b'/', rest) {
                    dst.extend_from_slice(&rest[..slash]);
                    dst.extend_from_slice(sep);
                    rest = &rest[slash + 1..];
                }
                dst.extend_from_slice(rest);
            }
        }
        if is_dir && !self.dir_suffix.is_empty() {
            dst.extend_from_slice(self.dir_suffix.as_bytes());
        }
        dst.extend_from_slice(self.eol.as_bytes());
    }
}

fn utf8_floor_boundary(bytes: &[u8], limit: usize) -> usize {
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

pub(super) struct SpillSink {
    log_path: PathBuf,
    max_output_bytes: usize,
    max_log_bytes: usize,
    head_budget: usize,
    tail_budget: usize,
    head: Vec<u8>,
    tail: Vec<u8>,
    tail_pos: usize,
    tail_full: bool,
    omitted_bytes: u64,
    total_bytes: u64,
    log: Option<BufWriter<File>>,
    log_written: bool,
    log_bytes: usize,
    log_tail: Vec<u8>,
    log_truncated: bool,
    committed: bool,
}

impl Drop for SpillSink {
    fn drop(&mut self) {
        if self.log_written && !self.committed {
            self.log.take();
            let _ = std::fs::remove_file(&self.log_path);
        }
    }
}

impl SpillSink {
    pub fn new(opts: &SpillOptions) -> Self {
        let head_budget = opts.max_output_bytes / 2;
        let tail_budget = opts.max_output_bytes - head_budget;
        Self {
            log_path: opts.log_path.clone(),
            max_output_bytes: opts.max_output_bytes,
            max_log_bytes: opts.max_log_bytes,
            head_budget,
            tail_budget,
            head: Vec::new(),
            tail: Vec::new(),
            tail_pos: 0,
            tail_full: false,
            omitted_bytes: 0,
            total_bytes: 0,
            log: None,
            log_written: false,
            log_bytes: 0,
            log_tail: Vec::new(),
            log_truncated: false,
            committed: false,
        }
    }

    fn tail_slices(&self) -> (&[u8], &[u8]) {
        if !self.tail_full || self.tail_pos == 0 {
            (&self.tail, &[])
        } else {
            (&self.tail[self.tail_pos..], &self.tail[..self.tail_pos])
        }
    }

    fn open_log(&self) -> std::io::Result<BufWriter<File>> {
        let mut open = OpenOptions::new();
        open.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            open.mode(0o600);
        }
        Ok(BufWriter::with_capacity(
            64 * 1024,
            open.open(&self.log_path)?,
        ))
    }

    fn write_log_chunk(&mut self, chunk: &[u8]) {
        if chunk.is_empty() || self.log.is_none() {
            return;
        }
        if self.log_truncated || self.log_bytes >= self.max_log_bytes {
            self.log_truncated = true;
            self.log_tail.clear();
            return;
        }
        let remaining = self.max_log_bytes - self.log_bytes;
        // Fast path: well below max_log_bytes with no pending UTF-8 tail.
        if self.log_tail.is_empty() && chunk.len() + 4 <= remaining {
            if let Some(writer) = self.log.as_mut() {
                if writer.write_all(chunk).is_ok() {
                    self.log_bytes += chunk.len();
                } else {
                    self.log_truncated = true;
                    self.log = None;
                }
            }
            return;
        }
        // Near or crossing max_log_bytes: preserve UTF-8 codepoint boundaries across chunks.
        let mut combined = std::mem::take(&mut self.log_tail);
        combined.extend_from_slice(chunk);
        if combined.len() <= remaining {
            let complete = utf8_floor_boundary(&combined, combined.len());
            if complete > 0
                && let Some(writer) = self.log.as_mut()
            {
                if writer.write_all(&combined[..complete]).is_ok() {
                    self.log_bytes += complete;
                } else {
                    self.log_truncated = true;
                    self.log = None;
                    return;
                }
            }
            self.log_tail.extend_from_slice(&combined[complete..]);
        } else {
            let cut = utf8_floor_boundary(&combined, remaining);
            if cut > 0
                && let Some(writer) = self.log.as_mut()
            {
                if writer.write_all(&combined[..cut]).is_ok() {
                    self.log_bytes += cut;
                } else {
                    self.log = None;
                }
            }
            self.log_truncated = true;
        }
    }

    pub fn write_bytes(&mut self, mut bytes: &[u8]) -> Result<()> {
        if bytes.is_empty() {
            return Ok(());
        }
        if !self.log_written
            && self.total_bytes.saturating_add(bytes.len() as u64) > self.max_output_bytes as u64
        {
            let writer = self.open_log()?;
            self.log = Some(writer);
            self.log_written = true;
            // Flush all previously buffered bytes (still intact in head + tail) before appending `bytes`.
            let head = std::mem::take(&mut self.head);
            self.write_log_chunk(&head);
            self.head = head;
            let (t1, t2) = self.tail_slices();
            let t1_len = t1.len();
            let t2_len = t2.len();
            if t1_len > 0 || t2_len > 0 {
                let mut prior_tail = Vec::with_capacity(t1_len + t2_len);
                prior_tail.extend_from_slice(t1);
                prior_tail.extend_from_slice(t2);
                self.write_log_chunk(&prior_tail);
            }
            self.write_log_chunk(bytes);
        } else if self.log_written {
            self.write_log_chunk(bytes);
        }

        self.total_bytes = self.total_bytes.saturating_add(bytes.len() as u64);

        let fill = bytes
            .len()
            .min(self.head_budget.saturating_sub(self.head.len()));
        if fill > 0 {
            self.head.extend_from_slice(&bytes[..fill]);
            bytes = &bytes[fill..];
        }
        if bytes.is_empty() {
            return Ok(());
        }
        if self.tail_budget == 0 {
            self.omitted_bytes = self.omitted_bytes.saturating_add(bytes.len() as u64);
            return Ok(());
        }
        if bytes.len() >= self.tail_budget {
            let cur_len = if self.tail_full {
                self.tail_budget
            } else {
                self.tail.len()
            };
            self.omitted_bytes = self
                .omitted_bytes
                .saturating_add((cur_len + bytes.len() - self.tail_budget) as u64);
            self.tail.clear();
            self.tail
                .extend_from_slice(&bytes[bytes.len() - self.tail_budget..]);
            self.tail_pos = 0;
            self.tail_full = true;
        } else if !self.tail_full {
            let space = self.tail_budget - self.tail.len();
            if bytes.len() <= space {
                self.tail.extend_from_slice(bytes);
                if self.tail.len() == self.tail_budget {
                    self.tail_full = true;
                    self.tail_pos = 0;
                }
            } else {
                self.tail.extend_from_slice(&bytes[..space]);
                self.tail_full = true;
                self.tail_pos = 0;
                let rem = &bytes[space..];
                self.omitted_bytes = self.omitted_bytes.saturating_add(rem.len() as u64);
                self.tail[..rem.len()].copy_from_slice(rem);
                self.tail_pos = rem.len() % self.tail_budget;
            }
        } else {
            self.omitted_bytes = self.omitted_bytes.saturating_add(bytes.len() as u64);
            let first = bytes.len().min(self.tail_budget - self.tail_pos);
            self.tail[self.tail_pos..self.tail_pos + first].copy_from_slice(&bytes[..first]);
            let second = bytes.len() - first;
            if second > 0 {
                self.tail[..second].copy_from_slice(&bytes[first..]);
            }
            self.tail_pos = (self.tail_pos + bytes.len()) % self.tail_budget;
        }
        Ok(())
    }

    pub fn finish(mut self) -> Result<SpillResult> {
        if !self.log_tail.is_empty() && !self.log_truncated {
            let tail = std::mem::take(&mut self.log_tail);
            let available = self.max_log_bytes.saturating_sub(self.log_bytes);
            let take = tail.len().min(available);
            if take > 0
                && let Some(writer) = self.log.as_mut()
            {
                if writer.write_all(&tail[..take]).is_ok() {
                    self.log_bytes += take;
                } else {
                    self.log_truncated = true;
                    self.log = None;
                }
            }
            if take < tail.len() {
                self.log_truncated = true;
            }
        }
        if let Some(mut writer) = self.log.take()
            && writer.flush().is_err()
        {
            self.log_truncated = true;
        }
        let (t1, t2) = self.tail_slices();
        let tail_b64 = if t2.is_empty() {
            STANDARD.encode(t1)
        } else {
            let mut joined = Vec::with_capacity(t1.len() + t2.len());
            joined.extend_from_slice(t1);
            joined.extend_from_slice(t2);
            STANDARD.encode(&joined)
        };
        self.committed = true;
        Ok(SpillResult {
            head_b64: STANDARD.encode(&self.head),
            tail_b64,
            omitted_bytes: self.omitted_bytes,
            total_bytes: self.total_bytes,
            log_written: self.log_written,
            log_truncated: self.log_truncated,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fs::tests::Temp;

    fn opts(log_path: PathBuf, max_output_bytes: usize, max_log_bytes: usize) -> SpillOptions {
        SpillOptions {
            log_path,
            max_output_bytes,
            max_log_bytes,
            prefix: String::new(),
            empty_rel: String::new(),
            use_root_prefix: false,
            use_root_basename: false,
            sep: "/".into(),
            dir_suffix: String::new(),
            eol: "\n".into(),
        }
    }

    #[test]
    fn non_truncated_writes_no_log_file_and_preserves_exact_bytes() {
        let t = Temp::new();
        let log = t.0.join("out.log");
        let mut sink = SpillSink::new(&opts(log.clone(), 10, 100));
        sink.write_bytes(b"abc").unwrap();
        sink.write_bytes(b"defgh").unwrap();
        sink.write_bytes(b"ij").unwrap();
        let r = sink.finish().unwrap();
        assert!(!log.exists());
        assert!(!r.log_written);
        assert!(!r.log_truncated);
        assert_eq!(r.omitted_bytes, 0);
        assert_eq!(r.total_bytes, 10);
        assert_eq!(STANDARD.decode(&r.head_b64).unwrap(), b"abcde");
        assert_eq!(STANDARD.decode(&r.tail_b64).unwrap(), b"fghij");
    }

    #[test]
    fn truncated_spills_full_log_with_cap_and_exact_ring_tail() {
        let t = Temp::new();
        let log = t.0.join("spill.log");
        let mut sink = SpillSink::new(&opts(log.clone(), 10, 20));
        sink.write_bytes(b"0123456").unwrap();
        sink.write_bytes(b"789ab").unwrap(); // crosses 10 -> creates log
        sink.write_bytes(b"cdef").unwrap(); // wraps ring buffer
        sink.write_bytes(b"ghijklmno").unwrap(); // crosses 20 -> log_truncated
        let r = sink.finish().unwrap();
        assert!(r.log_written);
        assert!(r.log_truncated);
        assert_eq!(r.total_bytes, 25);
        assert_eq!(r.omitted_bytes, 15);
        assert_eq!(STANDARD.decode(&r.head_b64).unwrap(), b"01234");
        assert_eq!(STANDARD.decode(&r.tail_b64).unwrap(), b"klmno");
        assert_eq!(std::fs::read(&log).unwrap(), b"0123456789abcdefghij");
    }

    #[test]
    fn zero_output_budget_spills_immediately() {
        let t = Temp::new();
        let log = t.0.join("zero.log");
        let mut sink = SpillSink::new(&opts(log.clone(), 0, 100));
        sink.write_bytes(b"hello\n").unwrap();
        let r = sink.finish().unwrap();
        assert!(r.log_written);
        assert!(!r.log_truncated);
        assert_eq!(r.total_bytes, 6);
        assert_eq!(r.omitted_bytes, 6);
        assert!(STANDARD.decode(&r.head_b64).unwrap().is_empty());
        assert!(STANDARD.decode(&r.tail_b64).unwrap().is_empty());
        assert_eq!(std::fs::read(&log).unwrap(), b"hello\n");
    }

    #[test]
    fn spill_log_truncation_preserves_utf8_boundaries() {
        let t = Temp::new();
        // "🚀中a\n" is 9 bytes: 4-byte emoji + 3-byte CJK + 2 ASCII bytes.
        let unit = "🚀中a\n";
        assert_eq!(unit.len(), 9);
        for cap in [9usize, 10, 11, 12, 13, 14, 15, 16, 17] {
            let log = t.0.join(format!("utf8-{cap}.log"));
            let mut sink = SpillSink::new(&opts(log.clone(), 4, cap));
            // Also split an emoji across write_bytes calls near the cap.
            sink.write_bytes(unit.as_bytes()).unwrap();
            sink.write_bytes(&unit.as_bytes()[..2]).unwrap();
            sink.write_bytes(&unit.as_bytes()[2..]).unwrap();
            let r = sink.finish().unwrap();
            assert!(r.log_written);
            assert!(r.log_truncated);
            let raw = std::fs::read(&log).unwrap();
            assert!(raw.len() <= cap, "cap={cap}, len={}", raw.len());
            let decoded =
                std::str::from_utf8(&raw).expect("truncated spill log must stay valid UTF-8");
            assert!(decoded.starts_with(unit));
        }
    }
}
