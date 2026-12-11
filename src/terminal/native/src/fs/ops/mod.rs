mod du;
mod grep;
#[cfg(test)]
mod tests;

pub(in crate::fs) use super::shell_grep::{ShellGrepOptions, shell_grep};
pub(in crate::fs) use super::tree::{TreeQueryOptions, tree_query};
use super::check_cancel;
use super::platform;
use super::workspace::WorkspaceManager;
use anyhow::{Context, Result, ensure};
use globset::{GlobBuilder, GlobMatcher};
use serde::Serialize;
use std::fs;
use std::path::Path;
use std::sync::atomic::AtomicBool;

pub use du::{Du, DuOptions, du};
#[cfg(windows)]
pub(in crate::fs) use du::{DuRows, Totals};
pub use grep::{GrepOptions, grep};

pub(super) fn existing(path: &Path) -> Result<fs::Metadata> {
    fs::metadata(path).map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            anyhow::anyhow!("Path not found: {}", path.display())
        } else {
            err.into()
        }
    })
}
pub(super) fn relative(path: &Path, root: &Path) -> String {
    display_path(path.strip_prefix(root).unwrap_or(path))
}
pub(super) fn display_path(path: &Path) -> String {
    let s = path.to_string_lossy();
    if cfg!(windows) {
        s.replace('\\', "/")
    } else {
        s.into_owned()
    }
}

#[derive(Serialize)]
pub struct Ls {
    backend: String,
    entries: Vec<String>,
    entry_limit_reached: bool,
}

pub fn ls(path: &Path, limit: Option<usize>, cancel: &AtomicBool) -> Result<Ls> {
    check_cancel(cancel)?;
    ensure!(
        existing(path)?.is_dir(),
        "Not a directory: {}",
        path.display()
    );
    let mut infos = platform::scan_dir_entries(path, false).context("Cannot read directory")?;
    infos.sort_by_cached_key(|e| (e.name.to_string_lossy().to_lowercase(), e.name.clone()));
    let limit = limit.unwrap_or(500).max(1);
    let mut entries = Vec::new();
    for info in infos {
        check_cancel(cancel)?;
        let Some(dir) = info.listing_dir(path) else {
            continue;
        };
        if entries.len() == limit {
            return Ok(Ls {
                backend: platform::DIRECTORY_BACKEND.into(),
                entries,
                entry_limit_reached: true,
            });
        }
        let mut name = info.name.to_string_lossy().into_owned();
        if dir {
            name.push('/');
        }
        entries.push(name);
    }
    Ok(Ls {
        backend: platform::DIRECTORY_BACKEND.into(),
        entries,
        entry_limit_reached: false,
    })
}

pub(super) struct Pattern {
    glob: GlobMatcher,
    basename: bool,
    absolute: bool,
    negative: bool,
}
#[cfg(windows)]
fn strip_verbatim(path: &str) -> std::borrow::Cow<'_, str> {
    if let Some(unc) = path.strip_prefix("//?/UNC/") {
        format!("//{unc}").into()
    } else {
        path.strip_prefix("//?/").unwrap_or(path).into()
    }
}
impl Pattern {
    pub(super) fn new(source: &str, find: bool) -> Result<Self> {
        let normalized = if cfg!(windows) {
            source.replace('\\', "/")
        } else {
            source.to_owned()
        };
        let negative = !find && normalized.starts_with('!');
        let mut pattern = normalized[usize::from(negative)..]
            .trim_start_matches("./")
            .to_owned();
        let basename = !pattern.contains('/');
        let absolute = find && Path::new(&pattern).is_absolute();
        let fold = find && pattern == pattern.to_lowercase();
        #[cfg(windows)]
        if absolute {
            pattern = strip_verbatim(&pattern).into_owned();
        }
        if find && pattern.ends_with("/**") {
            pattern.push_str("/*");
        }
        let glob = GlobBuilder::new(&pattern)
            .literal_separator(true)
            .case_insensitive(fold)
            .backslash_escape(!cfg!(windows))
            .build()?
            .compile_matcher();
        Ok(Self {
            glob,
            basename,
            absolute,
            negative,
        })
    }
    pub(super) fn matches(&self, path: &Path, root: &Path) -> bool {
        #[cfg(windows)]
        if self.absolute {
            return self
                .glob
                .is_match(strip_verbatim(&path.to_string_lossy().replace('\\', "/")).as_ref());
        }
        let subject = if self.basename {
            Path::new(path.file_name().unwrap_or_default())
        } else if self.absolute {
            path
        } else {
            path.strip_prefix(root).unwrap_or(path)
        };
        self.glob.is_match(subject) != self.negative
    }
}

#[derive(Serialize)]
pub struct Find {
    backend: String,
    entries: Vec<String>,
    result_limit_reached: bool,
    indexed: bool,
}
pub fn find(
    manager: &WorkspaceManager,
    path: &Path,
    pattern: &str,
    limit: Option<usize>,
    cancel: &AtomicBool,
) -> Result<Find> {
    check_cancel(cancel)?;
    let dir = existing(path)?.is_dir();
    let root = fs::canonicalize(path)?;
    let glob = Pattern::new(pattern, true)?;
    let limit = limit.unwrap_or(1000).max(1);
    let (mut hits, indexed, backend) = if dir {
        manager.candidates(
            &root,
            path,
            None,
            limit.saturating_add(1),
            |e| glob.matches(&e.path, &root),
            false,
            cancel,
        )?
    } else {
        (Vec::new(), false, platform::DIRECTORY_BACKEND)
    };
    let result_limit_reached = hits.len() > limit;
    hits.truncate(limit);
    let mut entries: Vec<_> = hits
        .iter()
        .map(|e| {
            let mut name = relative(&e.path, &root);
            if e.dir {
                name.push('/');
            }
            name
        })
        .collect();
    entries.sort_unstable();
    Ok(Find {
        backend: backend.into(),
        entries,
        result_limit_reached,
        indexed,
    })
}
