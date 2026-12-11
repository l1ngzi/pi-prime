use super::super::check_cancel;
use super::*;
use anyhow::{Context, Result, bail, ensure};
use rayon::prelude::*;
use std::collections::HashSet;
use std::fs::File;
use std::io;
use std::os::windows::fs::FileExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle};
use std::ptr::null_mut;
use std::sync::{Mutex, OnceLock, atomic::AtomicBool};
use winapi::um::{
    fileapi::*, handleapi::INVALID_HANDLE_VALUE, ioapiset::DeviceIoControl,
    winbase::FILE_FLAG_SEQUENTIAL_SCAN, winioctl::*, winnt::*,
};

use super::index::*;
use super::record::*;

pub(super) struct Aligned {
    pub(super) ptr: std::ptr::NonNull<u8>,
    pub(super) layout: std::alloc::Layout,
}
// The allocation has a single owner, like Vec<u8>.
unsafe impl Send for Aligned {}
impl Aligned {
    pub(super) fn new(len: usize, alignment: usize) -> Result<Self> {
        let layout = std::alloc::Layout::from_size_align(len.max(1), alignment)?;
        let ptr = std::ptr::NonNull::new(unsafe { std::alloc::alloc_zeroed(layout) })
            .context("Cannot allocate NTFS read buffer")?;
        Ok(Self { ptr, layout })
    }
    pub(super) fn bytes(&mut self) -> &mut [u8] {
        unsafe { std::slice::from_raw_parts_mut(self.ptr.as_ptr(), self.layout.size()) }
    }
}
impl Drop for Aligned {
    fn drop(&mut self) {
        unsafe { std::alloc::dealloc(self.ptr.as_ptr(), self.layout) }
    }
}

#[derive(Debug)]
pub(super) struct MftRun {
    pub(super) vcn: u64,
    pub(super) lcn: u64,
    pub(super) clusters: u64,
}
pub(super) fn runs(attr: &[u8]) -> Result<Vec<MftRun>> {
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
pub(super) struct AttributeRef {
    pub(super) kind: u32,
    pub(super) reference: u64,
    pub(super) instance: u16,
    pub(super) lowest_vcn: u64,
    pub(super) unnamed: bool,
}
pub(super) fn attribute_list(mut list: &[u8]) -> Result<Vec<AttributeRef>> {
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
pub(super) struct Journal {
    pub(super) id: u64,
    pub(super) first: u64,
    pub(super) next: u64,
}
pub(super) fn usn_page(buf: &[u8], changed: &mut HashSet<u32>) -> Result<u64> {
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

pub(super) struct Volume {
    pub(super) device: Box<dyn VolumeIo>,
    pub(super) letter: u8,
    pub(super) serial: u64,
    pub(super) sector: usize,
    pub(super) cluster: u64,
    pub(super) record: usize,
    pub(super) valid: u64,
    pub(super) start_lcn: u64,
    pub(super) clusters: u64,
}
pub(super) trait VolumeIo: Send + Sync {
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
pub(super) fn volume_serial(letter: u8) -> Result<u64> {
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

pub(super) type UsnNodeUpdates = Vec<(u32, Option<MftNode>)>;

// READ_USN_JOURNAL_DATA_V1, nonblocking and including unclosed files.
fn build_usn_read_request(cursor: u64, journal_id: u64) -> [u8; 48] {
    let mut request = [0; 48];
    request[..8].copy_from_slice(&cursor.to_le_bytes());
    request[8..12].copy_from_slice(&u32::MAX.to_le_bytes());
    request[32..40].copy_from_slice(&journal_id.to_le_bytes());
    request[40..42].copy_from_slice(&2u16.to_le_bytes());
    request[42..44].copy_from_slice(&3u16.to_le_bytes());
    request
}

impl Volume {
    pub(super) fn open(letter: u8, serial: u64) -> Result<Self> {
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
    pub(super) fn from_device(letter: u8, serial: u64, device: Box<dyn VolumeIo>) -> Result<Self> {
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
    pub(super) fn journal(&self) -> Result<Journal> {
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
    pub(super) fn physical(&self, offset: u64, dest: &mut [u8]) -> Result<()> {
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
    pub(super) fn stream(
        &self,
        runs: &[MftRun],
        mut offset: u64,
        mut out: &mut [u8],
    ) -> Result<()> {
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
    pub(super) fn list(&self, attr: &[u8]) -> Result<Vec<AttributeRef>> {
        if attr[8] == 0 {
            return attribute_list(resident(attr)?);
        }
        let length = quad(attr, 48)?;
        ensure!(length <= 256 * 1024, "Oversized NTFS attribute list");
        let mut buf = vec![0; length as usize];
        self.stream(&runs(attr)?, 0, &mut buf)?;
        attribute_list(&buf)
    }
    pub(super) fn driver_record(&self, id: u32) -> Result<Option<Vec<u8>>> {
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
    pub(super) fn parse(&self, record: &mut [u8], driver: bool) -> Result<Option<Parsed>> {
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
    pub(super) fn extension(&self, reference: u64, base: u64) -> Result<(Vec<u8>, MftNode)> {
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
    pub(super) fn mft_runs(&self) -> Result<Vec<MftRun>> {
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
    pub(super) fn snapshot(&self, cancel: &AtomicBool) -> Result<VolumeIndex> {
        static WORKERS: OnceLock<std::result::Result<rayon::ThreadPool, String>> = OnceLock::new();
        let workers = WORKERS
            .get_or_init(|| super::super::pool("fs-mft").map_err(|e| e.to_string()))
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
    pub(super) fn read_graph(&self, cancel: &AtomicBool) -> Result<VolumeIndex> {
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
    pub(super) fn live(&self, id: u32) -> Result<Option<MftNode>> {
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
    pub(super) fn sync_usn(
        &self,
        graph: &mut VolumeIndex,
        mark: &mut Journal,
        cancel: &AtomicBool,
    ) -> Result<()> {
        self.sync_usn_bounded(graph, mark, None, None, cancel)
    }
    fn collect_usn_changed_ids(
        &self,
        start_mark: Journal,
        max_changes: Option<usize>,
        max_pages: Option<usize>,
        cancel: &AtomicBool,
    ) -> Result<(u64, HashSet<u32>)> {
        let end = self.journal()?;
        ensure!(
            start_mark.id == end.id && (end.first..=end.next).contains(&start_mark.next),
            "NTFS journal reset or wrapped"
        );
        if start_mark.next == end.next {
            return Ok((start_mark.next, HashSet::new()));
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
            let request = build_usn_read_request(cursor, start_mark.id);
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
        Ok((cursor, changed))
    }

    pub(super) fn read_usn_updates(
        &self,
        start_mark: Journal,
        max_changes: Option<usize>,
        max_pages: Option<usize>,
        cancel: &AtomicBool,
    ) -> Result<(u64, UsnNodeUpdates)> {
        let (cursor, changed) =
            self.collect_usn_changed_ids(start_mark, max_changes, max_pages, cancel)?;
        let mut updates = Vec::with_capacity(changed.len());
        for id in changed {
            check_cancel(cancel)?;
            updates.push((id, self.live(id)?));
        }
        Ok((cursor, updates))
    }
    pub(super) fn sync_usn_bounded(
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
