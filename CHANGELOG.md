# Changelog

## [0.1.39] - 2026-12-26

- **Pi 1.11–1.12 compatibility** — Require `@earendil-works/pi-coding-agent` `^1.11.0`, keep leading `@` and Unicode-space paths intact in `read` image results, advertise `chatApis` and handle versionless Gemini 3+/4+ models (`gemini-helium`, `gemini-flash-latest`) in Google Interactions, dispose temporary model catalogs, route unloaded deferred tools in `directCallError` to both `tool_search` and `codemode`, and default `POWERSHELL_TELEMETRY_OPTOUT=1` on Windows.
- **Terminal output buffering & ANSI rendering** — Decode split CSI/OSC sequences across chunks and preserve OSC state across native mid-stream truncation (including multiline OSC 52 and CSI-aborted titles), strip ConPTY blank screen fills without burning output budget, apply inline ANSI edits and erasures in linear time, and use reusable head/tail buffers so dense CR progress updates never stall cancellation or the event loop.
- **Terminal contention, input safety & Code Mode receipts** — Report structured `read_in_progress`, `input_sent`, and `preempted` states on busy waits, early yields, and post-exit writes; honor `interrupt: false` vetoes and reject mixed `Ctrl+C` payloads; keep `max_output_tokens: 0` TTY prompts settling promptly without tripping on standalone BEL; retain a 64 KiB rolling tail in capped logs and flush pending per-pipe UTF-8 tails on close; and preserve busy and unsent-input outcomes in Code Mode receipts and terminal cards.
- **Exact `read(forEdit)` & Windows TTY fixes** — Enforce exact paths atomically in `read(forEdit)` with no alias fallback, restore detached-host Windows TTY `Ctrl+C` isolation, and fix standalone `\n` submission after `\r` on Windows TTYs.

## [0.1.38] - 2026-12-18

- Install the native terminal through npm platform selection. Windows, Linux and macOS on x64 and ARM64 receive one matching helper even when npm blocks install scripts.
- Remove the published package's `postinstall` hook. Loading Pi requires no download or extraction. Users who omit optional dependencies keep the built-in shell and can still install the helper manually.
- Test a clean Pi installation against the packed extension and native helper with install scripts disabled.
- Refresh all filesystem charts and tables with 0.1.38 results from the same VS Code revision on all three systems.

## [0.1.37] - 2026-12-18

- **Breaking change** — Remove the `/review` command and the `review` tool. Ask the main agent for an independent review in chat. Change `-review` to `-spawn_agent` in tool settings if you previously disabled reviews.
- Run the reviewer through a sequential `spawn_agent` call in a disposable Git copy. Pi queues new messages during the review. The main agent receives the report after the workspace is rechecked.
- Show recent actions, including nested Code Mode calls, in a live Reviewer card. Expand it for a scrollable 12-line view, then read the report in place. Keep the original assignment searchable after compaction.
- Restore the compact pi-prime startup label. Render multiline Code Mode read batches as expandable text and fold completed scripts with their results.
- Preserve PowerShell search line numbers and line endings, match macOS disk usage formatting, and use SIMD Base64 on supported CPUs while retaining Rust 1.92 source builds.
- Validate tool IDs, completed execution, and workload output in the cross-harness benchmark. Retain raw measurements and exclude invalid groups from medians and speedups.
- Refresh the [filesystem benchmarks](https://github.com/l1ngzi/pi-prime/blob/v0.1.37/docs/filesystem-benchmark.md) with 21 CLI workloads and 26 shell comparisons on the same VS Code revision.

## [0.1.36] - 2026-12-18

- Publish the verified ESM tarball from a local path. Run npm's publish dry run before creating the GitHub release. This is the first npm release containing the changes in 0.1.35.

## [0.1.35] - 2026-12-18 (GitHub only)

- Treat a leading `@` literally in file tools and terminal working directories. Editing `@types/global.d.ts` can no longer modify `types/global.d.ts` by mistake.
- Recover interrupted file scripts in saved Pi sessions. Verify written bytes before resuming read-only checks, never repeat writes, and pause on ambiguous file state.
- Use V8 diagnostics to locate syntax errors in Code Mode while keeping execution in QuickJS.
- Ship the extension as a single ESM bundle with the native installer and Rust source fallback. Test the packed artifact through Pi before publication.
- Skip impossible matches in large text files during indexed, case-sensitive literal searches. Limit the extra filter data to 8 MiB per process within the shared index budget.
- Use TypeScript 7.1.2, Rust 1.100.1 and Node 26 in CI. Keep Node 22.19.0 as the minimum supported runtime.

## [0.1.34] - 2026-12-18

- Accelerate ripgrep searches and file listings with `-t`, `-T`, mixed include and exclude globs, and multiple path globs. File types come from the installed `rg`. Repeated type-filtered searches can use the workspace content index.
- Honor explicit Git inclusions for hidden paths and preserve ripgrep's precedence between globs, Git rules and file types in both directory walks and indexed searches.
- Run Windows filesystem fast paths with the current user's permissions. Removed the volume index, system service, administrator prompts and service management commands. Parallel directory traversal and workspace content indexing remain available.
- If an older version installed the Windows service, run `/terminal fs uninstall` in that version before updating. The update leaves existing Windows services untouched.

## [0.1.33] - 2026-12-17

- Rename `write_stdin` to `terminal_io`. Update explicit tool lists and Code Mode calls such as `tools.write_stdin(...)` to use the new name. The arguments are unchanged. The old name is no longer registered.
- Keep a service running after Pi exits with `exec_command({ cmd: "npm run dev", detach: true })`. The result includes a PID and a live log path. Check readiness separately. On the next interactive startup, Pi flags processes left by closed sessions. Use `/terminal detached` to review them and confirm before stopping one.
- Keep failures, restarts and status changes visible when Smart Fold condenses test reports and polling output. Avoid counting interleaved stderr as passing Node.js tests.
- Match `rg -S` on escaped literals and character classes, correct `grep` and `find` glob handling, and preserve line endings in direct command output and pipelines.
- Preserve mixed LF and CRLF endings in `edit` when a replacement keeps the same number of line breaks.
- Carry saved instructions in full when `session_recall` is unavailable. Ask the compaction model to retire expired or spent permissions and flag uncertain use for verification.
- Clarify when Code Mode should return control to the model and how independent reviewers should check a finding against the baseline.

## [0.1.32] - 2026-12-16

- Match the system `grep` on macOS when a recursive search targets a single file. Preserve the filename prefix by default and honor `-h` and `-H`.
- Match `fd -a` when search roots contain links. Resolve symlinks on Linux and macOS and preserve Windows junction names during short path expansion.
- Compare generated commands with installed tools on Windows, Linux, and macOS in CI. Manual CI runs exercise a wider range of flag combinations.

## [0.1.31] - 2026-12-15

- Fix missed files in accelerated searches. `fd -e test.ts` now matches compound extensions, directory exclusions stay scoped to the requested path, and hidden searches can include Git metadata.
- Match ripgrep's flag precedence and context markers. Let the installed tool handle binary data that appears after the initial scan and ambiguous fd patterns.
- Preserve PowerShell file identities, fractional comparisons, grouping order and Select-String context. Hand provider-specific path expansion and ambiguous sort selections to PowerShell.
- Keep terminal output, exit codes and working directories intact across Windows terminal updates, cancellation and shutdown. Respect shell redirects, recursive paths and find pruning.
- Coordinate file reads with pending writes. Check edit uniqueness across the UTF-8 BOM boundary and keep retries within the selected file and span.
- Preserve Code Mode cancellation receipts and job progress, finish reviewer cleanup on shutdown, and honor provider routing, replay and retry settings.

## [0.1.30] - 2026-12-15

- Replace a long block with `edit` by giving its exact opening in `oldText` and its closing in `through`. Both are included. The whole block must have been read and still match the file.
- Correct a failed batch with `edit.retry`. Send the retry ID and the corrected fields for the failed item. Pi checks the entire batch again before writing.
- Show nearby source lines when a build, type check or test fails. Terminal results can include up to three excerpts totaling 4 KiB. Code Mode exposes them in `source_context` and keeps the original output and exit code intact.

## [0.1.29] - 2026-12-14

- Improve `session_recall` after compaction. Search can show a requirement and its examples together, mark the skipped ranges and keep a matching heading beside a distant detail.
- Filter tool results by `toolName` and `isError`, including recorded nested calls. Keep earlier lookup results and stale pagination hints from sending searches back through the same pages.
- Add optional handoff citations. Set `"experiment": "references"` in the compaction config to let the model link to original messages and Markdown sections. Open a citation like `[@3]` with `session_recall({ref: 3})`.
- Clarify when `edit` needs `atLine`. Keep the original line number for a whole `read(forEdit)` block and omit it for a unique excerpt.

## [0.1.28] - 2026-12-13

- Make failed `/review` commands exit nonzero in print and JSON modes without replaying an old answer. Interactive reviews now accept `/review cancel` and Esc while running. The `review` tool honors `-review` in tool selections.
- Respect global MCP exposure patterns and provider authentication. Route virtual reviewers through Pi and inherit its transport, timeout and retry settings.
- Preserve `git add -N`, file and directory replacements and empty submodule placeholders. Recheck named Git refs before handoff and include snapshot IDs for other refs that moved.
- Refuse Git-visible session files before inference. Let reviewers read their own truncated tool output while keeping other sessions' logs out of reach of `read`.

## [0.1.27] - 2026-12-13

- Add `/review` and the `review` tool. A separate reviewer can test changes in a disposable Git copy and report file locations for the main agent to verify. Saved reviews have their own transcripts and long reviews compact automatically.
- The reviewer inherits the current model and thinking level by default. Set `PI_PRIME_REVIEW_MODEL` for both entry points or use `/review --model=provider/model:level` once. MCP is off unless you select global servers or tools with `PI_PRIME_REVIEW_MCP`.
- Prepare the review copy alongside the first model request unless a local MCP server needs the checkout at startup. Verify the copy before any reviewer tool runs.

## [0.1.26] - 2026-12-12

- Target Pi 1.10.0. pi-prime supports only the latest stable Pi and uses its native streaming path for text reads.
- Codemode can call tools that finish connecting after a script starts. `api()` and exact-name lists in `searchTools()` can discover them in the same script without waiting for unrelated MCP servers.

## [0.1.25] - 2026-12-12

- Ambiguous `edit` calls now suggest up to five complete `{ atLine, oldText }` blocks in the error message. Each adds at most two lines of context per side and checks all matches, including those outside the preview. The failed batch leaves the file untouched.
- `read` accepts `forEdit: true` to return `{ atLine, oldText }` for use in `edit` on the same path. It reads the literal filename, keeps source whitespace and skips paging notices. Empty files, images, invalid text and truncated selections fail instead of producing a partial replacement.
- Optional `edits[].atLine` matches one or more complete lines at a 1-based position in the original file. Include indentation. The final newline is optional. A mismatch reports the first differing line and cancels the whole batch. Replacements with the same number of line breaks preserve each original line ending. Without `atLine`, `oldText` still needs a unique exact match.
- `read`, `edit`, and `write` distinguish Unicode spaces from ordinary spaces in filenames. Only ordinary reads try Pi's pasted-path aliases when the literal name is missing.
- Limited and truncated `read` results now remove the entire final CRLF at a window boundary. Copying the last line into `edit` preserves the file's original line ending.
- Accelerated `rg` searches now match `$`, `\r$`, and `-x` like default ripgrep on CRLF files and preserve context separators across explicit targets.
- Explicit searches of directories excluded by ignore rules now run the original command, including after the workspace index warms up.
- Accelerated PowerShell directory listings use the language resources available in the selected installation and keep the user's date and number formatting.

## [0.1.24] - 2026-12-12

- **Full-repo Rust & TypeScript pruning and readability refactor (`src/`, `src/terminal/native/src/`, `tsconfig.json`)**:
  - Removed dead legacy native `fs` bridge operations (`ls`, `find`, `grep`, `Pattern`), the unused `--du` CLI mode, unused `WorkspaceManager` paths, and the unused `winapi` `jobapi` feature.
  - Deduplicated Windows directory walking (`fs/tree/win_pool.rs`), bounded UTF-8 log retention (`BoundedUtf8Log`), path formatting, `ControlFlow` early exits, and service RPC helpers; enabled `"noUnusedLocals": true` in `tsconfig.json`, pruned unused imports and pre-Pi-1.9.1 shims, extracted focused submodules (`utils.ts`, `codemode/loadout.ts`, `google-interactions/reconcile.ts`, `terminal/mft-service.ts`, `terminal/shell-plan-posix.ts`, `terminal/shell-pwsh-render.ts`), unified `smart-fold` command classification onto `shell-lexer::tokenizeForInspection`, and expanded dense control flow and test fixtures for readability.
- **Task-scoped `read` guidance (`src/read.ts`)**:
  - Added `promptGuidelines` guiding models to use focused `offset`/`limit` ranges for known locations in large files, read without `offset`/`limit` (continuing from the reported offset if truncated) when refactoring or understanding overall module flow, and batch independent file reads in the same turn.
- **Concurrency, hydration, shell-inspection, and UX hardening**:
  - **Native Windows FS (`win_pool.rs`, `walk_windows_*.rs`, `win_service`, `platform/windows.rs`)**: hardened `WinWalkPool` cancellation, drain, and early-stop completion; restored `win_service` `stats` RPC compatibility; zeroed Windows directory `logical_size` and `allocated_size` in Win32 `entry_info` and `NtQueryDirectoryFile` so Win32 fallback matches NTFS `$MFT` on non-resident directories.
  - **Google Interactions (`stream-state.ts`, `reconcile.ts`)**: upgraded streamed tool arguments missing required parameters during hydration while preventing lagging incomplete snapshots from downgrading already-complete arguments; switched anonymous tool matching in `planToolMatches` to maximum bipartite matching so greedy index matches never starve sibling calls; tracked `maxMatchedContentStepIndex` across matched thoughts, text, and tool calls so unmatched earlier paragraphs are never appended out of order.
  - **Codemode (`codemode/index.ts`)**: cleaned up waiters and `activeCollectors` when an initial `onUpdate` throws synchronously on background wait, and isolated both synchronous throws and rejected async Promises from detached waiters' `onUpdate` callbacks.
  - **Terminal lexer & smart-fold (`shell-lexer.ts`, `shell-plan-posix.ts`, `smart-fold.ts`)**: hardened POSIX line-continuation handling (including failing closed on double-quoted `\\\n`), preserved literal `~/...` in `fd --search-path=~/...` (matching Bash and PowerShell), rejected PowerShell-only lexical characters (`#`, `'`, `` ` ``) and control flow inside `cmd /c`, parsed `git` and `gh` value-taking global flags before checking reader subcommands, and tightened PowerShell assignment/launcher classification.
  - **Model selector & npm README (`model-selector.ts`, `README.md`, `docs/README.zh-CN.md`)**: warned and degraded read-only on invalid `pi-prime-models.json` instead of blocking `/model`, and moved the Chinese README to `docs/README.zh-CN.md` so npm deterministically publishes the English `README.md`.

## [0.1.23] - 2026-12-11

- **Producer-gated smart folding for polling and test-runner terminal outputs (`src/terminal/smart-fold.ts`, `src/terminal/runtime.ts`, `src/terminal/index.ts`)**:
  - Kept the default 8,000-token output budget unchanged while intelligently folding noisy model-facing terminal output only when the command matches a known polling/status-watch command (`gh pr checks --watch`, `kubectl -w`/`--watch`/`--watch-only`, `watch`, shell `while`/`for` + `sleep` loops) or test runner (`node`/`tsx --test`, `npm`/`pnpm`/`yarn`/`bun test`, `cargo test`/`nextest`, `pytest`, `go test`, `jest`/`vitest`, `ctest`, `dotnet test`, `mvn`/`gradle test`), failing closed whenever any shell segment invokes a file reader or search tool (`cat`, `rg`, `grep`, `Get-Content`, `Select-String`, etc.).
  - Preserves state transitions, error/failure diagnostics, Rust `failures:` / `---- ... stdout ----` / `thread '...' panicked at` blocks, TAP `not ok` YAML diagnostics, and summary lines while keeping raw `TerminalOutput` / `codemode` structured fields untouched, recovering full single-batch logs up to 2 MiB from disk before closing (gated on `!session.logTruncated` and `deliveredBytes === 0` for test output), retaining `full_output_path` whenever folded, and storing the display side-channel on `globalThis[Symbol.for("pi-prime.terminal.modelDisplays")]` so `/reload` preserves folded rendering.
- **Line-range hints on `edit` misses and consistent `read` window footers (`src/edit.ts`, `src/read.ts`)**:
  - Kept `edit` strictly exact-match while reporting exact line numbers (first 5 + count, capped at `1000+`) on duplicate matches and a bounded 2-tier closest-match line-range hint (`use read with offset=..., limit=...`) on `No exact match` (skipping bare-CR files and bounding line/token scan budgets).
  - Appended consistent `[Showing lines X-Y of Z]` / `(end of file)` footers to model-facing `read` `content[0].text` while leaving `structuredContent` untouched for `codemode`.
- **Codebase modularization, Pi `^1.9.1` target & Windows `$MFT` compatibility (`src/`, `src/terminal/native/src/`, `package.json`)**:
  - Split 12 large TypeScript and Rust files (`google-interactions`, `codemode`, `tui-redaction`, `terminal/fast-path`, Rust `fs/{tree,ntfs_mft,win_service,platform,ops,workspace,shell_grep}`, `main`/`session`) into cohesive submodules and dropped obsolete pre-1.9 Pi and legacy v1 MFT service shims.
  - Upgraded `@earendil-works/pi-coding-agent` target to `^1.9.1` (aligning cross-model resume tests with Pi 1.9.1's `<model>` `system_input` patch), restored `mft_query_pool()` sizing and `PI_PRIME_FS_THREADS` parity, preserved bidirectional `v0.1.22 ↔ v0.1.23` `win_service` probing (`protocol_version: 1` + additive `ops_version: 2` + `supports_ensure`), preserved `?query` module isolation for `wcWidthCache`, and stabilized cross-platform CI timing flakes.

## [0.1.22] - 2026-12-10

- **Pi 1.9.0 runtime & SDK adaptation (`package.json`, `src/codemode.ts`, `src/tool-mode.ts`, `src/model-selector.ts`)**:
  - Upgraded target `@earendil-works/pi-coding-agent` compatibility to `1.9.0` (`1.5.x–1.9.x`) while preserving zero runtime npm dependencies.
  - Adapted `codemode` to Pi 1.9.0's `before_agent_start` `sections.codemode` prompt layout and `api(...)` discovery global: prevented per-execution `before_agent_start` listener leaks in `createIsolatedExecutor`, updated `codemode.md` path extraction for both Pi 1.5–1.8 and 1.9.0+, added `safeGetSettings` fallback for older hosts, tracked per-tool declaration signatures written to `sections.codemode` so mid-run model switches (`non-GPT -> GPT`) or tool updates append only missing/changed hidden direct declarations (and note mid-run removed direct tools) without duplicating unchanged declarations, and gated `api(...)` hints and legacy inline `Nested tools:` routing on host capability.
  - Added Pi 1.9.0 `model.rank` and `model.label` support to `/model` (`src/model-selector.ts`): sorts provider models by custom drag order then `rank`, applies Pi's `rank * 5` fuzzy-search penalty, matches `label` in search, and displays `id [provider] · label` so `[google]` and `[google-ai-ultra]` stay distinguishable before long labels truncate on narrow terminals.
- **Full `google-ai-ultra` OAuth coexistence (`src/google.ts`, `src/google-interactions-api.ts`, `src/compact.ts`)**:
  - Preserved Pi 1.9.0's built-in `getApiProvider("google-interactions")` registration and `google-ai-ultra` OAuth/DPoP `:createPerUserQuota` transport untouched while keeping `pi-prime`'s API-key `"google"` `/interactions` dispatch and prompt caching intact.
  - Isolated `google-ai-ultra` turns out of `turn_end` anchor persistence and `restoreGoogleInteractionHistory` (while preserving custom API-key provider alias persistence), stripped incompatible thought signatures cleanly across `google-ai-ultra` ↔ `google` switches, and omitted paid Cloud Billing `service_tier` injection during `compact.ts` handoffs on `google-ai-ultra`.
- **Non-declarable MCP input schema filtering (`src/tool-discovery.ts`, `src/tool-search.ts`, `src/tool-diagnostics.ts`)**:
  - Added zero-dependency `isDeclarableInputSchema` (matching `/^[a-zA-Z0-9_.-]{1,64}$/` on schema `properties`, traversing schema-map keywords `$defs`/`definitions`/`patternProperties`/`dependentSchemas`/`dependencies`, skipping literal data keywords `const`/`enum`/`default`/`examples`/`example` and `x-*` extensions, and guarding cyclic schemas) so MCP tools with non-declarable parameter names (such as `$vectorSearch`) are never activated via `tool_search` or recommended for direct loading and route cleanly to `codemode` when reachable.

## [0.1.21] - 2026-12-10

- **Bounded `codemode` foreground waits with resumable background handles (`src/codemode.ts`)**:
  - Added a default `12000` ms foreground wait budget (`yield_time_ms`, up to `300000` ms, `0` starts in background) for every `codemode` invocation while keeping `timeout_ms` as the script-wide execution deadline (including worker queue wait time). Scripts running past `yield_time_ms`—such as polling loops around `exec_command` / `write_stdin`—continue in the background and return a `job_id` handle with two-line grammar-compatible wait/cancel directives (`// @options: {"job_id": "...", "yield_time_ms": 12000}\n// wait` and `"cancel": true\n// cancel`).
  - Handled `job_id` wait and cancel directly on the host with zero QuickJS worker consumption so `mode: "only"` sessions can always collect or cancel background scripts even when all workers are busy.
  - Added synchronous atomic worker slot reservation across foreground and background scripts with 1-for-1 FIFO wakeup, branch/session epoch isolation (`session_start` / `session_tree` / `session_shutdown`) that wakes suspended waiters immediately and hides prior-branch previews from new-branch busy notices, deferred per-job `store()` commits flushed only on successful collection, once-only delivery of late unawaited or evicted nested-tool `usage`, active-collector eviction protection, and removable waiter sets so repeated timed-out polls do not retain `AbortSignal` instances.
- **Cross-tool non-blocking I/O and lock-budget guards (`src/terminal/runtime.ts`, `src/terminal/index.ts`, `src/terminal/fast-path.ts`, `src/file-contract.ts`, `src/read.ts`, `src/write.ts`, `src/edit.ts`)**:
  - Acquired the initial session lock in `TerminalRuntime.exec()` before publishing `session_id` through `update()`, enforced monotonic lock-wait deadlines and post-handoff/post-`update()` deadline re-checks in `TerminalRuntime.write()`, and added abort propagation to `waitReady()` and `terminal_sessions` close.
  - Changed Windows fast-path `noMatchMessage` caching to store only resolved diagnostic strings so concurrent callers keep independent `AbortSignal`s and timeouts.
  - Hardened `read`, `write`, and `edit` against blocking special files and devices: POSIX opens with `O_NONBLOCK | O_NOCTTY` (without pre-`fstat` `O_TRUNC`) and validates the open descriptor via `fstat`, re-checks `AbortSignal` before truncation, and propagates `close()` flush errors; Windows `parseWindowsPath()` rejects device namespaces (`\\.\`, `\\?\pipe`, `\\?\mailslot`, `\\?\GLOBALROOT`, `\\?\Device`) and UNC pipe/mailslot/`IPC$` shares while allowing valid DNS hostnames (such as `\\aux.example.test\docs\notes.txt`) and `CONIN$.log`/`CONOUT$.log`; `edit` verifies `(dev, ino, size, mtimeNs)` on the open write handle before truncating so external atomic saves are never overwritten; and `read` walks PNG chunks past the 4100-byte sniff buffer (and past 1024 chunks, failing closed at the cap) so valid APNGs with large metadata are not misclassified as static PNGs.
- **Brotli-compressed GitHub Release binaries (`.github/workflows/release.yml`, `scripts/install-native.mjs`)**:
  - Compressed all 6 platform native helper binaries with Brotli quality 11 (`*.br`, cutting download payload by ~73%, from ~5.72 MiB to ~1.52 MiB on Windows x64) with round-trip verification during CI build.
  - Updated `install-native.mjs` to prefer `<asset>.br` from `SHA256SUMS.txt` (falling back to raw `<asset>` for custom mirrors), request `Accept-Encoding: identity`, verify SHA-256 strictly before decompressing with a `32 MiB` `maxOutputLength` cap, and fail closed without falling back to Cargo on tampered, corrupt, empty, or oversized payloads.
- **README & public benchmark presentation (`README.md`, `README.zh-CN.md`, `docs/assets/`)**:
  - Refreshed the English and Chinese READMEs with Swiss editorial visual cover art, Light/Dark 2× Retina Frontier Harness Pareto and 3-OS public CI comparison charts, and a concise 6-layer overview using absolute raw GitHub URLs for GitHub, npm, and pi.dev rendering.

## [0.1.20] - 2026-12-09

- **Compact delta-varint `TrigramIndex` with exact capacity accounting (`src/terminal/native/src/fs/trigram.rs`)**:
  - Replaced `BTreeMap<u32, Vec<u32>>` plus the duplicate per-document reverse `docs` map with a `HashMap` using a zero-dependency deterministic `u32` hasher, 15-byte inline postings promoting to LEB128 delta-varint byte buffers, and monotonic internal slot indirection (`ext_to_slot`, `slot_to_ext`, `slot_grams`, and `slot_live` bitmap), cutting warm trigram memory footprint drastically so large repositories stay comfortably inside the 192 MiB shared budget instead of overflowing into `unindexed_text_docs`.
  - Replaced element-count memory estimates with `O(1)` container-capacity accounting (`accounted_bytes()`) tracking monotonic hashbrown bucket arrays, posting heap capacity, and slot buffers (resetting all containers to zero capacity when empty, shrinking tables on compaction, and reserving worst-case tombstone rehash growth so `shared_bytes` never exceeds budget), and gated budget-pressure compaction on `>= 25%` dead posting entries to prevent `O(N^2)` rebuild thrashing under tight budgets while removing the `O(N)` per-document debug scan.
- **Batched `WorkspaceIndex`, incremental directory leaf refresh, and non-blocking warm queries (`src/terminal/native/src/fs/workspace.rs`, `src/terminal/native/src/fs/mod.rs`, `src/terminal/native/src/fs/ops.rs`, `src/terminal/native/src/fs/shell_grep.rs`)**:
  - Parallelized `WorkspaceIndex::build_dir` trigram extraction in 64-file batches outside the `tree` lock and raised default `index_pool_threads` to `cpus.div_ceil(2).clamp(1, 6)` so warm indexing uses 2 workers on 3-vCPU macOS hosts without starving foreground queries.
  - Added `WorkspaceIndex::refresh_dir` to apply leaf file creates, edits, and deletes in-place on directory-level watcher events (macOS `FSEvents` / Windows `ReadDirectoryChangesW`) without dropping `Phase::Ready` into full workspace reconciliation, while failing closed to full reconcile + watcher reattach whenever ignore rules, `.git` boundaries, root directory `file_id`, or any child subdirectory's `file_id`, `stamp`, or path casing changes.
  - Moved directory enumeration (`scan_dir_cancellable`) and document reads outside both `ws.state` and `ws.tree` locks in `ready_guard` and `notify_write`, checking cancellation per entry and requeuing interrupted paths while letting concurrent warm `shell_grep` queries fall straight through to non-blocking `FusedGrep` (`warm_candidates_or_start`).
  - Cached `is_hidden` on `SearchEntry` for in-memory ancestor hidden checks inside `Tree::select` (eliminating per-candidate Windows `GetFileAttributesExW` syscalls), enlarged unbounded `scan_bounded_batches` chunks to `(threads * 32).max(128)`, and fixed `FusedGrep::record_hit` so `files_with_matches` and `files_without_match` preserve exact `matched_files`/`total_matches` totals without empty-row hits consuming `limit` slots.
- **Unix `d_type` / relative `fstatat` streaming directory scanner (`src/terminal/native/src/fs/platform.rs`)**:
  - Replaced Unix `fs::read_dir` + full-path `fs::symlink_metadata` with RAII `open(O_RDONLY | O_DIRECTORY | O_CLOEXEC)` + `fdopendir` + `readdir` + relative `fstatat(dirfd, ...)` (`UnixDirReader`), skipping per-entry `stat` syscalls completely for `d_type`-typed entries in `FusedGrep` and metadata-free tree queries (`omit_metadata: true`).
- **Cross-platform unordered and exact pre-order DFS traversal early-stop (`src/terminal/native/src/fs/tree.rs`, `src/terminal/native/src/fs/ntfs_mft.rs`, `src/terminal/fs-types.ts`, `src/terminal/fast-path.ts`)**:
  - Extended `early_stop` and `omit_metadata` pushdown across Linux, macOS, and Windows for `rg --files | head`, `fd | head`, `fd --max-results`, and `find | head` (including multi-target budgets and spill queries with `limit`/`skip`), using streaming `UnixDirReader` on POSIX and checking `visit_err`/`scan_res` errors before early-stop completion on Windows parallel walks (`FastWalkState::fail` no longer drops in-flight errors after `finish_early`, and `finish_early` checks the shared queue when setting `early_stopped`).
  - Added exact iterative pre-order DFS early-stop (`walk_traversal_early_stop`, streaming active leaf directories at any depth with a 64-stream fd cap and seamless parallel spillover past 256 directories) so `find | head` halts immediately with bit-identical ordering to a full traversal sort.
- **Node 22/24 native strip-types compatibility (`src/google-interactions-api.ts`, `src/terminal/output.ts`, `src/terminal/render.ts`)**:
  - Replaced all remaining TypeScript constructor parameter properties in `src/` with standard field declarations and assignments so `src/` modules can be imported directly under Node 22/24 strip-only TypeScript execution.

## [0.1.19] - 2026-12-09

- **Transparent direct external-command execution fast-path (`src/terminal/direct-exec.ts`, `src/terminal/runtime.ts`, `src/terminal/native/src/direct.rs`, `src/terminal/native/src/main.rs`)**:
  - Added a fail-closed cross-platform planner (`planDirectExec`) and native Rust resolver inside `pi-prime-terminal` that spawns simple non-TTY external commands directly—bypassing `pwsh.exe` (~270–350 ms cold startup on Windows) and `bash` while preserving Job Object / process-group containment, background sessions, `Ctrl+C` interrupts, streaming output budgets, and 16 MiB session logs (opt out with `PI_PRIME_FAST_PATH=0`, no new tools or prompt changes).
  - Supports transparent leading `cd`/`Set-Location`/`Push-Location` (rejecting mid-path `..` traversal and verifying directory existence + Unix `X_OK`), leading `$env:NAME=val`/`export`/inline `NAME=val` assignments (with null-prototype env maps and full shell-reserved/read-only/dynamic variable guards), optional Windows `&` call operator, post-program standalone `2>$null` / `2>/dev/null`, and trailing `; exit $LASTEXITCODE` / `; exit $?` (matching PowerShell's non-zero-to-1 exit-code normalization when omitted), while strictly failing closed on shell builtins, PowerShell approved-verb cmdlets/aliases/legacy-quoting executables (`cmd`, `cscript`, `wscript`, `find`, `sqlcmd`, `msiexec`), pipelines, expansions, globs, Unicode whitespace, leading-quote splits, and non-ASCII edge cases.
  - Matched PowerShell 7 and Bash executable resolution semantics inside a bounded 50 ms background probe (`run_bounded_probe`) with `(mtime, len)` cache invalidation: Windows searches `PATH` verbatim per directory (`.ps1` shadow check before `PATHEXT`, exact raw `PATHEXT` and raw `;`-split `PATH`, UNC fail-closed, `AppExecLink`/reparse stop guards, no bare-`cwd` fallback, and PE header validation requiring `IMAGE_SUBSYSTEM_WINDOWS_CUI` console binaries with `FILE_READ_DATA | FILE_EXECUTE` access); Unix enforces `X_OK`, strips inherited `BASH_ENV`, exports `PWD`/`OLDPWD`, fails closed on `EXECIGNORE`/`~` `PATH` entries, and falls back cleanly on loader/exec failures (`ENOEXEC`, missing interpreter, corrupt PE, SxS errors).
  - **Windows UTF-8 console shim elision & zero-pipe in-shim fallback (`main.rs`, `direct.rs`)**:
    - Elides the extra `pi-prime-terminal.exe --utf8-exec` wrapper process for non-TTY pipe spawns when both `GetACP()` and `GetOEMCP()` are already `65001` (UTF-8).
    - On non-UTF-8 Windows locales (such as CP 936/437/932), routes direct execution through `--utf8-direct-exec`, which switches the child's console to CP 65001 first, attempts direct `CreateProcessW` once, and falls back in-process to `pwsh.exe` with the original `cwd`/env/stderr only if `CreateProcessW` fails before starting the target—avoiding bridge-thread waits and double-execution races.

## [0.1.18] - 2026-12-08

- **Model selector `editor.onSubmit` interop fix (`model-selector.ts`)** (#1):
  - Fixed `RangeError: Maximum call stack size exceeded` when co-loaded with extensions that define an accessor property (`get`/`set`) on `editor.onSubmit` (such as `pi-queue-steer-factory`), regardless of extension load order.
  - Preserved plain writable data-property semantics on stock editors while using a temporary configurable accessor for own/prototype accessors (with exact descriptor identity restoration, immutable per-target saved wrappers, live setter forwarding without self-delegation cycles, and flag preservation), and falling back to `submitValue` interception on non-configurable accessors without wrapping `handleInput` in a `Proxy` so `#private` fields and bound `handleInput` methods keep working cleanly.

## [0.1.17] - 2026-12-08

- **Google Interactions API prompt-cache preservation (`google-interactions-api.ts`, `google.ts`)**:
  - Replaced unconditional `collapseSystemMessages()` with a linear 2-pass incremental transcript planner (`planTranscript`) that keeps top-level `tools` and `system_instruction` frozen on supported models so mid-conversation tool discovery and system updates do not invalidate the Gemini 4 implicit prompt cache:
    - **Client-side `tool_search` retrieval** (`gemini-4-carbon`, `gemini-4-neon`, `gemini-4-hydrogen`, `gemini-4-argon`, `gemini-3.8-flash`, `gemini-3.6-flash`): declares `tool_search` as `{"type": "tool_search", "execution": "client", ...}` and injects newly loaded `Function` declarations directly into the unambiguously matched `tool_search` `function_result.result` without mutating top-level `tools`, folding cleanly whenever attribution is ambiguous or a loaded tool is later removed.
    - **Mid-conversation `system_input` steps** (`gemini-4-carbon`, `gemini-4-neon`, `gemini-4-hydrogen`): emits merged text/section updates (`renderSystemMessageUpdate`) and custom-function `added_tools` / `removed_tools` directly before a real `user_input` (never during a `function_result` loop or on Turn 1, and folding whenever an initial top-level tool is re-declared or strict/explicit `tool_choice` applies).
    - **Chain-root baseline tools contract & scoped feature fallback**: binds the baseline top-level `tools` digest (`toolsHash` / `toolsStable` / `statefulTools`) into continuations so incremental tool changes only continue chains with a verified matching root tool list, hashes prefixes in a single streaming pass with `crypto.Hash.copy()`, and falls back per-feature on explicit pre-creation HTTP 400 rejections scoped to `(provider, api, origin, model)` without poisoning subsequent requests on parameter/schema errors.
  - **Branch-safe continuation persistence across `/resume` and process restarts (`google.ts`, `google-interactions-api.ts`)**:
    - Persists secret-free continuation anchors (`pi-prime:google-interaction` custom entries carrying `interactionId`, `prefixStepCount`, SHA-256 `prefixHash`/`toolsHash`/`originHash`/`responseFingerprint`, and `messageEntryId`) via Pi's `turn_end` boundary hook using an `O(1)` leaf-to-parent branch check.
    - Restores matching continuation anchors and `originHash` on `session_start`, `session_tree`, `session_compact`, and first `before_agent_start` (including `/tree` directly onto an assistant or intermediate `toolResult` node, forked sibling branches, and assistant messages retained across compaction via `firstKeptEntryId`), while verifying every entry against `buildSessionProjection()` and `prefixHash` so `context_edit`, credential/endpoint changes, or server expiry fail closed cleanly.
  - **Hardened `GET /interactions/{id}` snapshot echo matching (`google-interactions-api.ts`)**:
    - Validates full trailing turn input groups (`system_input` text/`added_tools`/`removed_tools`, `user_input` text/images, and parallel `function_result` text/images/`Function` declarations) and prevents cumulative multi-turn `GET` snapshots whose first step repeats the current prompt from leaking earlier turns into hydration output.

## [0.1.16] - 2026-12-05

- **Fast ordered Windows traversal & `$MFT` early-stop (`fs/tree.rs`, `fs/ntfs_mft.rs`, `fs/platform.rs`, `fs-types.ts`)**:
  - Added `walk_windows_ordered` for `powershell_order` tree queries using relative `NtOpenFile` handles, streaming directory scans with atomic per-directory commits, filter-before-sort (avoiding `ps_sort_key` ICU calls for non-matching or singleton entries), exact GCI-order inline early-stop (`early_stop: true` for `Select-Object -First N`), and parallel branch-and-bound pruning under `-ErrorAction SilentlyContinue`, marking `early_stopped: true` on `TreeQueryResult` whenever traversal stops before scanning the full tree.
  - Added an equivalent single-threaded (caller-ACL-preserving) filter-before-sort and exact early-stop DFS branch to `$MFT` `query_tree`, wired cancellation checks across sorting, committing, and subdir-push loops, and restricted `Query::finish` to `#[cfg(test)]` so all production paths propagate caller `cancel` flags through `finish_with_cancel`.
- **Expanded PowerShell fast-path syntax & strict `.NET` parity guards (`shell-lexer.ts`, `shell-plan.ts`, `shell-predicates.ts`, `shell-stages.ts`, `shell-render.ts`, `fast-path.ts`)**:
  - Added support for multiline pipeline/scriptblock continuations, token-boundary PowerShell backtick continuations (`` `\r?\n ``), full PowerShell 7 cmdlet parameter prefix and alias disambiguation (`resolvePsParam`), `Where-Object` `-FilterScript`/`-Property`/`-Value`, `BaseName` predicate pushdown, `Out-String -Width N` (deferring narrow tables and wrapped headings/matches cleanly), and lazy multi-target `-First N` budgets.
  - Hardened fail-closed `.NET` parity across Rust and TypeScript: preserved UTF-8 regex compilation for `.`, `.*`, and `[^...]` while deferring `İ`/`ſ`/`K` case-folding, non-BMP surrogates, `\r`/`U+2028`/`U+2029` line terminators, `.NET` character-class subtraction (`[a-z-[aeiou]]`), Rust class set operators (`&&`/`--`/`~~`), nested/possessive quantifiers (`a++`), non-standard ASCII case locales (`tr`/`az`/`cu`/`POSIX`), non-ASCII `-eq`/`-like` candidates (such as soft hyphen `U+00AD`), `globset` `**/`, Win32 DOS `-Filter` quirks (`*.*`, `?`, trailing `.`), unquoted switches/Unicode dashes/`-?`, and unquoted numeric literals in string comparisons.
- **Live terminal / PTY display feedback (`terminal/runtime.ts`, `terminal/render.ts`)**:
  - Added 500 ms live heartbeat updates during quiet `exec_command` and `write_stdin` waits (plus immediate initial live cards on `write_stdin` when `yieldMs > 0`), keeping zero-yield and fast-path overhead unchanged without pinning temporary logs.
  - Defaulted `PYTHONUNBUFFERED=1` for managed terminal children (honoring explicit overrides) so piped Python scripts stream progress immediately instead of block-buffering stdout.
  - Upgraded live TUI terminal cards with an animated 4-frame spinner (`◐ ◓ ◑ ◒`), explicit wait-budget progress (`elapsed / budget`), a `waiting for output…` hint (ignoring invisible ConPTY setup escape sequences), live token counts, and per-line trailing-space trimming in `styleOutput` so ConPTY 120-column padded rows do not wrap into blank lines in narrow panes.

## [0.1.15] - 2026-12-04

- **Cross-model Google Interactions continuations (`google-interactions-api.ts`)**:
  - Enabled `previous_interaction_id` chaining across Gemini models and Deep Research agents sharing the same provider, canonical `/interactions` endpoint, API, and request header/credential scope (for example, planning with `gemini-4-neon` and continuing execution on `gemini-4-hydrogen` without re-uploading full history), while automatically resetting the chain across modality/deferred-image format boundaries or `onPayload`-rewritten inputs.
  - Scoped cross-model `thought` signature and `function_call` ID replay to responses verified to originate from the exact target endpoint (with collision-safe content fingerprinting across cloned messages), preventing cross-endpoint signature leakage on stateless fallbacks.
  - Distinguished unconditional schema/field rejections (`unsupported_fields`, disabling continuation for the session) from model- or agent-switching rejections (`invalid_interaction`, falling back once while keeping `store` and `background` active for the new model), and switched per-session cleanup epochs in `clearGoogleInteractionState(sessionId)` to a strictly monotonic counter.
- **Gemini 4 & Gemini 3 thinking-level defaults (`google-interactions-api.ts`, `compact.ts`)**:
  - Added family-level thinking-level defaults (`withGoogleThinkingDefaults`) when custom `models.json` entries omit or partially specify `thinkingLevelMap` (and for legacy `budgetTokens` callers): clamps unsupported `minimal` requests on Gemini 4, Gemini 3 Pro, and Gemini 3.7+/3.8 Flash to `low` instead of hitting HTTP 400s, preserves native `xhigh` (and `max -> xhigh`) on custom `gemini-4-neon` and `gemini-4-hydrogen` models while keeping non-`xhigh` models capped at `high`, and preserves `thinking_summaries: "none"` on `"off"` compaction drafts.

## [0.1.14] - 2026-12-03

- **Pi 1.8.0 runtime & SDK adaptation (`package.json`, `compact.ts`, `codemode.ts`, `google-interactions-api.ts`, `openrouter.ts`, `terminal/`)**:
  - Upgraded target `@earendil-works/pi-coding-agent` SDK compatibility to `1.8.0` (`1.5.x–1.8.x`), preserving both `openrouter-chat-images` and `openrouter-images` image models on the OpenRouter provider wrapper and `sessionId` forwarding / top-level `tools` & `console` lexical bindings in `codemode` (with safe fallback shims for partial `sessionManager` contexts).
  - Updated `compact.ts` to record unused compaction-draft usage through Pi 1.8.0's official `pi.appendUsage()` API so `AgentSession` emits `entry_appended` and live-updates TUI footer stats, while retaining fallback ledger recording on older hosts and surfacing unrecorded ledger errors without masking compaction fallback.
  - Preserved structured wire error codes across Google Interactions SSE (`error`, `interaction.status_update`, `interaction.completed`) and `GET /interactions/{id}` snapshots, normalizing `MALFORMED_RESPONSE` and empty background completions so Pi 1.8.0's `isRetryableAssistantError` retries transient failures automatically.
  - Attached explicit `error` handlers across native terminal, filesystem-bridge, and fast-path formatter child `stdout`/`stderr`/`readline` pipes (terminating orphaned `filterProcess` children on pipe failure) so broken child streams never trigger Pi 1.8.0's non-TTY uncaught `EPIPE`/`EIO` crash path.
- **Release automation (`.github/workflows/release.yml`)**:
  - Added automated npm publishing via GitHub Actions OIDC Trusted Publishing (`publish-npm` with provenance attestation) gated behind all 3 OS CI jobs and GitHub Release binary verification.

## [0.1.13] - 2026-12-03

- **Google Interactions background snapshot hydration (`google-interactions-api.ts`)**:
  - Added automatic `GET /v1beta/interactions/{id}` snapshot hydration for settled `background: true` turns whose live SSE stream omitted or truncated `arguments_delta`, omitted `function_call` steps, left empty `model_output` blocks, omitted Gemini 3+ `thought` signatures, or ended with empty output when `interaction.completed` omits `steps`—healing Google's `background: true` live-stream argument-drop bug with zero extra requests on healthy turns while preserving resumable background streams and `previous_interaction_id` caching.
  - Deferred premature closing of incomplete tool calls (missing ID/name, truncated JSON, string `"{}"` starts, or empty `{}` on tools with `required` schema parameters) and empty text blocks under strict/background streams, replacing partial buffers cleanly via `ToolCallArgumentsStream.replace()` while accepting legitimate zero-argument calls (`arguments: {}`, including truncated `"{"` prefixes) without spurious retries.
  - Stripped echoed turn inputs from `GET /interactions/{id}` `steps` with partial-history detection (including continued turns sending only a new `user_input`) so historical `function_call` or prior-turn output steps are never replayed, and paired snapshot steps with streamed blocks using multi-pass exact-identity, argument-compatible, and summary-preserving matchers (`planToolMatches`, `planThoughtMatches`, `planTextMatches`).
  - Added bounded transient/eventual-consistency retries (`google_interaction_hydrated` / `google_interaction_hydrate_failed` diagnostics), fail-closed handling that never cancels already-settled interactions or falsely retires valid `previous_interaction_id` continuations, and abort-aware response body reads (`readTextBody`) across both 200 JSON snapshots and non-2xx error bodies (without hanging on stalled `body.cancel()`).

## [0.1.12] - 2026-12-03

- **Resumable Google Interactions background streams (`google-interactions-api.ts`)**:
  - Stored turns on the official `generativelanguage.googleapis.com` endpoint now run with `background: true`. When an SSE connection drops mid-turn or closes without a terminal status, the client re-attaches via `GET /interactions/{id}?stream=true&last_event_id=…` instead of resending the prompt and regenerating from scratch (plain streams carry no `event_id` cursor and are cancelled server-side on disconnect).
  - Deduplicates replayed `event_id`s, refuses to resume after an uncursored delta so rendered output is never repeated, bounds consecutive zero-progress re-attach attempts (4 attempts, resetting only when a new cursor arrives, and honoring `x-should-retry` / `maxRetryDelayMs`), and under strict SSE framing re-reads events left unterminated at EOF instead of applying truncated frames.
  - Re-attaches to fetch the `interaction.completed` snapshot when a stream drops after a non-error `status_update` (`completed` / `requires_action`) before completion arrives, failing closed (without cancelling the already-settled interaction) instead of delivering incomplete text, missing tool arguments, or a corrupted continuation prefix; preserves server-reported `failed` / `cancelled` outcomes immediately on drop.
  - Prevents blind double-creation billing on background POSTs by retrying only `429` and `503` rejections (never transport drops before headers or `504` gateway timeouts), issues best-effort `POST /interactions/{id}/cancel` when abandoning an unsettled background interaction (abort, unrecoverable drop, or throwing hook), records `responseId` / terminal state before `onProviderStreamEvent` runs, and shields `onResponse` hook errors (including non-`Error` throws) from body-cancel rejections and resume retries.
- **Continuation chain preservation across failed turns (`google-interactions-api.ts`)**:
  - Returns a claimed `previous_interaction_id` back to the session slot when a turn fails, aborts, or truncates so retries continue from server-side state instead of re-uploading full history.
  - Guards restoration with per-session cleanup epochs, active-loan tracking (so a stale failed turn cannot overwrite a newer link held by another turn), and rejection retirement (retiring server-rejected links including post-partial-output SSE `not_found` while keeping valid links across unrelated `401` expired-credential errors).

## [0.1.11] - 2026-12-03

- **NVMe/SSD hot `$MFT` + USN engine & service hardening (`fs/win_service.rs`, `fs/ntfs_mft.rs`, `fs/tree.rs`, `fs/ops.rs`, `fs-runtime.ts`)**:
  - Hardened the `\\.\pipe\pi-prime-fs-mft-v1` named pipe SDDL with Mandatory Integrity Label `S:(ML;;NWNR;;;ME)` and explicit owner mask `0x0012019b` (removing `FILE_CREATE_PIPE_INSTANCE` to prevent same-user pipe squatting), paired with matching client `PIPE_CLIENT_OPEN_ACCESS` opens.
  - Added fail-closed server-side client token validation (`TokenIntegrityLevel >= Medium`, non-AppContainer, zero restricting SIDs) across every query verb including `stats`, plus early-disconnect accept recovery (`ERROR_NO_DATA` / `ERROR_PIPE_NOT_CONNECTED`) and fail-fast overflow handling at the 64-client cap.
  - Adopted the Everything-style owner-only fast `$MFT` index model on `*_v2` verbs: validates caller access on the query root directory and scans the warm in-memory MFT graph without per-directory `NtOpenFile` syscalls, while preserving `--strict-acl` per-directory checks via a tamper-proof SCM service flag (retained across both `--ensure-service` and `--install-service` upgrades, with live-vs-configured restart tracking in `status()` and `ensureMftService`) and client `PI_PRIME_MFT_STRICT_ACL=1` tightening; legacy `v1` verbs remain `strict_acl=true`.
  - Routed Windows SSD/NVMe `tree_query`, `du`, and workspace `walk` to `pi-prime-fs-svc` with `warm_only=true, trigger_warm=true`: cold volumes fall back immediately (`<0.1 ms`) to the relative-handle disk walker while coalesced lock-free background warming (bounded foreground USN catch-up of 20,000 IDs / 16 pages, atomic warmer reservation before LRU eviction, volume serial verification on `Volume::open`) populates the hot cache.
  - Aligned resident `$DATA` `allocated_bytes` to exact NTFS 8-byte alignment (`len.next_multiple_of(8)`), matched NTFS B-tree `ordinal_cmp` ordering in ordered `$MFT` `query_tree` (`directory_order` and `sort_by="traversal"`) and `shell_order` `du`, guarded unpaired UTF-16 surrogate paths before JSON serialization, and exposed Windows `longTime` (`LOCALE_STIMEFORMAT`), `formatLocale` (`LOCALE_SNAME`), and `gregorian` (`LOCALE_ICALENDARTYPE == 1`) in `shell_culture()`.
- **Expanded read-only shell fast-path syntax & zero-spawn typed PowerShell rendering (`shell-lexer.ts`, `shell-plan.ts`, `shell-predicates.ts`, `shell-stages.ts`, `shell-render.ts`, `fast-path.ts`)**:
  - Extended PowerShell read-only pipeline coverage: colon-form switches/values (`-Recurse:$false`, `-First:40`, `-Property:...`, `-Descending:$true`), `Get-ChildItem` `-Attributes` (`+`/`!`/`,`), `-ad`/`-af`/`-ah`/`-as`/`-Hidden`/`-System`/`-lp`/`-pspath`, spaced comma paths, `Where-Object` (`BaseName`, `Parent`, `Directory`, `PSIsContainer` forms, `-cin`/`-cnotin`, equal left-to-right `-and`/`-or` precedence, scriptblock `$_.Length` vs. simplified `Length` directory semantics, `AddMinutes`/`AddSeconds`/`AddMonths`/`AddYears` with `.NET` month-end clamping), `Select-Object` (`-SkipLast`, `-Unique`), `Sort-Object` (multi-key, `-Top`/`-Bottom`, `-Unique`, `-CaseSensitive`), `Format-Table`/`Format-List` (`-Wrap`, `-Force`, `-Property`), `Measure-Object` (`-Max`/`-Min`/`-Ave`), and `Select-String` (`-LiteralPath` vs. `-Path`).
  - Added pure-TypeScript zero-spawn formatting for `LastWriteTime` (`DateTime` using native Windows `shortDate` + `longTime`, gated on Gregorian Latin calendars), `PSIsContainer` (right-aligned booleans), `BaseName`, and tagged `DirectoryInfo` (`Parent`/`Directory`, rehydrated via `[System.IO.DirectoryInfo]::new(...)` on PowerShell fallback)—cutting `Get-ChildItem | Select-Object Parent, Name, LastWriteTime -First 40 | Format-Table -AutoSize` from ~630 ms to ~4.8 ms (130x faster) with byte-for-byte `pwsh` parity.
  - Expanded `fd` (`-S`/`--size` SI & IEC units, `--changed-within`/`--changed-before`/`--newer`/`--older` with exact sub-ms `lstat` refinement, `--min-depth`/`--exact-depth`, `-t e`/`-t dir`/multi-`-t`, `-F`, `-1`/`--max-results`, `--search-path`, `--strip-cwd-prefix`, `--color`), `rg --files` (`-u`/`-uu`/`-uuu`, `--no-ignore-vcs`, `--glob`/`--iglob` with dotfile override parity and safe mixed-glob deferral, `--sort path`), `find` (`-mmin`, trailing `-maxdepth`/`-mindepth`), GNU `du` (`-B1`/`--block-size=1`, `--apparent-size`, `--max-depth`), and `head`/`tail` (`-nN`, `--lines`, with `PATH` verification and macOS BSD guards), while failing closed cleanly on sub-millisecond `LastWriteTime` ties, NTFS hardlink `Mode`, non-Gregorian calendars, curly quotes, and `.NET`-only regex escapes.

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
