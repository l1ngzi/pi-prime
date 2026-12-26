import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomInt } from "node:crypto";
import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { open, readdir, rm, rmdir, utimes, type FileHandle } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { hasVisibleTerminalText, MAX_OUTPUT_BYTES, OutputBuffer, plainText, TerminalDecoder, TTY_PAUSE_MS, type TerminalOutput } from "./output.ts";
import { startDetached } from "./detached.ts";
import { planDirectExec, type DirectExecPlan } from "./direct-exec.ts";
import { FsRuntime } from "./fs-runtime.ts";
import { tryExecuteFastPath } from "./fast-path.ts";
import { classifyCommandIntent, foldTerminalOutput, MAX_FOLD_LOG_BYTES, type FoldedDisplay } from "./smart-fold.ts";
import { artifactDirectory } from "../artifacts.ts";
import { abortable } from "../utils.ts";

const WINDOWS = process.platform === "win32";
const BINARY_NAME = WINDOWS ? "pi-prime-terminal.exe" : "pi-prime-terminal";
// In source this is src/terminal/runtime.ts. The published ESM bundle is index.js.
const MODULE_FILE = fileURLToPath(import.meta.url);
const BUNDLED = basename(MODULE_FILE) === "index.js";
const PACKAGE_ROOT = resolve(dirname(MODULE_FILE), BUNDLED ? "." : "../..");
const DEV_BINARY = join(PACKAGE_ROOT, "src", "terminal", "native", "target", "release", BINARY_NAME);
const INSTALLED_BINARY = join(PACKAGE_ROOT, "bin", BINARY_NAME);
export const NATIVE_INSTALLER = join(PACKAGE_ROOT, "scripts", "install-native.mjs");
export const DEFAULT_OUTPUT_TOKENS = 8_000;

function isExecutable(path: string): boolean {
  try {
    accessSync(path, WINDOWS ? constants.F_OK : constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

// npm can hoist the platform alias next to the extension or nest it below it.
// Read both manifests afresh so a Pi /reload cannot pair two different releases.
export function resolvePlatformBinary(root: string): string | undefined {
  const target = `${process.platform}-${process.arch}`;
  const manifest = join(root, "package.json");
  const alias = `@l1ngzi/pi-prime-${target}`;
  let platformManifest: string;
  try {
    platformManifest = createRequire(manifest).resolve(`${alias}/package.json`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "MODULE_NOT_FOUND") return undefined;
    throw error;
  }
  const { version } = JSON.parse(readFileSync(manifest, "utf8"));
  const platform = JSON.parse(readFileSync(platformManifest, "utf8"));
  if (platform.name !== "pi-prime" || platform.version !== `${version}-${target}`) {
    throw new Error(`Expected pi-prime@${version}-${target} for the native terminal.`);
  }
  const binary = join(dirname(platformManifest), BINARY_NAME);
  return isExecutable(binary) ? binary : undefined;
}

export function resolveBinaryPath(): string {
  const override = process.env.PI_PRIME_TERMINAL_BIN?.trim();
  if (override) {
    if (isExecutable(override)) return resolve(override);
    throw new Error(`PI_PRIME_TERMINAL_BIN does not exist or is not executable: ${resolve(override)}`);
  }
  if (isExecutable(INSTALLED_BINARY)) return INSTALLED_BINARY;
  if (BUNDLED) {
    const platform = resolvePlatformBinary(PACKAGE_ROOT);
    if (platform) return platform;
  }
  if (isExecutable(DEV_BINARY)) return DEV_BINARY;
  throw new Error(`Missing executable native helper (${BINARY_NAME}).`);
}
export const DEFAULT_WAIT_MS = 10_000;
export const MAX_WAIT_MS = 300_000;
export const DEFAULT_IO_WAIT_MS = { pipe: 30_000, tty: 1_000, input: 250 } as const;
const LIVE_HEARTBEAT_MS = 500;
const MAX_SESSIONS = 64;
const LOCK_WAIT_TIMEOUT = Symbol("lockWaitTimeout");

export function wallSeconds(started: number): number {
  return Math.round((performance.now() - started) / 100) / 10;
}

function emptyRunningOutput(sessionId: number, started: number, interruptSent = false): TerminalOutput {
  return {
    wall_time_seconds: wallSeconds(started),
    output: "",
    session_id: sessionId,
    original_token_count: 0,
    ...(interruptSent ? { interrupt_sent: true } : {}),
  };
}

function validateUnicode(text: string, field: string): void {
  if (/[\uD800-\uDFFF]/u.test(text)) throw new Error(`${field} contains an unpaired UTF-16 surrogate.`);
}

type Request =
  | { op: "spawn"; session_id: number; cmd: string; cwd: string; tty: boolean; direct?: DirectExecPlan }
  | { op: "write"; session_id: number; chars: string }
  | { op: "poll" | "close"; session_id: number };

interface Poll {
  head: string;
  tail: string;
  tail_osc?: string | null;
  omitted_bytes: number;
  original_bytes: number;
  pending_stdin_bytes?: number;
  exit_code: number | null;
  failure: string | null;
  output_closed: boolean;
  log_available: boolean;
  log_truncated?: boolean;
}

export type { TerminalOutput } from "./output.ts";

type TerminalSessionInfo = {
  session_id: number;
  command: string;
  cwd: string;
  tty: boolean;
  status: "running" | "exited";
  exit_code: number | null;
};
type TerminalCloseStatus = "termination_requested" | "root_exited" | "already_closed" | "unconfirmed";

interface Session {
  id: number;
  cmd: string;
  tty: boolean;
  cwd: string;
  busy: boolean;
  closing?: boolean;
  pendingInputs: number;
  pendingInterrupts: number;
  lastUsed: number;
  deliveredBytes: number;
  /** A soft wrap can replay the last code point returned by a previous poll. */
  conPtyTail?: string;
  exitCode: number | null;
  exitDeadline?: number;
  terminationReason?: "ctrl_c";
  logPath: string;
  keepLog: boolean;
  logTruncated?: boolean;
  decoder: TerminalDecoder;
  waiters: Set<() => void>;
}

export function shellPath(): string {
  const executable = WINDOWS ? "pwsh.exe" : "bash";
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    const path = join(WINDOWS ? dir.replace(/^"|"$/g, "") : dir, executable);
    if (isAbsolute(path) && isExecutable(path)) return path;
  }
  throw new Error(WINDOWS
    ? "pi-prime terminal requires PowerShell 7 (pwsh.exe on PATH). Install via `winget install Microsoft.PowerShell`."
    : "pi-prime terminal requires bash (bash on PATH).");
}

/** A cancelled waiter must never release its still-active predecessor. */
async function withLock<T>(
  locks: Map<number, Promise<void>>,
  id: number,
  signal: AbortSignal | undefined,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = locks.get(id) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const current = previous.then(() => gate);
  locks.set(id, current);
  try {
    await abortable(previous, signal);
    signal?.throwIfAborted();
    return await operation();
  } finally {
    release();
    void current.then(() => {
      if (locks.get(id) === current) locks.delete(id);
    });
  }
}

const displayStoreKey = Symbol.for("pi-prime.terminal.modelDisplays");
const modelDisplays: WeakMap<TerminalOutput, FoldedDisplay> =
  ((globalThis as Record<symbol, unknown>)[displayStoreKey] as WeakMap<TerminalOutput, FoldedDisplay> | undefined)
  ?? (((globalThis as Record<symbol, unknown>)[displayStoreKey] = new WeakMap<TerminalOutput, FoldedDisplay>()) as WeakMap<TerminalOutput, FoldedDisplay>);

export function getModelDisplay(output: TerminalOutput): FoldedDisplay | undefined {
  return modelDisplays.get(output);
}

async function readBoundedLog(logPath: string, maxBytes: number): Promise<string | null> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(logPath, "r");
    const st = await handle.stat();
    if (!st.isFile() || st.size === 0 || st.size > maxBytes) return null;
    const buf = Buffer.allocUnsafe(maxBytes + 1);
    let total = 0;
    while (total < buf.length) {
      const { bytesRead } = await handle.read(buf, total, buf.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (total === 0 || total > maxBytes) return null;
    return plainText(buf.subarray(0, total).toString("utf8"));
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

export class TerminalRuntime {
  private readonly binary = resolveBinaryPath();
  private fs?: FsRuntime;
  private readonly shell: string;
  private readonly shellEnv: NodeJS.ProcessEnv;
  private readonly fastShutdown = new AbortController();
  private readonly pendingLaunches = new Set<Promise<TerminalOutput | null>>();
  private readonly child: ChildProcessWithoutNullStreams;
  readonly ready: Promise<void>;
  readonly sessions = new Map<number, Session>();
  // Keep closed IDs reserved for the lifetime of this runtime.
  private readonly usedIds = new Set<number>();
  private readonly outputDirectory: string;
  private readonly retainedLogs = new Set<string>();
  private readonly completed = new Map<number, { exitCode: number | null; terminationReason?: "ctrl_c"; fullOutputPath?: string; logTruncated?: boolean }>();
  private readonly locks = new Map<number, Promise<void>>();
  private readonly requests = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  private requestId = 0;
  private stopped = false;
  private failure?: Error;
  private shutdown?: Promise<void>;

  get failed(): boolean {
    return this.failure !== undefined;
  }

  async waitReady(signal?: AbortSignal): Promise<void> {
    return abortable(this.ready, signal);
  }

  list(): TerminalSessionInfo[] {
    return [...this.sessions.values()].sort((a, b) => b.lastUsed - a.lastUsed).map(session => ({
      session_id: session.id, command: session.cmd.replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 200),
      cwd: session.cwd, tty: session.tty, status: session.exitCode === null ? "running" : "exited", exit_code: session.exitCode,
    }));
  }

  private unknownSession(id: number): Error {
    const sessions = this.list();
    const shown = sessions.slice(0, 8);
    return new Error(`Unknown terminal session ${id}. ${shown.length
      ? `Recent sessions:\n${shown.map(s => `${s.session_id} (${s.status}${s.tty ? ", TTY" : ""}): ${s.command}`).join("\n")}`
      : "No terminal sessions are available."}\nUse terminal_sessions to list sessions; use exec_command to start a new command.`);
  }

  constructor() {
    this.shell = shellPath();
    this.outputDirectory = artifactDirectory("terminal");
    // WSL ps sees one row on pipe stdio. Supply height only, keeping command widths unbounded.
    this.shellEnv = {
      ...process.env, LINES: "30",
      PYTHONUNBUFFERED: process.env.PYTHONUNBUFFERED ?? "1",
      ...(WINDOWS ? {
        POWERSHELL_TELEMETRY_OPTOUT: process.env.POWERSHELL_TELEMETRY_OPTOUT ?? "1",
        WSLENV: [process.env.WSLENV, "LINES/u"].filter(Boolean).join(":"),
        // Python 3.13's Windows pyrepl loses non-BMP input. Limit this workaround
        // to terminal children and respect an explicitly selected REPL.
        PYTHON_BASIC_REPL: process.env.PYTHON_BASIC_REPL ?? "1",
        PYTHONUTF8: process.env.PYTHONUTF8 ?? "1",
      } : {}),
    };
    this.child = spawn(this.binary, [this.shell, this.outputDirectory], {
      stdio: "pipe", windowsHide: true, env: this.shellEnv,
    });
    let resolveReady!: () => void;
    let rejectReady!: (error: Error) => void;
    this.ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    const fail = (error: Error) => {
      if (this.failure) return;
      this.failure = error;
      rejectReady(error);
      for (const pending of this.requests.values()) pending.reject(error);
      this.requests.clear();
      for (const session of this.sessions.values()) this.notify(session.id);
      if (!this.stopped) {
        this.child.kill();
        void this.dispose().catch((err) => console.warn("[pi-prime] Terminal cleanup failed:", err));
      }
    };
    const timer = setTimeout(() => fail(new Error("pi-prime terminal native startup timed out")), 10_000);
    void this.ready.then(
      () => clearTimeout(timer),
      () => clearTimeout(timer),
    );
    const lines = createInterface({ input: this.child.stdout });
    lines.on("line", (line) => {
      try {
        const message = JSON.parse(line);
        if (message.event === "ready") {
          resolveReady();
        } else if (message.event === "output") {
          const session = this.sessions.get(message.session_id);
          if (session && message.exit_code !== undefined) session.exitCode = message.exit_code;
          this.notify(message.session_id);
        } else {
          const pending = this.requests.get(message.id);
          if (!pending) return;
          this.requests.delete(message.id);
          if (message.error) pending.reject(new Error(message.error));
          else pending.resolve(message.result);
        }
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)));
      }
    });
    let stderr = "";
    this.child.stderr.on("data", (bytes: Buffer) => {
      stderr = (stderr + bytes.toString()).slice(-4096);
    });
    this.child.on("error", fail);
    this.child.on("close", code => {
      const error = new Error(`pi-prime terminal native process exited (${code})${stderr ? `: ${stderr.trim()}` : ""}`);
      fail(error);
      lines.close();
    });
    this.child.stdin.on("error", fail);
    this.child.stdout.on("error", fail);
    this.child.stderr.on("error", fail);
    lines.on("error", fail);
  }

  private notify(id: number): void {
    for (const wake of this.sessions.get(id)?.waiters ?? []) wake();
  }

  private async request<T>(operation: Request, signal?: AbortSignal): Promise<T> {
    await this.waitReady(signal);
    // Honor cancellation up to dispatch, then wait for the bridge's reply.
    signal?.throwIfAborted();
    if (this.stopped || this.failure) throw this.failure ?? new Error("terminal session has ended");
    const id = ++this.requestId;
    return new Promise<T>((resolve, reject) => {
      this.requests.set(id, { resolve, reject });
      this.child.stdin.write(`${JSON.stringify({ id, ...operation })}\n`, (error) => {
        if (error) {
          this.requests.delete(id);
          reject(error);
        }
      });
    });
  }

  private getFs(): FsRuntime {
    if (this.stopped || this.failure) throw this.failure ?? new Error("terminal session has ended");
    if (!this.fs || this.fs.failed) this.fs = new FsRuntime(undefined, this.shell);
    return this.fs;
  }

  private allocId(): number {
    if (this.usedIds.size === 900_000) {
      throw new Error("terminal session IDs exhausted; reload to start a new runtime");
    }
    let id: number;
    do {
      id = randomInt(100_000, 1_000_000);
    } while (this.usedIds.has(id));
    this.usedIds.add(id);
    return id;
  }

  private pinSessionLog(session: Session): void {
    session.keepLog = true;
    this.retainedLogs.add(session.logPath);
  }

  private async open(cmd: string, cwd: string, tty: boolean, signal?: AbortSignal): Promise<Session> {
    // ID zero is reserved for allocation; waits on different sessions remain parallel.
    return withLock(this.locks, 0, signal, async () => {
      if (this.sessions.size >= MAX_SESSIONS) {
        const victim = [...this.sessions.values()]
          .filter((session) => session.exitCode !== null && !session.busy && !this.locks.has(session.id))
          .sort((a, b) => a.lastUsed - b.lastUsed)[0];
        if (!victim) {
          throw new Error(
            `All ${MAX_SESSIONS} terminal slots are in use. Use terminal_sessions to inspect them and close a selected session to free a slot. The command did not start.`,
          );
        }
        // A yielded command may have finished without anyone polling its output.
        this.pinSessionLog(victim);
        await this.close(victim.id);
        signal?.throwIfAborted();
      }
      const id = this.allocId();
      const direct =
        !tty && process.env.PI_PRIME_FAST_PATH !== "0" ? (planDirectExec(cmd, cwd) ?? undefined) : undefined;
      await this.request({ op: "spawn", session_id: id, cmd, cwd, tty, ...(direct ? { direct } : {}) }, signal);
      const session: Session = {
        id,
        cmd,
        tty,
        cwd,
        busy: true,
        pendingInputs: 0,
        pendingInterrupts: 0,
        lastUsed: performance.now(),
        deliveredBytes: 0,
        exitCode: null,
        logPath: join(this.outputDirectory, `${id}.log`),
        keepLog: false,
        decoder: new TerminalDecoder(),
        waiters: new Set(),
      };
      this.sessions.set(id, session);
      return session;
    });
  }

  private wait(session: Session, duration: number, signal?: AbortSignal): { promise: Promise<void>; stop: () => void } {
    let finish!: () => void;
    let timer: ReturnType<typeof setTimeout>;
    const promise = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const stop = () => {
      clearTimeout(timer);
      session.waiters.delete(stop);
      signal?.removeEventListener("abort", stop);
      finish();
    };
    session.waiters.add(stop);
    signal?.addEventListener("abort", stop, { once: true });
    timer = setTimeout(stop, Math.max(0, duration));
    if (signal?.aborted) stop();
    return { promise, stop };
  }

  private async maybeFoldOutput(
    session: Session,
    output: OutputBuffer,
    pollFailures: readonly string[],
    options: { cancelled?: boolean; logAvailable: boolean; outputClosed: boolean },
  ): Promise<FoldedDisplay | null> {
    const { cancelled, logAvailable, outputClosed } = options;
    const intent =
      !session.tty && !cancelled && output.maxBytes > 0 && logAvailable && !session.logTruncated
        ? classifyCommandIntent(session.cmd)
        : null;
    // A partial test report may consist entirely of a child's stdout. Its
    // eventual totals cannot correct a pass count already sent to the model.
    if (!intent || (intent === "test" && (!outputClosed || session.deliveredBytes !== 0))) return null;

    let source: string | null = null;
    if (!output.truncated) {
      source = output.text;
    } else if (session.deliveredBytes === 0 && outputClosed) {
      // Pin the log before awaiting disk I/O so a concurrent close() cannot unlink it mid-read.
      this.pinSessionLog(session);
      const rawLog = await readBoundedLog(session.logPath, MAX_FOLD_LOG_BYTES);
      if (rawLog !== null) {
        source = pollFailures.length ? `${rawLog}\n${pollFailures.join("\n")}` : rawLog;
      }
    }
    if (!source) return null;

    const folded = foldTerminalOutput(source, intent, output.maxBytes, output.originalBytes);
    if (folded) this.pinSessionLog(session);
    return folded;
  }

  private async collect(
    session: Session,
    started: number,
    yieldMs: number,
    maxTokens: number | undefined,
    signal: AbortSignal | undefined,
    options: {
      settleOutput: boolean;
      polling: boolean;
      interruptSent?: boolean;
      inputSent?: boolean;
      update?: (output: TerminalOutput) => void;
    },
  ): Promise<TerminalOutput> {
    const { settleOutput, polling, interruptSent, update } = options;
    const conPty = session.tty && process.platform === "win32";
    const output = new OutputBuffer(
      Math.min(MAX_OUTPUT_BYTES, (maxTokens ?? DEFAULT_OUTPUT_TOKENS) * 4),
      conPty,
      session.conPtyTail,
    );
    const deadline = performance.now() + yieldMs;
    let quietDeadline: number | undefined;
    // A display budget can discard a prompt or add a truncation marker.
    // Track visible text independently so max_output_tokens=0 still settles.
    let printedVisible = false;
    const append = (bytes: Buffer) => {
      const text = session.decoder.decode(bytes);
      if (text) printedVisible ||= hasVisibleTerminalText(text);
      output.append(Buffer.from(text));
    };
    let pendingStdinBytes = 0;
    let lastOutputUpdate = -Infinity;
    let lastHeartbeat = performance.now();
    let updatePending = false;
    let logAvailable = false;
    const pollFailures: string[] = [];
    const nextUpdateDeadline = () => {
      if (!update || yieldMs <= 0) return Infinity;
      if (updatePending) return lastOutputUpdate + 100;
      return Math.max(lastOutputUpdate, lastHeartbeat) + LIVE_HEARTBEAT_MS;
    };
    const result = ({
      exitCode,
      cancelled,
      final = true,
    }: { exitCode?: number; cancelled?: boolean; final?: boolean } = {}): TerminalOutput => {
      // A cancelled codemode wait may have already drained the native buffer.
      // Retain that session's log on final return, without letting transient streaming updates pin logs for short commands.
      if (
        final &&
        logAvailable &&
        (output.truncated || cancelled || (exitCode === undefined && output.originalBytes > 0))
      ) {
        this.pinSessionLog(session);
      }
      let text = output.text;
      if (session.tty) text = text.replace(/\n(?:[ \t]*\n){2,}$/, "\n");
      const wallTime = wallSeconds(started);
      const status: Pick<TerminalOutput, "session_id" | "stdin_pending_bytes" | "exit_code"> = {};
      if (exitCode === undefined) {
        status.session_id = session.id;
        if (pendingStdinBytes > 0) status.stdin_pending_bytes = pendingStdinBytes;
      } else {
        status.exit_code = exitCode;
      }

      const details: TerminalOutput = {
        wall_time_seconds: wallTime,
        output: text,
        ...status,
        original_token_count: Math.ceil(output.originalBytes / 4),
      };
      if (output.truncated) details.truncated = true;
      if (options.inputSent !== undefined) details.input_sent = options.inputSent;
      if (session.keepLog && logAvailable) details.full_output_path = session.logPath;
      if (session.keepLog && session.logTruncated) details.log_truncated = true;
      if (cancelled) details.cancelled = true;
      if (interruptSent) details.interrupt_sent = true;
      if (exitCode !== undefined && session.terminationReason) {
        details.termination_reason = session.terminationReason;
      }
      return details;
    };
    const finalize = async ({
      exitCode,
      cancelled,
      outputClosed = false,
    }: { exitCode?: number; cancelled?: boolean; outputClosed?: boolean } = {}): Promise<TerminalOutput> => {
      const folded = await this.maybeFoldOutput(session, output, pollFailures, {
        cancelled,
        logAvailable,
        outputClosed,
      });
      const completed = result({ exitCode, cancelled, final: true });
      if (conPty && completed.output) {
        session.conPtyTail = completed.output.slice(-2);
      }
      session.deliveredBytes += output.originalBytes;
      if (folded) modelDisplays.set(completed, folded);
      return completed;
    };
    while (true) {
      if (session.closing) {
        const partial = result();
        const recovery = partial.full_output_path
          ? (partial.log_truncated ? "Partial log: " : "Full output: ") + partial.full_output_path
          : partial.output;
        throw new Error(`Terminal session ${session.id} is closing.${recovery ? "\n" + recovery : ""}`);
      }
      // Cancellation can arrive after the native TTY accepted input but before the first poll.
      if (signal?.aborted && !session.tty) return await finalize({ cancelled: true });
      if (this.sessions.get(session.id) !== session) return this.completedResult(session.id, started);
      // Subscribe before polling so an output notification cannot be lost
      // between draining the native buffer and starting the wait.
      const before = performance.now();
      const rawUpdateAt = nextUpdateDeadline();
      const waitUntil = Math.min(
        deadline,
        session.exitDeadline ?? Infinity,
        quietDeadline ?? Infinity,
        rawUpdateAt <= before ? before + (updatePending ? 100 : LIVE_HEARTBEAT_MS) : rawUpdateAt,
      );
      const wait = this.wait(session, waitUntil - before, signal);
      try {
        const poll = await this.request<Poll>({ op: "poll", session_id: session.id });
        const inputDrained = pendingStdinBytes > 0 && !poll.pending_stdin_bytes;
        pendingStdinBytes = poll.pending_stdin_bytes ?? 0;
        logAvailable = poll.log_available;
        session.logTruncated = poll.log_truncated;
        const head = Buffer.from(poll.head, "base64");
        const tail = Buffer.from(poll.tail, "base64");
        output.originalBytes += poll.original_bytes;
        append(head);
        if (poll.omitted_bytes) {
          output.omit(poll.omitted_bytes);
          session.decoder = new TerminalDecoder(poll.tail_osc ?? "");
          let start = 0;
          while (start < tail.length && (tail[start] & 0xc0) === 0x80) start++;
          append(tail.subarray(start));
        } else append(tail);
        session.exitCode = poll.exit_code ?? session.exitCode;
        if (poll.failure) {
          pollFailures.push(poll.failure);
          output.append(Buffer.from(`\n${poll.failure}`));
        }
        if (signal?.aborted) return await finalize({ cancelled: true });
        if (session.exitCode !== null) {
          session.exitDeadline ??= performance.now() + 50;
          if (poll.output_closed || performance.now() >= session.exitDeadline) {
            output.append(Buffer.from(session.decoder.decode()));
            const completed = await finalize({ exitCode: session.exitCode, outputClosed: poll.output_closed });
            await this.closeLocked(session);
            return completed;
          }
        }
        const now = performance.now();
        // Screen controls alone are not a prompt. Settle only visible TTY output;
        // an explicit yield window still collects slow or multi-burst responses.
        if (pendingStdinBytes > 0) quietDeadline = undefined;
        else if (settleOutput && (poll.original_bytes > 0 || inputDrained) && printedVisible) quietDeadline = now + TTY_PAUSE_MS;
        updatePending ||= poll.original_bytes > 0;
        if (update) {
          if (updatePending && now - lastOutputUpdate >= 100) {
            lastOutputUpdate = lastHeartbeat = now;
            updatePending = false;
            update(result({ final: false }));
          } else if (!updatePending && yieldMs > 0 && now < deadline && now - Math.max(lastOutputUpdate, lastHeartbeat) >= LIVE_HEARTBEAT_MS) {
            lastHeartbeat = now;
            update(result({ final: false }));
          }
        }
        if (session.closing) continue;
        if (now >= deadline || now >= (quietDeadline ?? Infinity) || signal?.aborted) return await finalize({ cancelled: signal?.aborted });
        if (session.pendingInterrupts > 0 || (polling && session.pendingInputs > 0)) {
          const partial = await finalize();
          partial.preempted = true;
          return partial;
        }
        // Re-arm when the poll introduces an earlier exit, quiet or update deadline.
        if (waitUntil > Math.min(session.exitDeadline ?? Infinity, quietDeadline ?? Infinity, nextUpdateDeadline())) continue;
        await wait.promise;
      } finally {
        wait.stop();
      }
    }
  }

  // Keep this shell outside the bridge's job, with no pipes or log readers
  // that need to stay alive in Pi.
  private async launchDetached(cmd: string, cwd: string, started: number, signal?: AbortSignal): Promise<TerminalOutput> {
    await this.waitReady(signal);
    const path = join(this.outputDirectory, `${this.allocId()}.log`);
    const log = await open(path, "wx", 0o600);
    try {
      signal?.throwIfAborted();
      if (this.stopped || this.failure) throw this.failure ?? new Error("terminal session has ended");
      const env: NodeJS.ProcessEnv = { ...this.shellEnv, TERM: "dumb", NO_COLOR: "1", PAGER: "cat", GIT_PAGER: "cat" };
      // Cancellation after spawn must not lose the PID and invite a second launch.
      const pid = await startDetached({
        binary: this.binary, owner: this.child.pid!, shell: this.shell, cmd, cwd, env, log: log.fd, path,
      });
      this.retainedLogs.add(path);
      return {
        detached_pid: pid, full_output_path: path, output: "",
        original_token_count: 0, wall_time_seconds: wallSeconds(started),
      };
    } finally {
      await log.close().catch(() => {});
      if (!this.retainedLogs.has(path)) await rm(path, { force: true }).catch(() => {});
    }
  }

  /** An abort rejects only before launch. Detached launches always return their receipt. */
  async exec(options: {
    cmd: string;
    cwd: string;
    tty?: boolean;
    detach?: boolean;
    yield_time_ms?: number;
    max_output_tokens?: number;
    signal?: AbortSignal;
    update?: (output: TerminalOutput) => void;
  }): Promise<TerminalOutput> {
    const started = performance.now();
    validateUnicode(options.cmd, "cmd");
    validateUnicode(options.cwd, "cwd");
    options.signal?.throwIfAborted();
    if (options.detach !== undefined && typeof options.detach !== "boolean") throw new Error("detach must be a boolean.");
    if (options.detach) {
      if (options.tty) throw new Error("detach=true requires tty=false. Use a managed session for interactive commands.");
      if (this.stopped || this.failure) throw this.failure ?? new Error("terminal session has ended");
      const launch = this.launchDetached(options.cmd, options.cwd, started, options.signal);
      this.pendingLaunches.add(launch);
      try { return await launch; }
      finally { this.pendingLaunches.delete(launch); }
    }
    const waitMs = Math.min(MAX_WAIT_MS, Math.max(0, options.yield_time_ms ?? DEFAULT_WAIT_MS));
    const deadline = started + waitMs;
    if (!options.tty && waitMs > 0 && process.env.PI_PRIME_FAST_PATH !== "0") {
      const timeout = AbortSignal.timeout(waitMs);
      const signals = [this.fastShutdown.signal, timeout];
      if (options.signal) signals.push(options.signal);
      const request = tryExecuteFastPath(options.cmd, options.cwd, {
        fs: () => this.getFs(),
        maxTokens: options.max_output_tokens,
        signal: AbortSignal.any(signals),
        outputDirectory: this.outputDirectory,
        allocLogId: () => this.allocId(),
        retainLog: (path) => this.retainedLogs.add(path),
      });
      this.pendingLaunches.add(request);
      try {
        const output = await request;
        if (output) return output;
      } catch (error) {
        options.signal?.throwIfAborted();
        if (!timeout.aborted || this.stopped) throw error;
      } finally {
        this.pendingLaunches.delete(request);
      }
      options.signal?.throwIfAborted();
    }
    const session = await this.open(options.cmd, options.cwd, options.tty ?? false, options.signal);
    try {
      // Acquire the initial session lock BEFORE revealing session_id via update(),
      // so a listener that triggers write() cannot preempt exec's first collect or stall yield_time_ms=0.
      return await withLock(this.locks, session.id, undefined, () => {
        options.update?.(emptyRunningOutput(session.id, started));
        const remainingMs = Math.max(0, deadline - performance.now());
        return this.collect(session, started, remainingMs, options.max_output_tokens, options.signal, {
          settleOutput: session.tty && options.yield_time_ms === undefined,
          polling: true,
          update: options.update,
        });
      });
    } finally {
      session.busy = false;
      session.lastUsed = performance.now();
    }
  }

  /** An abort rejects with the signal's reason only before the session is reached; afterwards it resolves with cancelled=true. */
  async write(options: {
    session_id: number;
    chars?: string;
    interrupt?: boolean;
    yield_time_ms?: number;
    max_output_tokens?: number;
    signal?: AbortSignal;
    update?: (output: TerminalOutput) => void;
  }): Promise<TerminalOutput> {
    const started = performance.now();
    options.signal?.throwIfAborted();
    if (options.interrupt && options.chars) {
      throw new Error("Use interrupt=true without chars, or supply chars for input.");
    }
    // The native pipe backend treats a single ETX as termination, and
    // a TTY can interpret an embedded ETX as Ctrl+C before the app sees it.
    if (options.interrupt === false && options.chars?.includes("\x03")) {
      throw new Error("interrupt=false conflicts with a Ctrl+C character in chars. No input was sent. To interrupt, use interrupt=true without chars.");
    }
    const chars = options.interrupt ? "\u0003" : (options.chars ?? "");
    if (chars.length > 1 && chars.includes("\x03")) {
      throw new Error("Send Ctrl+C separately with interrupt=true. No input was sent.");
    }
    validateUnicode(chars, "chars");
    const session = this.sessions.get(options.session_id);
    if (!session) return this.completedResult(options.session_id, started, chars);
    if (session.closing) throw new Error(`Terminal session ${session.id} is closing.`);
    const defaultWait = DEFAULT_IO_WAIT_MS[chars ? "input" : session.tty ? "tty" : "pipe"];
    const yieldMs = Math.min(MAX_WAIT_MS, Math.max(0, options.yield_time_ms ?? defaultWait));
    const deadline = started + yieldMs;
    const interrupt = chars === "\u0003";
    const busy = (): TerminalOutput => ({
      ...emptyRunningOutput(session.id, started),
      read_in_progress: true,
      ...(chars && !interrupt && { input_sent: false }),
    });
    // A zero-wait input must never be sent later to a different prompt.
    // Ctrl+C keeps its preemptive path even while another call owns the lock.
    if (yieldMs === 0 && !interrupt && this.locks.has(session.id)) return busy();
    let pendingInput = chars.length > 0;
    // Input yields older pure polls; Ctrl+C also yields command-response waits.
    // Ticket counts preserve other queued inputs when one caller cancels.
    if (pendingInput) {
      session.pendingInputs++;
      if (interrupt) session.pendingInterrupts++;
      this.notify(session.id);
    }
    const withdraw = () => {
      if (!pendingInput) return;
      pendingInput = false;
      session.pendingInputs--;
      if (interrupt) session.pendingInterrupts--;
    };
    const contended = this.locks.has(session.id);
    let lockDeadline: number | undefined;
    let lockTimer: ReturnType<typeof setTimeout> | undefined;
    let lockSignal = options.signal;
    if (contended) {
      const lockTimeout = new AbortController();
      lockDeadline = interrupt && yieldMs === 0 ? started + DEFAULT_WAIT_MS : deadline;
      lockTimer = setTimeout(() => lockTimeout.abort(LOCK_WAIT_TIMEOUT), Math.max(0, lockDeadline - performance.now()));
      lockSignal = options.signal ? AbortSignal.any([options.signal, lockTimeout.signal]) : lockTimeout.signal;
    }
    try {
      return await withLock(this.locks, session.id, lockSignal, async () => {
        clearTimeout(lockTimer);
        // Re-check monotonic clock after lock handoff: a predecessor releasing on an overloaded
        // event loop can resume this microtask after lockDeadline before the timer callback fires.
        if (lockDeadline !== undefined && performance.now() >= lockDeadline) {
          throw LOCK_WAIT_TIMEOUT;
        }
        if (this.sessions.get(session.id) !== session) return this.completedResult(session.id, started, chars);
        if (session.closing) throw new Error(`Terminal session ${session.id} is closing.`);
        withdraw();
        session.busy = true;
        session.lastUsed = performance.now();
        try {
          let interruptSent = false;
          let inputSent: boolean | undefined;
          if (chars) {
            const written = await this.request<boolean>({ op: "write", session_id: session.id, chars });
            if (!interrupt) inputSent = written;
            interruptSent = interrupt && written;
            // Only pipe Ctrl+C confirms process-tree termination. A TTY may handle it and continue.
            if (interruptSent && !session.tty) session.terminationReason = "ctrl_c";
          }
          if (deadline > performance.now()) {
            options.update?.(emptyRunningOutput(session.id, started, interruptSent));
          }
          const collectMs = Math.max(0, deadline - performance.now());
          return await this.collect(session, started, collectMs, options.max_output_tokens, options.signal, {
            settleOutput: session.tty && options.yield_time_ms === undefined,
            polling: !chars,
            interruptSent,
            inputSent,
            update: options.update,
          });
        } finally {
          session.busy = false;
          session.lastUsed = performance.now();
        }
      });
    } catch (error) {
      if (error === LOCK_WAIT_TIMEOUT && !options.signal?.aborted) {
        if (this.sessions.get(session.id) !== session) return this.completedResult(session.id, started, chars);
        if (interrupt) throw new Error(`Timed out waiting for terminal session ${session.id}. Ctrl+C was not sent.`);
        return busy();
      }
      throw error;
    } finally {
      clearTimeout(lockTimer);
      withdraw();
    }
  }

  private completedResult(id: number, started: number, chars = ""): TerminalOutput {
    const completed = this.completed.get(id);
    if (!completed) throw this.unknownSession(id);
    if (completed.exitCode === null) {
      throw new Error(`Terminal session ${id} was closed. Start a new command with exec_command.`);
    }
    return {
      wall_time_seconds: wallSeconds(started),
      output: "",
      exit_code: completed.exitCode,
      original_token_count: 0,
      ...(chars && chars !== "\u0003" && { input_sent: false }),
      ...(completed.terminationReason ? { termination_reason: completed.terminationReason } : {}),
      ...(completed.fullOutputPath ? { full_output_path: completed.fullOutputPath } : {}),
      ...(completed.logTruncated ? { log_truncated: true } : {}),
    };
  }

  private completedCloseStatus(id: number): TerminalCloseStatus {
    const completed = this.completed.get(id);
    if (!completed) throw this.unknownSession(id);
    return completed.exitCode === null ? "already_closed" : "root_exited";
  }

  async close(id: number): Promise<TerminalCloseStatus> {
    const session = this.sessions.get(id);
    if (!session) return this.completedCloseStatus(id);
    // Wake the collector so it can retain drained bytes and release the lock
    // before the native session and its log disappear.
    session.closing = true;
    this.notify(id);
    return withLock(this.locks, id, undefined, async () => {
      if (!this.sessions.has(id)) return this.completedCloseStatus(id);
      try { return await this.closeLocked(session); }
      finally { session.closing = false; }
    });
  }

  private async closeLocked(session: Session): Promise<TerminalCloseStatus> {
    const id = session.id;
    const outcome = await this.request<{ termination_requested: boolean; exit_code: number | null } | null>({ op: "close", session_id: id });
    // A killed child's exit event can arrive before the close reply; explicit termination stays closed.
    const exitCode = outcome?.termination_requested ? null : outcome?.exit_code ?? session.exitCode;
    this.completed.set(id, { exitCode, terminationReason: session.terminationReason,
      ...(session.keepLog ? { fullOutputPath: session.logPath, logTruncated: session.logTruncated } : {}) });
    if (this.completed.size > MAX_SESSIONS) this.completed.delete(this.completed.keys().next().value!);
    this.sessions.delete(id);
    for (const wake of session.waiters) wake();
    if (!session.keepLog) await rm(session.logPath, { force: true });
    if (outcome) return outcome.termination_requested ? "termination_requested" : "root_exited";
    return exitCode === null ? "unconfirmed" : "root_exited";
  }

  private async finishLogs(): Promise<void> {
    for (const name of await readdir(this.outputDirectory)) {
      const path = join(this.outputDirectory, name);
      if (/^(?:\d+\.(?:log|ps1|sh)|spill-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.log)$/i.test(name) && !this.retainedLogs.has(path)) await rm(path, { force: true });
    }
    if (this.retainedLogs.size) {
      const now = new Date();
      await utimes(this.outputDirectory, now, now);
    } else await rmdir(this.outputDirectory);
  }

  dispose(): Promise<void> {
    if (this.shutdown) return this.shutdown;
    this.stopped = true;
    this.fastShutdown.abort(new Error("terminal session has ended"));
    this.shutdown = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => this.child.kill(), 3000);
      const finish = () => {
        clearTimeout(timer);
        this.child.off("exit", finish);
        this.child.off("close", finish);
        // Process exit, not a descendant-held pipe EOF, ends the bridge.
        this.child.stdin.destroy();
        this.child.stdout.destroy();
        this.child.stderr.destroy();
        Promise.all([this.fs?.dispose(), Promise.allSettled(this.pendingLaunches)])
          .then(() => this.finishLogs())
          .then(resolve, reject);
      };
      this.child.once("exit", finish);
      this.child.once("close", finish);
      if (this.child.pid === undefined || this.child.exitCode !== null || this.child.signalCode !== null) finish();
      else this.child.stdin.end();
    });
    return this.shutdown;
  }
}
