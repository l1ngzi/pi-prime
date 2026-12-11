import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { resolveBinaryPath } from "./runtime.ts";

import type {
  DuOptions,
  ShellGrepOptions,
  ShellGrepResult,
  ShellCulture,
  TreeQueryOptions,
  TreeQueryResult,
} from "./fs-types.ts";

export interface DuRow {
  path: string;
  is_dir: boolean;
  allocated_bytes: number;
  logical_bytes: number;
  file_count: number;
}
export interface DuResponse {
  backend: string;
  path: string;
  allocated_bytes: number;
  logical_bytes: number;
  file_count: number;
  dir_count: number;
  error_count: number;
  multiple_links?: boolean;
  elapsed_ms: number;
  entries: DuRow[];
}
export type ServiceState =
  | "absent"
  | "stopped"
  | "running"
  | "pending"
  | "disabled"
  | "other_account"
  | "custom"
  | "unknown";
export type PipeErrorKind = "access_denied" | "busy" | "timeout" | "unavailable";

export interface ServiceStatus {
  supported: boolean;
  installed: boolean;
  running: boolean;
  reachable: boolean;
  service_state?: ServiceState;
  pipe_error?: PipeErrorKind | null;
  supports_ensure?: boolean;
  managed?: boolean;
  strict_acl?: boolean | null;
  configured_strict_acl?: boolean | null;
  live_strict_acl?: boolean | null;
  version: string | null;
  binary_version: string;
  elevated: boolean;
  pipe: string;
}
type Operation =
  | ({ op: "tree_query"; path: string } & TreeQueryOptions)
  | ({ op: "shell_grep"; path: string; pattern: string } & ShellGrepOptions)
  | ({ op: "du"; path: string } & DuOptions)
  | { op: "service_status" };
/** Transport failure eligible for Pi's built-in fallback. Operation errors keep their own identity. */
export class FsBridgeError extends Error {}

interface Pending {
  send(): void;
  resolve(result: unknown): void;
  reject(error: Error): void;
}

export class FsRuntime {
  shellCulture?: ShellCulture;
  private readonly binary: string;
  private child?: ChildProcessWithoutNullStreams;
  private closed?: Promise<void>;
  private startupTimer?: NodeJS.Timeout;
  private ready = false;
  private stopped = false;
  private failure?: FsBridgeError;
  private nextId = 0;
  private readonly pending = new Map<number, Pending>();

  constructor(binary = resolveBinaryPath()) {
    this.binary = binary;
  }
  get failed(): boolean {
    return this.failure !== undefined;
  }

  private start() {
    const child = (this.child = spawn(this.binary, ["--fs-bridge"], { stdio: "pipe", windowsHide: true }));
    this.startupTimer = setTimeout(
      () => this.fail("Native filesystem bridge startup timed out"),
      10_000,
    ).unref();
    const lines = createInterface({ input: child.stdout });
    lines.on("line", (line) => {
      try {
        const msg = JSON.parse(line);
        if (msg.event === "ready") {
          if (this.ready || this.stopped) return;
          clearTimeout(this.startupTimer);
          this.shellCulture = msg.shellCulture;
          this.ready = true;
          for (const req of this.pending.values()) req.send();
          return;
        }
        if (!Number.isSafeInteger(msg.id) || !("result" in msg || typeof msg.error === "string")) {
          throw new Error("Invalid native filesystem response");
        }
        const req = this.pending.get(msg.id);
        // Cancellation acknowledgements and late replies have no waiter.
        if (typeof msg.error === "string") req?.reject(new Error(msg.error));
        else req?.resolve(msg.result);
      } catch (error) {
        this.fail(String(error));
      }
    });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-4096);
    });
    child.once("error", (error) => this.fail(error.message));
    child.stdin.on("error", (error) => this.fail(error.message));
    child.stdout.on("error", (error) => this.fail(error.message));
    child.stderr.on("error", (error) => this.fail(error.message));
    lines.on("error", (error) => this.fail(error.message));
    this.closed = new Promise((resolve) =>
      child.once("close", (code, signal) => {
        lines.close();
        resolve();
        this.fail(
          `Native filesystem bridge exited (${signal ?? code})${stderr.trim() ? `: ${stderr.trim()}` : ""}`,
        );
      }),
    );
  }

  private fail(message: string) {
    if (this.stopped) return;
    this.failure = new FsBridgeError(message);
    void this.dispose();
  }

  private send(message: { id: number } & (Operation | { op: "cancel"; target_id: number })) {
    try {
      this.child!.stdin.write(`${JSON.stringify(message)}\n`, (error) => {
        if (error) this.fail(error.message);
      });
    } catch (error) {
      this.fail(String(error));
    }
  }

  private async request<T>(op: Operation, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    if (this.stopped) throw this.failure ?? new Error("Filesystem session has ended");
    if (!this.child) {
      try {
        this.start();
      } catch (error) {
        this.fail(String(error));
        throw this.failure;
      }
    }
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      const cleanup = () => {
        this.pending.delete(id);
        signal?.removeEventListener("abort", abort);
      };
      const abort = () => {
        cleanup();
        if (this.ready) this.send({ id: ++this.nextId, op: "cancel", target_id: id });
        reject(signal!.reason);
      };
      const req: Pending = {
        send: () => this.send({ id, ...op }),
        resolve: (result) => {
          cleanup();
          resolve(result as T);
        },
        reject: (error) => {
          cleanup();
          reject(error);
        },
      };
      this.pending.set(id, req);
      signal?.addEventListener("abort", abort, { once: true });
      if (this.ready) req.send();
    });
  }

  treeQuery(path: string, options: TreeQueryOptions = {}, signal?: AbortSignal) {
    return this.request<TreeQueryResult>({ op: "tree_query", path, ...options }, signal);
  }
  shellGrep(path: string, pattern: string, options: ShellGrepOptions = {}, signal?: AbortSignal) {
    return this.request<ShellGrepResult>({ op: "shell_grep", path, pattern, ...options }, signal);
  }
  du(path: string, options: DuOptions = {}, signal?: AbortSignal) {
    return this.request<DuResponse>({ op: "du", path, ...options }, signal);
  }
  serviceStatus(signal?: AbortSignal) {
    return this.request<ServiceStatus>({ op: "service_status" }, signal);
  }

  async dispose(): Promise<void> {
    if (this.stopped) return this.closed;
    this.stopped = true;
    clearTimeout(this.startupTimer);
    const error = this.failure ?? new Error("Filesystem session has ended");
    for (const req of this.pending.values()) req.reject(error);
    const child = this.child;
    if (!child) return;
    child.stdin.end(); // EOF cancels native workers and releases the workspace watchers.
    const kill = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }, 2000).unref();
    try {
      await this.closed;
    } finally {
      clearTimeout(kill);
    }
  }
}

const run = promisify(execFile);

export async function probeServiceStatus(binary = resolveBinaryPath()): Promise<ServiceStatus> {
  const { stdout } = await run(binary, ["--service-status"], { windowsHide: true, timeout: 5000 });
  const status = JSON.parse(stdout);
  if (
    !status ||
    !["supported", "installed", "running", "reachable", "elevated"].every(
      (key) => typeof status[key] === "boolean",
    ) ||
    typeof status.binary_version !== "string" ||
    typeof status.pipe !== "string" ||
    !(status.version === null || typeof status.version === "string")
  )
    throw new Error("Invalid native filesystem service status");
  return status;
}

async function serviceCommand(
  binary: string,
  action: "--install-service" | "--ensure-service" | "--uninstall-service",
): Promise<void> {
  try {
    // Allow generous time for cross-process ensure mutex wait (60s) + Windows UAC secure-desktop
    // timeout (~120s) + elevated child bounded wait (120s) so Node never kills the waiter mid-mutation.
    await run(binary, [action], { windowsHide: true, timeout: 360_000 });
  } catch (error) {
    const failure = error as Error & { stderr?: string };
    throw new Error(failure.stderr?.trim() || failure.message, { cause: error });
  }
}

export function installMftService(binary = resolveBinaryPath()) {
  return serviceCommand(binary, "--install-service");
}
export function ensureMftServiceBinary(binary = resolveBinaryPath()) {
  return serviceCommand(binary, "--ensure-service");
}
export function uninstallMftService(binary = resolveBinaryPath()) {
  return serviceCommand(binary, "--uninstall-service");
}

export interface TerminalConfig {
  mftService: boolean;
}

export function terminalConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.PI_PRIME_TERMINAL_CONFIG?.trim() || join(getAgentDir(), "pi-prime-terminal.json");
}

export async function readTerminalConfig(
  path = terminalConfigPath(),
): Promise<TerminalConfig> {
  let contents: string;
  try {
    contents = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return { mftService: true };
    throw error;
  }
  const clean = contents.startsWith("\uFEFF") ? contents.slice(1) : contents;
  let parsed: unknown;
  try {
    parsed = JSON.parse(clean);
  } catch {
    throw new Error("expected valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("expected a JSON object");
  }
  const { mftService = true } = parsed as Record<string, unknown>;
  if (typeof mftService !== "boolean") {
    throw new Error("mftService must be a boolean");
  }
  return { mftService };
}

const SEMVER_RE =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function cmpDecimal(a: string, b: string): number {
  if (a.length !== b.length) return a.length < b.length ? -1 : 1;
  return a === b ? 0 : a < b ? -1 : 1;
}

export function compareSemver(a: string, b: string): number | null {
  const ma = SEMVER_RE.exec(a.trim());
  const mb = SEMVER_RE.exec(b.trim());
  if (!ma || !mb) return null;
  for (let i = 1; i <= 3; i++) {
    const diff = cmpDecimal(ma[i]!, mb[i]!);
    if (diff !== 0) return diff;
  }
  const pa = ma[4];
  const pb = mb[4];
  if (pa === pb) return 0;
  if (!pa) return 1;
  if (!pb) return -1;
  const ia = pa.split(".");
  const ib = pb.split(".");
  for (let i = 0; i < Math.max(ia.length, ib.length); i++) {
    if (i >= ia.length) return -1;
    if (i >= ib.length) return 1;
    if (ia[i] === ib[i]) continue;
    const na = /^(?:0|[1-9]\d*)$/.test(ia[i]!);
    const nb = /^(?:0|[1-9]\d*)$/.test(ib[i]!);
    if (na && nb) return cmpDecimal(ia[i]!, ib[i]!);
    if (na !== nb) return na ? -1 : 1;
    return ia[i]! < ib[i]! ? -1 : 1;
  }
  return 0;
}

export function isStrictAclRestartPending(status: ServiceStatus): boolean {
  return Boolean(
    status.reachable &&
      status.version !== null &&
      status.version === status.binary_version &&
      status.configured_strict_acl === true &&
      status.live_strict_acl !== true,
  );
}

export function isServiceActive(status: ServiceStatus): boolean {
  if (!status.reachable || status.version === null) return false;
  if (isStrictAclRestartPending(status)) return false;
  if (status.version === status.binary_version) return true;
  const cmp = compareSemver(status.version, status.binary_version);
  return cmp !== null && cmp >= 0;
}

export function isServiceOutdated(status: ServiceStatus): boolean {
  if (!status.reachable || status.version === null || status.version === status.binary_version) {
    return false;
  }
  const cmp = compareSemver(status.version, status.binary_version);
  return cmp !== null && cmp < 0;
}

export function isServiceNewer(status: ServiceStatus): boolean {
  if (!status.reachable || status.version === null || status.version === status.binary_version) {
    return false;
  }
  const cmp = compareSemver(status.version, status.binary_version);
  return cmp !== null && cmp > 0;
}

export function isUacCancelledError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /UAC elevation was cancelled by the user|ERROR_CANCELLED|\b1223\b/i.test(message);
}

export interface ServiceNoticeContext {
  hasUI?: boolean;
  mode?: string;
  ui?: {
    notify: (message: string, type?: "info" | "warning" | "error") => void;
  };
}

export function isInteractiveTui(
  ctx: ServiceNoticeContext,
  isTty: boolean = Boolean(process.stdin.isTTY && process.stdout.isTTY),
): boolean {
  // Require real interactive TUI + real stdin/stdout TTY so RPC, print/json,
  // and headless SDK/test hosts never pop UAC or auto-modify system services.
  return Boolean(ctx.hasUI && ctx.mode === "tui" && isTty);
}

export interface EnsureMftServiceDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  isTty?: boolean;
  configPath?: () => string;
  readConfig?: (path: string) => Promise<TerminalConfig>;
  probe?: () => Promise<ServiceStatus>;
  install?: () => Promise<void>;
  isActive?: () => boolean;
  canStartInstall?: () => boolean;
  signal?: AbortSignal;
}

export type EnsureMftServiceOutcome =
  | "skipped"
  | "disabled"
  | "unsupported"
  | "active"
  | "unreachable"
  | "installed"
  | "cancelled"
  | "config_error"
  | "failed";

export function formatServiceStatusSummary(
  status: ServiceStatus,
  options: { target?: string; configPath?: string; disableNote?: string; showUninstallOptOut?: boolean } = {},
): string {
  const { target, configPath, disableNote = "", showUninstallOptOut = false } = options;
  if (isServiceNewer(status)) {
    return `pi-prime-fs-svc is active ($MFT + USN, v${status.version}, newer than helper v${status.binary_version}).`;
  }
  if (isServiceActive(status)) {
    return `pi-prime-fs-svc is active ($MFT + USN, v${status.version}).`;
  }
  if (isStrictAclRestartPending(status)) {
    return `pi-prime-fs-svc requires a restart to apply configured --strict-acl policy (v${status.version}). Run /terminal fs install to restart.`;
  }
  if (isServiceOutdated(status)) {
    return `pi-prime-fs-svc is outdated (running v${status.version}, helper v${status.binary_version}). Run /terminal fs install to update.`;
  }
  if (status.reachable && status.version) {
    return `pi-prime-fs-svc is active ($MFT + USN, custom v${status.version}, helper v${status.binary_version}).`;
  }
  if (status.service_state === "pending") {
    return `pi-prime-fs-svc is currently starting or stopping.${disableNote}`;
  }
  if (status.service_state === "disabled") {
    return `pi-prime-fs-svc is disabled. Run /terminal fs install to re-enable it.${disableNote}`;
  }
  if (status.service_state === "other_account") {
    return `pi-prime-fs-svc is registered for another Windows account. Run /terminal fs install to reinstall for your account.${disableNote}`;
  }
  if (status.service_state === "custom") {
    return `pi-prime-fs-svc uses a custom SCM configuration and is not managed automatically. Run /terminal fs install to replace it.${disableNote}`;
  }
  if (status.service_state === "unknown") {
    return `pi-prime-fs-svc status could not be queried from SCM.${disableNote}`;
  }
  if (status.running && !status.reachable) {
    if (status.pipe_error === "access_denied") {
      return `pi-prime-fs-svc is running for another Windows account. Run /terminal fs install to reinstall for your account.${disableNote}`;
    }
    if (status.pipe_error === "busy" || status.pipe_error === "timeout") {
      return `pi-prime-fs-svc is running, but its metadata pipe is temporarily busy.${disableNote}`;
    }
    return `pi-prime-fs-svc is running, but its metadata pipe is unreachable. Run /terminal fs install to repair.${disableNote}`;
  }
  if (!status.supported) return "";
  if (target === "uninstall") {
    return `pi-prime-fs-svc uninstalled.${showUninstallOptOut && configPath ? ` To prevent automatic reinstallation on startup, set {"mftService": false} in ${configPath}.` : ""}`;
  }
  return `pi-prime-fs-svc is ${status.installed ? "stopped" : "not installed"}.${disableNote}`;
}

export async function ensureMftService(
  ctx: ServiceNoticeContext,
  deps: EnsureMftServiceDeps = {},
): Promise<EnsureMftServiceOutcome> {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  if (platform !== "win32" || !isInteractiveTui(ctx, deps.isTty)) return "skipped";
  if (env.PI_PRIME_FAST_PATH === "0" || env.PI_PRIME_MFT_SERVICE === "0") return "disabled";

  const cancelled = () => Boolean(deps.signal?.aborted || (deps.isActive && !deps.isActive()));
  const notify = (message: string, level: "info" | "warning" | "error") => {
    if (cancelled()) return;
    ctx.ui?.notify(message, level);
  };

  if (cancelled()) return "skipped";
  const path = (deps.configPath ?? (() => terminalConfigPath(env)))();
  let config: TerminalConfig;
  try {
    config = await (deps.readConfig ?? readTerminalConfig)(path);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    notify(
      `[pi-prime] Invalid terminal config (${path}): ${detail}. Skipping automatic Windows $MFT service installation.`,
      "warning",
    );
    return cancelled() ? "skipped" : "config_error";
  }
  if (cancelled()) return "skipped";
  if (!config.mftService) return "disabled";

  const probe = deps.probe ?? (() => probeServiceStatus());
  const usingDefaultInstaller = !deps.install;
  const install = deps.install ?? (() => ensureMftServiceBinary());
  let status: ServiceStatus;
  try {
    status = await probe();
  } catch (error) {
    if (cancelled()) return "skipped";
    const detail = error instanceof Error ? error.message : String(error);
    notify(
      `[pi-prime] Could not check Windows $MFT service status (${detail}). Native parallel queries remain active.`,
      "warning",
    );
    return "failed";
  }
  if (cancelled()) return "skipped";
  if (!status.supported) return "unsupported";
  if (isServiceActive(status)) return "active";

  const disableHint = `To disable automatic installation on startup, set {"mftService": false} in ${path}.`;

  // If PI_PRIME_TERMINAL_BIN points at an older helper binary without `--ensure-service`,
  // warn clearly instead of failing with an obscure bridge CLI error.
  if (usingDefaultInstaller && status.supports_ensure === false) {
    notify(
      `Installed native helper (v${status.binary_version}) does not support automatic Windows $MFT service setup. Update pi-prime or run /terminal fs install. ${disableHint}`,
      "warning",
    );
    return "unsupported";
  }

  // If SCM access was denied, the service is transitioning, or SCM shows an admin-disabled,
  // other-account, or custom-configured service, never pop UAC or overwrite it automatically.
  if (
    status.service_state === "pending" ||
    status.service_state === "unknown" ||
    status.service_state === "disabled" ||
    status.service_state === "other_account" ||
    status.service_state === "custom"
  ) {
    const suffix =
      status.service_state === "pending" || status.service_state === "unknown"
        ? "Native parallel queries remain active."
        : `Native parallel queries remain active. ${disableHint}`;
    notify(`${formatServiceStatusSummary(status)} ${suffix}`, "warning");
    return "unreachable";
  }

  // Never automatically hijack a running service whose pipe is unreachable.
  if (status.running && !status.reachable) {
    notify(
      `${formatServiceStatusSummary(status)} Native parallel queries remain active. ${disableHint}`,
      "warning",
    );
    return "unreachable";
  }

  // If a reachable outdated service uses a custom SCM account/start-type/image, leave replacement
  // to explicit `/terminal fs install` instead of popping UAC and overwriting admin settings.
  if (status.managed === false) {
    notify(
      `pi-prime-fs-svc uses a custom SCM configuration (running v${status.version ?? "unknown"}, helper v${status.binary_version}) and will not be updated automatically. Run /terminal fs install to replace it. ${disableHint}`,
      "warning",
    );
    return "unreachable";
  }

  // If the reachable service reports a non-semver version that differs from this helper,
  // do not overwrite it automatically; leave replacement to explicit /terminal fs install.
  if (
    status.reachable &&
    status.version &&
    !isServiceOutdated(status) &&
    !isStrictAclRestartPending(status)
  ) {
    notify(
      `Windows NTFS $MFT service (pi-prime-fs-svc) is running custom version ${status.version} (helper v${status.binary_version}). Run /terminal fs install to replace it.`,
      "warning",
    );
    return "unreachable";
  }

  if (deps.canStartInstall && !deps.canStartInstall()) return "skipped";

  const updating = isServiceOutdated(status);
  notify(
    updating
      ? `Updating Windows NTFS $MFT service (pi-prime-fs-svc ${status.version} -> ${status.binary_version})...`
      : status.installed
        ? "Starting Windows NTFS $MFT service (pi-prime-fs-svc)..."
        : "Installing Windows NTFS $MFT service (pi-prime-fs-svc)...",
    "info",
  );

  try {
    await install();
    if (cancelled()) return "installed";
    const verified = await probe();
    if (isServiceActive(verified)) {
      notify(`pi-prime-fs-svc is active ($MFT + USN, v${verified.version}).`, "info");
      return "installed";
    }
    if (verified.running && !verified.reachable) {
      notify(
        `${formatServiceStatusSummary(verified)} Native parallel queries remain active. ${disableHint}`,
        "warning",
      );
      return "unreachable";
    }
    notify(
      `pi-prime-fs-svc did not become active (it may be disabled or owned by another account). Native parallel queries remain active. ${disableHint}`,
      "warning",
    );
    return "failed";
  } catch (error) {
    if (isUacCancelledError(error)) {
      notify(
        `Windows NTFS $MFT service installation was cancelled. Native parallel queries remain active. ${disableHint}`,
        "warning",
      );
      return "cancelled";
    }
    const detail = error instanceof Error ? error.message : String(error);
    notify(
      `Windows NTFS $MFT service installation failed: ${detail}. Native parallel queries remain active. ${disableHint}`,
      "warning",
    );
    return "failed";
  }
}
