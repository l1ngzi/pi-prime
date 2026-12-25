<div align="center">
  <img alt="pi-prime" src="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/icon.png" width="96">
  <h1>pi-prime</h1>
  <p><strong>THE BEST YOU CAN GET.</strong> <em>Until you build your own.</em></p>
  <p>A one-command <a href="https://pi.dev">Pi</a> extension that delivers native tools without third-party runtime npm dependencies and leaves room to customize your agent.<br>All source code and tests are fully open source—issue reports, reproductions, and feedback are always welcome.</p>
  <p>
    <a href="https://arena.frontierharness.org/review/#run-70"><img alt="FrontierHarness Arena Lite 92% #1" src="https://img.shields.io/badge/FrontierHarness_Arena_Lite-92%25_%231-C4321D?style=flat&labelColor=101419"></a>
    <a href="https://www.npmjs.com/package/pi-prime"><img alt="npm version" src="https://img.shields.io/npm/v/pi-prime?style=flat&label=npm&color=1D3557&labelColor=101419"></a>
    <a href="https://pi.dev"><img alt="Pi Extension" src="https://img.shields.io/badge/Pi-extension-1D3557?style=flat&labelColor=101419"></a>
    <a href="https://github.com/l1ngzi/pi-prime/blob/main/LICENSE"><img alt="Apache-2.0 License" src="https://img.shields.io/badge/license-Apache--2.0-565B61?style=flat&labelColor=101419"></a>
  </p>
  <p><a href="https://github.com/l1ngzi/pi-prime/blob/main/docs/README.zh-CN.md">简体中文</a> · <a href="https://github.com/l1ngzi/pi-prime/blob/main/docs/filesystem-benchmark.md">Filesystem Benchmarks</a></p>
</div>

```bash
pi install npm:pi-prime
```

<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/introduce-yourself-still.png">
    <img alt="Introduction" src="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/introduce-yourself.webp">
  </picture>
</p>

## FrontierHarness Arena Lite

We compared pi-prime with [22 official baselines](https://arena.frontierharness.org/), including Claude Code, Codex CLI, Antigravity CLI, OpenCode, stock Pi, and ZCode. With the **lowest cost** and **fastest time** per pass, pi-prime achieved the **highest pass rate—[92%](https://arena.frontierharness.org/review/#run-70)**. OpenCode v2 led the baselines with a pass rate of **89%**.

### 59% less time per pass than the next best (ZCode)

<p align="center">
  <picture>
    <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/score-portrait-en-dark.png">
    <source media="(max-width: 600px) and (prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/score-portrait-en-light.png">
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/score-en-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/score-en-light.png">
    <img alt="FrontierHarness Arena Lite. pi-prime passed 92% at 6m 50s per pass. The fastest baseline was ZCode at 16m 45s. OpenCode v2 had the highest baseline pass rate at 89%." src="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/score-en-light.png">
  </picture>
</p>

### 12% lower cost per pass than the next best (OpenCode v1)

<p align="center">
  <picture>
    <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/cost-portrait-en-dark.png">
    <source media="(max-width: 600px) and (prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/cost-portrait-en-light.png">
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/cost-en-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/cost-en-light.png">
    <img alt="Pass rate against cost per pass. pi-prime reached 92% at 4.02¢. The three baselines on the Pareto frontier were OpenCode v1 at 80% and 4.56¢, ZCode at 88% and 4.95¢, and OpenCode v2 at 89% and 5.63¢." src="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/cost-en-light.png">
  </picture>
</p>

> \* DeepSeek-V4.1-Flash-1017

## Core Features

<details>
<summary><strong>Persistent Rust Terminal &amp; High-Speed Filesystem</strong> — sessions survive <code>/reload</code>. In a warm Windows run, pi-prime listed VS Code’s <code>src</code> files 72.4× as fast as Codex CLI.</summary>

**Persistent Rust Terminal** keeps PTY / ConPTY sessions alive across `/reload`. Use `/terminal` to reconnect. When `exec_command` returns a `session_id`, `terminal_io` reads new output and can send input if you started the command with `tty=true`.

To keep a service running after you quit Pi, use `exec_command({ cmd: "npm run dev", detach: true })`. You get a PID and a live log path. Check the service separately to see when it's ready. If it outlives its session, Pi reminds you on the next interactive startup. Use `/terminal detached` to inspect the process and its log path. Pi stops the process tree only after you confirm.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/persistent-terminal-en-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/persistent-terminal-en-light.png">
    <img alt="Persistent Rust Terminal diagram: when Pi runs /reload, the underlying Rust daemon and PTY / ConPTY session stay alive without interruption and reattach via /terminal." src="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/persistent-terminal-en-light.png">
  </picture>
</p>

The **high-speed filesystem** runs common searches, directory listings, and simple commands in the persistent Rust helper. On Windows it uses parallel `NtQueryDirectoryFile` calls under your account. It needs no administrator privileges and installs no system service.

Use `rg -t ts -n 'parseConfig' src` to search TypeScript or `rg --files -g '*.ts' -g '!*.test.ts'` to list files without tests. Both can run in the helper. File types follow your installed ripgrep, and repeated searches by type can reuse the workspace index.

For case-sensitive literal searches such as `rg -F 'parseConfig' src`, the warm index can skip large text files that cannot contain the query. The matcher checks every remaining candidate.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/fast-filesystem-en-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/fast-filesystem-en-light.png">
    <img alt="pi-prime 0.1.38 on VS Code (21724 tracked files). Median of 5 warm tool calls. Windows full src listing took 43.60 ms vs 3156.47 ms for Codex CLI (72.4×). Windows targeted search took 9.96 ms vs 407.47 ms for Codex CLI (40.9×). macOS recursive grep took 176.91 ms vs 3297.15 ms for Codex CLI (18.6×). Linux targeted search took 7.51 ms vs 60.45 ms for Claude Code (8.0×)." src="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/fast-filesystem-en-light.png">
  </picture>
</p>

[See all 21 CLI workloads and 26 shell comparisons for pi-prime 0.1.38 →](https://github.com/l1ngzi/pi-prime/blob/main/docs/filesystem-benchmark.md)

</details>

<details>
<summary><strong>Smart Fold</strong> — folds passing tests &amp; spam logs, cutting 1000 tests from ~10700 tokens to under 300</summary>

Automatically folds passing test runs, repeated polling frames, and progress-bar redraws before output reaches the model, keeping failures front and center while preserving full raw logs on disk (expandable anytime in the TUI with `Ctrl+O`).

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/smart-fold-en-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/smart-fold-en-light.png">
    <img alt="Smart Fold diagram: when 1 test fails out of 1000, roughly 10700 tokens of raw log collapse into 3 lines (~266 tokens, -97%) sent to the model." src="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/smart-fold-en-light.png">
  </picture>
</p>

- **Tests, polls & progress bars** — Repeated output collapses into a short summary. In the [0.1.38 benchmark](https://github.com/l1ngzi/pi-prime/actions/runs/50308084690), 5000 progress updates sent **75 B** to the model on each platform. Claude Code sent 2235–2263 B and Codex CLI sent 10213 B.
- **Source on failure**: Build, typecheck, and test failures automatically attach nearby source lines, saving a follow-up read turn.

</details>

<details>
<summary><strong>Smart Edit</strong> — paired with Smart Read for line anchors, range edits, and single-step retries</summary>

`read` and `edit` share read-range fingerprints and line anchors within the active session branch: read a clean slice first, then rewrite long blocks accurately without echoing full spans or resending failed batches.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/smart-edit-en-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/smart-edit-en-light.png">
    <img alt="Smart Edit diagram showing Smart Read returning a clean atLine/oldText slice via forEdit and tracking read fingerprints, feeding into Smart Edit with atLine pinning, through start/end range replacement, and retry ID batch recovery." src="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/smart-edit-en-light.png">
  </picture>
</p>

- **Literal paths** keep the leading `@` in file tools and terminal working directories. Use `@types/global.d.ts` and `types/global.d.ts` for the two distinct files.
- **Smart Read anchors**: `forEdit: true` returns a clean `{ atLine, oldText }` slice with zero pagination noise while tracking verified read ranges and UTF-8 safety.
- **Smart Edit precision**: Disambiguate duplicate matches with `atLine`, replace long read spans via `oldText` + `through` without echoing the body, receive minimal distinguishing candidates on ambiguity, and patch single failed batch items with a `retry` ID and corrected line number.

</details>

<details>
<summary><strong>Compact &amp; Recall</strong> — structured handoffs, persistent user constraints, and on-demand verbatim recall</summary>

After compaction, the handoff tells the next model what you asked for, what was verified and where to resume. It tracks your instructions separately so they can carry over across multiple compactions.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/compact-recall-en-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/compact-recall-en-light.png">
    <img alt="Compact & Recall diagram showing a long session branch compacting into a structured summary plus numbered remember/forget constraints, while session_recall auto-enables after compaction to recover exact quotes on demand." src="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/compact-recall-en-light.png">
  </picture>
</p>

- **Permission limits** — The compaction prompt asks the model to keep the scope and conditions of each permission, retire expired or used-up permissions and flag any uncertainty about prior use.
- **Original wording** — After compaction, `session_recall` can search this branch by keyword, role, tool or outcome. When recall is unavailable, the handoff includes the full list of saved instructions.

</details>

<details>
<summary><strong>Independent code review</strong> — ask the main agent for a second opinion</summary>

> Have an independent reviewer check whether the last commit broke pagination. Compare it with the previous commit.

The main agent calls `spawn_agent` with `type: "reviewer"` and waits for the report. You can keep typing. Pi queues messages as it does during other tool calls. Esc interrupts the current run.

The **Reviewer** card shows the current action and recent steps, including calls inside Code Mode. Expand it (Ctrl+O by default) for a 12-line view of the last 12 tool cards. Scroll inside it with the mouse wheel in fullscreen mode or use Alt+PgUp / Alt+PgDn in either mode. Scroll to the bottom to follow new output again. Once the review finishes, expand the card to read the original report.

The reviewer gets the assignment and a repository overview, without the main chat history. It works in a disposable Git copy. If the target changes before handoff, pi-prime withholds the stale report. A review request alone does not authorize edits to your working tree.

To use a dedicated reviewer, set `PI_PRIME_REVIEW_MODEL=provider/model:high`. Otherwise the reviewer inherits the main agent’s model and reasoning level.

**Upgrading from the old review command** — `/review` and the `review` tool have been removed. Ask for a review in chat. If your tool settings used `-review` to disable independent reviews, change it to `-spawn_agent`.

</details>

<details>
<summary><strong>TUI &amp; Runtime Polish</strong> — upgraded <code>/model</code> picker, live TPS, TUI secret redaction, and prompt caching</summary>

Everyday TUI ergonomics and provider-level runtime details sharpened out of the box without getting in the way of your workflow.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/model-picker-dark.gif">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/model-picker-light.gif">
    <img alt="Searching and favoriting models in Pi, setting reasoning level to high, and reordering favorites to the top." src="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/model-picker-light.gif">
  </picture>
</p>

Run `/model` and start typing to fuzzy-search across all providers:

| Key | Action |
|---|---|
| `Enter` | Switch to the selected model |
| `Ctrl+S` | Save as default model (default keybinding) |
| `Ctrl+D` | Toggle favorite on the current model |
| `→` / `↑↓` / `←` | On a favorite, press `→` for reasoning level, `↑↓` to adjust, `←` to return |
| `Alt+↑` / `Alt+↓` | Reorder favorites (drag reordering also supported) |
| `Esc` | Go back or close the picker |

- **Live TPS footer**: Native footer estimates streamed tokens per second across text, thinking, and tool calls with separate CJK and ASCII heuristics.
- **Display-layer TUI redaction**: Automatically masks API keys, JWTs, private keys, and sensitive environment values on screen during screen sharing or recording—without altering model inputs or on-disk logs.
- **Code Mode** moves long scripts to the background after 12 seconds by default. Use `job_id` to collect or cancel them. QuickJS runs the script and V8 helps pinpoint syntax errors.
- **Provider support** includes OpenRouter transient `402` retries, Gemini prompt-prefix cache reuse (98.44% cache hit rate on Arena Lite), and Linux cgroup limit awareness.

**Interrupted during a file edit?** Reopen the saved session on the same branch or use `/reload`. If Pi shows an interrupted job, ask it to finish verification. A wait on the displayed `job_id` checks the script and the SHA-256 of written files, replays confirmed results and permits only new reads. A zero-length wait checks status. Cancelling discards the checkpoint and leaves file changes in place.

Recovery covers scripts using only `read`, `edit` and `write`. It stops on an uncertain write, a changed file or a new mutation. Checkpoints can contain tool replies, including previously read text, under `pi-prime-recovery` in Pi’s agent directory. They are skipped if the secret scanner flags a reply or the snapshot exceeds 512 KiB. Collection or cancellation clears the record. Inactive records expire after 48 hours and are cleaned up when saved sessions open.

</details>

<details>
<summary><strong>Harness Instructions &amp; Prompt Engineering</strong> — lean, high-signal guidelines specifically tuned for GPT-6.2 Sol, GPT-6.2 Astra, and Gemini 4 Neon</summary>

- **Core guidelines** — The agent is asked to finish the task you intended, protect your work and respect permission limits, test competing explanations when stuck, and verify the result where you'll use it.
- **Model-aware tool routing**: Automatically enables Code Mode `only` for GPT models to cut round trips, while keeping both direct tool calls and Code Mode available for other providers (Gemini, Claude, DeepSeek, etc.), which also performs strongly across other modern reasoning models as shown on Arena Lite.
- **Low-intrusion &amp; extensible**: Never locks down your prompts—layer your own project instructions or custom extensions on top anytime; for older models with weaker instruction following, consider adding more explicit step-by-step guardrails.

> \* Note: These instructions optimize for real-world engineering rather than benchmark shortcuts—passing checks is only the floor, alongside sound architecture, maintainability, and human-friendly code quality. Daily tasks may occasionally take more time or tokens (even though pi-prime still led Arena Lite on both cost and speed).

</details>

## Installation & Updates

**New in 0.1.39** — Full Pi 1.11–1.12 compatibility (including `gemini-helium`, `directCallError`, and clean Unicode/`@` image paths) alongside faster, safer interactive terminal rendering, structured contention/unsent-input receipts, and atomic `read(forEdit)`.

**Windows upgrades from before 0.1.34** — If a previous version installed the filesystem service, run `/terminal fs uninstall` in that version before updating. The update leaves existing services untouched.

<details>
<summary><strong>Requirements, try once, and updates</strong> — Node.js 22.19+, PowerShell 7 on Windows</summary>

Requires the latest stable [Pi](https://pi.dev) and Node.js 22.19.0 or newer. Windows requires PowerShell 7 (`pwsh`); Linux and macOS use `bash`.

```bash
pi install npm:pi-prime                # Install the extension
pi -e npm:pi-prime                     # Try once without installing
pi update --extension npm:pi-prime     # Update the extension
```

Windows, Linux and macOS support x64 and ARM64. A default install downloads the extension and one matching helper. No administrator privileges are required. If you omit optional dependencies, Pi keeps its built-in shell tools. To add the helper manually, review and run the `node` command shown in the `[pi-prime] Native terminal skipped` message, then run `/reload`.

The extension loads one ESM bundle. Source checkouts keep the TypeScript entry point. To test a release locally, run `npm ci --legacy-peer-deps`, `npm test`, then `npm run pack:extension`. The last command uses a temporary local registry to install both tarballs through Pi with install scripts disabled and runs the integration tests.

</details>

---

[Changelog](https://github.com/l1ngzi/pi-prime/blob/main/CHANGELOG.md) · [Apache-2.0](https://github.com/l1ngzi/pi-prime/blob/main/LICENSE) · [Notices](https://github.com/l1ngzi/pi-prime/blob/main/NOTICE) · [Third-party licenses](https://github.com/l1ngzi/pi-prime/blob/main/THIRD-PARTY-NOTICES.txt)
