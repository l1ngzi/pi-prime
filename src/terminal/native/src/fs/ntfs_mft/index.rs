use super::super::check_cancel;
use super::super::ops::{Du, DuOptions, DuRows, Totals};
use super::super::platform::DirEntryInfo;
use super::super::tree::{
    Accumulator, Excludes, MatchedRaw, Query, TreeQueryOptions, TreeQueryResult,
};
use super::super::win_service::{CallerAuth, ImpersonationGuard};
use super::*;
use anyhow::{Context, Result, ensure};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::io;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::os::windows::io::OwnedHandle;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, atomic::AtomicBool};
use std::time::Instant;
use winapi::um::winnt::*;

use super::record::*;

#[derive(Clone, Copy, Debug)]
pub(super) struct Edge {
    pub(super) child: u32,
    pub(super) link: u32,
}
#[derive(Serialize, Deserialize, Debug)]
pub(in crate::fs) struct MftTreeEntry {
    // Zero is the requested directory. Each subsequent ID is its 1-based row number.
    pub parent: u32,
    pub info: DirEntryInfo,
}
pub(in crate::fs) struct VolumeIndex {
    pub(super) letter: u8,
    pub(super) serial: u64,
    pub(super) nodes: Vec<Option<MftNode>>,
    pub(super) children: Vec<Vec<Edge>>,
    pub(super) count: usize,
}

pub(super) struct Seen(Vec<u64>);
impl Seen {
    pub(super) fn new(len: usize) -> Self {
        Self(vec![0; len.div_ceil(64)])
    }
    pub(super) fn insert(&mut self, id: u32) -> bool {
        let word = &mut self.0[id as usize / 64];
        let bit = 1 << (id % 64);
        let new = *word & bit == 0;
        *word |= bit;
        new
    }
}

impl VolumeIndex {
    pub(super) fn build(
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
    pub(super) fn attach(&mut self, id: u32) -> Result<()> {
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
    pub(super) fn resize(&mut self, len: usize) -> Result<()> {
        if len > self.nodes.len() {
            self.nodes.try_reserve(len - self.nodes.len())?;
            self.children.try_reserve(len - self.children.len())?;
            self.nodes.resize_with(len, || None);
            self.children.resize_with(len, Vec::new);
        }
        Ok(())
    }
    pub(super) fn apply_updates(&mut self, updates: Vec<(u32, Option<MftNode>)>) -> Result<()> {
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
    pub(super) fn edge(&self, parent: u32, edge: Edge) -> Option<(&MftNode, &[u16])> {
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
    pub(super) fn path_id(&self, path: &Path) -> Option<u32> {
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
    #[cfg(test)]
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
    pub(super) fn dir_is_empty(&self, id: u32) -> bool {
        self.children[id as usize]
            .iter()
            .all(|&e| self.edge(id, e).is_none())
    }
    #[allow(clippy::too_many_arguments)]
    pub(super) fn visit_tree_iterative(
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
    pub(super) fn visit_tree_parallel(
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
                        keys.push((!m.is_dir, super::super::platform::ps_sort_key(&m.name)));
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
                                super::super::platform::ps_sort_key(&String::from_utf16_lossy(s)),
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

    pub(super) fn open_root(
        &self,
        guard: &ImpersonationGuard,
        path: &Path,
        id: u32,
    ) -> Result<Option<OwnedHandle>> {
        let node = self.nodes[id as usize].as_ref().unwrap();
        let reference = (u64::from(node.sequence) << 48) | u64::from(id);
        crate::fs::win_service::open_client_root(
            guard,
            path,
            self.serial,
            reference,
            node.directory(),
        )
    }

    pub(super) fn open_child(
        &self,
        guard: &ImpersonationGuard,
        parent: Option<&OwnedHandle>,
        name: &[u16],
        id: u32,
    ) -> Result<Option<OwnedHandle>> {
        let node = self.nodes[id as usize].as_ref().unwrap();
        let reference = (u64::from(node.sequence) << 48) | u64::from(id);
        crate::fs::win_service::open_client_child(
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
