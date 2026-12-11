#[cfg(windows)]
mod ntfs_mft;
mod ops;
mod platform;
mod shell_grep;
mod spill;
mod tree;
mod trigram;
#[cfg(windows)]
pub(crate) mod win_service;
mod workspace;

use crate::{MAX_ERROR_CHARS, bounded, emit, request_id};
use anyhow::{Context, Result, bail, ensure};
use platform::StorageKind;
use rayon::{ThreadPool, ThreadPoolBuilder};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{HashMap, hash_map::Entry};
use std::ffi::OsString;
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::sync::{
    Arc, Condvar, Mutex, OnceLock,
    atomic::{AtomicBool, Ordering},
    mpsc,
};
use std::time::Duration;
use workspace::WorkspaceManager;

const PIPE_NAME: &str = r"\\.\pipe\pi-prime-fs-mft-v1";
const MAX_ACTIVE_REQUESTS: usize = 64;
const MAX_BULK_REQUESTS: usize = 32;
pub fn service_status() -> Value {
    #[cfg(windows)]
    return win_service::status();
    #[cfg(not(windows))]
    json!({"supported":false,"installed":false,"running":false,"reachable":false,
        "service_state":"absent","pipe_error":null,"supports_ensure":false,"managed":true,
        "version":null,"binary_version":env!("CARGO_PKG_VERSION"),"elevated":false,"pipe":PIPE_NAME})
}

fn check_cancel(cancel: &AtomicBool) -> Result<()> {
    ensure!(!cancel.load(Ordering::Relaxed), "Operation aborted");
    Ok(())
}
fn logical_cpus() -> usize {
    std::thread::available_parallelism().map_or(1, |n| n.get())
}
fn env_threads() -> Option<usize> {
    std::env::var("PI_PRIME_FS_THREADS")
        .ok()
        .and_then(|s| s.trim().parse::<usize>().ok())
        .filter(|&n| n > 0)
        .map(|n| n.min(64))
}
pub(super) fn search_pool_threads(cpus: usize, override_threads: Option<usize>) -> usize {
    override_threads.unwrap_or_else(|| cpus.clamp(2, 24))
}
pub(super) fn index_pool_threads(cpus: usize, override_threads: Option<usize>) -> usize {
    override_threads.unwrap_or_else(|| cpus.div_ceil(2).clamp(1, 6))
}
pub(super) fn disk_pool_threads(
    cpus: usize,
    kind: StorageKind,
    override_threads: Option<usize>,
) -> usize {
    if let Some(n) = override_threads {
        return n;
    }
    match kind {
        StorageKind::Ssd => cpus.clamp(4, 16),
        StorageKind::Hdd => 2,
        StorageKind::Network => 4,
    }
}
pub(super) fn pool_sized(name: &'static str, threads: usize) -> Result<ThreadPool> {
    Ok(ThreadPoolBuilder::new()
        .num_threads(threads.max(1))
        .thread_name(move |i| format!("{name}-{i}"))
        .build()?)
}
#[cfg(any(windows, test))]
fn pool(name: &'static str) -> Result<ThreadPool> {
    pool_sized(
        name,
        disk_pool_threads(logical_cpus(), StorageKind::Ssd, env_threads()),
    )
}
struct DiskPools {
    ssd: ThreadPool,
    hdd: OnceLock<Option<ThreadPool>>,
    net: OnceLock<Option<ThreadPool>>,
    fixed: bool,
}
impl DiskPools {
    fn new() -> Result<Self> {
        let cpus = logical_cpus();
        let over = env_threads();
        let ssd = pool_sized("fs-du-ssd", disk_pool_threads(cpus, StorageKind::Ssd, over))?;
        Ok(Self {
            ssd,
            hdd: OnceLock::new(),
            net: OnceLock::new(),
            fixed: over.is_some(),
        })
    }
    #[cfg(test)]
    fn single(pool: ThreadPool) -> Self {
        Self {
            ssd: pool,
            hdd: OnceLock::new(),
            net: OnceLock::new(),
            fixed: true,
        }
    }
    fn for_path(&self, path: &Path) -> &ThreadPool {
        if self.fixed {
            return &self.ssd;
        }
        match platform::storage_kind(path) {
            StorageKind::Ssd => &self.ssd,
            StorageKind::Hdd => self
                .hdd
                .get_or_init(|| {
                    pool_sized(
                        "fs-du-hdd",
                        disk_pool_threads(logical_cpus(), StorageKind::Hdd, None),
                    )
                    .ok()
                })
                .as_ref()
                .unwrap_or(&self.ssd),
            StorageKind::Network => self
                .net
                .get_or_init(|| {
                    pool_sized(
                        "fs-du-net",
                        disk_pool_threads(logical_cpus(), StorageKind::Network, None),
                    )
                    .ok()
                })
                .as_ref()
                .unwrap_or(&self.ssd),
        }
    }
}

#[derive(Deserialize)]
struct Request {
    id: u64,
    #[serde(flatten)]
    operation: Operation,
}
#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum Operation {
    Ls {
        path: PathBuf,
        limit: Option<usize>,
    },
    Find {
        path: PathBuf,
        pattern: String,
        limit: Option<usize>,
    },
    Grep {
        path: PathBuf,
        pattern: String,
        #[serde(flatten)]
        options: ops::GrepOptions,
    },
    Du {
        path: PathBuf,
        #[serde(flatten)]
        options: ops::DuOptions,
    },
    TreeQuery {
        path: PathBuf,
        #[serde(flatten)]
        options: ops::TreeQueryOptions,
    },
    ShellGrep {
        path: PathBuf,
        pattern: String,
        #[serde(flatten)]
        options: ops::ShellGrepOptions,
    },
    NotifyWrite {
        path: PathBuf,
    },
    Stats,
    ServiceStatus,
    Cancel {
        target_id: u64,
    },
}
#[derive(Serialize)]
struct Reply<T> {
    id: u64,
    result: T,
}
fn encode_reply(id: u64, result: impl Serialize) -> Result<Vec<u8>> {
    let mut line = serde_json::to_vec(&Reply { id, result })?;
    line.push(b'\n');
    Ok(line)
}
impl Request {
    fn run(
        self,
        manager: &WorkspaceManager,
        disk: &DiskPools,
        cancel: &AtomicBool,
    ) -> Result<Vec<u8>> {
        check_cancel(cancel)?;
        let id = self.id;
        match self.operation {
            Operation::Ls { path, limit } => encode_reply(id, ops::ls(&path, limit, cancel)?),
            Operation::Find {
                path,
                pattern,
                limit,
            } => encode_reply(id, ops::find(manager, &path, &pattern, limit, cancel)?),
            Operation::Grep {
                path,
                pattern,
                options,
            } => encode_reply(id, ops::grep(manager, &path, &pattern, &options, cancel)?),
            Operation::TreeQuery { path, options } => encode_reply(
                id,
                ops::tree_query(&path, &options, cancel, disk.for_path(&path))?,
            ),
            Operation::ShellGrep {
                path,
                pattern,
                options,
            } => encode_reply(
                id,
                ops::shell_grep(manager, &path, &pattern, &options, cancel)?,
            ),
            Operation::Du { path, options } => {
                encode_reply(id, ops::du(&path, &options, cancel, disk.for_path(&path))?)
            }
            Operation::NotifyWrite { path } => {
                encode_reply(id, json!({"updated": manager.notify_write(&path, cancel)?}))
            }
            Operation::Stats => {
                let stats = manager.stats();
                #[cfg(windows)]
                let stats = win_service::with_volume_stats(stats, cancel)?;
                encode_reply(id, stats)
            }
            Operation::ServiceStatus => encode_reply(id, service_status()),
            Operation::Cancel { .. } => unreachable!("cancel is handled by the reader"),
        }
    }
}

fn read_requests(
    dispatch: impl Fn(Request, Arc<AtomicBool>),
    active: &Mutex<HashMap<u64, Arc<AtomicBool>>>,
) -> Result<()> {
    for line in std::io::stdin().lock().lines() {
        let line = line?;
        let req = match serde_json::from_str::<Request>(&line) {
            Ok(req) => req,
            Err(e) => {
                let msg = e.to_string();
                if let Some(id) = request_id(&line) {
                    emit(json!({"id":id, "error":bounded(&msg, MAX_ERROR_CHARS)}));
                } else {
                    let _ = writeln!(
                        std::io::stderr(),
                        "{}",
                        bounded(
                            &format!("Invalid filesystem request: {msg}"),
                            MAX_ERROR_CHARS
                        )
                    );
                }
                continue;
            }
        };
        if let Operation::Cancel { target_id } = req.operation {
            let found = active.lock().unwrap().get(&target_id).is_some_and(|flag| {
                flag.store(true, Ordering::Relaxed);
                true
            });
            emit(json!({"id":req.id,"result":found}));
            continue;
        }
        let cancel = Arc::new(AtomicBool::new(false));
        match active.lock().unwrap().entry(req.id) {
            Entry::Occupied(_) => {
                emit(json!({"id":req.id,"error":"Request ID already active"}));
                continue;
            }
            Entry::Vacant(entry) => {
                entry.insert(cancel.clone());
            }
        }
        dispatch(req, cancel);
    }
    Ok(())
}

fn dispatch_requests(
    queued: mpsc::Receiver<(Request, Arc<AtomicBool>)>,
    max_active: usize,
    process: impl Fn(Request, Arc<AtomicBool>) + Sync,
) {
    struct SlotGuard<'a> {
        available: &'a Mutex<usize>,
        freed: &'a Condvar,
    }
    impl Drop for SlotGuard<'_> {
        fn drop(&mut self) {
            let mut slots = self
                .available
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            *slots += 1;
            self.freed.notify_one();
        }
    }
    let available = Mutex::new(max_active.max(1));
    let freed = Condvar::new();
    std::thread::scope(|threads| {
        for (req, cancel) in queued {
            let mut slots = freed
                .wait_while(
                    available
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner()),
                    |n| *n == 0,
                )
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            *slots -= 1;
            drop(slots);
            let available = &available;
            let freed = &freed;
            let process = &process;
            threads.spawn(move || {
                let _guard = SlotGuard { available, freed };
                process(req, cancel);
            });
        }
    });
}

pub fn run_bridge() -> Result<()> {
    #[cfg(windows)]
    emit(json!({"event":"ready", "shellCulture":platform::shell_culture()}));
    #[cfg(not(windows))]
    emit(json!({"event":"ready"}));
    let manager = WorkspaceManager::new()?;
    let disk = DiskPools::new()?;
    let active = Mutex::new(HashMap::<u64, Arc<AtomicBool>>::new());
    std::thread::scope(|threads| {
        let (end, wake) = mpsc::channel::<()>();
        let manager = &manager;
        let disk = &disk;
        let active_ref = &active;
        threads.spawn(move || {
            while matches!(
                wake.recv_timeout(Duration::from_secs(60)),
                Err(mpsc::RecvTimeoutError::Timeout)
            ) {
                manager.evict_idle();
                #[cfg(windows)]
                ntfs_mft::local().evict_idle();
            }
        });
        let process = |req: Request, cancel: Arc<AtomicBool>| {
            let id = req.id;
            let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                req.run(manager, disk, &cancel)
            }));
            active_ref
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .remove(&id);
            match result {
                Ok(Ok(line)) => {
                    let _ = std::io::stdout().lock().write_all(&line);
                }
                Ok(Err(e)) => {
                    emit(json!({"id":id,"error":bounded(&format!("{e:#}"),MAX_ERROR_CHARS)}))
                }
                Err(_) => emit(json!({"id":id,"error":"Internal filesystem worker error"})),
            }
        };
        // Keep reading cancellations and EOF even when all request slots are busy,
        // and isolate slow bulk `du` calls from interactive requests.
        let (interactive_tx, interactive_rx) = mpsc::channel();
        let (bulk_tx, bulk_rx) = mpsc::channel();
        threads.spawn(move || dispatch_requests(interactive_rx, MAX_ACTIVE_REQUESTS, process));
        threads.spawn(move || dispatch_requests(bulk_rx, MAX_BULK_REQUESTS, process));
        let result = read_requests(
            |req, cancel| {
                if matches!(req.operation, Operation::Du { .. }) {
                    bulk_tx.send((req, cancel)).unwrap();
                } else {
                    interactive_tx.send((req, cancel)).unwrap();
                }
            },
            &active,
        );
        for flag in active
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .values()
        {
            flag.store(true, Ordering::Relaxed);
        }
        drop(end);
        result
    })
}

const DU_HELP: &str = "\
Usage: pi-prime-terminal --du [path] [options]

  -d, --depth N       List entries through depth N (default 1)
  -n, --limit N       Show at most N entries (default 30)
  -a, --apparent      Sort by logical size (default: allocated size)
      --files         Include files in the table (default)
      --no-files      List directories only
      --exclude GLOB  Skip matching names or relative paths (repeatable)
      --json          Print the complete structured result
  -h, --help          Show this help";

fn human(bytes: u64) -> String {
    let units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB", "EiB"];
    let mut size = bytes as f64;
    let mut i = 0;
    while size >= 1024.0 && i + 1 < units.len() {
        size /= 1024.0;
        i += 1;
    }
    if i == 0 {
        format!("{bytes} B")
    } else {
        format!("{size:.1} {}", units[i])
    }
}

pub fn run_du_cli(args: &[OsString]) -> Result<()> {
    let mut options = ops::DuOptions::default();
    let (mut path, mut json, mut positional) = (None, false, false);
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        match if positional { None } else { arg.to_str() } {
            Some("--help" | "-h") => {
                println!("{DU_HELP}");
                return Ok(());
            }
            Some("--") => positional = true,
            Some("--depth" | "-d" | "--limit" | "-n") => {
                let n = args
                    .next()
                    .and_then(|s| s.to_str())
                    .and_then(|s| s.parse::<usize>().ok())
                    .with_context(|| {
                        format!(
                            "Expected a non-negative integer after {}",
                            arg.to_string_lossy()
                        )
                    })?;
                if arg == "-d" || arg == "--depth" {
                    options.max_depth = n;
                } else {
                    options.limit = n;
                }
            }
            Some("--apparent" | "-a") => options.apparent_size = true,
            Some("--files") => options.include_files = true,
            Some("--no-files") => options.include_files = false,
            Some("--exclude") => options.exclude_globs.push(
                args.next()
                    .and_then(|s| s.to_str())
                    .context("Expected an exclusion glob")?
                    .into(),
            ),
            Some(s) if s.starts_with("--exclude=") => options.exclude_globs.push(s[10..].into()),
            Some("--json") => json = true,
            Some(s) if s.starts_with('-') => bail!("Unknown option: {s}"),
            _ => {
                ensure!(path.is_none(), "Expected a single path");
                path = Some(PathBuf::from(arg));
            }
        }
    }
    let path = path.unwrap_or_else(|| ".".into());
    let du_pool = pool_sized(
        "fs-du",
        disk_pool_threads(logical_cpus(), platform::storage_kind(&path), env_threads()),
    )?;
    let result = ops::du(&path, &options, &AtomicBool::new(false), &du_pool)?;
    if json {
        println!("{}", serde_json::to_string(&result)?);
    } else {
        let t = &result.totals;
        println!(
            "{}  [backend: {}]\n{} allocated, {} logical   |   {} files, {} directories   |   {} ms",
            result.path,
            result.backend,
            human(t.allocated_bytes),
            human(t.logical_bytes),
            t.file_count,
            t.dir_count,
            result.elapsed_ms
        );
        if t.error_count > 0 {
            println!("Unreadable directories: {}", t.error_count);
        }
        if !result.entries.is_empty() {
            println!(
                "\n{:>12}  {:>12}  {:>10}  Path",
                "Allocated", "Logical", "Files"
            );
            for row in result.entries {
                println!(
                    "{:>12}  {:>12}  {:>10}  {}{}",
                    human(row.allocated_bytes),
                    human(row.logical_bytes),
                    row.file_count,
                    row.path,
                    if row.is_dir { "/" } else { "" }
                );
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::io::BufReader;
    use std::path::Path;
    use std::process::{Child, ChildStdin, Command, Stdio};
    use std::sync::{OnceLock, atomic::AtomicUsize};
    use std::time::Instant;

    pub(super) struct Temp(pub PathBuf);
    impl Temp {
        pub fn new() -> Self {
            static NEXT: AtomicUsize = AtomicUsize::new(0);
            loop {
                let dir = std::env::temp_dir().join(format!(
                    "pi-fs-test-{}-{}",
                    std::process::id(),
                    NEXT.fetch_add(1, Ordering::Relaxed)
                ));
                match fs::create_dir(&dir) {
                    Ok(()) => return Self(fs::canonicalize(dir).unwrap()),
                    Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                    Err(e) => panic!("create fixture: {e}"),
                }
            }
        }
        pub fn write(&self, name: &str, content: impl AsRef<[u8]>) -> PathBuf {
            let path = self.0.join(name);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, content).unwrap();
            path
        }
        pub fn dir_link(&self, target: &Path, name: &str) -> PathBuf {
            let link = self.0.join(name);
            #[cfg(unix)]
            std::os::unix::fs::symlink(target, &link).unwrap();
            #[cfg(windows)]
            {
                // Junction creation works without the symlink privilege.
                let output = Command::new("cmd.exe")
                    .args(["/d", "/c", "mklink", "/j"])
                    .arg(&link)
                    .arg(target)
                    .output()
                    .unwrap();
                assert!(
                    output.status.success(),
                    "mklink: {}",
                    String::from_utf8_lossy(&output.stderr)
                );
            }
            link
        }
    }
    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn executable() -> &'static Path {
        // The source layout only contains a binary target. Ask Cargo for the
        // actual executable (including a custom target-dir/profile) once.
        static BIN: OnceLock<PathBuf> = OnceLock::new();
        BIN.get_or_init(|| {
            if let Some(binary) = std::env::var_os("CARGO_BIN_EXE_pi-prime-terminal") {
                return PathBuf::from(binary);
            }
            let output = Command::new(env!("CARGO"))
                .current_dir(env!("CARGO_MANIFEST_DIR"))
                .args([
                    "build",
                    "--locked",
                    "--bin",
                    "pi-prime-terminal",
                    "--message-format=json",
                ])
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
            String::from_utf8(output.stdout)
                .unwrap()
                .lines()
                .filter_map(|line| {
                    let msg: Value = serde_json::from_str(line).ok()?;
                    (msg["target"]["name"] == "pi-prime-terminal")
                        .then(|| msg["executable"].as_str().map(PathBuf::from))
                        .flatten()
                })
                .next()
                .expect("Cargo did not return the helper executable")
        })
    }

    struct Bridge {
        child: Child,
        input: Option<ChildStdin>,
        replies: mpsc::Receiver<Value>,
    }
    impl Bridge {
        fn new() -> Self {
            let mut child = Command::new(executable())
                .arg("--fs-bridge")
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .spawn()
                .unwrap();
            let stdout = child.stdout.take().unwrap();
            let (tx, replies) = mpsc::channel();
            std::thread::spawn(move || {
                for line in BufReader::new(stdout)
                    .lines()
                    .map_while(std::result::Result::ok)
                {
                    if tx.send(serde_json::from_str(&line).unwrap()).is_err() {
                        break;
                    }
                }
            });
            let bridge = Self {
                input: child.stdin.take(),
                child,
                replies,
            };
            assert_eq!(bridge.reply()["event"], "ready");
            bridge
        }
        fn send(&mut self, line: Value) {
            writeln!(self.input.as_mut().unwrap(), "{line}").unwrap();
        }
        fn reply(&self) -> Value {
            self.replies
                .recv_timeout(Duration::from_secs(15))
                .expect("filesystem reply timed out")
        }
        fn eof(&mut self) {
            self.input.take();
            let deadline = Instant::now() + Duration::from_secs(10);
            loop {
                if let Some(status) = self.child.try_wait().unwrap() {
                    assert!(status.success());
                    break;
                }
                assert!(Instant::now() < deadline, "bridge blocked on EOF");
                std::thread::sleep(Duration::from_millis(10));
            }
        }
    }
    impl Drop for Bridge {
        fn drop(&mut self) {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }

    #[test]
    fn small_tree_and_shell_grep_finish_while_bulk_requests_are_blocked() {
        let t = Temp::new();
        // Exactly 64 directories including the root fit on a request thread.
        for i in 0..63 {
            t.write(
                &format!("small/d{i}/file"),
                if i == 0 { "needle" } else { "other" },
            );
        }
        for i in 0..70 {
            fs::create_dir_all(t.0.join(format!("large/d{i}"))).unwrap();
        }
        let manager = WorkspaceManager::new().unwrap();
        let disk = DiskPools::single(ThreadPoolBuilder::new().num_threads(1).build().unwrap());
        std::thread::scope(|threads| {
            let (release, held) = mpsc::channel::<()>();
            let (ready, occupied) = mpsc::channel();
            disk.ssd.spawn(move || {
                ready.send(()).unwrap();
                let _ = held.recv();
            });
            occupied.recv().unwrap();
            let (submit, queued) = mpsc::channel();
            let (start, started) = mpsc::channel();
            let (reply, replies) = mpsc::channel();
            let (manager, disk) = (&manager, &disk);
            let process = move |req: Request, cancel: Arc<AtomicBool>| {
                let id = req.id;
                let _ = start.send(id);
                let result = req.run(manager, disk, &cancel);
                let _ = reply.send((id, result));
            };
            threads.spawn(move || dispatch_requests(queued, MAX_ACTIVE_REQUESTS, process));
            let send = |msg| {
                submit
                    .send((serde_json::from_value(msg).unwrap(), Arc::default()))
                    .unwrap()
            };
            let large = t.0.join("large");
            for id in 0..8 {
                send(json!({"op":"du","id":id,"path":large}));
            }
            send(
                json!({"op":"tree_query","id":8,"path":large,"mode":"count","respect_gitignore":true}),
            );
            let timeout = Duration::from_secs(5);
            for _ in 0..9 {
                started
                    .recv_timeout(timeout)
                    .expect("bulk request failed to start");
            }
            let small = t.0.join("small");
            send(
                json!({"op":"tree_query","id":9,"path":small,"entry_kind":"files","mode":"count","respect_gitignore":true}),
            );
            send(
                json!({"op":"shell_grep","id":10,"path":small,"pattern":"needle","respect_gitignore":true,"require_git":true}),
            );
            let mut completed = 0;
            while completed < 2 {
                let (id, result) = replies
                    .recv_timeout(timeout)
                    .expect("small request waited for the disk pool");
                let value: Value = serde_json::from_slice(&result.unwrap()).unwrap();
                match id {
                    0..=8 => continue, // A Windows volume service or congestion-aware inline walk can complete early.
                    9 => assert_eq!(value["result"]["total_matched"], 63),
                    10 => assert_eq!(value["result"]["total_matches"], 1),
                    _ => unreachable!(),
                }
                completed += 1;
            }
            drop(release);
            drop(submit);
        });
    }

    #[test]
    fn actual_bridge_multiplexes_cancels_recovers_and_exits() {
        let tmp = Temp::new();
        let short = tmp.write("short/one", "hello");
        for n in 0..768 {
            fs::create_dir(tmp.0.join(format!("d{n}"))).unwrap();
        }
        let mut bridge = Bridge::new();
        writeln!(
            bridge.input.as_mut().unwrap(),
            "{{\"nested\":{{\"id\":5}},\"id\":9,\"op\":"
        )
        .unwrap();
        let malformed = bridge.reply();
        assert_eq!(malformed["id"], 9);
        assert!(malformed["error"].as_str().is_some_and(|e| !e.is_empty()));
        bridge.send(json!({"id":10,"op":"cancel","target_id":999}));
        assert_eq!(bridge.reply(), json!({"id":10,"result":false}));
        for id in 20..36 {
            bridge.send(json!({"id":id,"op":"du","path":tmp.0}));
        }
        bridge.send(json!({"id":40,"op":"cancel","target_id":35}));
        bridge.send(json!({"id":41,"op":"ls","path":short.parent()}));
        let mut completed = 0;
        let (mut cancelled, mut quick, mut ack) = (false, false, false);
        while completed < 16 || !quick || !ack {
            let msg = bridge.reply();
            match msg["id"].as_u64().unwrap() {
                40 => {
                    assert_eq!(msg["result"], true);
                    ack = true;
                }
                41 => {
                    assert_eq!(msg["result"]["entries"], json!(["one"]));
                    assert!(completed < 16);
                    quick = true;
                }
                35 => {
                    assert_eq!(msg["error"], "Operation aborted");
                    cancelled = true;
                    completed += 1;
                }
                20..35 => {
                    assert_eq!(msg["result"]["file_count"], 1);
                    completed += 1;
                }
                id => panic!("unexpected response {id}"),
            }
        }
        assert!(cancelled);
        bridge.send(json!({"id":50,"op":"find","path":tmp.0,"pattern":"one"}));
        assert_eq!(bridge.reply()["result"]["entries"], json!(["short/one"]));
        bridge.send(json!({"id":51,"op":"du","path":tmp.0}));
        bridge.eof();
    }

    #[test]
    fn hardware_adaptive_pool_sizing_scales_by_role_storage_and_override() {
        assert_eq!(search_pool_threads(1, None), 2);
        assert_eq!(search_pool_threads(16, None), 16);
        assert_eq!(search_pool_threads(64, None), 24);
        assert_eq!(search_pool_threads(16, Some(6)), 6);

        assert_eq!(index_pool_threads(2, None), 1);
        assert_eq!(index_pool_threads(16, None), 6);
        assert_eq!(index_pool_threads(16, Some(3)), 3);

        assert_eq!(disk_pool_threads(2, StorageKind::Ssd, None), 4);
        assert_eq!(disk_pool_threads(16, StorageKind::Ssd, None), 16);
        assert_eq!(disk_pool_threads(32, StorageKind::Ssd, None), 16);
        assert_eq!(disk_pool_threads(16, StorageKind::Hdd, None), 2);
        assert_eq!(disk_pool_threads(16, StorageKind::Network, None), 4);
        assert_eq!(disk_pool_threads(16, StorageKind::Hdd, Some(5)), 5);
    }

    #[test]
    fn service_status_cli_and_bridge_agree_on_protocol_shape() {
        let out = Command::new(executable())
            .arg("--service-status")
            .output()
            .unwrap();
        assert!(out.status.success());
        let cli: Value = serde_json::from_slice(&out.stdout).unwrap();
        let mut bridge = Bridge::new();
        bridge.send(json!({"id":1,"op":"service_status"}));
        let reply = bridge.reply();
        for status in [&cli, &reply["result"]] {
            assert_eq!(status["supported"], cfg!(windows));
            assert_eq!(status["pipe"], PIPE_NAME);
            assert_eq!(status["binary_version"], env!("CARGO_PKG_VERSION"));
            for key in ["installed", "running", "reachable", "elevated"] {
                assert!(status[key].is_boolean());
            }
            assert_eq!(status["version"].is_string(), status["reachable"] == true);
        }
        bridge.eof();
    }

    #[test]
    fn actual_du_cli_json_table_defaults_and_flags() {
        let root = Temp::new();
        root.write("dir/file", "abcdef");
        root.write("small", "x");
        let run = |args: &[&str]| {
            Command::new(executable())
                .current_dir(&root.0)
                .arg("--du")
                .args(args)
                .output()
                .unwrap()
        };
        let output = run(&[
            "--json",
            "-d",
            "2",
            "-n",
            "1",
            "-a",
            "--files",
            "--no-files",
        ]);
        assert!(output.status.success());
        let v: Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(v["path"], ".");
        assert_eq!(v["file_count"], 2);
        assert_eq!(v["entries"].as_array().unwrap().len(), 1);
        assert_eq!(v["entries"][0]["path"], "dir");
        let json_backend = v["backend"].as_str().unwrap();
        assert!(matches!(
            json_backend,
            "nt_query_directory" | "mft_service" | "mft" | "posix"
        ));
        let table = String::from_utf8(run(&["."]).stdout).unwrap();
        // On Windows with pi-prime-fs-svc running, the first invocation can warm the
        // volume in the background so the second invocation upgrades to mft_service.
        assert!(
            table.contains(&format!("[backend: {json_backend}]"))
                || (cfg!(windows)
                    && (table.contains("[backend: mft_service]")
                        || table.contains("[backend: nt_query_directory]"))),
            "unexpected backend tag in table output: {table}"
        );
        for column in ["Allocated", "Logical", "Files", "dir/", "ms"] {
            assert!(table.contains(column));
        }
        assert!(
            String::from_utf8(run(&["-h"]).stdout)
                .unwrap()
                .contains("--apparent")
        );
        for args in [
            &["--depth", "-1"][..],
            &["--limit"],
            &["--bad"],
            &["a", "b"],
        ] {
            assert!(!run(args).status.success());
        }
    }
}
