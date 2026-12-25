import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { initTheme, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { execRenderers, ioRenderers, statusLine } from "../src/terminal/render.ts";
import { formatNestedCall, formatOutput } from "../src/codemode/render.ts";
import type { TerminalOutput } from "../src/terminal/runtime.ts";

const { createToolHtmlRenderer } = await import(new URL("../node_modules/@earendil-works/pi-coding-agent/dist/core/export-html/tool-renderer.js", import.meta.url).href);
const themeModule = await import(new URL("../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js", import.meta.url).href);
initTheme("dark", false);

function component(name: "exec_command" | "terminal_io", args: Record<string, unknown>) {
  const tool = {
    name, label: name, description: name, parameters: Type.Object({}),
    execute: async () => ({ content: [], details: undefined }),
    ...(name === "exec_command" ? execRenderers : ioRenderers),
  } as unknown as ConstructorParameters<typeof ToolExecutionComponent>[4];
  const ui = { requestRender() {} } as ConstructorParameters<typeof ToolExecutionComponent>[5];
  return new ToolExecutionComponent(name, "test", args, undefined, tool, ui, process.cwd());
}
const plain = (view: ToolExecutionComponent, width = 80) => view.render(width).map(stripVTControlCharacters).join("\n");
const background = (view: ToolExecutionComponent) => view.render(80).map(line => line.match(/\x1b\[48;[0-9;]*m/)?.[0]).find(Boolean);
const done = (fields: Partial<TerminalOutput>) => {
  const details = { wall_time_seconds: 1, output: "", original_token_count: 0, ...fields };
  return { content: [{ type: "text" as const, text: "MODEL_FALLBACK" }], details, isError: details.exit_code !== undefined && details.exit_code !== 0 };
};

function fits(view: ToolExecutionComponent) {
  for (const width of [20, 30, 80]) for (const line of view.render(width)) {
    assert.ok(visibleWidth(line) <= width, `${visibleWidth(line)} > ${width}: ${stripVTControlCharacters(line)}`);
  }
}

test("terminal cards keep the error visible and show its source when expanded", () => {
  for (const name of ["exec_command", "terminal_io"] as const) {
    const view = component(name, { cmd: "npm run check", session_id: 2 });
    const source = "Source (example.ts:3)\n" + "  3 | sample\n".repeat(18);
    view.updateResult(done({ exit_code: 2, output: "error TS2345: failed\n", source_context: source }));
    assert.match(plain(view), /error TS2345: failed/);
    assert.match(plain(view), /for source/);
    assert.doesNotMatch(plain(view), /sample/);
    fits(view);
    view.setExpanded(true);
    assert.match(plain(view), /Source \(example.ts:3\)/);
    assert.equal(plain(view).match(/sample/g)?.length, 18);
    assert.doesNotMatch(plain(view), /for source/);
  }
});

test("terminal cards keep live sessions neutral and bound output tails and hints", () => {
  const view = component("exec_command", { cmd: 'Get-Location\n"中文 😀"', workdir: "C:/with space", tty: true });
  const pending = background(view);
  assert.ok(pending);
  assert.match(plain(view), process.platform === "win32" ? /PS> Get-Location +C:\/with space  TTY/ : /\$ Get-Location +C:\/with space  TTY/);
  view.updateResult(done({ session_id: 3, output: "password: " }), true);
  assert.ok(plain(view).includes("password:"));
  view.updateResult(done({ session_id: 3 }));
  assert.equal(background(view), pending);
  assert.ok(plain(view).includes("◐ #3 running · 1.0s"));
  view.updateResult(done({ exit_code: 0 }));
  const success = background(view);
  assert.ok(success && success !== pending);
  assert.ok(plain(view).includes("✓ exit 0"));

  view.updateResult(done({ exit_code: 1, truncated: true, original_token_count: 18_240, full_output_path: "C:/logs/session.log",
    output: ["line-00", "... output truncated ...", ...Array.from({ length: 40 }, (_, i) => `line-${String(i + 1).padStart(2, "0")}`)].join("\n") }));
  const text = plain(view);
  assert.ok(text.includes("line-29") && text.includes("line-40") && !text.includes("line-28"), text);
  assert.match(text, /↑ 30 earlier lines, .*to expand/);
  assert.ok(text.includes("truncated (~18.2k tokens) · full log C:/logs/session.log"));
  assert.ok(!text.includes("MODEL_FALLBACK"));
  const error = background(view);
  assert.ok(error && error !== pending && error !== success);
  fits(view);
  view.setExpanded(true);
  assert.ok(plain(view).includes("line-00") && plain(view).includes("┄┄ output truncated ┄┄"));
  view.updateResult(done({ exit_code: 1, termination_reason: "ctrl_c" }));
  assert.ok(plain(view).includes("terminated (Ctrl+C) · exit 1"));
  assert.ok(!plain(view).includes("wait cancelled"));
  view.updateResult(done({ session_id: 3, interrupt_sent: true }));
  assert.match(plain(view), /#3 running.*Ctrl\+C sent/);
  view.updateResult(done({ exit_code: 1, interrupt_sent: true }));
  assert.match(plain(view), /exit 1.*Ctrl\+C sent/);
  fits(view);

  const thrown = component("terminal_io", { session_id: 9 });
  thrown.updateResult({ content: [{ type: "text", text: "unknown session_id: 9" }], details: undefined, isError: true });
  assert.ok(plain(thrown).includes("unknown session_id: 9"));
  assert.equal(background(thrown), error);
});

test("stdin previews bound wrapped input, escape control keys, and expand fully in HTML", () => {
  const chars = "one\ntwo\nthree\nfour\nFIFTH_UNIQUE_LINE\nsix\t\x03\x1b[A\x9b[A\n";
  const view = component("terminal_io", { session_id: 3, chars });
  view.updateResult(done({ session_id: 3, output: "REMOTE_READY" }));
  assert.ok(plain(view).includes("one ⏎") && plain(view).includes("+ 2 more lines"));
  assert.ok(!plain(view).includes("FIFTH_UNIQUE_LINE"));
  view.setExpanded(true);
  const text = plain(view);
  assert.ok(text.includes("FIFTH_UNIQUE_LINE") && text.includes("⇥") && text.includes("^C") && text.includes("␛") && text.includes("U+009B"));
  const raw = view.render(80).join("");
  assert.ok(!raw.includes("\x03") && !raw.includes("\x1b[A") && !raw.includes("\x9b"));

  const long = component("terminal_io", { session_id: 3, chars: "x".repeat(10_000) + "中文😀\n" });
  long.updateResult(done({ session_id: 3 }));
  assert.ok(long.render(80).length <= 13, "collapsed input is bounded by visual, not logical, lines");
  fits(long);
  long.setExpanded(true);
  assert.ok(long.render(80).length > 100);

  const html = createToolHtmlRenderer({ getToolRenderers: () => ioRenderers, theme: themeModule.theme, cwd: process.cwd() });
  assert.ok(html.renderCall("io", "terminal_io", { session_id: 3, chars }));
  const result = done({ exit_code: 0, output: "REMOTE_READY" });
  const rendered = html.renderResult("io", "terminal_io", result.content, result.details, false);
  assert.ok(rendered?.collapsed && rendered.expanded);
  assert.ok(!rendered.collapsed.includes("FIFTH_UNIQUE_LINE"));
  assert.ok(rendered.expanded.includes("FIFTH_UNIQUE_LINE") && rendered.expanded.includes("REMOTE_READY"));
  assert.ok(!rendered.expanded.includes("MODEL_FALLBACK"));
});

test("only ordinary empty polls collapse; cancellation and log paths remain visible", () => {
  const view = component("terminal_io", { session_id: 3, yield_time_ms: 3000 });
  assert.ok(plain(view).includes("#3 ⋯ collect output · up to 3.0s"));
  view.updateResult(done({ session_id: 3 }));
  assert.deepEqual(view.render(80).map(stripVTControlCharacters).map(line => line.trimEnd()), ["", " #3 ⋯ no new output · 1.0s · running"]);
  assert.equal(background(view), undefined);
  view.updateResult(done({ session_id: 3, stdin_pending_bytes: 1234 }));
  assert.match(plain(view), /#3 running.*1234 stdin bytes pending/);
  const interrupt = component("terminal_io", { session_id: 3, interrupt: true });
  interrupt.updateResult(done({ session_id: 3, interrupt_sent: true }));
  assert.match(plain(interrupt), /Ctrl\+C sent/);
  view.updateResult(done({ session_id: 3, cancelled: true }));
  assert.ok(plain(view).includes("wait cancelled") && !plain(view).includes("no new output"));
  view.updateResult(done({ session_id: 3, truncated: true, original_token_count: 42, full_output_path: "C:/logs/full.log" }));
  assert.ok(plain(view).includes("full log C:/logs/full.log") && !plain(view).includes("no new output"));
  view.setExpanded(true);
  assert.ok(plain(view).includes("full log C:/logs/full.log"));
  view.updateResult(done({ exit_code: 0, full_output_path: "C:/logs/full.log" }));
  assert.ok(plain(view).includes("full log C:/logs/full.log"), "completed sessions retain their saved log path");
});

test("live terminal cards animate spinner, show wait budget, avoid invisible-token noise, and trim ConPTY trailing padding", () => {
  const execView = component("exec_command", { cmd: "python train.py" });
  execView.updateResult(done({ session_id: 3, wall_time_seconds: 0, original_token_count: 8, output: "" }), true);
  let text = plain(execView);
  assert.ok(text.includes("◐ #3 running · 0.0s / 10.0s · waiting for output…"), text);
  assert.ok(!text.includes("~8 tokens"), "control-only bytes must not display a token count alongside waiting hint");

  execView.updateResult(done({ session_id: 3, wall_time_seconds: 0.5, output: "" }), true);
  assert.ok(plain(execView).includes("◓ #3 running · 0.5s / 10.0s · waiting for output…"));

  execView.updateResult(done({ session_id: 3, wall_time_seconds: 1.0, output: "step 1", original_token_count: 312 }), true);
  text = plain(execView);
  assert.ok(text.includes("◑ #3 running · 1.0s / 10.0s · ~312 tokens"), text);
  assert.ok(!text.includes("waiting for output…"));

  execView.updateResult(done({ session_id: 3, wall_time_seconds: 1.5, output: "step 2", original_token_count: 1460 }), true);
  assert.ok(plain(execView).includes("◒ #3 running · 1.5s / 10.0s · ~1.5k tokens"));

  execView.updateResult(done({ session_id: 3, wall_time_seconds: 10.1, output: "step 3", original_token_count: 200 }), true);
  text = plain(execView);
  assert.ok(text.includes("#3 running · 10.1s · ~200 tokens") && !text.includes("/ 10.0s"), text);

  // Truncated with max_output_tokens=0 (empty visible output) must not say waiting for output.
  execView.updateResult(done({ session_id: 3, wall_time_seconds: 2.0, output: "", truncated: true, original_token_count: 1200 }), true);
  text = plain(execView);
  assert.ok(text.includes("truncated (~1.2k tokens)") && !text.includes("waiting for output…"), text);

  // Settled live session uses fixed glyph and omits budget and non-truncated live token count.
  execView.updateResult(done({ session_id: 3, wall_time_seconds: 1.5, output: "step 2", original_token_count: 1450 }), false);
  text = plain(execView);
  assert.ok(text.includes("◐ #3 running · 1.5s") && !text.includes("/ 10.0s") && !text.includes("~1.5k tokens"), text);

  // TTY exec without explicit yield_time_ms omits the 10s pipe budget.
  const ttyView = component("exec_command", { cmd: "interactive", tty: true });
  ttyView.updateResult(done({ session_id: 4, wall_time_seconds: 0.5, output: "" }), true);
  text = plain(ttyView);
  assert.ok(text.includes("◓ #4 running · 0.5s · waiting for output…") && !text.includes("/ 10.0s"), text);

  // terminal_io shows live budget only when yield_time_ms is explicit, and still collapses when settled empty.
  const implicitPoll = component("terminal_io", { session_id: 5 });
  implicitPoll.updateResult(done({ session_id: 5, wall_time_seconds: 0.5, output: "" }), true);
  text = plain(implicitPoll);
  assert.ok(text.includes("◓ #5 running · 0.5s · waiting for output…") && !text.includes("/ 30.0s"), text);

  const explicitPoll = component("terminal_io", { session_id: 5, yield_time_ms: 600_000 });
  explicitPoll.updateResult(done({ session_id: 5, wall_time_seconds: 1.0, output: "" }), true);
  assert.ok(plain(explicitPoll).includes("◑ #5 running · 1.0s / 300.0s · waiting for output…"));
  explicitPoll.updateResult(done({ session_id: 5, wall_time_seconds: 300, output: "" }), false);
  assert.ok(plain(explicitPoll).includes("#5 ⋯ no new output · 300.0s · running"));

  // ConPTY 120-column space-padded rows must not wrap into blank lines in a 40-column pane while preserving indent.
  const padded = component("exec_command", { cmd: "tty-cmd", tty: true });
  padded.updateResult(done({
    exit_code: 0,
    output: `  first${" ".repeat(113)}\n  second${" ".repeat(112)}\n`,
  }), false);
  const narrowLines = padded.render(40).map(stripVTControlCharacters).map(line => line.trimEnd());
  const firstIdx = narrowLines.findIndex(line => line.includes("  first"));
  const secondIdx = narrowLines.findIndex(line => line.includes("  second"));
  assert.ok(firstIdx >= 0 && secondIdx === firstIdx + 1, JSON.stringify(narrowLines));
  fits(padded);
});

test("busy read_in_progress contention renders clearly in statusLine and Code Mode terminal cards", () => {
  const busyPoll: TerminalOutput = {
    wall_time_seconds: 0.2, output: "", session_id: 7, read_in_progress: true, original_token_count: 0,
  };
  const busyWrite: TerminalOutput = { ...busyPoll, input_sent: false };
  const line = stripVTControlCharacters(statusLine(busyWrite, themeModule.theme));
  assert.match(line, /#7 busy · 0\.2s · another call is collecting output · nothing read · input not sent/);
  assert.doesNotMatch(line, /#7 running/);

  const singleCard = stripVTControlCharacters(formatOutput(JSON.stringify(busyPoll), themeModule.theme));
  assert.match(singleCard, /#7 busy · 0\.2s · another call is collecting output · nothing read/);
  const arrayCards = stripVTControlCharacters(formatOutput(JSON.stringify([busyPoll, busyWrite]), themeModule.theme));
  assert.match(arrayCards, /\[0\]  ◐ #7 busy · 0\.2s · another call is collecting output · nothing read/);
  assert.match(arrayCards, /\[1\]  ◐ #7 busy · 0\.2s · another call is collecting output · nothing read · input not sent/);

  const vetoed = formatNestedCall({ id: "veto-1", name: "terminal_io", args: JSON.stringify({ session_id: 7, chars: "\x03", interrupt: false }), status: "error" }, themeModule.theme);
  assert.doesNotMatch(vetoed.args, /\^C interrupt/);
  assert.match(vetoed.args, /\^C/);
});
