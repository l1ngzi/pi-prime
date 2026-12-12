# pi-prime (π′)

**English** · [简体中文](https://github.com/l1ngzi/pi-prime/blob/main/docs/README.zh-CN.md)

**A Rust + TypeScript foundation upgrade for [Pi](https://pi.dev) — zero extra tools, zero runtime npm dependencies.**

**70.6% pass rate** vs. 61.3% stock Pi (`#1 of 22`, `-41%` cost/pass vs. Claude Code) · **29/29** vs. Claude Code & **20/21** vs. Codex CLI on 3-OS public CI.

```bash
pi install npm:pi-prime
```

<p align="left">
  <img alt="pi-prime (π′) letterpress cover" src="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/pi-prime-masthead.jpg" width="680">
</p>

> **Philosophy:** Feature building belongs with users — models today are capable enough to build custom workflows from scratch. Without adding a single connector, skill, or workflow, `pi-prime` pushes the underlying runtime and low-friction ergonomics to the limit so both humans and models perform naturally.

---

## Same-Model Benchmark (Frontier Harness v1.1)

Evaluated on **[Frontier Harness v1.1](https://frontierharness.org)** (`62` terminal tasks × `4` runs = `248` trials, `deepseek-flash`, `thinking: max`). With nothing bolted on, `pi-prime` reaches **70.6%** (`175/248`, **+9.3 pp** over stock Pi), the **lowest cost per solved task** (`$0.169`, **-41%** vs. Claude Code), **99.2%** prompt cache hit (`#1`), and **71% fewer timeouts** (`7` vs. `24`).

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/frontier-harness-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/frontier-harness-light.png">
    <img alt="Frontier Harness v1.1 Pareto chart: pi-prime vs 21 official harnesses" src="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/frontier-harness-light.png" width="100%">
  </picture>
</p>

<details>
<summary>Leaderboard table &amp; evaluation methodology</summary>

| Harness | Pass Rate (`n=248`) | Cost / Trial | Cost / Pass | Timeouts |
|---|---:|---:|---:|---:|
| **`pi-prime`** | **70.6%** (175/248)<sup>1</sup> | $0.119 | **$0.169** | **7** |
| ZCode *(#1 official)* | 69.0% (171/248) | $0.153 | $0.222 | 16 |
| Claude Code *(#2 official)* | 68.1% (169/248) | $0.194 | $0.285 | 23 |
| Codex CLI *(#3 official)* | 67.3% (167/248) | $0.160 | $0.237 | 14 |
| Pi *(stock, #14 official)* | 61.3% (152/248) | $0.129 | $0.210 | 24 |
| OpenCode *(#15, lowest $/trial)* | 61.3% (152/248) | **$0.108** | $0.177 | 17 |

- **Suite & model**: `frontier-harness-eval@v1.1.0` (45 TB-2.1 + 17 TB-4 tasks × 4 runs = 248 trials), `deepseek-flash` (`thinking: max`), `web_tools: false`, `computer_use: false`.
- **Subset & cache**: **87.2%** on TB-2.1 (`157/180` vs. stock Pi `77.2%`), **26.5%** on TB-4 (`18/68` vs. `19.1%`), **99.2%** prompt cache hit (`#1` of 22).
- **Pricing**: Repriced at Frontier Harness public rates (`$0.30/M` uncached input, `$0.007/M` cached input, `$1.20/M` output) against the Nov 2026 official 21-harness snapshot.
- **Conservative scoring (<sup>1</sup>)**: Includes 2 Modal sandbox OOMs scored as `0` (`71.1%`, `175/246` excluding OOMs). Evaluated pre-rename as `better-pi` on Pi 1.5.2 (stock Pi snapshot ran Pi 1.4.0).

</details>

---

## 3-OS Public CI Comparison (vs. Claude Code & Codex CLI)

Measured on public GitHub Actions runners (`windows-latest`, `ubuntu-latest`, `macos-latest`) over `microsoft/vscode` (`22401` tracked files), running unmodified published npm releases in a symmetric localhost mock-LLM loop (fastest zero-sandbox / zero-prompt modes, median of 5 warm turns, `0` errors).

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/harness-compare-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/harness-compare-light.png">
    <img alt="pi-prime vs Claude Code and Codex CLI 3-OS public GitHub Actions benchmark" src="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/harness-compare-light.png" width="100%">
  </picture>
</p>

| Baseline | 3-OS Public CI Result | Highlights | Proof |
|---|---|---|---|
| **Claude Code** `2.1.337` | **29/29 undefeated** | Up to **37.3×** vs. native `Grep`, **25.0×** vs. native `Glob`, **30×** less `\r` output noise | [Run 48348955690](https://github.com/l1ngzi/pi-prime/actions/runs/48348955690) |
| **Codex CLI** `0.175.0` | **20/21 faster** | Up to **91.5×** Win / **13.8×** macOS / **11.5×** Linux · **136×** less `\r` noise *(honest macOS `du` tie: `0.9×`, 139 vs 130 ms)* | [Run 48348955690](https://github.com/l1ngzi/pi-prime/actions/runs/48348955690) |
| **Native OS Shells** (`pwsh` / `bash`) | **26/26 faster** | Up to **219×** Win / **79.3×** Linux / **42.9×** macOS · 100% exit-code & line-count parity · `1.8 ms` TUI secret masking (`0` leaks) | [Run 48332582230](https://github.com/l1ngzi/pi-prime/actions/runs/48332582230) |

<details>
<summary>Measurement protocol &amp; workflow files</summary>

- **Head-to-head workflow** ([`.github/workflows/benchmark-harnesses.yml`](.github/workflows/benchmark-harnesses.yml)): Installs `pi-prime@0.1.20`, `@openai/codex@0.175.0` (`--dangerously-bypass-approvals-and-sandbox`), and `@anthropic-ai/claude-code@2.1.337` (`--dangerously-skip-permissions --tools Bash,Grep,Glob`) fresh from npm. Each workload runs in an isolated session (1 warmup + 5 timed turns) over a 0.2 ms localhost mock server.
- **Progress-bar `\r` noise (5000 redraws, 270 KB raw stdout)**: `pi-prime` returns **75 B** (`~19` tokens) cleanly vs. Claude Code **2235–2263 B** (spills 265 KB to disk) vs. Codex CLI **10213 B** (dumps raw `\r` redraws and triggers 67733-token truncation).
- **Shell fast-path workflow** ([`.github/workflows/benchmark.yml`](.github/workflows/benchmark.yml)): Compares identical shell commands against native `pwsh` / `bash` / `grep` / `find` / `du` / `rg`, verifying full exit-code and line-count parity (including spilled logs) plus live TUI secret redaction (`1.78–2.46 ms` for 49 KB / 200 API keys + 200 JWTs, `0` leaks).

</details>

---

## Inside the Base · 6 Core Upgrades

| Layer | What changes in real tasks |
|---|---|
| **Persistent Terminal** | Native Rust ConPTY / PTY sessions survive `/reload`; common read-only search/list/disk commands and simple external CLIs transparently accelerate through Rust (plus Windows `$MFT` + USN), and polling redraws / passing test suites fold automatically while preserving failures and full logs. |
| **Lossless File I/O** | Exact edits preserve mixed line endings and UTF-8 BOMs. Use `edits[].atLine` to match complete lines at a specific 1-based position, even when the text repeats. Includes duplicate and closest-match hints, `read` window footers, UTF-8 validation, UTF-16/NUL and Windows reserved-name checks, and image `autoResize`. |
| **Adaptive Code Mode & Tool Search** | Drop-in replacement for built-in `codemode` & `tool-search`: routes GPT models to `codemode: only`, keeps native tools for other models, bounds foreground waits (12 s default) with resumable background `job_id` handles, and adds QuickJS line-mapped errors and nested-call recovery logs. |
| **Lean Compaction & Constraint Memory** | Compact handoffs preserve goal, decisions, and next step; user instructions persist per branch and recall via `session_recall({constraints:true})`, `{entryId}`, or BM25 `{query}`. |
| **Providers & Prompt Caching** | cgroup-aware CPU/memory hints, OpenRouter Claude inline-tool & transient `402` retry fixes, full coexistence with Pi's built-in `google-ai-ultra` sign-in, and API-key Gemini Interactions caching (`tools`/`system_instruction` frozen across `tool_search`, `system_input`, `/resume`, and dropped streams). |
| **TUI & Live Secret Redaction** | Upgraded `/model` (`Ctrl+L`) with global search, Pi `rank`/`label` support, favorites, reordering, and per-model thinking persistence, live `≈ tok/s` footer, and display-only secret redaction (keys, JWTs, PEMs, credentials) without mutating model inputs or logs. |

<details>
<summary>Edit a range in codemode without copying the source into the prompt</summary>

With `forEdit: true`, `read` returns `{ atLine, oldText }` without paging notices. This example changes only lines 80–199, even if the same text appears elsewhere.

```js
const path = "src/example.ts"
const block = await tools.read({ path, offset: 80, limit: 120, forEdit: true })
await tools.edit({ path, edits: [{ ...block, newText: block.oldText.replaceAll("legacyApi", "modernApi") }] })
```

`limit` is a maximum. The range can end at EOF. If the selection exceeds the read limits or cannot be decoded losslessly as UTF-8, the call fails. Use the same path for both calls. If the range ends in a blank line, keep its final newline in the replacement. `edit` checks the original text at that position before writing.

If `oldText` matches multiple locations and you omit `atLine`, the whole batch fails. The error can include up to five reusable blocks, one JSON object per line. Here the section headings distinguish two identical timeout settings.

```jsonl
{"atLine":1,"oldText":"[download]\ntimeout = 30"}
{"atLine":3,"oldText":"[login]\ntimeout = 30"}
```

Choose the intended block and keep its heading in `newText`. If the sections swap before you retry, the heading check catches it. Each block uses the fewest extra lines needed within two lines on each side. If the target is missing or unclear, read the surrounding lines first.

</details>

<details>
<summary>View 6-upgrade visual overview poster (shareable 4:5 print)</summary>

<p align="center">
  <img alt="pi-prime 70.6% pass rate and six core upgrades poster" src="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/pi-prime-upgrades-poster.png" width="520">
</p>

</details>

---

## Install & Configuration

- **Pi support** — We test and support only the latest stable Pi. This release targets `@earendil-works/pi-coding-agent` `1.10.0`. Run `pi update --self` to update Pi.
- **Requirements** — Node.js `>=22.19.0` · PowerShell 7 (`pwsh`) on Windows or `bash` on Linux/macOS. Rust/Cargo is optional. Prebuilt binaries ship for all 6 platforms with `SHA256SUMS.txt` verification.
- **Try once without editing settings** — `pi -e npm:pi-prime` · **Pin a release tag** — `pi install git:github.com/l1ngzi/pi-prime@v0.1.26`.
- **Silence replaced built-in notice**: Disable `codemode` and `tool-search` under **Built-in** in `pi config` (or add `"-builtin:codemode", "-builtin:tool-search"` to `extensions` in `~/.pi/agent/settings.json`).

<details>
<summary>Lean compaction config (`~/.pi/agent/pi-prime-compact.json`)</summary>

Pi's usual thresholds decide when compaction runs. By default `pi-prime` uses the active session model at `medium` thinking. To configure a dedicated compactor:

```json
{
  "provider": "openai",
  "model": "gpt-6.2-sol",
  "thinking": "medium"
}
```

Set `provider` and `model` together (`thinking`: `off` | `minimal` | `low` | `medium` | `high` | `xhigh` | `max`). Optional fields: `serviceTier` (e.g. `"ultrafast"`, `"flex"`), `openRouterRouting` (e.g. `{"zdr":true}`), or `"enabled": false` to revert to Pi's native compactor.

</details>

<details>
<summary>Windows NTFS `$MFT` service (`pi-prime-fs-svc`)</summary>

On interactive Windows TUI startups, `pi-prime` automatically installs or upgrades its read-only NTFS `$MFT` + USN service (requesting UAC when needed; skipped in headless/RPC modes, never downgrades newer services, never touches services owned by another account). If you cancel UAC, unprivileged parallel `NtQueryDirectoryFile` queries remain active.

Disable auto-install in `~/.pi/agent/pi-prime-terminal.json` (or `PI_PRIME_TERMINAL_CONFIG`):

```json
{
  "mftService": false
}
```

Run `/terminal fs uninstall` to remove an installed service. By default the named pipe is locked to the installing Windows user at Medium+ integrity; pass `--strict-acl` or set `PI_PRIME_MFT_STRICT_ACL=1` for per-subdirectory ACL enforcement.

</details>

<details>
<summary>Environment variables (all optional)</summary>

| Variable | Purpose |
|---|---|
| `PI_PRIME_COMPACT_CONFIG` | Path to an alternate lean compaction JSON config file. |
| `PI_PRIME_TERMINAL_CONFIG` | Path to an alternate terminal JSON config file (`pi-prime-terminal.json`). |
| `PI_PRIME_MFT_SERVICE` | Set to `0` to disable automatic Windows `$MFT` service installation on startup. |
| `PI_PRIME_REDACT_TUI` | Set to `0` to disable live visual secret redaction in TUI tool outputs. |
| `PI_PRIME_FAST_PATH` | Set to `0` to disable transparent native shell fast-path acceleration inside `exec_command`. |
| `PI_PRIME_ARTIFACTS_DIR` | Directory for terminal logs and codemode recovery reports (reaped after 14 inactive days). |
| `PI_PRIME_TERMINAL_BIN` | Path to an existing `pi-prime-terminal` executable (skips download; fails if missing). |
| `PI_PRIME_RELEASE_BASE_URL` | Custom HTTPS release mirror (or loopback HTTP for local tests) with binaries & `SHA256SUMS.txt`. |
| `PI_PRIME_BUILD_FROM_SOURCE` | Set to `1` during install to skip prebuilt downloads and compile locally with Cargo. |
| `PI_PRIME_FORCE_INSTALL` | Set to `1` to bypass the installed binary version cache. |
| `PI_PRIME_SKIP_NATIVE_INSTALL` | Set to `1` to skip `postinstall` and keep Pi's built-in shell tools. |

</details>

<details>
<summary>pnpm, Bun, offline installs, and local development</summary>

If `pnpm` or `bun` skips dependency `postinstall` scripts, run the installer manually once:

```bash
node <package-dir>/scripts/install-native.mjs
```

Local development & verification:

```bash
git clone https://github.com/l1ngzi/pi-prime.git
cd pi-prime && npm install && pi install .
npm run check                                                   # TypeScript type-checking
cargo test --locked --manifest-path src/terminal/native/Cargo.toml
npm test                                                        # Rebuilds bin/ and runs full suite
```

</details>

---

[Changelog](CHANGELOG.md) · Licensed under [Apache-2.0](LICENSE) · Upstream attributions in [NOTICE](NOTICE) and [THIRD-PARTY-NOTICES.txt](THIRD-PARTY-NOTICES.txt) *(Windows terminal helper includes code derived from OpenAI Codex Apache-2.0 and WezTerm ConPTY MIT)*.
