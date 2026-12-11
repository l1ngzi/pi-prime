#[cfg(windows)]
use super::super::platform::{self, DirEntryInfo};
use super::super::spill::SpillSink;
use super::super::workspace::Rules;
use anyhow::Result;
use std::cmp::{Ordering, Reverse};
use std::collections::{BTreeMap, BinaryHeap};
use std::path::{Path, PathBuf};

use super::types::*;

#[derive(PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum SortKey {
    Order,
    Text(Vec<u8>),
    Number(i128),
}
pub(super) struct Ranked {
    pub(super) key: SortKey,
    pub(super) order: Vec<usize>,
    pub(super) descending: bool,
    pub(super) non_unicode: bool,
    pub(super) entry: TreeQueryEntry,
}
impl Ranked {
    pub(super) fn cmp_parts(
        key: &SortKey,
        order: &[usize],
        descending: bool,
        other: &Self,
    ) -> Ordering {
        let cmp = key.cmp(&other.key);
        (if descending { cmp.reverse() } else { cmp }).then_with(|| order.cmp(&other.order))
    }
}
impl Ord for Ranked {
    fn cmp(&self, other: &Self) -> Ordering {
        Self::cmp_parts(&self.key, &self.order, self.descending, other)
    }
}
impl PartialOrd for Ranked {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}
impl PartialEq for Ranked {
    fn eq(&self, other: &Self) -> bool {
        self.cmp(other).is_eq()
    }
}
impl Eq for Ranked {}
pub(super) enum Rows {
    All(Vec<Ranked>),
    Top(BinaryHeap<Ranked>),
    Bottom(BinaryHeap<Reverse<Ranked>>),
}
impl Rows {
    pub(super) fn len(&self) -> usize {
        match self {
            Self::All(v) => v.len(),
            Self::Top(h) => h.len(),
            Self::Bottom(h) => h.len(),
        }
    }
    pub(super) fn push(&mut self, row: Ranked, cap: usize, ordered: bool) {
        if let Self::All(v) = self {
            if v.len() < cap {
                v.push(row);
                return;
            }
            if !ordered {
                return;
            }
            // Only pay for a heap if a full listing actually exceeds its safety cap.
            *self = Self::Top(std::mem::take(v).into());
        }
        match self {
            Self::Top(h) => {
                if h.len() < cap {
                    h.push(row);
                } else if h.peek().is_some_and(|last| row < *last) {
                    *h.peek_mut().unwrap() = row;
                }
            }
            Self::Bottom(h) => {
                if h.len() < cap {
                    h.push(Reverse(row));
                } else if h.peek().is_some_and(|Reverse(first)| row > *first) {
                    *h.peek_mut().unwrap() = Reverse(row);
                }
            }
            Self::All(_) => {}
        }
    }
    pub(super) fn into_vec(self) -> Vec<Ranked> {
        match self {
            Self::All(v) => v,
            Self::Top(h) => h.into_vec(),
            Self::Bottom(h) => h.into_vec().into_iter().map(|Reverse(r)| r).collect(),
        }
    }
}
impl Default for Rows {
    fn default() -> Self {
        Self::All(Vec::new())
    }
}
#[derive(Default)]
pub(in crate::fs) struct Accumulator {
    pub(super) count: u64,
    pub(super) stats: MeasureStats,
    pub(super) groups: BTreeMap<String, GroupRow>,
    pub(super) rows: Rows,
    pub(super) spill_buf: Vec<u8>,
    pub(super) sink: Option<SpillSink>,
}
impl Accumulator {
    #[cfg(windows)]
    pub(in crate::fs) fn count(&self) -> u64 {
        self.count
    }
}
#[cfg(windows)]
pub(in crate::fs) struct RawEntryView<'a> {
    pub name_utf16: &'a [u16],
    pub attributes: u32,
    pub is_dir: bool,
    pub is_reparse_point: bool,
    pub is_symlink: bool,
    pub is_hidden: bool,
    pub logical_size: u64,
    pub allocated_size: u64,
    pub mtime_ns: i128,
}
#[cfg(windows)]
impl<'a> RawEntryView<'a> {
    #[inline]
    pub fn from_platform(raw: &'a platform::RawDirEntry<'a>) -> Self {
        Self {
            name_utf16: raw.name_utf16,
            attributes: raw.attributes,
            is_dir: raw.is_dir(),
            is_reparse_point: raw.is_reparse_point(),
            is_symlink: raw.is_symlink(),
            is_hidden: raw.is_hidden(),
            logical_size: raw.logical_size,
            allocated_size: raw.allocated_size,
            mtime_ns: raw.mtime_ns,
        }
    }
    #[inline]
    pub fn is_system(&self) -> bool {
        self.attributes & winapi::um::winnt::FILE_ATTRIBUTE_SYSTEM != 0
    }
    #[inline]
    pub fn traversable(&self) -> bool {
        self.is_dir && !self.is_symlink && !self.is_reparse_point
    }
    #[inline]
    pub fn searchable(&self) -> bool {
        !self.is_dir && !self.is_symlink && !self.is_reparse_point
    }
    #[inline]
    pub(super) fn kind_matches(&self, k: &str) -> bool {
        match k {
            "all" => true,
            "files" => self.searchable(),
            "dirs" => self.traversable(),
            "symlinks" => self.is_symlink,
            "ps_dirs" => self.is_dir,
            "ps_files" => !self.is_dir,
            _ => false,
        }
    }
    pub(super) fn to_entry_info_without_name(&self) -> DirEntryInfo {
        DirEntryInfo {
            name: std::ffi::OsString::new(),
            attributes: Some(self.attributes),
            is_dir: self.is_dir,
            is_file: !self.is_dir,
            is_symlink: self.is_symlink,
            is_reparse_point: self.is_reparse_point,
            is_hidden: self.is_hidden,
            logical_size: self.logical_size,
            allocated_size: self.allocated_size,
            mtime_ns: self.mtime_ns,
            file_id: None,
            nlink: None,
        }
    }
    pub(super) fn to_entry_info(&self) -> DirEntryInfo {
        use std::os::windows::ffi::OsStringExt;
        let mut info = self.to_entry_info_without_name();
        info.name = std::ffi::OsString::from_wide(self.name_utf16);
        info
    }
}
#[cfg(windows)]
pub(super) fn record_group_ext_utf16(
    groups: &mut BTreeMap<String, GroupRow>,
    name_utf16: &[u16],
    size: u64,
) {
    let ext_slice = name_utf16
        .iter()
        .rposition(|&u| u == 46)
        .filter(|&i| i + 1 < name_utf16.len())
        .map(|i| &name_utf16[i..]);
    let Some(ext_units) = ext_slice else {
        if let Some(row) = groups.get_mut("") {
            row.count += 1;
            row.total_size += size;
        } else {
            groups.insert(
                String::new(),
                GroupRow {
                    key: String::new(),
                    count: 1,
                    total_size: size,
                },
            );
        }
        return;
    };
    if ext_units.len() <= 32 && ext_units.iter().all(|&u| u < 128) {
        let mut lower_buf = [0u8; 32];
        let mut raw_buf = [0u8; 32];
        for (i, &u) in ext_units.iter().enumerate() {
            let b = u as u8;
            raw_buf[i] = b;
            lower_buf[i] = b.to_ascii_lowercase();
        }
        // All bytes are validated ASCII (< 128).
        let lower = unsafe { std::str::from_utf8_unchecked(&lower_buf[..ext_units.len()]) };
        let raw = unsafe { std::str::from_utf8_unchecked(&raw_buf[..ext_units.len()]) };
        if let Some(row) = groups.get_mut(lower) {
            row.count += 1;
            row.total_size += size;
        } else {
            groups.insert(
                lower.to_owned(),
                GroupRow {
                    key: raw.to_owned(),
                    count: 1,
                    total_size: size,
                },
            );
        }
        return;
    }
    let raw = String::from_utf16_lossy(ext_units);
    let lower = raw.to_lowercase();
    let row = groups.entry(lower).or_insert_with(|| GroupRow {
        key: raw,
        ..Default::default()
    });
    row.count += 1;
    row.total_size += size;
}
#[cfg(windows)]
pub(in crate::fs) struct MatchedRaw {
    pub rel_path: String,
    pub name: String,
    pub name_utf16: Vec<u16>,
    pub is_dir: bool,
    pub is_symlink: bool,
    pub is_hidden: bool,
    pub attributes: u32,
    pub size: u64,
    pub allocated_bytes: u64,
    pub mtime_ns: i128,
    pub mtime_ms: i64,
    pub non_unicode: bool,
}

#[cfg(windows)]
pub(super) fn decode_utf16_into(units: &[u16], buf: &mut String) -> bool {
    buf.clear();
    if units.iter().all(|&u| u < 128) {
        buf.reserve(units.len());
        // SAFETY: every code unit is < 128 (valid single-byte ASCII/UTF-8).
        let vec = unsafe { buf.as_mut_vec() };
        for &u in units {
            vec.push(u as u8);
        }
        return false;
    }
    let mut non_unicode = false;
    for r in char::decode_utf16(units.iter().copied()) {
        match r {
            Ok(c) => buf.push(c),
            Err(_) => {
                non_unicode = true;
                buf.push(char::REPLACEMENT_CHARACTER);
            }
        }
    }
    non_unicode
}

pub(super) struct Directory {
    pub(super) rel: PathBuf,
    pub(super) depth: usize,
    pub(super) order: Vec<usize>,
    pub(super) rules: Option<Rules>,
}

pub(in crate::fs) fn normalized(path: &Path) -> Result<std::borrow::Cow<'_, str>> {
    let s = path
        .to_str()
        .ok_or_else(|| anyhow::anyhow!("Non-Unicode path"))?;
    Ok(if cfg!(windows) && s.contains('\\') {
        s.replace('\\', "/").into()
    } else {
        s.into()
    })
}

pub(super) fn lossy_normalized(path: &Path) -> std::borrow::Cow<'_, str> {
    let s = path.to_string_lossy();
    if cfg!(windows) && s.contains('\\') {
        s.replace('\\', "/").into()
    } else {
        s
    }
}

pub(super) fn unordered_early_stop_limit(opts: &TreeQueryOptions) -> Option<usize> {
    if !opts.early_stop
        || opts.mode != "entries"
        || opts.powershell_order
        || opts.directory_order
        || opts.sort_directory_names
        || opts.sort_by != "none"
        || opts.tail.is_some()
    {
        return None;
    }
    let limit = opts.limit.filter(|&n| n > 0)?;
    let k = opts.skip.checked_add(limit)?;
    if opts.max_collect.is_some_and(|mc| mc < k) {
        return None;
    }
    Some(k)
}

pub(super) fn traversal_early_stop_limit(opts: &TreeQueryOptions) -> Option<usize> {
    if !opts.early_stop
        || opts.mode != "entries"
        || opts.powershell_order
        || opts.directory_order
        || opts.sort_directory_names
        || opts.sort_by != "traversal"
        || opts.tail.is_some()
    {
        return None;
    }
    let limit = opts.limit.filter(|&n| n > 0)?;
    let k = opts.skip.checked_add(limit)?;
    if opts.max_collect.is_some_and(|mc| mc < k) {
        return None;
    }
    Some(k)
}
