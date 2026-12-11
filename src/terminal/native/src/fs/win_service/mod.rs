//! Local SCM lifecycle and the read-only metadata pipe. The service dispatches
//! only volume graph queries. Filesystem fallback and content indexing run in the client.

mod client;
mod ipc;
mod lifecycle;
mod scm;
#[cfg(test)]
mod tests;
mod win_api;

use winapi::um::winnt::{
    FILE_READ_ATTRIBUTES, FILE_READ_DATA, FILE_WRITE_ATTRIBUTES, FILE_WRITE_DATA, SYNCHRONIZE,
};

pub(super) const SERVICE: &str = "pi-prime-fs-svc";
pub(super) const VERSION: &str = env!("CARGO_PKG_VERSION");
pub(super) const CONNECT_MS: u32 = 50;
pub(super) const REQUEST_LIMIT: u64 = 512 * 1024;
// Explicit client access mask for the metadata named pipe WITHOUT FILE_CREATE_PIPE_INSTANCE (0x4):
// FILE_READ_DATA (0x1) | FILE_WRITE_DATA (0x2) | FILE_READ_ATTRIBUTES (0x80)
// | FILE_WRITE_ATTRIBUTES (0x100) | SYNCHRONIZE (0x100000).
// Server ACE grants 0x0012019b (adding FILE_READ_EA, FILE_WRITE_EA, READ_CONTROL, still excluding 0x4).
pub(super) const PIPE_CLIENT_OPEN_ACCESS: u32 =
    FILE_READ_DATA | FILE_WRITE_DATA | FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES | SYNCHRONIZE;
pub(super) const PIPE_OWNER_SDDL_MASK: &str = "0x0012019b";

pub(super) use client::{du, query_tree, walk, with_volume_stats};
pub(super) use ipc::{CallerAuth, ImpersonationGuard, open_client_child, open_client_root};
pub(crate) use lifecycle::run;
pub(super) use scm::status;
