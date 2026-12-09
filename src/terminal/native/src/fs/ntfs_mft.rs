//! A read-only NTFS snapshot. Record numbers address nodes, while directory edges
//! address individual FILE_NAME attributes so every hard link retains its spelling.
use super::check_cancel;
use super::ops::{Du, DuOptions, DuRows, Totals};
use super::platform::DirEntryInfo;
use super::tree::{
    Accumulator, Excludes, MatchedRaw, Query, RawEntryView, TreeQueryOptions, TreeQueryResult,
};
use super::win_service::{CallerAuth, ImpersonationGuard};
use anyhow::{Context, Result, bail, ensure};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::ffi::OsString;
use std::fs::File;
use std::io;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::os::windows::fs::FileExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::{Component, Path, PathBuf, Prefix};
use std::ptr::null_mut;
use std::sync::{
    Arc, Condvar, Mutex, OnceLock, RwLock, RwLockReadGuard, RwLockWriteGuard,
    atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
};
use std::time::{Duration, Instant};
use winapi::um::{
    fileapi::*, handleapi::INVALID_HANDLE_VALUE, ioapiset::DeviceIoControl,
    stringapiset::CompareStringOrdinal, winbase::FILE_FLAG_SEQUENTIAL_SCAN, winioctl::*, winnt::*,
};

const ROOT: u32 = 5;
const CHUNK: usize = 4 * 1024 * 1024;
const REF_MASK: u64 = (1 << 48) - 1;
const ATTR_LIST: u32 = 0x20;
const DATA: u32 = 0x80;
const IDLE: Duration = Duration::from_secs(30 * 60);
// Nested Rayon `into_par_iter` frames consume ~12 KiB each on Windows; switch to iterative DFS
// at depth 32 to guarantee a large safety margin on 2 MiB worker stacks even for branching trees.
const MAX_RELATIVE_HANDLE_DEPTH: usize = 32;
// Bound synchronous USN catch-up on warm-only SSD requests so bulk churn hands off to background.
const WARM_USN_CHANGE_LIMIT: usize = 20_000;
const WARM_USN_MAX_PAGES: usize = 16;
const WARM_LOCK_WAIT: Duration = Duration::from_millis(50);
const MAX_ACTIVE_WARMERS: usize = 2;

static ACTIVE_WARMERS: AtomicUsize = AtomicUsize::new(0);

#[derive(Clone, Copy, Default)]
pub(super) struct QueryPolicy {
    pub warm_only: bool,
    pub trigger_warm: bool,
}

#[derive(Debug)]
struct UsnCatchupOverflow;
impl std::fmt::Display for UsnCatchupOverflow {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("USN catch-up exceeded warm-only foreground budget")
    }
}
impl std::error::Error for UsnCatchupOverflow {}

fn mft_query_pool() -> &'static rayon::ThreadPool {
    static POOL: OnceLock<rayon::ThreadPool> = OnceLock::new();
    POOL.get_or_init(|| super::pool("mft-query").expect("MFT query pool"))
}

fn field<const N: usize>(buf: &[u8], at: usize) -> Result<[u8; N]> {
    buf.get(at..)
        .and_then(|s| s.first_chunk())
        .copied()
        .context("Truncated NTFS structure")
}
fn word(b: &[u8], at: usize) -> Result<u16> {
    Ok(u16::from_le_bytes(field(b, at)?))
}
fn dword(b: &[u8], at: usize) -> Result<u32> {
    Ok(u32::from_le_bytes(field(b, at)?))
}
fn quad(b: &[u8], at: usize) -> Result<u64> {
    Ok(u64::from_le_bytes(field(b, at)?))
}
fn index(reference: u64) -> Result<u32> {
    Ok(u32::try_from(reference & REF_MASK)?)
}
fn slice(b: &[u8], at: usize, len: usize) -> Result<&[u8]> {
    b.get(at..)
        .and_then(|s| s.get(..len))
        .context("Invalid NTFS attribute bounds")
}

#[derive(Debug)]
pub(super) struct UnsupportedVolume;
impl std::fmt::Display for UnsupportedVolume {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Unsupported NTFS volume or path")
    }
}
impl std::error::Error for UnsupportedVolume {}

fn drive(path: &Path) -> Result<u8> {
    let mut components = path.components();
    if let Some(Component::Prefix(prefix)) = components.next()
        && let Prefix::Disk(letter) | Prefix::VerbatimDisk(letter) = prefix.kind()
        && letter.is_ascii_alphabetic()
        && components.next() == Some(Component::RootDir)
    {
        return Ok(letter.to_ascii_uppercase());
    }
    Err(UnsupportedVolume.into())
}

fn ordinal_cmp(a: &[u16], b: &[u16]) -> std::cmp::Ordering {
    // CompareStringOrdinal uses the Windows uppercase table without linguistic expansions.
    let result =
        unsafe { CompareStringOrdinal(a.as_ptr(), a.len() as i32, b.as_ptr(), b.len() as i32, 1) };
    if result == 0 {
        a.cmp(b)
    } else {
        result.cmp(&2)
    }
}
pub(super) fn same_route(path: &Path, resolved: &Path) -> bool {
    let Ok(path) = std::path::absolute(path) else {
        return false;
    };
    if drive(&path)
        .ok()
        .is_none_or(|d| Some(d) != drive(resolved).ok())
    {
        return false;
    }
    let mut a = path.components().skip(2);
    let mut b = resolved.components().skip(2);
    loop {
        match (a.next(), b.next()) {
            (None, None) => return true,
            (Some(Component::Normal(x)), Some(Component::Normal(y)))
                if x == y
                    || ordinal_cmp(
                        &x.encode_wide().collect::<Vec<_>>(),
                        &y.encode_wide().collect::<Vec<_>>(),
                    )
                    .is_eq() => {}
            _ => return false,
        }
    }
}

// Raw disk records must have the update sequence number in *every* trailer.
// FSCTL_GET_NTFS_FILE_RECORD returns live cache-manager records whose trailers are
// already restored and may diverge from stale USA backup slots while dirty in RAM.
fn fixup(record: &mut [u8], sector: usize, from_driver: bool) -> Result<()> {
    let offset = word(record, 4)? as usize;
    let count = word(record, 6)? as usize;
    ensure!(
        count >= 2 && offset >= 8,
        "Invalid NTFS update sequence array"
    );
    let stride = if (count - 1) * 512 == record.len() {
        512
    } else {
        sector
    };
    ensure!(
        stride >= 512 && (count - 1) * stride == record.len() && offset + count * 2 <= stride - 2,
        "Invalid NTFS sector stride"
    );
    let marker = word(record, offset)?;
    let mut encoded = true;
    for n in 1..count {
        let trailer = word(record, n * stride - 2)?;
        encoded &= trailer == marker;
    }
    if from_driver {
        // Only apply fixup if a driver/test fixture returned a raw USA-encoded buffer.
        if encoded && (1..count).any(|n| word(record, offset + n * 2).ok() != Some(marker)) {
            for n in 1..count {
                let value = word(record, offset + n * 2)?.to_le_bytes();
                record[n * stride - 2..n * stride].copy_from_slice(&value);
            }
        }
        return Ok(());
    }
    ensure!(encoded, "Torn NTFS file record");
    for n in 1..count {
        let value = word(record, offset + n * 2)?.to_le_bytes();
        record[n * stride - 2..n * stride].copy_from_slice(&value);
    }
    Ok(())
}

fn attributes(record: &[u8], mut visit: impl FnMut(u32, &[u8]) -> Result<()>) -> Result<()> {
    let used = dword(record, 24)? as usize;
    let mut p = word(record, 20)? as usize;
    ensure!(
        p >= 42 && used <= record.len(),
        "Invalid NTFS file record header"
    );
    let record = &record[..used];
    loop {
        let kind = dword(record, p)?;
        if kind == u32::MAX {
            return Ok(());
        }
        let len = dword(record, p + 4)? as usize;
        ensure!(
            len >= 24 && len.is_multiple_of(8),
            "Invalid NTFS attribute length"
        );
        let attr = slice(record, p, len)?;
        ensure!(attr[8] <= 1, "Invalid NTFS attribute form");
        visit(kind, attr)?;
        p += len;
    }
}
fn resident(attr: &[u8]) -> Result<&[u8]> {
    ensure!(attr[8] == 0, "Expected resident NTFS attribute");
    slice(attr, word(attr, 20)? as usize, dword(attr, 16)? as usize)
}

#[derive(Clone, Debug, PartialEq)]
struct Mapping {
    lcn: Option<u64>,
    clusters: u64,
}
fn mapping_pairs(mut data: &[u8]) -> Result<Vec<Mapping>> {
    let mut runs = Vec::new();
    let mut lcn = 0i64;
    loop {
        let (&header, tail) = data.split_first().context("Unterminated NTFS runlist")?;
        if header == 0 {
            return Ok(runs);
        }
        let (n, d) = ((header & 15) as usize, (header >> 4) as usize);
        ensure!(
            (1..=8).contains(&n) && d <= 8 && n + d <= tail.len(),
            "Invalid NTFS mapping pair"
        );
        let mut length = [0; 8];
        length[..n].copy_from_slice(&tail[..n]);
        let clusters = u64::from_le_bytes(length);
        ensure!(clusters != 0, "Empty NTFS run");
        let location = if d == 0 {
            None
        } else {
            let mut delta = [if tail[n + d - 1] & 128 != 0 { 255 } else { 0 }; 8];
            delta[..d].copy_from_slice(&tail[n..n + d]);
            lcn = lcn
                .checked_add(i64::from_le_bytes(delta))
                .context("NTFS run offset overflow")?;
            Some(u64::try_from(lcn)?)
        };
        runs.push(Mapping {
            lcn: location,
            clusters,
        });
        data = &tail[n + d..];
    }
}

#[derive(Default, Debug, PartialEq, Eq)]
struct Link {
    parent: u64,
    name: Box<[u16]>,
}
#[derive(Default, Debug)]
struct MftNode {
    sequence: u16,
    is_dir: bool,
    attributes: u32,
    modified: i64,
    sizes: Option<(u64, u64)>,
    tag: Option<u32>,
    links: Vec<Link>,
}
impl MftNode {
    fn merge(&mut self, ext: Self) {
        self.links.extend(ext.links);
        self.sizes = self.sizes.or(ext.sizes);
        self.tag = self.tag.or(ext.tag);
        self.attributes |= ext.attributes;
    }
    fn reparse(&self) -> bool {
        self.tag.is_some() || self.attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    fn directory(&self) -> bool {
        self.is_dir && !self.reparse()
    }
    fn totals(&self) -> Totals {
        let (logical_bytes, allocated_bytes) = self.sizes.unwrap_or_default();
        Totals {
            logical_bytes,
            allocated_bytes,
            dir_count: self.directory() as u64,
            file_count: (!self.directory()) as u64,
            error_count: 0,
            multiple_links: !self.directory() && self.links.len() > 1,
        }
    }
    fn raw_view<'a>(&self, name: &'a [u16]) -> RawEntryView<'a> {
        let (logical_size, allocated_size) = self.sizes.unwrap_or_default();
        RawEntryView {
            name_utf16: name,
            attributes: self.attributes,
            is_dir: self.is_dir,
            is_reparse_point: self.reparse(),
            is_symlink: matches!(
                self.tag,
                Some(IO_REPARSE_TAG_SYMLINK | IO_REPARSE_TAG_MOUNT_POINT)
            ),
            is_hidden: self.attributes & FILE_ATTRIBUTE_HIDDEN != 0,
            logical_size,
            allocated_size,
            mtime_ns: (i128::from(self.modified) - 116_444_736_000_000_000) * 100,
        }
    }
    fn entry(&self, name: &[u16], id: u32, serial: u64) -> DirEntryInfo {
        let (logical_size, allocated_size) = self.sizes.unwrap_or_default();
        DirEntryInfo {
            name: OsString::from_wide(name),
            attributes: Some(self.attributes),
            is_hidden: self.attributes & FILE_ATTRIBUTE_HIDDEN != 0,
            is_dir: self.is_dir,
            is_file: !self.is_dir,
            is_symlink: matches!(
                self.tag,
                Some(IO_REPARSE_TAG_SYMLINK | IO_REPARSE_TAG_MOUNT_POINT)
            ),
            is_reparse_point: self.reparse(),
            logical_size,
            allocated_size,
            mtime_ns: (i128::from(self.modified) - 116_444_736_000_000_000) * 100,
            file_id: Some((serial, (u64::from(self.sequence) << 48) | u64::from(id))),
            nlink: Some(self.links.len() as u64),
        }
    }
}
struct Parsed {
    base: u64,
    node: MftNode,
}
fn parse_record(record: &mut [u8], sector: usize, driver: bool) -> Result<Option<Parsed>> {
    if record.get(..4) != Some(b"FILE") || word(record, 22)? & 1 == 0 {
        return Ok(None);
    }
    fixup(record, sector, driver)?;
    let mut node = MftNode {
        sequence: word(record, 16)?,
        is_dir: word(record, 22)? & 2 != 0,
        ..Default::default()
    };
    attributes(record, |ty, attr| {
        match ty {
            0x10 => {
                let v = resident(attr)?;
                node.modified = quad(v, 8)? as i64;
                node.attributes = dword(v, 32)?;
            }
            0x30 => {
                let v = resident(attr)?;
                let header = slice(v, 0, 66)?;
                if header[65] != 2 {
                    let bytes = slice(v, 66, header[64] as usize * 2)?;
                    let name: Box<[_]> = bytes
                        .as_chunks::<2>()
                        .0
                        .iter()
                        .copied()
                        .map(u16::from_le_bytes)
                        .collect();
                    if !name.is_empty()
                        && !matches!(&*name, [46] | [46, 46])
                        && !name.iter().any(|c| matches!(c, 0 | 47 | 58 | 92))
                    {
                        node.links.push(Link {
                            parent: quad(v, 0)?,
                            name,
                        });
                    }
                }
            }
            DATA if attr[9] == 0 => {
                if attr[8] == 0 {
                    let len = resident(attr)?.len() as u64;
                    // NTFS reports resident $DATA AllocationSize rounded up to an 8-byte boundary.
                    node.sizes = Some((len, len.next_multiple_of(8)));
                } else if quad(attr, 16)? == 0 {
                    let compressed = word(attr, 12)? & 0x8001 != 0
                        && (word(attr, 34)? > 0 || word(attr, 32)? >= 72);
                    node.sizes = Some((
                        quad(attr, 48)?,
                        quad(attr, if compressed { 64 } else { 40 })?,
                    ));
                }
            }
            0xc0 if attr[8] == 0 => node.tag = Some(dword(resident(attr)?, 0)?),
            0xc0 => node.attributes |= FILE_ATTRIBUTE_REPARSE_POINT,
            _ => {}
        }
        Ok(())
    })?;
    Ok(Some(Parsed {
        base: quad(record, 32)?,
        node,
    }))
}

#[derive(Clone, Copy, Debug)]
struct Edge {
    child: u32,
    link: u32,
}
#[derive(Serialize, Deserialize, Debug)]
pub(super) struct MftTreeEntry {
    // Zero is the requested directory. Each subsequent ID is its 1-based row number.
    pub parent: u32,
    pub info: DirEntryInfo,
}
pub(super) struct VolumeIndex {
    letter: u8,
    serial: u64,
    nodes: Vec<Option<MftNode>>,
    children: Vec<Vec<Edge>>,
    count: usize,
}

struct Seen(Vec<u64>);
impl Seen {
    fn new(len: usize) -> Self {
        Self(vec![0; len.div_ceil(64)])
    }
    fn insert(&mut self, id: u32) -> bool {
        let word = &mut self.0[id as usize / 64];
        let bit = 1 << (id % 64);
        let new = *word & bit == 0;
        *word |= bit;
        new
    }
}

impl VolumeIndex {
    fn build(
        letter: u8,
        serial: u64,
        mut nodes: Vec<Option<MftNode>>,
        exts: Vec<Parsed>,
        cancel: &AtomicBool,
    ) -> Result<Self> {
        const GROUP: usize = 4096;
        let mut groups: Vec<Vec<Parsed>> = (0..nodes.len().div_ceil(GROUP))
            .map(|_| Vec::new())
            .collect();
        for ext in exts {
            let base = index(ext.base)? as usize;
            if base < nodes.len() {
                groups[base / GROUP].push(ext);
            }
        }
        nodes
            .par_chunks_mut(GROUP)
            .zip(groups)
            .try_for_each(|(slots, parts)| -> Result<()> {
                check_cancel(cancel)?;
                for ext in parts {
                    let id = ((ext.base & REF_MASK) as usize) % GROUP;
                    if let Some(node) = &mut slots[id]
                        && node.sequence == (ext.base >> 48) as u16
                    {
                        node.merge(ext.node);
                    }
                }
                Ok(())
            })?;
        let mut graph = Self {
            letter,
            serial,
            children: vec![Vec::new(); nodes.len()],
            nodes,
            count: 0,
        };
        for id in 0..graph.nodes.len() {
            if id.is_multiple_of(GROUP) {
                check_cancel(cancel)?;
            }
            if graph.nodes[id].is_some() {
                graph.count += 1;
                graph.attach(id as u32)?;
            }
        }
        ensure!(
            graph
                .nodes
                .get(ROOT as usize)
                .and_then(Option::as_ref)
                .is_some_and(MftNode::directory),
            "Missing NTFS root directory"
        );
        Ok(graph)
    }
    fn attach(&mut self, id: u32) -> Result<()> {
        for (i, link) in self.nodes[id as usize]
            .as_ref()
            .unwrap()
            .links
            .iter()
            .enumerate()
        {
            let parent = index(link.parent)?;
            // NTFS internal files are absent from Win32 directory enumeration.
            if id != parent
                && !(parent == ROOT && id < 16)
                && let Some(children) = self.children.get_mut(parent as usize)
            {
                children.push(Edge {
                    child: id,
                    link: i as u32,
                });
            }
        }
        Ok(())
    }
    fn resize(&mut self, len: usize) -> Result<()> {
        if len > self.nodes.len() {
            self.nodes.try_reserve(len - self.nodes.len())?;
            self.children.try_reserve(len - self.children.len())?;
            self.nodes.resize_with(len, || None);
            self.children.resize_with(len, Vec::new);
        }
        Ok(())
    }
    fn apply_updates(&mut self, updates: Vec<(u32, Option<MftNode>)>) -> Result<()> {
        // Validate every parent reference and pre-allocate before mutating any graph slot so
        // an error can never leave a partially updated volume index behind.
        let mut max_id: Option<u32> = None;
        for (id, node) in &updates {
            if let Some(node) = node {
                max_id = Some(max_id.map_or(*id, |m| m.max(*id)));
                for link in &node.links {
                    let _ = index(link.parent)?;
                }
            }
            if let Some(Some(old)) = self.nodes.get(*id as usize) {
                for link in &old.links {
                    let _ = index(link.parent)?;
                }
            }
        }
        if let Some(max) = max_id {
            self.resize(max as usize + 1)?;
        }
        let mut detached: HashMap<u32, HashSet<u32>> = HashMap::new();
        let mut attached = Vec::new();
        for (id, node) in updates {
            let Some(slot) = self.nodes.get_mut(id as usize) else {
                continue;
            };
            let old = std::mem::replace(slot, node);
            self.count = self.count - usize::from(old.is_some()) + usize::from(slot.is_some());
            if old.as_ref().map(|n| &n.links) == slot.as_ref().map(|n| &n.links) {
                continue;
            }
            if let Some(old) = old {
                for link in old.links {
                    let parent = (link.parent & REF_MASK) as u32;
                    detached.entry(parent).or_default().insert(id);
                }
            }
            if slot.is_some() {
                attached.push(id);
            }
        }
        // A batch of renames in one large directory scans its edge list only once.
        for (parent, ids) in detached {
            if let Some(edges) = self.children.get_mut(parent as usize) {
                edges.retain(|e| !ids.contains(&e.child));
            }
        }
        for id in attached {
            self.attach(id)?;
        }
        Ok(())
    }
    fn edge(&self, parent: u32, edge: Edge) -> Option<(&MftNode, &[u16])> {
        let child = self.nodes[edge.child as usize].as_ref()?;
        let link = child.links.get(edge.link as usize)?;
        let seq = self.nodes[parent as usize].as_ref()?.sequence;
        (seq == (link.parent >> 48) as u16).then_some((child, &*link.name))
    }
    pub fn resolve_path(&self, rel_components: &[&str]) -> Option<u32> {
        let mut id = ROOT;
        for name in rel_components {
            let target: Vec<_> = name.encode_utf16().collect();
            if !self.nodes[id as usize].as_ref()?.directory() {
                return None;
            }
            let mut matches = self.children[id as usize].iter().filter_map(|&e| {
                let (_, name) = self.edge(id, e)?;
                ordinal_cmp(name, &target)
                    .is_eq()
                    .then_some((e.child, name == target))
            });
            let (first, exact) = matches.next()?;
            id = if exact {
                first
            } else if let Some(second) = matches.next() {
                std::iter::once(second)
                    .chain(matches)
                    .find(|(_, exact)| *exact)?
                    .0
            } else {
                first
            };
            if self.nodes[id as usize].as_ref()?.reparse() {
                return None;
            }
        }
        Some(id)
    }
    fn path_id(&self, path: &Path) -> Option<u32> {
        if drive(path).ok()? != self.letter {
            return None;
        }
        let parts = path
            .components()
            .skip(2)
            .map(|c| match c {
                Component::Normal(s) => s.to_str(),
                _ => None,
            })
            .collect::<Option<Vec<_>>>()?;
        self.resolve_path(&parts)
    }
    pub fn ls_dir(&self, path: &Path, auth: &CallerAuth) -> Result<Option<Vec<DirEntryInfo>>> {
        let Some(id) = self.path_id(path) else {
            return Ok(None);
        };
        if !self.nodes[id as usize]
            .as_ref()
            .is_some_and(MftNode::directory)
        {
            return Ok(None);
        }
        let guard = auth.impersonate()?;
        let _handle = self.open_root(&guard, path, id)?;
        Ok(Some(
            self.children[id as usize]
                .iter()
                .filter_map(|&e| {
                    let (node, name) = self.edge(id, e)?;
                    Some(node.entry(name, e.child, self.serial))
                })
                .collect(),
        ))
    }
    pub fn walk_tree(
        &self,
        path: &Path,
        auth: &CallerAuth,
        strict_acl: bool,
        cancel: &AtomicBool,
    ) -> Result<Option<Vec<MftTreeEntry>>> {
        let Some(root) = self.path_id(path) else {
            return Ok(None);
        };
        if !self.nodes[root as usize].as_ref().unwrap().directory() {
            return Ok(None);
        }
        enum WalkTask<'a> {
            Root {
                id: u32,
                parent_out: u32,
                handle: Option<OwnedHandle>,
            },
            Child {
                id: u32,
                parent_out: u32,
                parent_handle: Option<Arc<Option<OwnedHandle>>>,
                name: &'a [u16],
            },
        }
        let guard = auth.impersonate()?;
        let root_handle = self.open_root(&guard, path, root)?;
        let (guard, root_handle) = if strict_acl {
            (Some(guard), root_handle)
        } else {
            drop(root_handle);
            drop(guard);
            (None, None)
        };
        let mut out = Vec::new();
        let mut seen = Seen::new(self.nodes.len());
        seen.insert(root);
        let mut todo: Vec<WalkTask<'_>> = vec![WalkTask::Root {
            id: root,
            parent_out: 0,
            handle: root_handle,
        }];
        while let Some(task) = todo.pop() {
            check_cancel(cancel)?;
            let (id, parent, handle) = match task {
                WalkTask::Root {
                    id,
                    parent_out,
                    handle,
                } => (id, parent_out, handle),
                WalkTask::Child {
                    id,
                    parent_out,
                    parent_handle,
                    name,
                } => {
                    let h = if let Some(g) = guard.as_ref() {
                        let parent_ref =
                            parent_handle.as_ref().and_then(|arc| arc.as_ref().as_ref());
                        let opened = self.open_child(g, parent_ref, name, id)?;
                        drop(parent_handle);
                        opened
                    } else {
                        None
                    };
                    (id, parent_out, h)
                }
            };
            let mut shared_parent: Option<Arc<Option<OwnedHandle>>> = None;
            let mut handle = Some(handle);
            for &e in &self.children[id as usize] {
                check_cancel(cancel)?;
                if out.len() >= 100_000 {
                    return Ok(None);
                }
                if let Some((node, name)) = self.edge(id, e) {
                    out.push(MftTreeEntry {
                        parent,
                        info: node.entry(name, e.child, self.serial),
                    });
                    if node.directory() && seen.insert(e.child) {
                        let parent_handle = strict_acl.then(|| {
                            Arc::clone(
                                shared_parent
                                    .get_or_insert_with(|| Arc::new(handle.take().unwrap())),
                            )
                        });
                        todo.push(WalkTask::Child {
                            id: e.child,
                            parent_out: u32::try_from(out.len())?,
                            parent_handle,
                            name,
                        });
                    }
                }
            }
        }
        Ok(Some(out))
    }
    fn dir_is_empty(&self, id: u32) -> bool {
        self.children[id as usize]
            .iter()
            .all(|&e| self.edge(id, e).is_none())
    }
    #[allow(clippy::too_many_arguments)]
    fn visit_tree_iterative(
        &self,
        query: &Query,
        opts: &TreeQueryOptions,
        guard: Option<&ImpersonationGuard>,
        strict_acl: bool,
        id: u32,
        handle: Option<OwnedHandle>,
        rel: &Path,
        base_depth: usize,
        needs_rel: bool,
        ancestors: &mut Vec<u32>,
        cancel: &AtomicBool,
        acc: &mut Accumulator,
    ) -> Result<()> {
        struct IterFrame {
            id: u32,
            handle: Option<OwnedHandle>,
            next: usize,
        }
        let saved_ancestors = ancestors.len();
        let mut cur_rel = if needs_rel {
            rel.to_path_buf()
        } else {
            PathBuf::new()
        };
        let mut scratch_rel = PathBuf::new();
        let mut stack = vec![IterFrame {
            id,
            handle,
            next: 0,
        }];
        let result: Result<()> = loop {
            if stack.is_empty() {
                break Ok(());
            }
            if let Err(e) = check_cancel(cancel) {
                break Err(e);
            }
            let entry_depth = base_depth + stack.len();
            let can_descend = opts.max_depth.is_none_or(|n| entry_depth < n);
            let top = stack.last_mut().unwrap();
            let parent_id = top.id;
            let children = &self.children[parent_id as usize];
            if top.next >= children.len() {
                stack.pop();
                if !stack.is_empty() {
                    ancestors.pop();
                    if needs_rel {
                        cur_rel.pop();
                    }
                }
                continue;
            }
            if query.unordered_early_stop_reached() {
                query.note_early_stop_skip();
                break Ok(());
            }
            let edge = children[top.next];
            top.next += 1;
            let is_last = top.next == children.len();
            let Some((child, name)) = self.edge(parent_id, edge) else {
                continue;
            };
            let view = child.raw_view(name);
            if query.prune_raw(&cur_rel, &mut scratch_rel, &view) {
                continue;
            }
            let parent_handle = stack.last().unwrap().handle.as_ref();
            if let Err(e) = query.record_raw_into(
                acc,
                &cur_rel,
                &mut scratch_rel,
                &view,
                entry_depth,
                &[],
                || {
                    if strict_acl {
                        let g = guard.context("Missing caller impersonation guard")?;
                        self.open_child(g, parent_handle, name, edge.child)?;
                    }
                    Ok(self.dir_is_empty(edge.child))
                },
            ) {
                break Err(e);
            }
            if can_descend && child.directory() && !ancestors.contains(&edge.child) {
                let child_res = if strict_acl {
                    let parent_handle = stack.last().unwrap().handle.as_ref();
                    let g = guard.context("Missing caller impersonation guard");
                    let res = g.and_then(|g| self.open_child(g, parent_handle, name, edge.child));
                    if is_last {
                        // Release parent handle once its final edge has been opened.
                        stack.last_mut().unwrap().handle = None;
                    }
                    res
                } else {
                    Ok(None)
                };
                match child_res {
                    Ok(child_handle) => {
                        ancestors.push(edge.child);
                        if needs_rel {
                            cur_rel.push(OsString::from_wide(name));
                        }
                        stack.push(IterFrame {
                            id: edge.child,
                            handle: child_handle,
                            next: 0,
                        });
                    }
                    Err(e) if opts.ignore_errors && e.downcast_ref::<io::Error>().is_some() => {}
                    Err(e) => break Err(e),
                }
            }
        };
        ancestors.truncate(saved_ancestors);
        result
    }
    #[allow(clippy::too_many_arguments)]
    fn visit_tree_parallel(
        &self,
        query: &Query,
        opts: &TreeQueryOptions,
        auth: &CallerAuth,
        guard: Option<&ImpersonationGuard>,
        strict_acl: bool,
        mut id: u32,
        mut handle: Option<OwnedHandle>,
        rel: &Path,
        mut depth: usize,
        needs_rel: bool,
        ancestors: &mut Vec<u32>,
        cancel: &AtomicBool,
        acc: &mut Accumulator,
    ) -> Result<()> {
        let saved_ancestors = ancestors.len();
        let mut owned_rel: Option<PathBuf> = None;
        let mut scratch_rel = PathBuf::new();
        let mut subdirs: Vec<(u32, &[u16])> = Vec::new();
        let result: Result<()> = loop {
            if let Err(e) = check_cancel(cancel) {
                break Err(e);
            }
            if query.unordered_early_stop_reached() {
                query.note_early_stop_skip();
                break Ok(());
            }
            if depth >= MAX_RELATIVE_HANDLE_DEPTH {
                let cur_rel = owned_rel.as_deref().unwrap_or(rel);
                break self.visit_tree_iterative(
                    query, opts, guard, strict_acl, id, handle, cur_rel, depth, needs_rel,
                    ancestors, cancel, acc,
                );
            }
            let cur_rel = owned_rel.as_deref().unwrap_or(rel);
            let can_descend = opts.max_depth.is_none_or(|n| depth + 1 < n);
            subdirs.clear();
            let mut iter_err: Option<anyhow::Error> = None;
            for (idx, &edge) in self.children[id as usize].iter().enumerate() {
                if idx & 1023 == 0
                    && let Err(e) = check_cancel(cancel)
                {
                    iter_err = Some(e);
                    break;
                }
                if query.unordered_early_stop_reached() {
                    query.note_early_stop_skip();
                    break;
                }
                let Some((child, name)) = self.edge(id, edge) else {
                    continue;
                };
                let view = child.raw_view(name);
                if query.prune_raw(cur_rel, &mut scratch_rel, &view) {
                    continue;
                }
                if let Err(e) = query.record_raw_into(
                    acc,
                    cur_rel,
                    &mut scratch_rel,
                    &view,
                    depth + 1,
                    &[],
                    || {
                        if strict_acl {
                            let g = guard.context("Missing caller impersonation guard")?;
                            self.open_child(g, handle.as_ref(), name, edge.child)?;
                        }
                        Ok(self.dir_is_empty(edge.child))
                    },
                ) {
                    iter_err = Some(e);
                    break;
                }
                if can_descend && child.directory() && !ancestors.contains(&edge.child) {
                    subdirs.push((edge.child, name));
                }
            }
            if let Some(e) = iter_err {
                break Err(e);
            }
            if subdirs.is_empty() {
                break Ok(());
            }
            if query.unordered_early_stop_reached() {
                query.note_early_stop_skip();
                break Ok(());
            }
            if subdirs.len() == 1 {
                let (child_id, child_name) = subdirs[0];
                if strict_acl {
                    let g = match guard.context("Missing caller impersonation guard") {
                        Ok(g) => g,
                        Err(e) => break Err(e),
                    };
                    let child_res = self.open_child(g, handle.as_ref(), child_name, child_id);
                    drop(handle);
                    match child_res {
                        Ok(h) => handle = h,
                        Err(e) if opts.ignore_errors && e.downcast_ref::<io::Error>().is_some() => {
                            break Ok(());
                        }
                        Err(e) => break Err(e),
                    }
                }
                if needs_rel {
                    let buf = owned_rel.get_or_insert_with(|| rel.to_path_buf());
                    buf.push(OsString::from_wide(child_name));
                }
                ancestors.push(child_id);
                id = child_id;
                depth += 1;
                continue;
            }
            let cur_rel = owned_rel.as_deref().unwrap_or(rel);
            let parent_handle = handle.as_ref();
            let ancestors_slice = ancestors.as_slice();
            let reduced = subdirs
                .into_par_iter()
                .try_fold(
                    || query.new_accumulator(),
                    |mut local, (child_id, child_name)| -> Result<Accumulator> {
                        let (worker_guard, child_handle) = if strict_acl {
                            let g = auth.impersonate()?;
                            let h = match self.open_child(&g, parent_handle, child_name, child_id) {
                                Ok(h) => h,
                                Err(e)
                                    if opts.ignore_errors
                                        && e.downcast_ref::<io::Error>().is_some() =>
                                {
                                    return Ok(local);
                                }
                                Err(e) => return Err(e),
                            };
                            (Some(g), h)
                        } else {
                            (None, None)
                        };
                        let mut child_ancestors = Vec::with_capacity(ancestors_slice.len() + 1);
                        child_ancestors.extend_from_slice(ancestors_slice);
                        child_ancestors.push(child_id);
                        if needs_rel {
                            let child_rel = cur_rel.join(OsString::from_wide(child_name));
                            self.visit_tree_parallel(
                                query,
                                opts,
                                auth,
                                worker_guard.as_ref(),
                                strict_acl,
                                child_id,
                                child_handle,
                                &child_rel,
                                depth + 1,
                                true,
                                &mut child_ancestors,
                                cancel,
                                &mut local,
                            )?;
                        } else {
                            self.visit_tree_parallel(
                                query,
                                opts,
                                auth,
                                worker_guard.as_ref(),
                                strict_acl,
                                child_id,
                                child_handle,
                                Path::new(""),
                                depth + 1,
                                false,
                                &mut child_ancestors,
                                cancel,
                                &mut local,
                            )?;
                        }
                        Ok(local)
                    },
                )
                .try_reduce(
                    || query.new_accumulator(),
                    |mut a, b| {
                        query.merge_into(&mut a, b)?;
                        Ok(a)
                    },
                );
            break match reduced {
                Ok(r) => query.merge_into(acc, r),
                Err(e) => Err(e),
            };
        };
        ancestors.truncate(saved_ancestors);
        result
    }
    pub fn query_tree(
        &self,
        path: &Path,
        opts: &TreeQueryOptions,
        auth: &CallerAuth,
        strict_acl: bool,
        cancel: &AtomicBool,
    ) -> Result<Option<TreeQueryResult>> {
        let Some(root) = self.path_id(path) else {
            return Ok(None);
        };
        let node = self.nodes[root as usize].as_ref().unwrap();
        let query = Query::new(path, opts)?;
        let guard = auth.impersonate()?;
        let root_handle = self.open_root(&guard, path, root)?;
        let name: Vec<_> = path.file_name().unwrap_or_default().encode_wide().collect();
        let info = node.entry(&name, root, self.serial);
        query.record(Path::new(""), &info, 0, &[], || Ok(self.dir_is_empty(root)))?;
        if !node.directory() || opts.max_depth == Some(0) {
            return Ok(Some(query.finish_with_cancel("mft", cancel)?));
        }
        if query.unordered_early_stop_reached() {
            query.note_early_stop_skip();
            return Ok(Some(query.finish_with_cancel("mft", cancel)?));
        }
        if !query.ordered {
            drop(guard);
            let root_handle = if strict_acl { root_handle } else { None };
            let needs_rel = query.needs_rel_path();
            let mut acc = query.new_accumulator();
            mft_query_pool().install(|| -> Result<()> {
                let worker_guard = if strict_acl {
                    Some(auth.impersonate()?)
                } else {
                    None
                };
                let mut ancestors = vec![root];
                self.visit_tree_parallel(
                    &query,
                    opts,
                    auth,
                    worker_guard.as_ref(),
                    strict_acl,
                    root,
                    root_handle,
                    Path::new(""),
                    0,
                    needs_rel,
                    &mut ancestors,
                    cancel,
                    &mut acc,
                )
            })?;
            query.merge_directory(acc)?;
            return Ok(Some(query.finish_with_cancel("mft", cancel)?));
        }
        let (guard, root_handle) = if strict_acl {
            (Some(guard), root_handle)
        } else {
            drop(root_handle);
            drop(guard);
            (None, None)
        };
        if opts.powershell_order && opts.mode == "entries" && !query.needs_empty() {
            let early_stop_k = query.early_stop_limit();
            let root_matched = query.matched_count();
            if early_stop_k.is_some_and(|k| root_matched >= k) {
                query.mark_early_stopped();
                return Ok(Some(query.finish_with_cancel("mft", cancel)?));
            }
            struct GciFrame {
                id: u32,
                parent_handle: Option<Arc<OwnedHandle>>,
                name_utf16: Vec<u16>,
                rel: PathBuf,
                depth: usize,
            }
            let mut ancestors: Vec<u32> = Vec::with_capacity(32);
            let mut scratch_rel = PathBuf::new();
            let mut scratch_name = String::with_capacity(128);
            let mut dir_matches: Vec<MatchedRaw> = Vec::new();
            let mut dir_subdirs: Vec<(u32, &[u16])> = Vec::new();
            let mut batch = query.new_accumulator();
            let mut seq: usize = 0;
            let mut root_handle = root_handle;
            let mut stack = vec![GciFrame {
                id: root,
                parent_handle: None,
                name_utf16: Vec::new(),
                rel: PathBuf::new(),
                depth: 0,
            }];
            while let Some(frame) = stack.pop() {
                check_cancel(cancel)?;
                ancestors.truncate(frame.depth);
                if ancestors.contains(&frame.id) {
                    continue;
                }
                let dir_handle = if frame.depth == 0 {
                    root_handle.take()
                } else if let Some(g) = guard.as_ref() {
                    match self.open_child(
                        g,
                        frame.parent_handle.as_deref(),
                        &frame.name_utf16,
                        frame.id,
                    ) {
                        Ok(h) => h,
                        Err(e) if opts.ignore_errors && e.downcast_ref::<io::Error>().is_some() => {
                            continue;
                        }
                        Err(e) => return Err(e),
                    }
                } else {
                    None
                };
                ancestors.push(frame.id);
                let child_depth = frame.depth + 1;
                let can_descend = opts.max_depth.is_none_or(|n| child_depth < n);
                dir_matches.clear();
                dir_subdirs.clear();
                let edges = &self.children[frame.id as usize];
                for (idx, &edge) in edges.iter().enumerate() {
                    if idx & 1023 == 0 {
                        check_cancel(cancel)?;
                    }
                    let Some((child, name)) = self.edge(frame.id, edge) else {
                        continue;
                    };
                    let view = child.raw_view(name);
                    if query.prune_raw(&frame.rel, &mut scratch_rel, &view) {
                        continue;
                    }
                    if let Some(m) = query.match_raw_pure(
                        &frame.rel,
                        &mut scratch_rel,
                        &mut scratch_name,
                        &view,
                        child_depth,
                    )? {
                        dir_matches.push(m);
                    }
                    if can_descend && child.directory() && !ancestors.contains(&edge.child) {
                        dir_subdirs.push((edge.child, name));
                    }
                }
                if dir_matches.len() > 1 {
                    let mut keys: Vec<(bool, Vec<u8>)> = Vec::with_capacity(dir_matches.len());
                    for (idx, m) in dir_matches.iter().enumerate() {
                        if idx & 1023 == 0 {
                            check_cancel(cancel)?;
                        }
                        keys.push((!m.is_dir, super::platform::ps_sort_key(&m.name)));
                    }
                    let mut order_idx: Vec<usize> = (0..dir_matches.len()).collect();
                    order_idx.sort_unstable_by(|&a, &b| {
                        keys[a]
                            .cmp(&keys[b])
                            .then_with(|| {
                                ordinal_cmp(&dir_matches[a].name_utf16, &dir_matches[b].name_utf16)
                            })
                            .then_with(|| dir_matches[a].name_utf16.cmp(&dir_matches[b].name_utf16))
                    });
                    check_cancel(cancel)?;
                    let dir_total = order_idx.len();
                    let mut slots: Vec<Option<MatchedRaw>> =
                        dir_matches.drain(..).map(Some).collect();
                    for (pos, i) in order_idx.into_iter().enumerate() {
                        if pos & 1023 == 0 {
                            check_cancel(cancel)?;
                        }
                        let m = slots[i].take().unwrap();
                        let s = seq;
                        seq += 1;
                        query.record_matched_into(&mut batch, m, &[s])?;
                        if early_stop_k.is_some_and(|k| root_matched + batch.count() as usize >= k)
                        {
                            if pos + 1 < dir_total || !dir_subdirs.is_empty() || !stack.is_empty() {
                                query.mark_early_stopped();
                            }
                            query.merge_directory(batch)?;
                            return Ok(Some(query.finish_with_cancel("mft", cancel)?));
                        }
                    }
                } else if let Some(m) = dir_matches.pop() {
                    let s = seq;
                    seq += 1;
                    query.record_matched_into(&mut batch, m, &[s])?;
                    if early_stop_k.is_some_and(|k| root_matched + batch.count() as usize >= k) {
                        if !dir_subdirs.is_empty() || !stack.is_empty() {
                            query.mark_early_stopped();
                        }
                        query.merge_directory(batch)?;
                        return Ok(Some(query.finish_with_cancel("mft", cancel)?));
                    }
                }
                if can_descend && !dir_subdirs.is_empty() {
                    if dir_subdirs.len() > 1 {
                        dir_subdirs.sort_unstable_by(|(_, a), (_, b)| {
                            ordinal_cmp(a, b).then_with(|| a.cmp(b))
                        });
                        check_cancel(cancel)?;
                    }
                    let parent_arc = dir_handle.map(Arc::new);
                    let keep_name = guard.is_some();
                    for (idx, (child_id, name)) in dir_subdirs.drain(..).rev().enumerate() {
                        if idx & 1023 == 0 {
                            check_cancel(cancel)?;
                        }
                        let mut child_rel = PathBuf::new();
                        if !frame.rel.as_os_str().is_empty() {
                            child_rel.push(&frame.rel);
                        }
                        child_rel.push(OsString::from_wide(name));
                        stack.push(GciFrame {
                            id: child_id,
                            parent_handle: parent_arc.as_ref().map(Arc::clone),
                            name_utf16: if keep_name { name.to_vec() } else { Vec::new() },
                            rel: child_rel,
                            depth: child_depth,
                        });
                    }
                }
            }
            query.merge_directory(batch)?;
            return Ok(Some(query.finish_with_cancel("mft", cancel)?));
        }
        // DFS retains only active directory frames. Hard links have separate names.
        struct Frame {
            id: u32,
            handle: Option<OwnedHandle>,
            next: usize,
            sorted: Option<Vec<Edge>>,
            subtree_ranks: Vec<usize>,
            order: Vec<usize>,
        }
        let ordered = query.ordered;
        let per_dir = ordered && (opts.powershell_order || opts.directory_order);
        let frame = |id: u32, handle: Option<OwnedHandle>, order| {
            let sorted = ordered.then(|| {
                let mut edges = self.children[id as usize].clone();
                if opts.powershell_order {
                    edges.sort_by_cached_key(|&e| {
                        self.edge(id, e).map(|(n, s)| {
                            (
                                !n.is_dir,
                                super::platform::ps_sort_key(&String::from_utf16_lossy(s)),
                            )
                        })
                    });
                } else if opts.sort_directory_names {
                    edges.sort_by_cached_key(|&e| {
                        self.edge(id, e)
                            .map(|(_, s)| String::from_utf16_lossy(s).to_lowercase().into_bytes())
                    });
                } else {
                    // Match NTFS B-tree directory enumeration order (case-insensitive ordinal).
                    edges.sort_unstable_by(|&a, &b| match (self.edge(id, a), self.edge(id, b)) {
                        (Some((_, sa)), Some((_, sb))) => {
                            ordinal_cmp(sa, sb).then_with(|| sa.cmp(sb))
                        }
                        (Some(_), None) => std::cmp::Ordering::Less,
                        (None, Some(_)) => std::cmp::Ordering::Greater,
                        (None, None) => std::cmp::Ordering::Equal,
                    });
                }
                edges
            });
            let mut subtree_ranks = Vec::new();
            if let Some(edges) = sorted.as_ref().filter(|_| opts.powershell_order) {
                let mut dirs: Vec<_> = edges
                    .iter()
                    .enumerate()
                    .filter_map(|(i, &edge)| {
                        let (node, name) = self.edge(id, edge)?;
                        node.directory().then_some((i, name))
                    })
                    .collect();
                if dirs.len() > 1 {
                    // NTFS enumerates subdirectories by ordinal filename, independently of GCI's display sort.
                    dirs.sort_unstable_by(|(_, a), (_, b)| {
                        ordinal_cmp(a, b).then_with(|| a.cmp(b))
                    });
                    subtree_ranks.resize(edges.len(), 0);
                    for (rank, (i, _)) in dirs.into_iter().enumerate() {
                        subtree_ranks[i] = rank;
                    }
                }
            }
            Frame {
                id,
                handle,
                next: 0,
                sorted,
                subtree_ranks,
                order,
            }
        };
        let mut rel = PathBuf::new();
        let mut scratch_rel = PathBuf::new();
        let mut batch = query.new_accumulator();
        let mut stack = vec![frame(root, root_handle, vec![])];
        while !stack.is_empty() {
            check_cancel(cancel)?;
            let depth = stack.len();
            let top = stack.last_mut().unwrap();
            let ordinal = top.next;
            let subtree_rank = top.subtree_ranks.get(ordinal).copied().unwrap_or(ordinal);
            let Some(&edge) = top
                .sorted
                .as_ref()
                .unwrap_or(&self.children[top.id as usize])
                .get(ordinal)
            else {
                stack.pop();
                rel.pop();
                continue;
            };
            top.next += 1;
            let parent_id = top.id;
            let Some((child, name)) = self.edge(parent_id, edge) else {
                continue;
            };
            let view = child.raw_view(name);
            if !query.prune_raw(&rel, &mut scratch_rel, &view) {
                let mut order = top.order.clone();
                if per_dir {
                    order.push(0);
                }
                if ordered {
                    order.push(ordinal);
                }
                let parent_handle = stack.last().unwrap().handle.as_ref();
                query.record_raw_into(
                    &mut batch,
                    &rel,
                    &mut scratch_rel,
                    &view,
                    depth,
                    &order,
                    || {
                        if let Some(g) = guard.as_ref() {
                            self.open_child(g, parent_handle, name, edge.child)?;
                        }
                        Ok(self.dir_is_empty(edge.child))
                    },
                )?;
                if child.directory()
                    && opts.max_depth.is_none_or(|n| depth < n)
                    && !stack.iter().any(|f| f.id == edge.child)
                {
                    let child_res = if let Some(g) = guard.as_ref() {
                        let parent_handle = stack.last().unwrap().handle.as_ref();
                        self.open_child(g, parent_handle, name, edge.child)
                    } else {
                        Ok(None)
                    };
                    match child_res {
                        Ok(child_handle) => {
                            if per_dir {
                                let i = order.len() - 2;
                                order[i] = 1;
                                order[i + 1] = subtree_rank;
                            }
                            rel.push(OsString::from_wide(name));
                            stack.push(frame(edge.child, child_handle, order));
                            continue;
                        }
                        Err(e) if opts.ignore_errors && e.downcast_ref::<io::Error>().is_some() => {
                        }
                        Err(e) => return Err(e),
                    }
                }
            }
        }
        query.merge_directory(batch)?;
        Ok(Some(query.finish_with_cancel("mft", cancel)?))
    }

    fn open_root(
        &self,
        guard: &ImpersonationGuard,
        path: &Path,
        id: u32,
    ) -> Result<Option<OwnedHandle>> {
        let node = self.nodes[id as usize].as_ref().unwrap();
        let reference = (u64::from(node.sequence) << 48) | u64::from(id);
        super::win_service::open_client_root(guard, path, self.serial, reference, node.directory())
    }

    fn open_child(
        &self,
        guard: &ImpersonationGuard,
        parent: Option<&OwnedHandle>,
        name: &[u16],
        id: u32,
    ) -> Result<Option<OwnedHandle>> {
        let node = self.nodes[id as usize].as_ref().unwrap();
        let reference = (u64::from(node.sequence) << 48) | u64::from(id);
        super::win_service::open_client_child(
            guard,
            parent,
            name,
            self.serial,
            reference,
            node.directory(),
        )
    }

    pub fn du(
        &self,
        path: &Path,
        opts: &DuOptions,
        auth: &CallerAuth,
        strict_acl: bool,
        cancel: &AtomicBool,
    ) -> Result<Option<Du>> {
        let start = Instant::now();
        let Some(root) = self.path_id(path) else {
            return Ok(None);
        };
        let node = self.nodes[root as usize].as_ref().unwrap();
        let guard = auth.impersonate()?;
        let root_handle = self.open_root(&guard, path, root)?;
        let (guard, root_handle) = if strict_acl {
            (Some(guard), root_handle)
        } else {
            drop(root_handle);
            drop(guard);
            (None, None)
        };
        let mut seen = Seen::new(self.nodes.len());
        seen.insert(root);
        let mut rows = DuRows::default();
        let excludes = Excludes::new(&opts.exclude_globs)?;
        let has_excludes = !opts.exclude_globs.is_empty();
        let totals = |n: &MftNode| {
            let mut t = n.totals();
            if opts.files_only_size && n.directory() {
                t.logical_bytes = 0;
                t.allocated_bytes = 0;
            }
            t
        };
        let mut rel = PathBuf::new();
        // Each frame accumulates its subtree once and passes the totals to its parent.
        struct DuFrame {
            id: u32,
            handle: Option<OwnedHandle>,
            sorted: Option<Vec<Edge>>,
            next: usize,
            totals: Totals,
            pushed_rel: bool,
        }
        let make_du_frame = |id: u32,
                             handle: Option<OwnedHandle>,
                             totals: Totals,
                             pushed_rel: bool| {
            let sorted = (opts.shell_order && self.children[id as usize].len() > 1).then(|| {
                let mut edges = self.children[id as usize].clone();
                // Match NTFS B-tree directory enumeration order (case-insensitive ordinal).
                edges.sort_unstable_by(|&a, &b| match (self.edge(id, a), self.edge(id, b)) {
                    (Some((_, sa)), Some((_, sb))) => ordinal_cmp(sa, sb).then_with(|| sa.cmp(sb)),
                    (Some(_), None) => std::cmp::Ordering::Less,
                    (None, Some(_)) => std::cmp::Ordering::Greater,
                    (None, None) => std::cmp::Ordering::Equal,
                });
                edges
            });
            DuFrame {
                id,
                handle,
                sorted,
                next: 0,
                totals,
                pushed_rel,
            }
        };
        let mut stack = vec![make_du_frame(root, root_handle, totals(node), false)];
        let mut order = Vec::new();
        let totals = loop {
            check_cancel(cancel)?;
            let depth = stack.len() - 1;
            let frame = stack.last_mut().unwrap();
            let id = frame.id;
            let next_edge = frame
                .sorted
                .as_deref()
                .unwrap_or(&self.children[id as usize])
                .get(frame.next)
                .copied();
            if let Some(e) = next_edge {
                let edge_idx = frame.next;
                frame.next += 1;
                let Some((child, name)) = self.edge(id, e) else {
                    continue;
                };
                let skip_hidden = if depth == 0 {
                    opts.skip_root_hidden.unwrap_or(opts.skip_hidden)
                } else {
                    opts.skip_hidden
                };
                if depth == 0 && opts.skip_root_dotfiles && name.first() == Some(&46)
                    || skip_hidden && child.attributes & FILE_ATTRIBUTE_HIDDEN != 0
                {
                    continue;
                }
                let need_rel = has_excludes || depth < opts.max_depth;
                if need_rel {
                    rel.push(OsString::from_wide(name));
                    if has_excludes && excludes.matches(&rel) {
                        rel.pop();
                        continue;
                    }
                }
                if (!opts.count_links || child.directory()) && !seen.insert(e.child) {
                    if need_rel {
                        rel.pop();
                    }
                    continue;
                }
                if opts.shell_order {
                    order.push(edge_idx);
                }
                let item = totals(child);
                if child.directory() {
                    let child_res = if let Some(g) = guard.as_ref() {
                        let parent_handle = stack.last().unwrap().handle.as_ref();
                        self.open_child(g, parent_handle, name, e.child)
                    } else {
                        Ok(None)
                    };
                    match child_res {
                        Ok(child_handle) => {
                            stack.push(make_du_frame(e.child, child_handle, item, need_rel))
                        }
                        Err(err) if err.downcast_ref::<io::Error>().is_some() => {
                            let mut unreadable = item;
                            unreadable.error_count += 1;
                            stack.last_mut().unwrap().totals.add(unreadable);
                            if depth < opts.max_depth {
                                if opts.shell_order {
                                    order.push(usize::MAX);
                                }
                                rows.collect(opts, &rel, depth + 1, true, unreadable, &order);
                                if opts.shell_order {
                                    order.pop();
                                }
                            }
                            if opts.shell_order {
                                order.pop();
                            }
                            if need_rel {
                                rel.pop();
                            }
                        }
                        Err(err) => return Err(err),
                    }
                } else {
                    stack.last_mut().unwrap().totals.add(item);
                    if depth < opts.max_depth {
                        rows.collect(opts, &rel, depth + 1, false, item, &order);
                    }
                    if opts.shell_order {
                        order.pop();
                    }
                    if need_rel {
                        rel.pop();
                    }
                }
            } else {
                let done = stack.pop().unwrap();
                let Some(parent) = stack.last_mut() else {
                    break done.totals;
                };
                parent.totals.add(done.totals);
                if depth <= opts.max_depth {
                    if opts.shell_order {
                        order.push(usize::MAX);
                    }
                    rows.collect(opts, &rel, depth, true, done.totals, &order);
                    if opts.shell_order {
                        order.pop();
                    }
                }
                if done.pushed_rel {
                    rel.pop();
                }
                if opts.shell_order {
                    order.pop();
                }
            }
        };
        Ok(Some(Du {
            backend: "mft".into(),
            path: path.to_string_lossy().into_owned(),
            totals,
            elapsed_ms: start.elapsed().as_millis() as u64,
            entries: rows.finish(),
        }))
    }
}

struct Aligned {
    ptr: std::ptr::NonNull<u8>,
    layout: std::alloc::Layout,
}
// The allocation has a single owner, like Vec<u8>.
unsafe impl Send for Aligned {}
impl Aligned {
    fn new(len: usize, alignment: usize) -> Result<Self> {
        let layout = std::alloc::Layout::from_size_align(len.max(1), alignment)?;
        let ptr = std::ptr::NonNull::new(unsafe { std::alloc::alloc_zeroed(layout) })
            .context("Cannot allocate NTFS read buffer")?;
        Ok(Self { ptr, layout })
    }
    fn bytes(&mut self) -> &mut [u8] {
        unsafe { std::slice::from_raw_parts_mut(self.ptr.as_ptr(), self.layout.size()) }
    }
}
impl Drop for Aligned {
    fn drop(&mut self) {
        unsafe { std::alloc::dealloc(self.ptr.as_ptr(), self.layout) }
    }
}

#[derive(Debug)]
struct MftRun {
    vcn: u64,
    lcn: u64,
    clusters: u64,
}
fn runs(attr: &[u8]) -> Result<Vec<MftRun>> {
    ensure!(attr[8] == 1, "NTFS metadata stream must be non-resident");
    let mut vcn = quad(attr, 16)?;
    let mut out = Vec::new();
    let offset = word(attr, 32)? as usize;
    ensure!(offset >= 64, "Invalid NTFS mapping pair offset");
    for r in mapping_pairs(attr.get(offset..).context("Missing NTFS runlist")?)? {
        out.push(MftRun {
            vcn,
            lcn: r.lcn.context("Sparse NTFS metadata stream")?,
            clusters: r.clusters,
        });
        vcn = vcn.checked_add(r.clusters).context("NTFS VCN overflow")?;
    }
    ensure!(
        vcn.checked_sub(1) == Some(quad(attr, 24)?),
        "Incomplete NTFS extent"
    );
    Ok(out)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
struct AttributeRef {
    kind: u32,
    reference: u64,
    instance: u16,
    lowest_vcn: u64,
    unnamed: bool,
}
fn attribute_list(mut list: &[u8]) -> Result<Vec<AttributeRef>> {
    let mut refs = Vec::new();
    while !list.is_empty() {
        let kind = dword(list, 0)?;
        if kind == u32::MAX {
            break;
        }
        let len = word(list, 4)? as usize;
        ensure!(
            len >= 26 && len <= list.len(),
            "Invalid NTFS attribute list"
        );
        refs.push(AttributeRef {
            kind,
            reference: quad(list, 16)?,
            instance: word(list, 24)?,
            lowest_vcn: quad(list, 8)?,
            unnamed: list[6] == 0,
        });
        list = &list[len..];
    }
    Ok(refs)
}

#[derive(Clone, Copy)]
struct Journal {
    id: u64,
    first: u64,
    next: u64,
}
fn usn_page(buf: &[u8], changed: &mut HashSet<u32>) -> Result<u64> {
    let next = quad(buf, 0)?;
    let mut page = &buf[8..];
    while !page.is_empty() {
        let len = dword(page, 0)? as usize;
        let rec = slice(page, 0, len)?;
        let (minimum, reason, name_len) = match word(rec, 4)? {
            2 => (60, 40, 56),
            3 => {
                ensure!(quad(rec, 16)? == 0, "128-bit file ID on an NTFS volume");
                (76, 56, 72)
            }
            _ => bail!("Unsupported USN record version"),
        };
        ensure!(
            len >= minimum && len.is_multiple_of(8),
            "Invalid USN record length"
        );
        let name_offset = word(rec, name_len + 2)? as usize;
        let size = word(rec, name_len)? as usize;
        ensure!(
            name_offset >= minimum && size.is_multiple_of(2),
            "Invalid USN name"
        );
        slice(rec, name_offset, size)?;
        // Include security, compression, stream and object changes as well as CLOSE.
        if dword(rec, reason)? != 0 {
            changed.insert(index(quad(rec, 8)?)?);
        }
        page = &page[len..];
    }
    Ok(next)
}

struct Volume {
    device: Box<dyn VolumeIo>,
    letter: u8,
    serial: u64,
    sector: usize,
    cluster: u64,
    record: usize,
    valid: u64,
    start_lcn: u64,
    clusters: u64,
}
trait VolumeIo: Send + Sync {
    fn read_at(&self, out: &mut [u8], offset: u64) -> io::Result<usize>;
    fn ioctl(&self, code: u32, input: &[u8], output: &mut [u8]) -> io::Result<usize>;
}
impl VolumeIo for File {
    fn read_at(&self, out: &mut [u8], offset: u64) -> io::Result<usize> {
        self.seek_read(out, offset)
    }
    fn ioctl(&self, code: u32, input: &[u8], output: &mut [u8]) -> io::Result<usize> {
        let mut received = 0;
        let input_ptr = if input.is_empty() {
            null_mut()
        } else {
            input.as_ptr().cast_mut().cast()
        };
        if unsafe {
            DeviceIoControl(
                self.as_raw_handle().cast(),
                code,
                input_ptr,
                input.len() as u32,
                output.as_mut_ptr().cast(),
                output.len() as u32,
                &mut received,
                null_mut(),
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(received as usize)
    }
}
fn volume_serial(letter: u8) -> Result<u64> {
    let root = [u16::from(letter), 58, 92, 0];
    if unsafe { GetDriveTypeW(root.as_ptr()) } == winapi::um::winbase::DRIVE_REMOTE {
        return Err(UnsupportedVolume.into());
    }
    let mut fs = [0; 32];
    let mut serial = 0;
    if unsafe {
        GetVolumeInformationW(
            root.as_ptr(),
            null_mut(),
            0,
            &mut serial,
            null_mut(),
            null_mut(),
            fs.as_mut_ptr(),
            fs.len() as u32,
        )
    } == 0
    {
        return Err(io::Error::last_os_error().into());
    }
    if fs[..5] != [78, 84, 70, 83, 0] {
        return Err(UnsupportedVolume.into());
    }
    Ok(serial.into())
}

impl Volume {
    fn open(letter: u8, serial: u64) -> Result<Self> {
        let name: Vec<_> = format!(r"\\.\{}:", char::from(letter))
            .encode_utf16()
            .chain([0])
            .collect();
        let h = unsafe {
            CreateFileW(
                name.as_ptr(),
                GENERIC_READ,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                null_mut(),
                OPEN_EXISTING,
                FILE_FLAG_SEQUENTIAL_SCAN,
                null_mut(),
            )
        };
        if h == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error().into());
        }
        let file = unsafe { File::from_raw_handle(h.cast()) };
        let mut handle_serial = 0u32;
        if unsafe {
            GetVolumeInformationByHandleW(
                file.as_raw_handle().cast(),
                null_mut(),
                0,
                &mut handle_serial,
                null_mut(),
                null_mut(),
                null_mut(),
                0,
            )
        } != 0
        {
            ensure!(
                u64::from(handle_serial) == serial,
                "NTFS volume serial changed during open"
            );
        }
        Self::from_device(letter, serial, Box::new(file))
    }
    fn from_device(letter: u8, serial: u64, device: Box<dyn VolumeIo>) -> Result<Self> {
        let mut buf = [0; 128];
        let len = device.ioctl(FSCTL_GET_NTFS_VOLUME_DATA, &[], &mut buf)?;
        let b = &buf[..len];
        let ntfs_serial = quad(b, 0)?;
        if ntfs_serial != 0 {
            ensure!(
                u64::from(ntfs_serial as u32) == serial,
                "NTFS volume serial mismatch"
            );
        }
        let v = Self {
            device,
            letter,
            serial,
            sector: dword(b, 40)? as usize,
            cluster: dword(b, 44)?.into(),
            record: dword(b, 48)? as usize,
            valid: quad(b, 56)?,
            start_lcn: quad(b, 64)?,
            clusters: quad(b, 16)?,
        };
        ensure!(
            v.sector.is_power_of_two()
                && (512..=65536).contains(&v.sector)
                && v.cluster.is_power_of_two()
                && (v.sector as u64..=CHUNK as u64).contains(&v.cluster)
                && v.record.is_power_of_two()
                && (512..=CHUNK).contains(&v.record)
                && v.valid.is_multiple_of(v.record as u64)
                && v.valid
                    <= v.clusters
                        .checked_mul(v.cluster)
                        .context("Invalid NTFS volume size")?
                && v.start_lcn < v.clusters,
            "Invalid NTFS volume geometry"
        );
        u32::try_from(v.valid / v.record as u64)
            .context("NTFS record index exceeds dense storage")?;
        Ok(v)
    }
    fn journal(&self) -> Result<Journal> {
        let mut out = [0; 128];
        let len = self.device.ioctl(FSCTL_QUERY_USN_JOURNAL, &[], &mut out)?;
        let b = &out[..len];
        Ok(Journal {
            id: quad(b, 0)?,
            first: quad(b, 8)?.max(quad(b, 24)?),
            next: quad(b, 16)?,
        })
    }
    // DASD handles can enforce sector alignment even without FILE_FLAG_NO_BUFFERING.
    fn physical(&self, offset: u64, dest: &mut [u8]) -> Result<()> {
        let sector = self.sector as u64;
        let lead = (offset % sector) as usize;
        if lead != 0
            || !dest.len().is_multiple_of(self.sector)
            || !(dest.as_ptr() as usize).is_multiple_of(self.sector)
        {
            let size = (lead + dest.len()).next_multiple_of(self.sector);
            let mut bounce = Aligned::new(size, self.sector)?;
            self.physical(offset - lead as u64, bounce.bytes())?;
            dest.copy_from_slice(&bounce.bytes()[lead..lead + dest.len()]);
        } else {
            let n = self.device.read_at(dest, offset)?;
            ensure!(n == dest.len(), "Short NTFS volume read");
        }
        Ok(())
    }
    fn stream(&self, runs: &[MftRun], mut offset: u64, mut out: &mut [u8]) -> Result<()> {
        let mut i = runs
            .partition_point(|r| r.vcn <= offset / self.cluster)
            .saturating_sub(1);
        while !out.is_empty() {
            let r = runs.get(i).context("Incomplete NTFS metadata runlist")?;
            ensure!(
                r.lcn
                    .checked_add(r.clusters)
                    .is_some_and(|end| end <= self.clusters),
                "NTFS run exceeds volume"
            );
            let within = offset
                .checked_sub(r.vcn.checked_mul(self.cluster).context("VCN overflow")?)
                .context("Gap in NTFS runlist")?;
            let available = (r.clusters * self.cluster)
                .checked_sub(within)
                .context("Gap in NTFS extent")?;
            ensure!(available > 0, "Empty NTFS extent");
            let n = (out.len() as u64).min(available) as usize;
            let (part, tail) = out.split_at_mut(n);
            self.physical(r.lcn * self.cluster + within, part)?;
            out = tail;
            offset += n as u64;
            i += 1;
        }
        Ok(())
    }
    fn list(&self, attr: &[u8]) -> Result<Vec<AttributeRef>> {
        if attr[8] == 0 {
            return attribute_list(resident(attr)?);
        }
        let length = quad(attr, 48)?;
        ensure!(length <= 256 * 1024, "Oversized NTFS attribute list");
        let mut buf = vec![0; length as usize];
        self.stream(&runs(attr)?, 0, &mut buf)?;
        attribute_list(&buf)
    }
    fn driver_record(&self, id: u32) -> Result<Option<Vec<u8>>> {
        let mut out = vec![0; self.record + size_of::<NTFS_FILE_RECORD_OUTPUT_BUFFER>()];
        let n = self.device.ioctl(
            FSCTL_GET_NTFS_FILE_RECORD,
            &u64::from(id).to_le_bytes(),
            &mut out,
        )?;
        let out = &out[..n];
        // The driver returns the nearest *lower* in-use record for a deleted slot.
        if index(quad(out, 0)?)? != id {
            return Ok(None);
        }
        ensure!(
            dword(out, 8)? as usize == self.record,
            "Wrong NTFS record length"
        );
        Ok(Some(slice(out, 12, self.record)?.to_vec()))
    }
    fn parse(&self, record: &mut [u8], driver: bool) -> Result<Option<Parsed>> {
        let Some(mut parsed) = parse_record(record, self.sector, driver)? else {
            return Ok(None);
        };
        if parsed.node.reparse() && parsed.node.tag.is_none() {
            attributes(record, |ty, attr| {
                if ty == 0xc0 && attr[8] == 1 && quad(attr, 16)? == 0 {
                    let mut tag = [0; 4];
                    self.stream(&runs(attr)?, 0, &mut tag)?;
                    parsed.node.tag = Some(u32::from_le_bytes(tag));
                }
                Ok(())
            })?;
        }
        Ok(Some(parsed))
    }
    fn extension(&self, reference: u64, base: u64) -> Result<(Vec<u8>, MftNode)> {
        let mut bytes = self
            .driver_record(index(reference)?)?
            .context("Missing NTFS extension record")?;
        let part = self
            .parse(&mut bytes, true)?
            .context("Unused NTFS extension record")?;
        ensure!(
            part.base == base && part.node.sequence == (reference >> 48) as u16,
            "Reused NTFS extension record"
        );
        Ok((bytes, part.node))
    }
    fn mft_runs(&self) -> Result<Vec<MftRun>> {
        let mut zero = vec![0; self.record];
        self.physical(self.start_lcn * self.cluster, &mut zero)?;
        let parsed = match self.parse(&mut zero, false) {
            Ok(Some(parsed)) => parsed,
            _ => {
                zero = self
                    .driver_record(0)?
                    .context("Missing NTFS MFT record zero")?;
                self.parse(&mut zero, true)?
                    .context("Missing NTFS MFT record zero")?
            }
        };
        ensure!(parsed.base == 0, "Invalid NTFS MFT base record");
        let base = u64::from(parsed.node.sequence) << 48;
        let mut result = Vec::new();
        let mut refs = Vec::new();
        attributes(&zero, |ty, a| {
            if ty == DATA && a[9] == 0 {
                result.extend(runs(a)?);
            }
            if ty == ATTR_LIST {
                refs = self.list(a)?;
            }
            Ok(())
        })?;
        let extensions: HashSet<_> = refs
            .iter()
            .filter(|r| r.kind == DATA && r.unnamed && r.reference != base)
            .map(|r| r.reference)
            .collect();
        for reference in extensions {
            let (bytes, _) = self.extension(reference, base)?;
            attributes(&bytes, |ty, a| {
                if ty == DATA && a[9] == 0 {
                    let instance = word(a, 14)?;
                    let vcn = quad(a, 16)?;
                    ensure!(
                        refs.iter().any(|r| r.kind == DATA
                            && r.reference == reference
                            && r.instance == instance
                            && r.lowest_vcn == vcn
                            && r.unnamed),
                        "Unlisted NTFS MFT extent"
                    );
                    result.extend(runs(a)?);
                }
                Ok(())
            })?;
        }
        result.sort_unstable_by_key(|r| r.vcn);
        let mut end = 0u64;
        for r in &result {
            ensure!(r.vcn == end, "Missing or overlapping NTFS MFT extent");
            end = end.checked_add(r.clusters).context("MFT extent overflow")?;
        }
        ensure!(
            end >= self.valid.div_ceil(self.cluster),
            "NTFS MFT extents do not cover valid data"
        );
        Ok(result)
    }
    fn snapshot(&self, cancel: &AtomicBool) -> Result<VolumeIndex> {
        static WORKERS: OnceLock<std::result::Result<rayon::ThreadPool, String>> = OnceLock::new();
        let workers = WORKERS
            .get_or_init(|| super::pool("fs-mft").map_err(|e| e.to_string()))
            .as_ref()
            .map_err(|e| anyhow::anyhow!("{e}"))?;
        // A bridge worker holding the volume lock must not steal another request
        // for the same volume while waiting for its parallel MFT scan.
        let (send, receive) = std::sync::mpsc::sync_channel(1);
        workers.in_place_scope(|scope| {
            scope.spawn(move |_| {
                let _ = send.send(self.read_graph(cancel));
            });
            receive.recv().context("NTFS parser stopped")?
        })
    }
    fn read_graph(&self, cancel: &AtomicBool) -> Result<VolumeIndex> {
        let runs = self.mft_runs()?;
        let count = usize::try_from(self.valid / self.record as u64)?;
        let mut nodes = Vec::new();
        nodes.try_reserve_exact(count)?;
        nodes.resize_with(count, || None);
        let per_chunk = CHUNK / self.record;
        let buffers = Mutex::new(Vec::<Aligned>::new());
        // par_bridge advances this iterator serially. The next physical read
        // overlaps parsing, with at most one aligned buffer per parser thread.
        let reader = nodes
            .chunks_mut(per_chunk)
            .enumerate()
            .map(|(i, slots)| -> Result<_> {
                check_cancel(cancel)?;
                let mut buf = match buffers.lock().unwrap().pop() {
                    Some(buf) => buf,
                    None => Aligned::new(CHUNK, self.sector)?,
                };
                self.stream(
                    &runs,
                    i as u64 * CHUNK as u64,
                    &mut buf.bytes()[..slots.len() * self.record],
                )?;
                Ok((i * per_chunk, slots, buf))
            });
        let extensions = reader
            .par_bridge()
            .map(|chunk| -> Result<Vec<Parsed>> {
                let (first, slots, mut buf) = chunk?;
                check_cancel(cancel)?;
                let mut parts = Vec::new();
                for (j, (slot, bytes)) in slots
                    .iter_mut()
                    .zip(buf.bytes().chunks_exact_mut(self.record))
                    .enumerate()
                {
                    let parsed = match self.parse(bytes, false) {
                        Ok(p) => p,
                        Err(_) => match self.driver_record((first + j) as u32)? {
                            Some(mut live) => self.parse(&mut live, true)?,
                            None => None,
                        },
                    };
                    if let Some(p) = parsed {
                        if p.base == 0 {
                            *slot = Some(p.node);
                        } else {
                            parts.push(p);
                        }
                    }
                }
                buffers.lock().unwrap().push(buf);
                Ok(parts)
            })
            .collect::<Result<Vec<_>>>()?;
        VolumeIndex::build(
            self.letter,
            self.serial,
            nodes,
            extensions.into_iter().flatten().collect(),
            cancel,
        )
    }
    fn live(&self, id: u32) -> Result<Option<MftNode>> {
        for attempt in 0..2 {
            let Some(mut bytes) = self.driver_record(id)? else {
                return Ok(None);
            };
            let Some(mut p) = self.parse(&mut bytes, true)? else {
                return Ok(None);
            };
            if p.base != 0 {
                return Ok(None);
            }
            let base = (u64::from(p.node.sequence) << 48) | u64::from(id);
            let mut extensions = HashSet::new();
            attributes(&bytes, |ty, a| {
                if ty == ATTR_LIST {
                    extensions.extend(
                        self.list(a)?
                            .into_iter()
                            .filter(|r| r.reference != base && matches!(r.kind, 0x30 | DATA | 0xc0))
                            .map(|r| r.reference),
                    );
                }
                Ok(())
            })?;
            let mut stale = false;
            for reference in extensions {
                match self.extension(reference, base) {
                    Ok((_, ext)) => p.node.merge(ext),
                    Err(_) if attempt == 0 => {
                        stale = true;
                        break;
                    }
                    Err(e) => return Err(e),
                }
            }
            if !stale {
                return Ok(Some(p.node));
            }
        }
        Ok(None)
    }
    fn sync_usn(
        &self,
        graph: &mut VolumeIndex,
        mark: &mut Journal,
        cancel: &AtomicBool,
    ) -> Result<()> {
        self.sync_usn_bounded(graph, mark, None, None, cancel)
    }
    fn read_usn_updates(
        &self,
        start_mark: Journal,
        max_changes: Option<usize>,
        max_pages: Option<usize>,
        cancel: &AtomicBool,
    ) -> Result<(u64, Vec<(u32, Option<MftNode>)>)> {
        let end = self.journal()?;
        ensure!(
            start_mark.id == end.id && (end.first..=end.next).contains(&start_mark.next),
            "NTFS journal reset or wrapped"
        );
        if start_mark.next == end.next {
            return Ok((start_mark.next, Vec::new()));
        }
        let mut cursor = start_mark.next;
        let mut changed = HashSet::new();
        let mut page = vec![0; 256 * 1024];
        let mut pages_read = 0usize;
        while cursor < end.next {
            check_cancel(cancel)?;
            if max_pages.is_some_and(|cap| pages_read >= cap) {
                return Err(UsnCatchupOverflow.into());
            }
            // READ_USN_JOURNAL_DATA_V1, nonblocking and including unclosed files.
            let mut request = [0; 48];
            request[..8].copy_from_slice(&cursor.to_le_bytes());
            request[8..12].copy_from_slice(&u32::MAX.to_le_bytes());
            request[32..40].copy_from_slice(&start_mark.id.to_le_bytes());
            request[40..42].copy_from_slice(&2u16.to_le_bytes());
            request[42..44].copy_from_slice(&3u16.to_le_bytes());
            let n = self
                .device
                .ioctl(FSCTL_READ_USN_JOURNAL, &request, &mut page)?;
            pages_read += 1;
            let next = usn_page(&page[..n], &mut changed)?;
            if max_changes.is_some_and(|cap| changed.len() > cap) {
                return Err(UsnCatchupOverflow.into());
            }
            ensure!(next > cursor, "NTFS journal stopped before watermark");
            cursor = next;
        }
        let mut updates = Vec::with_capacity(changed.len());
        for id in changed {
            check_cancel(cancel)?;
            updates.push((id, self.live(id)?));
        }
        Ok((cursor, updates))
    }
    fn sync_usn_bounded(
        &self,
        graph: &mut VolumeIndex,
        mark: &mut Journal,
        max_changes: Option<usize>,
        max_pages: Option<usize>,
        cancel: &AtomicBool,
    ) -> Result<()> {
        let (cursor, updates) = self.read_usn_updates(*mark, max_changes, max_pages, cancel)?;
        if cursor != mark.next {
            graph.apply_updates(updates)?;
            mark.next = cursor;
        }
        Ok(())
    }
}

struct Cached {
    volume: Volume,
    graph: VolumeIndex,
    mark: Journal,
}
#[derive(Default)]
struct GateState {
    readers: usize,
    writer: bool,
    writers_waiting: usize,
    publish_gen: u64,
}
#[derive(Default)]
struct Slot {
    gate: Mutex<GateState>,
    cv: Condvar,
    cached: RwLock<Option<Cached>>,
    nodes: AtomicUsize,
    warming: AtomicBool,
}
enum WarmRead<'a> {
    Hit(SlotReadGuard<'a>, u64),
    Cold(u64),
    Busy,
}
enum SlotAccess<'a> {
    Read(SlotReadGuard<'a>, u64),
    Write(SlotWriteGuard<'a>),
}
struct SlotReadGuard<'a> {
    guard: Option<RwLockReadGuard<'a, Option<Cached>>>,
    slot: &'a Slot,
}
impl<'a> SlotReadGuard<'a> {
    fn get(&self) -> Option<&Cached> {
        self.guard.as_ref().unwrap().as_ref()
    }
}
impl Drop for SlotReadGuard<'_> {
    fn drop(&mut self) {
        self.guard.take();
        let mut g = self.slot.gate.lock().unwrap();
        g.readers -= 1;
        if g.readers == 0 && g.writers_waiting > 0 {
            self.slot.cv.notify_all();
        }
    }
}
struct SlotWriteGuard<'a> {
    guard: Option<RwLockWriteGuard<'a, Option<Cached>>>,
    slot: &'a Slot,
    gen_at_acquire: u64,
    released: bool,
}
impl<'a> SlotWriteGuard<'a> {
    fn get_mut(&mut self) -> &mut Option<Cached> {
        self.guard.as_mut().unwrap()
    }
    fn finish_publish(mut self) {
        self.guard.take();
        let mut g = self.slot.gate.lock().unwrap();
        g.writer = false;
        g.publish_gen = g.publish_gen.wrapping_add(1);
        self.slot.cv.notify_all();
        self.released = true;
    }
    fn downgrade(mut self) -> Result<SlotReadGuard<'a>> {
        // Drop the write lock and acquire the read lock while `gate.writer == true`,
        // preventing any other writer from intervening before readers are woken.
        self.guard.take();
        let read = self
            .slot
            .cached
            .try_read()
            .map_err(|_| anyhow::anyhow!("NTFS volume state unavailable"))?;
        let slot = self.slot;
        {
            let mut g = slot.gate.lock().unwrap();
            g.writer = false;
            g.readers += 1;
            g.publish_gen = g.publish_gen.wrapping_add(1);
            slot.cv.notify_all();
        }
        self.released = true;
        Ok(SlotReadGuard {
            guard: Some(read),
            slot,
        })
    }
}
impl Drop for SlotWriteGuard<'_> {
    fn drop(&mut self) {
        if self.released {
            return;
        }
        self.guard.take();
        let mut g = self.slot.gate.lock().unwrap();
        g.writer = false;
        self.slot.cv.notify_all();
    }
}
impl Slot {
    fn finish_read_locked(
        &self,
        mut g: std::sync::MutexGuard<'_, GateState>,
    ) -> Result<(SlotReadGuard<'_>, u64)> {
        g.readers += 1;
        let publish_gen = g.publish_gen;
        drop(g);
        let guard = match self.cached.try_read() {
            Ok(guard) => guard,
            Err(_) => {
                let mut g = self.gate.lock().unwrap();
                g.readers -= 1;
                self.cv.notify_all();
                bail!("NTFS volume state unavailable");
            }
        };
        Ok((
            SlotReadGuard {
                guard: Some(guard),
                slot: self,
            },
            publish_gen,
        ))
    }
    fn try_acquire_read_if_warm(&self) -> WarmRead<'_> {
        let g = self.gate.lock().unwrap();
        if g.writer || g.writers_waiting > 0 {
            return WarmRead::Busy;
        }
        if self.nodes.load(Ordering::Relaxed) == 0 {
            return WarmRead::Cold(g.publish_gen);
        }
        match self.finish_read_locked(g) {
            Ok((read, publish_gen)) => WarmRead::Hit(read, publish_gen),
            Err(_) => WarmRead::Busy,
        }
    }
    fn acquire_read(&self, cancel: &AtomicBool) -> Result<(SlotReadGuard<'_>, u64)> {
        let mut g = self.gate.lock().unwrap();
        while g.writer || g.writers_waiting > 0 {
            if cancel.load(Ordering::Relaxed) {
                bail!("Operation aborted");
            }
            let (next, _) = self.cv.wait_timeout(g, Duration::from_millis(10)).unwrap();
            g = next;
        }
        check_cancel(cancel)?;
        self.finish_read_locked(g)
    }
    fn acquire_write_or_fresh_read_with(
        &self,
        cancel: &AtomicBool,
        observed_gen: u64,
        deadline: Option<Instant>,
    ) -> Result<Option<SlotAccess<'_>>> {
        let mut g = self.gate.lock().unwrap();
        if !g.writer && g.publish_gen != observed_gen && g.writers_waiting == 0 {
            check_cancel(cancel)?;
            let (read, publish_gen) = self.finish_read_locked(g)?;
            return Ok(Some(SlotAccess::Read(read, publish_gen)));
        }
        if deadline.is_some() && self.warming.load(Ordering::Acquire) {
            return Ok(None);
        }
        g.writers_waiting += 1;
        loop {
            if cancel.load(Ordering::Relaxed) {
                g.writers_waiting -= 1;
                if g.writers_waiting == 0 {
                    self.cv.notify_all();
                }
                bail!("Operation aborted");
            }
            if !g.writer && g.publish_gen != observed_gen {
                g.writers_waiting -= 1;
                if g.writers_waiting == 0 {
                    self.cv.notify_all();
                }
                let (read, publish_gen) = self.finish_read_locked(g)?;
                return Ok(Some(SlotAccess::Read(read, publish_gen)));
            }
            if !g.writer && g.readers == 0 {
                break;
            }
            if let Some(end) = deadline {
                if self.warming.load(Ordering::Acquire) || Instant::now() >= end {
                    g.writers_waiting -= 1;
                    if g.writers_waiting == 0 {
                        self.cv.notify_all();
                    }
                    return Ok(None);
                }
            }
            let wait = deadline.map_or(Duration::from_millis(10), |end| {
                end.saturating_duration_since(Instant::now())
                    .min(Duration::from_millis(10))
                    .max(Duration::from_millis(1))
            });
            let (next, _) = self.cv.wait_timeout(g, wait).unwrap();
            g = next;
        }
        g.writers_waiting -= 1;
        if cancel.load(Ordering::Relaxed) {
            self.cv.notify_all();
            bail!("Operation aborted");
        }
        g.writer = true;
        let gen_at_acquire = g.publish_gen;
        drop(g);
        let guard = match self.cached.try_write() {
            Ok(guard) => guard,
            Err(_) => {
                let mut g = self.gate.lock().unwrap();
                g.writer = false;
                self.cv.notify_all();
                bail!("NTFS volume state unavailable");
            }
        };
        Ok(Some(SlotAccess::Write(SlotWriteGuard {
            guard: Some(guard),
            slot: self,
            gen_at_acquire,
            released: false,
        })))
    }
    fn acquire_write(&self, cancel: &AtomicBool) -> Result<SlotWriteGuard<'_>> {
        let mut g = self.gate.lock().unwrap();
        g.writers_waiting += 1;
        while g.writer || g.readers > 0 {
            if cancel.load(Ordering::Relaxed) {
                g.writers_waiting -= 1;
                if g.writers_waiting == 0 {
                    self.cv.notify_all();
                }
                bail!("Operation aborted");
            }
            let (next, _) = self.cv.wait_timeout(g, Duration::from_millis(10)).unwrap();
            g = next;
        }
        g.writers_waiting -= 1;
        if cancel.load(Ordering::Relaxed) {
            self.cv.notify_all();
            bail!("Operation aborted");
        }
        g.writer = true;
        let gen_at_acquire = g.publish_gen;
        drop(g);
        let guard = match self.cached.try_write() {
            Ok(guard) => guard,
            Err(_) => {
                let mut g = self.gate.lock().unwrap();
                g.writer = false;
                self.cv.notify_all();
                bail!("NTFS volume state unavailable");
            }
        };
        Ok(SlotWriteGuard {
            guard: Some(guard),
            slot: self,
            gen_at_acquire,
            released: false,
        })
    }
    fn acquire_write_or_fresh_read(
        &self,
        cancel: &AtomicBool,
        observed_gen: u64,
    ) -> Result<SlotAccess<'_>> {
        self.acquire_write_or_fresh_read_with(cancel, observed_gen, None)
            .map(|opt| opt.expect("unbounded write wait always yields access"))
    }
}
#[derive(Default)]
pub(super) struct NtfsVolumeManager {
    volumes: Mutex<VecDeque<(u8, Instant, Arc<Slot>)>>,
    syncs: Arc<AtomicU64>,
    #[cfg(test)]
    fixture: Option<VolumeIndex>,
}
pub(super) fn local() -> &'static NtfsVolumeManager {
    static MANAGER: OnceLock<NtfsVolumeManager> = OnceLock::new();
    MANAGER.get_or_init(Default::default)
}
struct WarmerReservation;
impl WarmerReservation {
    fn try_acquire() -> Option<Self> {
        ACTIVE_WARMERS
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |cur| {
                (cur < MAX_ACTIVE_WARMERS).then_some(cur + 1)
            })
            .ok()
            .map(|_| Self)
    }
}
impl Drop for WarmerReservation {
    fn drop(&mut self) {
        ACTIVE_WARMERS.fetch_sub(1, Ordering::AcqRel);
    }
}

impl NtfsVolumeManager {
    pub fn evict_idle(&self) {
        let evicted: Vec<Arc<Slot>> = {
            let mut volumes = self.volumes.lock().unwrap();
            let mut dropped = Vec::new();
            let mut i = 0;
            while i < volumes.len() {
                if volumes[i].1.elapsed() >= IDLE && Arc::strong_count(&volumes[i].2) == 1 {
                    if let Some((_, _, slot)) = volumes.remove(i) {
                        dropped.push(slot);
                    }
                } else {
                    i += 1;
                }
            }
            dropped
        };
        drop(evicted);
    }
    pub fn stats(&self) -> serde_json::Value {
        let (mut volumes, mut nodes) = (0, 0);
        for (_, _, slot) in self.volumes.lock().unwrap().iter() {
            let count = slot.nodes.load(Ordering::Relaxed);
            if count != 0 {
                volumes += 1;
                nodes += count;
            }
        }
        #[cfg(test)]
        if let Some(g) = &self.fixture {
            volumes += 1;
            nodes += g.count;
        }
        serde_json::json!({"backend":"mft","loaded_volumes":volumes,"total_mft_nodes":nodes,"usn_sync_count":self.syncs.load(Ordering::Relaxed)})
    }
    pub fn query<T>(
        &self,
        path: &Path,
        cancel: &AtomicBool,
        query: impl FnOnce(&VolumeIndex) -> Result<Option<T>>,
    ) -> Result<Option<T>> {
        self.query_with(path, QueryPolicy::default(), cancel, None, query)
    }
    pub fn query_with<T>(
        &self,
        path: &Path,
        policy: QueryPolicy,
        cancel: &AtomicBool,
        service_stop: Option<&'static AtomicBool>,
        query: impl FnOnce(&VolumeIndex) -> Result<Option<T>>,
    ) -> Result<Option<T>> {
        check_cancel(cancel)?;
        let letter = drive(path)?;
        #[cfg(test)]
        if let Some(fixture) = &self.fixture {
            return query(fixture);
        }
        let serial = volume_serial(letter)?;
        self.query_volume_with(
            letter,
            serial,
            policy,
            cancel,
            service_stop,
            move || Volume::open(letter, serial),
            query,
        )
    }
    #[allow(clippy::too_many_arguments)]
    fn spawn_warm(
        &self,
        letter: u8,
        serial: u64,
        start_gen: u64,
        slot: &Arc<Slot>,
        reserved: Option<WarmerReservation>,
        service_stop: Option<&'static AtomicBool>,
        open: impl Fn() -> Result<Volume> + Send + Sync + 'static,
    ) {
        if slot
            .warming
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return;
        }
        let Some(reservation) = reserved.or_else(WarmerReservation::try_acquire) else {
            slot.warming.store(false, Ordering::Release);
            return;
        };
        let slot_for_thread = Arc::clone(slot);
        let syncs = Arc::clone(&self.syncs);
        let builder = std::thread::Builder::new().name(format!("mft-warm-{}", char::from(letter)));
        if builder
            .spawn(move || {
                let slot = slot_for_thread;
                struct WarmGuard(Arc<Slot>, #[allow(dead_code)] WarmerReservation);
                impl Drop for WarmGuard {
                    fn drop(&mut self) {
                        self.0.warming.store(false, Ordering::Release);
                    }
                }
                static NEVER_STOP: AtomicBool = AtomicBool::new(false);
                let _guard = WarmGuard(Arc::clone(&slot), reservation);
                let stop = service_stop.unwrap_or(&NEVER_STOP);
                if stop.load(Ordering::Relaxed) {
                    return;
                }
                // If a warm graph already exists for this serial (e.g. after a bulk USN burst),
                // read USN journal and changed MFT records OUTSIDE the slot write lock, then
                // briefly take the write lock only to validate generation/watermark and apply.
                let catchup_base = match slot.try_acquire_read_if_warm() {
                    WarmRead::Hit(read, obs_gen) => read
                        .get()
                        .and_then(|v| (v.graph.serial == serial).then_some((obs_gen, v.mark))),
                    WarmRead::Busy => return,
                    WarmRead::Cold(_) => None,
                };
                if let Some((obs_gen, start_mark)) = catchup_base {
                    if let Ok(volume) = open()
                        && let Ok((new_cursor, updates)) =
                            volume.read_usn_updates(start_mark, None, None, stop)
                    {
                        if let Ok(mut write) = slot.acquire_write(stop) {
                            if write.gen_at_acquire == obs_gen
                                && let Some(v) = write.get_mut().as_mut()
                                && v.graph.serial == serial
                                && v.mark.id == start_mark.id
                                && v.mark.next == start_mark.next
                            {
                                if new_cursor == start_mark.next
                                    || v.graph.apply_updates(updates).is_ok()
                                {
                                    v.mark.next = new_cursor;
                                    slot.nodes.store(v.graph.count, Ordering::Relaxed);
                                    syncs.fetch_add(1, Ordering::Relaxed);
                                    write.finish_publish();
                                    return;
                                }
                                *write.get_mut() = None;
                                slot.nodes.store(0, Ordering::Relaxed);
                            } else {
                                // Another writer already advanced/replaced this slot.
                                return;
                            }
                        } else {
                            return;
                        }
                    } else if stop.load(Ordering::Relaxed) {
                        return;
                    }
                }
                // Build the full snapshot OUTSIDE the slot write lock so readers never block.
                for attempt in 0..2 {
                    if stop.load(Ordering::Relaxed) {
                        return;
                    }
                    let Ok(volume) = open() else { return };
                    let Some(mut mark) = volume.journal().ok() else {
                        return;
                    };
                    let Ok(mut graph) = volume.snapshot(stop) else {
                        return;
                    };
                    if stop.load(Ordering::Relaxed) {
                        return;
                    }
                    if volume
                        .sync_usn_bounded(&mut graph, &mut mark, None, None, stop)
                        .is_err()
                    {
                        if attempt == 0 && !stop.load(Ordering::Relaxed) {
                            continue;
                        }
                        return;
                    }
                    if let Ok(mut write) = slot.acquire_write(stop) {
                        // Never overwrite a newer publish (e.g. a drive letter rebound while warming).
                        if write.gen_at_acquire == start_gen {
                            let count = graph.count;
                            *write.get_mut() = Some(Cached {
                                volume,
                                graph,
                                mark,
                            });
                            slot.nodes.store(count, Ordering::Relaxed);
                            syncs.fetch_add(1, Ordering::Relaxed);
                            write.finish_publish();
                        }
                    }
                    return;
                }
            })
            .is_err()
        {
            slot.warming.store(false, Ordering::Release);
        }
    }
    #[cfg(test)]
    fn query_volume<T>(
        &self,
        letter: u8,
        serial: u64,
        cancel: &AtomicBool,
        open: impl Fn() -> Result<Volume> + Send + Sync + 'static,
        query: impl FnOnce(&VolumeIndex) -> Result<Option<T>>,
    ) -> Result<Option<T>> {
        self.query_volume_with(
            letter,
            serial,
            QueryPolicy::default(),
            cancel,
            None,
            open,
            query,
        )
    }
    #[allow(clippy::too_many_arguments)]
    fn query_volume_with<T>(
        &self,
        letter: u8,
        serial: u64,
        policy: QueryPolicy,
        cancel: &AtomicBool,
        service_stop: Option<&'static AtomicBool>,
        open: impl Fn() -> Result<Volume> + Send + Sync + 'static,
        query: impl FnOnce(&VolumeIndex) -> Result<Option<T>>,
    ) -> Result<Option<T>> {
        let mut evicted: Option<Arc<Slot>> = None;
        let mut pre_reserved: Option<WarmerReservation> = None;
        let slot = {
            let mut volumes = self.volumes.lock().unwrap();
            if let Some(at) = volumes.iter().position(|v| v.0 == letter) {
                let (_, _, existing) = volumes.remove(at).unwrap();
                volumes.push_back((letter, Instant::now(), existing.clone()));
                existing
            } else if policy.warm_only {
                if !policy.trigger_warm {
                    return Ok(None);
                }
                // Reserve a background warmer budget slot atomically BEFORE evicting any hot LRU
                // volume so concurrent cold probes cannot evict hot volumes and then fail reservation.
                let Some(reservation) = WarmerReservation::try_acquire() else {
                    return Ok(None);
                };
                if volumes.len() == 4 {
                    let Some(idle) = volumes
                        .iter()
                        .position(|(_, _, s)| Arc::strong_count(s) == 1)
                    else {
                        return Ok(None);
                    };
                    evicted = volumes.remove(idle).map(|(_, _, s)| s);
                }
                pre_reserved = Some(reservation);
                let fresh = Arc::new(Slot::default());
                volumes.push_back((letter, Instant::now(), fresh.clone()));
                fresh
            } else {
                if volumes.len() == 4 {
                    let Some(idle) = volumes
                        .iter()
                        .position(|(_, _, s)| Arc::strong_count(s) == 1)
                    else {
                        return Ok(None);
                    };
                    evicted = volumes.remove(idle).map(|(_, _, s)| s);
                }
                let fresh = Arc::new(Slot::default());
                volumes.push_back((letter, Instant::now(), fresh.clone()));
                fresh
            }
        };
        // Drop any evicted volume index OUTSIDE the volumes mutex.
        drop(evicted);
        if policy.warm_only {
            if slot.warming.load(Ordering::Acquire) {
                return Ok(None);
            }
            let (read, observed_gen) = match slot.try_acquire_read_if_warm() {
                WarmRead::Hit(read, observed_gen) => (read, observed_gen),
                WarmRead::Busy => return Ok(None),
                WarmRead::Cold(start_gen) => {
                    if policy.trigger_warm {
                        self.spawn_warm(
                            letter,
                            serial,
                            start_gen,
                            &slot,
                            pre_reserved,
                            service_stop,
                            open,
                        );
                    }
                    return Ok(None);
                }
            };
            let needs_usn = if let Some(v) = read.get()
                && v.graph.serial == serial
            {
                match v.volume.journal() {
                    Ok(end) if end.id == v.mark.id && end.next == v.mark.next => {
                        self.syncs.fetch_add(1, Ordering::Relaxed);
                        return query(&v.graph);
                    }
                    Ok(end)
                        if end.id == v.mark.id && (end.first..=end.next).contains(&v.mark.next) =>
                    {
                        true
                    }
                    _ => false,
                }
            } else {
                false
            };
            drop(read);
            if !needs_usn {
                if policy.trigger_warm {
                    self.spawn_warm(
                        letter,
                        serial,
                        observed_gen,
                        &slot,
                        pre_reserved,
                        service_stop,
                        open,
                    );
                }
                return Ok(None);
            }
            let deadline = Some(Instant::now() + WARM_LOCK_WAIT);
            let mut obs = observed_gen;
            let mut write = loop {
                match slot.acquire_write_or_fresh_read_with(cancel, obs, deadline)? {
                    None => return Ok(None),
                    Some(SlotAccess::Read(read, publish_gen)) => {
                        obs = publish_gen;
                        if let Some(v) = read.get()
                            && v.graph.serial == serial
                            && v.volume
                                .journal()
                                .ok()
                                .is_some_and(|end| end.id == v.mark.id && end.next == v.mark.next)
                        {
                            self.syncs.fetch_add(1, Ordering::Relaxed);
                            return query(&v.graph);
                        }
                        if deadline.is_some_and(|end| Instant::now() >= end) {
                            return Ok(None);
                        }
                    }
                    Some(SlotAccess::Write(write)) => break write,
                }
            };
            check_cancel(cancel)?;
            if let Some(v) = write.get_mut().as_mut()
                && v.graph.serial == serial
            {
                match v.volume.sync_usn_bounded(
                    &mut v.graph,
                    &mut v.mark,
                    Some(WARM_USN_CHANGE_LIMIT),
                    Some(WARM_USN_MAX_PAGES),
                    cancel,
                ) {
                    Ok(()) => {
                        self.syncs.fetch_add(1, Ordering::Relaxed);
                        slot.nodes.store(v.graph.count, Ordering::Relaxed);
                        let read = write.downgrade()?;
                        return query(&read.get().unwrap().graph);
                    }
                    Err(e) if cancel.load(Ordering::Relaxed) => return Err(e),
                    Err(e) if e.is::<UsnCatchupOverflow>() => {
                        let start_gen = write.gen_at_acquire;
                        drop(write);
                        if policy.trigger_warm {
                            self.spawn_warm(
                                letter,
                                serial,
                                start_gen,
                                &slot,
                                pre_reserved,
                                service_stop,
                                open,
                            );
                        }
                        return Ok(None);
                    }
                    Err(_) => {
                        *write.get_mut() = None;
                        slot.nodes.store(0, Ordering::Relaxed);
                    }
                }
            }
            let start_gen = write.gen_at_acquire;
            drop(write);
            if policy.trigger_warm {
                self.spawn_warm(
                    letter,
                    serial,
                    start_gen,
                    &slot,
                    pre_reserved,
                    service_stop,
                    open,
                );
            }
            return Ok(None);
        }
        let mut observed_gen = 0u64;
        // Fast concurrent shared-read path: if the cached graph is already at the latest
        // USN watermark, run immediately in parallel with other readers on the same volume.
        if slot.nodes.load(Ordering::Relaxed) != 0 {
            let (read, publish_gen) = slot.acquire_read(cancel)?;
            observed_gen = publish_gen;
            if let Some(v) = read.get()
                && v.graph.serial == serial
                && v.volume
                    .journal()
                    .ok()
                    .is_some_and(|end| end.id == v.mark.id && end.next == v.mark.next)
            {
                self.syncs.fetch_add(1, Ordering::Relaxed);
                return query(&v.graph);
            }
        }
        let mut write = loop {
            match slot.acquire_write_or_fresh_read(cancel, observed_gen)? {
                SlotAccess::Read(read, publish_gen) => {
                    observed_gen = publish_gen;
                    if let Some(v) = read.get()
                        && v.graph.serial == serial
                        && v.volume
                            .journal()
                            .ok()
                            .is_some_and(|end| end.id == v.mark.id && end.next == v.mark.next)
                    {
                        self.syncs.fetch_add(1, Ordering::Relaxed);
                        return query(&v.graph);
                    }
                }
                SlotAccess::Write(write) => break write,
            }
        };
        check_cancel(cancel)?;
        if let Some(v) = write.get_mut().as_mut() {
            if v.graph.serial == serial {
                match v.volume.sync_usn(&mut v.graph, &mut v.mark, cancel) {
                    Ok(()) => {
                        self.syncs.fetch_add(1, Ordering::Relaxed);
                        slot.nodes.store(v.graph.count, Ordering::Relaxed);
                        let read = write.downgrade()?;
                        return query(&read.get().unwrap().graph);
                    }
                    Err(e) if cancel.load(Ordering::Relaxed) => {
                        // Cancellation occurs before graph mutation; retain the warm graph.
                        return Err(e);
                    }
                    Err(_) => {}
                }
            }
            *write.get_mut() = None;
            slot.nodes.store(0, Ordering::Relaxed);
            check_cancel(cancel)?;
        }
        // A wrap during the initial census requires another complete snapshot.
        for attempt in 0..2 {
            let volume = open()?;
            let watermark = volume.journal().ok();
            let mut graph = volume.snapshot(cancel)?;
            check_cancel(cancel)?;
            let Some(mut mark) = watermark else {
                drop(write);
                return query(&graph);
            };
            if let Err(e) = volume.sync_usn(&mut graph, &mut mark, cancel) {
                check_cancel(cancel)?;
                if attempt == 0 {
                    continue;
                }
                return Err(e);
            }
            self.syncs.fetch_add(1, Ordering::Relaxed);
            slot.nodes.store(graph.count, Ordering::Relaxed);
            *write.get_mut() = Some(Cached {
                volume,
                graph,
                mark,
            });
            let read = write.downgrade()?;
            return query(&read.get().unwrap().graph);
        }
        unreachable!()
    }
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use winapi::shared::winerror::{ERROR_JOURNAL_ENTRY_DELETED, ERROR_JOURNAL_NOT_ACTIVE};

    static RUN: AtomicBool = AtomicBool::new(false);
    const EPOCH: u64 = 116_444_736_000_000_000;
    fn w(b: &mut [u8], at: usize, n: u16) {
        b[at..at + 2].copy_from_slice(&n.to_le_bytes());
    }
    fn d(b: &mut [u8], at: usize, n: u32) {
        b[at..at + 4].copy_from_slice(&n.to_le_bytes());
    }
    fn q(b: &mut [u8], at: usize, n: u64) {
        b[at..at + 8].copy_from_slice(&n.to_le_bytes());
    }
    fn reference(id: u32) -> u64 {
        (1 << 48) | u64::from(id)
    }
    fn resident_attr(ty: u32, value: &[u8]) -> Vec<u8> {
        let len = (24 + value.len()).next_multiple_of(8);
        let mut a = vec![0; len];
        d(&mut a, 0, ty);
        d(&mut a, 4, len as u32);
        d(&mut a, 16, value.len() as u32);
        w(&mut a, 20, 24);
        a[24..24 + value.len()].copy_from_slice(value);
        a
    }
    fn standard(attrs: u32) -> Vec<u8> {
        let mut v = [0; 72];
        q(&mut v, 8, EPOCH + 123);
        d(&mut v, 32, attrs);
        resident_attr(0x10, &v)
    }
    fn name(parent: u32, text: &str, namespace: u8) -> Vec<u8> {
        let units: Vec<_> = text.encode_utf16().collect();
        let mut v = vec![0; 66 + units.len() * 2];
        q(&mut v, 0, reference(parent));
        v[64] = units.len() as u8;
        v[65] = namespace;
        for (i, c) in units.into_iter().enumerate() {
            w(&mut v, 66 + i * 2, c);
        }
        resident_attr(0x30, &v)
    }
    fn data(vcn: u64, last: u64, pairs: &[u8], logical: u64, allocated: u64) -> Vec<u8> {
        let len = (72 + pairs.len()).next_multiple_of(8);
        let mut a = vec![0; len];
        d(&mut a, 0, DATA);
        d(&mut a, 4, len as u32);
        a[8] = 1;
        q(&mut a, 16, vcn);
        q(&mut a, 24, last);
        w(&mut a, 32, 72);
        q(&mut a, 40, allocated);
        q(&mut a, 48, logical);
        q(&mut a, 56, logical);
        a[72..72 + pairs.len()].copy_from_slice(pairs);
        a
    }
    fn list_item(ty: u32, id: u32, vcn: u64, instance: u16) -> Vec<u8> {
        let mut v = vec![0; 32];
        d(&mut v, 0, ty);
        w(&mut v, 4, 32);
        q(&mut v, 8, vcn);
        q(&mut v, 16, reference(id));
        w(&mut v, 24, instance);
        v
    }
    fn record(id: u32, dir: bool, base: u64, attrs: Vec<Vec<u8>>) -> Vec<u8> {
        let mut b = vec![0; 1024];
        b[..4].copy_from_slice(b"FILE");
        w(&mut b, 4, 48);
        w(&mut b, 6, 3);
        w(&mut b, 16, 1);
        w(&mut b, 20, 56);
        w(&mut b, 22, if dir { 3 } else { 1 });
        d(&mut b, 28, 1024);
        q(&mut b, 32, base);
        d(&mut b, 44, id);
        let mut at = 56;
        for (i, mut a) in attrs.into_iter().enumerate() {
            w(&mut a, 14, i as u16);
            b[at..at + a.len()].copy_from_slice(&a);
            at += a.len();
        }
        d(&mut b, at, u32::MAX);
        d(&mut b, 24, (at + 8) as u32);
        w(&mut b, 48, 0xaa55);
        for n in 1..=2 {
            let original = word(&b, n * 512 - 2).unwrap();
            w(&mut b, 48 + 2 * n, original);
            w(&mut b, n * 512 - 2, 0xaa55);
        }
        b
    }
    fn records() -> HashMap<u32, Vec<u8>> {
        let mut compressed = data(0, 15, &[0x11, 2, 80, 0x01, 14, 0], 8192, 8192);
        w(&mut compressed, 12, 0x8001);
        w(&mut compressed, 34, 4);
        q(&mut compressed, 64, 1024);
        HashMap::from([
            (
                ROOT,
                record(ROOT, true, 0, vec![standard(FILE_ATTRIBUTE_DIRECTORY)]),
            ),
            (
                16,
                record(16, true, 0, vec![name(ROOT, "Lab", 1), standard(0)]),
            ),
            (
                17,
                record(17, true, 0, vec![name(16, "nested", 1), standard(0)]),
            ),
            (
                18,
                record(
                    18,
                    false,
                    0,
                    vec![
                        standard(0),
                        name(16, "alpha", 1),
                        name(16, "ALPHA~1", 2),
                        name(17, "alias", 0),
                        resident_attr(DATA, &[0x6a; 450]),
                    ],
                ),
            ),
            (
                19,
                record(
                    19,
                    false,
                    0,
                    vec![
                        name(16, "large", 3),
                        standard(FILE_ATTRIBUTE_COMPRESSED),
                        resident_attr(
                            ATTR_LIST,
                            &[list_item(DATA, 30, 0, 0), list_item(0x30, 30, 0, 1)].concat(),
                        ),
                    ],
                ),
            ),
            (
                20,
                record(
                    20,
                    true,
                    0,
                    vec![
                        standard(FILE_ATTRIBUTE_REPARSE_POINT),
                        name(16, "junction", 1),
                        resident_attr(0xc0, &IO_REPARSE_TAG_MOUNT_POINT.to_le_bytes()),
                    ],
                ),
            ),
            (
                21,
                record(
                    21,
                    false,
                    0,
                    vec![name(20, "unreachable", 1), resident_attr(DATA, b"hidden")],
                ),
            ),
            (
                22,
                record(
                    22,
                    false,
                    0,
                    vec![
                        name(16, "symlink", 1),
                        resident_attr(0xc0, &IO_REPARSE_TAG_SYMLINK.to_le_bytes()),
                    ],
                ),
            ),
            (
                23,
                record(
                    23,
                    false,
                    0,
                    vec![
                        name(16, "dense", 1),
                        standard(0),
                        data(0, 7, &[0x11, 8, 64, 0], 2048, 4096),
                    ],
                ),
            ),
            (
                30,
                record(
                    30,
                    false,
                    reference(19),
                    vec![compressed, name(17, "large-link", 1)],
                ),
            ),
        ])
    }
    fn graph() -> VolumeIndex {
        let mut nodes: Vec<_> = (0..32).map(|_| None).collect();
        let mut ext = Vec::new();
        for (id, mut b) in records() {
            let p = parse_record(&mut b, 512, false).unwrap().unwrap();
            if p.base == 0 {
                nodes[id as usize] = Some(p.node);
            } else {
                ext.push(p);
            }
        }
        VolumeIndex::build(b'Q', 42, nodes, ext, &RUN).unwrap()
    }
    pub(in crate::fs) fn fixture_manager() -> NtfsVolumeManager {
        NtfsVolumeManager {
            fixture: Some(graph()),
            ..Default::default()
        }
    }
    #[test]
    fn restores_sector_trailers_and_decodes_base_and_extension_attributes() {
        let mut raw = records().remove(&18).unwrap();
        assert_eq!(word(&raw, 510).unwrap(), 0xaa55);
        assert_eq!(word(&raw, 1022).unwrap(), 0xaa55);
        let mut torn = raw.clone();
        torn[1022] ^= 1;
        assert!(parse_record(&mut torn, 512, false).is_err());
        let node = parse_record(&mut raw, 512, false).unwrap().unwrap().node;
        assert_eq!(word(&raw, 510).unwrap(), 0x6a6a);
        assert_eq!(word(&raw, 1022).unwrap(), 0);
        assert_eq!(node.sizes, Some((450, 456)));
        for (len, alloc) in [(0usize, 0u64), (1, 8), (7, 8), (8, 8), (9, 16)] {
            let mut r = record(
                25,
                false,
                0,
                vec![
                    standard(0),
                    name(16, "r", 1),
                    resident_attr(DATA, &vec![0x55; len]),
                ],
            );
            let parsed = parse_record(&mut r, 512, false).unwrap().unwrap().node;
            assert_eq!(parsed.sizes, Some((len as u64, alloc)));
        }
        assert_eq!(node.links.len(), 2);
        let entry = node.entry(&node.links[0].name, 18, 42);
        assert_eq!(entry.mtime_ns, 12300);
        assert_eq!(entry.nlink, Some(2));
        assert_eq!(entry.file_id, Some((42, reference(18))));
        assert!(parse_record(&mut raw, 512, true).is_ok());
        let g = graph();
        let n = g.nodes[19].as_ref().unwrap();
        assert_eq!(n.sizes, Some((8192, 1024)));
        assert_eq!(n.attributes, FILE_ATTRIBUTE_COMPRESSED);
        assert_eq!(n.links.len(), 2);
        assert_eq!(
            g.nodes[20].as_ref().unwrap().tag,
            Some(IO_REPARSE_TAG_MOUNT_POINT)
        );
        assert_eq!(
            g.nodes[22].as_ref().unwrap().tag,
            Some(IO_REPARSE_TAG_SYMLINK)
        );
        let mut deleted = records().remove(&16).unwrap();
        w(&mut deleted, 22, 0);
        assert!(parse_record(&mut deleted, 512, false).unwrap().is_none());
    }
    #[test]
    fn signed_mapping_pairs_include_sparse_holes_and_multibyte_negative_deltas() {
        let r = mapping_pairs(&[
            0x21, 3, 0x2c, 1, 0x01, 4, 0x21, 2, 0x38, 0xff, 0x11, 1, 0xfa, 0,
        ])
        .unwrap();
        assert_eq!(
            r.iter().map(|r| (r.lcn, r.clusters)).collect::<Vec<_>>(),
            [(Some(300), 3), (None, 4), (Some(100), 2), (Some(94), 1)]
        );
        for bad in [
            &[0x11, 1, 0xff, 0][..],
            &[0x91, 1, 0],
            &[0x11, 0, 9, 0],
            &[0x11, 3],
        ] {
            assert!(mapping_pairs(bad).is_err());
        }
    }
    #[test]
    fn graph_walk_preserves_links_and_du_counts_each_record_once() {
        let g = graph();
        let root = Path::new(r"Q:\lab");
        assert_eq!(g.resolve_path(&["lAb", "NESTED", "alias"]), Some(18));
        assert_eq!(g.resolve_path(&["Lab", "junction", "unreachable"]), None);
        assert_eq!(g.resolve_path(&["lab", "ALPHA~1"]), None);
        let auth = CallerAuth::TestBypass;
        assert!(g.ls_dir(Path::new(r"R:\Lab"), &auth).unwrap().is_none());
        assert!(
            g.ls_dir(Path::new(r"Q:\Lab\junction"), &auth)
                .unwrap()
                .is_none()
        );
        let ls = g.ls_dir(root, &auth).unwrap().unwrap();
        assert_eq!(ls.len(), 6);
        assert!(ls.iter().any(|i| i.name == "symlink" && i.is_symlink));
        for strict in [false, true] {
            let walk = g.walk_tree(root, &auth, strict, &RUN).unwrap().unwrap();
            assert_eq!(walk.len(), 8);
            assert!(walk.iter().any(|r| r.info.name == "alias" && r.parent != 0));
            assert!(!walk.iter().any(|r| r.info.name == "unreachable"));
            let mut opts = DuOptions {
                max_depth: 2,
                limit: 99,
                ..Default::default()
            };
            let du = g.du(root, &opts, &auth, strict, &RUN).unwrap().unwrap();
            assert_eq!((du.totals.file_count, du.totals.dir_count), (5, 2));
            assert_eq!(
                (du.totals.logical_bytes, du.totals.allocated_bytes),
                (10690, 5576)
            );
            assert_eq!(du.entries.iter().find(|e| !e.is_dir).unwrap().path, "dense");
            opts.apparent_size = true;
            let du = g.du(root, &opts, &auth, strict, &RUN).unwrap().unwrap();
            assert_eq!(
                du.entries.iter().find(|e| !e.is_dir).unwrap().logical_bytes,
                8192
            );
            opts.max_depth = 1;
            opts.include_files = false;
            opts.limit = 1;
            let du = g.du(root, &opts, &auth, strict, &RUN).unwrap().unwrap();
            assert_eq!(du.entries.len(), 1);
            assert_eq!(du.entries[0].path, "nested");
            opts.max_depth = 0;
            assert!(
                g.du(root, &opts, &auth, strict, &RUN)
                    .unwrap()
                    .unwrap()
                    .entries
                    .is_empty()
            );
            assert!(
                g.walk_tree(root, &auth, strict, &AtomicBool::new(true))
                    .is_err()
            );
        }
    }
    #[test]
    fn powershell_mft_descends_in_ntfs_order_after_listing_each_directory() {
        let mut g = graph();
        g.nodes[17].as_mut().unwrap().links[0].name = "part_1".encode_utf16().collect();
        let dir = g.nodes[20].as_mut().unwrap();
        dir.links[0].name = "part.1".encode_utf16().collect();
        dir.tag = None;
        dir.attributes = FILE_ATTRIBUTE_DIRECTORY;
        let opts = TreeQueryOptions {
            entry_kind: "files".into(),
            powershell_order: true,
            ..Default::default()
        };
        for strict in [false, true] {
            let r = g
                .query_tree(
                    Path::new(r"Q:\Lab"),
                    &opts,
                    &CallerAuth::TestBypass,
                    strict,
                    &RUN,
                )
                .unwrap()
                .unwrap();
            let mut subtrees: Vec<_> = r
                .entries
                .iter()
                .filter_map(|e| e.rel_path.split_once('/').map(|(dir, _)| dir))
                .collect();
            subtrees.dedup();
            assert_eq!(subtrees, ["part.1", "part_1"]);
        }
    }

    #[test]
    fn mft_keeps_system_and_hidden_filters_independent_for_tree_and_du() {
        let mut g = graph();
        let path = Path::new(r"Q:\Lab");
        let auth = CallerAuth::TestBypass;
        g.nodes[23].as_mut().unwrap().attributes = FILE_ATTRIBUTE_SYSTEM | FILE_ATTRIBUTE_ARCHIVE;
        let mut o = TreeQueryOptions {
            skip_win_hidden: true,
            ..Default::default()
        };
        let has_dense = |o: &TreeQueryOptions| {
            g.query_tree(path, o, &auth, false, &RUN)
                .unwrap()
                .unwrap()
                .entries
                .into_iter()
                .any(|e| e.rel_path == "dense" && !e.is_hidden)
        };
        assert!(has_dense(&o));
        o.skip_win_system = true;
        assert!(!has_dense(&o));
        let du = g
            .du(
                path,
                &DuOptions {
                    skip_hidden: true,
                    ..Default::default()
                },
                &auth,
                false,
                &RUN,
            )
            .unwrap()
            .unwrap();
        assert!(du.entries.iter().any(|e| e.path == "dense"));
    }

    #[test]
    fn mft_tree_aggregates_and_excludes_subtrees_before_hardlink_dedup() {
        let g = graph();
        let path = Path::new(r"Q:\Lab");
        let auth = CallerAuth::TestBypass;
        let mut o = TreeQueryOptions {
            entry_kind: "files".into(),
            sort_by: "size".into(),
            descending: true,
            limit: Some(1),
            ..Default::default()
        };
        for strict in [false, true] {
            let r = g
                .query_tree(path, &o, &auth, strict, &RUN)
                .unwrap()
                .unwrap();
            assert_eq!(r.entries.len(), 1);
            assert_eq!(r.entries[0].size, 8192);
            assert!(!r.truncated);
            let mut count_o = o.clone();
            count_o.mode = "count".into();
            let r = g
                .query_tree(path, &count_o, &auth, strict, &RUN)
                .unwrap()
                .unwrap();
            assert!(r.total_matched > 1 && r.entries.is_empty());
            let opts = DuOptions {
                exclude_globs: vec!["nested".into(), "dense".into()],
                ..Default::default()
            };
            let r = g.du(path, &opts, &auth, strict, &RUN).unwrap().unwrap();
            assert_eq!(r.totals.dir_count, 1);
            assert!(r.entries.iter().all(|e| e.path != "dense"));
        }
        let _ = &mut o;
    }
    fn usn(version: u16, id: u32) -> Vec<u8> {
        let (size, reason, name) = if version == 2 {
            (64, 40, 56)
        } else {
            (80, 56, 72)
        };
        let mut b = vec![0; size];
        d(&mut b, 0, size as u32);
        w(&mut b, 4, version);
        q(&mut b, 8, reference(id));
        d(&mut b, reason, 0x8000_0001);
        w(&mut b, name, 2);
        w(&mut b, name + 2, (name + 4) as u16);
        w(&mut b, name + 4, 120);
        b
    }
    #[test]
    fn usn_v2_v3_decode_full_references_and_reject_truncated_buffers() {
        let mut page = 200u64.to_le_bytes().to_vec();
        page.extend(usn(2, 18));
        page.extend(usn(3, 19));
        page.extend(usn(2, 18));
        let mut ids = HashSet::new();
        assert_eq!(usn_page(&page, &mut ids).unwrap(), 200);
        assert_eq!(ids, HashSet::from([18, 19]));
        assert!(usn_page(&page[..page.len() - 1], &mut ids).is_err());
        page[8 + 64 + 16] = 1;
        assert!(usn_page(&page, &mut ids).is_err());
    }

    // The test volume puts record 5 across two runs. The second run is described
    // by an extension of record zero, itself referenced by a non-resident list.
    struct Disk {
        image: Vec<u8>,
        valid: usize,
        transfers: Vec<usize>,
        cancel_on_chunk: Option<Arc<AtomicBool>>,
        rename_on_read: bool,
        live: HashMap<u32, Vec<u8>>,
        mark: Option<Journal>,
        changes: Vec<u8>,
        reads: Vec<u32>,
        opens: u32,
        fail_read: bool,
        journal_queries: usize,
    }
    #[derive(Clone)]
    struct Device(Arc<Mutex<Disk>>);
    impl Device {
        fn new() -> Self {
            let mut live = records();
            const COUNT: u64 = 32;
            let first = data(0, 10, &[0x11, 11, 4, 0], COUNT * 1024, COUNT * 1024);
            let second = data(11, 63, &[0x11, 53, 40, 0], 0, 0);
            let list = [list_item(DATA, 0, 0, 0), list_item(DATA, 31, 11, 0)].concat();
            let mut list_attr = data(0, 0, &[0x11, 1, 110, 0], list.len() as u64, 512);
            d(&mut list_attr, 0, ATTR_LIST);
            live.insert(0, record(0, false, 0, vec![first, list_attr]));
            live.insert(31, record(31, false, reference(0), vec![second]));
            let mut flat = vec![0; COUNT as usize * 1024];
            for (&id, b) in &live {
                flat[id as usize * 1024..(id as usize + 1) * 1024].copy_from_slice(b);
            }
            let mut image = vec![0; 128 * 512];
            image[4 * 512..15 * 512].copy_from_slice(&flat[..11 * 512]);
            image[40 * 512..93 * 512].copy_from_slice(&flat[11 * 512..]);
            image[110 * 512..110 * 512 + list.len()].copy_from_slice(&list);
            Self(Arc::new(Mutex::new(Disk {
                image,
                valid: 32768,
                transfers: Vec::new(),
                cancel_on_chunk: None,
                rename_on_read: false,
                live,
                mark: Some(Journal {
                    id: 7,
                    first: 10,
                    next: 100,
                }),
                changes: vec![],
                reads: vec![],
                opens: 0,
                fail_read: false,
                journal_queries: 0,
            })))
        }
        fn query(&self, m: &NtfsVolumeManager) -> Result<Vec<DirEntryInfo>> {
            let dev = self.clone();
            m.query_volume(
                b'Q',
                42,
                &RUN,
                move || Volume::from_device(b'Q', 42, Box::new(dev.clone())),
                |g| g.ls_dir(Path::new(r"Q:\Lab"), &CallerAuth::TestBypass),
            )?
            .context("Fixture directory missing")
        }
    }
    impl VolumeIo for Device {
        fn read_at(&self, out: &mut [u8], offset: u64) -> io::Result<usize> {
            let mut disk = self.0.lock().unwrap();
            assert!(
                disk.journal_queries > 0,
                "watermark must precede the first MFT read"
            );
            assert!(offset.is_multiple_of(512) && out.len().is_multiple_of(512));
            assert!((out.as_ptr() as usize).is_multiple_of(512));
            out.copy_from_slice(&disk.image[offset as usize..offset as usize + out.len()]);
            disk.transfers.push(out.len());
            if out.len() == CHUNK
                && let Some(flag) = &disk.cancel_on_chunk
            {
                flag.store(true, Ordering::Relaxed);
            }
            if std::mem::take(&mut disk.rename_on_read) {
                disk.live.insert(
                    18,
                    record(18, false, 0, vec![name(16, "renamed-during-scan", 1)]),
                );
                disk.mark.as_mut().unwrap().next += 1;
                disk.changes = usn(2, 18);
            }
            Ok(out.len())
        }
        fn ioctl(&self, code: u32, input: &[u8], out: &mut [u8]) -> io::Result<usize> {
            let mut disk = self.0.lock().unwrap();
            match code {
                FSCTL_GET_NTFS_VOLUME_DATA => {
                    disk.opens += 1;
                    q(out, 16, disk.image.len() as u64 / 512);
                    d(out, 40, 512);
                    d(out, 44, 512);
                    d(out, 48, 1024);
                    q(out, 56, disk.valid as u64);
                    q(out, 64, 4);
                    Ok(96)
                }
                FSCTL_QUERY_USN_JOURNAL => {
                    disk.journal_queries += 1;
                    let j = disk.mark.ok_or_else(|| {
                        io::Error::from_raw_os_error(ERROR_JOURNAL_NOT_ACTIVE as i32)
                    })?;
                    q(out, 0, j.id);
                    q(out, 8, j.first);
                    q(out, 16, j.next);
                    q(out, 24, j.first);
                    Ok(56)
                }
                FSCTL_GET_NTFS_FILE_RECORD => {
                    let id = quad(input, 0).unwrap() as u32;
                    disk.reads.push(id);
                    let (&returned, b) = disk
                        .live
                        .iter()
                        .filter(|(n, _)| **n <= id)
                        .max_by_key(|(n, _)| *n)
                        .unwrap();
                    q(out, 0, reference(returned));
                    d(out, 8, 1024);
                    out[12..1036].copy_from_slice(b);
                    Ok(1036)
                }
                FSCTL_READ_USN_JOURNAL => {
                    assert_eq!(quad(input, 16).unwrap(), 0);
                    assert_eq!(quad(input, 24).unwrap(), 0);
                    assert_eq!((word(input, 40).unwrap(), word(input, 42).unwrap()), (2, 3));
                    if std::mem::take(&mut disk.fail_read) {
                        return Err(io::Error::from_raw_os_error(
                            ERROR_JOURNAL_ENTRY_DELETED as i32,
                        ));
                    }
                    q(out, 0, disk.mark.unwrap().next);
                    out[8..8 + disk.changes.len()].copy_from_slice(&disk.changes);
                    Ok(8 + disk.changes.len())
                }
                _ => panic!("Unexpected volume control code {code}"),
            }
        }
    }
    #[test]
    fn fragmented_mft_live_updates_deletion_reuse_and_journal_reloads() {
        let device = Device::new();
        let m = NtfsVolumeManager::default();
        assert_eq!(device.query(&m).unwrap().len(), 6);
        {
            let mut d = device.0.lock().unwrap();
            assert_eq!(d.reads, [31]);
            d.reads.clear();
            d.live.remove(&18);
            d.live.insert(
                23,
                record(
                    23,
                    false,
                    0,
                    vec![name(17, "moved", 1), resident_attr(DATA, b"new")],
                ),
            );
            d.live.insert(
                40,
                record(
                    40,
                    false,
                    0,
                    vec![name(16, "created", 1), resident_attr(DATA, b"added")],
                ),
            );
            d.changes = [usn(2, 18), usn(3, 23), usn(2, 23), usn(3, 19), usn(2, 40)].concat();
            d.mark.as_mut().unwrap().next = 200;
        }
        let ls = device.query(&m).unwrap();
        assert!(
            ls.iter()
                .any(|e| e.name == "created" && e.logical_size == 5)
        );
        assert!(!ls.iter().any(|e| e.name == "alpha" || e.name == "dense"));
        assert!(
            ls.iter()
                .any(|e| e.name == "large" && e.allocated_size == 1024)
        );
        {
            let mut d = device.0.lock().unwrap();
            d.reads.sort_unstable();
            assert_eq!(d.reads, [18, 19, 23, 30, 40]);
            assert_eq!(d.opens, 1);
            d.mark.as_mut().unwrap().id += 1;
        }
        assert_eq!(device.query(&m).unwrap().len(), 6);
        {
            let mut d = device.0.lock().unwrap();
            assert_eq!(d.opens, 2);
            d.mark.as_mut().unwrap().next += 1;
            d.fail_read = true;
        }
        device.query(&m).unwrap();
        {
            let mut d = device.0.lock().unwrap();
            assert_eq!(d.opens, 3);
            d.mark = None;
        }
        device.query(&m).unwrap();
        device.query(&m).unwrap();
        assert_eq!(device.0.lock().unwrap().opens, 5);
        assert_eq!(m.stats()["loaded_volumes"], 0);
    }
    #[test]
    fn initial_snapshot_replays_changes_since_the_pre_read_watermark() {
        let device = Device::new();
        device.0.lock().unwrap().rename_on_read = true;
        let list = device.query(&NtfsVolumeManager::default()).unwrap();
        assert!(list.iter().any(|e| e.name == "renamed-during-scan"));
        assert!(!list.iter().any(|e| e.name == "alpha"));
    }

    #[test]
    fn streams_four_mib_chunks_in_order_and_cancels_between_transfers() {
        let device = Device::new();
        let last = (2 * CHUNK / 1024) as u32;
        {
            let mut disk = device.0.lock().unwrap();
            let valid = 2 * CHUNK + 1024;
            let clusters = (valid / 512) as u16;
            let pairs = [0x12, clusters as u8, (clusters >> 8) as u8, 4, 0];
            let mft = data(
                0,
                u64::from(clusters) - 1,
                &pairs,
                valid as u64,
                valid as u64,
            );
            disk.live.insert(0, record(0, false, 0, vec![mft]));
            disk.live.insert(
                last,
                record(last, false, 0, vec![name(16, "last-chunk", 1)]),
            );
            let mut image = vec![0; 2048 + valid];
            for (&id, b) in &disk.live {
                let start = 2048 + id as usize * 1024;
                image[start..start + 1024].copy_from_slice(b);
            }
            disk.image = image;
            disk.valid = valid;
        }
        let list = device.query(&NtfsVolumeManager::default()).unwrap();
        assert!(list.iter().any(|e| e.name == "last-chunk"));
        let flag = Arc::new(AtomicBool::new(false));
        {
            let mut disk = device.0.lock().unwrap();
            assert_eq!(disk.transfers, [1024, CHUNK, CHUNK, 1024]);
            disk.transfers.clear();
            disk.cancel_on_chunk = Some(flag.clone());
        }
        let m = NtfsVolumeManager::default();
        let dev = device.clone();
        let result = m.query_volume(
            b'Q',
            42,
            &flag,
            move || Volume::from_device(b'Q', 42, Box::new(dev.clone())),
            |_| Ok(Some(())),
        );
        assert!(result.is_err());
        assert_eq!(device.0.lock().unwrap().transfers, [1024, CHUNK]);
        assert_eq!(m.stats()["loaded_volumes"], 0);
    }

    #[test]
    fn cache_evicts_four_volume_lru_and_releases_idle_indexes() {
        let m = NtfsVolumeManager::default();
        let device = Device::new();
        for letter in b'A'..=b'E' {
            let dev = device.clone();
            m.query_volume(
                letter,
                42,
                &RUN,
                move || Volume::from_device(letter, 42, Box::new(dev.clone())),
                |_| Ok(Some(())),
            )
            .unwrap();
        }
        assert_eq!(m.stats()["loaded_volumes"], 4);
        let mut cache = m.volumes.lock().unwrap();
        assert_eq!(cache.front().unwrap().0, b'B');
        for (_, time, _) in cache.iter_mut() {
            *time -= IDLE;
        }
        drop(cache);
        m.evict_idle();
        assert_eq!(m.stats()["total_mft_nodes"], 0);
    }

    #[test]
    fn dirty_driver_record_accepts_live_trailer_while_raw_disk_still_rejects_torn() {
        let mut raw = record(16, false, 0, vec![name(ROOT, "live.log", 1)]);
        // Simulate a dirty in-memory driver record whose restored trailer diverged from stale USA backup.
        fixup(&mut raw, 512, false).unwrap();
        let mut dirty = raw.clone();
        w(&mut dirty, 510, 0xBEEF);
        assert!(parse_record(&mut dirty.clone(), 512, false).is_err());
        let parsed = parse_record(&mut dirty, 512, true).unwrap().unwrap();
        assert_eq!(
            parsed.node.links[0].name.as_ref(),
            [108, 105, 118, 101, 46, 108, 111, 103]
        );
        assert_eq!(word(&dirty, 510).unwrap(), 0xBEEF);
    }

    #[test]
    fn rw_gate_runs_same_volume_readers_concurrently_and_preserves_warm_graph_on_cancel() {
        use std::sync::Barrier;
        let device = Device::new();
        let m = NtfsVolumeManager::default();
        assert_eq!(device.query(&m).unwrap().len(), 6);
        assert_eq!(device.0.lock().unwrap().opens, 1);

        // Two readers on the same warm volume must overlap inside their query closures.
        let barrier = Arc::new(Barrier::new(2));
        std::thread::scope(|s| {
            for _ in 0..2 {
                let d = device.clone();
                let b = Arc::clone(&barrier);
                let m = &m;
                s.spawn(move || {
                    let dev = d.clone();
                    let count = m
                        .query_volume(
                            b'Q',
                            42,
                            &RUN,
                            move || Volume::from_device(b'Q', 42, Box::new(dev.clone())),
                            |g| {
                                b.wait();
                                Ok(Some(
                                    g.ls_dir(Path::new(r"Q:\Lab"), &CallerAuth::TestBypass)?
                                        .unwrap()
                                        .len(),
                                ))
                            },
                        )
                        .unwrap()
                        .unwrap();
                    assert_eq!(count, 6);
                });
            }
        });
        assert_eq!(device.0.lock().unwrap().opens, 1);

        // Cancelling during USN sync must NOT evict the warm graph.
        {
            let mut d = device.0.lock().unwrap();
            d.mark.as_mut().unwrap().next = 200;
            d.changes = usn(2, 18);
        }
        let cancelled = AtomicBool::new(true);
        let dev = device.clone();
        let res = m.query_volume(
            b'Q',
            42,
            &cancelled,
            move || Volume::from_device(b'Q', 42, Box::new(dev.clone())),
            |_| Ok(Some(())),
        );
        assert!(res.is_err());
        assert_eq!(m.stats()["loaded_volumes"], 1);
        assert_eq!(device.0.lock().unwrap().opens, 1);

        // Subsequent uncancelled query syncs incrementally without reopening or re-snapshotting.
        assert_eq!(device.query(&m).unwrap().len(), 6);
        assert_eq!(device.0.lock().unwrap().opens, 1);
    }

    #[test]
    fn warm_only_returns_immediately_on_cold_triggers_background_warm_and_hits_hot_cache() {
        let device = Device::new();
        let m = NtfsVolumeManager::default();
        let policy = QueryPolicy {
            warm_only: true,
            trigger_warm: true,
        };
        let dev = device.clone();
        let cold = m
            .query_volume_with(
                b'Q',
                42,
                policy,
                &RUN,
                None,
                move || Volume::from_device(b'Q', 42, Box::new(dev.clone())),
                |g| g.ls_dir(Path::new(r"Q:\Lab"), &CallerAuth::TestBypass),
            )
            .unwrap();
        assert!(
            cold.is_none(),
            "cold warm_only query must return None immediately"
        );

        // Wait for coalesced background warmer to publish the snapshot (with 10ms yield sleep).
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut hot = None;
        while Instant::now() < deadline {
            let dev = device.clone();
            if let Some(entries) = m
                .query_volume_with(
                    b'Q',
                    42,
                    policy,
                    &RUN,
                    None,
                    move || Volume::from_device(b'Q', 42, Box::new(dev.clone())),
                    |g| g.ls_dir(Path::new(r"Q:\Lab"), &CallerAuth::TestBypass),
                )
                .unwrap()
            {
                hot = Some(entries);
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(
            hot.expect("background warmer should publish volume").len(),
            6
        );
        assert_eq!(device.0.lock().unwrap().opens, 1);

        // Incremental dirty USN catch-up succeeds under warm_only without re-opening the volume.
        {
            let mut d = device.0.lock().unwrap();
            d.mark.as_mut().unwrap().next = 200;
            d.changes = usn(2, 18);
        }
        let dev = device.clone();
        let refreshed = m
            .query_volume_with(
                b'Q',
                42,
                policy,
                &RUN,
                None,
                move || Volume::from_device(b'Q', 42, Box::new(dev.clone())),
                |g| g.ls_dir(Path::new(r"Q:\Lab"), &CallerAuth::TestBypass),
            )
            .unwrap()
            .unwrap();
        assert_eq!(refreshed.len(), 6);
        assert_eq!(device.0.lock().unwrap().opens, 1);
    }

    #[test]
    fn apply_updates_rejects_invalid_parent_without_partial_mutation() {
        let mut g = graph();
        let orig_count = g.count;
        let orig_18_exists = g.nodes[18].is_some();
        let bad_node = MftNode {
            sequence: 1,
            links: vec![Link {
                parent: (1u64 << 40) | 16, // overflows u32 index!
                name: "bad".encode_utf16().collect(),
            }],
            ..Default::default()
        };
        let err = g.apply_updates(vec![(18, None), (99, Some(bad_node))]);
        assert!(err.is_err());
        assert_eq!(g.count, orig_count);
        assert_eq!(g.nodes[18].is_some(), orig_18_exists);
        assert!(g.nodes.get(99).is_none());
    }

    #[test]
    fn mft_query_tree_tail_only_returns_last_entries() {
        let g = graph();
        let opts = TreeQueryOptions {
            entry_kind: "files".into(),
            sort_by: "size".into(),
            tail: Some(1),
            ..Default::default()
        };
        let r = g
            .query_tree(
                Path::new(r"Q:\Lab"),
                &opts,
                &CallerAuth::TestBypass,
                false,
                &RUN,
            )
            .unwrap()
            .unwrap();
        assert!(r.total_matched >= 2);
        assert!(!r.truncated);
        assert_eq!(r.entries.len(), 1);
        // Verify tail=1 equals the actual maximum size across all files in `Q:\Lab`.
        let all = g
            .query_tree(
                Path::new(r"Q:\Lab"),
                &TreeQueryOptions {
                    entry_kind: "files".into(),
                    sort_by: "size".into(),
                    ..Default::default()
                },
                &CallerAuth::TestBypass,
                false,
                &RUN,
            )
            .unwrap()
            .unwrap();
        assert_eq!(r.entries[0].rel_path, all.entries.last().unwrap().rel_path);
        assert_eq!(r.entries[0].size, all.entries.last().unwrap().size);
    }

    #[test]
    fn mft_unordered_query_handles_two_thousand_deep_chain_without_stack_overflow() {
        let depth = 2000u32;
        let mut nodes: Vec<Option<MftNode>> = (0..(depth + 20)).map(|_| None).collect();
        nodes[ROOT as usize] = Some(MftNode {
            sequence: 1,
            is_dir: true,
            ..Default::default()
        });
        let mut parent = ROOT;
        for i in 0..depth {
            let id = 16 + i;
            nodes[id as usize] = Some(MftNode {
                sequence: 1,
                is_dir: true,
                links: vec![Link {
                    parent: reference(parent),
                    name: format!("d{i}").encode_utf16().collect(),
                }],
                ..Default::default()
            });
            parent = id;
        }
        // Add branching siblings at levels 0..160 to force Rayon `into_par_iter()` across
        // MAX_RELATIVE_HANDLE_DEPTH (32) as well as deeper iterative multi-branch DFS.
        let mut next_extra = 16 + depth;
        let extra_branches = 160u32;
        nodes.resize_with((next_extra + extra_branches + 4) as usize, || None);
        for i in 0..extra_branches {
            let b_id = next_extra;
            next_extra += 1;
            nodes[b_id as usize] = Some(MftNode {
                sequence: 1,
                is_dir: true,
                links: vec![Link {
                    parent: reference(16 + i),
                    name: "branch".encode_utf16().collect(),
                }],
                ..Default::default()
            });
        }
        let leaf_id = next_extra;
        nodes[leaf_id as usize] = Some(MftNode {
            sequence: 1,
            is_dir: false,
            sizes: Some((42, 42)),
            links: vec![Link {
                parent: reference(parent),
                name: "leaf.txt".encode_utf16().collect(),
            }],
            ..Default::default()
        });
        let g = VolumeIndex::build(b'Q', 42, nodes, vec![], &RUN).unwrap();
        let total = std::thread::Builder::new()
            .name("mft-deep-stack".into())
            .stack_size(512 * 1024)
            .spawn(move || {
                let r = g
                    .query_tree(
                        Path::new(r"Q:\"),
                        &TreeQueryOptions {
                            mode: "count".into(),
                            ..Default::default()
                        },
                        &CallerAuth::TestBypass,
                        false,
                        &RUN,
                    )
                    .unwrap()
                    .unwrap();
                r.total_matched
            })
            .unwrap()
            .join()
            .unwrap();
        assert_eq!(total, u64::from(depth) + u64::from(extra_branches) + 1);
    }

    #[test]
    fn cold_volume_concurrent_readers_overlap_after_initial_publish() {
        use std::sync::Barrier;
        let device = Device::new();
        let m = NtfsVolumeManager::default();
        let start_barrier = Arc::new(Barrier::new(3));
        let query_barrier = Arc::new(Barrier::new(3));
        std::thread::scope(|s| {
            for _ in 0..3 {
                let d = device.clone();
                let sb = Arc::clone(&start_barrier);
                let qb = Arc::clone(&query_barrier);
                let m = &m;
                s.spawn(move || {
                    sb.wait();
                    let dev = d.clone();
                    let count = m
                        .query_volume(
                            b'Q',
                            42,
                            &RUN,
                            move || Volume::from_device(b'Q', 42, Box::new(dev.clone())),
                            |g| {
                                // All 3 readers must reach this barrier simultaneously; if the 2
                                // waiters serialized behind the write lock, this would deadlock.
                                qb.wait();
                                Ok(Some(
                                    g.ls_dir(Path::new(r"Q:\Lab"), &CallerAuth::TestBypass)?
                                        .unwrap()
                                        .len(),
                                ))
                            },
                        )
                        .unwrap()
                        .unwrap();
                    assert_eq!(count, 6);
                });
            }
        });
        assert_eq!(device.0.lock().unwrap().opens, 1);
    }

    #[test]
    fn walk_tree_visits_wide_directory_with_lazy_child_opens() {
        let mut nodes: Vec<Option<MftNode>> = (0..96).map(|_| None).collect();
        nodes[ROOT as usize] = Some(MftNode {
            sequence: 1,
            is_dir: true,
            ..Default::default()
        });
        for i in 0..64u32 {
            let id = 16 + i;
            nodes[id as usize] = Some(MftNode {
                sequence: 1,
                is_dir: true,
                links: vec![Link {
                    parent: reference(ROOT),
                    name: format!("sub{i:02}").encode_utf16().collect(),
                }],
                ..Default::default()
            });
        }
        let g = VolumeIndex::build(b'Q', 42, nodes, vec![], &RUN).unwrap();
        for strict in [false, true] {
            let entries = g
                .walk_tree(Path::new(r"Q:\"), &CallerAuth::TestBypass, strict, &RUN)
                .unwrap()
                .unwrap();
            assert_eq!(entries.len(), 64);
        }
    }

    #[test]
    fn warm_only_cold_without_trigger_preserves_four_volume_lru() {
        let m = NtfsVolumeManager::default();
        let device = Device::new();
        for letter in b'A'..=b'D' {
            let dev = device.clone();
            m.query_volume(
                letter,
                42,
                &RUN,
                move || Volume::from_device(letter, 42, Box::new(dev.clone())),
                |_| Ok(Some(())),
            )
            .unwrap();
        }
        assert_eq!(m.stats()["loaded_volumes"], 4);
        let dev = device.clone();
        let miss = m
            .query_volume_with(
                b'E',
                42,
                QueryPolicy {
                    warm_only: true,
                    trigger_warm: false,
                },
                &RUN,
                None,
                move || Volume::from_device(b'E', 42, Box::new(dev.clone())),
                |_| Ok(Some(())),
            )
            .unwrap();
        assert!(miss.is_none());
        let letters: Vec<u8> = m.volumes.lock().unwrap().iter().map(|e| e.0).collect();
        assert_eq!(letters, [b'A', b'B', b'C', b'D']);
    }

    #[test]
    fn ordered_query_tree_and_shell_du_match_ntfs_ordinal_order() {
        let mut nodes: Vec<Option<MftNode>> = (0..24).map(|_| None).collect();
        nodes[ROOT as usize] = Some(MftNode {
            sequence: 1,
            is_dir: true,
            ..Default::default()
        });
        for (id, name_str) in [(16u32, "_under.txt"), (17, "B.txt"), (18, "a.txt")] {
            nodes[id as usize] = Some(MftNode {
                sequence: 1,
                is_dir: false,
                sizes: Some((10, 16)),
                links: vec![Link {
                    parent: reference(ROOT),
                    name: name_str.encode_utf16().collect(),
                }],
                ..Default::default()
            });
        }
        let g = VolumeIndex::build(b'Q', 42, nodes, vec![], &RUN).unwrap();
        let tree = g
            .query_tree(
                Path::new(r"Q:\"),
                &TreeQueryOptions {
                    directory_order: true,
                    powershell_order: false,
                    sort_directory_names: false,
                    ..Default::default()
                },
                &CallerAuth::TestBypass,
                false,
                &RUN,
            )
            .unwrap()
            .unwrap();
        let tree_names: Vec<&str> = tree.entries.iter().map(|i| i.rel_path.as_str()).collect();
        assert_eq!(tree_names, ["a.txt", "B.txt", "_under.txt"]);

        let traversal = g
            .query_tree(
                Path::new(r"Q:\"),
                &TreeQueryOptions {
                    sort_by: "traversal".into(),
                    directory_order: false,
                    powershell_order: false,
                    ..Default::default()
                },
                &CallerAuth::TestBypass,
                false,
                &RUN,
            )
            .unwrap()
            .unwrap();
        let trav_names: Vec<&str> = traversal
            .entries
            .iter()
            .map(|i| i.rel_path.as_str())
            .collect();
        assert_eq!(trav_names, ["a.txt", "B.txt", "_under.txt"]);

        let du = g
            .du(
                Path::new(r"Q:\"),
                &DuOptions {
                    max_depth: 1,
                    include_files: true,
                    shell_order: true,
                    limit: 10,
                    ..Default::default()
                },
                &CallerAuth::TestBypass,
                false,
                &RUN,
            )
            .unwrap()
            .unwrap();
        let du_names: Vec<&str> = du.entries.iter().map(|e| e.path.as_str()).collect();
        assert_eq!(du_names, ["a.txt", "B.txt", "_under.txt"]);
    }

    #[test]
    fn powershell_mft_filter_before_sort_and_early_stop_exact_order() {
        use super::super::tree::{GlobFilter, Predicate};
        let mut nodes: Vec<Option<MftNode>> = (0..200).map(|_| None).collect();
        nodes[ROOT as usize] = Some(MftNode {
            sequence: 1,
            is_dir: true,
            ..Default::default()
        });
        let mut next_id = 16u32;
        let mut push_node = |parent: u32, name: &str, is_dir: bool, size: u64| -> u32 {
            let id = next_id;
            next_id += 1;
            nodes[id as usize] = Some(MftNode {
                sequence: 1,
                is_dir,
                sizes: (!is_dir).then_some((size, size)),
                links: vec![Link {
                    parent: reference(parent),
                    name: name.encode_utf16().collect(),
                }],
                ..Default::default()
            });
            id
        };
        // Mix matching & non-matching parents, files, and nested hits.
        let d_b = push_node(ROOT, "b_parent", true, 0);
        let d_a = push_node(ROOT, "a_parent", true, 0);
        let d_hit_root = push_node(ROOT, "z_sovits_root", true, 0);
        push_node(ROOT, "noise_file.txt", false, 10);
        push_node(d_a, "nested_sovits_2", true, 0);
        push_node(d_a, "nested_sovits_1", true, 0);
        push_node(d_a, "a_file.txt", false, 100);
        push_node(d_b, "cosyvoice_b", true, 0);
        push_node(d_b, "plain_sub", true, 0);
        push_node(d_hit_root, "sovits_child", true, 0);
        // Add extra dir with dotted name to exercise BaseName predicate in MFT.
        push_node(ROOT, "dir.v1", true, 0);
        push_node(ROOT, "a.b.txt", false, 50);

        let g = VolumeIndex::build(b'Q', 77, nodes, vec![], &RUN).unwrap();
        let pred = Predicate::Text {
            field: "name".into(),
            filter: GlobFilter {
                pattern: "sovits|cosyvoice".into(),
                case_sensitive: false,
                negate: false,
            },
            regex: true,
            exact: None,
        };
        let full_o = TreeQueryOptions {
            entry_kind: "ps_dirs".into(),
            powershell_order: true,
            predicate: Some(pred),
            ..Default::default()
        };
        let full = g
            .query_tree(
                Path::new(r"Q:\"),
                &full_o,
                &CallerAuth::TestBypass,
                false,
                &RUN,
            )
            .unwrap()
            .unwrap();
        let full_paths: Vec<&str> = full.entries.iter().map(|e| e.rel_path.as_str()).collect();
        // GCI emits root's matched children first (`z_sovits_root`), then recurses in NTFS ordinal order:
        // a_parent (nested_sovits_1, nested_sovits_2), b_parent (cosyvoice_b), z_sovits_root (sovits_child).
        assert_eq!(
            full_paths,
            [
                "z_sovits_root",
                "a_parent/nested_sovits_1",
                "a_parent/nested_sovits_2",
                "b_parent/cosyvoice_b",
                "z_sovits_root/sovits_child",
            ]
        );

        for (skip, limit) in [(0, 1), (0, 3), (2, 2), (0, 5)] {
            let mut o = full_o.clone();
            o.skip = skip;
            o.limit = Some(limit);
            o.early_stop = true;
            let got = g
                .query_tree(Path::new(r"Q:\"), &o, &CallerAuth::TestBypass, false, &RUN)
                .unwrap()
                .unwrap();
            assert!(!got.truncated);
            assert!(got.early_stopped, "skip={skip} limit={limit}");
            let got_paths: Vec<&str> = got.entries.iter().map(|e| e.rel_path.as_str()).collect();
            assert_eq!(got_paths, &full_paths[skip..skip + limit]);
            assert_eq!(got.total_matched, (skip + limit) as u64);
        }

        // Exhausting all matches without stopping early leaves early_stopped=false.
        let mut all_o = full_o.clone();
        all_o.limit = Some(10);
        all_o.early_stop = true;
        let all_got = g
            .query_tree(
                Path::new(r"Q:\"),
                &all_o,
                &CallerAuth::TestBypass,
                false,
                &RUN,
            )
            .unwrap()
            .unwrap();
        assert!(!all_got.early_stopped);
        assert_eq!(all_got.total_matched, full_paths.len() as u64);

        // Already-cancelled query must never return Ok even on early-stop.
        let mut cancel_o = full_o.clone();
        cancel_o.limit = Some(1);
        cancel_o.early_stop = true;
        let cancelled = AtomicBool::new(true);
        assert!(
            g.query_tree(
                Path::new(r"Q:\"),
                &cancel_o,
                &CallerAuth::TestBypass,
                false,
                &cancelled,
            )
            .is_err()
        );

        // max_collect < skip + limit disables early_stop and keeps truncated=true.
        let mut trunc_o = full_o.clone();
        trunc_o.limit = Some(4);
        trunc_o.max_collect = Some(2);
        trunc_o.early_stop = true;
        let trunc = g
            .query_tree(
                Path::new(r"Q:\"),
                &trunc_o,
                &CallerAuth::TestBypass,
                false,
                &RUN,
            )
            .unwrap()
            .unwrap();
        assert!(trunc.truncated);
        assert_eq!(trunc.entries.len(), 2);

        // tail ignores early_stop and returns exact last 2 entries.
        let mut tail_o = full_o.clone();
        tail_o.tail = Some(2);
        tail_o.early_stop = true;
        let tail = g
            .query_tree(
                Path::new(r"Q:\"),
                &tail_o,
                &CallerAuth::TestBypass,
                false,
                &RUN,
            )
            .unwrap()
            .unwrap();
        let tail_paths: Vec<&str> = tail.entries.iter().map(|e| e.rel_path.as_str()).collect();
        assert_eq!(
            tail_paths,
            ["b_parent/cosyvoice_b", "z_sovits_root/sovits_child"]
        );

        // BaseName predicate pushdown works in MFT too.
        let base_o = TreeQueryOptions {
            powershell_order: true,
            max_depth: Some(1),
            predicate: Some(Predicate::Text {
                field: "basename".into(),
                filter: GlobFilter {
                    pattern: "^(a\\.b|dir\\.v1)$".into(),
                    case_sensitive: false,
                    negate: false,
                },
                regex: true,
                exact: None,
            }),
            ..Default::default()
        };
        let base = g
            .query_tree(
                Path::new(r"Q:\"),
                &base_o,
                &CallerAuth::TestBypass,
                false,
                &RUN,
            )
            .unwrap()
            .unwrap();
        let base_paths: Vec<&str> = base.entries.iter().map(|e| e.rel_path.as_str()).collect();
        assert_eq!(base_paths, ["dir.v1", "a.b.txt"]);
    }
}
