import {
  createBashToolDefinition,
  createPowerShellToolDefinition,
  type ExtensionAPI, type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { resolveFilePath } from "../file-contract.ts";
import { addSourceContext, type DiagnosticCommand } from "./diagnostics.ts";
import { manageDetached, remindDetached } from "./detached.ts";
import { terminalOutputSchema } from "./output.ts";
import { execRenderers, ioRenderers } from "./render.ts";
import {
  DEFAULT_IO_WAIT_MS, DEFAULT_OUTPUT_TOKENS, DEFAULT_WAIT_MS, getModelDisplay, MAX_WAIT_MS,
  NATIVE_INSTALLER, resolveBinaryPath, shellPath, TerminalRuntime, type TerminalOutput,
} from "./runtime.ts";

const waitTime = (description: string) => Type.Optional(Type.Integer({ minimum: 0, description }));
const budget = Type.Optional(Type.Integer({
  minimum: 0,
  description: `Visible output budget including truncation markers (4 bytes/token, default ${DEFAULT_OUTPUT_TOKENS}, max 1 MiB). original_token_count includes controls. Keeps both ends when space permits. 0 discards collected output. Use terminal_sessions to check status without consuming output.`,
}));
const reloadKey = Symbol.for("pi-prime.terminal.reload");
const processState = globalThis as typeof globalThis & {
  [reloadKey]?: WeakMap<ExtensionContext["sessionManager"], { runtime: TerminalRuntime; timer: NodeJS.Timeout }>;
};
const reloads = processState[reloadKey] ??= new WeakMap();
const closeNotes = {
  termination_requested: "Requested termination of the managed process tree.",
  root_exited: "The root already exited. Background descendants may still be running.",
  already_closed: "This terminal handle was already closed.",
  unconfirmed: "The handle closed. Process termination could not be confirmed by the native bridge.",
} as const;

function assertInt(value: number | undefined, name: string, min: number): void {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < min)) {
    throw new Error(`${name} must be an integer >= ${min} (got ${value}).`);
  }
}

function assertRequiredInt(value: number | undefined, name: string, min: number): void {
  if (value === undefined || !Number.isSafeInteger(value) || value < min) {
    throw new Error(`${name} must be an integer >= ${min} (got ${value}).`);
  }
}


function result(output: TerminalOutput) {
  let status: string;
  if (output.detached_pid !== undefined) {
    status = `Detached · PID ${output.detached_pid} · check readiness separately`;
  } else if (output.read_in_progress) {
    status = `Another call is collecting output · session_id=${output.session_id} · nothing read by this call`;
  } else if (output.session_id !== undefined) {
    const state = output.cancelled ? "Wait cancelled; session available" : "Running";
    status = `${state} · session_id=${output.session_id}`;
  } else if (output.termination_reason === "ctrl_c") {
    status = `Terminated (Ctrl+C) · exit ${output.exit_code}`;
  } else {
    status = `Exit ${output.exit_code}`;
  }
  if (output.interrupt_sent && !output.termination_reason) status += " · Ctrl+C sent";
  if (output.input_sent === false) status += output.read_in_progress ? " · input not sent" : " · process exited before input was sent";
  if (output.input_sent) status += " · terminal accepted input";
  if (output.preempted) status += " · wait yielded to pending input";
  if (output.stdin_pending_bytes) status += ` · ${output.stdin_pending_bytes} stdin bytes pending`;
  const display = getModelDisplay(output);
  const text = [
    status,
    display
      ? `${display.summary}${display.truncated ? " (output truncated)." : "."}`
      : output.truncated ? `Output truncated (~${output.original_token_count} tokens).` : "",
    output.full_output_path ? `${output.detached_pid ? "Live log" : output.log_truncated ? "Partial log" : "Full output"}: ${output.full_output_path}` : "",
    (display ? display.text : output.output).replaceAll("\0", "␀"),
    output.source_context,
  ].filter(Boolean).join("\n");
  return {
    content: [{ type: "text" as const, text }],
    details: output,
    structuredContent: output,
    isError: output.exit_code !== undefined && output.exit_code !== 0,
  };
}

// The runtime rejects with the abort reason only before a command launches or input reaches its
// session; later cancellation resolves with cancelled=true. Say which side of that line a call ended on.
async function explainEarlyCancel(operation: Promise<TerminalOutput>, signal: AbortSignal | undefined, message: string): Promise<TerminalOutput> {
  try {
    return await operation;
  } catch (error) {
    throw signal?.aborted && error === signal.reason ? new Error(message, { cause: error }) : error;
  }
}

export default function betterTerminal(pi: ExtensionAPI): void {
  const problems: string[] = [];
  for (const probe of [resolveBinaryPath, shellPath]) {
    try { probe(); } catch (error) { problems.push(error instanceof Error ? error.message : String(error)); }
  }
  if (problems.length) {
    const message = `[pi-prime] Native terminal skipped. ${problems.join(" ")} Pi's built-in shell tools are available. To install the helper, run node "${NATIVE_INSTALLER}".`;
    let warned = false;
    pi.on("session_start", (_event, ctx) => {
      if (warned) return;
      warned = true;
      if (ctx.hasUI) ctx.ui.notify(message, "warning");
      else console.warn(message);
    });
    return;
  }
  const windows = process.platform === "win32";
  const shell = windows ? "PowerShell" : "Bash";
  let runtime: TerminalRuntime | undefined;
  let ended = false;
  const get = async (signal?: AbortSignal) => {
    signal?.throwIfAborted();
    if (ended) throw new Error("terminal session has ended");
    if (!runtime || runtime.failed) runtime = new TerminalRuntime();
    const active = runtime;
    await active.waitReady(signal);
    return active;
  };
  const stop = async () => {
    ended = true;
    const active = runtime;
    runtime = undefined;
    await active?.dispose();
  };
  // Hidden exposure keeps the built-in shell tools out of both the model and codemode loadouts.
  pi.registerTool({ ...createBashToolDefinition(process.cwd()), exposure: "hidden" });
  pi.registerTool({ ...createPowerShellToolDefinition(process.cwd()), exposure: "hidden" });

  pi.registerTool({
    name: "exec_command",
    label: shell,
    description: [
      `Run ${windows ? "PowerShell 7" : "Bash"} commands without loading a profile. Shell variables and directory changes are local to each exec_command. Set workdir as needed. Output combines stdout and stderr as received.`,
      "yield_time_ms limits only the current wait. Set yield_time_ms=0 to return promptly while the command stays managed by this session.",
      "Use terminal_io with a returned session_id to collect further output or interrupt the command. Set tty=true at launch to enable interactive input.",
      "exit_code reports the final shell status. A nonzero value can represent an expected result under the command's own conventions.",
      "For a process that must outlive the session, set detach=true and pass its foreground command. A detached_pid confirms launch. Verify readiness separately.",
    ].join("\n"),
    promptSnippet: `Run ${shell} commands and start terminal sessions`,
    parameters: Type.Object({
      cmd: Type.String({ description: (windows ? [
        "PowerShell script (multiline supported).",
        "- PowerShell reduces a final native command's exit status to 0 or 1. End with `exit $LASTEXITCODE` when the distinction matters, as with `rg` returning 1 for no matches and 2 for an error. If more commands follow, save the code first and exit with the saved value.",
        "- Use `&&` for dependent steps. `$ErrorActionPreference='Stop'` applies to PowerShell errors. Handle native exit codes separately.",
        "- PowerShell passes globs literally to native programs. Use the program's own filters, e.g. `rg -g '*.ts' pattern`.",
        "- Keep file operations in one shell. Prefer cmdlets with `-LiteralPath` and verify that resolved targets are in scope before recursive deletes or moves.",
        "- Emit full paths as strings and format dissimilar objects separately.",
      ] : [
        "Bash script (multiline supported).",
        "- Use `&&` for dependent steps. The last command determines the script's exit status unless overridden with `exit`.",
        "- A pipeline normally reports its last stage's status. With `set -o pipefail`, the rightmost nonzero status prevails, if any.",
        "- Quote paths and patterns intended for the receiving program. Leave globs unquoted for shell expansion. Use `--` before path arguments where supported.",
      ]).join("\n") }),
      workdir: Type.Optional(Type.String({ description: "Initial working directory. Pi's working directory is the default and the base for relative values." })),
      tty: Type.Optional(Type.Boolean({ description: "Allocate a pseudo-terminal for interactive input. TTY output may wrap or pad lines. For machine-readable output, prefer the default pipes with stdin closed." })),
      detach: Type.Optional(Type.Boolean({ description: "Launch independently of Pi with stdin closed. Returns the root PID (detached_pid) and live log path (full_output_path) immediately, without a session_id or exit_code. Incompatible with tty=true. Ignores yield_time_ms and max_output_tokens." })),
      yield_time_ms: waitTime(`Wait up to ${DEFAULT_WAIT_MS} ms by default, capped at ${MAX_WAIT_MS} ms. With tty=true, a pause in visible output can end the wait early only when this parameter is omitted. Set 0 to return promptly.`),
      max_output_tokens: budget,
    }, { additionalProperties: false }),
    outputSchema: terminalOutputSchema,
    executionMode: "parallel",
    async execute(_id, params, signal, onUpdate, ctx) {
      assertInt(params.yield_time_ms, "yield_time_ms", 0);
      assertInt(params.max_output_tokens, "max_output_tokens", 0);
      const command = { ...params, cwd: params.workdir === undefined ? ctx.cwd : resolveFilePath(params.workdir, ctx.cwd) };
      const output = await explainEarlyCancel(get(signal).then(active => active.exec({
        ...command,
        signal,
        update: onUpdate ? output => onUpdate(result(output)) : undefined,
      })), signal, "Cancelled before launch; the command did not start.");
      await addSourceContext(output, command, ctx, params.max_output_tokens, signal);
      return result(output);
    },
    ...execRenderers,
  });

  pi.registerTool({
    name: "terminal_io",
    label: "Terminal session",
    description: [
      "Exchange I/O with a managed command by session_id. Each call collects new output and returns exit_code on completion or session_id for further calls. Omit both chars and interrupt to poll.",
      "A TTY application may handle Ctrl+C and continue. Without a TTY, interruption forcibly terminates the managed process tree (termination_reason='ctrl_c'). Use the application's shutdown mechanism when cleanup matters.",
      "cancelled=true stops the wait. preempted=true yields to another input. Neither retracts queued input. With input_sent=true the terminal accepted your input. Resume polling with the same session_id without resending. When available, consult full_output_path for output consumed before cancellation.",
    ].join("\n"),
    promptSnippet: "Collect output, send input, or interrupt a terminal session",
    parameters: Type.Object({
      session_id: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: "Managed session ID from exec_command, terminal_io, or terminal_sessions." }),
      chars: Type.Optional(Type.String({ maxLength: 131_072, description: "TTY input. Append a newline to submit a line. A standalone newline presses Enter. input_sent reports terminal acceptance. stdin_pending_bytes counts bytes still queued for delivery. Neither confirms the application processed the input." })),
      interrupt: Type.Optional(Type.Boolean({ description: "Use true without chars to request Ctrl+C. A lone Ctrl+C also interrupts if this flag is omitted. Never mix Ctrl+C with other input. interrupt_sent confirms the request, exit_code confirms completion. After exit, this call simply collects any remaining output and status." })),
      yield_time_ms: waitTime([
        `Wait in milliseconds including time behind another call, capped at ${MAX_WAIT_MS}.`,
        `Defaults to ${DEFAULT_IO_WAIT_MS.pipe} for pipe polls, ${DEFAULT_IO_WAIT_MS.tty} for TTY polls, and ${DEFAULT_IO_WAIT_MS.input} for input or an interrupt.`,
        "Only a default TTY wait can end early on a pause in visible output.",
        "Set 0 to collect immediately. If busy, read_in_progress=true means nothing was read or typed. Ctrl+C can preempt a wait.",
      ].join(" ")),
      max_output_tokens: budget,
    }, { additionalProperties: false }),
    outputSchema: terminalOutputSchema,
    executionMode: "parallel",
    async execute(_id, params, signal, onUpdate, ctx) {
      assertRequiredInt(params.session_id, "session_id", 1);
      assertInt(params.yield_time_ms, "yield_time_ms", 0);
      assertInt(params.max_output_tokens, "max_output_tokens", 0);
      let command: DiagnosticCommand | undefined;
      const output = await explainEarlyCancel(get(signal).then(active => {
        command = active.sessions.get(params.session_id);
        return active.write({ ...params, signal, update: onUpdate ? output => onUpdate(result(output)) : undefined });
      }), signal, `Cancelled before reaching session ${params.session_id}; no input was sent.`);
      await addSourceContext(output, command, ctx, params.max_output_tokens, signal);
      return result(output);
    },
    ...ioRenderers,
  });

  pi.registerTool({
    name: "terminal_sessions",
    label: "Terminal sessions",
    description: [
      "List managed terminal sessions without consuming output, or close one by ID. Detached processes are excluded.",
      "Closing can discard unread output, even after the command exits. Use terminal_io to collect output or send Ctrl+C to an interactive program.",
      "If the root process is still running, close requests termination of the managed process tree. If it has already exited, background descendants may continue.",
    ].join("\n"),
    promptSnippet: "Inspect managed terminal sessions or close one by ID",
    parameters: Type.Object({
      action: Type.Optional(Type.Enum(["list", "close"], { type: "string", description: "list (default) returns a snapshot. close returns close_status and the remaining sessions." })),
      session_id: Type.Optional(Type.Integer({ minimum: 1, description: "Required for action=close. Omit for action=list." })),
    }, { additionalProperties: false }),
    outputSchema: Type.Object({
      closed_session_id: Type.Optional(Type.Integer()),
      close_status: Type.Optional(Type.Enum(Object.keys(closeNotes), { type: "string" })),
      sessions: Type.Array(Type.Object({
        session_id: Type.Integer(), command: Type.String(), cwd: Type.String(), tty: Type.Boolean(),
        status: Type.Enum(["running", "exited"], { type: "string" }), exit_code: Type.Union([Type.Integer(), Type.Null()]),
      })),
    }),
    executionMode: "parallel",
    async execute(_id, { action = "list", session_id }, signal) {
      assertInt(session_id, "session_id", 1);
      if (action === "close" && session_id === undefined) throw new Error("action=close requires session_id. Use action=list to find it.");
      if (action === "list" && session_id !== undefined) throw new Error("Use action=close with session_id to close a session, or action=list without an ID to list sessions.");
      const active = await get(signal);
      signal?.throwIfAborted();
      const status = action === "close" ? await active.close(session_id!) : undefined;
      const details = { ...(status ? { closed_session_id: session_id, close_status: status } : {}), sessions: active.list() };
      return { content: [{ type: "text", text: [status ? closeNotes[status] : "", JSON.stringify(details)].filter(Boolean).join("\n") }], details, structuredContent: details };
    },
  });

  pi.on("session_start", async (event, ctx) => {
    await stop();
    ended = false;
    const saved = event.reason === "reload" ? reloads.get(ctx.sessionManager) : undefined;
    if (saved) {
      reloads.delete(ctx.sessionManager);
      clearTimeout(saved.timer);
      runtime = saved.runtime;
    }
    if (event.reason === "startup" && ctx.hasUI && ctx.mode === "tui") {
      await remindDetached(resolveBinaryPath(), ctx).catch(error => console.warn("[pi-prime] Detached process check failed.", error));
    }
  });
  pi.on("session_shutdown", async (event, ctx) => {
    if (event.reason !== "reload" || !runtime) return stop();
    const active = runtime;
    runtime = undefined;
    ended = true;
    // The new extension instance takes ownership. If it was removed or failed
    // to load, the previous instance still cleans up its process tree.
    const manager = ctx.sessionManager;
    const timer = setTimeout(() => {
      reloads.delete(manager);
      void active.dispose().catch(error => console.warn("[pi-prime] Terminal shutdown failed:", error));
    }, 30_000).unref();
    reloads.set(manager, { runtime: active, timer });
  });

  pi.registerCommand("terminal", {
    description: "List terminal sessions, /terminal close <id|all>, or /terminal detached.",
    async handler(args, ctx) {
      const [command, target, extra] = args.trim().split(/\s+/);
      if (command === "detached") {
        if (target) throw new Error("Usage: /terminal detached");
        return manageDetached(resolveBinaryPath(), ctx);
      }
      if (!command) {
        const active = await get();
        const lines = active.list().map(session => `${session.session_id} ${session.status === "running" ? "running" : `exited ${session.exit_code}`} ${session.tty ? "TTY" : "pipe"} ${session.command}`);
        ctx.ui.notify(lines.join("\n") || "No terminal sessions.", "info");
      } else if (command === "close" && target && !extra) {
        if (target !== "all" && !/^\d+$/.test(target)) throw new Error("Usage: /terminal close <session_id|all>");
        const active = await get();
        const ids = target === "all" ? [...active.sessions.keys()] : [Number(target)];
        const results = await Promise.all(ids.map(async id => `${id} · ${closeNotes[await active.close(id)]}`));
        ctx.ui.notify(results.join("\n") || "No terminal sessions.", "info");
      } else throw new Error("Usage: /terminal [close <session_id|all> | detached]");
    },
  });
}
