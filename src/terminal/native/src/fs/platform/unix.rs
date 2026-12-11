use super::{DirEntryInfo, is_nonstandard_ascii_case_locale_name};
use std::ffi::OsString;
use std::fs;
use std::io;
use std::path::Path;

pub fn mtime_ns(meta: &fs::Metadata) -> i128 {
    use std::os::unix::fs::MetadataExt;
    i128::from(meta.mtime()) * 1_000_000_000 + i128::from(meta.mtime_nsec())
}

pub fn entry_info(path: &Path) -> io::Result<DirEntryInfo> {
    use std::os::unix::fs::MetadataExt;
    let meta = fs::symlink_metadata(path)?;
    Ok(DirEntryInfo {
        name: path.file_name().unwrap_or_default().into(),
        is_hidden: path
            .file_name()
            .unwrap_or_default()
            .as_encoded_bytes()
            .starts_with(b"."),
        is_dir: meta.is_dir(),
        is_file: meta.is_file(),
        is_symlink: meta.is_symlink(),
        is_reparse_point: false,
        link_target_dir: None,
        logical_size: meta.size(),
        allocated_size: meta.blocks() * 512,
        mtime_ns: mtime_ns(&meta),
        file_id: Some((meta.dev(), meta.ino())),
        nlink: Some(meta.nlink()),
    })
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum UnixScanMode {
    FullMetadata,
    Listing,
    FastTypes,
}

#[inline]
fn clear_errno() {
    #[cfg(any(target_os = "linux", target_os = "android"))]
    unsafe {
        *libc::__errno_location() = 0;
    }
    #[cfg(any(
        target_os = "macos",
        target_os = "ios",
        target_os = "freebsd",
        target_os = "dragonfly"
    ))]
    unsafe {
        *libc::__error() = 0;
    }
    #[cfg(any(target_os = "netbsd", target_os = "openbsd"))]
    unsafe {
        *libc::__errno() = 0;
    }
}

fn dir_entry_from_stat(name: OsString, st: &libc::stat) -> DirEntryInfo {
    let fmt = st.st_mode & libc::S_IFMT;
    DirEntryInfo {
        is_hidden: name.as_encoded_bytes().starts_with(b"."),
        name,
        is_dir: fmt == libc::S_IFDIR,
        is_file: fmt == libc::S_IFREG,
        is_symlink: fmt == libc::S_IFLNK,
        is_reparse_point: false,
        link_target_dir: None,
        logical_size: u64::try_from(st.st_size).unwrap_or(0),
        allocated_size: u64::try_from(st.st_blocks).unwrap_or(0).saturating_mul(512),
        mtime_ns: i128::from(st.st_mtime) * 1_000_000_000 + i128::from(st.st_mtime_nsec),
        file_id: Some((st.st_dev as u64, st.st_ino as u64)),
        nlink: Some(st.st_nlink as u64),
    }
}

pub(in crate::fs) struct UnixDirReader {
    stream: *mut libc::DIR,
    dirfd: libc::c_int,
    mode: UnixScanMode,
}

impl Drop for UnixDirReader {
    fn drop(&mut self) {
        unsafe {
            libc::closedir(self.stream);
        }
    }
}

impl UnixDirReader {
    fn open_mode(dir: &Path, mode: UnixScanMode) -> io::Result<Self> {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;

        let c_dir = CString::new(dir.as_os_str().as_bytes())
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "NUL byte in path"))?;
        let fd = unsafe {
            libc::open(
                c_dir.as_ptr(),
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC,
            )
        };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        let raw_dir = unsafe { libc::fdopendir(fd) };
        if raw_dir.is_null() {
            let err = io::Error::last_os_error();
            unsafe {
                libc::close(fd);
            }
            return Err(err);
        }
        let dirfd = unsafe { libc::dirfd(raw_dir) };
        if dirfd < 0 {
            let err = io::Error::last_os_error();
            unsafe {
                libc::closedir(raw_dir);
            }
            return Err(err);
        }
        Ok(Self {
            stream: raw_dir,
            dirfd,
            mode,
        })
    }

    pub(in crate::fs) fn open_fast(dir: &Path, need_metadata: bool) -> io::Result<Self> {
        Self::open_mode(
            dir,
            if need_metadata {
                UnixScanMode::FullMetadata
            } else {
                UnixScanMode::FastTypes
            },
        )
    }

    pub(in crate::fs) fn open_full(dir: &Path) -> io::Result<Self> {
        Self::open_mode(dir, UnixScanMode::FullMetadata)
    }

    pub(in crate::fs) fn child_kind(&self, name: &std::ffi::CStr) -> Option<(bool, bool)> {
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe {
            libc::fstatat(
                self.dirfd,
                name.as_ptr(),
                &mut st,
                libc::AT_SYMLINK_NOFOLLOW,
            )
        } != 0
        {
            return None;
        }
        let fmt = st.st_mode & libc::S_IFMT;
        Some((fmt == libc::S_IFDIR, fmt == libc::S_IFREG))
    }

    pub(in crate::fs) fn next_entry(&mut self) -> io::Result<Option<DirEntryInfo>> {
        use std::ffi::CStr;
        use std::os::unix::ffi::OsStrExt;

        loop {
            clear_errno();
            let ent = unsafe { libc::readdir(self.stream) };
            if ent.is_null() {
                let err = io::Error::last_os_error();
                if err.raw_os_error().unwrap_or(0) != 0 {
                    return Err(err);
                }
                return Ok(None);
            }
            let name_ptr = unsafe { std::ptr::addr_of!((*ent).d_name).cast::<libc::c_char>() };
            let name_bytes = unsafe { CStr::from_ptr(name_ptr).to_bytes() };
            if name_bytes == b"." || name_bytes == b".." {
                continue;
            }
            let name = std::ffi::OsStr::from_bytes(name_bytes).to_os_string();
            let info = if self.mode == UnixScanMode::FullMetadata {
                let mut st: libc::stat = unsafe { std::mem::zeroed() };
                if unsafe {
                    libc::fstatat(self.dirfd, name_ptr, &mut st, libc::AT_SYMLINK_NOFOLLOW)
                } != 0
                {
                    let err = io::Error::last_os_error();
                    if err.kind() == io::ErrorKind::NotFound {
                        continue;
                    }
                    return Err(err);
                }
                dir_entry_from_stat(name, &st)
            } else {
                let d_type = unsafe { (*ent).d_type };
                let (is_dir, is_file, is_symlink) = match d_type {
                    libc::DT_DIR => (true, false, false),
                    libc::DT_REG => (false, true, false),
                    libc::DT_LNK => (false, false, true),
                    libc::DT_FIFO | libc::DT_CHR | libc::DT_BLK | libc::DT_SOCK => {
                        (false, false, false)
                    }
                    _ => {
                        let mut st: libc::stat = unsafe { std::mem::zeroed() };
                        if unsafe {
                            libc::fstatat(self.dirfd, name_ptr, &mut st, libc::AT_SYMLINK_NOFOLLOW)
                        } != 0
                        {
                            let err = io::Error::last_os_error();
                            if err.kind() == io::ErrorKind::NotFound {
                                continue;
                            }
                            return Err(err);
                        }
                        let fmt = st.st_mode & libc::S_IFMT;
                        (
                            fmt == libc::S_IFDIR,
                            fmt == libc::S_IFREG,
                            fmt == libc::S_IFLNK,
                        )
                    }
                };
                let link_target_dir = if self.mode == UnixScanMode::Listing && is_symlink {
                    let mut st: libc::stat = unsafe { std::mem::zeroed() };
                    (unsafe { libc::fstatat(self.dirfd, name_ptr, &mut st, 0) } == 0)
                        .then(|| (st.st_mode & libc::S_IFMT) == libc::S_IFDIR)
                } else {
                    None
                };
                DirEntryInfo {
                    is_hidden: name_bytes.starts_with(b"."),
                    name,
                    is_dir,
                    link_target_dir,
                    is_file,
                    is_symlink,
                    ..DirEntryInfo::default()
                }
            };
            return Ok(Some(info));
        }
    }
}

fn scan_dir_unix(dir: &Path, mode: UnixScanMode) -> io::Result<Vec<DirEntryInfo>> {
    let mut reader = UnixDirReader::open_mode(dir, mode)?;
    let mut found = Vec::new();
    while let Some(info) = reader.next_entry()? {
        found.push(info);
    }
    Ok(found)
}

pub fn scan_dir_entries(dir: &Path, need_metadata: bool) -> io::Result<Vec<DirEntryInfo>> {
    scan_dir_unix(
        dir,
        if need_metadata {
            UnixScanMode::FullMetadata
        } else {
            UnixScanMode::Listing
        },
    )
}

pub fn scan_dir_entries_fast(dir: &Path, need_metadata: bool) -> io::Result<Vec<DirEntryInfo>> {
    scan_dir_unix(
        dir,
        if need_metadata {
            UnixScanMode::FullMetadata
        } else {
            UnixScanMode::FastTypes
        },
    )
}

pub fn long_path(path: &Path) -> std::path::PathBuf {
    path.to_path_buf()
}

pub fn ps_sort_key(name: &str) -> Vec<u8> {
    name.to_lowercase().into_bytes()
}

pub fn ps_has_nonstandard_ascii_case() -> bool {
    for key in ["LC_ALL", "LC_CTYPE", "LANG"] {
        if let Ok(val) = std::env::var(key)
            && !val.trim().is_empty()
        {
            return is_nonstandard_ascii_case_locale_name(&val);
        }
    }
    false
}
