use super::super::ops::DuOptions;
use super::super::platform::DirEntryInfo;
use super::super::tree::TreeQueryOptions;
use super::super::win_service::CallerAuth;
use super::*;
use anyhow::{Context, Result};
use std::collections::{HashMap, HashSet};
use std::io;
use std::path::Path;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};
use std::time::{Duration, Instant};
use winapi::um::{winioctl::*, winnt::*};

use super::index::*;
use super::manager::*;
use super::record::*;
use super::volume::*;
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
                let j = disk
                    .mark
                    .ok_or_else(|| io::Error::from_raw_os_error(ERROR_JOURNAL_NOT_ACTIVE as i32))?;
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

#[test]
fn mft_query_pool_matches_fs_pool_sizing() {
    let expected = super::super::pool("mft-query-verify").unwrap();
    assert_eq!(
        super::mft_query_pool().current_num_threads(),
        expected.current_num_threads()
    );
}
