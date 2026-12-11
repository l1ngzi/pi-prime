mod du;
#[cfg(test)]
mod tests;

pub(in crate::fs) use super::shell_grep::{ShellGrepOptions, shell_grep};
pub(in crate::fs) use super::tree::{TreeQueryOptions, tree_query};

#[cfg(windows)]
pub(in crate::fs) use du::{Du, DuRows, Totals};
pub use du::{DuOptions, du};
