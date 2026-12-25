import assert from "node:assert/strict";
import { test } from "node:test";
import { createCodemodeExtension, type ExtensionAPI, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import codemode from "../src/codemode.ts";
import { nestedOutcome, nestedReport, type NestedCall } from "../src/codemode/receipt.ts";
import type { TerminalOutput } from "../src/terminal/runtime.ts";

test("cyclic Code Mode output preserves own __proto__ fields from JSON", async () => {
	let tool!: ToolDefinition;
	const pi = {
		on: () => () => {},
		registerTool: (definition: ToolDefinition) => { tool = definition; },
		registerToolRenderer() {},
		getPendingNamespaces: () => [],
		getAllTools: () => [],
		getActiveTools: () => [],
	} as unknown as ExtensionAPI;
	await createCodemodeExtension()(pi);
	codemode(pi);
	const result = await tool.execute("cyclic", { code: `
		const record = JSON.parse('{"__proto__":{"id":42}}');
		record.self = record;
		text(record);
	` }, undefined, undefined, undefined as never);
	assert.equal(result.isError, undefined);
	const output = result.content[1];
	assert.ok(output.type === "text");
	assert.deepEqual(JSON.parse(output.text), { ["__proto__"]: { id: 42 }, self: "[Circular]" });
});

test("terminal receipts preserve input_sent and read_in_progress on empty-output exit and failure recovery", async () => {
	const direct = new Set<string>();
	const lateUnsent: TerminalOutput = { wall_time_seconds: 0, output: "", exit_code: 0, original_token_count: 0, input_sent: false };
	const lateSent: TerminalOutput = { wall_time_seconds: 0, output: "", exit_code: 0, original_token_count: 0, input_sent: true };
	const unsentSummary = nestedOutcome("terminal_io", { result: { content: [], details: lateUnsent, structuredContent: lateUnsent }, isError: false }, direct);
	assert.match(unsentSummary ?? "", /exited with code 0 before input was sent/);

	const unsentCall: NestedCall = { name: "terminal_io", id: "c1", status: "ok", running: false, terminal: lateUnsent, summary: unsentSummary };
	const okReport = await nestedReport([unsentCall], false, "");
	assert.match(okReport ?? "", /terminal_io \[c1\] \(ok\): process exited with code 0 before input was sent/);

	const failUnsent = await nestedReport([unsentCall], true, "");
	assert.match(failUnsent ?? "", /exited with code 0 before input was sent/);
	assert.match(failUnsent ?? "", /"input_sent":false/);

	const sentCall: NestedCall = { name: "terminal_io", id: "c2", status: "ok", running: false, terminal: lateSent };
	const failSent = await nestedReport([sentCall], true, "");
	assert.match(failSent ?? "", /"input_sent":true/);
	assert.equal(await nestedReport([sentCall], false, ""), undefined);
});

test("failure recovery keeps busy unsent-input summary even after a later call completes the same session", async () => {
	const definitions = new Map<string, ToolDefinition>();
	const handlers = new Map<string, Function[]>();
	const pi = {
		on(name: string, fn: Function) { if (!handlers.has(name)) handlers.set(name, []); handlers.get(name)!.push(fn); return () => {}; },
		registerTool(definition: ToolDefinition) { definitions.set(definition.name, definition); },
		registerToolRenderer() {},
		registerCommand() {},
		getSettings: () => ({}),
		getPendingNamespaces: () => [],
		getAllTools: () => [...definitions.values()].map(t => ({ ...t, exposure: t.exposure ?? "direct" })),
		getActiveTools: () => ["codemode", "terminal_io"],
		setActiveTools() {},
	} as unknown as ExtensionAPI;

	let step = 0;
	pi.registerTool({
		name: "terminal_io", label: "terminal_io", description: "Fake terminal I/O.",
		parameters: Type.Object({ session_id: Type.Integer(), chars: Type.Optional(Type.String()) }),
		async execute() {
			step++;
			const out: TerminalOutput = step === 1
				? { wall_time_seconds: 0, output: "", session_id: 7, read_in_progress: true, input_sent: false, original_token_count: 0 }
				: { wall_time_seconds: 0, output: "", exit_code: 0, original_token_count: 0 };
			return { content: [{ type: "text", text: JSON.stringify(out) }], details: out, structuredContent: out };
		},
	});
	codemode(pi);
	const emit = async (name: string, event: unknown) => { for (const fn of handlers.get(name) ?? []) await fn(event, { model: { id: "gpt-offline" } }); };
	let callSeq = 0;
	const ctx = {
		tools: [definitions.get("terminal_io")!],
		sessionManager: { getBranch: () => [], getSessionId: () => "receipt-reconcile" },
		async executeTool(name: string, args: unknown) {
			const callId = `io_${++callSeq}`;
			await emit("tool_execution_start", { parentToolCallId: "parent", toolCallId: callId, toolName: name, args });
			const result = await definitions.get(name)!.execute(callId, args as never, undefined, undefined, {} as never);
			await emit("tool_execution_end", { parentToolCallId: "parent", toolCallId: callId, toolName: name, result, isError: false });
			return { toolCall: { id: callId, name }, result, isError: false };
		},
	};
	const failed = await definitions.get("codemode")!.execute("parent", {
		code: `
			await tools.terminal_io({ session_id: 7, chars: "yes\\n" });
			await tools.terminal_io({ session_id: 7 });
			throw new Error("boom after completion");
		`,
	}, undefined, undefined, ctx as never);
	assert.equal(failed.isError, true);
	const body = failed.content.filter(c => c.type === "text").map(c => c.text).join("\n");
	assert.match(body, /Another call is collecting output from #7\. No input was sent\./);
	assert.match(body, /"read_in_progress":true.*"input_sent":false|"input_sent":false.*"read_in_progress":true/);
});

test("exited session still draining preserves input_sent=false across follow-up polls and completion", async () => {
	const direct = new Set<string>();
	const drainingUnsent: TerminalOutput = { wall_time_seconds: 0, output: "", session_id: 7, input_sent: false, original_token_count: 0 };
	const drainingPoll: TerminalOutput = { wall_time_seconds: 0, output: "", session_id: 7, original_token_count: 0 };
	const s1 = nestedOutcome("terminal_io", { result: { content: [], details: drainingUnsent, structuredContent: drainingUnsent }, isError: false }, direct);
	const s2 = nestedOutcome("terminal_io", { result: { content: [], details: drainingPoll, structuredContent: drainingPoll }, isError: false }, direct);
	assert.match(s1 ?? "", /process exited before input was sent; output is still draining/);
	assert.doesNotMatch(s1 ?? "", /process still running/);

	const calls: NestedCall[] = [
		{ name: "terminal_io", id: "d1", status: "ok", running: true, sessionId: 7, terminal: drainingUnsent, summary: s1 },
		{ name: "terminal_io", id: "d2", status: "ok", running: true, sessionId: 7, terminal: drainingPoll, summary: s2 },
	];
	const report = await nestedReport(calls, false, "");
	assert.match(report ?? "", /terminal_io \[d1\] \(ok\): process exited before input was sent; output is still draining/);
	assert.match(report ?? "", /terminal_io \[d2\] \(ok\): process still running/);

	// End-to-end: once a follow-up poll finishes draining with exit_code=0, the stale poll hint is removed while keeping input_sent=false.
	const definitions = new Map<string, ToolDefinition>();
	const handlers = new Map<string, Function[]>();
	const pi = {
		on(name: string, fn: Function) { if (!handlers.has(name)) handlers.set(name, []); handlers.get(name)!.push(fn); return () => {}; },
		registerTool(definition: ToolDefinition) { definitions.set(definition.name, definition); },
		registerToolRenderer() {},
		registerCommand() {},
		getSettings: () => ({}),
		getPendingNamespaces: () => [],
		getAllTools: () => [...definitions.values()].map(t => ({ ...t, exposure: t.exposure ?? "direct" })),
		getActiveTools: () => ["codemode", "terminal_io"],
		setActiveTools() {},
	} as unknown as ExtensionAPI;
	let step = 0;
	pi.registerTool({
		name: "terminal_io", label: "terminal_io", description: "Fake draining terminal.",
		parameters: Type.Object({ session_id: Type.Integer(), chars: Type.Optional(Type.String()) }),
		async execute() {
			step++;
			const out: TerminalOutput = step === 1
				? drainingUnsent
				: { wall_time_seconds: 0, output: "", exit_code: 0, original_token_count: 0 };
			return { content: [{ type: "text", text: JSON.stringify(out) }], details: out, structuredContent: out };
		},
	});
	codemode(pi);
	const emit = async (name: string, event: unknown) => { for (const fn of handlers.get(name) ?? []) await fn(event, { model: { id: "gpt-offline" } }); };
	let callSeq = 0;
	const ctx = {
		tools: [definitions.get("terminal_io")!],
		sessionManager: { getBranch: () => [], getSessionId: () => "receipt-draining" },
		async executeTool(name: string, args: unknown) {
			const callId = `drain_${++callSeq}`;
			await emit("tool_execution_start", { parentToolCallId: "parent", toolCallId: callId, toolName: name, args });
			const result = await definitions.get(name)!.execute(callId, args as never, undefined, undefined, {} as never);
			await emit("tool_execution_end", { parentToolCallId: "parent", toolCallId: callId, toolName: name, result, isError: false });
			return { toolCall: { id: callId, name }, result, isError: false };
		},
	};
	const ok = await definitions.get("codemode")!.execute("parent", {
		code: `
			await tools.terminal_io({ session_id: 7, chars: "yes\\n" });
			await tools.terminal_io({ session_id: 7 });
			return "done";
		`,
	}, undefined, undefined, ctx as never);
	assert.equal(ok.isError, undefined);
	const okText = ok.content.filter(c => c.type === "text").map(c => c.text).join("\n");
	assert.match(okText, /process exited before input was sent\./);
	assert.doesNotMatch(okText, /output is still draining|terminal_io\(\{session_id:7\}\)/);
});


