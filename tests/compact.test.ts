import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, beforeEach } from "node:test";
import { pathToFileURL } from "node:url";
import { contentText, createAssistantMessageEventStream, getCurrentSystemPrompt, InMemoryCredentialStore, InMemoryModelsStore, type Api, type AssistantMessage,
	type Model, type ModelsSimpleStreamOptions, type Provider, type TranscriptContext, type Usage } from "@earendil-works/pi-ai";
import { AgentSession, createAgentSession, DefaultResourceLoader, ModelRegistry, ModelRuntime, SessionManager, SettingsManager, type CompactionResult, type ExtensionAPI,
	type ExtensionContext, type ExtensionHandler, type SessionBeforeCompactEvent, type SessionBeforeCompactResult,
	type ToolDefinition, type ToolExposure } from "@earendil-works/pi-coding-agent";
import compact from "../src/compact.ts";
import google from "../src/google.ts";
import { constraintFooter } from "../src/constraint-memory.ts";
import sessionRecall from "../src/session-recall.ts";
import { piRoot } from "./pi-sdk.mjs";

// Use the same preparation and retained boundary as Pi's manual and automatic compaction.
type Preparation = SessionBeforeCompactEvent["preparation"];
const { prepareCompaction }: {
	prepareCompaction(branch: SessionBeforeCompactEvent["branchEntries"], settings: Preparation["settings"]): Preparation | undefined;
} = await import(pathToFileURL(join(piRoot, "dist/core/compaction/compaction.js")).href);
const directory = await mkdtemp(join(tmpdir(), "pi-prime-compact-"));
const originalEnv = { PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR, PI_PRIME_COMPACT_CONFIG: process.env.PI_PRIME_COMPACT_CONFIG };
beforeEach(async () => {
	process.env.PI_CODING_AGENT_DIR = await mkdtemp(join(directory, "agent-"));
	delete process.env.PI_PRIME_COMPACT_CONFIG;
});
after(async () => {
	for (const [key, value] of Object.entries(originalEnv)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	await rm(directory, { recursive: true, force: true });
});
const configPath = () => join(process.env.PI_CODING_AGENT_DIR!, "pi-prime-compact.json");
const configure = (config: unknown) => writeFile(configPath(), JSON.stringify(config));
const settings = { enabled: true, reserveTokens: 1024, keepRecentTokens: 1 };
const active: Model<Api> = {
	provider: "fixture", id: "session-model", name: "Session model", api: "anthropic-messages",
	input: ["text"], reasoning: true, maxTokens: 4096, contextWindow: 128_000, baseUrl: "https://example.invalid",
	cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
};
const usage: Usage = { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const draft = (summary: string, remember: string[] = [], forget: number[] = []) => JSON.stringify({ summary, remember, forget });
const assistant = (text: string, overrides: Partial<AssistantMessage> = {}): AssistantMessage => ({
	role: "assistant", api: active.api, provider: active.provider, model: active.id, usage,
	content: [{ type: "text", text }], stopReason: "stop", timestamp: 0, ...overrides,
});
const user = (content: string, timestamp = 0) => ({ role: "user" as const, content, timestamp });
const receipt = (text: string, timestamp = 1) => ({ role: "toolResult" as const, toolName: "read",
	toolCallId: String(timestamp), content: [{ type: "text" as const, text }], timestamp, isError: false });
function event(): SessionBeforeCompactEvent {
	return {
		type: "session_before_compact", reason: "manual", willRetry: false, branchEntries: [], signal: new AbortController().signal,
		preparation: { firstKeptEntryId: "kept", tokensBefore: 200, isSplitTurn: false, messagesToSummarize: [user("Fix compaction")],
			turnPrefixMessages: [], fileOps: { read: new Set(), edited: new Set(), written: new Set() }, settings },
		customInstructions: "Keep the diagnosis",
	};
}
function prepare(session: SessionManager, keepRecentTokens = 1): SessionBeforeCompactEvent {
	const branchEntries = session.getBranch();
	const preparation = prepareCompaction(branchEntries, { ...settings, keepRecentTokens });
	assert.ok(preparation);
	return { ...event(), branchEntries, preparation };
}

type Call = {
	model: Model<Api>; system: string; source: string; options: ModelsSimpleStreamOptions;
	payload(base?: Record<string, unknown>): Record<string, unknown>;
};
type Details = { constraints: string[]; readFiles: string[]; modifiedFiles: string[] };
type Checkpoint = CompactionResult<Details> & { details: Details; usage: Usage };
function setup(options: {
	model?: Model<Api> | null; catalog?: Model<Api>[]; registry?: ModelRegistry; session?: SessionManager;
	exposure?: ToolExposure | "absent"; hasUI?: boolean;
	reply?: (call: Call, index: number) => AssistantMessage;
} = {}) {
	const session = options.session ?? SessionManager.inMemory();
	const calls: Call[] = [], lookups: string[] = [];
	const notices: { message: string; level: string }[] = [];
	let handler!: ExtensionHandler<SessionBeforeCompactEvent, SessionBeforeCompactResult>;
	let recall!: ToolDefinition;
	const hooks: string[] = [];
	compact({
		on(name: string, fn: typeof handler) { hooks.push(name); handler = fn; },
		getAllTools: () => options.exposure === "absent" ? [] : [{ name: "session_recall", exposure: options.exposure ?? "direct" }],
		appendUsage({ kind, provider, model, usage: u, note }: Parameters<ExtensionAPI["appendUsage"]>[0]) {
			session.appendUsage?.(kind, provider, model, u, note);
		},
	} as unknown as ExtensionAPI);
	sessionRecall({ on() {}, registerTool(tool: ToolDefinition) { recall = tool; } } as unknown as ExtensionAPI);
	const ctx = {
		hasUI: options.hasUI ?? true, model: options.model === null ? undefined : options.model ?? active, sessionManager: session,
		ui: { notify: (message: string, level: string) => notices.push({ message, level }) },
		modelRegistry: {
			find(provider: string, id: string) {
				lookups.push(`${provider}/${id}`);
				return options.registry?.find(provider, id) ?? options.catalog?.find(model => model.provider === provider && model.id === id);
			},
			streamSimple(model: Model<Api>, transcript: TranscriptContext, params: ModelsSimpleStreamOptions) {
				const message = transcript.messages.find(message => message.role === "user")!;
				const call = { model, options: params, source: contentText(message.content), system: getCurrentSystemPrompt(transcript.messages),
					payload: (base = {}) => params.onPayload!(base, model) as Record<string, unknown> };
				calls.push(call);
				return options.registry?.streamSimple(model, transcript, params)
					?? { result: async () => options.reply?.(call, calls.length) ?? assistant(draft("Summary")) };
			},
		},
	};
	const run = (input = event()) => handler(input, ctx as unknown as ExtensionContext);
	return { ctx, session, calls, lookups, notices, run, hooks,
		async success(input = event()) {
			const result = await run(input);
			assert.ok(result?.compaction, notices.at(-1)?.message);
			return result.compaction as Checkpoint;
		},
		async recall(args: Record<string, unknown>) {
			const result = await recall.execute("recall", args, undefined, undefined, ctx as never);
			return { text: contentText(result.content), details: result.details as { entries?: string[]; matches?: number; nextOffset?: number } };
		},
		ledger: () => session.getEntries().filter(entry => entry.type === "usage"),
	};
}
function save(session: SessionManager, c: Checkpoint) {
	return session.appendCompaction(c.summary, c.firstKeptEntryId, c.tokensBefore, c.details, true, c.usage);
}
const schema = { type: "object", additionalProperties: false, required: ["summary", "remember", "forget"],
	properties: { summary: { type: "string" }, remember: { type: "array", items: { type: "string" } },
		forget: { type: "array", items: { type: "integer" } } } };
const format = { name: "compaction", strict: true, schema };
const responseFormat = { type: "json_schema", ...format };

test("the active model combines split history in one lean handoff and carries file inventories in metadata", async () => {
	const f = setup();
	const archived = Array.from({ length: 200 }, (_, i) => `archive/read-${i}.ts`);
	const previous = `Earlier goal\n\n<read-files>\n${archived.join("\n")}\n</read-files>\n\n<modified-files>\nedit.ts\n</modified-files>\n\n<compaction-source>\nold pointer\n</compaction-source>`;
	const kept = f.session.appendMessage(user("Continue"));
	f.session.appendCompaction(previous, kept, 100, { readFiles: archived, modifiedFiles: ["edit.ts"] }, true);
	const input = event();
	input.branchEntries = f.session.getBranch();
	input.preparation.previousSummary = previous;
	input.preparation.isSplitTurn = true;
	input.preparation.turnPrefixMessages = [user("Keep the current approach."), assistant("", { content: [
		{ type: "toolCall", name: "exec_command", id: "tests", arguments: { cmd: "COMMAND START\n" + "argument\n".repeat(500) + "COMMAND END" } },
	] }), { ...receipt("TEST START\n" + "log\n".repeat(500) + "Middle evidence\nFAIL: latest assertion"), toolName: "exec_command", isError: true }];
	input.preparation.fileOps.read.add("edit.ts");
	input.preparation.fileOps.written.add("new.ts");
	const result = await f.success(input);
	assert.equal(f.calls.length, 1);
	assert.deepEqual(f.lookups, []);
	const [call] = f.calls;
	assert.equal(call.model, active);
	assert.equal(call.options.reasoning, "medium");
	assert.equal(call.options.maxTokens, active.maxTokens);
	assert.equal(call.options.signal, input.signal);
	assert.equal(call.options.cacheRetention, "none");
	assert.ok(!("apiKey" in call.options));
	assert.ok(!("samplingParams" in call.options));
	assert.deepEqual(call.payload(), {});
	for (const text of ["Earlier goal", "Fix compaction", "<active-turn-prefix>", "This turn continues in the retained messages",
		"Keep the current approach.", "COMMAND START", "COMMAND END", "exec_command; error", "Middle evidence", "FAIL: latest assertion", input.customInstructions!]) {
		assert.ok(call.source.includes(text), text);
	}
	assert.doesNotMatch(call.source, /archive\/read-|<read-files>|<modified-files>|<compaction-source>|old pointer/);
	assert.equal(result.firstKeptEntryId, "kept");
	assert.equal(result.tokensBefore, 200);
	assert.ok(result.summary.startsWith("Summary\n\n<compaction-source>"));
	assert.deepEqual(result.usage, usage);
	assert.deepEqual(result.details, { constraints: [], readFiles: [...archived].sort(), modifiedFiles: ["edit.ts", "new.ts"] });
	save(f.session, result);
	const next = event();
	next.branchEntries = f.session.getBranch();
	next.preparation.previousSummary = result.summary;
	next.preparation.fileOps.read.add("recent.ts");
	const second = await f.success(next);
	assert.match(f.calls[1].source, /<previous-handoff>\nSummary/);
	assert.doesNotMatch(f.calls[1].source, /<compaction-source>|archive\/read-/);
	assert.deepEqual(second.details.readFiles, [...archived, "recent.ts"].sort());
	assert.deepEqual(second.details.modifiedFiles, result.details.modifiedFiles);
	assert.deepEqual(f.notices, []);
	assert.deepEqual(f.ledger(), []);
});

test("Responses requests merge strict output with existing text options and respect explicit service tiers", async () => {
	await configure({ provider: "openai", model: "gpt-6.2-sol", thinking: "medium", serviceTier: "ultrafast",
		openRouterRouting: { zdr: true } });
	for (const api of ["openai-responses", "azure-openai-responses", "openai-codex-responses"] as const) {
		const model = { ...active, provider: "openai", id: "gpt-6.2-sol", api, maxTokens: 32768 };
		const f = setup({ catalog: [model], reply: (_call, i) => assistant(i === 1 ? draft("a".repeat(7800)) : "Shorter handoff") });
		assert.match((await f.success()).summary, /^Shorter handoff/);
		assert.deepEqual(f.lookups, ["openai/gpt-6.2-sol"]);
		assert.deepEqual(f.calls.map(call => call.options.reasoning), ["medium", "low"]);
		const [first, second] = f.calls;
		assert.equal(first.model, model);
		assert.equal(first.options.maxTokens, 16384);
		for (const call of f.calls) {
			assert.deepEqual(call.options.samplingParams, { service_tier: "ultrafast" });
			assert.equal(call.options.maxRetries, 0);
			assert.equal(call.payload({ service_tier: "priority" }).service_tier, "priority");
		}
		const base = { text: { verbosity: "low" }, model: model.id };
		assert.deepEqual(first.payload(base), { ...base, service_tier: "ultrafast", text: { ...base.text, format: responseFormat } });
		assert.deepEqual(second.payload(base), { ...base, service_tier: "ultrafast" });
		assert.match(second.source, /draft-handoff/);
		assert.match(second.source, /Keep the diagnosis/);
		assert.doesNotMatch(second.source, /Fix compaction/);
	}
});

test("ModelRuntime resolves stored credentials and sends schema, tier and effort over the Responses transport", async t => {
	const config = { provider: "openai", model: "gpt-6.2-sol", thinking: "medium", serviceTier: "ultrafast" };
	await configure(config);
	const authPath = join(process.env.PI_CODING_AGENT_DIR!, "auth.json");
	const credential = randomUUID();
	await writeFile(authPath, JSON.stringify({ [config.provider]: { type: "api_key", key: credential } }));
	const modelsPath = join(process.env.PI_CODING_AGENT_DIR!, "models.json");
	const baseUrl = "https://example.invalid/v1";
	await writeFile(modelsPath, JSON.stringify({ providers: { openai: { baseUrl, headers: { "x-test-route": "compaction" } } } }));
	const runtime = await ModelRuntime.create({ authPath, modelsPath, refreshOnCreate: false });
	const f = setup({ registry: new ModelRegistry(runtime) });
	type RequestBody = { model: string; service_tier?: string; provider?: unknown; text?: { format?: unknown };
		reasoning: { effort: string }; input: { type: string; reasoning?: { effort: string } }[] };
	const requests: { url: string; headers: Headers; body: RequestBody }[] = [];
	t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init);
		requests.push({ url: request.url, headers: request.headers, body: await request.json() });
		const text = requests.length === 1 ? draft("a".repeat(7800)) : "Complete rewrite";
		const item = { id: "msg_fixture", type: "message", role: "assistant", content: [{ type: "output_text", text }] };
		const events = [
			{ type: "response.output_item.done", output_index: 0, item },
			{ type: "response.completed", response: { id: "resp_fixture", status: "completed", output: [item],
				usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 } } },
		];
		return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
			{ headers: { "content-type": "text/event-stream" } });
	});
	const result = await f.success();
	assert.match(result.summary, /^Complete rewrite/);
	assert.equal(result.usage.totalTokens, 40);
	assert.equal(requests.length, 2);
	for (const request of requests) {
		assert.equal(request.url, baseUrl + "/responses");
		assert.equal(request.headers.get("authorization"), `Bearer ${credential}`);
		assert.equal(request.headers.get("x-test-route"), "compaction");
		assert.equal(request.body.model, config.model);
		assert.equal(request.body.service_tier, "ultrafast");
		assert.equal(request.body.provider, undefined);
	}
	// Pi can send the effective effort in a configuration_update input item.
	const efforts = requests.map(({ body }) => body.input.filter(item => item.type === "configuration_update").at(-1)?.reasoning?.effort
		?? body.reasoning.effort);
	assert.deepEqual(efforts, ["medium", "low"]);
	assert.deepEqual(requests[0].body.text?.format, responseFormat);
	assert.equal(requests[1].body.text?.format, undefined);
	assert.deepEqual(f.notices, []);
});

test("OpenRouter gets only configured routing on both passes and preserves its catalog model", async () => {
	const routing = { zdr: true, data_collection: "deny", order: ["fixture-route"] };
	const model = Object.freeze({ ...active, provider: "openrouter", api: "openai-completions" as const,
		compat: Object.freeze({ thinkingFormat: "openrouter" as const }) });
	await configure({ provider: model.provider, model: model.id, openRouterRouting: routing, serviceTier: "flex" });
	const f = setup({ catalog: [model], reply: (_call, i) => assistant(i === 1 ? draft("b".repeat(8000)) : "Done") });
	await f.success();
	assert.equal(f.calls.length, 2);
	for (const call of f.calls) {
		assert.notEqual(call.model, model);
		assert.deepEqual(call.model.compat, { ...model.compat, openRouterRouting: routing });
		assert.deepEqual(call.model.cost, model.cost);
	}
	const common = { model: model.id, provider: routing, service_tier: "flex" };
	assert.deepEqual(f.calls[0].payload({ model: model.id }), { ...common, response_format: { type: "json_schema", json_schema: format } });
	assert.deepEqual(f.calls[1].payload({ model: model.id }), common);
	assert.deepEqual(model.compat, { thinkingFormat: "openrouter" });
	await configure({});
	const defaults = setup({ model });
	await defaults.success();
	assert.equal(defaults.calls[0].model, model);
	assert.deepEqual(defaults.calls[0].payload(), { response_format: { type: "json_schema", json_schema: format } });
});

test("config defaults, path override, disabled mode, missing models and invalid files fall back cleanly", async t => {
	const inactive = setup({ model: null });
	assert.equal(await inactive.run(), undefined);
	assert.deepEqual(inactive.notices, []);
	await configure({ enabled: false });
	process.env.PI_PRIME_COMPACT_CONFIG = "   ";
	const disabled = setup();
	assert.equal(await disabled.run(), undefined);
	assert.deepEqual(disabled.lookups, []);
	assert.deepEqual(disabled.calls, []);
	assert.deepEqual(disabled.notices, []);

	const override = join(process.env.PI_CODING_AGENT_DIR!, "selected.json");
	process.env.PI_PRIME_COMPACT_CONFIG = override;
	// A missing override uses the defaults, even when the default file disables the hook.
	await disabled.success();
	assert.equal(disabled.calls.length, 1);
	for (const [contents, message] of [
		["{", /valid JSON/], ["null", /JSON object/], ["[]", /JSON object/],
		[JSON.stringify({ provider: "fixture" }), /both provider and model/],
		[JSON.stringify({ model: "other" }), /both provider and model/],
		[JSON.stringify({ provider: 3, model: "x" }), /provider must/],
		[JSON.stringify({ provider: "other", model: " " }), /model must/],
		[JSON.stringify({ enabled: 0 }), /enabled must/],
		[JSON.stringify({ thinking: null }), /thinking must/],
		[JSON.stringify({ thinking: "automatic" }), /thinking must/],
		[JSON.stringify({ serviceTier: 1 }), /serviceTier must/],
		[JSON.stringify({ serviceTier: " " }), /serviceTier must/],
		[JSON.stringify({ openRouterRouting: [] }), /openRouterRouting must/],
		[JSON.stringify({ openRouterRouting: null }), /openRouterRouting must/],
	] as const) {
		await writeFile(override, contents);
		const f = setup();
		assert.equal(await f.run(), undefined);
		assert.equal(f.notices.length, 1);
		assert.match(f.notices[0].message, message);
		assert.equal(f.notices[0].level, "warning");
		assert.deepEqual(f.calls, []);
		assert.deepEqual(f.lookups, []);
	}
	await writeFile(override, JSON.stringify({ provider: "fixture", model: "unlisted" }));
	const warning = t.mock.method(console, "warn", () => {});
	const missing = setup({ hasUI: false });
	const input = event();
	const kept = missing.session.appendMessage(user("Start"));
	missing.session.appendCompaction("Prior", kept, 100, { readFiles: ["read.ts"], modifiedFiles: ["edit.ts"] }, true);
	input.branchEntries = missing.session.getBranch();
	assert.equal(await missing.run(input), undefined);
	assert.deepEqual(missing.calls, []);
	assert.deepEqual(missing.lookups, ["fixture/unlisted"]);
	assert.deepEqual(warning.mock.calls.map(call => call.arguments[0]), [
		"[compact] Compaction unavailable (fixture/unlisted: model not found); falling back to the active model.",
	]);
	assert.deepEqual([...input.preparation.fileOps.read], ["read.ts"]);
	assert.deepEqual([...input.preparation.fileOps.edited], ["edit.ts"]);
});

test("all thinking levels are accepted and both passes clamp to the capabilities of the selected model", async () => {
	const model = { ...active, thinkingLevelMap: { max: "max", xhigh: "xhigh" } };
	for (const thinking of ["off", "minimal", "low", "medium", "high", "xhigh", "max"]) {
		await configure({ thinking });
		const f = setup({ model });
		await f.success();
		assert.equal(f.calls[0].options.reasoning, thinking === "off" ? undefined : thinking);
	}
	await configure({ thinking: "medium" });
	const limited = setup({ model: { ...active, thinkingLevelMap: { low: null, medium: null } },
		reply: (_call, i) => assistant(i === 1 ? draft("a".repeat(8000)) : "Revised") });
	await limited.success();
	assert.deepEqual(limited.calls.map(call => call.options.reasoning), ["high", "high"]);
});

test("the model runtime rejects unconfigured providers before fetch and auth errors never retry", async t => {
	const model = { ...active, provider: "fixture-auth", api: "openai-completions" as const };
	const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
	runtime.registerProvider(model.provider, { baseUrl: model.baseUrl, api: model.api, models: [model] });
	await configure({ provider: model.provider, model: model.id });
	const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("unconfigured provider reached the transport"));
	const f = setup({ registry: new ModelRegistry(runtime) });
	assert.equal(await f.run(), undefined);
	assert.equal(f.calls.length, 1);
	assert.equal(fetch.mock.callCount(), 0);
	assert.equal(f.notices.length, 1);
	assert.match(f.notices[0].message, /not configured|No API key/i);
	assert.deepEqual(f.ledger(), []);
	const denied = setup({ catalog: [model], reply: () => assistant("", { stopReason: "error", errorMessage: "401 Unauthorized" }) });
	assert.equal(await denied.run(), undefined);
	assert.equal(denied.calls.length, 1);
	assert.match(denied.notices[0].message, /401 Unauthorized/);
	assert.equal(denied.ledger()[0].model, model.id);
});

test("incomplete or malformed drafts fall back with a reason, without applying a partial instruction delta", async () => {
	for (const [reply, reason] of [
		[assistant("raw prose"), /valid JSON/], [assistant("null"), /non-empty summary/], [assistant(draft("  ")), /non-empty summary/],
		[assistant('{"summary":3,"remember":[],"forget":[]}'), /non-empty summary/],
		[assistant('{"summary":"ok","forget":[]}'), /remember.*array of strings/],
		[assistant('{"summary":"ok","remember":[null],"forget":[]}'), /remember.*array of strings/],
		[assistant('{"summary":"ok","remember":[],"forget":[1.5]}'), /forget.*array of integers/],
		[assistant('{"summary":"ok","remember":[],"forget":["1"]}'), /forget.*array of integers/],
		[assistant('{"summary":"ok","remember":[]}'), /forget.*array of integers/],
		[assistant('{"summary":"ok","remember":[],"forget":[],"extra":true}'), /only summary, remember, and forget/],
		[assistant(" "), /Empty summary/], [assistant("cut", { stopReason: "length" }), /Incomplete summary \(length\)/],
		[assistant("", { content: [{ type: "toolCall", id: "t", name: "read", arguments: {} }] }), /Incomplete summary/],
	] as const) {
		const f = setup({ reply: () => reply });
		assert.equal(await f.run(), undefined);
		assert.equal(f.calls.length, 1);
		assert.equal(f.notices.length, 1);
		assert.match(f.notices[0].message, reason);
		assert.deepEqual(f.ledger().map(entry => entry.usage), [usage]);
	}
});

test("saved instructions are numbered across compactions, deduplicated, replaced by ID and isolated by branch", async () => {
	const session = SessionManager.inMemory();
	const parent = session.appendMessage(user("Review the release plan."));
	const background = "Deployment background. ".repeat(200);
	const instruction = session.appendMessage(user(background + "Ask before publishing. Keep the logs.", 1));
	session.appendMessage(user("Continue checking.", 2));
	const permission = "Ask before publishing.", logs = "Keep the logs.", replacement = "Staging may publish automatically.";
	const f = setup({ session, reply: (_call, i) => assistant([
		draft("First", [permission, logs, " " + logs + " "]), draft("Second"),
		draft("Release pending", [replacement], [1]), draft("No remaining instructions", [], [2, 1]),
	][i - 1]) });
	assert.deepEqual(f.hooks, ["session_before_compact"]);
	const first = await f.success(prepare(session));
	save(session, first);
	assert.deepEqual(first.details.constraints, [permission, logs]);
	assert.doesNotMatch(first.summary, /Deployment background/);
	assert.ok(f.calls[0].source.includes(background));
	session.appendContextEdit(instruction, { content: "Corrected background. Ask before publishing. Keep the logs." });
	assert.match((await f.recall({ entryId: instruction })).text, /Corrected background/);
	assert.doesNotMatch((await f.recall({ constraints: true })).text, /background/);
	session.appendMessage(user("Check the tests.", 3));
	const second = await f.success(prepare(session));
	save(session, second);
	assert.deepEqual(second.details.constraints, first.details.constraints);
	assert.ok(f.calls[1].source.includes(JSON.stringify([{ id: 1, text: permission }, { id: 2, text: logs }])));
	assert.doesNotMatch(f.calls[1].source, /<user-constraints>/);
	assert.match(f.calls[1].source, /Continue checking/);
	session.appendMessage(user("Staging may now publish automatically.", 4));
	session.appendMessage(user("Continue.", 5));
	const third = await f.success(prepare(session));
	save(session, third);
	assert.deepEqual(third.details.constraints, [logs, replacement]);
	assert.ok(!third.summary.includes(permission));
	assert.match(f.calls[2].source, /Staging may now publish/);

	const leaf = session.getLeafId()!;
	session.branch(parent);
	session.appendMessage(user("A different release.", 6));
	assert.doesNotMatch((await f.recall({ constraints: true })).text, /publishing|logs|Staging/);
	await assert.rejects(f.recall({ entryId: instruction }), /current branch/);
	session.branch(leaf);
	session.appendCompaction("Native handoff", third.firstKeptEntryId, 200, undefined, false);
	session.appendMessage(user("Retire both remaining instructions.", 7));
	session.appendMessage(user("Continue.", 8));
	const retired = await f.success(prepare(session));
	assert.ok(f.calls[3].source.includes(JSON.stringify([{ id: 1, text: logs }, { id: 2, text: replacement }])));
	assert.deepEqual(retired.details.constraints, []);
	assert.doesNotMatch(retired.summary, /user-constraints/);
	save(session, retired);
	const native = session.appendCompaction("Later native handoff", retired.firstKeptEntryId, 200, {}, false);
	const page = await f.recall({ constraints: true });
	assert.match(page.text, /No separate user instructions were saved/);
	assert.ok(page.text.includes("entryId=" + native));
	assert.doesNotMatch(page.text, /publishing|logs|Staging/);
	assert.match((await f.recall({ entryId: instruction })).text, /Corrected background/);
});

test("a historical handoff with instructions only in its text survives the next compaction", async () => {
	const f = setup();
	const kept = f.session.appendMessage(user("Continue."));
	const summary = "Prior handoff.\n\n<user-constraints>\n- Keep the observations until Friday.\n</user-constraints>";
	const id = f.session.appendCompaction(summary, kept, 1000, {}, false);
	const input = event();
	input.branchEntries = f.session.getBranch();
	input.preparation.previousSummary = summary;
	assert.ok((await f.recall({ constraints: true })).text.includes("entryId=" + id));
	assert.ok((await f.recall({ entryId: id })).text.includes(summary));
	await f.success(input);
	assert.ok(f.calls[0].source.includes(summary));
});

test("the constraint footer displays a 2200-character fit verbatim and never cuts an instruction", () => {
	const start = "\n\n<user-constraints>\n- ", end = "\n</user-constraints>";
	const exact = "a".repeat(2200 - start.length - end.length);
	assert.equal(constraintFooter([]), "");
	assert.equal(constraintFooter([exact]), start + exact + end);
	const overflow = constraintFooter([exact + "x"]);
	assert.ok(!overflow.includes(exact));
	assert.match(overflow, /Read the full list with session_recall\(\{constraints:true\}\)\./);
});

test("oversized instructions stay whole in paginated recall across native fallback and leave room for shorter instructions", async () => {
	const long = "Apply the export conditions " + "a complete condition, ".repeat(310) + "except for signed originals.";
	const short = "Retain the source data.";
	const f = setup({ reply: (_call, i) => assistant(i === 1 ? draft("Export pending", [long, short]) : draft("Resumed", [], [1])) });
	f.session.appendMessage(user(long + "\n" + short));
	f.session.appendMessage(user("Continue.", 1));
	const c = await f.success(prepare(f.session));
	const footer = c.summary.slice("Export pending".length).split("\n\n<compaction-source>")[0];
	assert.ok(footer.length <= 2200);
	assert.doesNotMatch(footer, /Apply the export conditions/);
	assert.ok(footer.includes("- " + short));
	assert.ok(footer.includes("Read the full list with session_recall({constraints:true})."));
	save(f.session, c);
	f.session.appendCompaction("Native fallback", c.firstKeptEntryId, 1000, { modifiedFiles: ["native.ts"] }, false);
	const first = await f.recall({ constraints: true });
	assert.match(first.text, /^Saved user instructions/);
	assert.match(first.text, /Apply the export conditions/);
	assert.ok(first.text.includes("Continue with constraints=true, offset=" + first.details.nextOffset));
	const next = await f.recall({ constraints: true, offset: first.details.nextOffset });
	assert.match(next.text, /except for signed originals\.\s+- Retain the source data\./);
	assert.equal(next.details.nextOffset, undefined);
	f.session.appendMessage(user("Retire the export conditions.", 2));
	f.session.appendMessage(user("Continue", 3));
	const resumed = await f.success(prepare(f.session));
	assert.ok(f.calls[1].source.includes(JSON.stringify({ id: 1, text: long })));
	assert.deepEqual(resumed.details.constraints, [short]);
	assert.deepEqual(resumed.details.modifiedFiles, ["native.ts"]);
});

test("citations follow projected context edits, skip removed entries and stop at the actual retained boundary", async () => {
	const f = setup();
	const { session } = f;
	session.appendMessage(user("OLD_SUMMARIZED_HISTORY"));
	const task = session.appendMessage(user("Trace the failure.", 1));
	const log = session.appendMessage({ ...receipt("ORIGINAL FAILURE\n" + "diagnostic line\n".repeat(1600) + "Error: causal evidence", 2), isError: true });
	session.appendCompaction("Previous working state", task, 30000, {}, true);
	const custom = session.appendCustomMessageEntry("review", "STALE_NOTE", false);
	session.appendContextEdit(custom, { content: "Extension review evidence." });
	const removedCustom = session.appendCustomMessageEntry("review", "REMOVED_NOTE", true);
	session.appendContextEdit(removedCustom, null);
	session.appendCustomEntry("review", "STATE_ONLY_ENTRY");
	const edited = session.appendMessage(user("STALE_SCOPE", 3));
	const removed = session.appendMessage(user("REMOVED_MESSAGE", 4));
	session.appendMessage(user("Continue with recent observations.", 5));
	for (let i = 0; i < 12; i++) session.appendMessage(receipt(`Recent observation ${i}\n` + "retained source code\n".repeat(60), 6 + i));
	const recent = session.appendMessage(user("STALE_RECENT", 18));
	session.appendMessage(assistant("LATER_VERIFIED_RESULT\n" + "findings\n".repeat(400), { timestamp: 19 }));
	session.appendMessage({ role: "bashExecution", command: "hidden_probe", output: "HIDDEN_PREVIEW", timestamp: 20,
		exitCode: 0, cancelled: false, truncated: false, excludeFromContext: true });
	session.appendContextEdit(edited, { content: "CORRECTED_SCOPE: local changes only." });
	session.appendContextEdit(removed, null);
	session.appendContextEdit(recent, { content: "LATEST_RETAINED_REQUEST" });
	const leaf = session.getLeafId()!;
	session.branch(task);
	session.appendMessage(user("SIBLING_REQUEST", 21));
	session.branch(leaf);
	const input = prepare(session, 2000);
	input.preparation.messagesToSummarize.unshift(user("Inserted by a preparation hook.", 11));
	const before = JSON.stringify(input.branchEntries);
	const result = await f.success(input);
	assert.equal(result.firstKeptEntryId, input.preparation.firstKeptEntryId);
	assert.equal(JSON.stringify(input.branchEntries), before);
	const { source } = f.calls[0];
	assert.ok(source.includes(`[entryId=${edited}]\n[User]: CORRECTED_SCOPE`));
	assert.ok(source.includes(`[entryId=${log}]\n[Tool result]`));
	assert.ok(source.includes(`[entryId=${custom}]\n[Custom]: Extension review evidence.`));
	assert.match(source, /ORIGINAL FAILURE[\s\S]*Error: causal evidence/);
	assert.match(source, /<conversation>\n\[User\]: Inserted by a preparation hook/);
	assert.doesNotMatch(source, /STALE_|REMOVED_|STATE_ONLY|LATER_VERIFIED|LATEST_RETAINED|OLD_SUMMARIZED|HIDDEN_PREVIEW|hidden_probe|SIBLING_REQUEST/);
	assert.match((await f.recall({ entryId: log })).text, /ORIGINAL FAILURE/);
	assert.match((await f.recall({ entryId: edited })).text, /CORRECTED_SCOPE/);
	assert.deepEqual((await f.recall({ query: '"Extension review"', role: "custom" })).details.entries, [custom]);
	assert.equal((await f.recall({ query: '"Extension review"', role: "user" })).details.matches, 0);
	await assert.rejects(f.recall({ entryId: removedCustom }), /not visible/);
});

test("compaction and recall retain visible nested calls and shell provenance and honor replacement receipts", async () => {
	const f = setup();
	const { session } = f;
	const prose = "用户提供的完整需求：" + "资料和边界条件".repeat(600);
	session.appendMessage(user(prose));
	const nested = session.appendMessage({ ...receipt("Done.", 1), toolCallId: "script", toolName: "codemode",
		nestedCalls: { complete: false, calls: [
			{ id: "s/1", name: "read", arguments: { path: "nested-only.ts" }, status: "ok" },
			{ id: "s/2", name: "exec_command", arguments: { cmd: "check_nested" }, status: "error", error: "NestedOnlyError" },
			{ id: "s/3", name: "write", argumentsBytes: 9000, status: "unfinished" },
			{ id: "s/4", name: "edit", arguments: { path: "shared.ts" }, status: "ok" },
		] } });
	const replaced = session.appendMessage({ ...receipt("STALE_RECEIPT", 2), toolName: "codemode",
		nestedCalls: { complete: true, calls: [
			{ id: "c/1", name: "exec_command", arguments: { cmd: "STALE_NESTED" }, status: "ok" },
			{ id: "c/2", name: "write", arguments: { path: "STALE_WRITE.ts" }, status: "ok" },
			{ id: "c/3", name: "read", arguments: { path: "STALE_READ.ts" }, status: "ok" },
			{ id: "c/4", name: "edit", arguments: { path: "shared.ts" }, status: "ok" },
		] } });
	const shell = session.appendMessage({ role: "bashExecution", command: "shell_probe", timestamp: 3, exitCode: 7,
		cancelled: false, truncated: true, fullOutputPath: "artifacts/shell.log",
		output: "BASH START\n" + "line\n".repeat(500) + "Middle shell failure\n" + "line\n".repeat(500) + "BASH END" });
	session.appendMessage({ role: "bashExecution", command: "hidden_shell", output: "HIDDEN_SHELL", timestamp: 4,
		exitCode: 0, cancelled: false, truncated: false, excludeFromContext: true });
	session.appendContextEdit(replaced, { content: "Visible replacement." });
	session.appendMessage(user("Retained turn", 5));
	const before = JSON.stringify(session.getBranch());
	const handoff = await f.success(prepare(session));
	assert.doesNotMatch(handoff.summary, /STALE_/);
	assert.deepEqual(handoff.details.modifiedFiles, ["shared.ts"]);
	assert.deepEqual(handoff.details.readFiles, ["nested-only.ts"]);
	const { source } = f.calls[0];
	for (const text of [prose, "nested-only.ts", "check_nested", "[error]", "NestedOnlyError", "partial record",
		"write(arguments omitted) [unfinished]", "[Bash execution]", "BASH START", "Middle shell failure", "BASH END",
		"Command exited with code 7", "artifacts/shell.log", `[entryId=${replaced}]`, "Visible replacement."]) assert.ok(source.includes(text), text);
	assert.doesNotMatch(source, /hidden_shell|HIDDEN_SHELL|STALE_|Retained turn/);
	assert.deepEqual((await f.recall({ query: "NestedOnlyError", role: "toolResult" })).details.entries, [nested]);
	assert.match((await f.recall({ entryId: nested })).text, /nested-only\.ts/);
	assert.deepEqual((await f.recall({ query: "shell_probe", role: "toolResult" })).details.entries, [shell]);
	assert.match((await f.recall({ entryId: shell })).text, /\[bash execution\]/);
	assert.equal((await f.recall({ query: "shell_probe", role: "user" })).details.matches, 0);
	assert.equal((await f.recall({ query: "hidden_shell STALE_NESTED" })).details.matches, 0);
	assert.equal(JSON.stringify(session.getBranch()), before);
});

test("source pointers prioritize current edit targets, cap anchors and reserve space in the summary", async () => {
	const f = setup({ reply: (call, i) => {
		const budget = Number(call.system.match(/within (\d+) characters/)![1]);
		return assistant(i === 1 ? draft("a".repeat(6900)) : "x".repeat(budget));
	} });
	const archived = Array.from({ length: 100 }, (_, i) => `archive/component-${i}/implementation.ts`);
	const kept = f.session.appendMessage(user("Continue"));
	f.session.appendCompaction("Prior", kept, 100, { modifiedFiles: archived }, true);
	const input = event();
	input.branchEntries = f.session.getBranch();
	input.preparation.fileOps.written.add("active/current.ts");
	input.preparation.fileOps.edited.add("overlong/" + "p".repeat(600));
	const result = await f.success(input);
	assert.equal(result.summary.length, 6000);
	assert.equal(f.calls.length, 2);
	const pointer = result.summary.split("<compaction-source>")[1];
	const anchorLine = pointer.split("\n").find(line => line.startsWith("Historical edit/write targets"))!;
	const paths = anchorLine.match(/"[^"]+"/g)!;
	assert.equal(paths[0], '"active/current.ts"');
	assert.equal(paths.length, 12);
	assert.ok(paths.join(", ").length <= 600);
	assert.match(anchorLine, /and 90 more/);
	assert.doesNotMatch(pointer, /overlong|Transcript:|parentId/);
	assert.equal(result.details.modifiedFiles.length, 102);

	const native = setup();
	const start = native.session.appendMessage(user("Start"));
	native.session.appendCompaction("Native checkpoint", start, 100, { modifiedFiles: archived }, false);
	native.session.appendMessage(assistant("", { content: [
		{ type: "toolCall", name: "write", id: "w", arguments: { path: "active/current.ts" } },
	] }));
	native.session.appendMessage(user("Continue", 1));
	const afterNative = await native.success(prepare(native.session));
	assert.match(afterNative.summary, /targets \(check current state\): "active\/current\.ts", "archive\/component-0/);

	for (const exposure of ["hidden", "absent"] as const) {
		const isolated = setup({ exposure, reply: () => assistant(draft("x".repeat(6001))) });
		const handoff = await isolated.success(input);
		assert.equal(handoff.summary, "x".repeat(6001));
		assert.equal(isolated.calls.length, 1);
	}
});

test("each tool receipt fits 16 KiB with multibyte characters and keeps both ends", async () => {
	for (const long of [false, true]) {
		const f = setup();
		const input = event();
		input.preparation.tokensBefore = long ? 200 : 1_050_000;
		const padding = "🙂汉".repeat(long ? 2600 : 1100);
		const text = "START" + padding + "MIDDLE" + padding + "END";
		input.preparation.messagesToSummarize.push(receipt(text));
		await f.success(input);
		const { source } = f.calls[0];
		assert.equal(source.includes(text), !long);
		assert.equal(source.includes("MIDDLE"), !long);
		assert.match(source, /START[\s\S]*END/);
		assert.doesNotMatch(source, /\uFFFD/);
		assert.ok(Buffer.byteLength(source.slice(source.indexOf("[Tool result]"), source.indexOf("END") + 3)) <= 16 * 1024);
	}
});

function assertInputBudget(call: Call) {
	const bytes = Buffer.byteLength(call.system) + Buffer.byteLength(call.source) + Buffer.byteLength(JSON.stringify(call.payload({})));
	assert.ok(bytes + 1024 <= 240 * 1024, `${bytes} bytes plus message framing`);
	assert.doesNotMatch(call.source, /\uFFFD/);
}

test("write arguments, tool output and schema share the 240 KiB budget and remain recallable in full", async () => {
	const f = setup({ model: { ...active, api: "openai-completions" } });
	const { session } = f;
	const data = "汉🙂".repeat(3500), ids: string[] = [];
	session.appendMessage(user("先查输出，再决定是否修改。"));
	for (let i = 1; i <= 20; i++) {
		ids.push(session.appendMessage(assistant("", { timestamp: i * 2, content: [
			{ type: "text", text: "Checking file " + i },
			{ type: "toolCall", id: String(i), name: "write", arguments: { path: "file-" + i,
				content: `ARG_HEAD_${i}${data}MIDDLE_OF_ARGUMENT${data}ARG_TAIL_${i}` } },
		] })));
		ids.push(session.appendMessage({ ...receipt(`OUTPUT_HEAD_${i}${data}MIDDLE_OF_OUTPUT${data}OUTPUT_TAIL_${i}`, i * 2 + 1), toolName: "write" }));
	}
	session.appendMessage(receipt("Small receipt, verbatim.", 42));
	session.appendMessage(user("KEPT_OUTSIDE_HANDOFF", 43));
	await f.success(prepare(session));
	const [call] = f.calls;
	assertInputBudget(call);
	for (const id of ids) assert.ok(call.source.includes(`[entryId=${id}]`), id);
	for (let i = 1; i <= 20; i++) {
		for (const marker of ["ARG_HEAD_", "ARG_TAIL_", "OUTPUT_HEAD_", "OUTPUT_TAIL_", "Checking file "]) assert.ok(call.source.includes(marker + i));
	}
	assert.match(call.source, /Small receipt, verbatim\./);
	assert.match(call.source, /先查输出/);
	assert.doesNotMatch(call.source, /MIDDLE_OF_|KEPT_OUTSIDE_HANDOFF/);
	assert.match((await f.recall({ entryId: ids[0], offset: data.length - 20 })).text, /MIDDLE_OF_ARGUMENT/);
	assert.match((await f.recall({ entryId: ids[1], offset: data.length - 20 })).text, /MIDDLE_OF_OUTPUT/);
});

test("oversized prose keeps recent turns, short corrections, receipts and complete explicit compaction instructions", async () => {
	const f = setup({ model: { ...active, api: "google-vertex" } });
	const padding = "汉🙂".repeat(22000), recent = "当前进展".repeat(3000);
	const id = f.session.appendMessage(user("U_HEAD" + padding + "U_MIDDLE" + padding + "U_TAIL", 1));
	f.session.appendMessage(user("测试环境也等我确认。", 2));
	f.session.appendMessage(assistant("A_HEAD" + padding + "A_MIDDLE" + padding + "A_TAIL", { timestamp: 3 }));
	f.session.appendMessage(assistant(recent, { timestamp: 4 }));
	f.session.appendMessage(receipt("Short receipt", 5));
	f.session.appendMessage(user("Retained turn", 6));
	const input = prepare(f.session);
	input.customInstructions = "Preserve all conditions: " + "条件🙂".repeat(3000) + " INCLUDING THIS EXCEPTION.";
	await f.success(input);
	const [call] = f.calls;
	assertInputBudget(call);
	for (const text of [id, "U_HEAD", "U_TAIL", "A_HEAD", "A_TAIL", "测试环境也等我确认。", recent, "Short receipt", input.customInstructions]) {
		assert.ok(call.source.includes(text));
	}
	assert.doesNotMatch(call.source, /U_MIDDLE|A_MIDDLE|Retained turn/);
	assert.match((await f.recall({ entryId: id, offset: padding.length })).text, /U_MIDDLE/);
	const single = event();
	const text = "开头" + "汉".repeat(90000) + "结尾";
	single.preparation.messagesToSummarize = [user(text)];
	await f.success(single);
	assert.match(f.calls[1].source, /开头[\s\S]*omitted[\s\S]*结尾/);
	single.customInstructions = text;
	assert.equal(await f.run(single), undefined);
	assert.equal(f.calls.length, 2);
	assert.match(f.notices[0].message, /input budget/);
});

test("tighten once, keep complete handoffs and combine usage including failed rewrites", async () => {
	const first = "Working state ".repeat(600).trim();
	const condition = "Keep exported filenames.";
	const billed: Usage = { ...usage, reasoning: 7, cacheWrite: 2, cacheWrite1h: 1,
		cost: { ...usage.cost, input: 0.002, output: 0.02, total: 0.125, totalFromProvider: true } };
	for (const rewrite of ["shorter", "minor overrun", "longer", "failed"] as const) {
		let expected: string;
		const f = setup({ reply: (call, i) => {
			if (i === 1) return assistant(draft(first, [condition]), { usage: billed });
			const budget = Number(call.system.match(/within (\d+) characters/)![1]);
			expected = first;
			if (rewrite === "shorter") {
				expected = "A complete rewrite.";
			} else if (rewrite === "minor overrun") {
				expected = "x".repeat(budget + 40);
			}
			if (rewrite === "failed") {
				return assistant("", { stopReason: "error", errorMessage: "503 temporarily unavailable", usage: billed });
			}
			const summary = rewrite === "longer" ? first + " even longer" : expected;
			return assistant(summary, { usage: billed });
		} });
		const c = await f.success();
		assert.equal(f.calls.length, 2);
		assert.equal(c.summary.split("\n\n<user-constraints>")[0], expected!);
		assert.ok(c.summary.includes(condition));
		assert.deepEqual(c.details.constraints, [condition]);
		assert.deepEqual(c.usage, { input: 20, output: 20, cacheRead: 0, cacheWrite: 4, cacheWrite1h: 2, reasoning: 14, totalTokens: 40,
			cost: { ...billed.cost, input: 0.004, output: 0.04, total: 0.25 } });
		assert.equal(billed.input, 10);
		assert.equal(billed.cost.total, 0.125);
		assert.deepEqual(f.ledger(), []);
		assert.deepEqual(f.notices, []);
	}
	const near = setup({ exposure: "absent", reply: () => assistant(draft("x".repeat(6900))) });
	assert.equal((await near.success()).summary.length, 6900);
	assert.equal(near.calls.length, 1);
});

test("draft retries back off four times, carry billable attempts, then recover or explain the fallback", async t => {
	const schedule = globalThis.setTimeout;
	const delays: number[] = [];
	t.mock.method(globalThis, "setTimeout", (callback: () => void, ms: number) => {
		delays.push(ms);
		return schedule(callback, 0);
	});
	for (const recovers of [true, false]) {
		delays.length = 0;
		const f = setup({ reply: (_call, i) => recovers && i === 4 ? assistant(draft("Recovered"))
			: assistant("", { stopReason: "error", errorMessage: "fetch failed: socket connection was closed" }) });
		const result = await f.run();
		const count = recovers ? 4 : 5;
		assert.equal(f.calls.length, count);
		assert.deepEqual(delays, [1000, 2000, 4000, 8000].slice(0, count - 1));
		assert.deepEqual(f.notices.slice(0, count - 1).map(n => n.message),
			delays.map((delay, i) => `Compaction retry ${i + 1}/4 in ${delay / 1000}s...`));
		const total = { ...usage, input: count * 10, output: count * 10, totalTokens: count * 20 };
		if (recovers) {
			assert.match(result?.compaction?.summary ?? "", /^Recovered/);
			assert.deepEqual(result?.compaction?.usage, total);
			assert.deepEqual(f.ledger(), []);
			assert.equal(f.notices.length, 3);
		} else {
			assert.equal(result, undefined);
			assert.deepEqual(f.ledger().map(entry => entry.usage), [total]);
			assert.match(f.notices.at(-1)!.message, /socket connection was closed.*falling back/);
		}
	}
});

test("cancellation before, during, or between requests is silent and records only unused usage", async t => {
	const alreadyAborted = setup();
	const input = event();
	input.signal = AbortSignal.abort();
	assert.deepEqual(await alreadyAborted.run(input), { cancel: true });
	assert.deepEqual(alreadyAborted.notices, []);
	assert.deepEqual(alreadyAborted.calls, []);
	assert.deepEqual(alreadyAborted.ledger(), []);

	for (const phase of ["draft", "tighten", "provider abort", "thrown abort"]) {
		const controller = new AbortController();
		input.signal = controller.signal;
		const f = setup({ reply: (_call, i) => {
			if (phase === "tighten" && i === 1) return assistant(draft("b".repeat(8000)));
			if (phase === "provider abort") return assistant("", { stopReason: "aborted" });
			if (phase === "thrown abort") throw new DOMException("Cancelled", "AbortError");
			controller.abort();
			return assistant("", { stopReason: "error", errorMessage: "503 temporarily unavailable" });
		} });
		assert.deepEqual(await f.run(input), { cancel: true });
		assert.deepEqual(f.notices, []);
		assert.equal(f.calls.length, phase === "tighten" ? 2 : 1);
		assert.equal(f.ledger()[0]?.usage.totalTokens ?? 0, phase === "thrown abort" ? 0 : f.calls.length * usage.totalTokens);
	}

	const controller = new AbortController();
	input.signal = controller.signal;
	const schedule = globalThis.setTimeout;
	t.mock.method(globalThis, "setTimeout", (callback: () => void, ms: number) => {
		const timer = schedule(callback, ms);
		queueMicrotask(() => controller.abort());
		return timer;
	});
	const backoff = setup({ reply: () => assistant("", { stopReason: "error", errorMessage: "503 temporarily unavailable" }) });
	assert.deepEqual(await backoff.run(input), { cancel: true });
	assert.equal(backoff.calls.length, 1);
	assert.deepEqual(backoff.notices.map(n => n.message), ["Compaction retry 1/4 in 1s..."]);
	assert.deepEqual(backoff.ledger().map(entry => entry.usage), [usage]);
});

test("unused usage and native fallback costs survive SessionManager.open without entering model context", async () => {
	const session = SessionManager.create(directory, process.env.PI_CODING_AGENT_DIR!);
	const kept = session.appendMessage(user("Initial task"));
	const billed = { ...usage, cost: { ...usage.cost, total: 0.125 } };
	const target = { ...active, provider: "dedicated", id: "ledger-model" };
	await configure({ provider: target.provider, model: target.id });
	const f = setup({ session, catalog: [target], reply: (_call, i) => assistant(i === 1 ? draft("a".repeat(8000)) : i === 2 ? "Rewritten" : draft("Summary"),
		{ usage: billed, stopReason: i === 4 ? "length" : "stop" }) });
	const input = event();
	input.preparation.firstKeptEntryId = kept;
	input.preparation.previousSummary = "Previous\n\n<compaction-source>\nold-session.jsonl\n</compaction-source>";
	const c = await f.success(input);
	save(session, c);
	const next = session.appendMessage(user("Continue", 1));
	input.branchEntries = session.getBranch();
	input.preparation.previousSummary = c.summary;
	input.preparation.firstKeptEntryId = next;
	const second = await f.success(input);
	save(session, second);
	assert.equal(second.summary.match(/<compaction-source>/g)?.length, 1);
	for (const call of f.calls) assert.doesNotMatch(call.source, /old-session|<compaction-source>/);
	assert.deepEqual(f.ledger(), []);
	assert.equal(await f.run(input), undefined);
	assert.equal(f.calls.length, 4);
	const [unused] = f.ledger();
	assert.equal(unused.provider, target.provider);
	assert.equal(unused.model, target.id);
	assert.equal(unused.kind, "compaction");
	assert.equal(unused.note, "Compaction summary was not used");
	assert.deepEqual(unused.usage, billed);
	session.appendCompaction("Native fallback", next, 200, undefined, false, billed);
	const sessionFile = session.getSessionFile()!;
	const restored = SessionManager.open(sessionFile);
	assert.deepEqual(restored.getEntries().filter(e => e.type === "usage"), [unused]);
	const stats = AgentSession.prototype.getSessionStats.call({
		sessionManager: restored, sessionFile, sessionId: restored.getSessionId(), getContextUsage: () => undefined,
	} as AgentSession);
	assert.deepEqual(stats.tokens, { input: 50, output: 50, cacheRead: 0, cacheWrite: 0, total: 100 });
	assert.equal(stats.cost, 0.625);
	const projection = restored.buildSessionProjection();
	assert.deepEqual(projection.entries.find(entry => entry.sourceEntry.id === unused.id)?.messages, []);
	assert.doesNotMatch(JSON.stringify(projection.messages), /Compaction summary was not used/);

	const readOnly = setup({ catalog: [target], reply: () => assistant("not JSON") });
	Object.defineProperty(readOnly.session, "appendUsage", { value: undefined });
	assert.equal(await readOnly.run(), undefined);
	assert.match(readOnly.notices[0].message, /valid JSON/);
});

test("Pi's manual compaction activates recall and a later native handoff preserves saved instructions", async t => {
	const cwd = process.env.PI_CODING_AGENT_DIR!;
	const settingsManager = SettingsManager.inMemory({ cacheWarming: "off", compaction: settings });
	const sessionManager = SessionManager.inMemory(cwd);
	const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
	const model = modelRuntime.getModel("openai", "gpt-6.2-sol")!;
	await modelRuntime.setRuntimeApiKey(model.provider, randomUUID());
	const loader = new DefaultResourceLoader({ cwd, agentDir: cwd, settingsManager, extensionFactories: [compact, sessionRecall],
		noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true });
	await loader.reload();
	assert.deepEqual(loader.getExtensions().errors, []);
	const { session } = await createAgentSession({ cwd, agentDir: cwd, model, modelRuntime, resourceLoader: loader, settingsManager, sessionManager });
	t.after(() => session.dispose());
	await session.bindExtensions({});
	assert.ok(!session.getActiveToolNames().includes("session_recall"));
	const reply = (text: string) => {
		const stream = createAssistantMessageEventStream();
		stream.push({ type: "done", reason: "stop", message: assistant(text) });
		return stream;
	};
	const lean = t.mock.method(modelRuntime, "streamSimple", () => reply(draft("Tests pending.", ["Keep the logs."])));
	sessionManager.appendMessage(user("Keep the logs."));
	sessionManager.appendMessage(user("Check the tests.", 1));
	const first = await session.compact();
	assert.ok(first.summary.includes("<user-constraints>"));
	assert.ok(session.getActiveToolNames().includes("session_recall"));
	await configure({ enabled: false });
	session.agent.streamFunction = () => reply("Native handoff.");
	sessionManager.appendMessage(user("Continue testing.", 2));
	assert.match((await session.compact()).summary, /Native handoff\./);
	assert.equal(lean.mock.callCount(), 1);
	assert.deepEqual(sessionManager.getBranch().filter(entry => entry.type === "compaction").map(entry => !!entry.fromHook), [true, false]);
	const tool = session.getToolDefinition("session_recall")!;
	const instructions = await tool.execute("recall", { constraints: true }, undefined, undefined, { sessionManager } as never);
	assert.match(contentText(instructions.content), /Keep the logs\./);
});

test("Google merges its JSON schema into config and other APIs can return fenced JSON", async () => {
	await configure({ serviceTier: "priority", openRouterRouting: { zdr: true } });
	for (const api of ["google-interactions", "google-generative-ai", "google-vertex", "anthropic-messages", "bedrock-converse-stream", "pi-messages"] as const) {
		const model = { ...active, api, reasoning: false };
		const f = setup({ model, reply: () => assistant("```json\n" + draft(" Handoff ", ["Keep the originals"]) + "\n```") });
		const result = await f.success();
		assert.ok(result.summary.startsWith("Handoff\n\n<user-constraints>"));
		assert.deepEqual(result.details.constraints, ["Keep the originals"]);
		const [call] = f.calls;
		assert.ok(!("reasoning" in call.options));
		assert.match(call.system, /Return only valid JSON with keys summary, remember, and forget/);
		const base = { config: { temperature: 0 }, fixture: true };
		if (api === "google-interactions") {
			assert.deepEqual(call.payload(base), { ...base, response_format: { type: "text", mime_type: "application/json", schema }, service_tier: "priority" });
			assert.equal(call.payload({ service_tier: "standard" }).service_tier, "standard");
		} else if (api === "google-generative-ai" || api === "google-vertex") {
			assert.deepEqual(call.payload(base), { ...base, config: { temperature: 0, responseMimeType: "application/json", responseJsonSchema: schema } });
		} else {
			assert.equal(call.payload(base), base);
		}
	}

	// google-ai-ultra uses Pi's :createPerUserQuota subscription endpoint, so service_tier must not be injected.
	const ultraModel = { ...active, provider: "google-ai-ultra", id: "gemini-4-neon", api: "google-interactions" as const, reasoning: true };
	const ultra = setup({ model: ultraModel, reply: () => assistant(draft("Ultra handoff")) });
	const ultraResult = await ultra.success();
	assert.match(ultraResult.summary, /^Ultra handoff/);
	assert.equal(ultra.calls[0].options.samplingParams, undefined);
	assert.deepEqual(ultra.calls[0].payload({ model: "gemini-4-neon", store: false }), {
		model: "gemini-4-neon",
		store: false,
		response_format: { type: "text", mime_type: "application/json", schema },
	});
});

test("ModelRuntime sends Interactions structured output on the draft and preserves the tier on its plain-text rewrite", async t => {
	const dir = process.env.PI_CODING_AGENT_DIR!;
	const id = "gemini-4-hydrogen", baseUrl = "https://regional.example/v1beta";
	await configure({ provider: "google", model: id, serviceTier: "flex" });
	const modelsPath = join(dir, "models.json");
	await writeFile(modelsPath, JSON.stringify({ providers: { google: { baseUrl, headers: { "x-route": "handoff" } } } }));
	const credentials = new InMemoryCredentialStore();
	await credentials.modify("google", async () => ({ type: "api_key", key: "offline" }));
	const runtime = await ModelRuntime.create({ credentials, modelsPath, modelsStore: new InMemoryModelsStore(), refreshOnCreate: false });
	await google({ registerProvider: (provider: Provider) => runtime.registerNativeProvider(provider), on() {} } as unknown as ExtensionAPI);
	const f = setup({ registry: new ModelRegistry(runtime) });
	const requests: any[] = [];
	t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init);
		assert.equal(request.url, baseUrl + "/interactions");
		assert.equal(request.headers.get("x-goog-api-key"), "offline");
		assert.equal(request.headers.get("x-route"), "handoff");
		requests.push(await request.json());
		const text = requests.length === 1 ? draft("a".repeat(7800)) : "Final handoff";
		const event = { event_type: "interaction.completed", interaction: { id: "handoff", status: "completed",
			steps: [{ type: "model_output", content: [{ type: "text", text }] }], usage: { total_input_tokens: 12, total_output_tokens: 4 } } };
		return new Response("data: " + JSON.stringify(event) + "\n\n", { headers: { "content-type": "text/event-stream" } });
	});
	const result = await f.success();
	assert.match(result.summary, /^Final handoff/);
	assert.equal(result.usage.totalTokens, 32);
	assert.deepEqual(requests.map(r => r.generation_config.thinking_level), ["medium", "low"]);
	assert.ok(requests.every(r => r.model === id && r.service_tier === "flex" && r.system_instruction && !r.previous_interaction_id));
	assert.deepEqual(requests[0].response_format, { type: "text", mime_type: "application/json", schema });
	assert.equal(requests[1].response_format, undefined);
	assert.deepEqual(f.notices, []);

	// Custom Gemini 4 Neon in models.json without thinkingLevelMap preserves xhigh on the draft and clamps tighten/minimal to low.
	const customId = "gemini-4-neon-custom";
	await writeFile(modelsPath, JSON.stringify({ providers: { google: { baseUrl, headers: { "x-route": "handoff" }, models: [{ id: customId, reasoning: true }] } } }));
	const customRuntime = await ModelRuntime.create({ credentials, modelsPath, modelsStore: new InMemoryModelsStore(), refreshOnCreate: false });
	await google({ registerProvider: (provider: Provider) => customRuntime.registerNativeProvider(provider), on() {} } as unknown as ExtensionAPI);
	for (const [configured, expectedDraft, expectedSummaries] of [["xhigh", "xhigh", "auto"], ["minimal", "low", "auto"], ["off", "low", "none"]] as const) {
		requests.length = 0;
		await configure({ provider: "google", model: customId, thinking: configured });
		const cf = setup({ registry: new ModelRegistry(customRuntime) });
		await cf.success();
		assert.deepEqual(requests.map(r => r.generation_config.thinking_level), [expectedDraft, "low"]);
		assert.deepEqual(requests.map(r => r.generation_config.thinking_summaries), [expectedSummaries, "auto"]);
	}
});

test("bound AgentSession records unused compaction usage through pi.appendUsage and emits entry_appended", async t => {
	const cwd = process.env.PI_CODING_AGENT_DIR!;
	const settingsManager = SettingsManager.inMemory({ cacheWarming: "off", compaction: settings });
	const sessionManager = SessionManager.inMemory(cwd);
	const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
	const model = modelRuntime.getModel("openai", "gpt-6.2-sol")!;
	await modelRuntime.setRuntimeApiKey(model.provider, randomUUID());
	const loader = new DefaultResourceLoader({ cwd, agentDir: cwd, settingsManager, extensionFactories: [compact],
		noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true });
	await loader.reload();
	assert.deepEqual(loader.getExtensions().errors, []);
	const { session } = await createAgentSession({ cwd, agentDir: cwd, model, modelRuntime, resourceLoader: loader, settingsManager, sessionManager });
	t.after(() => session.dispose());
	await session.bindExtensions({});
	const appended: unknown[] = [];
	session.subscribe(event => {
		if (event.type === "entry_appended") appended.push(event.entry);
	});
	const billed = { ...usage, cost: { ...usage.cost, total: 0.25 } };
	t.mock.method(modelRuntime, "streamSimple", () => {
		const stream = createAssistantMessageEventStream();
		stream.push({ type: "done", reason: "stop", message: assistant("not JSON", { model: model.id, provider: model.provider, usage: billed }) });
		return stream;
	});
	session.agent.streamFunction = () => {
		const stream = createAssistantMessageEventStream();
		stream.push({ type: "done", reason: "stop", message: assistant("Native fallback.", { model: model.id, provider: model.provider, usage }) });
		return stream;
	};
	sessionManager.appendMessage(user("Initial work."));
	sessionManager.appendMessage(user("More work.", 1));
	const fallbackResult = await session.compact();
	assert.match(fallbackResult.summary, /Native fallback\./);
	const usageEntries = appended.filter((entry: any) => entry?.type === "usage") as Array<{ kind: string; provider: string; model: string; note?: string; usage: Usage }>;
	assert.equal(usageEntries.length, 1);
	assert.equal(usageEntries[0].kind, "compaction");
	assert.equal(usageEntries[0].provider, model.provider);
	assert.equal(usageEntries[0].model, model.id);
	assert.equal(usageEntries[0].note, "Compaction summary was not used");
	assert.deepEqual(usageEntries[0].usage, billed);
	assert.equal(session.getSessionStats().cost, 0.25);

	// If pi.appendUsage throws and sessionManager has no fallback writer, compact warns without masking fallback.
	const warnings: string[] = [];
	const warnMock = t.mock.method(console, "warn", (msg: unknown) => warnings.push(String(msg)));
	let throwingHandler!: ExtensionHandler<SessionBeforeCompactEvent, SessionBeforeCompactResult>;
	compact({
		on(_name: string, fn: typeof throwingHandler) { throwingHandler = fn; },
		getAllTools: () => [],
		appendUsage() { throw new Error("ledger write disk full"); },
	} as unknown as ExtensionAPI);
	const roSession = SessionManager.inMemory(cwd);
	Object.defineProperty(roSession, "appendUsage", { value: undefined });
	const fallbackOut = await throwingHandler(event(), {
		hasUI: true,
		model: active,
		sessionManager: roSession,
		ui: { notify() {} },
		modelRegistry: {
			find: () => active,
			streamSimple: () => ({ result: async () => assistant("not JSON", { usage: billed }) }),
		},
	} as unknown as ExtensionContext);
	warnMock.mock.restore();
	assert.equal(fallbackOut, undefined);
	assert.ok(warnings.some(w => w.includes("ledger write disk full")));
});
