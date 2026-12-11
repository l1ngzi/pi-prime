import { utf8FloorBoundary } from "./output.ts";
import { tokenizeForInspection, type Platform } from "./shell-lexer.ts";

type CommandIntent = "test" | "poll";

export interface FoldedDisplay {
  text: string;
  summary: string;
  truncated: boolean;
}

export const MAX_FOLD_LOG_BYTES = 2 * 1024 * 1024;
const MIN_SAVED_BYTES_POLL = 256;
const MIN_SAVED_BYTES_TEST = 384;
const MIN_TOTAL_PASS_ENTRIES = 8;
const MIN_PASS_RUN = 6;
const MAX_POLL_FRAME_LINES = 40;
const MAX_GROUP_DEPTH = 8;

const STATEMENT_SEPARATORS = new Set([";", "&&", "||", "\n"]);
const REDIRECT_DISCARD_RE = /^2>(?:&1|[ \t]*(?:\/dev\/null|\$null))$/i;

const READER_CMDS = new Set([
  "get-content",
  "gc",
  "cat",
  "type",
  "head",
  "tail",
  "more",
  "less",
  "rg",
  "grep",
  "egrep",
  "fgrep",
  "select-string",
  "sls",
]);

const PIPE_CONSUMER_CMDS = new Set([
  ...READER_CMDS,
  "findstr",
  "jq",
  "awk",
  "sed",
]);

const NAVIGATION_CMDS = new Set([
  "cd",
  "sl",
  "set-location",
  "push-location",
  "pop-location",
  "pushd",
  "popd",
  "export",
  "exit",
  "true",
  ":",
]);

const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const PACKAGE_RUNNERS = new Set(["npx", "pnpx", "bunx"]);
const JS_TEST_RUNNERS = new Set(["vitest", "jest", "mocha", "ava"]);
const PYTHON_BINS = new Set(["python", "python3", "py"]);

interface InspectSummary {
  sawPoll: boolean;
  sawTest: boolean;
  hasLoop: boolean;
  hasSleep: boolean;
}

function isGroupToken(tok: string): boolean {
  return (
    tok.length >= 2 &&
    ((tok.startsWith("{") && tok.endsWith("}")) || (tok.startsWith("(") && tok.endsWith(")")))
  );
}

function decodeTokenText(raw: string, platform: Platform): string {
  const win = platform === "win32";
  let out = "";
  let quote = "";
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]!;
    if (quote) {
      if (c === quote) {
        if (win && raw[i + 1] === c) {
          out += c;
          i++;
        } else {
          quote = "";
        }
      } else if (quote === '"' && (win ? c === "`" : c === "\\") && i + 1 < raw.length) {
        out += raw[++i]!;
      } else {
        out += c;
      }
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      continue;
    }
    if ((win ? c === "`" : c === "\\") && i + 1 < raw.length) {
      out += raw[++i]!;
      continue;
    }
    out += c;
  }
  return out;
}

function normalizeBaseCommand(word: string): string {
  const trimmed = word.replace(/^.*[\\/]/, "").toLowerCase();
  return trimmed.replace(/\.(?:exe|cmd|bat|ps1)$/, "");
}

function splitByToken(tokens: readonly string[], sep: string | ReadonlySet<string>): string[][] {
  const isSep = typeof sep === "string" ? (t: string) => t === sep : (t: string) => sep.has(t);
  const parts: string[][] = [];
  let cur: string[] = [];
  for (const tok of tokens) {
    if (isSep(tok)) {
      parts.push(cur);
      cur = [];
    } else {
      cur.push(tok);
    }
  }
  parts.push(cur);
  return parts;
}

function isInlineNodeEval(baseCmd: string, args: readonly string[]): boolean {
  if (baseCmd !== "node") return false;
  for (const arg of args) {
    if (arg === "--") break;
    if (
      arg === "-e" ||
      arg === "--eval" ||
      arg.startsWith("--eval=") ||
      arg === "-p" ||
      arg === "--print" ||
      arg.startsWith("--print=") ||
      arg === "-"
    ) {
      return true;
    }
  }
  return false;
}

function isReaderInvocation(baseCmd: string, args: readonly string[]): boolean {
  if (READER_CMDS.has(baseCmd)) return true;
  if (baseCmd === "git") {
    const sub = args.find((a) => !a.startsWith("-"))?.toLowerCase();
    return sub === "show" || sub === "diff" || sub === "log";
  }
  if (baseCmd === "gh") {
    const subs = args.filter((a) => !a.startsWith("-")).map((a) => a.toLowerCase());
    return (subs[0] === "run" || subs[0] === "pr") && subs[1] === "view";
  }
  return false;
}

function matchPollCommand(baseCmd: string, args: readonly string[]): "poll" | "reader" | null {
  const lower = args.map((a) => a.toLowerCase());
  if (baseCmd === "gh") {
    if (lower[0] === "pr" && lower[1] === "checks" && lower.includes("--watch")) return "poll";
    if (lower[0] === "run" && lower[1] === "watch") return "poll";
    return null;
  }
  if (baseCmd === "watch") {
    let i = 0;
    while (i < args.length) {
      const a = args[i]!;
      if (a === "--") {
        i++;
        break;
      }
      if (a === "-n" || a === "--interval") {
        i += 2;
        continue;
      }
      if (a.startsWith("-")) {
        i++;
        continue;
      }
      break;
    }
    if (i >= args.length) return null;
    if (lower.includes("--help") || lower.includes("--version") || args.includes("-v")) return null;
    const targetCmd = normalizeBaseCommand(args[i]!);
    const targetArgs = args.slice(i + 1);
    if (isReaderInvocation(targetCmd, targetArgs) || isInlineNodeEval(targetCmd, targetArgs)) {
      return "reader";
    }
    return "poll";
  }
  if (baseCmd === "kubectl") {
    const hasWatch = lower.some(
      (a) =>
        a === "-w" ||
        a === "--watch" ||
        a.startsWith("--watch=") ||
        a === "--watch-only" ||
        a.startsWith("--watch-only="),
    );
    return hasWatch ? "poll" : null;
  }
  if (baseCmd === "docker") {
    if (lower[0] === "events") return "poll";
    if (lower[0] === "compose" && lower[1] === "ps" && lower.includes("--watch")) return "poll";
  }
  return null;
}

function isTestCommand(cmdLower: string, args: readonly string[]): boolean {
  if (args.some((a) => a === "-V" || /^--(?:help|version)$/i.test(a))) return false;
  const lower = args.map((a) => a.toLowerCase());

  if (PACKAGE_MANAGERS.has(cmdLower)) {
    const first = lower[0];
    if (first === "test" || (first && /^test:[\w-]+$/.test(first))) return true;
    if (first === "run" && (lower[1] === "test" || (lower[1] && /^test:[\w-]+$/.test(lower[1])))) {
      return true;
    }
    if ((cmdLower === "pnpm" || cmdLower === "yarn") && first && JS_TEST_RUNNERS.has(first)) {
      return true;
    }
    if (
      (cmdLower === "pnpm" || cmdLower === "yarn") &&
      (first === "exec" || first === "dlx") &&
      lower[1] &&
      JS_TEST_RUNNERS.has(lower[1])
    ) {
      return true;
    }
    return false;
  }

  if (PACKAGE_RUNNERS.has(cmdLower)) {
    let i = 0;
    while (i < lower.length && (lower[i] === "-y" || lower[i] === "--yes" || lower[i] === "--no-install")) {
      i++;
    }
    const tool = lower[i];
    if (!tool) return false;
    if (JS_TEST_RUNNERS.has(tool)) return true;
    if (tool === "tsx" || tool === "node") return lower.slice(i + 1).includes("--test");
    return false;
  }

  if (cmdLower === "tsx" || cmdLower === "node") {
    return lower.includes("--test");
  }

  if (cmdLower === "cargo") {
    const i = lower[0]?.startsWith("+") ? 1 : 0;
    return lower[i] === "test" || (lower[i] === "nextest" && lower[i + 1] === "run");
  }

  if (cmdLower === "pytest" || JS_TEST_RUNNERS.has(cmdLower) || cmdLower === "ctest") {
    return true;
  }

  if ((cmdLower === "uv" || cmdLower === "poetry") && lower[0] === "run" && lower[1] === "pytest") {
    return true;
  }

  if (PYTHON_BINS.has(cmdLower)) {
    return (
      lower[0] === "pytest" ||
      (lower[0] === "-m" && (lower[1] === "pytest" || lower[1] === "unittest"))
    );
  }

  if (cmdLower === "go" || cmdLower === "dotnet") {
    return lower[0] === "test";
  }

  return false;
}

function stripStagePrefixes(
  stage: readonly string[],
  platform: Platform,
  summary: InspectSummary,
): { argv: string[]; skipStage: boolean } {
  let i = 0;
  while (i < stage.length) {
    const raw = stage[i]!;
    if (raw === "&") {
      i++;
      continue;
    }
    // Bash inline VAR=value prefix.
    if (/^[A-Za-z_]\w*=/.test(raw)) {
      i++;
      continue;
    }
    // PowerShell $var = ... or $env:VAR = ... assignment statement.
    if (/^\$(?:env:)?[A-Za-z_]\w*=/i.test(raw) || (/^\$(?:env:)?[A-Za-z_]\w*$/i.test(raw) && stage[i + 1] === "=")) {
      return { argv: [], skipStage: true };
    }
    if (isGroupToken(raw)) break;

    const head = decodeTokenText(raw, platform).toLowerCase();
    if (head === "for" || head === "while" || head === "until") {
      summary.hasLoop = true;
      if (head === "for") return { argv: [], skipStage: true };
      i++;
      if (stage[i] === "!") i++;
      continue;
    }
    if (head === "if" || head === "elif" || head === "elseif") {
      i++;
      if (stage[i] === "!") i++;
      if (stage[i] && isGroupToken(stage[i]!)) return { argv: [], skipStage: true };
      continue;
    }
    if (head === "do" || head === "then" || head === "else") {
      i++;
      continue;
    }
    if (head === "done" || head === "fi") {
      i++;
      if (i >= stage.length) return { argv: [], skipStage: true };
      continue;
    }
    if (head === "time") {
      i++;
      if (stage[i] === "-p") i++;
      continue;
    }
    if (head === "env") {
      i++;
      while (i < stage.length) {
        const opt = stage[i]!;
        if (opt === "-i" || opt === "-0" || opt.startsWith("--unset=") || /^[A-Za-z_]\w*=/.test(opt)) {
          i++;
        } else if (opt === "-u") {
          i += 2;
        } else {
          break;
        }
      }
      continue;
    }
    if (head === "sudo") {
      i++;
      while (i < stage.length) {
        const opt = stage[i]!;
        if (opt === "-E" || opt === "-n" || opt === "-H" || opt === "-S" || opt.startsWith("--preserve-env")) {
          i++;
        } else if (opt === "-u") {
          i += 2;
        } else {
          break;
        }
      }
      continue;
    }
    break;
  }
  return { argv: stage.slice(i), skipStage: false };
}

function inspectSource(source: string, platform: Platform, depth: number): InspectSummary | null {
  if (depth > MAX_GROUP_DEPTH) return null;
  const tokens = tokenizeForInspection(source, platform);
  if (!tokens) return null;

  const summary: InspectSummary = {
    sawPoll: false,
    sawTest: false,
    hasLoop: false,
    hasSleep: false,
  };

  const statements = splitByToken(tokens, STATEMENT_SEPARATORS);
  for (const stmt of statements) {
    if (stmt.length === 0) continue;
    const pipeStages = splitByToken(stmt, "|");
    if (pipeStages.length > 1 && pipeStages.some((s) => s.length === 0)) return null;

    for (let stageIndex = 0; stageIndex < pipeStages.length; stageIndex++) {
      const stage = pipeStages[stageIndex]!.filter((tok) => !REDIRECT_DISCARD_RE.test(tok));
      if (stage.length === 0) continue;

      // Recursively inspect every {...} and (...) group token in any position before skipping assignments/conditionals.
      let standaloneSubshellSummary: InspectSummary | null = null;
      for (const tok of stage) {
        if (!isGroupToken(tok)) continue;
        const inner = inspectSource(tok.slice(1, -1), platform, depth + 1);
        if (!inner) return null;
        if (inner.hasSleep) summary.hasSleep = true;
        if (stage.length === 1 && tok.startsWith("(")) standaloneSubshellSummary = inner;
      }
      if (standaloneSubshellSummary) {
        if (standaloneSubshellSummary.sawPoll) summary.sawPoll = true;
        if (standaloneSubshellSummary.sawTest) summary.sawTest = true;
        if (standaloneSubshellSummary.hasLoop) summary.hasLoop = true;
        continue;
      }

      const { argv, skipStage } = stripStagePrefixes(stage, platform, summary);
      if (skipStage || argv.length === 0) continue;
      if (argv.every(isGroupToken)) continue;

      const decoded = argv.map((tok) => decodeTokenText(tok, platform));
      const cmdLower = decoded[0]!.toLowerCase();
      const baseCmd = normalizeBaseCommand(decoded[0]!);
      const args = decoded.slice(1);

      if (NAVIGATION_CMDS.has(cmdLower)) continue;
      if (isInlineNodeEval(baseCmd, args)) return null;
      if (isReaderInvocation(baseCmd, args)) return null;
      if (stageIndex >= 1 && PIPE_CONSUMER_CMDS.has(baseCmd)) return null;

      if (cmdLower === "sleep" || cmdLower === "start-sleep") {
        summary.hasSleep = true;
        continue;
      }

      const pollMatch = matchPollCommand(baseCmd, args);
      if (pollMatch === "reader") return null;
      if (pollMatch === "poll") {
        summary.sawPoll = true;
        continue;
      }

      if (isTestCommand(baseCmd, args)) {
        summary.sawTest = true;
      }
    }
  }

  return summary;
}

export function classifyCommandIntent(cmd: string, platform: Platform = process.platform): CommandIntent | null {
  const trimmed = cmd.trim();
  if (!trimmed) return null;
  const summary = inspectSource(trimmed, platform, 0);
  if (!summary) return null;
  if (summary.sawPoll || (!summary.sawTest && summary.hasLoop && summary.hasSleep)) {
    return "poll";
  }
  return summary.sawTest ? "test" : null;
}

function formatTokens(bytes: number): string {
  const tokens = Math.ceil(bytes / 4);
  return tokens >= 1000 ? `~${(tokens / 1000).toFixed(1)}k` : `~${tokens}`;
}

function splitLines(text: string): string[] {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
}

function sliceUtf8Head(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  const cut = utf8FloorBoundary(buf, maxBytes);
  return buf.subarray(0, cut).toString("utf8");
}

function sliceUtf8Tail(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start++;
  return buf.subarray(start).toString("utf8");
}

// ---------- Polling / Status-Refresh Folding ----------

const REFRESH_BANNER_RE = /^(?:Refreshing\b.+\bevery\s+\d+|Every\s+\d+(?:\.\d+)?s:|Checking\b.+\bevery\s+\d+)/i;

const GH_CHECKS_ROW_RE = /^([^\t]+\t(?:pending|in_progress|queued|running|pass|fail)\t)(?:0|\d+(?:h\d+m\d+s|m\d+s|s))(\thttps?:\/\/\S+.*)$/i;

function normalizePollLine(line: string): string {
  // Only normalize spinners, clock timestamps, and the exact 4-column `gh pr checks` elapsed field (with URL column).
  // Never normalize arbitrary ms latency values or generic numeric/duration columns (e.g., P99 or REPLICA_LAG).
  let normalized = line
    .replace(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/g, "<spin>")
    .replace(/(?<=^|\s)\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?(?=\s|$)/g, "<ts>")
    .replace(/(?<=^|\s)\d{2}:\d{2}:\d{2}(?=\s|$)/g, "<time>")
    .trimEnd();
  const ghMatch = GH_CHECKS_ROW_RE.exec(normalized);
  if (ghMatch) normalized = `${ghMatch[1]}<dur>${ghMatch[2]}`;
  return normalized;
}

interface PollBlock {
  kind: "blank" | "frame";
  lines: string[];
  exactKey: string;
  normKey: string;
}

function parsePollBlocks(lines: string[]): PollBlock[] {
  const blocks: PollBlock[] = [];
  let i = 0;
  while (i < lines.length) {
    if (!lines[i]!.trim()) {
      const blanks: string[] = [];
      while (i < lines.length && !lines[i]!.trim()) blanks.push(lines[i++]!);
      blocks.push({ kind: "blank", lines: blanks, exactKey: "", normKey: "" });
      continue;
    }
    const frame: string[] = [];
    if (REFRESH_BANNER_RE.test(lines[i]!.trim())) {
      frame.push(lines[i++]!);
      // Attach optional separating blank line(s) + immediately following status table to the banner frame.
      let look = i;
      while (look < lines.length && !lines[look]!.trim()) look++;
      if (look - i <= 2 && look < lines.length && !REFRESH_BANNER_RE.test(lines[look]!.trim())) {
        const tableStart = look;
        while (look < lines.length && lines[look]!.trim() && !REFRESH_BANNER_RE.test(lines[look]!.trim())) look++;
        if (look - tableStart <= MAX_POLL_FRAME_LINES) {
          while (i < look) frame.push(lines[i++]!);
        }
      }
    } else {
      while (i < lines.length && lines[i]!.trim() && !REFRESH_BANNER_RE.test(lines[i]!.trim())) {
        frame.push(lines[i++]!);
      }
    }
    const exactKey = frame.map(l => l.trimEnd()).join("\n");
    const normKey = frame.map(normalizePollLine).join("\n");
    blocks.push({ kind: "frame", lines: frame, exactKey, normKey });
  }
  return blocks;
}

function appendAll(target: string[], items: readonly string[]): void {
  for (let i = 0; i < items.length; i++) target.push(items[i]!);
}

function foldPollingLines(lines: string[]): { lines: string[]; foldedCount: number } | null {
  const blocks = parsePollBlocks(lines);
  const out: string[] = [];
  let foldedCount = 0;

  let i = 0;
  while (i < blocks.length) {
    const b = blocks[i]!;
    if (b.kind === "blank") {
      appendAll(out, b.lines);
      i++;
      continue;
    }

    // Collect a run of consecutive frames (separated only by blank blocks) with matching canonical key.
    const run: PollBlock[] = [b];
    let j = i + 1;
    let lastFrameEnd = i + 1;
    while (j < blocks.length) {
      let nextIdx = j;
      while (nextIdx < blocks.length && blocks[nextIdx]!.kind === "blank") nextIdx++;
      if (nextIdx >= blocks.length) break;
      const cand = blocks[nextIdx]!;
      if (cand.lines.length <= MAX_POLL_FRAME_LINES && cand.lines.length === b.lines.length && cand.normKey === b.normKey) {
        run.push(cand);
        lastFrameEnd = nextIdx + 1;
        j = nextIdx + 1;
      } else {
        break;
      }
    }

    if (run.length >= 3) {
      const allExact = run.every(item => item.exactKey === b.exactKey);
      appendAll(out, b.lines);
      if (allExact) {
        out.push(`[... same status repeated ${run.length - 1} more times ...]`);
        foldedCount += run.length - 1;
      } else {
        const last = run.at(-1)!;
        const skipped = run.length - 2;
        if (skipped > 0) {
          out.push(`[... ${skipped} similar status update${skipped === 1 ? "" : "s"} folded ...]`);
          foldedCount += skipped;
        }
        appendAll(out, last.lines);
      }
      i = lastFrameEnd;
      continue;
    }

    // Also fold runs of >= 4 consecutive identical/timer-only single lines inside a single non-blank block (e.g. while-loop prints).
    if (b.lines.length >= 4) {
      let k = 0;
      while (k < b.lines.length) {
        const startLine = b.lines[k]!;
        const startNorm = normalizePollLine(startLine);
        let end = k + 1;
        while (end < b.lines.length && normalizePollLine(b.lines[end]!) === startNorm) end++;
        const count = end - k;
        if (count >= 4) {
          const allExact = b.lines.slice(k, end).every(l => l.trimEnd() === startLine.trimEnd());
          out.push(startLine);
          if (allExact) {
            out.push(`[... repeated ${count - 1} more times ...]`);
            foldedCount += count - 1;
          } else {
            out.push(`[... ${count - 2} similar status updates folded ...]`);
            out.push(b.lines[end - 1]!);
            foldedCount += count - 2;
          }
          k = end;
        } else {
          out.push(startLine);
          k++;
        }
      }
      i++;
      continue;
    }

    appendAll(out, b.lines);
    i++;
  }

  return foldedCount >= 2 ? { lines: out, foldedCount } : null;
}

// ---------- Test-Runner Passing-Entry Folding ----------

const NODE_SPEC_PASS_RE = /^[ \t]*[✔✓][ \t]+.+\(\d+(?:\.\d+)?m?s\)[ \t]*$/;
const RUST_PASS_RE = /^test[ \t]+\S+[ \t]+\.\.\.[ \t]+ok[ \t]*$/;
const NEXTEST_PASS_RE = /^[ \t]*PASS[ \t]+\[[^\]]+\][ \t]+\S+/;
const PYTEST_PASS_RE = /^\S+::\S+[ \t]+PASSED(?:[ \t]+\[[ \t]*\d+%\])?[ \t]*$/;
const TAP_SUBTEST_RE = /^[ \t]*# Subtest:/;
const TAP_OK_RE = /^[ \t]*ok[ \t]+\d+(?:[ \t]+-[ \t]+.*)?$/;
const TAP_SKIP_OR_TODO_RE = /#\s*(?:SKIP|TODO)\b/i;
const TAP_YAML_START_RE = /^([ \t]+)---[ \t]*$/;
const TAP_YAML_SAFE_KEY_RE = /^[ \t]+(?:duration_ms|type):[ \t]*(?:'(?:test|suite)'|"(?:test|suite)"|\d+(?:\.\d+)?)[ \t]*$/;
const GO_RUN_RE = /^=== RUN[ \t]+(\S+)[ \t]*$/;
const GO_PASS_RE = /^--- PASS:[ \t]+(\S+)[ \t]+\([^)]+\)[ \t]*$/;
const JEST_VITEST_PASS_FILE_RE = /^[ \t]*PASS[ \t]+\S+/;
const JEST_VITEST_TICK_RE = /^[ \t]*[✓✔][ \t]+\S+/;
const JEST_VITEST_SUMMARY_RE = /^(?:Test Suites:|Test Files|Tests[ \t]+(?:\d+|.*passed))/;

interface TestSpan {
  kind: "pass" | "other";
  start: number;
  end: number; // exclusive
  count: number;
}

const TAP_NOT_OK_RE = /^[ \t]*not ok[ \t]+\d+/;
const RUST_FAILURES_START_RE = /^(?:failures:[ \t]*$|---- \S+ stdout ----[ \t]*$)/;
const RUST_RESULT_RE = /^test result:/;

function parseTestSpans(lines: string[]): { spans: TestSpan[]; totalPasses: number } {
  const hasJestSummary = lines.some(l => JEST_VITEST_SUMMARY_RE.test(l.trim()));
  const spans: TestSpan[] = [];
  let totalPasses = 0;
  let inRustFailures = false;

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;

    // 0a. Preserve Rust `failures:` / `---- <test> stdout ----` sections completely verbatim so printed test stdout
    // (including embedded TAP `ok` or Node `✔` fixtures) is never misclassified as passing tests.
    if (RUST_FAILURES_START_RE.test(line)) {
      inRustFailures = true;
      spans.push({ kind: "other", start: i, end: i + 1, count: 0 });
      i++;
      continue;
    }
    if (inRustFailures) {
      if (RUST_RESULT_RE.test(line)) inRustFailures = false;
      spans.push({ kind: "other", start: i, end: i + 1, count: 0 });
      i++;
      continue;
    }

    // 0b. Skip TAP `not ok` diagnostic YAML blocks verbatim (`not ok ...` followed by indented `---` ... `...`)
    // without letting a stray indented `---` in ordinary logs swallow the rest of the file.
    if (TAP_NOT_OK_RE.test(line)) {
      let end = i + 1;
      if (end < lines.length) {
        const yamlStart = TAP_YAML_START_RE.exec(lines[end]!);
        if (yamlStart) {
          const indent = yamlStart[1]!;
          const endRe = new RegExp(`^${indent}\\.\\.\\.[ \\t]*$`);
          let y = end + 1;
          while (y < lines.length && !endRe.test(lines[y]!)) y++;
          end = y < lines.length ? y + 1 : lines.length;
        }
      }
      spans.push({ kind: "other", start: i, end, count: 0 });
      i = end;
      continue;
    }

    // 1. Node spec / Cargo test / Nextest / Pytest single-line pass.
    if (
      NODE_SPEC_PASS_RE.test(line)
      || RUST_PASS_RE.test(line)
      || NEXTEST_PASS_RE.test(line)
      || PYTEST_PASS_RE.test(line)
      || (hasJestSummary && (JEST_VITEST_TICK_RE.test(line) || JEST_VITEST_PASS_FILE_RE.test(line)))
    ) {
      spans.push({ kind: "pass", start: i, end: i + 1, count: 1 });
      totalPasses++;
      i++;
      continue;
    }

    // 2. Go `=== RUN Name` immediately followed by `--- PASS: Name (...)` with zero lines between.
    const goRun = GO_RUN_RE.exec(line);
    if (goRun && i + 1 < lines.length) {
      const goPass = GO_PASS_RE.exec(lines[i + 1]!);
      if (goPass && goPass[1] === goRun[1]) {
        spans.push({ kind: "pass", start: i, end: i + 2, count: 1 });
        totalPasses++;
        i += 2;
        continue;
      }
    }

    // 3. TAP passing block: optional `# Subtest:` + `ok N - ...` (no SKIP/TODO) + optional safe YAML block.
    const hasSubtestHeader = TAP_SUBTEST_RE.test(line);
    const okIdx = hasSubtestHeader ? i + 1 : i;
    if (okIdx < lines.length && TAP_OK_RE.test(lines[okIdx]!) && !TAP_SKIP_OR_TODO_RE.test(lines[okIdx]!)) {
      let next = okIdx + 1;
      let safeYaml = true;
      if (next < lines.length) {
        const yamlStart = TAP_YAML_START_RE.exec(lines[next]!);
        if (yamlStart) {
          const indent = yamlStart[1]!;
          const endRe = new RegExp(`^${indent}\\.\\.\\.[ \\t]*$`);
          let y = next + 1;
          while (y < lines.length && !endRe.test(lines[y]!)) {
            if (!TAP_YAML_SAFE_KEY_RE.test(lines[y]!)) {
              safeYaml = false;
              break;
            }
            y++;
          }
          if (safeYaml && y < lines.length && endRe.test(lines[y]!)) {
            next = y + 1;
          } else {
            safeYaml = false;
          }
        }
      }
      if (safeYaml) {
        spans.push({ kind: "pass", start: i, end: next, count: 1 });
        totalPasses++;
        i = next;
        continue;
      }
    }

    spans.push({ kind: "other", start: i, end: i + 1, count: 0 });
    i++;
  }

  return { spans, totalPasses };
}

function foldTestLines(lines: string[]): { lines: string[]; foldedPasses: number; hasFailures: boolean } | null {
  const { spans, totalPasses } = parseTestSpans(lines);
  if (totalPasses < MIN_TOTAL_PASS_ENTRIES) return null;

  const out: string[] = [];
  let foldedPasses = 0;

  let i = 0;
  while (i < spans.length) {
    const s = spans[i]!;
    if (s.kind !== "pass") {
      for (let r = s.start; r < s.end; r++) out.push(lines[r]!);
      i++;
      continue;
    }
    let j = i;
    let count = 0;
    while (j < spans.length && spans[j]!.kind === "pass") {
      count += spans[j]!.count;
      j++;
    }
    if (count >= MIN_PASS_RUN) {
      out.push(`[... ${count} passing tests folded ...]`);
      foldedPasses += count;
    } else {
      for (let k = i; k < j; k++) {
        for (let r = spans[k]!.start; r < spans[k]!.end; r++) out.push(lines[r]!);
      }
    }
    i = j;
  }

  if (foldedPasses < MIN_TOTAL_PASS_ENTRIES) return null;
  const hasFailures = out.some(isDiagnosticLine);
  return { lines: out, foldedPasses, hasFailures };
}

// ---------- Diagnostic-First UTF-8 Byte Budget ----------

const DIAGNOSTIC_LINE_RE = /(?:^[ \t]*(?:✖|×|✕|not ok\b|FAIL\b|FAILED\b|--- FAIL:|=== FAILURES ===|failing tests:|failures:|---- \S+ stdout ----$|thread '[^']*' (?:\(\d+\) )?panicked at\b|error(?:\[E\d+\]|\s+TS\d+)?:|panicked at|Traceback \(most recent call last\)|AssertionError|ERR_ASSERTION)|[ \t]+\.\.\.[ \t]+FAILED[ \t]*$|\bAssertionError\b|\bERR_ASSERTION\b|\bFAILURES\b)/;
const RUST_PANIC_HEADER_RE = /^(?:---- \S+ stdout ----$|thread '[^']*' (?:\(\d+\) )?panicked at\b)/;
const SUMMARY_LINE_RE = /^(?:ℹ |# (?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b|test result:|Test Suites:|Test Files|Tests[ \t]+|=== short test summary|Ran \d+ tests?|\d+ passed\b|\d+ failed\b|ok[ \t]+\S+[ \t]+\d|FAIL[ \t]+\S+[ \t]+\d)/;

function isDiagnosticLine(line: string): boolean {
  return DIAGNOSTIC_LINE_RE.test(line);
}

function fitDiagnosticBudget(lines: string[], maxBytes: number): { text: string; truncated: boolean; diagnosticsTruncated: boolean } {
  const full = lines.join("\n");
  if (Buffer.byteLength(full, "utf8") <= maxBytes) return { text: full, truncated: false, diagnosticsTruncated: false };
  if (maxBytes <= 0) return { text: "", truncated: true, diagnosticsTruncated: lines.some(isDiagnosticLine) };

  // Mark priority diagnostic spans (failing line + detail block, never elevating ordinary preceding lines to priority 3).
  const keep = new Uint8Array(lines.length); // 0=none, 2=summary, 3=diagnostic
  const summaryStart = Math.max(0, lines.length - 16);
  for (let i = summaryStart; i < lines.length; i++) {
    if (SUMMARY_LINE_RE.test(lines[i]!.trim()) || i >= lines.length - 8) keep[i] = 2;
  }
  for (let i = 0; i < lines.length; i++) {
    if (!isDiagnosticLine(lines[i]!)) continue;
    const isRustPanic = RUST_PANIC_HEADER_RE.test(lines[i]!.trim());
    keep[i] = 3;
    // Include contiguous indented detail / stack trace / YAML failure block / unindented Rust panic body.
    let j = i + 1;
    let rustPanicBody = isRustPanic;
    while (j < lines.length) {
      const next = lines[j]!;
      const trimmed = next.trim();
      if (!trimmed) {
        if (j + 1 < lines.length && (/^[ \t]+/.test(lines[j + 1]!) || (rustPanicBody && !SUMMARY_LINE_RE.test(lines[j + 1]!.trim()) && !/^failures:$/.test(lines[j + 1]!.trim())))) {
          keep[j++] = 3;
          continue;
        }
        break;
      }
      if (SUMMARY_LINE_RE.test(trimmed)) break;
      if (RUST_PANIC_HEADER_RE.test(trimmed)) {
        rustPanicBody = true;
        keep[j++] = 3;
        continue;
      }
      if (/^[ \t]+/.test(next) || isDiagnosticLine(next) || rustPanicBody) {
        keep[j++] = 3;
        continue;
      }
      break;
    }
    i = j - 1;
  }

  const lineBytes = lines.map(l => Buffer.byteLength(l, "utf8") + 1);
  const selected = new Uint8Array(lines.length);
  const overrides = new Map<number, string>();
  let diagnosticsTruncated = false;
  // Reserve 192 bytes for omission markers and safety margin.
  let remaining = Math.max(0, maxBytes - 192);

  // Priority 1: Summary tail (up to 20% of budget).
  let summaryCap = Math.floor(remaining * 0.2);
  for (let i = lines.length - 1; i >= 0 && summaryCap > 0; i--) {
    if (keep[i] !== 2) continue;
    if (lineBytes[i]! <= summaryCap && lineBytes[i]! <= remaining) {
      selected[i] = 1;
      summaryCap -= lineBytes[i]!;
      remaining -= lineBytes[i]!;
    }
  }

  // Priority 2: Diagnostic blocks (up to 70% of maxBytes so failures never get cut by ordinary logs).
  let diagCap = Math.min(remaining, Math.floor(maxBytes * 0.7));
  for (let i = 0; i < lines.length; i++) {
    if (keep[i] !== 3 || selected[i]) continue;
    if (lineBytes[i]! <= diagCap && lineBytes[i]! <= remaining) {
      selected[i] = 1;
      diagCap -= lineBytes[i]!;
      remaining -= lineBytes[i]!;
    } else if (diagCap >= 256 && remaining >= 256) {
      const suffix = " ... [diagnostic line truncated; see full log]";
      const take = Math.min(diagCap, remaining) - Buffer.byteLength(suffix, "utf8") - 1;
      if (take >= 64) {
        const sliced = sliceUtf8Head(lines[i]!, take) + suffix;
        overrides.set(i, sliced);
        selected[i] = 1;
        diagnosticsTruncated = true;
        const used = Buffer.byteLength(sliced, "utf8") + 1;
        diagCap = Math.max(0, diagCap - used);
        remaining = Math.max(0, remaining - used);
      } else {
        diagnosticsTruncated = true;
      }
    } else {
      diagnosticsTruncated = true;
    }
  }

  // Priority 3: Ordinary head & tail with whatever budget remains.
  let headCap = Math.floor(remaining / 2);
  for (let i = 0; i < lines.length && headCap > 0; i++) {
    if (selected[i]) continue;
    if (lineBytes[i]! <= headCap && lineBytes[i]! <= remaining) {
      selected[i] = 1;
      headCap -= lineBytes[i]!;
      remaining -= lineBytes[i]!;
    } else {
      break;
    }
  }
  for (let i = lines.length - 1; i >= 0 && remaining > 0; i--) {
    if (selected[i]) continue;
    if (lineBytes[i]! <= remaining) {
      selected[i] = 1;
      remaining -= lineBytes[i]!;
    } else {
      break;
    }
  }

  // Reassemble in original order with concise omission markers.
  const parts: string[] = [];
  let i = 0;
  while (i < lines.length) {
    if (selected[i]) {
      parts.push(overrides.get(i) ?? lines[i]!);
      i++;
      continue;
    }
    let j = i;
    let skippedDiag = false;
    while (j < lines.length && !selected[j]) {
      if (keep[j] === 3) skippedDiag = true;
      j++;
    }
    if (skippedDiag) diagnosticsTruncated = true;
    const omitted = j - i;
    parts.push(
      skippedDiag
        ? `... [${omitted} lines omitted, including truncated failure diagnostics; see full log] ...`
        : `... [${omitted} lines omitted; see full log] ...`,
    );
    i = j;
  }

  let assembled = parts.join("\n");
  if (Buffer.byteLength(assembled, "utf8") > maxBytes) {
    // Hard UTF-8 byte ceiling guard (never exceed maxBytes even on single mega-line diagnostics).
    const marker = "\n... [output truncated; see full log] ...\n";
    const markerBytes = Buffer.byteLength(marker, "utf8");
    if (lines.some(isDiagnosticLine)) diagnosticsTruncated = true;
    if (maxBytes <= markerBytes + 16) {
      assembled = sliceUtf8Head(assembled, maxBytes);
    } else {
      const avail = maxBytes - markerBytes;
      const headBytes = Math.floor(avail / 2);
      const tailBytes = avail - headBytes;
      assembled = `${sliceUtf8Head(assembled, headBytes)}${marker}${sliceUtf8Tail(assembled, tailBytes)}`;
    }
  }
  return { text: assembled, truncated: true, diagnosticsTruncated };
}

export function foldTerminalOutput(
  text: string,
  intent: CommandIntent,
  maxBytes: number,
  originalBytes = Buffer.byteLength(text, "utf8"),
): FoldedDisplay | null {
  if (maxBytes <= 0 || !text) return null;
  const lines = splitLines(text);
  if (lines.length < 6) return null;

  const sourceBytes = Buffer.byteLength(text, "utf8");
  let foldedLines: string[] | null = null;
  let summaryPrefix = "";
  let minSaved = 0;
  let isTestWithFailures = false;

  if (intent === "poll") {
    const res = foldPollingLines(lines);
    if (!res) return null;
    foldedLines = res.lines;
    summaryPrefix = `Folded ${res.foldedCount} repeated status update${res.foldedCount === 1 ? "" : "s"}`;
    minSaved = MIN_SAVED_BYTES_POLL;
  } else {
    const res = foldTestLines(lines);
    if (!res) return null;
    foldedLines = res.lines;
    isTestWithFailures = res.hasFailures;
    summaryPrefix = `Folded ${res.foldedPasses} passing tests`;
    minSaved = MIN_SAVED_BYTES_TEST;
  }

  const foldedRawBytes = Buffer.byteLength(foldedLines.join("\n"), "utf8");
  if (sourceBytes - foldedRawBytes < minSaved) return null;

  const fitted = fitDiagnosticBudget(foldedLines, maxBytes);
  const shownBytes = Buffer.byteLength(fitted.text, "utf8");
  if (isTestWithFailures) {
    summaryPrefix += fitted.diagnosticsTruncated
      ? "; some failure diagnostics truncated"
      : "; preserved failure diagnostics";
  }
  return {
    text: fitted.text,
    truncated: fitted.truncated,
    summary: `${summaryPrefix} (${formatTokens(originalBytes)} -> ${formatTokens(shownBytes)} tokens)`,
  };
}
