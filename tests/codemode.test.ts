import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test, type TestContext } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { mkdtemp, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { createAgentSession, createCodemodeExtension, DefaultResourceLoader, initTheme, SessionManager, SettingsManager, ToolExecutionComponent, type AgentToolResult, type ExtensionAPI, type ToolDefinition, type ToolRendererResolver } from "@earendil-works/pi-coding-agent";
import { getKeybindings, KeybindingsManager, setKeybindings, TUI_KEYBINDINGS, visibleWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import codemode from "../src/codemode.ts";
import { discoveryContext } from "../src/codemode/jobs.ts";
import terminal from "../src/terminal/index.ts";
import { archiveText } from "../src/artifacts.ts";
import { compactArgumentError, scriptDiagnostic, toolErrorHint } from "../src/tool-diagnostics.ts";

initTheme("dark", false);

let builtin!: ToolDefinition;
let resolveRenderers!: ToolRendererResolver;
const pi: Pick<ExtensionAPI, "registerTool" | "registerToolRenderer" | "getAllTools" | "getActiveTools" | "getPendingNamespaces" | "on"> = {
  on: () => () => {},
  registerTool: tool => { builtin = tool as ToolDefinition; },
  registerToolRenderer: resolver => { resolveRenderers = resolver; },
  getPendingNamespaces: () => [],
  getAllTools: () => [],
  getActiveTools: () => [],
};
await createCodemodeExtension()(pi as ExtensionAPI);
const original = builtin;
codemode(pi as ExtensionAPI);
const tool = { ...builtin, ...resolveRenderers("codemode", () => builtin) };

function render(content: AgentToolResult<unknown>["content"], calls: unknown[], expanded = false, isError = false, code = "") {
  const ui = { requestRender() {} } as ConstructorParameters<typeof ToolExecutionComponent>[5];
  const view = new ToolExecutionComponent("codemode", "test", { code }, undefined, tool, ui, process.cwd());
  view.updateResult({ content: [{ type: "text", text: "Script completed\nWall time 1.2 seconds\nOutput:\n" }, ...content], details: { calls }, isError, durationMs: 1200 });
  view.setExpanded(expanded);
  return view;
}
const plain = (view: ToolExecutionComponent, width = 80) => view.render(width).map(line => stripVTControlCharacters(line).trimEnd().replace(/^ /, "")).join("\n");
const out = (fields: Record<string, unknown>) => JSON.stringify({ wall_time_seconds: 0.42, output: "", original_token_count: 1, ...fields });

test("codemode sees tools registered and withdrawn after the script starts", () => {
  const recall = { name: "session_recall", description: "Recall earlier messages." };
  const tools = [recall];
  const ctx = discoveryContext({ get tools() { return tools.slice(); } } as never,
    { direct: new Set(), calls: [], completedSessions: new Set() });
  assert.match(ctx.tools[0].description, /会话/);
  tools.push({ name: "docs__search", description: "Search the connected server." });
  assert.deepEqual(ctx.tools.map(tool => tool.name), ["session_recall", "docs__search"]);
  tools.pop();
  assert.deepEqual(ctx.tools.map(tool => tool.name), ["session_recall"]);
  assert.equal(recall.description, "Recall earlier messages.");
});

test("codemode output defaults leave nested tool parameters and descriptions intact", () => {
  const definitions = new Map<string, ToolDefinition>();
  const handlers = new Map<string, Function>();
  let active = ["codemode", "exec_command", "terminal_io"];
  const api = {
    on: (name: string, handler: Function) => { handlers.set(name, handler); return () => {}; },
    registerTool: (definition: ToolDefinition) => definitions.set(definition.name, definition),
    registerToolRenderer() {}, registerCommand() {},
    getSettings: () => ({ codemode: { inlineBudget: 20000 } }),
    getPendingNamespaces: () => [],
    getAllTools: () => [...definitions.values()].map(tool => ({ ...tool, exposure: tool.exposure ?? "direct" })),
    getActiveTools: () => active, setActiveTools: (names: string[]) => { active = names; },
  } as unknown as ExtensionAPI;
  terminal(api);
  codemode(api);
  handlers.get("model_select")!({}, { model: { id: "gpt-offline" } });
  const script = definitions.get("codemode")!;
  const nested = ["exec_command", "terminal_io"].map(name => definitions.get(name)!);
  const prepared = script.prepareLoadout!({
    declared: [script, ...nested], callable: nested,
    getExposure: () => "direct", getNamespace: () => undefined, getPromptGuidelines: () => [],
  } as never);
  const description = prepared!.descriptions!.codemode;
  assert.match(description, /"max_output_tokens": 10000/);
  assert.match(description, /yield_time_ms` limits this wait/);
  assert.match(description, /timeout_ms` for a script-wide deadline.*worker/);
  assert.match(description, /job_id.*no executable code.*session_id/);
  const parameters = nested[0].parameters as unknown as { properties: { yield_time_ms: { description: string } } };
  assert.ok(description.includes(parameters.properties.yield_time_ms.description));
});

test("nested terminal calls read like terminal cards", () => {
  const view = render([], [
    { id: "a", name: "exec_command", args: JSON.stringify({ cmd: "git status\ngit log -1", tty: true }), status: "ok", durationMs: 1234 },
    { id: "b", name: "terminal_io", args: JSON.stringify({ session_id: 3, chars: "yes\n" }), status: "ok", durationMs: 310 },
    { id: "c", name: "terminal_io", args: JSON.stringify({ session_id: 3, chars: "\x03" }), status: "error" },
    { id: "d", name: "terminal_io", args: JSON.stringify({ session_id: 3 }), status: "running" },
    { id: "e", name: "exec_command", args: JSON.stringify({ cmd: "Write-Output " + "\\\"x".repeat(120) }).slice(0, 197) + "...", status: "cancelled" },
    { id: "f", name: "read", args: JSON.stringify({ path: "a.ts" }), status: "ok", durationMs: 5 },
  ]);
  const text = plain(view);
  assert.match(text, process.platform === "win32" ? /✓ PS> git status \+1 lines TTY 1\.2s/ : /✓ \$ git status \+1 lines TTY 1\.2s/);
  assert.match(text, /✓ #3 › yes ⏎ +310ms/);
  assert.match(text, /✗ #3 \^C interrupt/);
  assert.match(text, /… #3 ⋯ collect output/);
  assert.match(text, process.platform === "win32" ? /⊘ PS> Write-Output\s+\\"x/ : /⊘ \$ Write-Output\s+\\"x/);
  assert.match(text, /✓ read a\.ts 5ms/);
  for (const width of [20, 40]) for (const line of view.render(width)) assert.ok(visibleWidth(line) <= width);
});

test("Code Mode shows batched reads as text, preserving the model result and literal escapes", t => {
  const keys = getKeybindings();
  t.after(() => setKeybindings(keys));
  setKeybindings(new KeybindingsManager({
    ...TUI_KEYBINDINGS, "app.tools.expand": { defaultKeys: "ctrl+o", description: "Toggle tool output" },
  }));
  const calls = [
    { name: "read", args: JSON.stringify({ path: "src/one.ts", offset: 490, limit: 85 }), status: "ok", durationMs: 7 },
    { name: "read", args: JSON.stringify({ path: "src/二.ts", limit: 45, forEdit: true }), status: "ok" },
  ];
  const values = ["\tsecond();\r\n\t\treturn '\\n';\r\n", "one\n\x1b[12Xtwo\nthree\n"];
  const content = [{ type: "text" as const, text: JSON.stringify(values) }];
  const original = structuredClone({ content, calls });
  const code = 'return Promise.all([tools.read({path:"src/one.ts"}),tools.read({path:"src/二.ts"})])';
  const view = render(content, calls, false, false, code);
  const summary = plain(view);
  assert.match(summary, /✓ read src\/one\.ts:490-574 7ms/);
  assert.match(summary, /✓ read src\/二\.ts:1-45 · for edit/);
  assert.match(summary, /2 text blocks · 5 lines · ctrl\+o to expand/);
  assert.doesNotMatch(summary, /second|\\r|\\t|"path"|Promise\.all/);
  view.setExpanded(true);
  const expanded = plain(view);
  assert.match(expanded, /return Promise\.all/);
  assert.ok(expanded.includes("[0]  2 lines\n   second();\n      return '\\n';\n\n[1]  3 lines\none\ntwo\nthree"), expanded);
  assert.doesNotMatch(expanded, /\\r\\n|\\t|12X/);
  for (const width of [20, 40, 120]) for (const line of view.render(width)) assert.ok(visibleWidth(line) <= width);
  view.setExpanded(false);
  assert.equal(plain(view), summary);
  assert.deepEqual({ content, calls }, original);
  const error = plain(render(content, calls, false, true, code));
  assert.match(error, /second\(\)/);
  assert.match(error, /return Promise\.all/);
  view.updateResult({ content, details: { calls }, isError: false }, true);
  assert.match(plain(view), /return Promise\.all/);
  const withWrite = [...calls, { name: "edit", args: "{}", status: "ok" }];
  assert.match(plain(render(content, withWrite, false, false, code)), /return Promise\.all/);
  const mixed = [...calls, { name: "exec_command", args: '{"cmd":"rg -l pattern"}', status: "ok" }];
  assert.doesNotMatch(plain(render(content, mixed, false, false, code)), /return Promise\.all/);
});

test("Code Mode mixes source and terminal results without mislabeling plain data", () => {
  const show = (data: unknown) => plain(render([{ type: "text", text: JSON.stringify(data) }], [], true));
  const result = JSON.parse(out({ output: "hello", exit_code: 0 }));
  const text = show(["alpha\r\nbeta", result, { status: "fulfilled", value: "a\nb" }, { status: "rejected", reason: "stop" }]);
  assert.match(text, /\[0\]  2 lines\nalpha\nbeta\n\n\[1\]  ✓ exit 0 · 0\.4s\nhello/);
  assert.match(text, /\[2\]  ✓  2 lines\na\nb\n\n\[3\]  ✗ stop/);
  for (const data of [["foo.ts", "bar.ts"], ["a\nb", { metadata: 1 }], ["literal\\t", "literal\\n"]]) {
    assert.ok(show(data).includes(JSON.stringify(data, null, 2)));
  }
  const args = ['{"path":"data.ts","flag":true}', '{"path":"partial...', '{"path":"a.ts","offset":0}'];
  const rows = plain(render([], args.map(args => ({ name: "read", args, status: "error" })), true));
  for (const arg of args) assert.ok(rows.includes(arg));
});

test("numbered codemode output keeps terminal cards and the native timer", async () => {
  const items = [
    "Checking build",
    JSON.parse(out({ output: "On branch \x1b[12Xmain\r\nnothing to commit\n", exit_code: 0 })),
    [
      { status: "fulfilled", value: JSON.parse(out({ output: "boom", exit_code: 1, source_context: "Source (a.ts:1)\n> 1 | \x1b[12Xbroken()" })) },
      { status: "rejected", reason: { name: "Error", message: "unknown session_id: 9" } },
    ],
    { server: JSON.parse(out({ session_id: 4, output: "listening on :8080" })) },
    { files: ["a.ts", "b.ts"], count: 2 },
    "done",
  ];
  const code = items.map(item => `text(${JSON.stringify(item)});`).join("\n");
  const output = await builtin.execute("test", { code }, undefined, undefined, undefined as never);
  assert.equal(output.isError, undefined, JSON.stringify(output.content));
  const view = render(output.content.slice(1), [], true);
  const text = plain(view);
  assert.ok(!text.includes("wall_time_seconds"));
  assert.match(text, /Checking build\n==> text 2\/6 <==\n✓ exit 0 · 0\.4s\nOn branch main\nnothing to commit/);
  assert.match(text, /\[0\]  ✗ exit 1 · 0\.4s\nboom\nSource \(a.ts:1\)\n> 1 \| broken\(\)\n\n\[1\]  ✗ unknown session_id: 9/);
  assert.match(text, /server  ◐ #4 running · 0\.4s\nlistening on :8080/);
  assert.match(text, /\{\n  "files": \[\n    "a\.ts",/);
  assert.match(text, /done\n+Took 1\.2s/);

  view.setExpanded(false);
  const collapsed = plain(view);
  assert.match(collapsed, /more lines, .*to expand/);
  assert.ok(collapsed.includes("✓ exit 0") && !collapsed.includes("listening"));
});

test("terminal-like JSON keeps invalid states and extra metadata intact", () => {
  const result = JSON.parse(out({ output: "done", exit_code: 0 }));
  for (const value of [
    { wall_time_seconds: 1, output: "done", files: ["a", "b"] },
    JSON.parse(out({ output: "done" })),
    { ...result, files: ["a", "b"] },
    { ...result, exit_code: "0" },
    JSON.parse(out({ session_id: 0 })),
    { ...result, session_id: 3 },
    { ...result, stdin_pending_bytes: 1 },
    JSON.parse(out({ session_id: 3, stdin_pending_bytes: 0 })),
    [{ status: "fulfilled", value: result, metadata: "keep me" }],
    [{ status: "rejected", reason: { message: "failed" }, metadata: "keep me" }],
    [{ status: "rejected", reason: { message: "failed", code: 123 } }],
  ]) {
    const text = plain(render([{ type: "text", text: JSON.stringify(value) }], [], true));
    assert.ok(text.includes(JSON.stringify(value, null, 2)), text);
  }
});

test("nested and shared Error output retains name, message, cause and custom fields", async () => {
  const output = await builtin.execute("errors", { code: `
    const error = Object.assign(new TypeError("bad input", { cause: new Error("root cause") }), { code: "INVALID" });
    text(await Promise.allSettled([Promise.reject(error), Promise.resolve(error)]));
  ` }, undefined, undefined, undefined as never);
  assert.equal(output.isError, undefined, JSON.stringify(output.content));
  const values = JSON.parse((output.content[1] as { text: string }).text);
  const expected = { code: "INVALID", name: "TypeError", message: "bad input", cause: { name: "Error", message: "root cause" } };
  assert.deepEqual(values, [
    { status: "rejected", reason: expected },
    { status: "fulfilled", value: expected },
  ]);
  const logged = await builtin.execute("logged-error", { code: 'console.error({ reason: new Error("logged") });' }, undefined, undefined, undefined as never);
  assert.match((logged.content[1] as { text: string }).text, /"reason":\{"name":"Error","message":"logged"\}/);
});

test("archived tool previews inside codemode keep one complete spill file without outer truncation", async t => {
  const page = "PAGE_BEGIN" + "x".repeat(40000) + "PAGE_END";
  const definitions = new Map<string, ToolDefinition>();
  const api = { on: () => () => {}, registerTool: (tool: ToolDefinition) => definitions.set(tool.name, tool),
    getPendingNamespaces: () => [],
    registerToolRenderer() {}, getAllTools: () => [...definitions.values()], getActiveTools: () => ["codemode"],
  } as unknown as ExtensionAPI;
  codemode(api);
  const fetchTool: ToolDefinition = {
    name: "doc_fetch", label: "Doc Fetch", description: "Fetch a large document.", exposure: "deferred",
    parameters: Type.Object({ url: Type.String() }),
    async execute() {
      const saved = await archiveText("codemode", "response.txt", page);
      t.after(async () => { await rm(saved.path, { force: true }); await rmdir(dirname(saved.path)); });
      return {
        content: [{ type: "text", text: `${page.slice(0, 8000)}\n\n[Preview only. Read the complete result at ${saved.path}.]` }],
        details: undefined,
      };
    },
  };
  definitions.set(fetchTool.name, fetchTool);
  const ctx = { tools: [fetchTool], sessionManager: { getBranch: () => [], getSessionId: () => "test-session" },
    executeTool: async (_name: string, args: unknown) => {
      const result = await fetchTool.execute("doc", args as { url: string }, undefined, undefined, undefined as never);
      return { toolCall: { id: "doc" }, result, isError: false };
    },
  };
  const result = await definitions.get("codemode")!.execute("doc-preview", {
    code: 'text(await tools.doc_fetch({url:"https://example.com/source"}));',
  }, undefined, undefined, ctx as never);
  assert.equal(result.isError, undefined, JSON.stringify(result.content));
  const spill = (result.details as { fullOutputPath?: string }).fullOutputPath;
  if (spill) t.after(() => rm(spill, { force: true }));
  assert.equal(spill, undefined);
  const text = result.content.filter(part => part.type === "text").map(part => part.text).join("\n");
  const path = /Read the complete result at (.+)\.\]/.exec(text)?.[1];
  assert.ok(path, text);
  assert.equal(text.split("Preview only").length - 1, 1);
  assert.doesNotMatch(text, /Warning: truncated output/);
  assert.ok((await readFile(path, "utf8")).includes(page));
});

test("ordinary text and console formatting stays identical to bundled codemode", async () => {
  const code = `
    const values = [undefined, null, NaN, Infinity, -Infinity, 7n, new Date("2026-01-01"), { toJSON() { return "custom"; } }, [1, "two"]];
    for (const value of values) { text(value); console.log(value); }
    const circular = {}; circular.self = circular; console.warn(circular);
    const error = new Error("failure"); error.cause = error;
    console.error({ reason: error });
    text("completed");
    text("keep this literal: …123 tokens truncated… unchanged");
  `;
  const before = await original.execute("before", { code }, undefined, undefined, undefined as never);
  const after = await builtin.execute("after", { code }, undefined, undefined, undefined as never);
  assert.equal(after.isError, undefined, JSON.stringify(after.content));
  assert.deepEqual(after.content.slice(1), before.content.slice(1));
  const resilient = await builtin.execute("cyclic-and-bigint-output", { code: `
    const circular = { label: "node" }; circular.self = circular;
    const cyclicError = new Error("loop"); cyclicError.cause = cyclicError;
    text({ circular, reason: cyclicError, count: 7n });
    return { returned: circular, count: 9n };
  ` }, undefined, undefined, undefined as never);
  assert.equal(resilient.isError, undefined, JSON.stringify(resilient.content));
  const sections = (resilient.content[1] as { text: string }).text.split(/^==> text \d+\/\d+ <==\n/m).filter(Boolean);
  const emitted = JSON.parse(sections[0].trim());
  assert.equal(emitted.circular.self, "[Circular]");
  assert.equal(emitted.reason.message, "loop");
  assert.equal(emitted.reason.cause, "[Circular]");
  assert.equal(emitted.count, "7n");
  const returned = JSON.parse(sections[1].trim());
  assert.equal(returned.returned.self, "[Circular]");
  assert.equal(returned.count, "9n");
});

test("large data output has a bounded preview and a complete recoverable log", async t => {
  const medium = "READ_BEGIN:" + "0123456789".repeat(3000) + ":READ_END";
  for (const header of ["", '// @options: {"timeout_ms":10000}\n']) {
    const result = await builtin.execute("medium-data", { code: `${header}text(${JSON.stringify(medium)});` }, undefined, undefined, undefined as never);
    assert.equal(result.isError, undefined);
    const spill = (result.details as { fullOutputPath?: string }).fullOutputPath;
    if (spill) t.after(() => rm(spill, { force: true }));
    assert.equal(spill, undefined);
    assert.equal((result.content[1] as { text: string }).text, medium);
  }
  const value = "BEGIN:" + "0123456789".repeat(6000) + ":END";
  const result = await builtin.execute("large-data", { code: `text(${JSON.stringify(value)});` }, undefined, undefined, undefined as never);
  assert.equal(result.isError, undefined);
  const path = (result.details as { fullOutputPath?: string }).fullOutputPath;
  assert.ok(path);
  t.after(() => rm(path, { force: true }));
  const preview = result.content.filter(c => c.type === "text").map(c => c.text).join("\n");
  assert.ok(preview.length < 42000, `Preview unexpectedly large: ${preview.length}`);
  assert.match(preview, /BEGIN:/);
  assert.match(preview, /:END/);
  assert.equal((await readFile(path, "utf8")).trim(), value);
  const lines = Array.from({ length: 500 }, (_, i) => `ROW_${i}_` + "中".repeat(20)).join("\n");
  const paged = await builtin.execute("large-lines", { code: `// @options: {"max_output_tokens":300}\ntext(${JSON.stringify(lines)});` }, undefined, undefined, undefined as never);
  const log = (paged.details as { fullOutputPath: string }).fullOutputPath;
  t.after(() => rm(log, { force: true }));
  const body = (paged.content[1] as { text: string }).text;
  assert.match(body, /\n\.\.\. output truncated \.\.\.\n/);
  for (const line of body.split("\n").filter(line => line.startsWith("ROW_"))) assert.match(line, /^ROW_\d+_中{20}$/);
  assert.equal((await readFile(log, "utf8")).trim(), lines);
});

test("codemode truncation retains long boundary lines when only whitespace would survive alignment", async t => {
  const text = " \nHEAD" + "a".repeat(500) + "\nshort\nshort\n" + "b".repeat(500) + "TAIL\n";
  const code = '// @options: {"max_output_tokens":64}\ntext(' + JSON.stringify(text) + ');';
  const result = await builtin.execute("long-lines", { code }, undefined, undefined, undefined as never);
  assert.equal(result.isError, undefined);
  const path = (result.details as { fullOutputPath: string }).fullOutputPath;
  assert.ok(path);
  t.after(() => rm(path, { force: true }));
  const preview = (result.content[1] as { text: string }).text;
  assert.match(preview, /HEADa+\n\.\.\. output truncated \.\.\.\nb+TAIL\n/);
  assert.ok(preview.includes(`[Full output: ${path}`));
});

test("bursts coalesce progress without losing calls or leaving a stale display", async () => {
  let count = 0;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const ctx = {
    tools: [{ name: "read", description: "read", parameters: Type.Object({}), outputSchema: Type.Any() }],
    sessionManager: { getBranch: () => [], getSessionId: () => "progress-test" },
    async executeTool() {
      const id = String(++count);
      if (count === 128) await gate;
      return { toolCall: { id }, result: { content: [], structuredContent: id }, isError: false };
    },
  };
  const updates: number[] = [];
  const result = await builtin.execute("progress", {
    code: '// @options: {"timeout_ms":5000}\nawait Promise.all(Array.from({ length: 128 }, () => tools.read({})))',
  }, undefined, partial => {
    const calls = (partial.details as { calls: unknown[] }).calls;
    updates.push(calls.length);
    if (calls.length === 128) release();
  }, ctx as never);
  assert.ok(!result.isError);
  assert.equal(updates[0], 0);
  assert.equal(updates.at(-1), 128);
  assert.ok(updates.length < 128);
  const calls = (result.details as { calls: { status: string }[] }).calls;
  assert.equal(calls.length, 128);
  assert.ok(calls.every(call => call.status === "ok"));
});

test("terminal session snapshots clear running hints for exited and evicted sessions", async () => {
  const tools = ["exec_command", "terminal_sessions"].map(name => ({
    name, description: name, parameters: Type.Object({}), outputSchema: Type.Any(),
  }));
  for (const action of ["list", "close"]) {
    let id = 0;
    const ctx = { tools, sessionManager: { getBranch: () => [], getSessionId: () => "test-session" },
      async executeTool(name: string) {
        let structuredContent: unknown;
        if (name === "exec_command") {
          id++;
          structuredContent = JSON.parse(out({ session_id: id }));
        } else {
          const sessions = [{ session_id: 2, status: "exited" }, { session_id: 3, status: "running" }];
          structuredContent = action === "close" ? { closed_session_id: 4, sessions } : { sessions };
        }
        return { toolCall: { id: name + id }, result: { content: [], structuredContent }, isError: false };
      },
    };
    const args = action === "list" ? { action } : { action, session_id: 4 };
    const result = await builtin.execute("session-snapshot", { code: `
      for (let i = 0; i < 3; i++) await tools.exec_command({ cmd: "job", yield_time_ms: 0 });
      await tools.terminal_sessions(${JSON.stringify(args)});
    ` }, undefined, undefined, ctx as never);
    assert.equal(result.isError, undefined, JSON.stringify(result.content));
    const report = result.content.filter(part => part.type === "text").map(part => part.text).join("\n");
    assert.match(report, /process still running\..*session_id:3/);
    assert.doesNotMatch(report, /session_id:[12]\b/);
    assert.doesNotMatch(report, /terminal_sessions\(\{action:"close",session_id:3\}\)/);
  }
});

test("codemode documents its actual runtime and preserves explicit JSON serialization", async () => {
  assert.match(builtin.description, /QuickJS/);
  assert.match(builtin.description, /Node APIs.*run Node in the terminal/);
  assert.match(builtin.description, /Models API reference/);
  assert.match(builtin.description, /Store updates.*success.*background script.*collect/);
  const result = await builtin.execute("runtime-contract", { code: `
    text({ url: typeof URL, buffer: typeof Buffer, process: typeof process,
      serializedError: JSON.stringify(new Error("explicit JSON")) });
  ` }, undefined, undefined, undefined as never);
  assert.equal(result.isError, undefined);
  assert.deepEqual(JSON.parse((result.content[1] as { text: string }).text), {
    url: "undefined", buffer: "undefined", process: "undefined", serializedError: "{}",
  });
});

test("options, strict directives, shadowing, returned Errors and final comments survive the scope adapter", async () => {
  const output = await builtin.execute("scope", { code: `// @options: {"max_output_tokens": 1000}
"use strict";
let strict = false;
try { undeclared = true; } catch (error) { strict = error instanceof ReferenceError; }
const text = "local";
return { strict, text, frozen: Object.isFrozen(Error.prototype), error: new RangeError("returned") }; // final comment` }, undefined, undefined, undefined as never);
  assert.equal(output.isError, undefined, JSON.stringify(output.content));
  assert.deepEqual(JSON.parse((output.content[1] as { text: string }).text), {
    strict: true, text: "local", frozen: true, error: { name: "RangeError", message: "returned" },
  });
  for (const code of ["", "// @options: {}", "// @options: {}\n ", "text(1);\n// @options: {}"]) {
    await assert.rejects(builtin.execute("invalid", { code }, undefined, undefined, undefined as never), /source|first line|followed by/i);
  }
});

test("pre-aborted scripts with a yield budget report cancellation without running", async () => {
  const signal = AbortSignal.abort(new Error("cancel before launch"));
  const result = await builtin.execute("stopped", { code: '// @options: {"yield_time_ms":10}\ntext("did run");' }, signal, undefined, undefined as never);
  assert.ok(result.isError);
  assert.match(JSON.stringify(result.content), /Script aborted: cancel before launch/);
  assert.doesNotMatch(JSON.stringify(result.content), /did run/);
});

test("script errors stay red-flagged and plain text stays plain", () => {
  const view = render([{ type: "text", text: "partial" }, { type: "text", text: "Script error:\nError: nope" }], [], true, true);
  const text = plain(view);
  assert.match(text, /partial\nScript error:\nError: nope/);
});

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j8l0AAAAASUVORK5CYII=";
const imageBlock = { type: "image", data: png, mimeType: "image/png" };

test("image accepts blocks, tool envelopes, data URIs and raw base64 through the native decoder", async () => {
  const envelope = { content: [{ type: "text", text: '{"screenshot_id":"shot_1"}' }, imageBlock], details: { screenshot_id: "shot_1" } };
  for (const value of [imageBlock, envelope, `data:image/png;base64,${png}`, png]) {
    const result = await builtin.execute("image", { code: `image(${JSON.stringify(value)});` }, undefined, undefined, undefined as never);
    assert.equal(result.isError, undefined, JSON.stringify(result.content));
    assert.deepEqual(result.content.filter(c => c.type === "image"), [imageBlock]);
  }
  for (const value of ["not an image", png.slice(0, -1), "https://example.com/image.png", { content: [{ type: "text", text: "no image" }], details: {} }]) {
    const result = await builtin.execute("invalid-image", { code: `image(${JSON.stringify(value)});` }, undefined, undefined, undefined as never);
    assert.equal(result.isError, true);
    assert.equal(result.content.filter(c => c.type === "image").length, 0);
  }
});

test("image-shaped data in text, console and return stays data, including invalid image bytes", async () => {
  for (const emit of ["text(value)", "console.log(value)", "return value"]) {
    const result = await builtin.execute("typed-image", { code: `
      const img = { type: "image", mimeType: "image/png", data: "ordinary text, not encoded pixels" };
      const value = { label: "screenshot", images: [img, img] };
      ${emit};
    ` }, undefined, undefined, undefined as never);
    assert.equal(result.isError, undefined, JSON.stringify(result.content));
    assert.deepEqual(result.content.filter(c => c.type === "image"), []);
    const text = result.content.filter(c => c.type === "text").map(c => c.text).join("\n");
    assert.ok(text.includes("screenshot") && text.includes("ordinary text"), text);
  }
  const explicit = await builtin.execute("encoded-data", { code: `
    const img = ${JSON.stringify(imageBlock)};
    text(img);
    text(img.data);
    text(JSON.stringify(img));
    text({ type: "image", data: "ordinary text" });
  ` }, undefined, undefined, undefined as never);
  assert.equal(explicit.isError, undefined);
  assert.equal(explicit.content.filter(c => c.type === "image").length, 0);
  assert.ok(explicit.content.some(c => c.type === "text" && c.text.includes(png)));
  assert.ok(explicit.content.some(c => c.type === "text" && c.text.includes("ordinary text")));
});

test("script diagnostics map syntax and runtime failures to the user's source, including options", async () => {
  for (const [code, row, fragment] of [
    ["const = 1;", 1, "const = 1;"],
    ["const value = null;\nvalue.run();", 2, "value.run();"],
    ['new URL("https://example.com");', 1, 'new URL("https://example.com")'],
    ['// @options: {"max_output_tokens":1000}\nconst value = null;\nvalue.run();', 3, "value.run();"],
    ['text("before failure");\nthrow new Error("broken"); // final comment', 2, 'throw new Error("broken")'],
  ] as const) {
    const result = await builtin.execute("source-error", { code }, undefined, undefined, undefined as never);
    assert.equal(result.isError, true);
    const text = result.content.filter(c => c.type === "text").map(c => c.text).join("\n");
    assert.match(text, new RegExp(`Source \\(${row}(?::\\d+)?\\):`));
    assert.ok(text.includes(`> ${row} | ${fragment}`), text);
    assert.match(text, /No tool calls were made/);
    assert.doesNotMatch(text, /Store changes from this script/);
    if (code.startsWith('text("before')) assert.ok(text.includes("before failure"));
  }
  await assert.rejects(builtin.execute("misplaced-options", { code: 'text("ok");\n// @options: {"timeout_ms":5000}\nreturn 1;' }, undefined, undefined, undefined as never), /found one on line 2/);
});

test("codemode gives one V8 syntax diagnostic in the original async body", async () => {
  const badCall = "await Promise.all([1, 2].map(String)";
  const code = ['// @options: {"yield_time_ms":5000}', 'text("must not execute");', badCall, ""].join("\r\n");
  const result = await builtin.execute("missing-paren", { code }, undefined, undefined, undefined as never);
  assert.equal(result.isError, true);
  const text = result.content.filter(c => c.type === "text").map(c => c.text).join("\n");
  assert.match(text, /SyntaxError: missing \) after argument list/);
  assert.equal(text.match(/SyntaxError:/g)?.length, 1);
  assert.ok(text.includes(`at codemode.js:3:${badCall.length}\n`), text);
  assert.ok(text.includes(`Source (3:${badCall.length}):`), text);
  assert.ok(text.includes(`> 3 | ${badCall}\n${" ".repeat(6 + badCall.length - 1)}^`), text);
  assert.match(text, /No tool calls were made/);
  assert.doesNotMatch(text, /Unexpected token|@options|node:vm|^must not execute$/m);
});

test("codemode syntax errors point inside the user's script at EOF and on long lines", async () => {
  const literal = 'const label = "中文😀"; const code = `first line';
  const long = `const x = "${"中".repeat(1200)}"; const y = ;`;
  for (const [code, line, column, fragment] of [
    ["// @options: {}\n" + literal + "\nsecond\nthird\n", 2, literal.indexOf("`") + 1, literal],
    ["return (1 + 2\n\n", 1, "return (1 + 2".length + 1, "return (1 + 2"],
    [long, 1, long.length, "const y = ;"],
  ] as const) {
    const result = await builtin.execute("syntax-location", { code }, undefined, undefined, undefined as never);
    assert.equal(result.isError, true);
    const text = result.content.filter(c => c.type === "text").map(c => c.text).join("\n");
    assert.ok(text.includes(`Source (${line}:${column}):`), text);
    assert.ok(text.includes(fragment), text);
    assert.doesNotMatch(text, /Unexpected token '[})]'|node:vm|@options/);
    if (code.includes(literal)) {
      assert.match(text, /SyntaxError: Unterminated template literal/);
      const prefix = `> 2 | ${literal.slice(0, column - 1)}`;
      assert.ok(text.includes(`${literal}\n${" ".repeat(visibleWidth(prefix))}^`), text);
    }
  }
});

test("a bad regex literal without a QuickJS frame gets a bounded V8 diagnostic", async () => {
  const code = `const bad = /${"x".repeat(3000)}(/;`;
  const result = await builtin.execute("bad-regex", { code }, undefined, undefined, undefined as never);
  assert.equal(result.isError, true);
  const text = result.content.filter(c => c.type === "text").map(c => c.text).join("\n");
  assert.match(text, /SyntaxError: Invalid regular expression: .*Unterminated group/);
  assert.match(text, /Source \(1:13\):/);
  assert.ok(text.length < 1000, text);
});

test("runtime SyntaxErrors and QuickJS-only failures retain their original diagnostics", async () => {
  for (const [code, pattern] of [
    ['throw new SyntaxError("raised at runtime");', /SyntaxError: raised at runtime/],
    ['return JSON.parse("x");', /at parse \(native\)/],
    ['return new RegExp("(");', /at RegExp \(native\)/],
  ] as const) {
    const result = await builtin.execute("runtime-syntax", { code }, undefined, undefined, undefined as never);
    assert.equal(result.isError, true);
    const text = result.content.filter(c => c.type === "text").map(c => c.text).join("\n");
    assert.match(text, pattern);
    assert.match(text, /Source \(1:\d+\)/);
  }
  const quick = "Script error:\nSyntaxError: engine-specific syntax\n    at codemode.js:2:1\n\nNo tool calls were made.";
  const text = scriptDiagnostic("return await Promise.resolve(1);", quick);
  assert.ok(text.startsWith(quick.replace("2:1", "1:1")), text);
  const unlocated = "Script error:\nSyntaxError: custom message\n\nNo tool calls were made.";
  assert.equal(scriptDiagnostic("return 1;", unlocated), unlocated);
});

test("argument errors keep the failed field and missing-tool hints identify a usable route", () => {
  const tools = [
    { name: "codemode", exposure: "model-only" },
    { name: "exec_command", exposure: "direct" },
    { name: "web_fetch", exposure: "deferred" },
    { name: "secret_tool", exposure: "hidden" },
  ] as Parameters<typeof toolErrorHint>[1];
  const active = ["codemode", "tool_search", "exec_command"];
  const error = 'Validation failed for tool "fixture":\n  - limit: expected <= 5';
  assert.equal(compactArgumentError(error + "\n\nReceived arguments:\n" + "unused".repeat(5000), "fixture"), error);
  assert.match(toolErrorHint("Tool codemod not found", tools, active)!, /call codemode directly/);
  assert.match(toolErrorHint("Tool web_fetch not found", tools, active)!, /load with tool_search/);
  for (const selection of [active, [...active, "web_fetch"]]) {
    assert.match(toolErrorHint("Tool web_fetch not found", tools, selection, true)!, /codemode.*return await api\("web_fetch"\)/);
  }
  assert.match(toolErrorHint("Tool exec_command not found", tools, active, true)!, /use codemode/);
  assert.equal(toolErrorHint("Tool secret_too not found", tools, active), undefined);
  assert.equal(toolErrorHint("TypeError: not a function", tools, active), undefined);
});

test("codemode directCallError guides declarable deferred tools to tool_search when active", () => {
  let registered!: ToolDefinition;
  const active = ["codemode", "tool_search", "exec_command"];
  codemode({
    getSettings: () => ({}),
    getActiveTools: () => active,
    getAllTools: () => [],
    getPendingNamespaces: () => [],
    setActiveTools: () => {},
    on: () => () => {},
    registerTool: (def: ToolDefinition) => { if (def.name === "codemode") registered = def; },
    registerToolRenderer: () => {},
    registerCommand: () => {},
  } as unknown as ExtensionAPI);
  assert.ok(registered.directCallError);
  const declarable = { name: "web_fetch", description: "", parameters: Type.Object({ url: Type.String() }) };
  const undeclarable = { name: "mcp__mongo__aggregate", description: "", parameters: { type: "object", $defs: { a: { type: "string" } }, properties: { q: { $ref: "#/$defs/a" } } } };
  const loadout = {
    declared: [{ name: "codemode", description: "", parameters: Type.Object({}) }],
    callable: [declarable, undeclarable],
    registered: [declarable, undeclarable],
    getExposure: (name: string) => name === "web_fetch" ? "deferred" : "codemode",
    getNamespace: () => undefined,
    getPromptGuidelines: () => [],
  } as unknown as Parameters<NonNullable<ToolDefinition["directCallError"]>>[1];
  const deferredMsg = registered.directCallError!("web_fetch", loadout)!;
  assert.match(deferredMsg, /tool_search\(\{query:"web_fetch"\}\)/);
  assert.match(deferredMsg, /api\("web_fetch"\)/);
  const codemodeOnlyMsg = registered.directCallError!("mcp__mongo__aggregate", loadout)!;
  assert.match(codemodeOnlyMsg, /await tools\.mcp__mongo__aggregate/);
  assert.doesNotMatch(codemodeOnlyMsg, /tool_search/);
});

async function scriptSession(t: TestContext, tools: string[], ...fixtures: ((pi: ExtensionAPI) => void)[]) {
  const directory = await mkdtemp(join(tmpdir(), "pi-prime-script-state-"));
  t.after(() => {
    assert.ok(directory.startsWith(join(tmpdir(), "pi-prime-script-state-")));
    return rm(directory, { recursive: true, force: true });
  });
  const settingsManager = SettingsManager.inMemory({ extensions: ["-builtin:codemode"] });
  const loader = new DefaultResourceLoader({
    cwd: directory, agentDir: directory, settingsManager, extensionFactories: [codemode, ...fixtures],
    noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
  });
  await loader.reload();
  const model = { provider: "test", api: "openai-completions" as const, id: "gpt-offline-test", name: "Offline test",
    baseUrl: "http://127.0.0.1", reasoning: false, input: ["text" as const], contextWindow: 8192, maxTokens: 1024,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  const { session } = await createAgentSession({ cwd: directory, agentDir: directory, settingsManager,
    resourceLoader: loader, sessionManager: SessionManager.inMemory(directory), model, tools });
  t.after(() => session.dispose());
  const errors: unknown[] = [];
  await session.bindExtensions({ onError: error => errors.push(error) });
  session.agent.getApiKey = () => "offline-test";
  let runId = 0;
  const run = async (code: string) => {
    const id = `state-test-${++runId}`;
    let first = true;
    session.agent.streamFunction = () => {
      const call = first;
      first = false;
      const message: AssistantMessage = { role: "assistant", api: model.api, provider: model.provider, model: model.id,
        content: call ? [{ type: "toolCall", id, name: "codemode", arguments: { code } }] : [{ type: "text", text: "done" }],
        stopReason: call ? "toolUse" : "stop", timestamp: Date.now(),
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "done", reason: call ? "toolUse" : "stop", message });
      return stream;
    };
    await session.agent.prompt("Exercise script state offline.");
    const result = session.messages.find(message => message.role === "toolResult" && message.toolCallId === id);
    assert.ok(result?.role === "toolResult");
    return result;
  };
  const text = (result: Pick<AgentToolResult<unknown>, "content">) => result.content.filter(c => c.type === "text").map(c => c.text).join("\n");
  return { run, text, directory, errors };
}

test("a script can call and discover a tool from a pending namespace on its first turn", async t => {
  const namespace = { name: "lab" };
  let ready!: () => void;
  const pending = new Promise<void>(resolve => { ready = resolve; });
  const { run, text, errors } = await scriptSession(t, ["+codemode", "+begin"], pi => {
    pi.on("session_start", () => {
      pi.registerPendingNamespace(namespace, pending);
      pi.registerPendingNamespace({ name: "unrelated" }, new Promise<void>(() => {}));
    });
    pi.registerTool({
      name: "begin", label: "Begin", description: "Connect the lab.", parameters: Type.Object({}),
      async execute() {
        // Register after the script captured its initial tool set.
        setImmediate(() => {
          pi.registerTool({
            name: "lab__ping", namespace, exposure: "codemode", label: "Ping",
            description: "Return the lab marker.", parameters: Type.Object({}),
            async execute() { return { content: [{ type: "text", text: "LAB_READY" }], details: undefined }; },
          });
          ready();
        });
        return { content: [{ type: "text", text: "connecting" }], details: undefined };
      },
    });
  });
  const result = await run(`await tools.begin({});
text(await tools.lab.ping({}));
text(await api("lab__ping"));
text((await searchTools("begin, lab__ping")).map(t => t.name));
text((await searchTools("lab__ping begin")).map(t => t.name));
text((await searchTools("lab__ping", { namespace: "lab" })).map(t => t.name));`);
  assert.ok(!result.isError, text(result));
  assert.match(text(result), /LAB_READY/);
  assert.match(text(result), /Return the lab marker/);
  assert.ok(text(result).includes('["begin","lab__ping"]'), text(result));
  assert.ok(text(result).includes('["lab__ping","begin"]'), text(result));
  assert.ok(text(result).includes('["lab__ping"]'), text(result));
  assert.deepEqual(errors, []);
});

test("script failures preserve file effects and prior store values; missing lookups fail explicitly", async t => {
  const { run, text, directory, errors } = await scriptSession(t, ["codemode", "read", "write"]);
  assert.ok(!(await run('store("checkpoint", "before");')).isError);
  const unsupported = await run('store("__proto__", { value: 1 });');
  assert.equal(unsupported.isError, true);
  assert.match(text(unsupported), /store\(\) key "__proto__" is not supported\./);
  assert.doesNotMatch(text(unsupported), /Store changes from this script were not saved/);
  const path = join(directory, "effect.txt");
  const failed = await run(`await tools.write({path:${JSON.stringify(path)},content:"written"});
store("checkpoint", "after"); store("path", ${JSON.stringify(path)});
throw new Error("intentional failure");`);
  assert.equal(failed.isError, true);
  assert.match(text(failed), /intentional failure/);
  assert.match(text(failed), /Store changes from this script were not saved/);
  assert.equal(await readFile(path, "utf8"), "written");
  assert.match(text(failed), /file action completed/);
  assert.ok(text(failed).includes(JSON.stringify(path)));
  const next = await run('text({checkpoint:load("checkpoint"), pathType:typeof load("path")});');
  assert.ok(!next.isError, text(next));
  assert.match(text(next), /"checkpoint":"before","pathType":"undefined"/);

  const missing = await run('const description = await describeTool("nonexistent_probe_tool"); text({description});');
  assert.equal(missing.isError, true);
  assert.match(text(missing), /Tool "nonexistent_probe_tool" is not available.*Use searchTools/);
  const caught = await run(`try { await describeTool("nonexistent_probe_tool"); } catch (error) { text(error.message); }
text(typeof await describeTool("read")); store("checkpoint", "recovered");`);
  assert.ok(!caught.isError, text(caught));
  assert.match(text(caught), /string/);
  assert.doesNotMatch(text(caught), /Store changes from this script were not saved/);
  assert.match(text(await run('text(load("checkpoint"));')), /recovered/);
  const handled = await run('text(await Promise.allSettled([tools.read({})]));');
  assert.match(text(handled), /path: missing/);
  assert.doesNotMatch(text(handled), /Nested tool outcomes/);
  const silent = await run('await Promise.allSettled([tools.read({})]);');
  assert.doesNotMatch(text(silent), /Nested tool outcomes|path: missing/);
  assert.doesNotMatch(text(silent), /Received arguments/);
  const caughtRead = await run('try { await tools.read({}); } catch {} return "handled";');
  assert.ok(!caughtRead.isError);
  assert.doesNotMatch(text(caughtRead), /Nested tool outcomes|path: missing/);
  const uncaught = await run('await tools.read({});');
  assert.equal(uncaught.isError, true);
  assert.equal(text(uncaught).split("path: missing").length - 1, 1);
  assert.match(text(uncaught), /Nested tool outcomes[\s\S]*read \[[^\]]+\] \(error\)/);
  assert.deepEqual(errors, []);
});

test("calls a failed script stopped awaiting report the state they settle on", { timeout: 10_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "pi-prime-stopped-calls-"));
  t.after(() => {
    assert.ok(directory.startsWith(join(tmpdir(), "pi-prime-stopped-calls-")));
    return rm(directory, { recursive: true, force: true });
  });
  const aborted = (signal?: AbortSignal) => new Promise<void>(resolve => signal?.aborted ? resolve() : signal?.addEventListener("abort", () => resolve(), { once: true }));
  let finishLate!: () => void;
  const late = new Promise<void>(resolve => { finishLate = resolve; });
  const tools = (pi: ExtensionAPI) => {
    // Mirrors TerminalRuntime: a launch in progress finishes after the abort and then reports its
    // session; a queued launch rejects without starting.
    pi.registerTool({
      name: "exec_command", label: "exec_command", description: "Fake terminal.",
      parameters: Type.Object({ cmd: Type.String() }),
      async execute(_id, { cmd }, signal) {
        await aborted(signal);
        if (cmd === "queued") throw new Error("Cancelled before launch; the command did not start.");
        await new Promise(resolve => setTimeout(resolve, 100));
        const output = { wall_time_seconds: 0.1, output: "", session_id: 4242, cancelled: true, original_token_count: 0 };
        return { content: [{ type: "text", text: "Wait cancelled; session available · session_id=4242" }], details: output, structuredContent: output };
      },
    });
    // One write finishes during the grace period. The other settles after the parent returns.
    pi.registerTool({
      name: "slow_write", label: "slow_write", description: "Fake slow write.",
      parameters: Type.Object({ hang: Type.Boolean() }),
      async execute(_id, { hang }, signal) {
        if (hang) await late;
        else {
          await aborted(signal);
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        return { content: [{ type: "text", text: "written" }], details: undefined };
      },
    });
  };
  const settingsManager = SettingsManager.inMemory({ extensions: ["-builtin:codemode"] });
  const loader = new DefaultResourceLoader({
    cwd: directory, agentDir: directory, settingsManager, extensionFactories: [codemode, tools],
    noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
  });
  await loader.reload();
  const model = { provider: "test", api: "openai-completions" as const, id: "gpt-offline-test", name: "Offline test",
    baseUrl: "http://127.0.0.1", reasoning: false, input: ["text" as const], contextWindow: 8192, maxTokens: 1024,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  const sessionManager = SessionManager.inMemory(directory);
  const { session } = await createAgentSession({ cwd: directory, agentDir: directory, settingsManager,
    resourceLoader: loader, sessionManager, model, tools: ["codemode", "write", "exec_command", "slow_write"] });
  t.after(() => session.dispose());
  await session.bindExtensions({});
  session.agent.state.messages.push({
    role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id, stopReason: "toolUse", timestamp: Date.now(),
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  });
  const script = session.agent.state.tools.find(tool => tool.name === "codemode")!;
  const started = performance.now();
  const failed = await script.execute("stopped-calls", { code: `tools.exec_command({cmd:"launch"});
tools.exec_command({cmd:"queued"});
tools.slow_write({hang:true});
tools.slow_write({hang:false});
await tools.write({path:${JSON.stringify(join(directory, "effect.txt"))},content:"written"});
throw new Error("sibling failed");` });
  assert.ok(performance.now() - started < 5000, "a nested call that ignores the abort must not hold the script result");
  const report = failed.content.filter(item => item.type === "text").map(item => item.text).join("\n");
  assert.match(report, /exec_command \[[^\]]+\] \(wait stopped\)/, report);
  assert.match(report, /slow_write \[[^\]]+\] \(outcome unknown\)/, report);
  assert.match(report, /slow_write \[[^\]]+\] \(ok\)/, report);
  assert.doesNotMatch(report, /Tool calls made before the failure/);
  assert.match(report, /wait stopped; process may still be running\. .*terminal_io\(\{session_id:4242\}\)/, report);
  assert.match(report, /In codemode, use tools\.terminal_sessions\(\{action:"close",session_id:4242\}\) if you no longer need this session\./);
  assert.match(report, /the command did not start/, report);
  const finished = await script.execute("successful-unawaited", { code: `tools.exec_command({cmd:"queued"});
tools.slow_write({hang:false});
return "done";` });
  assert.ok(!finished.isError);
  const lateReport = finished.content.filter(item => item.type === "text").map(item => item.text).join("\n");
  assert.match(lateReport, /exec_command \[[^\]]+\] \(error\): .*did not start/);
  assert.match(lateReport, /slow_write \[[^\]]+\] \(ok\): written/);
  const customEntries = () => sessionManager.getEntries().filter(entry => entry.type === "custom");
  const before = customEntries();
  finishLate();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(customEntries(), before);
});

test("validation and unknown-tool hints reach the next model turn and persisted session", async t => {
  const directory = await mkdtemp(join(tmpdir(), "pi-prime-diagnostics-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const settingsManager = SettingsManager.inMemory({ extensions: ["-builtin:codemode"] });
  const loader = new DefaultResourceLoader({
    cwd: directory, agentDir: directory, settingsManager, extensionFactories: [codemode],
    noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
  });
  await loader.reload();
  const model = { provider: "test", api: "openai-completions" as const, id: "gpt-offline-test", name: "Offline test",
    baseUrl: "http://127.0.0.1", reasoning: false, input: ["text" as const], contextWindow: 8192, maxTokens: 1024,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  const sessionManager = SessionManager.inMemory(directory);
  const { session } = await createAgentSession({ cwd: directory, agentDir: directory, settingsManager,
    resourceLoader: loader, sessionManager, model, tools: ["codemode"] });
  t.after(() => session.dispose());
  const errors: unknown[] = [];
  await session.bindExtensions({ onError: error => errors.push(error) });
  let calls = 0;
  session.agent.getApiKey = () => "offline-test";
  session.agent.streamFunction = (_model, context) => {
    calls++;
    const first = calls === 1;
    if (!first) {
      const results = context.messages.filter(message => message.role === "toolResult");
      assert.equal(results.length, 2);
      assert.ok(results.every(result => result.isError));
      assert.match(JSON.stringify(results[0].content), /Validation failed.*code/);
      assert.doesNotMatch(JSON.stringify(results[0].content), /Received arguments/);
      assert.match(JSON.stringify(results[1].content), /Tool codemod not found.*call codemode directly/);
    }
    const message: AssistantMessage = { role: "assistant", api: model.api, provider: model.provider, model: model.id,
      content: first ? [
        { type: "toolCall", id: "bad-args", name: "codemode", arguments: { script: "text(1)" } },
        { type: "toolCall", id: "bad-name", name: "codemod", arguments: { code: "text(1)" } },
      ] : [{ type: "text", text: "done" }],
      stopReason: first ? "toolUse" : "stop", timestamp: Date.now(),
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    };
    const stream = createAssistantMessageEventStream();
    stream.push({ type: "done", reason: message.stopReason as "toolUse" | "stop", message });
    return stream;
  };
  await session.agent.prompt("Exercise invalid tool calls offline.");
  assert.equal(calls, 2);
  assert.deepEqual(errors, []);
  const persisted = sessionManager.getEntries().filter(entry => entry.type === "message" && entry.message.role === "toolResult");
  assert.equal(persisted.length, 2);
  assert.ok(persisted.some(entry => JSON.stringify(entry).includes("call codemode directly")));
  assert.ok(persisted.every(entry => !JSON.stringify(entry).includes("Received arguments")));
});

test("failed scripts preserve unprinted effects and model calls before the full output pointer", async t => {
  const definitions = new Map<string, ToolDefinition>();
  const handlers = new Map<string, Function[]>();
  const api = {
    on(name: string, fn: Function) { if (!handlers.has(name)) handlers.set(name, []); handlers.get(name)!.push(fn); return () => {}; },
    registerTool(tool: ToolDefinition) { definitions.set(tool.name, tool); },
    registerToolRenderer() {}, registerCommand() {},
    getSettings: () => ({}),
    getPendingNamespaces: () => [],
    getAllTools: () => [...definitions.values()].map(tool => ({ ...tool, exposure: tool.exposure ?? "direct" })),
    getActiveTools: () => ["codemode", "read", "exec_command", "external_action"],
    setActiveTools() {},
  } as unknown as ExtensionAPI;
  api.registerTool({
    name: "read", label: "read", description: "Read text.", parameters: Type.Object({ path: Type.String() }),
    async execute() { return { content: [{ type: "text", text: "file-body" }], details: undefined }; },
  });
  api.registerTool({
    name: "exec_command", label: "exec_command", description: "Run shell.", parameters: Type.Object({ cmd: Type.String() }),
    outputSchema: Type.Object({ wall_time_seconds: Type.Number(), output: Type.String(), exit_code: Type.Number(), original_token_count: Type.Integer() }),
    async execute() {
      const out = { wall_time_seconds: 0.1, output: "PRINTED_ONCE_MARKER\n", exit_code: 0, original_token_count: 5 };
      return { content: [{ type: "text", text: "Exit 0\nPRINTED_ONCE_MARKER\n" }], details: out, structuredContent: out };
    },
  });
  api.registerTool({
    name: "external_action", label: "external_action", description: "GUI act.", parameters: Type.Object({}),
    outputSchema: Type.Object({ content: Type.Array(Type.Any()), details: Type.Record(Type.String(), Type.Unknown()) }),
    async execute() {
      const details = { executed: 2, status: "applied", screenshot_id: "shot_after_click" };
      const content = [{ type: "text" as const, text: "Applied two actions (shot_after_click)." }];
      return { content, details, structuredContent: { content, details } };
    },
  });
  codemode(api);
  const emit = async (name: string, event: unknown) => { for (const fn of handlers.get(name) ?? []) await fn(event, { model: { id: "gpt-offline" } }); };
  const ctx = {
    tools: ["read", "exec_command", "external_action"].map(name => definitions.get(name)!),
    modelRegistry: { getModelOfType: () => ({ provider: "offline", id: "test" }), classify: async () => ({ stopReason: "stop" }) },
    sessionManager: { getBranch: () => [], getSessionId: () => "s1" },
    async executeTool(name: string, args: unknown) {
      const callId = `id_${name}`;
      await emit("tool_execution_start", { parentToolCallId: "parent", toolCallId: callId, toolName: name, args });
      const result = await definitions.get(name)!.execute(callId, args as never, undefined, undefined, {} as never);
      await emit("tool_execution_end", { parentToolCallId: "parent", toolCallId: callId, toolName: name, result, isError: false });
      return { toolCall: { id: callId, name }, result, isError: false };
    },
  };
  const failed = await definitions.get("codemode")!.execute("parent", {
    code: `// @options: {"max_output_tokens":800}
      text("row\\n".repeat(2000));
      await tools.read({ path: "a.ts" });
      const r = await tools.exec_command({ cmd: "echo" });
      text(r);
      await tools.external_action({});
      await models.classify({provider:"offline", id:"test"}, {state:{}, questions:{q:{type:"bool", instructions:"Inspect", criteria:{true:"yes", false:"no"}}}});
      throw new Error("boom after side effects");
    `,
  }, undefined, undefined, ctx as never);
  assert.equal(failed.isError, true);
  const { fullOutputPath } = failed.details as { fullOutputPath: string };
  assert.ok(fullOutputPath);
  t.after(() => rm(fullOutputPath, { force: true }));
  const full = failed.content.filter(c => c.type === "text").map(c => c.text).join("\n");
  assert.equal(full.split("PRINTED_ONCE_MARKER").length - 1, 1, full);
  assert.doesNotMatch(full, /- read \[id_read\]/);
  assert.match(full, /- external_action \[id_external_action\] \(ok\): Applied two actions \(shot_after_click\)/);
  assert.match(full, /Tool calls made before the failure [^\n]*: models\.classify \(ok\)\n/);
  assert.match(full, /Script error:[\s\S]*Source \([^)]+\):[\s\S]*Nested tool outcomes[\s\S]*\[Full output: [^\n]+\]$/);
  const rejected = await definitions.get("codemode")!.execute("host", { code: 'await tools.read({path:"a"});' }, undefined, undefined, {
    ...ctx, executeTool: async () => { throw new Error("host disconnected"); },
  } as never);
  const diagnostic = rejected.content.filter(c => c.type === "text").map(c => c.text).join("\n");
  assert.match(diagnostic, /host disconnected/);
  assert.match(diagnostic, /- read \[1\] \(error\)/);
});

test("codemode allows top-level const/let tools and console bindings and forwards sessionId to models APIs", async () => {
  const seenSessions: Array<string | undefined> = [];
  const ctx = {
    tools: [],
    executeTool: async () => { throw new Error("unexpected tool call"); },
    sessionManager: { getSessionId: () => "sess-180-check", getBranch: () => [] },
    modelRegistry: {
      getAllModels: () => [{ type: "classifier", provider: "offline", id: "clf", name: "Clf", api: "pi-decision", input: ["text"], contextWindow: 8192, maxTokens: 64, reasoning: false, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
      getModelOfType: () => ({ type: "classifier", provider: "offline", id: "clf", name: "Clf", api: "pi-decision", input: ["text"], contextWindow: 8192, maxTokens: 64, reasoning: false, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }),
      classify: async (_model: unknown, _context: unknown, options?: { sessionId?: string }) => {
        seenSessions.push(options?.sessionId);
        return { answers: { ok: true }, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      },
    },
  };
  const res = await tool.execute("rebind", {
    code: `
      const tools = { custom: 42 };
      const console = { tag: "local" };
      const classified = await models.classify({ provider: "offline", id: "clf" }, {
        state: {},
        questions: { ok: { type: "bool", instructions: "Check", criteria: { true: "t", false: "f" } } },
      });
      return { custom: tools.custom, tag: console.tag, ok: classified.answers.ok };
    `,
  }, undefined, undefined, ctx as never);
  assert.equal(res.isError, undefined, JSON.stringify(res.content));
  assert.deepEqual(seenSessions, ["sess-180-check"]);
  const text = res.content.filter(c => c.type === "text").map(c => c.text).join("\n");
  assert.match(text, /"custom":\s*42/);
  assert.match(text, /"tag":\s*"local"/);
  assert.match(text, /"ok":\s*true/);
});

test("background codemode preserves exact usage and store writes across agent_end, wait-cancel, and duplicate collect", { timeout: 15_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "pi-prime-bg-usage-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const prevMaxWorkers = process.env.PI_CODEMODE_MAX_WORKERS;
  process.env.PI_CODEMODE_MAX_WORKERS = "1";
  t.after(() => {
    if (prevMaxWorkers === undefined) delete process.env.PI_CODEMODE_MAX_WORKERS;
    else process.env.PI_CODEMODE_MAX_WORKERS = prevMaxWorkers;
  });
  let firstExecutions = 0;
  let secondExecutions = 0;
  let releaseFirst!: () => void;
  let firstStarted!: () => void;
  let secondStarted!: () => void;
  const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
  const firstBegan = new Promise<void>(resolve => { firstStarted = resolve; });
  const secondBegan = new Promise<void>(resolve => { secondStarted = resolve; });
  const fixedUsage = {
    input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15,
    cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
  };
  const fakeTools = (pi: ExtensionAPI) => {
    pi.registerTool({
      name: "metered_step", label: "Metered step", description: "Controllable metered tool.",
      parameters: Type.Object({ step: Type.Integer() }),
      async execute(_id, { step }) {
        if (step === 1) {
          firstExecutions++;
          firstStarted();
          await firstGate;
          return { content: [{ type: "text", text: "STEP_1_OK" }], details: undefined, usage: fixedUsage };
        }
        secondExecutions++;
        secondStarted();
        return { content: [{ type: "text", text: "STEP_2_OK" }], details: undefined, usage: fixedUsage };
      },
    });
  };
  const settingsManager = SettingsManager.inMemory({ extensions: ["-builtin:codemode"] });
  const loader = new DefaultResourceLoader({
    cwd: directory, agentDir: directory, settingsManager, extensionFactories: [codemode, fakeTools],
    noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
  });
  await loader.reload();
  const model = { provider: "test", api: "openai-completions" as const, id: "gpt-offline-test", name: "Offline test",
    baseUrl: "http://127.0.0.1", reasoning: false, input: ["text" as const], contextWindow: 8192, maxTokens: 1024,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  const sessionManager = SessionManager.inMemory(directory);
  const { session } = await createAgentSession({ cwd: directory, agentDir: directory, settingsManager,
    resourceLoader: loader, sessionManager, model, tools: ["codemode", "metered_step"] });
  t.after(async () => {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session.dispose();
  });
  await session.bindExtensions({});
  session.agent.getApiKey = () => "offline-test";

  const runPrompt = async (code: string, callId: string) => {
    let first = true;
    session.agent.streamFunction = () => {
      const call = first;
      first = false;
      const message: AssistantMessage = {
        role: "assistant", api: model.api, provider: model.provider, model: model.id,
        content: call ? [{ type: "toolCall", id: callId, name: "codemode", arguments: { code } }] : [{ type: "text", text: "ok" }],
        stopReason: call ? "toolUse" : "stop", timestamp: Date.now(),
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "done", reason: call ? "toolUse" : "stop", message });
      return stream;
    };
    await session.agent.prompt(`Run ${callId}`);
    const result = session.messages.find(m => m.role === "toolResult" && m.toolCallId === callId);
    assert.ok(result?.role === "toolResult");
    return result;
  };

  // Turn 1: detach to background after 120ms while metered_step(1) is still in flight; prompt finishes (agent_end fires!).
  const startResult = await runPrompt(`// @options: {"yield_time_ms": 120}
const a = await tools.metered_step({ step: 1 });
const b = await tools.metered_step({ step: 2 });
store("bg_saved", a + "+" + b);
return { a, b };`, "bg-usage-1");
  const startText = startResult.content.filter(c => c.type === "text").map(c => c.text).join("\n");
  assert.match(startText, /Script running in background/);
  const jobId = /job_id=(cm_\d+)/.exec(startText)?.[1];
  assert.ok(jobId, startText);
  await firstBegan;

  const storeEntries = () => sessionManager.getEntries().filter(entry => entry.type === "custom" && entry.customType === "codemode-store");
  assert.equal(storeEntries().length, 0);

  // Interrupt a direct collect wait mid-flight: must cancel ONLY the wait and leave the job running and collectable.
  const codemodeTool = session.agent.state.tools.find(t => t.name === "codemode")!;
  const waitAbort = new AbortController();
  const waiting = codemodeTool.execute("interrupted-wait", {
    code: `// @options: {"job_id": ${JSON.stringify(jobId)}, "yield_time_ms": 5000}\n// wait`,
  }, waitAbort.signal);
  await new Promise(resolve => setTimeout(resolve, 40));
  waitAbort.abort(new Error("user pressed esc"));
  const waitCancelled = await waiting;
  assert.equal(waitCancelled.isError, undefined);
  assert.match(waitCancelled.content.filter(c => c.type === "text").map(c => c.text).join("\n"), /Wait cancelled; script still running in background/);

  // Now allow step 1 to finish AFTER agent_end and wait-cancel; step 2 runs while detached and finishes.
  releaseFirst();
  await secondBegan;
  // Wait for the background script to settle and release the sole worker, then verify store is STILL uncommitted before collect.
  const preStore = await runPrompt('return { v: load("bg_saved") ?? "missing" };', "check-pre-store");
  assert.equal(preStore.isError, false);
  assert.match(preStore.content.filter(c => c.type === "text").map(c => c.text).join("\n"), /"v":"missing"/);
  assert.equal(storeEntries().length, 0, "store entries must not persist before collection");

  // Verify an already-aborted collect rejects without consuming the job!
  await assert.rejects(
    codemodeTool.execute("aborted-collect", { code: `// @options: {"job_id": ${JSON.stringify(jobId)}}\n// wait` }, AbortSignal.abort()),
    /abort/i,
  );
  assert.equal(storeEntries().length, 0);

  // Now collect via a real agent turn.
  const collected = await runPrompt(`// @options: {"job_id": ${JSON.stringify(jobId)}, "yield_time_ms": 5000}\n// wait`, "bg-usage-collect");
  assert.equal(collected.isError, false);
  const collectedText = collected.content.filter(c => c.type === "text").map(c => c.text).join("\n");
  assert.match(collectedText, /STEP_1_OK/);
  assert.match(collectedText, /STEP_2_OK/);
  assert.equal(firstExecutions, 1);
  assert.equal(secondExecutions, 1);
  assert.equal(storeEntries().length, 1, "store entry must commit exactly once on collection");

  // Total recorded usage across all toolResult messages must equal exactly 2x fixedUsage (no lost or double-counted usage).
  const toolResults = session.messages.filter(m => m.role === "toolResult");
  const totalTokens = toolResults.reduce((sum, m) => sum + (m.usage?.totalTokens ?? 0), 0);
  const totalCost = toolResults.reduce((sum, m) => sum + (m.usage?.cost.total ?? 0), 0);
  assert.equal(totalTokens, 30, `expected 30 totalTokens across toolResults, got ${totalTokens}`);
  assert.ok(Math.abs(totalCost - 0.006) < 1e-9, `expected 0.006 cost, got ${totalCost}`);

  // Store write committed exactly on collection and is readable by subsequent scripts.
  const postStore = await runPrompt('return { v: load("bg_saved") };', "check-post-store");
  assert.match(postStore.content.filter(c => c.type === "text").map(c => c.text).join("\n"), /STEP_1_OK\+STEP_2_OK/);

  // Duplicate collect sees tombstone and does not add usage or store entries.
  const dup = await runPrompt(`// @options: {"job_id": ${JSON.stringify(jobId)}}\n// wait`, "bg-usage-dup");
  assert.match(dup.content.filter(c => c.type === "text").map(c => c.text).join("\n"), /already completed/);
  assert.equal(dup.usage, undefined);
  assert.equal(storeEntries().length, 1, "duplicate collect must not append another store entry");
});

test("codemode worker saturation, zero-worker cancel, cold yield_time_ms=0, hard timeout, and option validation", { timeout: 20_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "pi-prime-bg-pool-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const prevMaxWorkers = process.env.PI_CODEMODE_MAX_WORKERS;
  t.after(() => {
    if (prevMaxWorkers === undefined) delete process.env.PI_CODEMODE_MAX_WORKERS;
    else process.env.PI_CODEMODE_MAX_WORKERS = prevMaxWorkers;
  });

  let holdReleases: Array<() => void> = [];
  let releaseColdZero!: () => void;
  const coldZeroGate = new Promise<void>(resolve => { releaseColdZero = resolve; });
  let thirdRuns = 0;
  const fakeTools = (pi: ExtensionAPI) => {
    pi.registerTool({
      name: "hold", label: "Hold", description: "Wait until released or aborted.",
      parameters: Type.Object({ tag: Type.String() }),
      async execute(_id, { tag }, signal) {
        if (tag === "third") thirdRuns++;
        if (tag === "quick") return { content: [{ type: "text", text: "QUICK_DONE" }], details: undefined };
        if (tag === "cold-zero") {
          await new Promise<void>(resolve => {
            coldZeroGate.then(resolve);
            signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          return { content: [{ type: "text", text: "COLD_ZERO_DONE" }], details: undefined };
        }
        await new Promise<void>(resolve => {
          const done = () => resolve();
          holdReleases.push(done);
          signal?.addEventListener("abort", done, { once: true });
        });
        return { content: [{ type: "text", text: `RELEASED_${tag}` }], details: undefined };
      },
    });
  };

  const settingsManager = SettingsManager.inMemory({ extensions: ["-builtin:codemode"] });
  const loader = new DefaultResourceLoader({
    cwd: directory, agentDir: directory, settingsManager, extensionFactories: [codemode, fakeTools],
    noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
  });
  await loader.reload();
  const model = { provider: "test", api: "openai-completions" as const, id: "gpt-offline-pool", name: "Offline pool",
    baseUrl: "http://127.0.0.1", reasoning: false, input: ["text" as const], contextWindow: 8192, maxTokens: 1024,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  const { session } = await createAgentSession({ cwd: directory, agentDir: directory, settingsManager,
    resourceLoader: loader, sessionManager: SessionManager.inMemory(directory), model, tools: ["codemode", "hold"] });
  t.after(async () => {
    releaseColdZero();
    for (const r of holdReleases) r();
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session.dispose();
  });
  await session.bindExtensions({});
  session.agent.state.messages.push({
    role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id, stopReason: "toolUse", timestamp: Date.now(),
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  });
  const script = session.agent.state.tools.find(tool => tool.name === "codemode")!;
  const getText = (r: AgentToolResult<unknown>) => r.content.filter(c => c.type === "text").map(c => c.text).join("\n");

  // 1. Cold empty-pool yield_time_ms=0 must admit (not falsely return busy) and return a job_id before the tool finishes.
  const zeroStartAt = performance.now();
  const zeroStart = await script.execute("cold-zero", { code: '// @options: {"yield_time_ms": 0}\nreturn await tools.hold({ tag: "cold-zero" });' });
  assert.ok(performance.now() - zeroStartAt < 500, "yield_time_ms=0 must return immediately without waiting");
  const zeroText = getText(zeroStart);
  assert.match(zeroText, /Script running in background/, zeroText);
  const coldZeroId = /job_id=(cm_\d+)/.exec(zeroText)?.[1];
  assert.ok(coldZeroId, zeroText);
  releaseColdZero();
  const coldZeroCollected = await script.execute("cold-zero-collect", { code: `// @options: {"job_id": ${JSON.stringify(coldZeroId)}, "yield_time_ms": 5000}\n// wait` });
  assert.equal(coldZeroCollected.isError, undefined, getText(coldZeroCollected));
  assert.match(getText(coldZeroCollected), /COLD_ZERO_DONE/);

  // 2. Fill 2 workers in mode="only"; 3rd with yield_time_ms=0 returns busy (0 runs); zero-worker cancel frees slot.
  process.env.PI_CODEMODE_MAX_WORKERS = "2";
  const bg1 = await script.execute("fill-1", { code: '// @options: {"yield_time_ms": 50}\nstore("cancelled_key", "nope");\nawait tools.hold({ tag: "one" });\nreturn "one";' });
  const bg2 = await script.execute("fill-2", { code: '// @options: {"yield_time_ms": 50}\nawait tools.hold({ tag: "two" });\nreturn "two";' });
  const id1 = /job_id=(cm_\d+)/.exec(getText(bg1))![1]!;
  const id2 = /job_id=(cm_\d+)/.exec(getText(bg2))![1]!;

  const busy = await script.execute("fill-3", { code: '// @options: {"yield_time_ms": 0}\nreturn await tools.hold({ tag: "third" });' });
  assert.equal(busy.isError, true);
  assert.match(getText(busy), /occupied by active scripts/);
  const wait = getText(busy).match(/^\/\/ @options: (.+)\n\/\/ wait$/m);
  assert.ok(wait, getText(busy));
  assert.deepEqual(JSON.parse(wait[1]), { job_id: id1 });
  assert.ok(getText(busy).includes(id1) && getText(busy).includes(id2), getText(busy));
  assert.equal(thirdRuns, 0, "rejected busy submission must never execute");

  // Zero-worker cancel frees worker 1 even when all workers are occupied.
  const cancel = getText(bg1).match(/^\/\/ @options: .+\n\/\/ cancel$/m);
  assert.ok(cancel, getText(bg1));
  const cancelled1 = await script.execute("cancel-1", { code: cancel[0] });
  assert.equal(cancelled1.isError, undefined);
  assert.match(getText(cancelled1), /Script cancelled/);

  // Now retrying the 3rd script succeeds and confirms cancelled job did not commit store().
  const retry = await script.execute("retry-3", { code: 'return { quick: await tools.hold({ tag: "quick" }), cancelledKey: load("cancelled_key") ?? null };' });
  assert.equal(retry.isError, undefined, getText(retry));
  assert.match(getText(retry), /"quick":"QUICK_DONE","cancelledKey":null/);

  // Cancel job 2 to leave pool clean, then test PI_CODEMODE_MAX_WORKERS=1.
  await script.execute("cancel-2", { code: `// @options: {"job_id": ${JSON.stringify(id2)}, "cancel": true}\n// cancel` });
  process.env.PI_CODEMODE_MAX_WORKERS = "1";
  const solo = await script.execute("solo-1", { code: '// @options: {"yield_time_ms": 50}\nawait tools.hold({ tag: "solo" });\nreturn "solo";' });
  const soloId = /job_id=(cm_\d+)/.exec(getText(solo))![1]!;
  const soloBusy = await script.execute("solo-2", { code: '// @options: {"yield_time_ms": 0}\nreturn await tools.hold({ tag: "third" });' });
  assert.equal(soloBusy.isError, true);
  assert.equal(thirdRuns, 0);
  await script.execute("solo-cancel", { code: `// @options: {"job_id": ${JSON.stringify(soloId)}, "cancel": true}\n// cancel` });
  process.env.PI_CODEMODE_MAX_WORKERS = "2";

  // 3. Hard timeout_ms earlier than yield_time_ms fails directly; hard timeout_ms after yield_time_ms fails in background.
  const hardEarly = await script.execute("hard-early", { code: '// @options: {"yield_time_ms": 5000, "timeout_ms": 150}\nawait tools.hold({ tag: "t1" });' });
  assert.equal(hardEarly.isError, true);
  assert.match(getText(hardEarly), /Script timed out/);

  const hardBg = await script.execute("hard-bg", { code: '// @options: {"yield_time_ms": 50, "timeout_ms": 250}\nawait tools.hold({ tag: "t2" });' });
  const hardBgId = /job_id=(cm_\d+)/.exec(getText(hardBg))![1]!;
  const hardCollected = await script.execute("hard-bg-collect", { code: `// @options: {"job_id": ${JSON.stringify(hardBgId)}, "yield_time_ms": 5000}\n// wait` });
  assert.equal(hardCollected.isError, true);
  assert.match(getText(hardCollected), /Script timed out/);

  // 4. Line-accurate diagnostics with yield_time_ms on line 1, plus option validation errors.
  const diag = await script.execute("diag-yield", { code: '// @options: {"yield_time_ms": 5000}\nconst x = null;\nx.boom();' });
  assert.equal(diag.isError, true);
  assert.match(getText(diag), /Source \(3(?::\d+)?\):/);
  assert.ok(getText(diag).includes("> 3 | x.boom();"), getText(diag));

  for (const [bad, pattern] of [
    ['// @options: {"job_id": "cm_999"}\nreturn 1;', /Do not include executable JavaScript/],
    ['// @options: {"job_id": "cm_999", "timeout_ms": 1000}\n// wait', /cannot be combined/],
    ['// @options: {"cancel": true}\n// cancel', /requires `job_id`/],
    ['// @options: {"yield_time_ms": -1}\nreturn 1;', /non-negative safe integer/],
    ['// @options: {"yield_time_ms": 1.5}\nreturn 1;', /non-negative safe integer/],
    ['// @options: {"job_id": "cm_nonexistent"}\n// wait', /Unknown codemode job_id/],
  ] as const) {
    await assert.rejects(script.execute("bad-opt", { code: bad }), pattern);
  }
});

test("codemode admission enforces worker cap across foreground and background, branch epochs, pre-dispatch abort, and queued timeout_ms", { timeout: 25_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "pi-prime-admit-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const prevMaxWorkers = process.env.PI_CODEMODE_MAX_WORKERS;
  process.env.PI_CODEMODE_MAX_WORKERS = "1";
  t.after(() => {
    if (prevMaxWorkers === undefined) delete process.env.PI_CODEMODE_MAX_WORKERS;
    else process.env.PI_CODEMODE_MAX_WORKERS = prevMaxWorkers;
  });

  const gates = new Map<string, { promise: Promise<void>; release: () => void; started: Promise<void>; markStarted: () => void; runs: number }>();
  const ensureGate = (tag: string) => {
    let gate = gates.get(tag);
    if (!gate) {
      let release!: () => void;
      let markStarted!: () => void;
      gate = {
        promise: new Promise<void>(resolve => { release = resolve; }),
        release,
        started: new Promise<void>(resolve => { markStarted = resolve; }),
        markStarted,
        runs: 0,
      };
      gates.set(tag, gate);
    }
    return gate;
  };
  const fakeTools = (pi: ExtensionAPI) => {
    pi.registerTool({
      name: "gate", label: "Gate", description: "Controllable barrier tool.",
      parameters: Type.Object({ tag: Type.String() }),
      async execute(_id, { tag }, signal) {
        const g = ensureGate(tag);
        g.runs++;
        g.markStarted();
        await new Promise<void>(resolve => {
          g.promise.then(resolve);
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        return { content: [{ type: "text", text: `GATE_${tag}` }], details: undefined };
      },
    });
  };

  const settingsManager = SettingsManager.inMemory({ extensions: ["-builtin:codemode"] });
  const loader = new DefaultResourceLoader({
    cwd: directory, agentDir: directory, settingsManager, extensionFactories: [codemode, fakeTools],
    noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
  });
  await loader.reload();
  const model = { provider: "test", api: "openai-completions" as const, id: "gpt-offline-admit", name: "Offline admit",
    baseUrl: "http://127.0.0.1", reasoning: false, input: ["text" as const], contextWindow: 8192, maxTokens: 1024,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  const sessionManager = SessionManager.inMemory(directory);
  const { session } = await createAgentSession({ cwd: directory, agentDir: directory, settingsManager,
    resourceLoader: loader, sessionManager, model, tools: ["codemode", "gate"] });
  t.after(async () => {
    for (const g of gates.values()) g.release();
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session.dispose();
  });
  await session.bindExtensions({});
  session.agent.state.messages.push({
    role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id, stopReason: "toolUse", timestamp: Date.now(),
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  });
  const script = session.agent.state.tools.find(tool => tool.name === "codemode")!;
  const getText = (r: AgentToolResult<unknown>) => r.content.filter(c => c.type === "text").map(c => c.text).join("\n");
  const storeEntries = () => sessionManager.getEntries().filter(entry => entry.type === "custom" && entry.customType === "codemode-store");

  // 1. Pre-dispatch synchronous abort: signal aborted synchronously right after invoke must never start or commit store().
  const syncAbort = new AbortController();
  const syncAbortGate = ensureGate("sync-abort");
  const abortedCall = script.execute("sync-abort", {
    code: 'store("aborted_leak", "bad"); return await tools.gate({ tag: "sync-abort" });',
  }, syncAbort.signal);
  syncAbort.abort(new Error("cancelled-immediately"));
  const abortedResult = await abortedCall;
  assert.equal(abortedResult.isError, true);
  assert.match(getText(abortedResult), /The script did not start|aborted/i);
  assert.equal(syncAbortGate.runs, 0, "synchronously aborted script must not execute");
  assert.equal(storeEntries().length, 0);

  // 2. Active foreground script counts against worker cap (R1-002): a yield_time_ms=0 submission must be rejected as busy.
  const fgGate = ensureGate("fg-hold");
  const fgBlockedGate = ensureGate("fg-blocked");
  const fgPromise = script.execute("fg-1", {
    code: '// @options: {"yield_time_ms": 5000}\nreturn await tools.gate({ tag: "fg-hold" });',
  });
  await fgGate.started;
  const fgBusy = await script.execute("fg-2", {
    code: '// @options: {"yield_time_ms": 0}\nreturn await tools.gate({ tag: "fg-blocked" });',
  });
  assert.equal(fgBusy.isError, true);
  assert.match(getText(fgBusy), /occupied by active scripts/);
  assert.equal(fgBlockedGate.runs, 0, "foreground worker occupancy must block zero-wait second dispatch");
  fgGate.release();
  const fgDone = await fgPromise;
  assert.equal(fgDone.isError, undefined, getText(fgDone));
  assert.match(getText(fgDone), /GATE_fg-hold/);

  // 3. Atomic 1-for-1 slot grant (R1-011): 2 queued waiters for 1 freed worker admit strictly 1 and reject the 2nd.
  const holderGate = ensureGate("slot-holder");
  const firstWaiterGate = ensureGate("slot-waiter-1");
  const secondWaiterGate = ensureGate("slot-waiter-2");
  const holderBg = await script.execute("holder-bg", {
    code: '// @options: {"yield_time_ms": 40}\nreturn await tools.gate({ tag: "slot-holder" });',
  });
  const holderId = /job_id=(cm_\d+)/.exec(getText(holderBg))![1]!;
  await holderGate.started;
  const waiter1 = script.execute("waiter-1", {
    code: '// @options: {"yield_time_ms": 5000}\nreturn await tools.gate({ tag: "slot-waiter-1" });',
  });
  const waiter2 = script.execute("waiter-2", {
    code: '// @options: {"yield_time_ms": 220}\nreturn await tools.gate({ tag: "slot-waiter-2" });',
  });
  await new Promise(resolve => setTimeout(resolve, 30));
  holderGate.release();
  await firstWaiterGate.started;
  const waiter2Result = await waiter2;
  assert.equal(waiter2Result.isError, true, "only one queued waiter may claim a single freed worker slot");
  assert.match(getText(waiter2Result), /occupied by active scripts/);
  assert.equal(secondWaiterGate.runs, 0, "second queued waiter must not run while first holds the freed slot");
  firstWaiterGate.release();
  const waiter1Result = await waiter1;
  assert.equal(waiter1Result.isError, undefined, getText(waiter1Result));
  assert.match(getText(waiter1Result), /GATE_slot-waiter-1/);
  await script.execute("holder-collect", { code: `// @options: {"job_id": ${JSON.stringify(holderId)}, "yield_time_ms": 2000}\n// wait` });

  // 4. Hard timeout_ms counts queue wait (R1-012): timeout in queue never starts; admitted after queue wait gets reduced remaining timeout.
  const tqHolder = ensureGate("tq-holder");
  const tqNever = ensureGate("tq-never");
  const tqBg = await script.execute("tq-bg", {
    code: '// @options: {"yield_time_ms": 40}\nreturn await tools.gate({ tag: "tq-holder" });',
  });
  const tqBgId = /job_id=(cm_\d+)/.exec(getText(tqBg))![1]!;
  await tqHolder.started;
  const queuedExpiredAt = performance.now();
  const queuedExpired = await script.execute("tq-expired", {
    code: '// @options: {"yield_time_ms": 2000, "timeout_ms": 120}\nreturn await tools.gate({ tag: "tq-never" });',
  });
  const queuedExpiredMs = performance.now() - queuedExpiredAt;
  assert.equal(queuedExpired.isError, true);
  assert.match(getText(queuedExpired), /Script timed out.*while waiting for a free codemode worker[\s\S]*The script did not start/);
  assert.ok(queuedExpiredMs < 600, `queued hard timeout should fire promptly, got ${queuedExpiredMs.toFixed(0)}ms`);
  assert.equal(tqNever.runs, 0);

  const tqPartial = ensureGate("tq-partial");
  const partialAt = performance.now();
  const partialPromise = script.execute("tq-partial", {
    code: '// @options: {"yield_time_ms": 5000, "timeout_ms": 2000}\nreturn await tools.gate({ tag: "tq-partial" });',
  });
  await new Promise(resolve => setTimeout(resolve, 700));
  tqHolder.release();
  await Promise.race([tqPartial.started, partialPromise]);
  const partialResult = await partialPromise;
  const partialElapsed = performance.now() - partialAt;
  assert.equal(partialResult.isError, true);
  assert.match(getText(partialResult), /Script timed out/);
  assert.equal(tqPartial.runs, 1, "queued script must actually start with remaining timeout after dequeue");
  assert.ok(partialElapsed < 2500, `hard timeout must deduct ~700ms queue time from 2000ms total, got ${partialElapsed.toFixed(0)}ms`);
  tqPartial.release();
  await script.execute("tq-collect", { code: `// @options: {"job_id": ${JSON.stringify(tqBgId)}, "yield_time_ms": 2000}\n// wait` });

  // 5. Branch switch (session_tree) cancels queued slot waiters and prevents cross-branch store writes (R1-001).
  const branchHolder = ensureGate("branch-holder");
  const branchQueued = ensureGate("branch-queued");
  const branchBg = await script.execute("branch-bg", {
    code: '// @options: {"yield_time_ms": 40}\nreturn await tools.gate({ tag: "branch-holder" });',
  });
  assert.match(getText(branchBg), /Script running in background/);
  await branchHolder.started;
  const queuedOldBranch = script.execute("old-branch-queued", {
    code: '// @options: {"yield_time_ms": 5000}\nstore("leaked_branch", "from-old-branch");\nreturn await tools.gate({ tag: "branch-queued" });',
  });
  await new Promise(resolve => setTimeout(resolve, 30));
  await session.extensionRunner.emit({ type: "session_tree", newLeafId: "branch-b", oldLeafId: "branch-a" });
  branchHolder.release();
  const oldBranchResult = await queuedOldBranch;
  assert.equal(oldBranchResult.isError, true);
  assert.match(getText(oldBranchResult), /Session or branch changed before script started[\s\S]*The script did not start/);
  assert.equal(branchQueued.runs, 0, "queued submission from prior branch must never start");
  assert.equal(storeEntries().length, 0, "prior branch submission must not write store entries into new branch");
});

test("codemode delivers late unawaited and evicted background usage once and releases timed-out poll waiters", { timeout: 25_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "pi-prime-orphan-usage-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const prevMaxWorkers = process.env.PI_CODEMODE_MAX_WORKERS;
  process.env.PI_CODEMODE_MAX_WORKERS = "4";
  t.after(() => {
    if (prevMaxWorkers === undefined) delete process.env.PI_CODEMODE_MAX_WORKERS;
    else process.env.PI_CODEMODE_MAX_WORKERS = prevMaxWorkers;
  });

  const unitUsage = {
    input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15,
    cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
  };
  let releaseLate!: () => void;
  const lateGate = new Promise<void>(resolve => { releaseLate = resolve; });
  let releaseEvict!: () => void;
  let evictStarted!: () => void;
  const evictGate = new Promise<void>(resolve => { releaseEvict = resolve; });
  const evictBegan = new Promise<void>(resolve => { evictStarted = resolve; });
  let releasePollHold!: () => void;
  const pollHoldGate = new Promise<void>(resolve => { releasePollHold = resolve; });

  const fakeTools = (pi: ExtensionAPI) => {
    pi.registerTool({
      name: "metered_late", label: "Metered late", description: "Returns usage after external release.",
      parameters: Type.Object({ mode: Type.String() }),
      async execute(_id, { mode }, signal) {
        if (mode === "late") {
          await lateGate;
          return { content: [{ type: "text", text: "LATE_DONE" }], details: undefined, usage: unitUsage };
        }
        if (mode === "evict") {
          evictStarted();
          await evictGate;
          return { content: [{ type: "text", text: "EVICT_DONE" }], details: undefined, usage: unitUsage };
        }
        if (mode === "hold") {
          await new Promise<void>(resolve => {
            pollHoldGate.then(resolve);
            signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          return { content: [{ type: "text", text: "HOLD_DONE" }], details: undefined };
        }
        return { content: [{ type: "text", text: "NOOP" }], details: undefined };
      },
    });
  };

  const settingsManager = SettingsManager.inMemory({ extensions: ["-builtin:codemode"] });
  const loader = new DefaultResourceLoader({
    cwd: directory, agentDir: directory, settingsManager, extensionFactories: [codemode, fakeTools],
    noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
  });
  await loader.reload();
  const model = { provider: "test", api: "openai-completions" as const, id: "gpt-offline-orphan", name: "Offline orphan",
    baseUrl: "http://127.0.0.1", reasoning: false, input: ["text" as const], contextWindow: 8192, maxTokens: 1024,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  const sessionManager = SessionManager.inMemory(directory);
  const { session } = await createAgentSession({ cwd: directory, agentDir: directory, settingsManager,
    resourceLoader: loader, sessionManager, model, tools: ["codemode", "metered_late"] });
  t.after(async () => {
    releaseLate();
    releaseEvict();
    releasePollHold();
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session.dispose();
  });
  await session.bindExtensions({});
  session.agent.getApiKey = () => "offline-test";

  const runPrompt = async (code: string, callId: string) => {
    let first = true;
    session.agent.streamFunction = () => {
      const call = first;
      first = false;
      const message: AssistantMessage = {
        role: "assistant", api: model.api, provider: model.provider, model: model.id,
        content: call ? [{ type: "toolCall", id: callId, name: "codemode", arguments: { code } }] : [{ type: "text", text: "ok" }],
        stopReason: call ? "toolUse" : "stop", timestamp: Date.now(),
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "done", reason: call ? "toolUse" : "stop", message });
      return stream;
    };
    await session.agent.prompt(`Run ${callId}`);
    const result = session.messages.find(m => m.role === "toolResult" && m.toolCallId === callId);
    assert.ok(result?.role === "toolResult");
    return result;
  };
  const totalTokens = () => session.messages
    .filter(m => m.role === "toolResult")
    .reduce((sum, m) => sum + (m.usage?.totalTokens ?? 0), 0);

  // 1. Late unawaited nested tool settling AFTER background script collection (R1-008): delivered once on next result.
  const lateStart = await runPrompt('// @options: {"yield_time_ms": 0}\ntools.metered_late({ mode: "late" });\nreturn "EARLY_OK";', "late-start");
  const lateId = /job_id=(cm_\d+)/.exec(lateStart.content.filter(c => c.type === "text").map(c => c.text).join("\n"))![1]!;
  const lateCollect = await runPrompt(`// @options: {"job_id": ${JSON.stringify(lateId)}, "yield_time_ms": 5000}\n// wait`, "late-collect");
  assert.match(lateCollect.content.filter(c => c.type === "text").map(c => c.text).join("\n"), /EARLY_OK/);
  assert.equal(totalTokens(), 0);
  releaseLate();
  await new Promise(resolve => setTimeout(resolve, 40));
  const lateFollowup = await runPrompt('return "FOLLOWUP_1";', "late-followup-1");
  assert.equal(lateFollowup.usage?.totalTokens, 15, "late nested usage after collect must be delivered on next codemode result");
  const lateFollowup2 = await runPrompt('return "FOLLOWUP_2";', "late-followup-2");
  assert.equal(lateFollowup2.usage, undefined, "delivered orphan usage must not be double-counted");
  assert.equal(totalTokens(), 15);

  // 2. Evicted uncollected background job usage (R1-010): preserved in session pending usage and delivered once.
  const evictStart = await runPrompt('// @options: {"yield_time_ms": 50}\nreturn await tools.metered_late({ mode: "evict" });', "evict-start");
  const evictId = /job_id=(cm_\d+)/.exec(evictStart.content.filter(c => c.type === "text").map(c => c.text).join("\n"))![1]!;
  await evictBegan;
  releaseEvict();
  await new Promise(resolve => setTimeout(resolve, 120));
  const codemodeTool = session.agent.state.tools.find(tool => tool.name === "codemode")!;
  let evictedDeliveredTokens = 0;
  for (let i = 0; i < 34; i++) {
    let text = "";
    const retryDeadline = performance.now() + 5_000;
    while (performance.now() < retryDeadline) {
      const filler = await codemodeTool.execute(`filler-${i}`, { code: `// @options: {"yield_time_ms": 0}\nreturn ${i};` });
      evictedDeliveredTokens += filler.usage?.totalTokens ?? 0;
      text = filler.content.filter(c => c.type === "text").map(c => c.text).join("\n");
      if (/Script running in background/.test(text)) break;
      assert.match(text, /occupied by active scripts/);
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.match(text, /Script running in background/);
  }
  await new Promise(resolve => setTimeout(resolve, 200));
  const evictedCollect = await runPrompt(`// @options: {"job_id": ${JSON.stringify(evictId)}}\n// wait`, "evict-collect");
  assert.match(evictedCollect.content.filter(c => c.type === "text").map(c => c.text).join("\n"), /evicted before collection/);
  evictedDeliveredTokens += evictedCollect.usage?.totalTokens ?? 0;
  assert.equal(evictedDeliveredTokens, 15, "usage from evicted uncollected job must be delivered once without loss");
  const postEvict = await runPrompt('return "AFTER_EVICT";', "post-evict");
  assert.equal(postEvict.usage, undefined);

  // 3. Repeated timed-out polls must clean up AbortSignal listeners and not retain signals in memory (R1-009).
  const holdBg = await codemodeTool.execute("poll-hold", { code: '// @options: {"yield_time_ms": 0}\nreturn await tools.metered_late({ mode: "hold" });' });
  const holdId = /job_id=(cm_\d+)/.exec(holdBg.content.filter(c => c.type === "text").map(c => c.text).join("\n"))![1]!;
  for (let i = 0; i < 6; i++) {
    const ctl = new AbortController();
    let adds = 0;
    let removes = 0;
    const origAdd = ctl.signal.addEventListener.bind(ctl.signal);
    const origRemove = ctl.signal.removeEventListener.bind(ctl.signal);
    ctl.signal.addEventListener = ((...args: Parameters<typeof origAdd>) => { adds++; return origAdd(...args); }) as typeof origAdd;
    ctl.signal.removeEventListener = ((...args: Parameters<typeof origRemove>) => { removes++; return origRemove(...args); }) as typeof origRemove;
    const poll = await codemodeTool.execute(`poll-${i}`, {
      code: `// @options: {"job_id": ${JSON.stringify(holdId)}, "yield_time_ms": 5}\n// wait`,
    }, ctl.signal);
    assert.match(poll.content.filter(c => c.type === "text").map(c => c.text).join("\n"), /Script running in background/);
    assert.equal(removes, adds, "timed-out poll must remove its AbortSignal listener");
  }
  releasePollHold();
  const holdCollected = await codemodeTool.execute("poll-hold-collect", {
    code: `// @options: {"job_id": ${JSON.stringify(holdId)}, "yield_time_ms": 5000}\n// wait`,
  });
  assert.match(holdCollected.content.filter(c => c.type === "text").map(c => c.text).join("\n"), /HOLD_DONE/);

  // Verify V8 GC actually reclaims timed-out poll AbortSignals while the background job is still running (R1-009, R2-024).
  // Write a .mjs file instead of passing --input-type=module, because QuickJS Worker threads inherit execArgv.
  const probeFile = join(directory, "gc-probe.mjs");
  await writeFile(probeFile, `
import assert from "node:assert/strict";
import codemode from ${JSON.stringify(new URL("../src/codemode.ts", import.meta.url).href)};
let tool;
const holdTool = {
  name: "hold",
  label: "hold",
  description: "hold",
  parameters: { type: "object", properties: {} },
  async execute() { markEntered(); await gate; return { content: [{ type: "text", text: "DONE" }], details: undefined }; },
};
let release;
let markEntered;
const gate = new Promise(r => { release = r; });
const gateEntered = new Promise(r => { markEntered = r; });
const api = {
  on: () => () => {},
  registerTool: d => { tool = d; },
  registerToolRenderer() {},
  registerCommand() {},
  getSettings: () => ({}),
  getPendingNamespaces: () => [],
  getAllTools: () => [holdTool],
  getActiveTools: () => ["codemode", "hold"],
  setActiveTools() {},
};
codemode(api);
const ctx = {
  tools: [holdTool],
  sessionManager: { getBranch: () => [], getSessionId: () => "gc-probe" },
  async executeTool() { return { toolCall: { id: "h1" }, result: await holdTool.execute(), isError: false }; },
};
const started = await tool.execute("gc-bg", { code: '// @options: {"yield_time_ms": 0}\\nreturn await tools.hold({});' }, undefined, undefined, ctx);
const jobId = /job_id=(cm_\\d+)/.exec(started.content[0].text)[1];
await gateEntered;
const refs = [];
for (let i = 0; i < 6; i++) {
  let ctl = new AbortController();
  refs.push(new WeakRef(ctl.signal));
  const polled = await tool.execute("gc-poll-" + i, { code: '// @options: {"job_id": "' + jobId + '", "yield_time_ms": 2}\\n// wait' }, ctl.signal, undefined, ctx);
  assert.match(polled.content[0].text, /Script running in background/);
  ctl = null;
}
for (let i = 0; i < 4; i++) { globalThis.gc(); await new Promise(r => setTimeout(r, 15)); }
const aliveWhileRunning = refs.filter(ref => ref.deref() !== undefined).length;
release();
const collected = await tool.execute("gc-collect", { code: '// @options: {"job_id": "' + jobId + '", "yield_time_ms": 5000}\\n// wait' }, undefined, undefined, ctx);
assert.match(collected.content.map(c => c.text ?? "").join("\\n"), /DONE/);
assert.equal(aliveWhileRunning, 0, "expected 0 retained AbortSignals while job is still running, got " + aliveWhileRunning);
`);
  const childExecArgv = process.execArgv.filter(arg => arg !== "--test" && !arg.startsWith("--test-"));
  const gcProbe = spawnSync(process.execPath, ["--expose-gc", ...childExecArgv, probeFile], { encoding: "utf8", timeout: 10_000 });
  assert.equal(gcProbe.status, 0, `GC probe failed: stdout=${gcProbe.stdout}\nstderr=${gcProbe.stderr}`);
});

test("codemode hardens R2 concurrency edges: active-collector eviction, expired foreground grant, prep failure/timeout, line terminators, cancel dedupe, and branch isolation", { timeout: 25_000 }, async t => {
  const prevMaxWorkers = process.env.PI_CODEMODE_MAX_WORKERS;
  process.env.PI_CODEMODE_MAX_WORKERS = "1";
  t.after(() => {
    if (prevMaxWorkers === undefined) delete process.env.PI_CODEMODE_MAX_WORKERS;
    else process.env.PI_CODEMODE_MAX_WORKERS = prevMaxWorkers;
  });

  const handlers = new Map<string, Function[]>();
  const appended: Array<{ customType: string; data: unknown }> = [];
  let tool!: ToolDefinition;
  let throwOnActiveTools = false;
  let delayActiveToolsMs = 0;
  const api = {
    on(name: string, fn: Function) { if (!handlers.has(name)) handlers.set(name, []); handlers.get(name)!.push(fn); return () => {}; },
    registerTool(d: ToolDefinition) { tool = d; },
    registerToolRenderer() {},
    registerCommand() {},
    appendEntry(customType: string, data?: unknown) { appended.push({ customType, data }); },
    getSettings: () => ({}),
    getPendingNamespaces: () => [],
    getAllTools: () => [],
    getActiveTools: () => {
      if (throwOnActiveTools) throw new Error("boom in getActiveTools");
      if (delayActiveToolsMs > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayActiveToolsMs);
      return ["codemode"];
    },
    setActiveTools() {},
  } as unknown as ExtensionAPI;
  codemode(api);
  const emit = async (name: string, event: unknown) => { for (const fn of handlers.get(name) ?? []) await fn(event, { model: { id: "gpt-offline" } }); };
  const textOf = (r: AgentToolResult<unknown>) => r.content.filter(c => c.type === "text").map(c => c.text).join("\n");

  const gates = new Map<string, { promise: Promise<void>; release: () => void; started: Promise<void>; markStarted: () => void; runs: number }>();
  const ensureGate = (tag: string) => {
    let g = gates.get(tag);
    if (!g) {
      let release!: () => void;
      let markStarted!: () => void;
      g = {
        promise: new Promise<void>(r => { release = r; }),
        release,
        started: new Promise<void>(r => { markStarted = r; }),
        markStarted,
        runs: 0,
      };
      gates.set(tag, g);
    }
    return g;
  };
  const unitUsage = {
    input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15,
    cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
  };
  const holdDef: ToolDefinition = {
    name: "hold", label: "hold", description: "hold",
    parameters: Type.Object({ tag: Type.String(), metered: Type.Optional(Type.Boolean()), ignoreAbort: Type.Optional(Type.Boolean()) }),
    async execute(_id, { tag, metered, ignoreAbort }, signal) {
      const g = ensureGate(tag);
      g.runs++;
      g.markStarted();
      await new Promise<void>(resolve => {
        g.promise.then(resolve);
        if (!ignoreAbort) signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      return { content: [{ type: "text", text: `OK_${tag}` }], details: undefined, ...(metered ? { usage: unitUsage } : {}) };
    },
  };
  const ctx = {
    tools: [holdDef],
    sessionManager: { getBranch: () => [], getSessionId: () => "r2-edge" },
    async executeTool(_name: string, args: unknown, opts?: { signal?: AbortSignal }) {
      const result = await holdDef.execute("h", args as never, opts?.signal, undefined, undefined as never);
      return { toolCall: { id: "h" }, result, isError: false };
    },
  };
  t.after(async () => {
    for (const g of gates.values()) g.release();
    await emit("session_shutdown", { reason: "quit" });
  });

  const effect = ensureGate("effect");
  effect.release();
  const hanging = ensureGate("hanging");
  const controller = new AbortController();
  const running = tool.execute("abort-slow", {
    code: 'await tools.hold({tag:"effect"}); await tools.hold({tag:"hanging",ignoreAbort:true});',
  }, controller.signal, undefined, ctx as never);
  await hanging.started;
  // Deliver both timers in one tick to simulate slow cleanup after cancellation.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  controller.abort();
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(1600);
  const interrupted = await running;
  t.mock.timers.reset();
  hanging.release();
  assert.ok(interrupted.isError);
  assert.match(textOf(interrupted), /OK_effect/);
  assert.match(textOf(interrupted), /outcome not yet available/);

  // Switching branches during the cancellation grace period must discard the old receipt.
  const prior = ensureGate("prior");
  prior.release();
  const pending = ensureGate("prior-pending");
  const stop = new AbortController();
  const priorRun = tool.execute("abort-then-switch", {
    code: 'await tools.hold({tag:"prior"}); await tools.hold({tag:"prior-pending",ignoreAbort:true});',
  }, stop.signal, undefined, ctx as never);
  await pending.started;
  stop.abort();
  await new Promise(resolve => setImmediate(resolve));
  await emit("session_tree", { newLeafId: "next", oldLeafId: "prior" });
  const switched = await priorRun;
  pending.release();
  assert.match(textOf(switched), /Session changed/);
  assert.doesNotMatch(textOf(switched), /OK_prior|Nested tool outcomes/);
  assert.deepEqual(switched.details, { calls: [] });

  // 1. R2-010: CR / U+2028 / U+2029 line terminators end // comments so trailing executable code is rejected.
  for (const sep of ["\r", "\u2028", "\u2029"]) {
    await assert.rejects(
      tool.execute("bad-term", { code: `// @options: {"job_id": "cm_1", "cancel": true}\n// cancel${sep}return 1;` }, undefined, undefined, ctx as never),
      /Do not include executable JavaScript/,
    );
  }

  // 2. R2-004 & R2-005: throwing during tool enumeration releases the slot; slow prep past timeout_ms never launches.
  throwOnActiveTools = true;
  await assert.rejects(tool.execute("prep-throw", { code: 'return "x";' }, undefined, undefined, ctx as never), /boom in getActiveTools/);
  throwOnActiveTools = false;
  const afterThrow = await tool.execute("after-throw", { code: 'return "SLOT_RECOVERED";' }, undefined, undefined, ctx as never);
  assert.match(textOf(afterThrow), /SLOT_RECOVERED/);

  delayActiveToolsMs = 80;
  const prepExpiredGate = ensureGate("prep-expired");
  const prepTimeout = await tool.execute("prep-timeout", {
    code: '// @options: {"timeout_ms": 40}\nstore("prep_leak", "no");\nreturn await tools.hold({ tag: "prep-expired" });',
  }, undefined, undefined, ctx as never);
  delayActiveToolsMs = 0;
  assert.equal(prepTimeout.isError, true);
  assert.match(textOf(prepTimeout), /Script timed out[\s\S]*The script did not start/);
  assert.equal(prepExpiredGate.runs, 0);
  assert.equal(appended.length, 0);

  // 3. R2-003 & R2-013: queued waiter whose foregroundDeadline elapsed before its timer fires is rejected on slot release.
  const hold3 = ensureGate("r2-fg-hold");
  const never3 = ensureGate("r2-fg-never");
  const bg3 = await tool.execute("bg3", { code: '// @options: {"yield_time_ms": 0}\nreturn await tools.hold({ tag: "r2-fg-hold" });' }, undefined, undefined, ctx as never);
  const bg3Id = /job_id=(cm_\d+)/.exec(textOf(bg3))![1]!;
  await hold3.started;
  const expiredWaiter = tool.execute("exp-waiter", {
    code: '// @options: {"yield_time_ms": 20}\nreturn await tools.hold({ tag: "r2-fg-never" });',
  }, undefined, undefined, ctx as never);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  hold3.release();
  const expiredRes = await expiredWaiter;
  assert.equal(expiredRes.isError, true);
  assert.match(textOf(expiredRes), /occupied by active scripts/);
  assert.equal(never3.runs, 0, "expired foreground waiter must not be granted slot upon release");
  await tool.execute("bg3-collect", { code: `// @options: {"job_id": ${JSON.stringify(bg3Id)}, "yield_time_ms": 2000}\n// wait` }, undefined, undefined, ctx as never);

  // 4. R2-011 & R2-012: concurrent collect + cancel and cancel + cancel deliver result & usage strictly once.
  const hold4 = ensureGate("r2-dedupe");
  const bg4 = await tool.execute("bg4", { code: '// @options: {"yield_time_ms": 0}\nreturn await tools.hold({ tag: "r2-dedupe", metered: true });' }, undefined, undefined, ctx as never);
  const bg4Id = /job_id=(cm_\d+)/.exec(textOf(bg4))![1]!;
  await hold4.started;
  const c1 = tool.execute("collect-race", { code: `// @options: {"job_id": ${JSON.stringify(bg4Id)}, "yield_time_ms": 5000}\n// wait` }, undefined, undefined, ctx as never);
  const c2 = tool.execute("cancel-race-1", { code: `// @options: {"job_id": ${JSON.stringify(bg4Id)}, "cancel": true}\n// cancel` }, undefined, undefined, ctx as never);
  const c3 = tool.execute("cancel-race-2", { code: `// @options: {"job_id": ${JSON.stringify(bg4Id)}, "cancel": true}\n// cancel` }, undefined, undefined, ctx as never);
  hold4.release();
  const raceResults = await Promise.all([c1, c2, c3]);
  const deliveredOutputs = raceResults.filter(r => textOf(r).includes("OK_r2-dedupe"));
  const alreadyDelivered = raceResults.filter(r => textOf(r).includes("already delivered"));
  const raceTokens = raceResults.reduce((s, r) => s + (r.usage?.totalTokens ?? 0), 0);
  assert.equal(deliveredOutputs.length, 1, `expected exactly 1 delivery, got ${deliveredOutputs.length}: ${raceResults.map(textOf).join(" | ")}`);
  assert.equal(alreadyDelivered.length, 2);
  assert.equal(raceTokens, 15, `usage must be reported once across concurrent collect/cancel, got ${raceTokens}`);

  // 5. R2-001 & R2-002: settled job with an active collector must NOT be evicted by pruneSettledJobs (>32 completed jobs).
  process.env.PI_CODEMODE_MAX_WORKERS = "4";
  const hold5 = ensureGate("r2-no-evict");
  const targetBg = await tool.execute("target-bg", {
    code: '// @options: {"yield_time_ms": 0}\nconst v = await tools.hold({ tag: "r2-no-evict" });\nstore("protected_key", v);\nreturn v;',
  }, undefined, undefined, ctx as never);
  const targetId = /job_id=(cm_\d+)/.exec(textOf(targetBg))![1]!;
  await hold5.started;
  // Fill 33 other settled uncollected jobs while targetId is still running so jobs.size exceeds MAX_RETAINED_JOBS (32).
  for (let i = 0; i < 33; i++) {
    let txt = "";
    const dl = performance.now() + 5000;
    while (performance.now() < dl) {
      const f = await tool.execute(`ev-fill-${i}`, { code: `// @options: {"yield_time_ms": 0}\nreturn ${i};` }, undefined, undefined, ctx as never);
      txt = textOf(f);
      if (/Script running in background/.test(txt)) break;
      await new Promise(r => setTimeout(r, 20));
    }
    assert.match(txt, /Script running in background/);
  }
  const activeCollect = tool.execute("protected-collect", {
    code: `// @options: {"job_id": ${JSON.stringify(targetId)}, "yield_time_ms": 5000}\n// wait`,
  }, undefined, undefined, ctx as never);
  await new Promise(r => setTimeout(r, 20));
  hold5.release();
  const protectedResult = await activeCollect;
  assert.match(textOf(protectedResult), /OK_r2-no-evict/, "active collector must receive settled result without premature eviction");
  assert.ok(appended.some(e => e.customType === "codemode-store"), "protected job must commit its buffered store write");

  // 6. R2-014 & R2-015: branch reset wakes pending collect immediately and hides prior-branch previews/IDs in new-branch busy errors.
  process.env.PI_CODEMODE_MAX_WORKERS = "1";
  const secretHold = ensureGate("r2-secret");
  let secretBg!: AgentToolResult<unknown>;
  const secretDeadline = performance.now() + 5_000;
  while (performance.now() < secretDeadline) {
    secretBg = await tool.execute("secret-bg", {
      code: '// @options: {"yield_time_ms": 0}\nconst secretLiteral = "OLD_BRANCH_SECRET_PATH";\nreturn await tools.hold({ tag: "r2-secret", ignoreAbort: true });',
    }, undefined, undefined, ctx as never);
    if (/Script running in background/.test(textOf(secretBg))) break;
    await new Promise(r => setTimeout(r, 25));
  }
  const secretId = /job_id=(cm_\d+)/.exec(textOf(secretBg))?.[1];
  assert.ok(secretId, textOf(secretBg));
  await secretHold.started;
  const pendingCollect = tool.execute("secret-collect", {
    code: `// @options: {"job_id": ${JSON.stringify(secretId)}, "yield_time_ms": 5000}\n// wait`,
  }, undefined, undefined, ctx as never);
  await new Promise(r => setTimeout(r, 20));
  const resetAt = performance.now();
  await emit("session_tree", { newLeafId: "branch-new", oldLeafId: "branch-old" });
  const collectAfterReset = await pendingCollect;
  assert.ok(performance.now() - resetAt < 400, "pending collect must wake immediately on branch reset");
  assert.equal(collectAfterReset.isError, true);
  assert.match(textOf(collectAfterReset), /session or branch changed/i);
  assert.doesNotMatch(textOf(collectAfterReset), /Script running in background/);

  // New branch sees worker still occupied by unwinding prior-branch job, without leaking secretId or secretLiteral.
  const newBranchBusy = await tool.execute("new-branch-busy", {
    code: '// @options: {"yield_time_ms": 0}\nreturn "new";',
  }, undefined, undefined, ctx as never);
  assert.equal(newBranchBusy.isError, true);
  const busyText = textOf(newBranchBusy);
  assert.match(busyText, /previous session\/branch still cancelling/);
  assert.ok(!busyText.includes(secretId), `new branch busy must not leak prior job_id: ${busyText}`);
  assert.ok(!busyText.includes("OLD_BRANCH_SECRET_PATH"), `new branch busy must not leak prior preview: ${busyText}`);
  secretHold.release();
});

test("codemode sections, api() lookup, mid-run fallback, and zero listener leaks", async () => {
  const definitions = new Map<string, ToolDefinition>();
  const listeners = new Map<string, Function[]>();
  let active = ["codemode", "read", "exec_command"];
  const api = {
    on: (name: string, handler: Function) => {
      const list = listeners.get(name) ?? [];
      list.push(handler);
      listeners.set(name, list);
      return () => {};
    },
    registerTool: (definition: ToolDefinition) => definitions.set(definition.name, definition),
    registerToolRenderer() {},
    registerCommand() {},
    getSettings: () => ({ codemode: { inlineBudget: 0 } }),
    getPendingNamespaces: () => [],
    getAllTools: () => [...definitions.values()].map(t => ({ ...t, exposure: t.exposure ?? "direct" })),
    getActiveTools: () => active,
    setActiveTools: (names: string[]) => { active = names; },
  } as unknown as ExtensionAPI;

  const readTool: ToolDefinition = {
    name: "read", label: "Read", description: "Read plain text files.", exposure: "direct",
    parameters: Type.Object({ path: Type.String({ description: "File path to read." }) }),
    execute: async () => ({ content: [{ type: "text", text: "ok" }], details: undefined }),
  };
  const recallTool: ToolDefinition = {
    name: "session_recall", label: "Recall", description: "Search historical conversation entries.", exposure: "deferred",
    namespace: { name: "memory", description: "Session memory tools" },
    parameters: Type.Object({ query: Type.Optional(Type.String()) }),
    execute: async () => ({ content: [{ type: "text", text: "recalled" }], details: undefined }),
  };
  definitions.set(readTool.name, readTool);
  definitions.set(recallTool.name, recallTool);
  terminal(api);
  codemode(api);

  const beforeStartCount = listeners.get("before_agent_start")?.length ?? 0;
  const emit = (name: string, event: any, ctx: any) => {
    for (const handler of listeners.get(name) ?? []) handler(event, ctx);
  };

  // 1. Normal GPT before_agent_start writes direct declarations to sections.codemode and keeps tool description short.
  const gptSections: Record<string, string> = {};
  emit("before_agent_start", { systemPromptOptions: { sections: gptSections } }, { model: { id: "gpt-6.2-sol" } });
  assert.ok(gptSections.codemode, "sections.codemode must be populated for GPT");
  assert.match(gptSections.codemode, /### `read`/);
  assert.match(gptSections.codemode, /### `exec_command`/);
  assert.match(gptSections.codemode, /- memory: Session memory tools/);

  const script = definitions.get("codemode")!;
  const execTool = definitions.get("exec_command")!;
  const loadout = {
    declared: [script, readTool, execTool],
    callable: [readTool, execTool, recallTool],
    registered: [script, readTool, execTool, recallTool],
    getExposure: (name: string) => definitions.get(name)?.exposure ?? "direct",
    getNamespace: (name: string) => definitions.get(name)?.namespace,
    getPromptGuidelines: (name: string) => definitions.get(name)?.promptGuidelines ?? [],
  };
  const gptPrepared = script.prepareLoadout!(loadout as never)!;
  assert.deepEqual(gptPrepared.hiddenDeclarations, ["read", "exec_command"]);
  assert.match(gptPrepared.descriptions!.codemode, /`codemode` section.*independent calls concurrently/);
  assert.doesNotMatch(gptPrepared.descriptions!.codemode, /Prefer direct calls/);
  assert.match(gptPrepared.descriptions!.codemode, /return await api\(\.\.\.\)/);
  assert.doesNotMatch(gptPrepared.descriptions!.codemode, /### `exec_command`/);

  // 2. Normal non-GPT before_agent_start keeps direct tools visible; only structured-output tools get Codemode return hints.
  const nonGptSections: Record<string, string> = {};
  emit("before_agent_start", { systemPromptOptions: { sections: nonGptSections } }, { model: { id: "gemini-4-neon" } });
  assert.ok(nonGptSections.codemode);
  assert.doesNotMatch(nonGptSections.codemode, /### `read`/);
  assert.match(nonGptSections.codemode, /- memory: Session memory tools/);
  const nonGptPrepared = script.prepareLoadout!(loadout as never)!;
  assert.equal(nonGptPrepared.hiddenDeclarations, undefined);
  assert.match(nonGptPrepared.descriptions!.codemode, /Prefer direct calls.*independent calls in the same turn/);
  for (const prepared of [gptPrepared, nonGptPrepared]) {
    assert.match(prepared.descriptions!.codemode, /Chain calls.*next decision in code.*exceptions or gaps/);
  }
  assert.equal(nonGptPrepared.descriptions?.read, undefined, "text-only tools must not repeat resolves-to-string");
  assert.match(nonGptPrepared.descriptions!.exec_command, /Codemode: `tools\.exec_command\(args\)` resolves to/);

  // 3. Mid-run switch non-GPT -> GPT (without another before_agent_start) attaches hidden tool declarations as fallback.
  emit("model_select", {}, { model: { id: "gpt-6.2-sol" } });
  const midRunPrepared = script.prepareLoadout!(loadout as never)!;
  assert.deepEqual(midRunPrepared.hiddenDeclarations, ["read", "exec_command"]);
  assert.match(midRunPrepared.descriptions!.codemode, /tools listed below/);
  assert.match(midRunPrepared.descriptions!.codemode, /### `exec_command`/);
  assert.match(midRunPrepared.descriptions!.codemode, /### `read`/);

  // 3b. When GPT before_agent_start wrote read + exec_command into sections.codemode, a mid-run
  // change to read's description (or a newly hidden direct tool) attaches only the delta without duplicating unchanged tools.
  const gptDeltaSections: Record<string, string> = {};
  emit("before_agent_start", { systemPromptOptions: { sections: gptDeltaSections } }, { model: { id: "gpt-6.2-sol" } });
  assert.match(gptDeltaSections.codemode, /### `read`/);
  const updatedRead = { ...readTool, description: "Read UTF-8 file contents (updated mid-run)." };
  const deltaPrepared = script.prepareLoadout!({
    ...loadout,
    declared: [script, updatedRead, execTool],
    callable: [updatedRead, execTool, recallTool],
    registered: [script, updatedRead, execTool, recallTool],
  } as never)!;
  assert.match(deltaPrepared.descriptions!.codemode, /`codemode` section and those listed below/);
  assert.match(deltaPrepared.descriptions!.codemode, /### `read`/);
  assert.match(deltaPrepared.descriptions!.codemode, /updated mid-run/);
  assert.doesNotMatch(deltaPrepared.descriptions!.codemode, /### `exec_command`/);

  // 3c. Mid-run removal of a previously written direct tool notes that it is no longer callable.
  const removedPrepared = script.prepareLoadout!({
    ...loadout,
    declared: [script, readTool],
    callable: [readTool, recallTool],
    registered: [script, readTool, recallTool],
  } as never)!;
  assert.match(removedPrepared.descriptions!.codemode, /No longer callable this turn: exec_command\./);

  // 4. Executing scripts supports api() lookup (including Chinese searchDescription aliases) and leaks zero listeners.
  const execCtx = {
    tools: [readTool, execTool, recallTool],
    sessionManager: { getBranch: () => [], getSessionId: () => "test-session" },
    executeTool: async (name: string) => ({
      toolCall: { id: `call-${name}` },
      result: { content: [{ type: "text", text: `called:${name}` }], details: undefined },
      isError: false,
    }),
  };
  for (let i = 0; i < 3; i++) {
    const res = await script.execute(`api-test-${i}`, {
      code: `return { ns: await api("memory"), zh: await api({ query: "会话 历史" }), loose: await tools.Read({ path: "a.txt" }) };`,
    }, undefined, undefined, execCtx as never);
    assert.equal(res.isError, undefined, JSON.stringify(res.content));
    const parsed = JSON.parse((res.content[1] as { text: string }).text);
    assert.match(parsed.ns, /tools\.session_recall/);
    assert.match(parsed.zh, /tools\.session_recall/);
    assert.equal(parsed.loose, "called:read");
  }
  assert.equal(listeners.get("before_agent_start")?.length, beforeStartCount,
    "codemode executions must never leak before_agent_start listeners");
});

test("codemode cleans up waiter and activeCollectors when initial onUpdate throws synchronously on background wait", { timeout: 25_000 }, async t => {
  const prevMaxWorkers = process.env.PI_CODEMODE_MAX_WORKERS;
  process.env.PI_CODEMODE_MAX_WORKERS = "4";
  t.after(() => {
    if (prevMaxWorkers === undefined) delete process.env.PI_CODEMODE_MAX_WORKERS;
    else process.env.PI_CODEMODE_MAX_WORKERS = prevMaxWorkers;
  });

  const handlers = new Map<string, Function[]>();
  let tool!: ToolDefinition;
  const api = {
    on(name: string, fn: Function) { if (!handlers.has(name)) handlers.set(name, []); handlers.get(name)!.push(fn); return () => {}; },
    registerTool(d: ToolDefinition) { tool = d; },
    registerToolRenderer() {},
    registerCommand() {},
    getSettings: () => ({}),
    getPendingNamespaces: () => [],
    getAllTools: () => [],
    getActiveTools: () => ["codemode"],
    setActiveTools() {},
  } as unknown as ExtensionAPI;
  codemode(api);
  const emit = async (name: string, event: unknown) => { for (const fn of handlers.get(name) ?? []) await fn(event, { model: { id: "gpt-offline" } }); };
  const textOf = (r: AgentToolResult<unknown>) => r.content.filter(c => c.type === "text").map(c => c.text).join("\n");

  const gates = new Map<string, { promise: Promise<void>; release: () => void; started: Promise<void>; markStarted: () => void }>();
  const ensureGate = (tag: string) => {
    let g = gates.get(tag);
    if (!g) {
      let release!: () => void;
      let markStarted!: () => void;
      g = {
        promise: new Promise<void>(r => { release = r; }),
        release,
        started: new Promise<void>(r => { markStarted = r; }),
        markStarted,
      };
      gates.set(tag, g);
    }
    return g;
  };
  const stepDef: ToolDefinition = {
    name: "step", label: "step", description: "step",
    parameters: Type.Object({ tag: Type.String() }),
    async execute(_id, { tag }, signal) {
      const g = ensureGate(tag);
      g.markStarted();
      await new Promise<void>(resolve => {
        g.promise.then(resolve);
        signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      return { content: [{ type: "text", text: `DONE_${tag}` }], details: undefined };
    },
  };
  const ctx = {
    tools: [stepDef],
    sessionManager: { getBranch: () => [], getSessionId: () => "r1-005-onupdate-throw" },
    async executeTool(_name: string, args: unknown, opts?: { signal?: AbortSignal }) {
      const result = await stepDef.execute("s", args as never, opts?.signal, undefined, undefined as never);
      return { toolCall: { id: "s" }, result, isError: false };
    },
  };
  t.after(async () => {
    for (const g of gates.values()) g.release();
    await emit("session_shutdown", { reason: "quit" });
  });

  // 1. Job A: initial onUpdate throws -> rejects with callback error, never re-invokes callback on later progress,
  // and activeCollectors returns to 0 so settled job is normally evictable once >32 newer jobs complete.
  const aStep1 = ensureGate("a-step-1");
  const aStep2 = ensureGate("a-step-2");
  const startedA = await tool.execute("start-a", {
    code: '// @options: {"yield_time_ms": 0}\nconst x = await tools.step({ tag: "a-step-1" });\nconst y = await tools.step({ tag: "a-step-2" });\nreturn x + "+" + y;',
  }, undefined, undefined, ctx as never);
  const jobIdA = /job_id=(cm_\d+)/.exec(textOf(startedA))?.[1];
  assert.ok(jobIdA, textOf(startedA));
  await aStep1.started;

  let throwCallsA = 0;
  await assert.rejects(
    tool.execute("throwing-wait-a", {
      code: `// @options: {"job_id": ${JSON.stringify(jobIdA)}, "yield_time_ms": 5000}\n// wait`,
    }, undefined, () => {
      throwCallsA++;
      throw new Error("closed UI view A");
    }, ctx as never),
    /closed UI view A/,
  );
  assert.equal(throwCallsA, 1);

  // Advance Job A through step 2 (emitting liveUpdate progress broadcasts) and let it settle without collecting yet.
  aStep1.release();
  await aStep2.started;
  assert.equal(throwCallsA, 1, "failed waiter must be removed so subsequent progress updates never call throwing onUpdate again");
  aStep2.release();
  await new Promise(r => setTimeout(r, 120));
  assert.equal(throwCallsA, 1, "completion must not invoke removed waiter's throwing onUpdate");

  // Push > MAX_RETAINED_JOBS (32) settled background jobs to verify Job A is not pinned by leaked waiters/activeCollectors.
  const fillerIds: string[] = [];
  for (let i = 0; i < 34; i++) {
    let txt = "";
    const dl = performance.now() + 5_000;
    while (performance.now() < dl) {
      const filler = await tool.execute(`evict-probe-${i}`, {
        code: `// @options: {"yield_time_ms": 0}\nreturn ${i};`,
      }, undefined, undefined, ctx as never);
      txt = textOf(filler);
      if (/Script running in background/.test(txt)) {
        const fid = /job_id=(cm_\d+)/.exec(txt)?.[1];
        if (fid) fillerIds.push(fid);
        break;
      }
      await new Promise(r => setTimeout(r, 20));
    }
    assert.match(txt, /Script running in background/);
  }
  await new Promise(r => setTimeout(r, 200));
  const afterEvictA = await tool.execute("check-evicted-a", {
    code: `// @options: {"job_id": ${JSON.stringify(jobIdA)}}\n// wait`,
  }, undefined, undefined, ctx as never);
  assert.match(textOf(afterEvictA), /evicted before collection/,
    "settled job must be evictable (waiters.length === 0 and activeCollectors === 0) after initial onUpdate throw");
  for (const fid of fillerIds) {
    await tool.execute(`drain-${fid}`, { code: `// @options: {"job_id": ${JSON.stringify(fid)}}\n// wait` }, undefined, undefined, ctx as never);
  }

  // 2. Job B: initial onUpdate throws -> job continues cleanly, later progress updates only healthy waiter, and normal collection succeeds.
  const bStep1 = ensureGate("b-step-1");
  const bStep2 = ensureGate("b-step-2");
  const startedB = await tool.execute("start-b", {
    code: '// @options: {"yield_time_ms": 0}\nconst x = await tools.step({ tag: "b-step-1" });\nconst y = await tools.step({ tag: "b-step-2" });\nreturn x + "+" + y;',
  }, undefined, undefined, ctx as never);
  const jobIdB = /job_id=(cm_\d+)/.exec(textOf(startedB))?.[1];
  assert.ok(jobIdB, textOf(startedB));
  await bStep1.started;

  let throwCallsB = 0;
  await assert.rejects(
    tool.execute("throwing-wait-b", {
      code: `// @options: {"job_id": ${JSON.stringify(jobIdB)}, "yield_time_ms": 5000}\n// wait`,
    }, undefined, () => {
      throwCallsB++;
      throw new Error("closed UI view B");
    }, ctx as never),
    /closed UI view B/,
  );
  assert.equal(throwCallsB, 1);

  let healthyUpdates = 0;
  let resolveHealthyInitial!: () => void;
  const healthyInitialSeen = new Promise<void>(r => { resolveHealthyInitial = r; });
  const collectB = tool.execute("healthy-collect-b", {
    code: `// @options: {"job_id": ${JSON.stringify(jobIdB)}, "yield_time_ms": 5000}\n// wait`,
  }, undefined, () => {
    healthyUpdates++;
    if (healthyUpdates === 1) resolveHealthyInitial();
  }, ctx as never);
  await healthyInitialSeen;
  bStep1.release();
  await bStep2.started;
  bStep2.release();
  const resultB = await collectB;
  assert.equal(resultB.isError, undefined, textOf(resultB));
  assert.match(textOf(resultB), /DONE_b-step-1\+DONE_b-step-2/);
  assert.equal(throwCallsB, 1, "throwing callback must never be invoked again while healthy collector receives updates");
  assert.ok(healthyUpdates >= 2, `expected initial + live updates for healthy collector, got ${healthyUpdates}`);

  // 3. Job C: detached observer whose onUpdate succeeds initially and throws on a later live progress update
  // must not crash the detached background script's nested tool call or starve sibling waiters.
  const cStep1 = ensureGate("c-step-1");
  const cStep2 = ensureGate("c-step-2");
  const startedC = await tool.execute("start-c", {
    code: '// @options: {"yield_time_ms": 0}\nconst x = await tools.step({ tag: "c-step-1" });\nconst y = await tools.step({ tag: "c-step-2" });\nreturn x + "+" + y;',
  }, undefined, undefined, ctx as never);
  const jobIdC = /job_id=(cm_\d+)/.exec(textOf(startedC))?.[1];
  assert.ok(jobIdC, textOf(startedC));
  await cStep1.started;

  let lateThrowCalls = 0;
  let siblingUpdates = 0;
  let resolveFirstUpdate!: () => void;
  let resolveSecondUpdateThrew!: () => void;
  let resolveSiblingInitial!: () => void;
  const firstUpdateSeen = new Promise<void>(r => { resolveFirstUpdate = r; });
  const secondUpdateThrew = new Promise<void>(r => { resolveSecondUpdateThrew = r; });
  const siblingInitialSeen = new Promise<void>(r => { resolveSiblingInitial = r; });
  const lateAbort = new AbortController();

  const lateThrowingWait = tool.execute("late-throw-wait-c", {
    code: `// @options: {"job_id": ${JSON.stringify(jobIdC)}, "yield_time_ms": 5000}\n// wait`,
  }, lateAbort.signal, () => {
    lateThrowCalls++;
    if (lateThrowCalls === 1) {
      resolveFirstUpdate();
      return;
    }
    resolveSecondUpdateThrew();
    throw new Error("view closed mid-stream");
  }, ctx as never);
  const siblingCollect = tool.execute("sibling-collect-c", {
    code: `// @options: {"job_id": ${JSON.stringify(jobIdC)}, "yield_time_ms": 5000}\n// wait`,
  }, undefined, () => {
    siblingUpdates++;
    if (siblingUpdates === 1) resolveSiblingInitial();
  }, ctx as never);

  await Promise.all([firstUpdateSeen, siblingInitialSeen]);
  cStep1.release();
  await Promise.all([secondUpdateThrew, cStep2.started]);
  lateAbort.abort(new Error("close observer wait"));
  const cancelledWaitC = await lateThrowingWait;
  assert.equal(cancelledWaitC.isError, undefined, textOf(cancelledWaitC));
  assert.match(textOf(cancelledWaitC), /Wait cancelled; script still running in background/);
  cStep2.release();
  const resultC = await siblingCollect;
  assert.equal(resultC.isError, undefined, textOf(resultC));
  assert.match(textOf(resultC), /DONE_c-step-1\+DONE_c-step-2/);
  assert.equal(lateThrowCalls, 2, "mid-stream throwing observer callback must be silenced after throwing once");
  assert.ok(siblingUpdates >= 3, `expected sibling observer to keep receiving updates, got ${siblingUpdates}`);

  // 4. Job D: detached observer whose async onUpdate returns a rejected Promise mid-stream
  // must not trigger an unhandledRejection, must disable itself, and must not affect sibling waiters.
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  try {
    const dStep1 = ensureGate("d-step-1");
    const dStep2 = ensureGate("d-step-2");
    const dStep3 = ensureGate("d-step-3");
    const startedD = await tool.execute("start-d", {
      code: '// @options: {"yield_time_ms": 0}\nconst a = await tools.step({ tag: "d-step-1" });\nconst b = await tools.step({ tag: "d-step-2" });\nconst c = await tools.step({ tag: "d-step-3" });\nreturn [a, b, c].join("+");',
    }, undefined, undefined, ctx as never);
    const jobIdD = /job_id=(cm_\d+)/.exec(textOf(startedD))?.[1];
    assert.ok(jobIdD, textOf(startedD));
    await dStep1.started;

    let asyncRejectCalls = 0;
    let healthyDUpdates = 0;
    let resolveDInitial!: () => void;
    let resolveDSecond!: () => void;
    let resolveDHealthy!: () => void;
    const dInitialSeen = new Promise<void>(r => { resolveDInitial = r; });
    const dSecondSeen = new Promise<void>(r => { resolveDSecond = r; });
    const dHealthySeen = new Promise<void>(r => { resolveDHealthy = r; });
    const dAbort = new AbortController();

    const waitD = {
      code: `// @options: {"job_id": ${JSON.stringify(jobIdD)}, "yield_time_ms": 5000}\n// wait`,
    };
    let initialRejectCalls = 0;
    const initialRejectWait = tool.execute("async-reject-initial-d", waitD, dAbort.signal, async () => {
      initialRejectCalls++;
      throw new Error("async view rejected initial progress");
    }, ctx as never);
    const asyncRejectWait = tool.execute("async-reject-wait-d", waitD, dAbort.signal, async () => {
      asyncRejectCalls++;
      if (asyncRejectCalls === 1) {
        resolveDInitial();
        return;
      }
      resolveDSecond();
      throw new Error("async view rejected mid-stream");
    }, ctx as never);
    const healthyCollectD = tool.execute("healthy-collect-d", waitD, undefined, () => {
      healthyDUpdates++;
      if (healthyDUpdates === 1) resolveDHealthy();
    }, ctx as never);

    await Promise.all([dInitialSeen, dHealthySeen]);
    dStep1.release();
    await Promise.all([dSecondSeen, dStep2.started]);
    // Yield a microtask turn so the async rejection handler clears waiter.onUpdate before dStep2 completes.
    await new Promise(r => setTimeout(r, 20));
    dStep2.release();
    await dStep3.started;
    dAbort.abort(new Error("close async observer wait"));
    const [cancelledWaitD] = await Promise.all([asyncRejectWait, initialRejectWait]);
    assert.equal(initialRejectCalls, 1, "the initial progress update also handles rejected promises");
    assert.equal(cancelledWaitD.isError, undefined, textOf(cancelledWaitD));
    dStep3.release();
    const resultD = await healthyCollectD;
    assert.equal(resultD.isError, undefined, textOf(resultD));
    assert.match(textOf(resultD), /DONE_d-step-1\+DONE_d-step-2\+DONE_d-step-3/);
    assert.equal(asyncRejectCalls, 2, "mid-stream rejecting async observer must be silenced after rejecting once");
    assert.ok(healthyDUpdates >= 4, `expected healthy sibling observer to keep receiving updates, got ${healthyDUpdates}`);
    await new Promise(r => setTimeout(r, 20));
    assert.deepEqual(unhandled, [], "rejected async onUpdate must not leak an unhandledRejection");
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});
