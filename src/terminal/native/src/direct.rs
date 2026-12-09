use serde::Deserialize;
use std::collections::HashMap;
use std::collections::hash_map::DefaultHasher;
use std::ffi::{OsStr, OsString};
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, UNIX_EPOCH};

#[derive(Debug, Clone, Deserialize)]
pub struct DirectExec {
    pub program: String,
    #[serde(default)]
    pub args: Vec<String>,
    pub cwd: PathBuf,
    #[serde(default)]
    pub oldpwd: Option<PathBuf>,
    #[serde(default)]
    pub locations: Vec<PathBuf>,
    #[serde(default)]
    pub env: HashMap<String, Option<String>>,
    #[serde(default)]
    pub discard_stderr: bool,
    #[serde(default)]
    pub normalize_exit_code: bool,
}

const MAX_INFLIGHT_PROBES: usize = 4;
static INFLIGHT_PROBES: AtomicUsize = AtomicUsize::new(0);

/// Runs a filesystem/PATH probe off the bridge's single protocol thread with a hard
/// wall-clock cap so a stalled network mount can never freeze `poll`, `Ctrl+C`, or `close`
/// for already-running sessions.
pub fn run_bounded_probe<T, F>(timeout: Duration, work: F) -> Option<T>
where
    T: Send + 'static,
    F: FnOnce() -> T + Send + 'static,
{
    let prev = INFLIGHT_PROBES.fetch_add(1, Ordering::AcqRel);
    if prev >= MAX_INFLIGHT_PROBES {
        INFLIGHT_PROBES.fetch_sub(1, Ordering::AcqRel);
        return None;
    }
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    tokio::task::spawn_blocking(move || {
        struct Release;
        impl Drop for Release {
            fn drop(&mut self) {
                INFLIGHT_PROBES.fetch_sub(1, Ordering::AcqRel);
            }
        }
        let _release = Release;
        let _ = tx.send(work());
    });
    rx.recv_timeout(timeout).ok()
}

#[cfg(windows)]
#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetACP() -> u32;
    fn GetOEMCP() -> u32;
}

/// Returns true when the Windows host uses UTF-8 (CP 65001) for both ANSI and OEM
/// code pages, so fresh `CREATE_NO_WINDOW` consoles already start in UTF-8 without
/// needing the `--conpty-utf8-exec` wrapper process.
#[cfg(windows)]
pub fn windows_oem_is_utf8() -> bool {
    static IS_UTF8: OnceLock<bool> = OnceLock::new();
    *IS_UTF8.get_or_init(|| unsafe { GetACP() == 65001 && GetOEMCP() == 65001 })
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct FileStamp {
    mtime_ns: Option<u128>,
    len: u64,
}

#[derive(Clone)]
struct CachedEntry {
    resolved: Option<PathBuf>,
    resolved_stamp: Option<FileStamp>,
    prefix_dirs: Vec<(PathBuf, Option<u128>)>,
}

type CacheKey = (u64, String, String);

static RESOLVE_CACHE: OnceLock<Mutex<HashMap<CacheKey, CachedEntry>>> = OnceLock::new();

fn hash_os_str(s: &OsStr) -> u64 {
    let mut hasher = DefaultHasher::new();
    s.hash(&mut hasher);
    hasher.finish()
}

fn dir_mtime_ns(dir: &Path) -> Option<u128> {
    std::fs::metadata(dir)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
}

fn file_stamp(path: &Path) -> Option<FileStamp> {
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let mtime_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos());
    Some(FileStamp {
        mtime_ns,
        len: meta.len(),
    })
}

#[cfg(windows)]
const PS_LEGACY_QUOTING_STEMS: &[&str] =
    &["cmd", "cscript", "wscript", "find", "sqlcmd", "msiexec"];

#[cfg(windows)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WinProbe {
    /// Target does not exist or is a directory.
    Absent,
    /// Regular file (or symlink to a regular file).
    File,
    /// Reparse point (e.g. WindowsApps AppExecLink) or unreadable entry that
    /// occupies this slot in PATH; stop searching and defer to PowerShell.
    Opaque,
}

#[cfg(windows)]
fn probe_win_file(path: &Path) -> WinProbe {
    let Ok(meta) = std::fs::symlink_metadata(path) else {
        return WinProbe::Absent;
    };
    if meta.is_dir() {
        return WinProbe::Absent;
    }
    if meta.is_file() {
        return WinProbe::File;
    }
    // Symlink or reparse point (including IO_REPARSE_TAG_APPEXECLINK):
    // follow once; never skip past an opaque entry to a later PATH directory.
    match std::fs::metadata(path) {
        Ok(target) if target.is_file() => WinProbe::File,
        Ok(target) if target.is_dir() => WinProbe::Absent,
        _ => WinProbe::Opaque,
    }
}

/// Validates that `path` is a readable, executable Windows console PE binary
/// (`IMAGE_SUBSYSTEM_WINDOWS_CUI`) compatible with the host architecture.
/// Rejects corrupt/empty/16-bit/wrong-arch/DLL/GUI files and unreadable AppExecLinks
/// before spawning (including before launching a UTF-8 shim).
#[cfg(windows)]
pub fn validate_win_console_pe(path: &Path) -> bool {
    use std::io::{Read, Seek, SeekFrom};
    use std::os::windows::fs::OpenOptionsExt;
    use winapi::um::winnt::{FILE_EXECUTE, FILE_READ_DATA, FILE_SHARE_DELETE, FILE_SHARE_READ};

    let Ok(mut file) = std::fs::OpenOptions::new()
        .access_mode(FILE_READ_DATA | FILE_EXECUTE)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_DELETE)
        .open(path)
    else {
        return false;
    };

    let mut dos = [0u8; 64];
    if file.read_exact(&mut dos).is_err() || &dos[0..2] != b"MZ" {
        return false;
    }
    let e_lfanew = u32::from_le_bytes([dos[60], dos[61], dos[62], dos[63]]) as u64;
    if e_lfanew < 64 || file.seek(SeekFrom::Start(e_lfanew)).is_err() {
        return false;
    }

    // PE signature (4) + COFF FileHeader (20) + OptionalHeader through Subsystem (70) = 94 bytes.
    let mut pe = [0u8; 94];
    if file.read_exact(&mut pe).is_err() || &pe[0..4] != b"PE\0\0" {
        return false;
    }
    let machine = u16::from_le_bytes([pe[4], pe[5]]);
    let opt_size = u16::from_le_bytes([pe[20], pe[21]]);
    let characteristics = u16::from_le_bytes([pe[22], pe[23]]);
    if opt_size < 70 {
        return false;
    }
    // Must have IMAGE_FILE_EXECUTABLE_IMAGE (0x0002) and NOT IMAGE_FILE_DLL (0x2000).
    if (characteristics & 0x0002) == 0 || (characteristics & 0x2000) != 0 {
        return false;
    }

    const MACHINE_I386: u16 = 0x014c;
    const MACHINE_AMD64: u16 = 0x8664;
    const MACHINE_ARM64: u16 = 0xaa64;
    let arch_ok = if cfg!(target_arch = "x86_64") {
        matches!(machine, MACHINE_AMD64 | MACHINE_I386)
    } else if cfg!(target_arch = "aarch64") {
        matches!(machine, MACHINE_ARM64 | MACHINE_AMD64 | MACHINE_I386)
    } else if cfg!(target_arch = "x86") {
        machine == MACHINE_I386
    } else {
        false
    };
    if !arch_ok {
        return false;
    }

    let opt_magic = u16::from_le_bytes([pe[24], pe[25]]);
    // PE32 (0x010B) or PE32+ (0x020B); Subsystem sits at OptionalHeader offset 68 in both.
    if !matches!(opt_magic, 0x010b | 0x020b) {
        return false;
    }
    let subsystem = u16::from_le_bytes([pe[24 + 68], pe[24 + 69]]);
    // IMAGE_SUBSYSTEM_WINDOWS_CUI (3): console subsystem. GUI apps (2) run detached in pwsh.
    subsystem == 3
}

#[cfg(windows)]
fn is_direct_win_ext(ext_lower: &str) -> bool {
    matches!(ext_lower, ".exe" | ".com")
}

#[cfg(windows)]
fn is_legacy_quoting_exe(path: &Path) -> bool {
    let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
        return false;
    };
    let low = stem.to_ascii_lowercase();
    PS_LEGACY_QUOTING_STEMS.contains(&low.as_str())
}

/// Parses `PATHEXT` identically to PowerShell 7: unset or empty yields no extensions
/// (never synthesizes defaults), splits on `;`, preserves whitespace, and never prepends `.`.
#[cfg(windows)]
fn parse_pathext(raw: Option<&OsStr>) -> Vec<String> {
    let Some(raw) = raw else {
        return Vec::new();
    };
    let text = raw.to_string_lossy();
    let mut exts = Vec::new();
    for seg in text.split(';') {
        if seg.is_empty() {
            continue;
        }
        let lower = seg.to_ascii_lowercase();
        if !exts.contains(&lower) {
            exts.push(lower);
        }
    }
    exts
}

/// Splits Windows `PATH` on raw UTF-16 `;` without stripping double quotes, matching
/// PowerShell 7's `Path.PathSeparator` splitting. Entries containing `"` are skipped
/// (PowerShell treats them as non-existent paths).
#[cfg(windows)]
fn split_win_path_raw(raw: &OsStr) -> Vec<OsString> {
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    const SEMI: u16 = b';' as u16;
    const QUOTE: u16 = b'"' as u16;
    let units: Vec<u16> = raw.encode_wide().collect();
    let mut out = Vec::new();
    for part in units.split(|&u| u == SEMI) {
        if part.is_empty() || part.contains(&QUOTE) {
            continue;
        }
        out.push(OsString::from_wide(part));
    }
    out
}

#[cfg(windows)]
fn is_unc_path(path: &OsStr) -> bool {
    use std::os::windows::ffi::OsStrExt;
    let mut iter = path.encode_wide();
    let a = iter.next();
    let b = iter.next();
    matches!(
        (a, b),
        (Some(0x5c), Some(0x5c)) | (Some(0x2f), Some(0x2f)) // `\\` or `//`
    )
}

#[cfg(windows)]
fn append_ext(base: &Path, ext: &str) -> PathBuf {
    let mut os = base.as_os_str().to_os_string();
    os.push(ext);
    PathBuf::from(os)
}

#[cfg(windows)]
enum DirDecision {
    Continue,
    Direct(PathBuf),
    DeferToShell,
}

#[cfg(windows)]
fn check_win_dir(dir: &Path, name: &str, pathext: &[String]) -> DirDecision {
    let base = dir.join(name);
    let existing_ext = base
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| format!(".{}", e.to_ascii_lowercase()));

    // 1. PowerShell checks `<name>.ps1` before PATHEXT in every directory.
    let ps1 = append_ext(&base, ".ps1");
    if probe_win_file(&ps1) != WinProbe::Absent {
        return DirDecision::DeferToShell;
    }

    // 2. If `name` already carries an extension (e.g. `git.exe`, `foo.ps1`, `foo.bar`):
    if let Some(ext) = existing_ext.as_deref() {
        match probe_win_file(&base) {
            WinProbe::File => {
                if is_direct_win_ext(ext)
                    && !is_legacy_quoting_exe(&base)
                    && validate_win_console_pe(&base)
                {
                    return DirDecision::Direct(base);
                }
                return DirDecision::DeferToShell;
            }
            WinProbe::Opaque => return DirDecision::DeferToShell,
            WinProbe::Absent => {}
        }
        // Dotted stem like `foo.bar` -> `foo.bar.exe` via PATHEXT.
        for pe in pathext {
            let cand = append_ext(&base, pe);
            match probe_win_file(&cand) {
                WinProbe::File => {
                    if is_direct_win_ext(pe)
                        && !is_legacy_quoting_exe(&cand)
                        && validate_win_console_pe(&cand)
                    {
                        return DirDecision::Direct(cand);
                    }
                    return DirDecision::DeferToShell;
                }
                WinProbe::Opaque => return DirDecision::DeferToShell,
                WinProbe::Absent => {}
            }
        }
        return DirDecision::Continue;
    }

    // 3. Extensionless name: check PATHEXT in exact order, then bare extensionless file.
    for pe in pathext {
        let cand = append_ext(&base, pe);
        match probe_win_file(&cand) {
            WinProbe::File => {
                if is_direct_win_ext(pe)
                    && !is_legacy_quoting_exe(&cand)
                    && validate_win_console_pe(&cand)
                {
                    return DirDecision::Direct(cand);
                }
                return DirDecision::DeferToShell;
            }
            WinProbe::Opaque => return DirDecision::DeferToShell,
            WinProbe::Absent => {}
        }
    }
    // An extensionless file in an earlier PATH directory beats a `.exe` in a later directory.
    if probe_win_file(&base) != WinProbe::Absent {
        return DirDecision::DeferToShell;
    }
    DirDecision::Continue
}

#[cfg(windows)]
fn resolve_win_in_env(
    program: &str,
    cwd: &Path,
    path_var: Option<&OsStr>,
    pathext_var: Option<&OsStr>,
    use_cache: bool,
) -> Option<PathBuf> {
    if program.is_empty()
        || program.contains('\0')
        || program.ends_with('.')
        || program.ends_with(' ')
        || program.ends_with('/')
        || program.ends_with('\\')
    {
        return None;
    }
    let pathext = parse_pathext(pathext_var);
    let has_sep = program.contains('/') || program.contains('\\');
    if has_sep {
        let normalized = PathBuf::from(program.replace('/', "\\"));
        let candidate = if normalized.is_absolute() {
            normalized
        } else {
            cwd.join(normalized)
        };
        if is_unc_path(candidate.as_os_str()) {
            return None;
        }
        let parent = candidate.parent()?;
        let name = candidate.file_name()?.to_str()?;
        return match check_win_dir(parent, name, &pathext) {
            DirDecision::Direct(path) => Some(path),
            DirDecision::DeferToShell | DirDecision::Continue => None,
        };
    }

    let path_var = path_var?;
    let raw_segs = split_win_path_raw(path_var);
    let mut dirs = Vec::with_capacity(raw_segs.len());
    let mut has_relative = false;
    for seg in raw_segs {
        let p = PathBuf::from(&seg);
        if is_unc_path(&seg) {
            // Keep UNC marker in order: we never skip past an earlier UNC directory,
            // and never synchronously stat an SMB share inside the fast path.
            dirs.push((p, true));
        } else if p.is_relative() {
            has_relative = true;
            dirs.push((cwd.join(p), false));
        } else {
            dirs.push((p, false));
        }
    }

    let cacheable = use_cache && !has_relative;
    let key = if cacheable {
        Some((
            hash_os_str(path_var),
            pathext.join(";"),
            program.to_ascii_lowercase(),
        ))
    } else {
        None
    };

    if let Some(ref k) = key {
        let cache = RESOLVE_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
        if let Ok(mut guard) = cache.lock()
            && let Some(entry) = guard.get(k).cloned()
        {
            let fresh = entry
                .prefix_dirs
                .iter()
                .all(|(dir, stamp)| dir_mtime_ns(dir) == *stamp);
            if fresh {
                match (&entry.resolved, entry.resolved_stamp) {
                    (Some(path), Some(saved_stamp)) if file_stamp(path) == Some(saved_stamp) => {
                        return Some(path.clone());
                    }
                    (None, None) => return None,
                    _ => {}
                }
            }
            guard.remove(k);
        }
    }

    // PowerShell NEVER resolves bare command names from cwd unless cwd is in PATH.
    let mut prefix_dirs = Vec::new();
    let mut resolved = None;
    let mut resolved_stamp = None;
    let mut hit_unc = false;
    for (dir, is_unc) in &dirs {
        if *is_unc {
            hit_unc = true;
            resolved = None;
            break;
        }
        prefix_dirs.push((dir.clone(), dir_mtime_ns(dir)));
        match check_win_dir(dir, program, &pathext) {
            DirDecision::Direct(path) => {
                resolved_stamp = file_stamp(&path);
                if resolved_stamp.is_some() {
                    resolved = Some(path);
                }
                break;
            }
            DirDecision::DeferToShell => {
                resolved = None;
                break;
            }
            DirDecision::Continue => {}
        }
    }

    if let Some(k) = key
        && !hit_unc
    {
        let cache = RESOLVE_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
        if let Ok(mut guard) = cache.lock() {
            if guard.len() >= 256 {
                guard.clear();
            }
            guard.insert(
                k,
                CachedEntry {
                    resolved: resolved.clone(),
                    resolved_stamp,
                    prefix_dirs,
                },
            );
        }
    }

    resolved
}

#[cfg(unix)]
fn is_unix_executable(path: &Path) -> bool {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    let Ok(cpath) = CString::new(path.as_os_str().as_bytes()) else {
        return false;
    };
    unsafe { libc::access(cpath.as_ptr(), libc::X_OK) == 0 }
}

#[cfg(unix)]
fn resolve_unix_in_env(
    program: &str,
    cwd: &Path,
    path_var: Option<&OsStr>,
    execignore_var: Option<&OsStr>,
    use_cache: bool,
) -> Option<PathBuf> {
    use std::os::unix::ffi::OsStrExt;

    if program.is_empty() || program.contains('\0') {
        return None;
    }
    // Bash applies EXECIGNORE glob filtering during PATH search; fail closed when set.
    if execignore_var.is_some_and(|v| !v.is_empty()) {
        return None;
    }
    if program.contains('/') {
        let path = Path::new(program);
        let candidate = if path.is_absolute() {
            path.to_path_buf()
        } else {
            cwd.join(path)
        };
        return is_unix_executable(&candidate).then_some(candidate);
    }

    let path_var = path_var?;
    let mut dirs = Vec::new();
    let mut has_relative = false;
    // POSIX: empty PATH segment means current working directory; Bash expands leading `~`.
    for raw_seg in path_var.as_bytes().split(|&b| b == b':') {
        if raw_seg.starts_with(b"~") {
            return None;
        }
        if raw_seg.is_empty() {
            has_relative = true;
            dirs.push(cwd.to_path_buf());
        } else {
            let seg = Path::new(OsStr::from_bytes(raw_seg));
            if seg.is_relative() {
                has_relative = true;
                dirs.push(cwd.join(seg));
            } else {
                dirs.push(seg.to_path_buf());
            }
        }
    }

    let cacheable = use_cache && !has_relative;
    let key = if cacheable {
        Some((hash_os_str(path_var), String::new(), program.to_string()))
    } else {
        None
    };

    if let Some(ref k) = key {
        let cache = RESOLVE_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
        if let Ok(mut guard) = cache.lock()
            && let Some(entry) = guard.get(k).cloned()
        {
            let fresh = entry
                .prefix_dirs
                .iter()
                .all(|(dir, stamp)| dir_mtime_ns(dir) == *stamp);
            if fresh {
                match (&entry.resolved, entry.resolved_stamp) {
                    (Some(path), Some(saved_stamp))
                        if is_unix_executable(path) && file_stamp(path) == Some(saved_stamp) =>
                    {
                        return Some(path.clone());
                    }
                    (None, None) => return None,
                    _ => {}
                }
            }
            guard.remove(k);
        }
    }

    let mut prefix_dirs = Vec::new();
    let mut resolved = None;
    let mut resolved_stamp = None;
    let mut saw_nonexec_shadow = false;
    for dir in &dirs {
        prefix_dirs.push((dir.clone(), dir_mtime_ns(dir)));
        let candidate = dir.join(program);
        if is_unix_executable(&candidate) {
            resolved_stamp = file_stamp(&candidate);
            if resolved_stamp.is_some() {
                resolved = Some(candidate);
            }
            break;
        }
        // A chmod +x on an existing non-executable entry or an unsearchable earlier PATH dir
        // updates inode ctime rather than parent dir mtime; skip caching in both cases.
        match std::fs::symlink_metadata(&candidate) {
            Ok(_) => saw_nonexec_shadow = true,
            Err(err) if err.kind() != std::io::ErrorKind::NotFound => saw_nonexec_shadow = true,
            Err(_) => {}
        }
    }

    if let Some(k) = key
        && !saw_nonexec_shadow
    {
        let cache = RESOLVE_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
        if let Ok(mut guard) = cache.lock() {
            if guard.len() >= 256 {
                guard.clear();
            }
            guard.insert(
                k,
                CachedEntry {
                    resolved: resolved.clone(),
                    resolved_stamp,
                    prefix_dirs,
                },
            );
        }
    }

    resolved
}

/// Resolves `program` against the process environment using shell-faithful precedence.
/// Returns `None` whenever resolution is ambiguous, missing, or shadowed by a script/handler
/// that must run in the real shell.
pub fn resolve_direct_program(program: &str, cwd: &Path) -> Option<PathBuf> {
    let path_var: Option<OsString> = std::env::var_os("PATH");
    #[cfg(windows)]
    {
        let pathext_var: Option<OsString> = std::env::var_os("PATHEXT");
        resolve_win_in_env(
            program,
            cwd,
            path_var.as_deref(),
            pathext_var.as_deref(),
            true,
        )
    }
    #[cfg(unix)]
    {
        let execignore_var: Option<OsString> = std::env::var_os("EXECIGNORE");
        resolve_unix_in_env(
            program,
            cwd,
            path_var.as_deref(),
            execignore_var.as_deref(),
            true,
        )
    }
}

/// Returns true when a direct spawn error should transparently fall back to the real shell
/// (for example, a shebang-less Unix script returning `ENOEXEC`, or a vanished/unrunnable binary).
pub fn is_fallback_spawn_error(err: &std::io::Error) -> bool {
    use std::io::ErrorKind;
    if matches!(
        err.kind(),
        ErrorKind::NotFound | ErrorKind::PermissionDenied
    ) {
        return true;
    }
    #[cfg(unix)]
    if matches!(
        err.raw_os_error(),
        Some(libc::ENOEXEC | libc::EACCES | libc::ENOENT | libc::EISDIR)
    ) {
        return true;
    }
    #[cfg(windows)]
    if matches!(
        err.raw_os_error(),
        Some(
            2 | 3
                | 5
                | 32
                | 182
                | 188
                | 190
                | 191
                | 192
                | 193
                | 198
                | 199
                | 200
                | 201
                | 202
                | 216
                | 740
                | 1260
                | 1920
                | 1921
                | 14001
        )
    ) {
        // Win32 CreateProcessW loader/access errors (not found, access/policy denied,
        // sharing violation, bad/mismatched image format, UAC elevation, AppExecLink, SxS 14001).
        return true;
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::sync::atomic::{AtomicU64, Ordering};

    static SEQ: AtomicU64 = AtomicU64::new(1);

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "pi-prime-direct-{tag}-{}-{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[cfg(windows)]
    #[test]
    fn windows_resolution_matches_powershell_precedence_and_cache_invalidation() {
        let root = temp_dir("win");
        let dir1 = root.join("d1");
        let dir2 = root.join("d2");
        let cwd = root.join("cwd");
        fs::create_dir_all(&dir1).unwrap();
        fs::create_dir_all(&dir2).unwrap();
        fs::create_dir_all(&cwd).unwrap();

        // Use a real console PE executable (current test binary) so PE validation passes.
        let real_exe = std::env::current_exe().unwrap();

        // Bare name in cwd must NEVER match when cwd is not in PATH.
        fs::copy(&real_exe, cwd.join("onlycwd.exe")).unwrap();
        // Same-dir .ps1 shadows .exe (PowerShell precedence).
        fs::copy(&real_exe, dir1.join("shadow.exe")).unwrap();
        fs::write(dir1.join("shadow.ps1"), b"Write-Output hi").unwrap();
        // Earlier-dir .exe beats later-dir .ps1.
        fs::copy(&real_exe, dir1.join("early.exe")).unwrap();
        fs::write(dir2.join("early.ps1"), b"Write-Output hi").unwrap();
        // Earlier-dir .cmd defers to shell instead of skipping to later .exe.
        fs::write(dir1.join("batfirst.cmd"), b"@echo hi").unwrap();
        fs::copy(&real_exe, dir2.join("batfirst.exe")).unwrap();
        // Earlier-dir extensionless file defers to shell instead of skipping to later .exe.
        fs::write(dir1.join("noext"), b"hi").unwrap();
        fs::copy(&real_exe, dir2.join("noext.exe")).unwrap();
        // Legacy quoting executable (cmd.exe) must defer.
        fs::copy(&real_exe, dir1.join("cmd.exe")).unwrap();
        // Corrupt/non-PE `.exe` must defer (never skip to later dir or launch shim).
        fs::write(dir1.join("corrupt.exe"), b"MZnotape").unwrap();
        fs::copy(&real_exe, dir2.join("corrupt.exe")).unwrap();
        // Explicit relative path works even without PATH.
        fs::copy(&real_exe, cwd.join("localtool.exe")).unwrap();

        let path = OsString::from(format!("{};{}", dir1.display(), dir2.display()));
        let pathext = OsString::from(".COM;.EXE;.BAT;.CMD");

        assert_eq!(
            resolve_win_in_env("onlycwd", &cwd, Some(&path), Some(&pathext), true),
            None
        );
        assert_eq!(
            resolve_win_in_env("shadow", &cwd, Some(&path), Some(&pathext), true),
            None
        );
        assert_eq!(
            resolve_win_in_env("early", &cwd, Some(&path), Some(&pathext), true),
            Some(dir1.join("early.exe"))
        );
        assert_eq!(
            resolve_win_in_env("batfirst", &cwd, Some(&path), Some(&pathext), true),
            None
        );
        assert_eq!(
            resolve_win_in_env("noext", &cwd, Some(&path), Some(&pathext), true),
            None
        );
        assert_eq!(
            resolve_win_in_env("cmd", &cwd, Some(&path), Some(&pathext), true),
            None
        );
        assert_eq!(
            resolve_win_in_env("corrupt", &cwd, Some(&path), Some(&pathext), true),
            None
        );
        assert_eq!(
            resolve_win_in_env("./localtool", &cwd, Some(&path), Some(&pathext), true),
            Some(cwd.join("localtool.exe"))
        );

        // Trailing slash/backslash on explicit executable path must fail closed (pwsh rejects it).
        assert_eq!(
            resolve_win_in_env(
                ".\\localtool.exe\\",
                &cwd,
                Some(&path),
                Some(&pathext),
                false
            ),
            None
        );
        assert_eq!(
            resolve_win_in_env("./localtool.exe/", &cwd, Some(&path), Some(&pathext), false),
            None
        );

        // Empty or unset PATHEXT must NOT synthesize defaults (matches PowerShell 7).
        assert_eq!(
            resolve_win_in_env("early", &cwd, Some(&path), None, false),
            None
        );
        assert_eq!(
            resolve_win_in_env("early", &cwd, Some(&path), Some(OsStr::new("")), false),
            None
        );
        assert_eq!(
            resolve_win_in_env("early", &cwd, Some(&path), Some(OsStr::new("EXE")), false),
            None
        );
        assert_eq!(
            resolve_win_in_env(
                "early",
                &cwd,
                Some(&path),
                Some(OsStr::new(" .EXE ")),
                false
            ),
            None
        );

        // Quoted PATH entry must be skipped just like PowerShell 7 (not stripped).
        fs::copy(&real_exe, dir1.join("quoted.exe")).unwrap();
        fs::copy(&real_exe, dir2.join("quoted.exe")).unwrap();
        let quoted_path = OsString::from(format!("\"{}\";{}", dir1.display(), dir2.display()));
        assert_eq!(
            resolve_win_in_env("quoted", &cwd, Some(&quoted_path), Some(&pathext), false),
            Some(dir2.join("quoted.exe"))
        );

        // UNC PATH entry before match must fail closed instead of blocking on SMB.
        let unc_path = OsString::from(format!(r"\\nonexistent-unc-host\share;{}", dir1.display()));
        assert_eq!(
            resolve_win_in_env("early", &cwd, Some(&unc_path), Some(&pathext), false),
            None
        );

        // Cache invalidation: adding a `.ps1` in dir1 shadows previously cached dir2 `.exe`.
        fs::copy(&real_exe, dir2.join("mutated.exe")).unwrap();
        assert_eq!(
            resolve_win_in_env("mutated", &cwd, Some(&path), Some(&pathext), true),
            Some(dir2.join("mutated.exe"))
        );
        std::thread::sleep(std::time::Duration::from_millis(25));
        fs::write(dir1.join("mutated.ps1"), b"Write-Output shadow").unwrap();
        assert_eq!(
            resolve_win_in_env("mutated", &cwd, Some(&path), Some(&pathext), true),
            None
        );

        // Cache invalidation on in-place file replacement (corrupting a cached exe).
        fs::copy(&real_exe, dir1.join("overwrite.exe")).unwrap();
        assert_eq!(
            resolve_win_in_env("overwrite", &cwd, Some(&path), Some(&pathext), true),
            Some(dir1.join("overwrite.exe"))
        );
        fs::write(dir1.join("overwrite.exe"), b"corrupt").unwrap();
        assert_eq!(
            resolve_win_in_env("overwrite", &cwd, Some(&path), Some(&pathext), true),
            None
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn unix_resolution_checks_executable_bit_tilde_execignore_and_cache() {
        use std::os::unix::fs::PermissionsExt;
        let root = temp_dir("unix");
        let dir1 = root.join("d1");
        let dir2 = root.join("d2");
        let cwd = root.join("cwd");
        fs::create_dir_all(&dir1).unwrap();
        fs::create_dir_all(&dir2).unwrap();
        fs::create_dir_all(&cwd).unwrap();

        let nonexec = dir1.join("tool");
        fs::write(&nonexec, "#!/bin/sh\nexit 0\n").unwrap();
        fs::set_permissions(&nonexec, fs::Permissions::from_mode(0o644)).unwrap();

        let exec2 = dir2.join("tool");
        fs::write(&exec2, "#!/bin/sh\nexit 0\n").unwrap();
        fs::set_permissions(&exec2, fs::Permissions::from_mode(0o755)).unwrap();

        let path = OsString::from(format!("{}:{}", dir1.display(), dir2.display()));
        assert_eq!(
            resolve_unix_in_env("tool", &cwd, Some(&path), None, true),
            Some(exec2.clone())
        );

        // Making dir1/tool executable via chmod must be observed (not stale-cached).
        fs::set_permissions(&nonexec, fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(
            resolve_unix_in_env("tool", &cwd, Some(&path), None, true),
            Some(nonexec.clone())
        );

        // EXECIGNORE set must fail closed to bash.
        assert_eq!(
            resolve_unix_in_env("tool", &cwd, Some(&path), Some(OsStr::new("*.sh")), false),
            None
        );

        // Tilde PATH segment must fail closed to bash.
        let tilde_path = OsString::from(format!("~/bin:{}", dir2.display()));
        assert_eq!(
            resolve_unix_in_env("tool", &cwd, Some(&tilde_path), None, false),
            None
        );

        let _ = fs::remove_dir_all(&root);
    }
}
