import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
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
export interface ServiceStatus {
  supported: boolean;
  installed: boolean;
  running: boolean;
  reachable: boolean;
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
  action: "--install-service" | "--uninstall-service",
): Promise<void> {
  try {
    await run(binary, [action], { windowsHide: true, timeout: 120_000 });
  } catch (error) {
    const failure = error as Error & { stderr?: string };
    throw new Error(failure.stderr?.trim() || failure.message, { cause: error });
  }
}

export function installMftService(binary = resolveBinaryPath()) {
  return serviceCommand(binary, "--install-service");
}
export function uninstallMftService(binary = resolveBinaryPath()) {
  return serviceCommand(binary, "--uninstall-service");
}
