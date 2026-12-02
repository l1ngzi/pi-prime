# Changelog

## [0.1.10] - 2026-12-03

- **Zero-copy relative-handle Windows directory engine (`fs/platform.rs`, `fs/tree.rs`, `fs/ops.rs`)**:
  - Replaced per-directory Win32 path-string opens and `Vec<DirEntryInfo>` allocations with parent-handle-relative `NtOpenFile` (`OBJECT_ATTRIBUTES.RootDirectory`) and direct streaming decoding from thread-local 64 KiB `NtQueryDirectoryFile` buffers (`FileFullDirectoryInformation` / `FileIdFullDirectoryInformation`), with transparent entry-by-entry Win32 fallback via `GetFinalPathNameByHandleW` when a filesystem rejects NT directory information classes.
  - Added a shared work-stealing walker (`FastWalkState`) for unordered Windows tree queries with `Weak`-backed on-demand helper tasks, automatic idle helper release so slow linear directory chains never pin shared Rayon pool threads, and immediate handle/queue release on cancellation or error.
  - Preserved exact literal names (including trailing dots/spaces such as `pkg.`) across fast walks, ordered `empty_only` directory checks, and `.gitignore` rule loading (`fs/workspace.rs`), and fixed `wide_exact` to preserve trailing separators on `\\?\Volume{GUID}\` and `\\?\UNC\server\share\` roots.
  - Routed SSD/NVMe Windows `tree_query` and `du` directly to the in-process relative-handle engine while reserving the `$MFT` service path for spinning HDD volumes—delivering 3.5x–3.9x faster large-tree scans and `du` on Windows SSDs and matching or beating `fd` on single-volume and multi-drive parallel scans.
- **Concurrent `$MFT` service & USN cache hardening (`fs/ntfs_mft.rs`, `fs/win_service.rs`)**:
  - Upgraded the per-volume `$MFT` cache lock to a reader-writer gate with generation tracking (`publish_gen`) and atomic write-to-read downgrade so concurrent queries on the same warm or cold volume overlap instead of serializing, while preserving warm graphs on mid-USN cancellation and preventing partial mutation on invalid USN updates.
  - Parallelized unordered `$MFT` tree traversal with per-worker RAII `ImpersonationGuard` token restoration, relative `NtOpenFile` authorization with full `GetFileInformationByHandle` identity verification (volume serial, file ID, and non-reparse check), lazy child-handle opening in `walk_tree`, and atomic live-MFT torn-record handling for active driver-cached records.
- **Cross-platform traversal correctness & stack safety**:
  - Fixed `Select-Object -Last N` (`tail_only`) queries in both disk and `$MFT` walkers so per-worker and inline accumulators retain bottom-K (`Rows::Bottom`) entries rather than evicting them into top-K, and restored first-seen extension casing in `group_ext`.
  - Switched parallel recursive tree and `du` traversals (`tree.rs`, `ops.rs`, `ntfs_mft.rs`) to heap-backed iterative DFS at depth 32 on Windows and Unix, preventing worker stack overflows on deep linear or branching directory trees, and tightened cancellation checks across failing child directory opens in `du`.

## [0.1.9] - 2026-12-02

- **Default Windows `$MFT` + USN service auto-install & lifecycle hardening**:
  - Automatically ensures the read-only Windows NTFS `$MFT` + USN service (`pi-prime-fs-svc`) is installed, running, and up to date on interactive TUI startup (`ctx.hasUI && ctx.mode === "tui"` on a real TTY, skipping headless/print/json/`--mode rpc`).
  - Added atomic `--ensure-service` maintenance mode in `win_service.rs` with strict SemVer 2.0 comparison, per-user cross-process `Local\pi-prime-fs-svc-ensure` deduplication (avoiding duplicate UAC prompts across simultaneous Pi windows), pre-UAC SCM config inspection (`disabled`/`other_account`/`custom`), executable + ancestor ACL verification before `StartServiceW`, running-image vs. SCM `ImagePath` verification, and in-place upgrades preserving custom `--target` paths. Never downgrades newer machine-wide services or hijacks services owned by another Windows account or customized by an administrator.
  - Cancelling UAC falls back seamlessly to unprivileged parallel `NtQueryDirectoryFile` queries and notifies how to disable auto-install via `~/.pi/agent/pi-prime-terminal.json` (`{"mftService": false}`, UTF-8 BOM-safe) or `PI_PRIME_MFT_SERVICE=0`. Serialized manual `/terminal fs install|uninstall` commands in strict FIFO order and buffered startup notices across `/reload` and session switches.
- **TUI visual secret & environment-variable redaction (`src/tui-redaction.ts`)**:
  - Added an outermost `pi.registerToolRenderer` pass that visually masks secrets (provider API keys, JWTs, PEM private keys across multiline/diff/template/split-block outputs, URL userinfo & query tokens, HTTP `Authorization`/`X-API-Key`/`Cookie`/`Set-Cookie` headers, CLI `--password`/`--token` flags including streaming partial frames, `.env`/YAML/PowerShell `$Env:`/`Get-ChildItem Env:`/grep outputs, and live sensitive `process.env` values) during live TUI tool rendering without mutating model inputs, saved session logs, or `/export` snapshots (disable with `PI_PRIME_REDACT_TUI=0`).
  - Built on an O(N) linear scanner and zero-precision-loss iterative JSON token redactor (preserving 64-bit integer IDs, original formatting, arbitrary nesting depth, and normal source code/type annotations) with render-time error boundaries so crashing downstream renderers never expose unredacted fallback text.

## [0.1.8] - 2026-12-02

- **Zero-ceiling streaming spill sink (`fs/spill.rs`)**: Eliminated the `max_collect` entry ceiling for plain-line listings (`Get-ChildItem | Select-Object -ExpandProperty FullName`, `gci -Name`, `rg --files`, `fd`, `find`, `cmd /c dir /s /b`, `cmd /c where /r`). Streams bounded head/tail buffers and lazily writes truncated spill logs directly in Rust with O(1) memory, O(N) min-heap support for `Select-Object -Last N`, automatic orphan cleanup on cancellation/drop, and strict rejection on the read-only Windows SYSTEM service pipe.
- **Hardware-adaptive concurrency & dynamic backpressure**: Replaced fixed thread caps and magic timeouts with role-split pools (`fs-search`, `fs-index`, `fs-du`), zero-UAC storage-kind sensing (`IOCTL_STORAGE_QUERY_PROPERTY` on Windows, sysfs `rotational` on Linux, `MNT_LOCAL` on macOS, plus `PI_PRIME_FS_THREADS` override), separate interactive vs. bulk request dispatchers, and lock-free `ACTIVE_DISK_WALKS` backpressure so interactive queries finish in milliseconds even during concurrent multi-million-file full-drive scans.
- **Unified 64 KiB rolling-buffer `ShellGrep` + single-phase walk/grep fusion**: Replaced two-phase path collection and 2 MiB cliffs with a fused streaming walker and line-aligned 64 KiB SIMD scanner supporting streaming UTF-8 and UTF-16LE/BE BOM (with lossy surrogate handling, GNU `grep` raw-byte parity, `rg --max-depth 0` parity, and opportunistic warm sub-repo trigram reuse).
- **Windows fast-path & `$MFT` parity**: Fixed Windows `SYSTEM`-only (`0x04`/`0x24`) attribute parity across `gci`/`rg`/`fd`/`cmd /c dir`, `folderRollup` spaced keys, non-Unicode filename tolerance in aggregates and evicted top-K, unreadable directory tolerance in `$MFT` walks, and `\\?\` long-path handling in `win_service.rs`.
- **Harness hardening from adversarial stress testing**:
  - **Hardlink & symlink mutation serialization (`src/file-contract.ts`)**: Synchronously resolves `(dev, ino)` file identity and nearest-ancestor normalized creation keys so concurrent `edit`/`write` calls across hardlinks, directory symlinks/junctions, and Windows/macOS case aliases serialize in strict FIFO order without lost updates.
  - **Windows non-TTY Job Object breakaway lockdown (`win/job.rs`)**: Removed `JOB_OBJECT_LIMIT_BREAKAWAY_OK` while a session is live so child processes cannot escape termination via `CREATE_BREAKAWAY_FROM_JOB`, while still preserving intentionally backgrounded descendants after natural root exit.
  - **UTF-8-safe 16 MiB log truncation**: Aligned log-cap boundaries to UTF-8 codepoint floors across native pipe/TTY logs (`main.rs`), Rust spill logs (`spill.rs`), and TypeScript fast-path logs (`fast-path.ts`/`output.ts`), flushing pending trailing bytes cleanly on explicit `close()`.
  - **Windows >260-character `workdir` support (`main.rs`)**: Resolves long Windows `workdir` paths via `GetShortPathNameW` so `CreateProcessW`, PowerShell `$PWD`, and `.NET` `[Environment]::CurrentDirectory` all start inside the exact target directory (while preserving verbatim `\\?\Volume{GUID}\...` paths and failing loudly if 8.3 short names are unavailable).
  - **Defense-in-depth validation & log cleanup**: Added runtime safe-integer checks in `read`, `exec_command`, `write_stdin`, and `terminal_sessions`, and tightened `finishLogs()` to sweep stray `spill-<UUID>.log` files without touching unrelated files.

## [0.1.7] - 2026-12-02

- **Google AI Studio Interactions API migration**: Migrated built-in `"google"` AI Studio chat models from legacy `generateContent` to Google's GA Gemini Interactions API (`POST /v1beta/interactions`, `api: "google-interactions"`, zero runtime dependencies). Enables stateful `previous_interaction_id` continuation across turns and dynamic `tool_search` updates with prefix hashing, concurrent claim locking, automatic one-shot pre-content fallback (`google_interaction_fallback`) when an interaction expires or is unsupported, stateless `store: false` support, URL-safe and standard base64 thought signature replay, strict JSON schema `validated` tool calling, `service_tier`, Deep Research background agents, and structured JSON compaction via `response_format`. Explicit `"google-generative-ai"` models in `models.json` continue delegating to Pi's legacy transport.
- **Zero-surface transparent shell fast-path**: Accelerated common read-only filesystem discovery, disk-usage, and recursive search shell commands inside `exec_command` with zero new model-facing tools, zero prompt changes, and zero startup prompts. Routes supported PowerShell (`Get-ChildItem`/`gci`/`dir`/`ls` with `Where-Object`/`Sort-Object`/`Select-Object`/`Measure-Object`/`Group-Object`/`ForEach-Object` folder-size rollups/`Select-String`), POSIX `find` (including `-prune`), `du`, recursive `grep`/`egrep`/`fgrep`, Windows `dir /s /b` and `where /r`, `fd`, `rg --files`, and simple `rg` pipelines to a lazy Rust helper (`--fs-bridge`) with pure-TypeScript PowerShell table/list/match formatting and strict silent fallback to the real shell on any unrecognized or side-effecting syntax.
- **Dual native filesystem backends**: Runs zero-config parallel `NtQueryDirectoryFile` (Windows) and POSIX directory scanning with warm trigram indexing by default, and silently upgrades to the optional strictly read-only Windows NTFS `$MFT` + USN Journal service (`pi-prime-fs-svc`) when active, managed via `/terminal fs [status|install|uninstall]`. Set `PI_PRIME_FAST_PATH=0` to disable shell fast-path routing.

## [0.1.6] - 2026-12-01

- **Lean Compaction & Constraint Memory**: Added a configurable `session_before_compact` hook (`src/compact.ts`, `src/constraint-memory.ts`) that produces compact ≤6,000-character working-state handoffs with a single automatic tighten pass, 240 KiB input-budget packing, 16 KiB head/tail tool-receipt excerpts, `context_edit`-aware citation and file-inventory tracking, bounded exponential retries (without retrying auth errors), unused-usage accounting, and graceful fallback to Pi's native compactor.
- **Multi-provider structured output & optional dedicated compactor**: Defaults to the active session model at `medium` thinking (clamped to model capabilities) while preserving Pi's built-in compaction thresholds. Optionally configured via `~/.pi/agent/pi-prime-compact.json` (or `PI_PRIME_COMPACT_CONFIG`) with dedicated `provider`/`model` (recommended: `openai/gpt-6.2-sol` + `medium`), `serviceTier`, `openRouterRouting`, or `"enabled": false`, adapting strict JSON Schema wire formats across OpenAI Responses (`text.format`), Chat Completions (`response_format`), Google (`config.responseJsonSchema`), and fenced-JSON fallback.
- **Branch-scoped instruction recall**: Extended `session_recall` with `{constraints: true, offset?}` for UTF-16-safe paginated reads of saved user instructions across compactions and native fallbacks.

## [0.1.5] - 2026-11-30

- **Clean extension display label**: Added a root `index.ts` re-export and updated `pi.extensions` to `["./index.ts"]` so Pi's startup header lists `pi-prime` instead of `pi-prime:src`.
- **Terminal `close()` exit-event race fix**: Keep explicitly terminated sessions marked as closed (`exitCode = null`) even when a killed child's exit event arrives ahead of the native `close` reply.
- **Faster CI and test suite**: Added `node_modules` and Cargo dependency caching in CI/Release workflows and split the monolithic terminal test suite into four parallel test files with concurrent shell cases.

## [0.1.4] - 2026-11-30

- **Large `exec_command` script support**: Automatically spill oversized commands (above 8 KiB on Windows / 64 KiB on Unix) to per-session script files inside the terminal artifact directory (bypassing Win32's 32 KiB `CreateProcessW` limit and Unix `MAX_ARG_STRLEN`), preserving PowerShell `-Command` exit-code parity and cleaning up temporary scripts on exit, close, spawn failure, and bridge shutdown.
- **Bounded native launch & bridge errors**: Truncate long command previews and strip trailing NULs / `Some(...)` Debug wrappers in Windows ConPTY `CreateProcessW` errors, and cap all native bridge error replies at 2,048 Unicode characters.
- **TTY stdin backpressure visibility**: Track `pending_stdin_bytes` in the native PTY writer across chunked writes, suppress premature TTY quiet-settle while input is still draining, and surface optional `stdin_pending_bytes` in `TerminalOutput`, tool status lines, and TUI cards.
- **Corrupt image diagnostics in `read`**: Distinguish undecodable/truncated small images from inline size-limit failures instead of misreporting them as resize-limit omissions.
- **Codemode & artifact hardening**: Explicitly reject unsupported `store("__proto__", ...)` keys in `codemode` rather than letting upstream serialization silently drop them across turns, include `terminal_sessions({action:"close", ...})` recovery guidance on cancelled terminal waits, and enforce a 256 MiB total-size cap (evicting oldest inactive directories) in `src/artifacts.ts`.

## [0.1.3] - 2026-11-30

- **Terminal bridge isolation**: Reject unpaired UTF-16 surrogates in `exec_command` (`cmd`, `cwd`) and `write_stdin` (`chars`) before sending JSON to the native helper, and make the Rust bridge report malformed stdin requests per-request without terminating unrelated live sessions.
- **Long-line truncation & ECMA-48 CSI stripping**: Keep visible fragments when line-boundary alignment would otherwise empty a truncated head or tail in both terminal output and `codemode`; strip all ECMA-48 CSI sequences (such as ConPTY erase-character `\x1b[<n>X`) before `stripVTControlCharacters`.
- **UTF-8 BOM editing**: Allow `edit` `oldText` copied verbatim from `read` (starting with `\uFEFF`) to match anchored at byte 0 of BOM files while preserving the BOM on disk.
- **Ergonomics**: Normalize `exec_command` `workdir` with `resolveFilePath` (`~/...`, `/c/...`, `/mnt/c/...`, `@...`), reconcile evicted/exited sessions in `codemode` nested outcomes after `terminal_sessions` snapshots, scope `searchTools(..., { namespace })` missing-tool warnings to the namespace, and omit the read-file hint on `EISDIR` write errors.

## [0.1.2] - 2026-11-30

- **Terminal progress redraw folding**: Fold bare `\r` carriage-return redraws in pipe mode (both native Rust capture buffer and TypeScript `OutputBuffer`) before applying head/tail truncation budgets, while preserving split CRLF across chunks, pending trailing `\r` output, ConPTY/VT row moves, raw `original_token_count`, and full raw session logs.
- **Terminal child environment**: Inject `PAGER=cat` and `GIT_PAGER=cat` into terminal subprocesses so commands like `git log` do not hang on interactive pagers in TTY mode, and default `PYTHONUTF8=1` on Windows (respecting explicit overrides).
- **Codemode documentation**: Explicitly document in the `codemode` tool description that `describeTool(name)` throws when a tool is unavailable.

## [0.1.1] - 2026-11-30

- **Pi 1.7.0 compatibility (`1.5.x–1.7.x`)**:
  - Updated terminal TUI renderers (`Heading`, `Preview`) for Pi 1.6.0's `readonly string[]` `Component.render()` contract and added width caching to `Heading` for fullscreen scroll reuse.
  - Synced Pi 1.6.0's streaming `read` abort fix so cancelling during stream creation no longer emits an uncaught `AbortError`, and verified pass-through of Pi 1.6.0's `details.imageUnsupportedByModel` on non-vision models.
  - Updated `@earendil-works/pi-coding-agent` devDependency to `1.7.0` and added Simplified Chinese documentation (`README.zh-CN.md`).

## [0.1.0] - 2026-11-20

Initial public release of `pi-prime` (π').

- Install the release with `pi install git:github.com/l1ngzi/pi-prime@v0.1.0` on Node.js `>=22.19.0`. Tagged checkouts and release tarballs can download SHA-256-verified binaries. Untagged revisions and modified native sources build locally with Cargo. Run `pi install .` inside a local checkout. For npm, pnpm or Bun installations that skip dependency scripts, run `node <package-dir>/scripts/install-native.mjs`.
- **Native Terminal** (`exec_command`, `write_stdin`, `terminal_sessions`, `/terminal`) supports Windows ConPTY and Job Objects with PowerShell 7, and Unix PTYs and process groups with Bash. Both Windows release binaries use the static CRT. Interactive sessions survive `/reload`, support Ctrl+C, and preserve final output across zero-wait polls. If the helper or shell is missing, Pi keeps its built-in shell tools available.
- Terminal responses default to an 8,000-token head/tail budget. Session logs retain up to 16 MiB. `PI_PRIME_ARTIFACTS_DIR` controls terminal logs and codemode nested-call recovery reports, with a per-user default on Unix. Pi manages ordinary codemode output spills separately.
- **Strict File Tools (`read`, `edit`, `write`)**: Lossless UTF-8 enforcement, binary/UTF-16 guards, exact-match editing that preserves line endings and BOMs, Windows path validation, and `autoResizeImages` support.
- **Adaptive Code Mode & Tool Search**: Seamless drop-in replacement for Pi's built-in `codemode` and `tool_search`, switching GPT models to `codemode: only` and other models to native direct tools + `codemode: on`, with line-mapped QuickJS diagnostics, nested call outcome recovery, and compact TUI terminal cards.
- **Post-Compaction Session Recall (`session_recall`)**: Auto-activates after Pi's built-in compaction for BM25 branch search and paginated exact entry retrieval while respecting branch context edits.
- **Execution Resource Awareness**: Reports cgroup-aware CPU parallelism and memory constraints to the model.
- **OpenRouter Compatibility**: Enables Anthropic inline tool definitions on OpenRouter Claude routes, handles temporary 402 reservation backoffs, and protects Gemini tool receipts from JSON-inference mangling.
- **TUI Polish**: Favorites, drag-reorder, and per-model thinking-level persistence in `/model` (`Ctrl+L`, `Ctrl+S`), plus a live/final `tok/s` status indicator.
