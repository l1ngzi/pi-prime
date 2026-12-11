mod accumulator;
mod filter;
mod query;
#[cfg(test)]
mod tests;
mod types;
mod walk_generic;
#[cfg(windows)]
mod walk_windows_fast;
#[cfg(windows)]
mod walk_windows_ordered;
#[cfg(windows)]
mod win_pool;

pub(super) use accumulator::normalized;
#[cfg(windows)]
pub(super) use accumulator::{Accumulator, MatchedRaw, RawEntryView};
#[cfg(windows)]
pub(super) use query::Query;
pub use query::tree_query;
#[cfg(all(test, windows))]
pub(super) use types::Predicate;
#[cfg(windows)]
pub use types::TreeQueryResult;
pub(super) use types::{DiskWalkGuard, Excludes, INLINE_DIRS};
pub use types::{GlobFilter, TreeQueryOptions};
