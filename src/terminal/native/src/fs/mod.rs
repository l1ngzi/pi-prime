#[cfg(windows)]
mod ntfs_mft;
mod ops;
mod platform;
mod shell_grep;
mod tree;
mod trigram;
#[cfg(windows)]
pub(crate) mod win_service;
mod workspace;

use crate::{MAX_ERROR_CHARS, bounded, emit, request_id};
use anyhow::{Context, Result, bail, ensure};
use rayon::{ThreadPool, ThreadPoolBuilder};
use serde::Deserialize;
use serde_json::{Value, json, to_value};
use std::collections::{HashMap, hash_map::Entry};
use std::ffi::OsString;
use std::io::{BufRead, Write};
use std::path::PathBuf;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
    mpsc,
};
use std::time::Duration;
use workspace::WorkspaceManager;

const PIPE_NAME: &str = r"\\.\pipe\pi-prime-fs-mft-v1";
pub fn service_status() -> Value {
    #[cfg(windows)]
    return win_service::status();
    #[cfg(not(windows))]
    json!({"supported":false,"installed":false,"running":false,"reachable":false,
        "version":null,"binary_version":env!("CARGO_PKG_VERSION"),"elevated":false,"pipe":PIPE_NAME})
}

fn check_cancel(cancel: &AtomicBool) -> Result<()> {
    ensure!(!cancel.load(Ordering::Relaxed), "Operation aborted");
    Ok(())
}
fn pool(name: &'static str) -> Result<ThreadPool> {
    let n = std::thread::available_parallelism()
        .map_or(1, |n| n.get())
        .min(8);
    Ok(ThreadPoolBuilder::new()
        .num_threads(n)
        .thread_name(move |i| format!("{name}-{i}"))
        .build()?)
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
impl Operation {
    fn run(
        self,
        manager: &WorkspaceManager,
        disk: &ThreadPool,
        cancel: &AtomicBool,
    ) -> Result<Value> {
        check_cancel(cancel)?;
        Ok(match self {
            Self::Ls { path, limit } => to_value(ops::ls(&path, limit, cancel)?)?,
            Self::Find {
                path,
                pattern,
                limit,
            } => to_value(ops::find(manager, &path, &pattern, limit, cancel)?)?,
            Self::Grep {
                path,
                pattern,
                options,
            } => to_value(ops::grep(manager, &path, &pattern, &options, cancel)?)?,
            Self::TreeQuery { path, options } => {
                to_value(ops::tree_query(&path, &options, cancel, disk)?)?
            }
            Self::ShellGrep {
                path,
                pattern,
                options,
            } => to_value(ops::shell_grep(
                manager, &path, &pattern, &options, cancel, disk,
            )?)?,
            Self::Du { path, options } => to_value(ops::du(&path, &options, cancel, disk)?)?,
            Self::NotifyWrite { path } => json!({"updated": manager.notify_write(&path, cancel)?}),
            Self::Stats => {
                let stats = manager.stats();
                #[cfg(windows)]
                let stats = win_service::with_volume_stats(stats, cancel)?;
                stats
            }
            Self::ServiceStatus => service_status(),
            Self::Cancel { .. } => unreachable!("cancel is handled by the reader"),
        })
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

pub fn run_bridge() -> Result<()> {
    #[cfg(windows)]
    emit(json!({"event":"ready", "shellCulture":platform::shell_culture()}));
    #[cfg(not(windows))]
    emit(json!({"event":"ready"}));
    let manager = WorkspaceManager::new()?;
    let disk = pool("fs-du")?;
    let workers = pool("fs-request")?;
    let active = Mutex::new(HashMap::<u64, Arc<AtomicBool>>::new());
    std::thread::scope(|threads| {
        let (end, wake) = mpsc::channel::<()>();
        let manager = &manager;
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
            let result = req.operation.run(manager, &disk, &cancel);
            active.lock().unwrap().remove(&req.id);
            match result {
                Ok(value) => emit(json!({"id":req.id,"result":value})),
                Err(e) => {
                    emit(json!({"id":req.id,"error":bounded(&format!("{e:#}"),MAX_ERROR_CHARS)}))
                }
            }
        };
        // A long disk census never occupies an interactive request worker.
        // Keep the reader on its own thread even on single-core machines.
        workers.in_place_scope(|interactive| {
            disk.in_place_scope(|bulk| {
                let result = read_requests(
                    |req, cancel| {
                        if matches!(req.operation, Operation::Du { .. }) {
                            bulk.spawn(|_| process(req, cancel));
                        } else {
                            interactive.spawn(|_| process(req, cancel));
                        }
                    },
                    &active,
                );
                for flag in active.lock().unwrap().values() {
                    flag.store(true, Ordering::Relaxed);
                }
                drop(end);
                result
            })
        })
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
    let result = ops::du(&path, &options, &AtomicBool::new(false), &pool("fs-du")?)?;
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
        let table = String::from_utf8(run(&["."]).stdout).unwrap();
        assert!(table.contains(&format!("[backend: {}]", v["backend"].as_str().unwrap())));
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
