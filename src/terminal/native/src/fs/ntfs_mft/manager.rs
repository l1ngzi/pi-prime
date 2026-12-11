use super::*;
use super::super::check_cancel;
use anyhow::{Result, bail};
use std::collections::VecDeque;
use std::path::Path;
use std::sync::{
    Arc, Condvar, Mutex, OnceLock, RwLock, RwLockReadGuard, RwLockWriteGuard,
    atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
};
use std::time::{Duration, Instant};

use super::index::*;
use super::record::*;
use super::volume::*;

pub(super) struct Cached {
    pub(super) volume: Volume,
    pub(super) graph: VolumeIndex,
    pub(super) mark: Journal,
}
#[derive(Default)]
pub(super) struct GateState {
    pub(super) readers: usize,
    pub(super) writer: bool,
    pub(super) writers_waiting: usize,
    pub(super) publish_gen: u64,
}
#[derive(Default)]
pub(super) struct Slot {
    pub(super) gate: Mutex<GateState>,
    pub(super) cv: Condvar,
    pub(super) cached: RwLock<Option<Cached>>,
    pub(super) nodes: AtomicUsize,
    pub(super) warming: AtomicBool,
}
pub(super) enum WarmRead<'a> {
    Hit(SlotReadGuard<'a>, u64),
    Cold(u64),
    Busy,
}
pub(super) enum SlotAccess<'a> {
    Read(SlotReadGuard<'a>, u64),
    Write(SlotWriteGuard<'a>),
}
pub(super) struct SlotReadGuard<'a> {
    pub(super) guard: Option<RwLockReadGuard<'a, Option<Cached>>>,
    pub(super) slot: &'a Slot,
}
impl<'a> SlotReadGuard<'a> {
    pub(super) fn get(&self) -> Option<&Cached> {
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
pub(super) struct SlotWriteGuard<'a> {
    pub(super) guard: Option<RwLockWriteGuard<'a, Option<Cached>>>,
    pub(super) slot: &'a Slot,
    pub(super) gen_at_acquire: u64,
    pub(super) released: bool,
}
impl<'a> SlotWriteGuard<'a> {
    pub(super) fn get_mut(&mut self) -> &mut Option<Cached> {
        self.guard.as_mut().unwrap()
    }
    pub(super) fn finish_publish(mut self) {
        self.guard.take();
        let mut g = self.slot.gate.lock().unwrap();
        g.writer = false;
        g.publish_gen = g.publish_gen.wrapping_add(1);
        self.slot.cv.notify_all();
        self.released = true;
    }
    pub(super) fn downgrade(mut self) -> Result<SlotReadGuard<'a>> {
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
    pub(super) fn finish_read_locked(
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
    pub(super) fn try_acquire_read_if_warm(&self) -> WarmRead<'_> {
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
    pub(super) fn acquire_read(&self, cancel: &AtomicBool) -> Result<(SlotReadGuard<'_>, u64)> {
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
    pub(super) fn acquire_write_or_fresh_read_with(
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
    pub(super) fn acquire_write(&self, cancel: &AtomicBool) -> Result<SlotWriteGuard<'_>> {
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
    pub(super) fn acquire_write_or_fresh_read(
        &self,
        cancel: &AtomicBool,
        observed_gen: u64,
    ) -> Result<SlotAccess<'_>> {
        self.acquire_write_or_fresh_read_with(cancel, observed_gen, None)
            .map(|opt| opt.expect("unbounded write wait always yields access"))
    }
}
#[derive(Default)]
pub(in crate::fs) struct NtfsVolumeManager {
    pub(super) volumes: Mutex<VecDeque<(u8, Instant, Arc<Slot>)>>,
    pub(super) syncs: Arc<AtomicU64>,
    #[cfg(test)]
    pub(super) fixture: Option<VolumeIndex>,
}
pub(in crate::fs) fn local() -> &'static NtfsVolumeManager {
    static MANAGER: OnceLock<NtfsVolumeManager> = OnceLock::new();
    MANAGER.get_or_init(Default::default)
}
pub(super) struct WarmerReservation;
impl WarmerReservation {
    pub(super) fn try_acquire() -> Option<Self> {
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
    pub(super) fn spawn_warm(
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
    pub(super) fn query_volume<T>(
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
    pub(super) fn query_volume_with<T>(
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
