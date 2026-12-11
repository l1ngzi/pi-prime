use super::super::ops::Totals;
use super::super::platform::DirEntryInfo;
use super::super::tree::RawEntryView;
use super::*;
use anyhow::{Context, Result, ensure};
use std::ffi::OsString;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::path::{Component, Path, Prefix};
use winapi::um::{stringapiset::CompareStringOrdinal, winnt::*};

pub(super) fn field<const N: usize>(buf: &[u8], at: usize) -> Result<[u8; N]> {
    buf.get(at..)
        .and_then(|s| s.first_chunk())
        .copied()
        .context("Truncated NTFS structure")
}
pub(super) fn word(b: &[u8], at: usize) -> Result<u16> {
    Ok(u16::from_le_bytes(field(b, at)?))
}
pub(super) fn dword(b: &[u8], at: usize) -> Result<u32> {
    Ok(u32::from_le_bytes(field(b, at)?))
}
pub(super) fn quad(b: &[u8], at: usize) -> Result<u64> {
    Ok(u64::from_le_bytes(field(b, at)?))
}
pub(super) fn index(reference: u64) -> Result<u32> {
    Ok(u32::try_from(reference & REF_MASK)?)
}
pub(super) fn slice(b: &[u8], at: usize, len: usize) -> Result<&[u8]> {
    b.get(at..)
        .and_then(|s| s.get(..len))
        .context("Invalid NTFS attribute bounds")
}

pub(super) fn drive(path: &Path) -> Result<u8> {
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

pub(super) fn ordinal_cmp(a: &[u16], b: &[u16]) -> std::cmp::Ordering {
    // CompareStringOrdinal uses the Windows uppercase table without linguistic expansions.
    let result =
        unsafe { CompareStringOrdinal(a.as_ptr(), a.len() as i32, b.as_ptr(), b.len() as i32, 1) };
    if result == 0 {
        a.cmp(b)
    } else {
        result.cmp(&2)
    }
}
pub(in crate::fs) fn same_route(path: &Path, resolved: &Path) -> bool {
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
pub(super) fn fixup(record: &mut [u8], sector: usize, from_driver: bool) -> Result<()> {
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

pub(super) fn attributes(
    record: &[u8],
    mut visit: impl FnMut(u32, &[u8]) -> Result<()>,
) -> Result<()> {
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
pub(super) fn resident(attr: &[u8]) -> Result<&[u8]> {
    ensure!(attr[8] == 0, "Expected resident NTFS attribute");
    slice(attr, word(attr, 20)? as usize, dword(attr, 16)? as usize)
}

#[derive(Clone, Debug, PartialEq)]
pub(super) struct Mapping {
    pub(super) lcn: Option<u64>,
    pub(super) clusters: u64,
}
pub(super) fn mapping_pairs(mut data: &[u8]) -> Result<Vec<Mapping>> {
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
            let negative_delta = tail[n + d - 1] & 0x80 != 0;
            let sign_fill = if negative_delta { u8::MAX } else { 0 };
            let mut delta = [sign_fill; 8];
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
pub(super) struct Link {
    pub(super) parent: u64,
    pub(super) name: Box<[u16]>,
}
#[derive(Default, Debug)]
pub(super) struct MftNode {
    pub(super) sequence: u16,
    pub(super) is_dir: bool,
    pub(super) attributes: u32,
    pub(super) modified: i64,
    pub(super) sizes: Option<(u64, u64)>,
    pub(super) tag: Option<u32>,
    pub(super) links: Vec<Link>,
}
impl MftNode {
    pub(super) fn merge(&mut self, ext: Self) {
        self.links.extend(ext.links);
        self.sizes = self.sizes.or(ext.sizes);
        self.tag = self.tag.or(ext.tag);
        self.attributes |= ext.attributes;
    }
    pub(super) fn reparse(&self) -> bool {
        self.tag.is_some() || self.attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    pub(super) fn directory(&self) -> bool {
        self.is_dir && !self.reparse()
    }
    pub(super) fn totals(&self) -> Totals {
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
    pub(super) fn raw_view<'a>(&self, name: &'a [u16]) -> RawEntryView<'a> {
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
    pub(super) fn entry(&self, name: &[u16], id: u32, serial: u64) -> DirEntryInfo {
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
pub(super) struct Parsed {
    pub(super) base: u64,
    pub(super) node: MftNode,
}
pub(super) fn parse_record(
    record: &mut [u8],
    sector: usize,
    driver: bool,
) -> Result<Option<Parsed>> {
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
