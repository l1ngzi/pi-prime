import { truncateToVisualLines, type AgentToolResult, type KeybindingHints, type Theme, type ThemeBg, type ThemeColor, type ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import { Box, Spacer, Text, truncateToWidth, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { MAX_WAIT_MS, type TerminalOutput } from "./runtime.ts";

const SESSION_COLORS: ThemeColor[] = ["mdLink", "accent", "syntaxFunction", "syntaxVariable", "syntaxString"];
type Tone = "pending" | "success" | "error";
const BACKGROUND: Record<Tone, ThemeBg> = { pending: "toolPendingBg", success: "toolSuccessBg", error: "toolErrorBg" };
interface Args { cmd?: string; workdir?: string; tty?: boolean; detach?: boolean; session_id?: number; chars?: string; interrupt?: boolean; yield_time_ms?: number }
interface Context extends Pick<KeybindingHints, "keyHint"> { state: { call?: Box; tone?: Tone }; args: Args | undefined; isError: boolean }

class Heading implements Component {
  private cache?: { width: number; lines: readonly string[] };
  private readonly left: string;
  private readonly right: string;
  constructor(left: string, right: string) {
    this.left = left;
    this.right = right;
  }
  render(width: number): readonly string[] {
    if (this.cache?.width !== width) {
      const [first = "", ...rest] = this.left.split("\n");
      const gap = width - visibleWidth(first) - visibleWidth(this.right);
      const top = !this.right ? first : first + " ".repeat(Math.max(2, gap)) + this.right;
      this.cache = { width, lines: new Text([top, ...rest].join("\n"), 0, 0).render(width) };
    }
    return this.cache.lines;
  }
  invalidate(): void { this.cache = undefined; }
}

// Bound visual lines, including the hint: long single-line input and narrow panes stay compact.
class Preview implements Component {
  private cache?: { width: number; lines: readonly string[] };
  private readonly text: string;
  private readonly limit: number;
  private readonly keep: "start" | "end";
  private readonly theme: Theme;
  private readonly keyHint: Context["keyHint"];
  constructor(text: string, limit: number, keep: "start" | "end", theme: Theme, keyHint: Context["keyHint"]) {
    this.text = text;
    this.limit = limit;
    this.keep = keep;
    this.theme = theme;
    this.keyHint = keyHint;
  }
  render(width: number): readonly string[] {
    if (this.cache?.width !== width) {
      const { visualLines, skippedCount } = truncateToVisualLines(this.text, this.limit, width, 0, this.keep);
      const hint = truncateToWidth(this.theme.fg("dim", `${this.keep === "end" ? "↑" : "+"} ${skippedCount} ${this.keep === "end" ? "earlier" : "more"} lines, `) + this.keyHint("app.tools.expand", "to expand"), width);
      this.cache = { width, lines: !skippedCount ? visualLines : this.keep === "end" ? [hint, ...visualLines] : [...visualLines, hint] };
    }
    return this.cache.lines;
  }
  invalidate(): void { this.cache = undefined; }
}

const sessionColor = (id: number): ThemeColor => SESSION_COLORS[(id - 1) % SESSION_COLORS.length]!;
export const sessionTag = (theme: Theme, id: number | undefined) =>
  id === undefined ? theme.fg("dim", "#?") : theme.fg(sessionColor(id), theme.bold(`#${id}`));
const seconds = (value: number) => `${value.toFixed(1)}s`;

export function formatKeys(text: string, theme: Theme, inline = false): string {
  return text.split(/(\r\n|[\x00-\x1f\x7f-\x9f])/).map((part, i) => {
    if (!(i % 2)) return part ? theme.fg("text", part) : "";
    const newline = part === "\r\n" || part === "\r" || part === "\n";
    let label: string;
    if (newline) {
      label = "⏎";
    } else if (part === "\t") {
      label = "⇥";
    } else if (part === "\x1b") {
      label = "␛";
    } else if (part === "\x7f") {
      label = "⌫";
    } else {
      const code = part.charCodeAt(0);
      label = code < 32 ? `^${String.fromCharCode(code + 64)}` : `U+${code.toString(16).toUpperCase().padStart(4, "0")}`;
    }
    return theme.inverse(` ${label} `) + (newline && !inline ? "\n" : "");
  }).join("").replace(/\n$/, "");
}

function isOutput(details: unknown): details is TerminalOutput {
  return !!details && typeof details === "object" && typeof (details as TerminalOutput).wall_time_seconds === "number" && typeof (details as TerminalOutput).output === "string";
}

const SPINNER = ["◐", "◓", "◑", "◒"] as const;

export function statusLine(output: TerminalOutput, theme: Theme, options?: { live?: boolean; waitMs?: number }): string {
  const live = Boolean(options?.live);
  const glyph = live ? SPINNER[Math.floor(Math.max(0, output.wall_time_seconds) * 2) % SPINNER.length]! : "◐";
  let status: string;
  if (output.detached_pid !== undefined) {
    status = theme.fg("success", `↗ detached · PID ${output.detached_pid}`);
  } else if (output.read_in_progress && output.session_id !== undefined) {
    status = theme.fg(sessionColor(output.session_id), `${glyph} #${output.session_id} busy`);
  } else if (output.session_id !== undefined) {
    status = theme.fg(sessionColor(output.session_id), `${glyph} #${output.session_id} running`);
  } else if (output.termination_reason === "ctrl_c") {
    status = theme.fg("warning", `■ terminated (Ctrl+C) · exit ${output.exit_code}`);
  } else if (output.exit_code === 0) {
    status = theme.fg("success", "✓ exit 0");
  } else {
    status = theme.fg("error", `✗ exit ${output.exit_code}`);
  }
  const waitMs = options?.waitMs;
  const elapsed = live && waitMs !== undefined && waitMs >= 1000 && output.wall_time_seconds <= waitMs / 1000
    ? `${seconds(output.wall_time_seconds)} / ${seconds(waitMs / 1000)}`
    : seconds(output.wall_time_seconds);
  const hasVisibleOutput = Boolean(output.output.trim());
  let line = status + theme.fg("dim", ` · ${elapsed}`);
  if (output.read_in_progress) {
    line += theme.fg("dim", " · another call is collecting output · nothing read");
  } else if (live && output.session_id !== undefined && !hasVisibleOutput && !output.truncated && !output.stdin_pending_bytes && !output.interrupt_sent) {
    line += theme.fg("dim", " · waiting for output…");
  }
  if (output.interrupt_sent && !output.termination_reason) line += theme.fg("dim", " · Ctrl+C sent");
  if (output.input_sent === false) line += theme.fg("warning", " · input not sent");
  if (output.input_sent) line += theme.fg("dim", " · terminal accepted input");
  if (output.preempted) line += theme.fg("dim", " · wait yielded to pending input");
  if (output.cancelled) line += theme.fg("dim", " · wait cancelled");
  if (output.stdin_pending_bytes) line += theme.fg("dim", ` · ${output.stdin_pending_bytes} stdin bytes pending`);
  if (output.truncated) line += theme.fg("dim", ` · truncated (~${(output.original_token_count / 1000).toFixed(1)}k tokens)`);
  else if (live && hasVisibleOutput && output.original_token_count > 0) {
    const tokens = output.original_token_count >= 1000 ? `${(output.original_token_count / 1000).toFixed(1)}k` : String(output.original_token_count);
    line += theme.fg("dim", ` · ~${tokens} tokens`);
  }
  if (output.full_output_path) line += theme.fg("dim", output.detached_pid ? " · live log " : output.log_truncated ? " · partial log " : " · full log ") + theme.fg("muted", output.full_output_path);
  return line;
}

export function styleOutput(output: TerminalOutput, theme: Theme, expanded = true): string {
  let text = output.output.replace(/\r?\n$/, "").replaceAll("\0", "␀");
  if (expanded && output.source_context) text += (text ? "\n" : "") + output.source_context;
  if (!text.trim()) return "";
  return text.split("\n").map(raw => {
    // ConPTY pads erased rows to 120 cols; strip trailing whitespace so narrow panes don't wrap blank lines.
    const line = raw.replace(/[ \t]+$/, "");
    return line === "... output truncated ..."
      ? theme.fg("dim", "┄┄ output truncated ┄┄") : theme.fg("toolOutput", line);
  }).join("\n");
}

function preview(text: string, theme: Theme, expanded: boolean, keyHint: Context["keyHint"], input = false): Component {
  return expanded ? new Text(text, 0, 0) : new Preview(text, input ? 4 : 12, input ? "start" : "end", theme, keyHint);
}

function call(heading: Component, theme: Theme, context: Context): Component {
  const box = new Box(1, 1, text => theme.bg(BACKGROUND[context.state.tone ?? "pending"], text));
  box.addChild(heading);
  context.state.call = box;
  return box;
}

function renderResult(result: AgentToolResult<unknown>, options: ToolRenderResultOptions, theme: Theme, context: Context, input = "", defaultWaitMs?: number): Component {
  const output = result.details;
  context.state.tone = options.isPartial || (isOutput(output) && output.session_id !== undefined) ? "pending"
    : isOutput(output) && (output.exit_code === 0 || output.detached_pid !== undefined) && !context.isError ? "success" : "error";
  const parts: Component[] = [];
  // Expandable input belongs in the result: HTML exports serialize the call only once.
  if (input) parts.push(preview(formatKeys(input, theme), theme, options.expanded, context.keyHint, true));
  if (isOutput(output)) {
    // Keep diagnostics in the collapsed tail. Source frames can be longer than the error itself.
    const styled = styleOutput(output, theme, options.expanded);
    if (styled) parts.push(preview(styled, theme, options.expanded, context.keyHint));
    const waitMs = context.args?.yield_time_ms !== undefined
      ? Math.min(MAX_WAIT_MS, Math.max(0, context.args.yield_time_ms))
      : defaultWaitMs;
    let status = statusLine(output, theme, { live: options.isPartial, waitMs });
    if (output.source_context && !options.expanded) status += " · " + context.keyHint("app.tools.expand", "for source");
    parts.push(new Text(status, 0, 0));
  } else {
    const text = result.content.map(block => block.type === "text" ? block.text : "").join("\n").trim();
    if (text) parts.push(new Text(theme.fg("error", text), 0, 0));
  }
  const box = new Box(1, 0, text => theme.bg(BACKGROUND[context.state.tone!], text));
  parts.forEach((part, i) => {
    if (i) box.addChild(new Spacer(1));
    box.addChild(part);
  });
  box.addChild(new Spacer(1));
  return box;
}

export const execRenderers = {
  renderShell: "self" as const,
  renderCall(args: Args | undefined, theme: Theme, context: Context): Component {
    const cmd = args?.cmd || "...";
    const meta = [args?.workdir, args?.tty ? "TTY" : undefined, args?.detach ? "detach" : undefined].filter(Boolean).map(label => theme.fg("dim", label!)).join("  ");
    const prompt = process.platform === "win32" ? "PS> " : "$ ";
    const title = cmd.split("\n").map((line, i) => theme.fg("toolTitle", theme.bold(`${i ? "" : prompt}${line}`))).join("\n");
    return call(new Heading(title, meta), theme, context);
  },
  renderResult(result: AgentToolResult<unknown>, options: ToolRenderResultOptions, theme: Theme, context: Context): Component {
    return renderResult(result, options, theme, context, "", context.args?.tty ? undefined : 10_000);
  },
};

export const ioRenderers = {
  renderShell: "self" as const,
  renderCall(args: Args | undefined, theme: Theme, context: Context): Component {
    const action = args?.interrupt || (args?.interrupt !== false && args?.chars === "\x03") ? "interrupt" : args?.chars ? "send input" : "collect output";
    const wait = args?.yield_time_ms ? ` · up to ${seconds(args.yield_time_ms / 1000)}` : "";
    const title = sessionTag(theme, args?.session_id) + theme.fg("muted", ` ${args?.chars ? "›" : "⋯"} ${action}`) + theme.fg("dim", wait);
    return call(new Text(title, 0, 0), theme, context);
  },
  renderResult(result: AgentToolResult<unknown>, options: ToolRenderResultOptions, theme: Theme, context: Context): Component {
    const output = result.details;
    const input = context.args?.chars ?? "";
    if (isOutput(output) && output.read_in_progress && output.session_id !== undefined) {
      context.state.call?.clear();
      const note = output.input_sent === false ? theme.fg("warning", " · input not sent") : "";
      return new Text(sessionTag(theme, output.session_id) + theme.fg("dim", " · another call is collecting output") + note, 1, 0);
    }
    if (!input && !options.isPartial && !context.isError && isOutput(output) && output.session_id !== undefined && !output.output.trim() && !output.stdin_pending_bytes && !output.interrupt_sent && !output.cancelled && !output.preempted && !output.truncated && !output.full_output_path) {
      context.state.call?.clear();
      return new Text(sessionTag(theme, output.session_id) + theme.fg("dim", ` ⋯ no new output · ${seconds(output.wall_time_seconds)} · running`), 1, 0);
    }
    return renderResult(result, options, theme, context, input);
  },
};
