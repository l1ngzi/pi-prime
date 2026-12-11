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
    pub(in crate::fs) link_target_dir: Option<bool>,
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

#[cfg(test)]
mod tests;
#[cfg(unix)]
mod unix;
#[cfg(windows)]
mod windows;

#[cfg(unix)]
pub(in crate::fs) use unix::UnixDirReader;
#[cfg(unix)]
pub use unix::{
    entry_info, long_path, mtime_ns, ps_has_nonstandard_ascii_case, ps_sort_key, scan_dir_entries,
    scan_dir_entries_fast,
};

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

pub(super) fn is_nonstandard_ascii_case_locale_name(name: &str) -> bool {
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
