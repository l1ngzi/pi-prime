//! A read-only NTFS snapshot. Record numbers address nodes, while directory edges
//! address individual FILE_NAME attributes so every hard link retains its spelling.

mod index;
mod manager;
mod record;
#[cfg(test)]
pub(super) mod tests;
mod volume;

use std::sync::{OnceLock, atomic::AtomicUsize};
use std::time::Duration;

pub(super) const ROOT: u32 = 5;
pub(super) const CHUNK: usize = 4 * 1024 * 1024;
pub(super) const REF_MASK: u64 = (1 << 48) - 1;
pub(super) const ATTR_LIST: u32 = 0x20;
pub(super) const DATA: u32 = 0x80;
pub(super) const IDLE: Duration = Duration::from_secs(30 * 60);
// Nested Rayon `into_par_iter` frames consume ~12 KiB each on Windows; switch to iterative DFS
// at depth 32 to guarantee a large safety margin on 2 MiB worker stacks even for branching trees.
pub(super) const MAX_RELATIVE_HANDLE_DEPTH: usize = 32;
// Bound synchronous USN catch-up on warm-only SSD requests so bulk churn hands off to background.
pub(super) const WARM_USN_CHANGE_LIMIT: usize = 20_000;
pub(super) const WARM_USN_MAX_PAGES: usize = 16;
pub(super) const WARM_LOCK_WAIT: Duration = Duration::from_millis(50);
pub(super) const MAX_ACTIVE_WARMERS: usize = 2;

pub(super) static ACTIVE_WARMERS: AtomicUsize = AtomicUsize::new(0);

#[derive(Clone, Copy, Default)]
pub(super) struct QueryPolicy {
    pub warm_only: bool,
    pub trigger_warm: bool,
}

#[derive(Debug)]
pub(super) struct UsnCatchupOverflow;
impl std::fmt::Display for UsnCatchupOverflow {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("USN catch-up exceeded warm-only foreground budget")
    }
}
impl std::error::Error for UsnCatchupOverflow {}

pub(super) fn mft_query_pool() -> &'static rayon::ThreadPool {
    static POOL: OnceLock<rayon::ThreadPool> = OnceLock::new();
    POOL.get_or_init(|| {
        rayon::ThreadPoolBuilder::new()
            .num_threads(std::thread::available_parallelism().map_or(4, |n| n.get().clamp(2, 8)))
            .thread_name(|i| format!("pi-mft-{i}"))
            .build()
            .expect("create MFT query thread pool")
    })
}

#[derive(Debug)]
pub(super) struct UnsupportedVolume;
impl std::fmt::Display for UnsupportedVolume {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Volume does not expose a live NTFS MFT")
    }
}
impl std::error::Error for UnsupportedVolume {}

pub(super) use index::MftTreeEntry;
pub(super) use manager::{NtfsVolumeManager, local};
pub(super) use record::same_route;
