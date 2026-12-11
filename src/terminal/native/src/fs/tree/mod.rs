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

pub(super) use accumulator::{Accumulator, normalized};
#[cfg(windows)]
pub(super) use accumulator::{MatchedRaw, RawEntryView};
pub(super) use query::Query;
pub use query::tree_query;
#[cfg(test)]
pub(super) use types::Predicate;
pub(super) use types::{DiskWalkGuard, Excludes, INLINE_DIRS};
pub use types::{GlobFilter, TreeQueryOptions, TreeQueryResult};
