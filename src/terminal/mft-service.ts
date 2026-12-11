import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { getAgentDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isRecord } from "../utils.ts";
import { resolveBinaryPath } from "./runtime.ts";

type ServiceState =
  | "absent"
  | "stopped"
  | "running"
  | "pending"
  | "disabled"
  | "other_account"
  | "custom"
  | "unknown";
type PipeErrorKind = "access_denied" | "busy" | "timeout" | "unavailable";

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

interface TerminalConfig {
  mftService: boolean;
}

interface ServiceNoticeContext {
  hasUI?: boolean;
  mode?: string;
  ui?: {
    notify: (message: string, type?: "info" | "warning" | "error") => void;
  };
}

interface EnsureMftServiceDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  isTty?: boolean;
  configPath?: () => string;
  readConfig?: (path: string) => Promise<TerminalConfig>;
  probe?: () => Promise<ServiceStatus>;
  install?: () => Promise<void>;
  canStartInstall?: () => boolean;
  signal?: AbortSignal;
}

type EnsureMftServiceOutcome =
  | "skipped"
  | "disabled"
  | "unsupported"
  | "active"
  | "unreachable"
  | "installed"
  | "cancelled"
  | "config_error"
  | "failed";

type MftNotify = (message: string, level?: "info" | "warning" | "error") => void;

type MftAutoInstallState = {
  controller: AbortController;
  promise: Promise<EnsureMftServiceOutcome>;
  ownerSession?: ExtensionContext["sessionManager"];
  notify?: MftNotify;
  pendingNotice?: { message: string; level?: "info" | "warning" | "error" };
  retryOnBind?: boolean;
  settled?: boolean;
  manualTail: Promise<void>;
  activeManualOps: number;
  coalescedInstall?: Promise<ServiceStatus>;
};

export interface MftServiceControllerDeps {
  windows?: boolean;
  env?: NodeJS.ProcessEnv;
  isInteractiveTui?: (ctx: ServiceNoticeContext) => boolean;
  ensureMftService?: typeof ensureMftService;
  probeServiceStatus?: () => Promise<ServiceStatus>;
  installMftService?: () => Promise<void>;
  uninstallMftService?: () => Promise<void>;
  terminalConfigPath?: (env?: NodeJS.ProcessEnv) => string;
  readTerminalConfig?: (path?: string) => Promise<TerminalConfig>;
}

const mftKey = Symbol.for("pi-prime.terminal.mftAutoInstall");
const processState = globalThis as typeof globalThis & {
  [mftKey]?: MftAutoInstallState;
};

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
  ) {
    throw new Error("Invalid native filesystem service status");
  }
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

function installMftService(binary = resolveBinaryPath()): Promise<void> {
  return serviceCommand(binary, "--install-service");
}

function ensureMftServiceBinary(binary = resolveBinaryPath()): Promise<void> {
  return serviceCommand(binary, "--ensure-service");
}

function uninstallMftService(binary = resolveBinaryPath()): Promise<void> {
  return serviceCommand(binary, "--uninstall-service");
}

export function terminalConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.PI_PRIME_TERMINAL_CONFIG?.trim() || join(getAgentDir(), "pi-prime-terminal.json");
}

export async function readTerminalConfig(path = terminalConfigPath()): Promise<TerminalConfig> {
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
  if (!isRecord(parsed)) {
    throw new Error("expected a JSON object");
  }
  const { mftService = true } = parsed;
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

function isStrictAclRestartPending(status: ServiceStatus): boolean {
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

function isServiceOutdated(status: ServiceStatus): boolean {
  if (!status.reachable || status.version === null || status.version === status.binary_version) {
    return false;
  }
  const cmp = compareSemver(status.version, status.binary_version);
  return cmp !== null && cmp < 0;
}

function isServiceNewer(status: ServiceStatus): boolean {
  if (!status.reachable || status.version === null || status.version === status.binary_version) {
    return false;
  }
  const cmp = compareSemver(status.version, status.binary_version);
  return cmp !== null && cmp > 0;
}

function isUacCancelledError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /UAC elevation was cancelled by the user|ERROR_CANCELLED|\b1223\b/i.test(message);
}

export function isInteractiveTui(
  ctx: ServiceNoticeContext,
  isTty: boolean = Boolean(process.stdin.isTTY && process.stdout.isTTY),
): boolean {
  // Require real interactive TUI + real stdin/stdout TTY so RPC, print/json,
  // and headless SDK/test hosts never pop UAC or auto-modify system services.
  return Boolean(ctx.hasUI && ctx.mode === "tui" && isTty);
}

function formatServiceStatusSummary(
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

  const cancelled = () => Boolean(deps.signal?.aborted);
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
  if (usingDefaultInstaller && status.supports_ensure !== true) {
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

export function createMftServiceController(deps: MftServiceControllerDeps = {}) {
  const windows = deps.windows ?? process.platform === "win32";
  const env = deps.env ?? process.env;
  const checkInteractiveTui = deps.isInteractiveTui ?? isInteractiveTui;
  const runEnsure = deps.ensureMftService ?? ensureMftService;
  const probe = deps.probeServiceStatus ?? (() => probeServiceStatus());
  const install = deps.installMftService ?? (() => installMftService());
  const uninstall = deps.uninstallMftService ?? (() => uninstallMftService());
  const getConfigPath = deps.terminalConfigPath ?? terminalConfigPath;
  const loadConfig = deps.readTerminalConfig ?? readTerminalConfig;

  const cleanupIfIdle = (state: MftAutoInstallState) => {
    if (
      state.controller.signal.aborted &&
      state.ownerSession === undefined &&
      state.settled &&
      state.activeManualOps === 0 &&
      processState[mftKey] === state
    ) {
      delete processState[mftKey];
    }
  };

  const startStartupMftCheck = (ctx: ExtensionContext, waitBeforeStart?: Promise<unknown>) => {
    const controller = new AbortController();
    const state: MftAutoInstallState = {
      controller,
      ownerSession: ctx.sessionManager,
      notify: (message, level) => ctx.ui.notify(message, level),
      promise: Promise.resolve("skipped"),
      manualTail: Promise.resolve(),
      activeManualOps: 0,
    };
    const noticeCtx: ServiceNoticeContext = {
      hasUI: ctx.hasUI,
      mode: ctx.mode,
      ui: {
        notify(message, level) {
          if (state.notify) state.notify(message, level);
          else if (!controller.signal.aborted) state.pendingNotice = { message, level };
        },
      },
    };
    state.promise = (async (): Promise<EnsureMftServiceOutcome> => {
      if (waitBeforeStart) await waitBeforeStart.catch(() => {});
      if (controller.signal.aborted) return "skipped";
      return await runEnsure(noticeCtx, {
        signal: controller.signal,
        canStartInstall: () => Boolean(state.notify),
      });
    })().catch((error) => {
      console.warn("[pi-prime] Windows $MFT service check failed:", error);
      return "failed" as const;
    });
    processState[mftKey] = state;
    void state.promise.then((outcome) => {
      state.settled = true;
      // If skipped only because UI detached during /new, /resume, /fork, or /reload before install began,
      // keep a retry marker so the next interactive TUI bind completes the check once.
      if (
        outcome === "skipped" &&
        !controller.signal.aborted &&
        !state.pendingNotice &&
        processState[mftKey] === state
      ) {
        state.retryOnBind = true;
      }
      cleanupIfIdle(state);
    });
  };

  const getOrCreateMftState = (ownerSession?: ExtensionContext["sessionManager"]): MftAutoInstallState => {
    let state = processState[mftKey];
    if (!state) {
      const controller = new AbortController();
      controller.abort();
      state = {
        controller,
        ownerSession,
        settled: true,
        promise: Promise.resolve("skipped"),
        manualTail: Promise.resolve(),
        activeManualOps: 0,
      };
      processState[mftKey] = state;
    }
    return state;
  };

  const settleStartupMftCheck = async (state: MftAutoInstallState): Promise<EnsureMftServiceOutcome> => {
    state.notify = undefined;
    state.pendingNotice = undefined;
    state.retryOnBind = false;
    state.controller.abort();
    return await state.promise.catch(() => "failed" as const);
  };

  const enqueueManualOp = <T>(holder: MftAutoInstallState, op: () => Promise<T>): Promise<T> => {
    holder.activeManualOps++;
    const runOp = holder.manualTail.catch(() => {}).then(op);
    holder.manualTail = runOp.then(
      () => {},
      () => {},
    );
    return runOp.finally(() => {
      holder.activeManualOps--;
      cleanupIfIdle(holder);
    });
  };

  return {
    onSessionStart(reason: string, ctx: ExtensionContext): void {
      if (!windows || !checkInteractiveTui(ctx)) return;
      const existing = processState[mftKey];
      if (existing?.controller.signal.aborted) {
        // Previous session quit mid-probe, mid-install, or with a manual op still winding down.
        // Never let a fresh TUI startup inherit the aborted state; chain a clean check after any in-flight work.
        if (reason === "startup" && existing.ownerSession === undefined) {
          startStartupMftCheck(ctx, Promise.allSettled([existing.promise, existing.manualTail]));
        }
      } else if (existing?.retryOnBind && existing.activeManualOps === 0) {
        startStartupMftCheck(ctx);
      } else if (existing) {
        // Rebind notifications to the active TUI session and flush any notice buffered across reload/switch.
        existing.ownerSession = ctx.sessionManager;
        existing.notify = (message, level) => ctx.ui.notify(message, level);
        if (existing.pendingNotice) {
          const { message, level } = existing.pendingNotice;
          existing.pendingNotice = undefined;
          existing.notify(message, level);
        }
      } else if (reason === "startup" || reason === "reload") {
        startStartupMftCheck(ctx);
      }
    },

    onSessionShutdown(reason: string, ctx: ExtensionContext): void {
      const pending = processState[mftKey];
      if (!pending || pending.ownerSession !== ctx.sessionManager) return;
      pending.notify = undefined;
      if (reason === "quit") {
        pending.ownerSession = undefined;
        pending.pendingNotice = undefined;
        pending.retryOnBind = false;
        pending.controller.abort();
        // Keep the handle alive until any in-flight native installer or manual command finishes.
        cleanupIfIdle(pending);
      }
    },

    async runFsCommand(target: string | undefined, ctx: ExtensionContext): Promise<void> {
      if (!windows && target && target !== "status") {
        ctx.ui.notify(
          "Native parallel filesystem queries are active by default. The optional NTFS service is available on Windows.",
          "info",
        );
        return;
      }
      let status: ServiceStatus;
      if (target === "install") {
        const holder = getOrCreateMftState(ctx.sessionManager);
        if (holder.coalescedInstall) {
          status = await holder.coalescedInstall;
        } else {
          const startupWasInFlight = !holder.settled;
          const runInstall = enqueueManualOp(holder, async (): Promise<ServiceStatus> => {
            const startupOutcome = await settleStartupMftCheck(holder);
            // Only reuse the startup auto-install if it was actively in flight when `/terminal fs install`
            // was invoked; once startup has settled, explicit `/terminal fs install` always reinstalls.
            if (startupWasInFlight && startupOutcome === "installed") {
              const verified = await probe();
              if (isServiceActive(verified)) return verified;
            }
            await install();
            const verified = await probe();
            if (!isServiceActive(verified)) {
              throw new Error("pi-prime-fs-svc was installed but its metadata pipe is unavailable.");
            }
            return verified;
          });
          holder.coalescedInstall = runInstall;
          try {
            status = await runInstall;
          } finally {
            if (holder.coalescedInstall === runInstall) holder.coalescedInstall = undefined;
          }
        }
      } else if (target === "uninstall") {
        const holder = getOrCreateMftState(ctx.sessionManager);
        // Clear any tail-coalesced install so a later install queues strictly after this uninstall.
        holder.coalescedInstall = undefined;
        status = await enqueueManualOp(holder, async (): Promise<ServiceStatus> => {
          await settleStartupMftCheck(holder);
          await uninstall();
          const verified = await probe();
          if (verified.installed) throw new Error("pi-prime-fs-svc is still registered.");
          return verified;
        });
      } else {
        status = await probe();
      }
      const configPath = getConfigPath(env);
      const envDisabled = env.PI_PRIME_FAST_PATH === "0" || env.PI_PRIME_MFT_SERVICE === "0";
      const configDisabled = !(await loadConfig(configPath).then(
        (config) => config.mftService,
        () => true,
      ));
      const disableNote = configDisabled
        ? ` Auto-install is disabled in ${configPath}.`
        : envDisabled
          ? " Auto-install is disabled by environment variable."
          : "";
      const state = formatServiceStatusSummary(status, {
        target,
        configPath,
        disableNote,
        showUninstallOptOut: !(configDisabled || envDisabled),
      });
      ctx.ui.notify(
        ["Native parallel filesystem queries are active by default.", state].filter(Boolean).join(" "),
        "info",
      );
    },
  };
}
