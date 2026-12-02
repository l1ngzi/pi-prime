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

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StorageKind {
    Ssd,
    Hdd,
    Network,
}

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
pub fn scan_dir_entries(dir: &Path, need_metadata: bool) -> io::Result<Vec<DirEntryInfo>> {
    let mut found = Vec::new();
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let info = if need_metadata {
            match entry_info(&entry.path()) {
                Ok(info) => info,
                Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
                Err(e) => return Err(e),
            }
        } else {
            let ty = entry.file_type()?;
            let link_target_dir = if ty.is_symlink() {
                fs::metadata(entry.path()).ok().map(|m| m.is_dir())
            } else {
                None
            };
            DirEntryInfo {
                is_hidden: entry.file_name().as_encoded_bytes().starts_with(b"."),
                name: entry.file_name(),
                is_dir: ty.is_dir() || link_target_dir == Some(true),
                link_target_dir,
                is_file: ty.is_file(),
                is_symlink: ty.is_symlink(),
                ..DirEntryInfo::default()
            }
        };
        found.push(info);
    }
    Ok(found)
}

#[cfg(windows)]
pub use windows::{
    entry_info, long_path, mtime_ns, ps_sort_key, scan_dir_entries, shell_culture, wide_path,
};

#[cfg(unix)]
pub fn long_path(path: &Path) -> std::path::PathBuf {
    path.to_path_buf()
}

#[cfg(unix)]
pub fn ps_sort_key(name: &str) -> Vec<u8> {
    name.to_lowercase().into_bytes()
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
        Some(serde_json::json!({
            "uiLocale": String::from_utf16_lossy(&locale[..n as usize - 1]),
            "shortDate": info(0x1f)?, // LOCALE_SSHORTDATE
            "shortTime": info(0x79)?, // LOCALE_SSHORTTIME
            "am": info(0x28)?,        // LOCALE_S1159
            "pm": info(0x29)?,        // LOCALE_S2359
            "decimalSeparator": info(0x0e)?, // LOCALE_SDECIMAL
            "decimalDigits": info(0x11)?.parse::<u8>().ok()?, // LOCALE_IDIGITS
        }))
    }
    fn unix_ns(ticks: i128) -> i128 {
        (ticks - FILETIME_EPOCH) * 100
    }
    pub fn mtime_ns(meta: &fs::Metadata) -> i128 {
        unix_ns(meta.last_write_time().into())
    }

    pub fn wide_path(path: &Path) -> io::Result<Vec<u16>> {
        wide(path)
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

    fn query_function() -> Option<Query> {
        static QUERY: OnceLock<Option<Query>> = OnceLock::new();
        *QUERY.get_or_init(|| unsafe {
            let name: Vec<_> = "ntdll.dll\0".encode_utf16().collect();
            let dll = GetModuleHandleW(name.as_ptr());
            if dll.is_null() {
                return None;
            }
            let address = GetProcAddress(dll, c"NtQueryDirectoryFile".as_ptr());
            if address.is_null() {
                None
            } else {
                Some(std::mem::transmute::<
                    winapi::shared::minwindef::FARPROC,
                    Query,
                >(address))
            }
        })
    }

    const ID_BOTH: u32 = 37;
    const FULL: u32 = 2;
    const BUFFER_SIZE: usize = 64 * 1024;
    thread_local! {
        static BUFFER: RefCell<Vec<u64>> = RefCell::new(vec![0; BUFFER_SIZE / 8]);
    }
    fn invalid_record() -> io::Error {
        io::Error::new(
            io::ErrorKind::InvalidData,
            "Invalid directory information record",
        )
    }
    fn decode(
        mut data: &[u8],
        class: u32,
        volume: u64,
        entries: &mut Vec<DirEntryInfo>,
    ) -> io::Result<()> {
        let name_offset = if class == ID_BOTH {
            std::mem::offset_of!(FILE_ID_BOTH_DIR_INFO, FileName)
        } else {
            68
        };
        loop {
            if data.len() < name_offset {
                return Err(invalid_record());
            }
            let word = |i| u32::from_le_bytes(data[i..i + 4].try_into().unwrap());
            let quad = |i| i64::from_le_bytes(data[i..i + 8].try_into().unwrap());
            let next = word(0) as usize;
            let record_len = if next == 0 { data.len() } else { next };
            let name_len = word(60) as usize;
            if record_len > data.len()
                || !name_len.is_multiple_of(2)
                || name_offset + name_len > record_len
            {
                return Err(invalid_record());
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
                let is_dir = attr & FILE_ATTRIBUTE_DIRECTORY != 0;
                let reparse = attr & FILE_ATTRIBUTE_REPARSE_POINT != 0;
                let id = if class == ID_BOTH { quad(96) as u64 } else { 0 };
                entries.push(DirEntryInfo {
                    name: OsString::from_wide(name),
                    attributes: Some(attr),
                    is_dir,
                    is_file: !is_dir,
                    is_symlink: reparse && matches!(word(64), 0xA000000C | 0xA0000003),
                    is_reparse_point: reparse,
                    is_hidden: attr & FILE_ATTRIBUTE_HIDDEN != 0,
                    logical_size: quad(40).max(0) as u64,
                    allocated_size: quad(48).max(0) as u64,
                    mtime_ns: unix_ns(quad(24).into()),
                    file_id: (id != 0).then_some((volume, id)),
                    nlink: None,
                });
            }
            if next == 0 {
                return Ok(());
            }
            if !next.is_multiple_of(8) {
                return Err(invalid_record());
            }
            data = &data[next..];
        }
    }

    fn enumerate(
        handle: &OwnedHandle,
        query: Query,
        class: u32,
        volume: u64,
    ) -> io::Result<Option<Vec<DirEntryInfo>>> {
        BUFFER.with_borrow_mut(|buf| {
            let mut entries = Vec::new();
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
                    0x80000006 | 0xC000000F => return Ok(Some(entries)), // NO_MORE_FILES / NO_SUCH_FILE
                    0xC0000003 | 0xC00000BB | 0xC000000D => return Ok(None),
                    0 if (1..=BUFFER_SIZE).contains(&io.information) => {
                        let bytes = unsafe {
                            std::slice::from_raw_parts(buf.as_ptr().cast(), io.information)
                        };
                        decode(bytes, class, volume, &mut entries)?;
                    }
                    _ => {
                        return Err(io::Error::other(format!(
                            "NtQueryDirectoryFile returned {status:#010x}"
                        )));
                    }
                }
                restart = 0;
            }
        })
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
            let volume = if dir.is_absolute() {
                volume_serial(dir)
            } else {
                volume_serial(&std::path::absolute(dir)?)
            };
            for class in [ID_BOTH, FULL] {
                if let Some(entries) = enumerate(&handle, query, class, volume)? {
                    return Ok(entries);
                }
            }
        }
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
            if class == ID_BOTH {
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
            SUPPORTS_FULL.set(true);
            let full = scan_with(&t.0, true, Some(limited_volume))
                .unwrap()
                .pop()
                .unwrap();
            assert_eq!(full.name, "emoji😀");
            assert_eq!(full.logical_size, 4);
            assert_eq!(full.file_id, None);
            SUPPORTS_FULL.set(false);
            let standard = scan_with(&t.0, true, Some(limited_volume))
                .unwrap()
                .pop()
                .unwrap();
            assert_eq!(standard.name, full.name);
            assert_eq!(standard.allocated_size, full.allocated_size);
            assert!(standard.file_id.is_some());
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
}
