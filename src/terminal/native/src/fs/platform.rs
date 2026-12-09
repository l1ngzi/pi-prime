use std::ffi::OsString;
use std::fs;
use std::io;
use std::path::Path;

pub const DIRECTORY_BACKEND: &str = if cfg!(windows) {
    "nt_query_directory"
} else {
    "posix"
};

#[derive(Debug, Default, serde::Serialize, serde::Deserialize)]
pub struct DirEntryInfo {
    #[cfg_attr(windows, serde(with = "wire_name"))]
    pub name: OsString,
    pub is_dir: bool,
    pub is_file: bool,
    pub is_symlink: bool,
    pub is_reparse_point: bool,
    #[serde(default)]
    pub is_hidden: bool,
    #[cfg(windows)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attributes: Option<u32>,
    #[cfg(unix)]
    pub(super) link_target_dir: Option<bool>,
    pub logical_size: u64,
    pub allocated_size: u64,
    pub mtime_ns: i128,
    pub file_id: Option<(u64, u64)>,
    pub nlink: Option<u64>,
}

// JSON strings cover ordinary names. Preserve unpaired NTFS UTF-16 units on IPC too.
#[cfg(windows)]
mod wire_name {
    use super::OsString;
    use serde::{Deserialize, Deserializer, Serialize, Serializer};
    use std::ffi::OsStr;
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    pub fn serialize<S: Serializer>(s: &OsStr, ser: S) -> Result<S::Ok, S::Error> {
        match s.to_str() {
            Some(text) => ser.serialize_str(text),
            None => s.encode_wide().collect::<Vec<_>>().serialize(ser),
        }
    }
    pub fn deserialize<'de, D: Deserializer<'de>>(de: D) -> Result<OsString, D::Error> {
        #[derive(Deserialize)]
        #[serde(untagged)]
        enum Name {
            Text(String),
            Units(Vec<u16>),
        }
        Ok(match Name::deserialize(de)? {
            Name::Text(s) => s.into(),
            Name::Units(w) => OsString::from_wide(&w),
        })
    }
}

impl DirEntryInfo {
    pub fn is_system(&self) -> bool {
        #[cfg(windows)]
        {
            self.attributes.unwrap_or(0) & winapi::um::winnt::FILE_ATTRIBUTE_SYSTEM != 0
        }
        #[cfg(not(windows))]
        {
            false
        }
    }
    pub fn traversable(&self) -> bool {
        self.is_dir && !self.is_symlink && !self.is_reparse_point
    }
    pub fn searchable(&self) -> bool {
        self.is_file && !self.is_symlink && !self.is_reparse_point
    }
    pub fn listing_dir(&self, _parent: &Path) -> Option<bool> {
        if self.is_symlink || self.is_reparse_point {
            #[cfg(unix)]
            return self.link_target_dir;
            #[cfg(windows)]
            return fs::metadata(_parent.join(&self.name))
                .ok()
                .map(|m| m.is_dir());
        }
        Some(self.is_dir)
    }
}

pub fn open_file(path: &Path) -> io::Result<fs::File> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        // A regular entry can be replaced by a FIFO between listing and open.
        options.custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(
            winapi::um::winbase::FILE_FLAG_OPEN_REPARSE_POINT
                | winapi::um::winbase::FILE_FLAG_SEQUENTIAL_SCAN,
        );
    }
    options.open(path)
}

#[allow(dead_code)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StorageKind {
    Ssd,
    Hdd,
    Network,
}

#[cfg(any(windows, target_os = "linux"))]
static STORAGE_CACHE: std::sync::OnceLock<
    std::sync::Mutex<std::collections::HashMap<String, StorageKind>>,
> = std::sync::OnceLock::new();

pub fn storage_kind(path: &Path) -> StorageKind {
    #[cfg(windows)]
    {
        detect_windows_storage(path)
    }
    #[cfg(target_os = "linux")]
    {
        detect_linux_storage(path)
    }
    #[cfg(target_os = "macos")]
    {
        detect_macos_storage(path)
    }
    #[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
    {
        let _ = path;
        StorageKind::Ssd
    }
}

#[cfg(windows)]
fn detect_windows_storage(path: &Path) -> StorageKind {
    use std::ffi::OsStr;
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use std::ptr::null_mut;
    use winapi::um::{
        fileapi::{
            CreateFileW, GetDriveTypeW, GetVolumeNameForVolumeMountPointW, GetVolumePathNameW,
            OPEN_EXISTING,
        },
        handleapi::{CloseHandle, INVALID_HANDLE_VALUE},
        ioapiset::DeviceIoControl,
        winbase::{DRIVE_CDROM, DRIVE_REMOTE, DRIVE_REMOVABLE},
        winioctl::{
            IOCTL_STORAGE_QUERY_PROPERTY, PropertyStandardQuery, STORAGE_PROPERTY_QUERY,
            StorageDeviceSeekPenaltyProperty,
        },
        winnt::{FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE},
    };
    #[repr(C)]
    struct DeviceSeekPenaltyDescriptor {
        version: u32,
        size: u32,
        incurs_seek_penalty: u8,
    }

    let raw = path.to_string_lossy();
    let raw_bytes = raw.as_bytes();
    if (raw_bytes.starts_with(br"\\")
        && !raw_bytes.starts_with(br"\\?\")
        && !raw_bytes.starts_with(br"\\.\"))
        || raw_bytes
            .get(..8)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case(br"\\?\UNC\"))
    {
        return StorageKind::Network;
    }

    let abs = std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf());
    let wide: Vec<u16> = OsStr::new(&abs).encode_wide().chain(Some(0)).collect();
    let mut vol = vec![0u16; wide.len().max(260) + 1];
    let vol_root =
        if unsafe { GetVolumePathNameW(wide.as_ptr(), vol.as_mut_ptr(), vol.len() as u32) != 0 } {
            let len = vol.iter().position(|&c| c == 0).unwrap_or(vol.len());
            OsString::from_wide(&vol[..len])
                .to_string_lossy()
                .into_owned()
        } else {
            let s = abs.to_string_lossy();
            let trimmed = s.strip_prefix(r"\\?\").unwrap_or(&s);
            let bytes = trimmed.as_bytes();
            if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
                format!("{}:\\", bytes[0] as char)
            } else {
                return StorageKind::Ssd;
            }
        };

    let key = vol_root.to_lowercase();
    let cache = STORAGE_CACHE.get_or_init(Default::default);
    if let Some(&kind) = cache.lock().unwrap().get(&key) {
        return kind;
    }

    let kind = (|| {
        let vol_wide: Vec<u16> = OsStr::new(&vol_root).encode_wide().chain(Some(0)).collect();
        let drive_type = unsafe { GetDriveTypeW(vol_wide.as_ptr()) };
        if drive_type == DRIVE_REMOTE {
            return StorageKind::Network;
        }
        if drive_type == DRIVE_CDROM {
            return StorageKind::Hdd;
        }
        let device: Option<Vec<u16>> = {
            let b = vol_root.as_bytes();
            if b.len() == 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && b[2] == b'\\' {
                Some(
                    OsStr::new(&format!(r"\\.\{}:", b[0] as char))
                        .encode_wide()
                        .chain(Some(0))
                        .collect(),
                )
            } else {
                let mut guid = [0u16; 64];
                if unsafe {
                    GetVolumeNameForVolumeMountPointW(
                        vol_wide.as_ptr(),
                        guid.as_mut_ptr(),
                        guid.len() as u32,
                    ) != 0
                } {
                    let mut len = guid.iter().position(|&c| c == 0).unwrap_or(guid.len());
                    if len > 0 && guid[len - 1] == b'\\' as u16 {
                        len -= 1;
                    }
                    let mut out = guid[..len].to_vec();
                    out.push(0);
                    Some(out)
                } else {
                    None
                }
            }
        };
        if let Some(dev) = device {
            let handle = unsafe {
                CreateFileW(
                    dev.as_ptr(),
                    0,
                    FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                    null_mut(),
                    OPEN_EXISTING,
                    0,
                    null_mut(),
                )
            };
            if handle != INVALID_HANDLE_VALUE {
                let query = STORAGE_PROPERTY_QUERY {
                    PropertyId: StorageDeviceSeekPenaltyProperty,
                    QueryType: PropertyStandardQuery,
                    AdditionalParameters: [0],
                };
                let mut desc = DeviceSeekPenaltyDescriptor {
                    version: 0,
                    size: 0,
                    incurs_seek_penalty: 0,
                };
                let mut returned = 0u32;
                let ok = unsafe {
                    DeviceIoControl(
                        handle,
                        IOCTL_STORAGE_QUERY_PROPERTY,
                        (&query as *const STORAGE_PROPERTY_QUERY).cast_mut().cast(),
                        std::mem::size_of::<STORAGE_PROPERTY_QUERY>() as u32,
                        (&mut desc as *mut DeviceSeekPenaltyDescriptor).cast(),
                        std::mem::size_of::<DeviceSeekPenaltyDescriptor>() as u32,
                        &mut returned,
                        null_mut(),
                    ) != 0
                };
                unsafe {
                    CloseHandle(handle);
                }
                if ok && returned as usize >= std::mem::size_of::<DeviceSeekPenaltyDescriptor>() {
                    return if desc.incurs_seek_penalty != 0 {
                        StorageKind::Hdd
                    } else {
                        StorageKind::Ssd
                    };
                }
            }
        }
        if drive_type == DRIVE_REMOVABLE {
            StorageKind::Hdd
        } else {
            StorageKind::Ssd
        }
    })();

    cache.lock().unwrap().insert(key, kind);
    kind
}

#[cfg(target_os = "linux")]
fn detect_linux_storage(path: &Path) -> StorageKind {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::MetadataExt;

    let probe = if path.exists() {
        path
    } else {
        path.parent().unwrap_or(path)
    };
    if let Ok(c_path) = CString::new(probe.as_os_str().as_bytes()) {
        let mut st: libc::statfs = unsafe { std::mem::zeroed() };
        if unsafe { libc::statfs(c_path.as_ptr(), &mut st) } == 0 {
            let magic = st.f_type as u64;
            if matches!(
                magic,
                0x6969 | 0x517B | 0xFF534D42 | 0xFE534D42 | 0x01021997
            ) {
                return StorageKind::Network;
            }
        }
    }
    let Ok(meta) = fs::metadata(probe) else {
        return StorageKind::Ssd;
    };
    let dev = meta.dev();
    let major = ((dev >> 8) & 0x0fff) | ((dev >> 32) & !0x0fff);
    let minor = (dev & 0x00ff) | ((dev >> 12) & !0x00ff);
    let key = format!("{major}:{minor}");
    let cache = STORAGE_CACHE.get_or_init(Default::default);
    if let Some(&kind) = cache.lock().unwrap().get(&key) {
        return kind;
    }
    let rotational = [
        format!("/sys/dev/block/{major}:{minor}/queue/rotational"),
        format!("/sys/dev/block/{major}:{minor}/../queue/rotational"),
    ]
    .into_iter()
    .find_map(|p| fs::read_to_string(p).ok());
    let kind = if rotational.as_deref().map(str::trim) == Some("1") {
        StorageKind::Hdd
    } else {
        StorageKind::Ssd
    };
    cache.lock().unwrap().insert(key, kind);
    kind
}

#[cfg(target_os = "macos")]
fn detect_macos_storage(path: &Path) -> StorageKind {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    let probe = if path.exists() {
        path
    } else {
        path.parent().unwrap_or(path)
    };
    let Ok(c_path) = CString::new(probe.as_os_str().as_bytes()) else {
        return StorageKind::Ssd;
    };
    let mut st: libc::statfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statfs(c_path.as_ptr(), &mut st) } == 0
        && (st.f_flags & libc::MNT_LOCAL as u32) == 0
    {
        return StorageKind::Network;
    }
    StorageKind::Ssd
}

#[cfg(unix)]
pub fn mtime_ns(meta: &fs::Metadata) -> i128 {
    use std::os::unix::fs::MetadataExt;
    i128::from(meta.mtime()) * 1_000_000_000 + i128::from(meta.mtime_nsec())
}

#[cfg(unix)]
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

#[cfg(unix)]
#[derive(Clone, Copy, PartialEq, Eq)]
enum UnixScanMode {
    FullMetadata,
    Listing,
    FastTypes,
}

#[cfg(unix)]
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

#[cfg(unix)]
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

#[cfg(unix)]
pub(super) struct UnixDirReader {
    stream: *mut libc::DIR,
    dirfd: libc::c_int,
    mode: UnixScanMode,
}

#[cfg(unix)]
impl Drop for UnixDirReader {
    fn drop(&mut self) {
        unsafe {
            libc::closedir(self.stream);
        }
    }
}

#[cfg(unix)]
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

    pub(super) fn open_fast(dir: &Path, need_metadata: bool) -> io::Result<Self> {
        Self::open_mode(
            dir,
            if need_metadata {
                UnixScanMode::FullMetadata
            } else {
                UnixScanMode::FastTypes
            },
        )
    }

    pub(super) fn open_full(dir: &Path) -> io::Result<Self> {
        Self::open_mode(dir, UnixScanMode::FullMetadata)
    }

    pub(super) fn child_kind(&self, name: &std::ffi::CStr) -> Option<(bool, bool)> {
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

    pub(super) fn next_entry(&mut self) -> io::Result<Option<DirEntryInfo>> {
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

#[cfg(unix)]
fn scan_dir_unix(dir: &Path, mode: UnixScanMode) -> io::Result<Vec<DirEntryInfo>> {
    let mut reader = UnixDirReader::open_mode(dir, mode)?;
    let mut found = Vec::new();
    while let Some(info) = reader.next_entry()? {
        found.push(info);
    }
    Ok(found)
}

#[cfg(unix)]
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

#[cfg(unix)]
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

#[cfg(windows)]
pub fn scan_dir_entries_fast(dir: &Path, need_metadata: bool) -> io::Result<Vec<DirEntryInfo>> {
    scan_dir_entries(dir, need_metadata)
}

#[cfg(windows)]
pub use windows::{
    DirHandle, RawDirEntry, dir_handle_is_empty, entry_info, exact_path, long_path, mtime_ns,
    open_dir_child, open_dir_child_access, open_dir_exact, open_dir_root,
    ps_has_nonstandard_ascii_case, ps_sort_key, scan_dir_entries, scan_dir_handle,
    scan_dir_handle_streaming, shell_culture, volume_serial, wide_exact,
};

fn is_nonstandard_ascii_case_locale_name(name: &str) -> bool {
    let lower = name.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return false;
    }
    let primary = lower.split(['-', '_', '.', '@']).next().unwrap_or_default();
    if matches!(primary, "tr" | "az" | "cu") {
        return true;
    }
    lower
        .split(['.', '@'])
        .next()
        .is_some_and(|tag| tag.ends_with("-posix") || tag.ends_with("_posix"))
}

#[cfg(unix)]
pub fn long_path(path: &Path) -> std::path::PathBuf {
    path.to_path_buf()
}

#[cfg(unix)]
pub fn ps_sort_key(name: &str) -> Vec<u8> {
    name.to_lowercase().into_bytes()
}

#[cfg(unix)]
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

#[cfg(windows)]
mod windows {
    use super::*;
    use std::cell::RefCell;
    use std::collections::HashMap;
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use std::os::windows::fs::MetadataExt;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::path::PathBuf;
    use std::ptr::{null, null_mut};
    use std::sync::{Mutex, OnceLock};
    use winapi::um::{
        fileapi::*, handleapi::INVALID_HANDLE_VALUE, libloaderapi::*, minwinbase::FileStandardInfo,
        winbase::*, winnt::*,
    };

    const FILETIME_EPOCH: i128 = 116_444_736_000_000_000;

    pub fn ps_has_nonstandard_ascii_case() -> bool {
        use winapi::um::winnls::GetUserDefaultLocaleName;
        static NONSTANDARD: OnceLock<bool> = OnceLock::new();
        *NONSTANDARD.get_or_init(|| {
            let mut locale = [0u16; 85];
            let n = unsafe { GetUserDefaultLocaleName(locale.as_mut_ptr(), locale.len() as i32) };
            if n <= 0 {
                return true;
            }
            let name = String::from_utf16_lossy(&locale[..n as usize - 1]);
            if is_nonstandard_ascii_case_locale_name(&name) {
                return true;
            }
            for key in ["LC_ALL", "LC_CTYPE", "LANG"] {
                if let Ok(val) = std::env::var(key)
                    && !val.trim().is_empty()
                {
                    return is_nonstandard_ascii_case_locale_name(&val);
                }
            }
            false
        })
    }

    // Get-ChildItem orders each directory with .NET's CurrentCultureIgnoreCase. Use
    // the system ICU collation before native -First/-Skip/aggregate pushdown.
    pub fn ps_sort_key(name: &str) -> Vec<u8> {
        use std::ffi::{CString, c_char, c_void};
        use winapi::um::winnls::GetUserDefaultLocaleName;
        type Open = unsafe extern "C" fn(*const c_char, *mut i32) -> *const c_void;
        type SortKey = unsafe extern "C" fn(*const c_void, *const u16, i32, *mut u8, i32) -> i32;
        // A read-only ICU collator is thread-safe and retained with its DLL for the bridge lifetime.
        static COLLATOR: OnceLock<Option<(usize, SortKey)>> = OnceLock::new();
        let state = COLLATOR.get_or_init(|| unsafe {
            let mut locale = [0u16; 85];
            let n = GetUserDefaultLocaleName(locale.as_mut_ptr(), locale.len() as i32);
            if n <= 0 {
                return None;
            }
            let locale =
                String::from_utf16_lossy(&locale[..n as usize - 1]) + "@colStrength=secondary";
            let locale = CString::new(locale).ok()?;
            let dll_name: Vec<_> = "icu.dll\0".encode_utf16().collect();
            let dll = LoadLibraryExW(dll_name.as_ptr(), null_mut(), LOAD_LIBRARY_SEARCH_SYSTEM32);
            if dll.is_null() {
                return None;
            }
            let open = GetProcAddress(dll, c"ucol_open".as_ptr());
            let key = GetProcAddress(dll, c"ucol_getSortKey".as_ptr());
            if open.is_null() || key.is_null() {
                return None;
            }
            let mut status = 0;
            let collator = std::mem::transmute::<_, Open>(open)(locale.as_ptr(), &mut status);
            (status <= 0 && !collator.is_null())
                .then(|| (collator as usize, std::mem::transmute::<_, SortKey>(key)))
        });
        let Some((collator, key)) = state else {
            return name.to_lowercase().into_bytes();
        };
        let input: Vec<_> = name.encode_utf16().collect();
        let mut output = vec![0; input.len() * 2 + 8];
        loop {
            let n = unsafe {
                key(
                    *collator as *const _,
                    input.as_ptr(),
                    input.len() as i32,
                    output.as_mut_ptr(),
                    output.len() as i32,
                )
            } as usize;
            if n <= output.len() {
                output.truncate(n);
                return output;
            }
            output.resize(n, 0);
        }
    }

    // Read the current user's regional overrides once, without launching a shell.
    pub fn shell_culture() -> Option<serde_json::Value> {
        use winapi::um::winnls::{GetLocaleInfoEx, GetUserDefaultUILanguage, LCIDToLocaleName};
        fn info(kind: u32) -> Option<String> {
            let mut buf = [0u16; 128];
            let n = unsafe { GetLocaleInfoEx(null(), kind, buf.as_mut_ptr(), buf.len() as i32) };
            (n > 0).then(|| String::from_utf16_lossy(&buf[..n as usize - 1]))
        }
        let mut locale = [0u16; 85];
        let n = unsafe {
            LCIDToLocaleName(
                GetUserDefaultUILanguage().into(),
                locale.as_mut_ptr(),
                locale.len() as i32,
                0,
            )
        };
        if n <= 0 {
            return None;
        }
        let mut obj = serde_json::json!({
            "uiLocale": String::from_utf16_lossy(&locale[..n as usize - 1]),
            "shortDate": info(0x1f)?, // LOCALE_SSHORTDATE
            "shortTime": info(0x79)?, // LOCALE_SSHORTTIME
            "am": info(0x28)?,        // LOCALE_S1159
            "pm": info(0x29)?,        // LOCALE_S2359
            "decimalSeparator": info(0x0e)?, // LOCALE_SDECIMAL
            "decimalDigits": info(0x11)?.parse::<u8>().ok()?, // LOCALE_IDIGITS
        });
        if let Some(long_time) = info(0x1003) {
            // LOCALE_STIMEFORMAT
            obj["longTime"] = serde_json::json!(long_time);
        }
        if let Some(format_locale) = info(0x005c) {
            // LOCALE_SNAME (user regional format locale, independent of UI display language)
            obj["formatLocale"] = serde_json::json!(format_locale);
        }
        if let Some(cal) = info(0x1009) {
            // LOCALE_ICALENDARTYPE: "1" = CAL_GREGORIAN
            obj["gregorian"] = serde_json::json!(cal.trim() == "1");
        }
        Some(obj)
    }
    fn unix_ns(ticks: i128) -> i128 {
        (ticks - FILETIME_EPOCH) * 100
    }
    pub fn mtime_ns(meta: &fs::Metadata) -> i128 {
        unix_ns(meta.last_write_time().into())
    }

    fn starts_with_ascii_ci(units: &[u16], prefix: &[u8]) -> bool {
        units.len() >= prefix.len()
            && units[..prefix.len()]
                .iter()
                .zip(prefix)
                .all(|(&u, &b)| u < 128 && (u as u8).eq_ignore_ascii_case(&b))
    }

    fn is_verbatim_root(units: &[u16]) -> bool {
        if !units.ends_with(&[92]) {
            return false;
        }
        // `\\?\X:\` or `\\.\X:\`
        if units.len() == 7 && units[5] == 58 {
            return true;
        }
        // `\\?\Volume{GUID}\` (no `\` inside `Volume{GUID}`)
        if starts_with_ascii_ci(units, br"\\?\volume{") && !units[4..units.len() - 1].contains(&92)
        {
            return true;
        }
        // `\\?\UNC\server\share\` (exactly one `\` separating server and share)
        if starts_with_ascii_ci(units, br"\\?\unc\") {
            let body = &units[8..units.len() - 1];
            return body.iter().filter(|&&u| u == 92).count() == 1;
        }
        false
    }

    /// Encode an already-resolved absolute Windows path directly as a verbatim `\\?\`
    /// UTF-16 NUL-terminated buffer without calling Win32 path normalization (`GetFullPathNameW`),
    /// preserving trailing dots/spaces, reserved names, volume GUID roots, and long paths.
    pub fn wide_exact(path: &Path) -> io::Result<Vec<u16>> {
        let mut units: Vec<u16> = path.as_os_str().encode_wide().collect();
        if units.is_empty() || units.contains(&0) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Empty or NUL in path",
            ));
        }
        for u in &mut units {
            if *u == 47 {
                *u = 92;
            }
        }
        if !units.starts_with(&[92, 92, 63, 92]) && !units.starts_with(&[92, 92, 46, 92]) {
            if units.starts_with(&[92, 92]) {
                units.splice(..2, r"\\?\UNC\".encode_utf16());
            } else {
                units.splice(..0, r"\\?\".encode_utf16());
            }
        }
        // Collapse redundant trailing separators, keeping the final `\` on drive/UNC/Volume GUID roots.
        while units.len() > 4 && units.ends_with(&[92]) {
            if is_verbatim_root(&units) {
                break;
            }
            units.pop();
        }
        units.push(0);
        Ok(units)
    }

    pub fn exact_path(path: &Path) -> Option<PathBuf> {
        let wide = wide_exact(path).ok()?;
        let body = wide.strip_suffix(&[0]).unwrap_or(&wide);
        Some(PathBuf::from(OsString::from_wide(body)))
    }

    fn wide(path: &Path) -> io::Result<Vec<u16>> {
        let absolute = std::path::absolute(path)?;
        let mut units: Vec<_> = absolute.as_os_str().encode_wide().collect();
        if units.contains(&0) {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "NUL in path"));
        }
        if units.len() > 240
            && !units.starts_with(&[92, 92, 63, 92])
            && !units.starts_with(&[92, 92, 46, 92])
        {
            if units.starts_with(&[92, 92]) {
                units.splice(..2, r"\\?\UNC\".encode_utf16());
            } else {
                units.splice(..0, r"\\?\".encode_utf16());
            }
        }
        units.push(0);
        Ok(units)
    }

    /// Expand Windows 8.3 short path segments (such as `RUNNER~1`) without resolving symlinks.
    pub fn long_path(path: &Path) -> PathBuf {
        let Ok(input) = wide(path) else {
            return path.to_path_buf();
        };
        let added_verbatim = input.starts_with(&[92, 92, 63, 92])
            && !path.as_os_str().encode_wide().take(4).eq([92, 92, 63, 92]);
        let needed = unsafe { GetLongPathNameW(input.as_ptr(), null_mut(), 0) } as usize;
        if needed == 0 {
            return path.to_path_buf();
        }
        let mut buf = vec![0u16; needed];
        let written =
            unsafe { GetLongPathNameW(input.as_ptr(), buf.as_mut_ptr(), buf.len() as u32) }
                as usize;
        if written == 0 || written >= buf.len() {
            return path.to_path_buf();
        }
        let mut slice = &buf[..written];
        if added_verbatim {
            if let Some(unc) = slice.strip_prefix(&[92, 92, 63, 92, 85, 78, 67, 92]) {
                let mut restored = vec![92u16, 92];
                restored.extend_from_slice(unc);
                return PathBuf::from(OsString::from_wide(&restored));
            }
            if let Some(local) = slice.strip_prefix(&[92, 92, 63, 92]) {
                slice = local;
            }
        }
        PathBuf::from(OsString::from_wide(slice))
    }

    fn open(path: &Path, access: u32, flags: u32) -> io::Result<OwnedHandle> {
        let name = wide(path)?;
        let handle = unsafe {
            CreateFileW(
                name.as_ptr(),
                access,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                null_mut(),
                OPEN_EXISTING,
                FILE_FLAG_BACKUP_SEMANTICS | flags,
                null_mut(),
            )
        };
        if handle == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        Ok(unsafe { OwnedHandle::from_raw_handle(handle.cast()) })
    }

    fn handle_info(handle: &OwnedHandle) -> io::Result<BY_HANDLE_FILE_INFORMATION> {
        let mut info = std::mem::MaybeUninit::uninit();
        if unsafe { GetFileInformationByHandle(handle.as_raw_handle().cast(), info.as_mut_ptr()) }
            == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(unsafe { info.assume_init() })
    }

    // Every directory in an enumeration belongs to the same volume until a
    // mount point, which the walker never descends into.
    pub fn volume_serial(dir: &Path) -> u64 {
        static SERIALS: OnceLock<Mutex<HashMap<PathBuf, u64>>> = OnceLock::new();
        let root = dir.ancestors().last().unwrap_or(dir);
        let cache = SERIALS.get_or_init(Default::default);
        if let Some(serial) = cache.lock().unwrap().get(root) {
            return *serial;
        }
        let Ok(info) = open(root, FILE_READ_ATTRIBUTES, 0).and_then(|h| handle_info(&h)) else {
            return 0;
        };
        let serial = u64::from(info.dwVolumeSerialNumber);
        cache.lock().unwrap().insert(root.to_owned(), serial);
        serial
    }

    pub fn entry_info(path: &Path) -> io::Result<DirEntryInfo> {
        let meta = fs::symlink_metadata(path)?;
        let mut entry = DirEntryInfo {
            name: path.file_name().unwrap_or_default().into(),
            attributes: Some(meta.file_attributes()),
            is_hidden: meta.file_attributes() & FILE_ATTRIBUTE_HIDDEN != 0,
            is_dir: meta.file_attributes() & FILE_ATTRIBUTE_DIRECTORY != 0,
            is_file: meta.is_file(),
            is_symlink: meta.is_symlink(),
            is_reparse_point: meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0,
            logical_size: meta.len(),
            allocated_size: meta.len(),
            mtime_ns: mtime_ns(&meta),
            ..Default::default()
        };
        if let Ok(handle) = open(path, FILE_READ_ATTRIBUTES, FILE_FLAG_OPEN_REPARSE_POINT) {
            if let Ok(info) = handle_info(&handle) {
                let id = (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow);
                entry.file_id = (id != 0).then_some((info.dwVolumeSerialNumber.into(), id));
                entry.nlink = Some(info.nNumberOfLinks.into());
            }
            let mut standard = std::mem::MaybeUninit::<FILE_STANDARD_INFO>::uninit();
            if unsafe {
                GetFileInformationByHandleEx(
                    handle.as_raw_handle().cast(),
                    FileStandardInfo,
                    standard.as_mut_ptr().cast(),
                    size_of::<FILE_STANDARD_INFO>() as u32,
                )
            } != 0
            {
                entry.allocated_size =
                    unsafe { (*standard.assume_init().AllocationSize.QuadPart()).max(0) as u64 };
            }
        }
        Ok(entry)
    }

    // IO_STATUS_BLOCK's first member is a pointer-sized union. All requests
    // use a synchronous handle, with a null event, APC and name filter.
    #[repr(C)]
    struct IoStatus {
        status: usize,
        information: usize,
    }
    #[repr(C)]
    struct UnicodeString {
        length: u16,
        maximum_length: u16,
        buffer: *const u16,
    }
    #[repr(C)]
    struct ObjectAttributes {
        length: u32,
        root_directory: HANDLE,
        object_name: *const UnicodeString,
        attributes: u32,
        security_descriptor: *mut std::ffi::c_void,
        security_quality_of_service: *mut std::ffi::c_void,
    }
    type Query = unsafe extern "system" fn(
        HANDLE,
        HANDLE,
        *mut std::ffi::c_void,
        *mut std::ffi::c_void,
        *mut IoStatus,
        *mut u8,
        u32,
        u32,
        u8,
        *const u16,
        u8,
    ) -> i32;
    type NtOpenFileFn = unsafe extern "system" fn(
        *mut HANDLE,
        u32,
        *const ObjectAttributes,
        *mut IoStatus,
        u32,
        u32,
    ) -> i32;
    type RtlNtStatusToDosErrorFn = unsafe extern "system" fn(i32) -> u32;

    #[derive(Clone, Copy)]
    struct NtdllApi {
        query: Query,
        open: Option<NtOpenFileFn>,
        to_dos_error: Option<RtlNtStatusToDosErrorFn>,
    }

    fn ntdll_api() -> Option<NtdllApi> {
        static API: OnceLock<Option<NtdllApi>> = OnceLock::new();
        *API.get_or_init(|| unsafe {
            let name: Vec<_> = "ntdll.dll\0".encode_utf16().collect();
            let dll = GetModuleHandleW(name.as_ptr());
            if dll.is_null() {
                return None;
            }
            let query_addr = GetProcAddress(dll, c"NtQueryDirectoryFile".as_ptr());
            if query_addr.is_null() {
                return None;
            }
            let open_addr = GetProcAddress(dll, c"NtOpenFile".as_ptr());
            let dos_addr = GetProcAddress(dll, c"RtlNtStatusToDosError".as_ptr());
            Some(NtdllApi {
                query: std::mem::transmute::<winapi::shared::minwindef::FARPROC, Query>(query_addr),
                open: (!open_addr.is_null()).then(|| {
                    std::mem::transmute::<winapi::shared::minwindef::FARPROC, NtOpenFileFn>(
                        open_addr,
                    )
                }),
                to_dos_error:
                    (!dos_addr.is_null()).then(|| {
                        std::mem::transmute::<
                            winapi::shared::minwindef::FARPROC,
                            RtlNtStatusToDosErrorFn,
                        >(dos_addr)
                    }),
            })
        })
    }

    /// Resolve the verbatim path of an already-opened directory handle for compatibility fallback.
    pub fn handle_path(handle: &DirHandle) -> io::Result<PathBuf> {
        let mut buf = vec![0u16; 512];
        loop {
            let n = unsafe {
                GetFinalPathNameByHandleW(
                    handle.0.as_raw_handle().cast(),
                    buf.as_mut_ptr(),
                    buf.len() as u32,
                    0,
                )
            } as usize;
            if n == 0 {
                return Err(io::Error::last_os_error());
            }
            if n < buf.len() {
                return Ok(PathBuf::from(OsString::from_wide(&buf[..n])));
            }
            buf.resize(n + 1, 0);
        }
    }

    #[cfg(test)]
    pub(super) fn handle_identity(handle: &OwnedHandle) -> io::Result<(u32, u64, u32)> {
        let info = handle_info(handle)?;
        let id = (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow);
        Ok((info.dwVolumeSerialNumber, id, info.dwFileAttributes))
    }

    fn query_function() -> Option<Query> {
        ntdll_api().map(|api| api.query)
    }

    fn ntstatus_to_io_error(status: i32) -> io::Error {
        if let Some(to_dos) = ntdll_api().and_then(|api| api.to_dos_error) {
            let code = unsafe { to_dos(status) };
            // 317 == ERROR_MR_MID_NOT_FOUND
            if code != 0 && code != 317 {
                return io::Error::from_raw_os_error(code as i32);
            }
        }
        io::Error::other(format!("NT API returned {:#010x}", status as u32))
    }

    const FILE_DIRECTORY_FILE: u32 = 0x0000_0001;
    const FILE_SYNCHRONOUS_IO_NONALERT: u32 = 0x0000_0020;
    const FILE_OPEN_FOR_BACKUP_INTENT: u32 = 0x0000_4000;
    const FILE_OPEN_REPARSE_POINT: u32 = 0x0020_0000;

    fn process_has_backup_privilege() -> bool {
        use winapi::um::processthreadsapi::{GetCurrentProcess, OpenProcessToken};
        use winapi::um::securitybaseapi::PrivilegeCheck;
        use winapi::um::winbase::LookupPrivilegeValueW;
        static HAS: OnceLock<bool> = OnceLock::new();
        *HAS.get_or_init(|| unsafe {
            let mut tok = null_mut();
            if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut tok) == 0 {
                return false;
            }
            let _owned = OwnedHandle::from_raw_handle(tok.cast());
            let name: Vec<u16> = "SeBackupPrivilege\0".encode_utf16().collect();
            let mut luid = LUID {
                LowPart: 0,
                HighPart: 0,
            };
            if LookupPrivilegeValueW(null(), name.as_ptr(), &mut luid) == 0 {
                return false;
            }
            let mut set = PRIVILEGE_SET {
                PrivilegeCount: 1,
                Control: PRIVILEGE_SET_ALL_NECESSARY,
                Privilege: [LUID_AND_ATTRIBUTES {
                    Luid: luid,
                    Attributes: 0,
                }],
            };
            let mut result = 0;
            PrivilegeCheck(tok, &mut set, &mut result) != 0 && result != 0
        })
    }

    /// A directory handle opened with `FILE_LIST_DIRECTORY | SYNCHRONIZE` and full sharing.
    /// `NtOpenFile` with `RootDirectory = handle` is read-only in the NT Object Manager and
    /// thread-safe across concurrent child opens, while `NtQueryDirectoryFile` runs exclusively
    /// on the owning thread before fanning out to children.
    pub struct DirHandle(pub(super) OwnedHandle);

    fn is_clean_absolute(path: &Path) -> bool {
        if !path.is_absolute() {
            return false;
        }
        let units: Vec<u16> = path.as_os_str().encode_wide().collect();
        if units.starts_with(&[92, 92, 63, 92]) || units.starts_with(&[92, 92, 46, 92]) {
            return true;
        }
        // Check raw segments after drive (`X:\`) or UNC (`\\`) for `.`, `..`, or empty (`\\`).
        let tail = if units.len() >= 3 && units[1] == 58 && matches!(units[2], 47 | 92) {
            &units[3..]
        } else if units.starts_with(&[92, 92]) || units.starts_with(&[47, 47]) {
            &units[2..]
        } else {
            return false;
        };
        let tail = tail
            .strip_suffix(&[92])
            .or_else(|| tail.strip_suffix(&[47]))
            .unwrap_or(tail);
        if tail.is_empty() {
            return true;
        }
        tail.split(|&u| u == 92 || u == 47)
            .all(|seg| !seg.is_empty() && seg != [46] && seg != [46, 46])
    }

    pub fn open_dir_root(path: &Path) -> io::Result<DirHandle> {
        let name = if is_clean_absolute(path) {
            wide_exact(path)?
        } else {
            wide(path)?
        };
        let handle = unsafe {
            CreateFileW(
                name.as_ptr(),
                FILE_LIST_DIRECTORY | SYNCHRONIZE,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                null_mut(),
                OPEN_EXISTING,
                FILE_FLAG_BACKUP_SEMANTICS,
                null_mut(),
            )
        };
        if handle == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        Ok(DirHandle(unsafe {
            OwnedHandle::from_raw_handle(handle.cast())
        }))
    }

    pub fn open_dir_exact(path: &Path) -> io::Result<DirHandle> {
        let name = wide_exact(path)?;
        let handle = unsafe {
            CreateFileW(
                name.as_ptr(),
                FILE_LIST_DIRECTORY | SYNCHRONIZE,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                null_mut(),
                OPEN_EXISTING,
                FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
                null_mut(),
            )
        };
        if handle == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        Ok(DirHandle(unsafe {
            OwnedHandle::from_raw_handle(handle.cast())
        }))
    }

    /// Open a direct child entry relative to an already-authorized parent directory handle
    /// using NT native `NtOpenFile` (exact UTF-16 component, no Win32 normalization, full
    /// kernel ACL/TRAVERSE/sharing/reparse enforcement).
    pub fn open_dir_child_access(
        parent: &OwnedHandle,
        name_utf16: &[u16],
        access: u32,
        dir: bool,
    ) -> io::Result<OwnedHandle> {
        open_dir_child_opts(parent, name_utf16, access, dir, true)
    }

    fn open_dir_child_opts(
        parent: &OwnedHandle,
        name_utf16: &[u16],
        access: u32,
        dir: bool,
        backup_intent: bool,
    ) -> io::Result<OwnedHandle> {
        let Some(open_fn) = ntdll_api().and_then(|api| api.open) else {
            return Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "NtOpenFile unavailable",
            ));
        };
        if name_utf16.is_empty()
            || name_utf16.len() > (u16::MAX as usize / 2)
            || name_utf16.iter().any(|&c| matches!(c, 0 | 47 | 92))
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Invalid child component",
            ));
        }
        let byte_len = (name_utf16.len() * 2) as u16;
        let unicode = UnicodeString {
            length: byte_len,
            maximum_length: byte_len,
            buffer: name_utf16.as_ptr(),
        };
        let attrs = ObjectAttributes {
            length: size_of::<ObjectAttributes>() as u32,
            root_directory: parent.as_raw_handle().cast(),
            object_name: &unicode,
            attributes: 0,
            security_descriptor: null_mut(),
            security_quality_of_service: null_mut(),
        };
        let mut io = IoStatus {
            status: 0,
            information: 0,
        };
        let mut handle: HANDLE = null_mut();
        let mut options = FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT;
        if backup_intent {
            options |= FILE_OPEN_FOR_BACKUP_INTENT;
        }
        if dir {
            options |= FILE_DIRECTORY_FILE;
        }
        let status = unsafe {
            open_fn(
                &mut handle,
                access,
                &attrs,
                &mut io,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                options,
            )
        };
        if status < 0 || handle.is_null() || handle == INVALID_HANDLE_VALUE {
            return Err(ntstatus_to_io_error(status));
        }
        Ok(unsafe { OwnedHandle::from_raw_handle(handle.cast()) })
    }

    pub fn open_dir_child(parent: &DirHandle, name_utf16: &[u16]) -> io::Result<DirHandle> {
        open_dir_child_opts(
            &parent.0,
            name_utf16,
            FILE_LIST_DIRECTORY | SYNCHRONIZE,
            true,
            process_has_backup_privilege(),
        )
        .map(DirHandle)
    }

    pub struct RawDirEntry<'a> {
        pub name_utf16: &'a [u16],
        pub attributes: u32,
        pub reparse_tag: u32,
        pub logical_size: u64,
        pub allocated_size: u64,
        pub mtime_ns: i128,
        pub file_id: u64,
    }

    impl RawDirEntry<'_> {
        #[inline]
        pub fn is_dir(&self) -> bool {
            self.attributes & FILE_ATTRIBUTE_DIRECTORY != 0
        }
        #[inline]
        pub fn is_reparse_point(&self) -> bool {
            self.attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
        }
        #[inline]
        pub fn is_symlink(&self) -> bool {
            self.is_reparse_point() && matches!(self.reparse_tag, 0xA000_000C | 0xA000_0003)
        }
        #[inline]
        pub fn is_hidden(&self) -> bool {
            self.attributes & FILE_ATTRIBUTE_HIDDEN != 0
        }
        #[inline]
        pub fn traversable(&self) -> bool {
            self.is_dir() && !self.is_reparse_point()
        }
        pub fn to_dir_entry_info(&self, volume: u64) -> DirEntryInfo {
            let is_dir = self.is_dir();
            let reparse = self.is_reparse_point();
            DirEntryInfo {
                name: OsString::from_wide(self.name_utf16),
                attributes: Some(self.attributes),
                is_dir,
                is_file: !is_dir,
                is_symlink: self.is_symlink(),
                is_reparse_point: reparse,
                is_hidden: self.is_hidden(),
                logical_size: self.logical_size,
                allocated_size: self.allocated_size,
                mtime_ns: self.mtime_ns,
                file_id: (self.file_id != 0).then_some((volume, self.file_id)),
                nlink: None,
            }
        }
    }

    const ID_FULL: u32 = 38;
    const ID_BOTH: u32 = 37;
    const FULL: u32 = 2;
    const BUFFER_SIZE: usize = 64 * 1024;
    thread_local! {
        static BUFFER: RefCell<Vec<u64>> = RefCell::new(vec![0; BUFFER_SIZE / 8]);
    }
    struct BufferLease(Vec<u64>);
    impl BufferLease {
        fn take() -> Self {
            let buf = BUFFER.with_borrow_mut(|slot| {
                if slot.is_empty() {
                    vec![0; BUFFER_SIZE / 8]
                } else {
                    std::mem::take(slot)
                }
            });
            Self(buf)
        }
    }
    impl Drop for BufferLease {
        fn drop(&mut self) {
            let buf = std::mem::take(&mut self.0);
            if buf.len() == BUFFER_SIZE / 8 {
                let _ = BUFFER.try_with(|cell| {
                    if let Ok(mut slot) = cell.try_borrow_mut()
                        && slot.is_empty()
                    {
                        *slot = buf;
                    }
                });
            }
        }
    }
    fn invalid_record() -> io::Error {
        io::Error::new(
            io::ErrorKind::InvalidData,
            "Invalid directory information record",
        )
    }
    fn decode_stream<E>(
        mut data: &[u8],
        class: u32,
        mut visit: impl FnMut(&RawDirEntry<'_>) -> Result<(), E>,
    ) -> Result<(), E>
    where
        E: From<io::Error>,
    {
        let name_offset = match class {
            ID_BOTH => std::mem::offset_of!(FILE_ID_BOTH_DIR_INFO, FileName),
            ID_FULL => 80,
            _ => 68,
        };
        loop {
            if data.len() < name_offset {
                return Err(invalid_record().into());
            }
            let word = |i| u32::from_le_bytes(data[i..i + 4].try_into().unwrap());
            let quad = |i| i64::from_le_bytes(data[i..i + 8].try_into().unwrap());
            let next = word(0) as usize;
            let record_len = if next == 0 { data.len() } else { next };
            let name_len = word(60) as usize;
            if record_len > data.len()
                || !name_len.is_multiple_of(2)
                || name_offset
                    .checked_add(name_len)
                    .is_none_or(|end| end > record_len)
            {
                return Err(invalid_record().into());
            }
            // The buffer, record starts and UTF-16 name offsets are aligned.
            let name = unsafe {
                std::slice::from_raw_parts(
                    data.as_ptr().add(name_offset).cast::<u16>(),
                    name_len / 2,
                )
            };
            if name != [46] && name != [46, 46] {
                let attr = word(56);
                let id = match class {
                    ID_BOTH => quad(96) as u64,
                    ID_FULL => quad(72) as u64,
                    _ => 0,
                };
                let entry = RawDirEntry {
                    name_utf16: name,
                    attributes: attr,
                    reparse_tag: word(64),
                    logical_size: quad(40).max(0) as u64,
                    allocated_size: quad(48).max(0) as u64,
                    mtime_ns: unix_ns(quad(24).into()),
                    file_id: id,
                };
                visit(&entry)?;
            }
            if next == 0 {
                return Ok(());
            }
            if !next.is_multiple_of(8) {
                return Err(invalid_record().into());
            }
            data = &data[next..];
        }
    }

    fn enumerate_stream<E>(
        handle: &OwnedHandle,
        query: Query,
        class: u32,
        mut visit: impl FnMut(&RawDirEntry<'_>) -> Result<(), E>,
    ) -> Result<bool, E>
    where
        E: From<io::Error>,
    {
        let mut lease = BufferLease::take();
        let buf = &mut lease.0;
        let mut restart = 1;
        loop {
            let mut io = IoStatus {
                status: 0,
                information: 0,
            };
            let status = unsafe {
                query(
                    handle.as_raw_handle().cast(),
                    null_mut(),
                    null_mut(),
                    null_mut(),
                    &mut io,
                    buf.as_mut_ptr().cast(),
                    BUFFER_SIZE as u32,
                    class,
                    0,
                    null(),
                    restart,
                )
            } as u32;
            match status {
                0x8000_0006 | 0xC000_000F => return Ok(true), // NO_MORE_FILES / NO_SUCH_FILE
                0xC000_0003 | 0xC000_00BB | 0xC000_000D if restart == 1 => return Ok(false),
                0 if (1..=BUFFER_SIZE).contains(&io.information) => {
                    let bytes =
                        unsafe { std::slice::from_raw_parts(buf.as_ptr().cast(), io.information) };
                    decode_stream(bytes, class, &mut visit)?;
                }
                _ => return Err(ntstatus_to_io_error(status as i32).into()),
            }
            restart = 0;
        }
    }

    fn read_dir_fallback(dir: &Path, need_metadata: bool) -> io::Result<Vec<DirEntryInfo>> {
        fs::read_dir(dir)?
            .map(|entry| {
                let entry = entry?;
                if need_metadata {
                    return entry_info(&entry.path());
                }
                let meta = entry.metadata()?;
                Ok(DirEntryInfo {
                    attributes: Some(meta.file_attributes()),
                    is_hidden: meta.file_attributes() & FILE_ATTRIBUTE_HIDDEN != 0,
                    name: entry.file_name(),
                    is_dir: meta.is_dir(),
                    is_file: meta.is_file(),
                    is_symlink: meta.is_symlink(),
                    is_reparse_point: meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0,
                    ..Default::default()
                })
            })
            .collect()
    }

    fn scan_dir_handle_streaming_with(
        handle: &DirHandle,
        need_file_id: bool,
        query: Option<Query>,
        mut visit: impl FnMut(&RawDirEntry<'_>) -> anyhow::Result<()>,
    ) -> anyhow::Result<()> {
        if let Some(query) = query {
            let classes: &[u32] = if need_file_id {
                &[ID_FULL, ID_BOTH, FULL]
            } else {
                &[FULL]
            };
            for &class in classes {
                if enumerate_stream(&handle.0, query, class, &mut visit)? {
                    return Ok(());
                }
            }
        }
        // Fallback when the filesystem rejects all tried NT directory info classes before
        // producing any entries: recover the exact open handle path and stream via Win32
        // one entry at a time so early caller stops do not stat the rest of the directory.
        let path = handle_path(handle)?;
        let mut wide_name = Vec::new();
        for entry in fs::read_dir(&path)? {
            let entry = entry?;
            let info = entry_info(&entry.path())?;
            wide_name.clear();
            wide_name.extend(info.name.encode_wide());
            let mut attributes = info.attributes.unwrap_or(0);
            if info.is_dir {
                attributes |= FILE_ATTRIBUTE_DIRECTORY;
            }
            if info.is_reparse_point || info.is_symlink {
                attributes |= FILE_ATTRIBUTE_REPARSE_POINT;
            }
            if info.is_hidden {
                attributes |= FILE_ATTRIBUTE_HIDDEN;
            }
            let raw = RawDirEntry {
                name_utf16: &wide_name,
                attributes,
                reparse_tag: if info.is_symlink { 0xA000_000C } else { 0 },
                logical_size: info.logical_size,
                allocated_size: info.allocated_size,
                mtime_ns: info.mtime_ns,
                file_id: info.file_id.map_or(0, |(_, id)| id),
            };
            visit(&raw)?;
        }
        Ok(())
    }

    /// Stream entries from an open directory handle directly out of the NT directory
    /// buffer with zero per-entry heap allocations, falling back transparently to
    /// Win32 handle-path enumeration on filesystems that reject NT info classes.
    pub fn scan_dir_handle_streaming(
        handle: &DirHandle,
        need_file_id: bool,
        visit: impl FnMut(&RawDirEntry<'_>) -> anyhow::Result<()>,
    ) -> anyhow::Result<()> {
        scan_dir_handle_streaming_with(handle, need_file_id, query_function(), visit)
    }

    fn scan_dir_handle_with(
        handle: &DirHandle,
        need_file_id: bool,
        volume: u64,
        query: Option<Query>,
    ) -> io::Result<Vec<DirEntryInfo>> {
        if let Some(query) = query {
            let classes: &[u32] = if need_file_id {
                &[ID_FULL, ID_BOTH, FULL]
            } else {
                &[FULL]
            };
            let mut entries = Vec::new();
            for &class in classes {
                entries.clear();
                if enumerate_stream::<io::Error>(&handle.0, query, class, |raw| {
                    entries.push(raw.to_dir_entry_info(volume));
                    Ok(())
                })? {
                    return Ok(entries);
                }
            }
        }
        let path = handle_path(handle)?;
        read_dir_fallback(&path, true)
    }

    pub fn scan_dir_handle(
        handle: &DirHandle,
        need_file_id: bool,
        volume: u64,
    ) -> io::Result<Vec<DirEntryInfo>> {
        scan_dir_handle_with(handle, need_file_id, volume, query_function())
    }

    fn dir_handle_is_empty_with(
        parent: &DirHandle,
        name_utf16: &[u16],
        query: Option<Query>,
    ) -> io::Result<bool> {
        let child = open_dir_child(parent, name_utf16)?;
        if let Some(query) = query {
            let mut buf = [0u64; 256]; // 2048 bytes: fits even a 255-WCHAR filename record.
            let mut restart = 1;
            loop {
                let mut io = IoStatus {
                    status: 0,
                    information: 0,
                };
                let status = unsafe {
                    query(
                        child.0.as_raw_handle().cast(),
                        null_mut(),
                        null_mut(),
                        null_mut(),
                        &mut io,
                        buf.as_mut_ptr().cast(),
                        size_of_val(&buf) as u32,
                        FULL,
                        0,
                        null(),
                        restart,
                    )
                } as u32;
                match status {
                    0x8000_0006 | 0xC000_000F => return Ok(true),
                    0xC000_0003 | 0xC000_00BB | 0xC000_000D if restart == 1 => break,
                    0 if (1..=size_of_val(&buf)).contains(&io.information) => {
                        let bytes = unsafe {
                            std::slice::from_raw_parts(buf.as_ptr().cast(), io.information)
                        };
                        let mut found = false;
                        decode_stream::<io::Error>(bytes, FULL, |_| {
                            found = true;
                            Ok(())
                        })?;
                        if found {
                            return Ok(false);
                        }
                    }
                    _ => return Err(ntstatus_to_io_error(status as i32)),
                }
                restart = 0;
            }
        }
        let path = handle_path(&child)?;
        Ok(fs::read_dir(path)?.next().is_none())
    }

    /// Check whether a direct child directory is empty using a relative NT open and a
    /// small stack-allocated buffer (no TLS borrow, no Win32 path normalization).
    pub fn dir_handle_is_empty(parent: &DirHandle, name_utf16: &[u16]) -> io::Result<bool> {
        dir_handle_is_empty_with(parent, name_utf16, query_function())
    }

    pub fn scan_dir_entries(dir: &Path, need_metadata: bool) -> io::Result<Vec<DirEntryInfo>> {
        scan_with(dir, need_metadata, query_function())
    }

    fn scan_with(
        dir: &Path,
        need_metadata: bool,
        query: Option<Query>,
    ) -> io::Result<Vec<DirEntryInfo>> {
        if let Some(query) = query {
            let handle = open(dir, FILE_LIST_DIRECTORY | SYNCHRONIZE, 0)?;
            let volume = if need_metadata {
                if dir.is_absolute() {
                    volume_serial(dir)
                } else {
                    volume_serial(&std::path::absolute(dir)?)
                }
            } else {
                0
            };
            let classes: &[u32] = if need_metadata {
                &[ID_BOTH, FULL]
            } else {
                &[FULL]
            };
            let mut entries = Vec::new();
            for &class in classes {
                entries.clear();
                if enumerate_stream::<io::Error>(&handle, query, class, |raw| {
                    entries.push(raw.to_dir_entry_info(volume));
                    Ok(())
                })? {
                    return Ok(entries);
                }
            }
        }
        read_dir_fallback(dir, need_metadata)
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use crate::fs::tests::Temp;
        use std::cell::Cell;
        use std::ffi::c_void;
        thread_local! { static SUPPORTS_FULL: Cell<bool> = const { Cell::new(true) }; }

        unsafe extern "system" fn limited_volume(
            handle: HANDLE,
            event: HANDLE,
            apc: *mut c_void,
            context: *mut c_void,
            status: *mut IoStatus,
            buffer: *mut u8,
            len: u32,
            class: u32,
            single: u8,
            name: *const u16,
            restart: u8,
        ) -> i32 {
            if class == ID_FULL || class == ID_BOTH {
                return 0xC0000003u32 as i32;
            }
            if !SUPPORTS_FULL.get() {
                return 0xC00000BBu32 as i32;
            }
            unsafe {
                query_function().unwrap()(
                    handle, event, apc, context, status, buffer, len, class, single, name, restart,
                )
            }
        }

        #[test]
        fn unsupported_id_class_retries_full_then_standard_directory_listing() {
            let t = Temp::new();
            t.write("emoji😀", "data");
            let empty_sub = t.0.join("empty");
            fs::create_dir(&empty_sub).unwrap();
            let non_empty_sub = t.0.join("full");
            fs::create_dir(&non_empty_sub).unwrap();
            t.write("full/a.txt", "x");
            SUPPORTS_FULL.set(true);
            let full = scan_with(&t.0, true, Some(limited_volume))
                .unwrap()
                .into_iter()
                .find(|e| e.name == "emoji😀")
                .unwrap();
            assert_eq!(full.logical_size, 4);
            assert_eq!(full.file_id, None);
            SUPPORTS_FULL.set(false);
            let standard = scan_with(&t.0, true, Some(limited_volume))
                .unwrap()
                .into_iter()
                .find(|e| e.name == "emoji😀")
                .unwrap();
            assert_eq!(standard.allocated_size, full.allocated_size);
            assert!(standard.file_id.is_some());

            // Streaming, batched handle scan, and dir_handle_is_empty all fall back cleanly.
            let dir_handle = open_dir_root(&t.0).unwrap();
            let mut streamed = Vec::new();
            scan_dir_handle_streaming_with(&dir_handle, true, Some(limited_volume), |raw| {
                streamed.push((
                    OsString::from_wide(raw.name_utf16),
                    raw.logical_size,
                    raw.file_id,
                ));
                Ok(())
            })
            .unwrap();
            let streamed_file = streamed.iter().find(|(n, _, _)| n == "emoji😀").unwrap();
            assert_eq!(streamed_file.1, 4);
            assert_ne!(streamed_file.2, 0);

            let batched = scan_dir_handle_with(&dir_handle, true, 0, Some(limited_volume)).unwrap();
            assert!(
                batched
                    .iter()
                    .any(|e| e.name == "emoji😀" && e.logical_size == 4)
            );

            let empty_name: Vec<u16> = std::ffi::OsStr::new("empty").encode_wide().collect();
            let full_name: Vec<u16> = std::ffi::OsStr::new("full").encode_wide().collect();
            assert!(
                dir_handle_is_empty_with(&dir_handle, &empty_name, Some(limited_volume)).unwrap()
            );
            assert!(
                !dir_handle_is_empty_with(&dir_handle, &full_name, Some(limited_volume)).unwrap()
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::Temp;
    use super::*;

    #[test]
    fn enumerates_unicode_links_sizes_timestamps_and_identity() {
        let root = Temp::new();
        let file = root.write("子😀.txt", vec![b'x'; 12_345]);
        fs::hard_link(&file, root.0.join("hard")).unwrap();
        let sub = root.0.join("sub");
        fs::create_dir(&sub).unwrap();
        root.dir_link(&sub, "link");
        let entries = scan_dir_entries(&root.0, true).unwrap();
        assert_eq!(entries.len(), 4);
        let get = |name: &str| entries.iter().find(|e| e.name == name).unwrap();
        assert!(get("sub").traversable());
        assert!(get("link").is_symlink || get("link").is_reparse_point);
        assert!(!get("link").traversable());
        let item = get("子😀.txt");
        assert!(item.searchable());
        assert_eq!(item.logical_size, 12_345);
        assert_eq!(item.mtime_ns, mtime_ns(&fs::metadata(&file).unwrap()));
        assert!(item.file_id.is_some());
        assert_eq!(item.file_id, get("hard").file_id);
        let exact = entry_info(&file).unwrap();
        assert_eq!(item.file_id, exact.file_id);
        assert_eq!(item.allocated_size, exact.allocated_size);
        #[cfg(unix)]
        assert_eq!(item.nlink, Some(2));
        let quick = scan_dir_entries(&root.0, false).unwrap();
        assert!(quick.iter().any(|e| e.name == "sub" && e.is_dir));
        assert!(quick.iter().any(|e| e.name == "子😀.txt" && e.is_file));
    }

    #[cfg(unix)]
    #[test]
    fn sparse_sizes_are_taken_from_blocks_even_when_zero() {
        use std::os::unix::fs::MetadataExt;
        let root = Temp::new();
        let path = root.write("sparse", []);
        fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_len(8 << 20)
            .unwrap();
        let info = scan_dir_entries(&root.0, true).unwrap().pop().unwrap();
        assert_eq!(info.logical_size, 8 << 20);
        assert_eq!(
            info.allocated_size,
            fs::metadata(&path).unwrap().blocks() * 512
        );
    }

    #[test]
    fn storage_kind_detects_local_and_network_paths() {
        let root = Temp::new();
        let first = storage_kind(&root.0);
        assert_eq!(storage_kind(&root.0), first);
        #[cfg(windows)]
        {
            assert_eq!(
                storage_kind(Path::new(r"\\localhost\share")),
                StorageKind::Network
            );
            assert_eq!(
                storage_kind(Path::new(r"\\?\UNC\localhost\share")),
                StorageKind::Network
            );
            // Must never panic when byte offset 8 falls inside a multi-byte UTF-8 character.
            let _ = storage_kind(Path::new(r"C:\中文目录"));
        }
    }

    #[cfg(windows)]
    #[test]
    fn enumerates_long_directory_names_and_multiple_nt_buffers() {
        let root = Temp::new();
        let deep = format!("{}/{}/{}", "a".repeat(95), "b".repeat(95), "c".repeat(95));
        let file = root.write(&format!("{deep}/long.txt"), "long");
        let dir = file.parent().unwrap();
        for n in 0..410 {
            fs::write(dir.join(format!("{}-{n}", "x".repeat(80))), []).unwrap();
        }
        assert_eq!(scan_dir_entries(dir, true).unwrap().len(), 411);
    }

    #[cfg(windows)]
    #[test]
    fn relative_nt_open_preserves_trailing_dots_reparse_boundaries_and_id_full() {
        use std::os::windows::ffi::OsStrExt;
        use winapi::um::winnt::{
            FILE_ATTRIBUTE_REPARSE_POINT, FILE_LIST_DIRECTORY, FILE_READ_ATTRIBUTES, SYNCHRONIZE,
        };
        let root = Temp::new();
        let plain = root.0.join("sib");
        let dotted_verbatim = fs::canonicalize(&root.0).unwrap().join("sib.");
        fs::create_dir(&plain).unwrap();
        fs::create_dir(&dotted_verbatim).unwrap();
        fs::write(dotted_verbatim.join("inside.txt"), b"hello").unwrap();
        root.dir_link(&plain, "junc");
        let parent = open_dir_root(&root.0).unwrap();

        let mut seen = Vec::new();
        scan_dir_handle_streaming(&parent, true, |raw| {
            seen.push((
                String::from_utf16_lossy(raw.name_utf16),
                raw.file_id,
                raw.is_reparse_point(),
            ));
            Ok(())
        })
        .unwrap();
        assert!(seen.iter().any(|(n, id, _)| n == "sib" && *id != 0));
        assert!(seen.iter().any(|(n, id, _)| n == "sib." && *id != 0));
        assert!(seen.iter().any(|(n, _, rp)| n == "junc" && *rp));

        let plain_u16: Vec<u16> = std::ffi::OsStr::new("sib").encode_wide().collect();
        let dot_u16: Vec<u16> = std::ffi::OsStr::new("sib.").encode_wide().collect();
        let junc_u16: Vec<u16> = std::ffi::OsStr::new("junc").encode_wide().collect();

        let access = FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | SYNCHRONIZE;
        let h_plain = open_dir_child_access(&parent.0, &plain_u16, access, true).unwrap();
        let h_dot = open_dir_child_access(&parent.0, &dot_u16, access, true).unwrap();
        let h_junc = open_dir_child_access(&parent.0, &junc_u16, access, true).unwrap();

        let id_plain = windows::handle_identity(&h_plain).unwrap();
        let id_dot = windows::handle_identity(&h_dot).unwrap();
        let id_junc = windows::handle_identity(&h_junc).unwrap();
        assert_eq!(id_plain.0, id_dot.0);
        assert_ne!(id_plain.1, id_dot.1);
        assert_eq!(id_plain.2 & FILE_ATTRIBUTE_REPARSE_POINT, 0);
        assert_eq!(id_dot.2 & FILE_ATTRIBUTE_REPARSE_POINT, 0);
        assert_ne!(id_junc.2 & FILE_ATTRIBUTE_REPARSE_POINT, 0);

        assert!(dir_handle_is_empty(&parent, &plain_u16).unwrap());
        assert!(!dir_handle_is_empty(&parent, &dot_u16).unwrap());
        // Opening a junction with FILE_OPEN_REPARSE_POINT never exposes its target's entries.
        fs::write(plain.join("secret.txt"), b"x").unwrap();
        assert!(!dir_handle_is_empty(&parent, &plain_u16).unwrap());
        assert!(dir_handle_is_empty(&parent, &junc_u16).unwrap());

        let exact_dot = wide_exact(&root.0.join("sib.")).unwrap();
        assert!(String::from_utf16_lossy(&exact_dot).starts_with(r"\\?\"));
        assert!(String::from_utf16_lossy(&exact_dot).ends_with("sib.\0"));
        let drive_root = wide_exact(Path::new(r"C:\")).unwrap();
        assert_eq!(String::from_utf16_lossy(&drive_root), "\\\\?\\C:\\\0");
        let vol_guid = wide_exact(Path::new(
            r"\\?\Volume{12345678-1234-1234-1234-1234567890ab}\",
        ))
        .unwrap();
        assert_eq!(
            String::from_utf16_lossy(&vol_guid),
            "\\\\?\\Volume{12345678-1234-1234-1234-1234567890ab}\\\0"
        );
        let unc_root = wide_exact(Path::new(r"\\server\share\")).unwrap();
        assert_eq!(
            String::from_utf16_lossy(&unc_root),
            "\\\\?\\UNC\\server\\share\\\0"
        );
        let trimmed_sub = wide_exact(Path::new(r"C:\dir\sub\\")).unwrap();
        assert_eq!(
            String::from_utf16_lossy(&trimmed_sub),
            "\\\\?\\C:\\dir\\sub\0"
        );

        let _ = fs::remove_file(dotted_verbatim.join("inside.txt"));
        let _ = fs::remove_dir(&dotted_verbatim);
    }
}
