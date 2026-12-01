import assert from "node:assert/strict";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { beforeEach, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
	cleanupSessionResources, InMemoryCredentialStore, InMemoryModelsStore, isContextOverflow, normalizeContext,
	type Api, type AssistantMessage, type AssistantMessageEvent, type AssistantMessageEventStream, type Context,
	type FetchFunction, type GoogleOptions, type Message, type Model, type Provider, type SimpleStreamOptions, type Tool,
} from "@earendil-works/pi-ai";
import { getApiProvider, getModel, getModels } from "@earendil-works/pi-ai/compat";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";
import { Type } from "typebox";
import { clearGoogleInteractionState, GOOGLE_INTERACTIONS_API, stream, streamSimple, type GoogleInteractionsOptions } from "../src/google-interactions-api.ts";
import google, { toInteractionsModel } from "../src/google.ts";
import toolSearch from "../src/tool-search.ts";

beforeEach(t => {
	clearGoogleInteractionState();
	assert.ok("mock" in t);
	t.mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected network request in offline Google test"); });
});

async function tempDir(t: TestContext): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "pi-prime-interactions-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

const model = toInteractionsModel(getModel("google", "gemini-4-hydrogen"));
function catalog(id: string): Model<Api> {
	const found = getModels("google").find(model => model.id === id);
	assert.ok(found, id);
	return toInteractionsModel(found);
}
const user = (content: string): Message => ({ role: "user", content, timestamp: 0 });
const context = (...messages: Message[]) => normalizeContext({ messages });
const hello = context(user("hello"));
const text = (text: string) => ({ type: "text" as const, text });
const image = { type: "image" as const, mimeType: "image/png", data: "aW1hZ2U=" };
const wireImage = { type: "image", mime_type: image.mimeType, data: image.data };
const input = (value: string) => ({ type: "user_input", content: [text(value)] });
const output = (value: string) => ({ type: "model_output", content: [text(value)] });
const call = (id: string, name: string, args = {}) => ({ type: "function_call", id, name, arguments: args });
const toolCall = (id: string, name = "read") => ({ type: "toolCall" as const, id, name, arguments: {} });
const receipt = (id: string, content: (typeof image | ReturnType<typeof text>)[], isError = false): Message =>
	({ role: "toolResult", toolName: "read", toolCallId: id, content, isError, timestamp: 0 });
const assistant = (content: AssistantMessage["content"], overrides: Partial<AssistantMessage> = {}): AssistantMessage => ({
	role: "assistant", api: model.api, model: model.id, provider: "google", content, stopReason: "stop", timestamp: 0,
	usage: { input: 0, output: 0, totalTokens: 0, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 } }, ...overrides,
});
const tool: Tool = { name: "read", description: "Read an item", parameters: { type: "object", properties: { id: { type: "string" } } } };
const start = (index: number, step: object) => ({ event_type: "step.start", index, step });
const delta = (index: number, delta: object, extra = {}) => ({ event_type: "step.delta", index, delta, ...extra });
const stop = (index: number, extra = {}) => ({ event_type: "step.stop", index, ...extra });
const created = (id: string, usage?: object) => ({ event_type: "interaction.created", interaction: { id, usage } });
const completed = (id: string, steps: object[] = [], status = "completed", usage?: object) =>
	({ event_type: "interaction.completed", interaction: { id, steps, status, usage } });
function sse(...events: object[]): Response {
	return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n",
		{ headers: { "content-type": "text/event-stream", "x-test-response": "ok" } });
}
const reply = (id = "reply") => sse(completed(id, [output("OK")]));

type Captured = { url: string; headers: Headers; body: any; method: string };
function transport(respond: (body: any, attempt: number) => Response | Promise<Response> = () => reply()) {
	const requests: Captured[] = [];
	const fetch: FetchFunction = async (url, init) => {
		const request = new Request(url, init);
		const body = await request.json();
		requests.push({ url: request.url, headers: request.headers, body, method: request.method });
		return respond(body, requests.length);
	};
	return { requests, fetch };
}

function gate() {
	let resolve!: () => void;
	const promise = new Promise<void>(done => { resolve = done; });
	return { promise, resolve };
}

async function payload(messages: Context, target = model, options: GoogleInteractionsOptions = {}) {
	const mock = transport();
	const result = await stream(target, normalizeContext(messages), { apiKey: "offline", fetch: mock.fetch, ...options }).result();
	assert.equal(result.stopReason, "stop", result.errorMessage);
	return mock.requests[0].body;
}

async function collect(stream: AssistantMessageEventStream) {
	const events: AssistantMessageEvent[] = [];
	for await (const event of stream) events.push(structuredClone(event));
	return { events, types: events.map(event => event.type), result: await stream.result() };
}

async function register(registration: typeof google = google): Promise<Provider> {
	let provider!: Provider;
	await registration({ registerProvider: (value: Provider) => { provider = value; } } as ExtensionAPI);
	return provider;
}

test("bundled Pi loads both Google modules with only the public virtual SDK", async t => {
	const dir = await tempDir(t);
	for (const name of ["google.ts", "google-interactions-api.ts"]) await copyFile(new URL("../src/" + name, import.meta.url), join(dir, name));
	const entry = join(dir, "google.ts");
	const jiti = createJiti(entry, { tryNative: false, moduleCache: false, virtualModules: {
		"@earendil-works/pi-ai": await import("@earendil-works/pi-ai"),
		"@earendil-works/pi-ai/compat": await import("@earendil-works/pi-ai/compat"),
		"@earendil-works/pi-coding-agent": await import("@earendil-works/pi-coding-agent"),
	} });
	const provider = await register(await jiti.import<typeof google>(entry, { default: true }));
	assert.equal(provider.id, "google");
	assert.equal(provider.baseUrl, model.baseUrl);
	assert.ok(provider.auth.apiKey);
	assert.deepEqual(provider.getModels().map(m => m.id), getModels("google").map(m => m.id));
	assert.ok(provider.getModels().every(m => m.api === GOOGLE_INTERACTIONS_API));
	const mock = transport();
	assert.equal((await provider.streamSimple(model, hello, { apiKey: "offline", fetch: mock.fetch }).result()).stopReason, "stop");
	const registered = getApiProvider(GOOGLE_INTERACTIONS_API);
	assert.ok(registered);
	await register();
	assert.equal(getApiProvider(GOOGLE_INTERACTIONS_API), registered);
	assert.equal((await registered.stream(model, hello, { apiKey: "offline", fetch: mock.fetch }).result()).responseId, "reply");
	assert.equal(mock.requests.length, 2);
	for (const m of [{ ...model, type: "image" as const, output: ["image" as const], api: "google-generative-ai" },
		{ ...model, compat: undefined, type: "classifier" as const, api: "google-generative-ai" }, { ...model, api: "google-vertex" }]) {
		assert.equal(toInteractionsModel(m), m);
	}
});

test("ModelRuntime composes user models and overrides; explicit legacy models use Pi's generateContent transport", async t => {
	const dir = await tempDir(t);
	const modelsPath = join(dir, "models.json"), baseUrl = "https://regional.example/v1beta";
	await writeFile(modelsPath, JSON.stringify({ providers: { google: { baseUrl, headers: { "X-Route": "regional" },
		modelOverrides: { [model.id]: { name: "Regional Gemini", maxTokens: 3456, headers: { "X-Entry": "catalog" } } },
		models: [{ id: "custom" }, { id: "explicit", api: GOOGLE_INTERACTIONS_API }, { id: "legacy", api: "google-generative-ai" }] } } }));
	const credentials = new InMemoryCredentialStore();
	await credentials.modify("google", async () => ({ type: "api_key", key: "offline" }));
	const runtime = await ModelRuntime.create({ credentials, modelsPath, modelsStore: new InMemoryModelsStore(), refreshOnCreate: false });
	const provider = await register();
	runtime.registerNativeProvider(provider);
	const configured = runtime.getModel("google", model.id)!;
	assert.equal(configured.api, GOOGLE_INTERACTIONS_API);
	assert.equal(configured.name, "Regional Gemini");
	assert.equal(configured.maxTokens, 3456);
	const mock = transport();
	for (const id of [model.id, "custom", "explicit"]) {
		const target = runtime.getModel("google", id)!;
		assert.equal(target.api, GOOGLE_INTERACTIONS_API);
		assert.equal((await runtime.stream(target, hello, { fetch: mock.fetch }).result()).stopReason, "stop");
	}
	assert.deepEqual(mock.requests.map(r => r.body.model), [model.id, "custom", "explicit"]);
	for (const r of mock.requests) {
		assert.equal(r.headers.get("x-goog-api-key"), "offline");
		assert.equal(r.headers.get("x-route"), "regional");
		assert.equal(r.url, baseUrl + "/interactions");
	}
	assert.equal(mock.requests[0].headers.get("x-entry"), "catalog");
	const legacy = runtime.getModel("google", "legacy")!;
	assert.equal(legacy.api, "google-generative-ai");
	const old = transport(() => new Response('data: {"responseId":"legacy-id","candidates":[{"content":{"parts":[{"text":"legacy reply"}]},"finishReason":"STOP"}]}\n\n',
		{ headers: { "content-type": "text/event-stream" } }));
	for (const result of [runtime.streamSimple(legacy, hello, { fetch: old.fetch }),
		provider.stream(legacy, hello, { apiKey: "offline", fetch: old.fetch }), provider.streamSimple(legacy, hello, { apiKey: "offline", fetch: old.fetch })]) {
		assert.equal((await result.result()).responseId, "legacy-id");
	}
	assert.ok(old.requests.every(r => r.url.includes(":streamGenerateContent") && r.body.contents));
});

test("a refreshed Google catalog keeps image and classifier entries alongside migrated chat models", async () => {
	const base = getModel("google", "gemini-2.5-flash");
	const chat = { ...base, id: "catalog-only" };
	const picture = { ...chat, type: "image" as const, output: ["image" as const] };
	const classifier = { ...chat, type: "classifier" as const, compat: undefined, api: "custom-classifier" };
	const provider = await register();
	await provider.refreshModels!({ allowNetwork: false, signal: new AbortController().signal,
		stored: { models: [chat, picture, classifier], lastModified: Date.UTC(2100, 0), checkedAt: 1 },
		publish: async ({ update }) => { update?.(); return true; } });
	const matches = provider.getAllModels!().filter(m => m.id === chat.id);
	assert.deepEqual(matches, [{ ...chat, api: GOOGLE_INTERACTIONS_API }, picture, classifier]);
	assert.deepEqual(provider.getModels().filter(m => m.id === chat.id), [matches[0]]);
});

test("endpoint, identity and case-insensitive header precedence include header-only authentication and null deletion", async () => {
	const urls = [
		["", "https://generativelanguage.googleapis.com/v1beta/interactions"],
		["https://generativelanguage.googleapis.com", "https://generativelanguage.googleapis.com/v1beta/interactions"],
		["https://generativelanguage.googleapis.com/v1/", "https://generativelanguage.googleapis.com/v1/interactions"],
		["https://proxy.example/", "https://proxy.example/interactions"],
		["https://proxy.example/ai/v1beta///?region=eu", "https://proxy.example/ai/v1beta/interactions?region=eu"],
	];
	for (const [baseUrl, expected] of urls) {
		const mock = transport();
		const result = await stream({ ...model, baseUrl, headers: { "X-Goog-Api-Key": "model-key", "X-Route": "default" } }, hello, {
			identity: { userAgent: { custom: "test-app" } }, apiKey: "option-key", fetch: mock.fetch,
			headers: { "x-GOOG-api-KEY": null, Authorization: "Bearer test", "x-route": "request" },
		}).result();
		assert.equal(result.stopReason, "stop", result.errorMessage);
		const [{ method, url, headers, body }] = mock.requests;
		assert.equal(method, "POST");
		assert.equal(url, expected);
		assert.equal(body.stream, true);
		assert.equal(headers.get("content-type"), "application/json");
		assert.equal(headers.get("accept"), "text/event-stream");
		assert.equal(headers.get("user-agent"), "test-app");
		assert.equal(headers.get("x-route"), "request");
		assert.equal(headers.get("authorization"), "Bearer test");
		assert.equal(headers.has("x-goog-api-key"), false);
	}
	const mock = transport();
	for (const headers of [{ "X-Goog-Api-Key": "header" }, { Authorization: "Bearer header" }] as Record<string, string>[]) {
		assert.equal((await streamSimple({ ...model, headers }, hello, { fetch: mock.fetch }).result()).stopReason, "stop");
	}
	await stream({ ...model, headers: { "X-Goog-Api-Key": "model" } }, hello, { apiKey: "other", fetch: mock.fetch, headers: { "User-Agent": null } }).result();
	assert.equal(mock.requests.at(-1)!.headers.get("x-goog-api-key"), "model");
	assert.equal(mock.requests.at(-1)!.headers.has("user-agent"), false);
	const bad = { fetch: mock.fetch, headers: { authorization: "  ", "x-goog-api-key": null } };
	assert.throws(() => streamSimple(model, hello, bad), /No API key for provider: google/);
	const failed = await collect(stream(model, hello, bad));
	assert.deepEqual(failed.types, ["error"]);
	assert.equal(failed.result.errorMessage, "No API key for provider: google");
	assert.equal(mock.requests.length, 3);
});

test("wire steps retain only signed same-model thoughts, coalesce text, normalize cross-model calls and synthesize missing results", async () => {
	const thought = (thinking: string, thinkingSignature?: string) => ({ type: "thinking" as const, thinking, thinkingSignature });
	const long = "a".repeat(128);
	const foreign = [long + "|x", long + "/x", "valid-call"];
	const messages: Message[] = [
		{ role: "system", content: "First\uD800", timestamp: 0 },
		{ role: "user", content: [text("user🙂"), image], timestamp: 1 },
		{ role: "system", content: "Second", timestamp: 2 },
		assistant([thought("summary", "YWJj"), thought("", "eA=="), thought("url-safe", "AY89a18tFAnVDb0ig_7rIyoV"), thought("unsigned"), thought("bad", "no*="),
			{ ...text("a"), textSignature: "YWJj" }, text("b"), { ...toolCall("local"), thoughtSignature: "YWJj" }, text("after")]),
		receipt("local", [text("one"), image, text("two")], true),
		assistant([thought("other API", "YWJj")], { api: "google-generative-ai" }),
		assistant([thought("other model", "YWJj")], { model: "another-model" }),
		assistant([thought("other provider", "YWJj"), ...foreign.map(id => toolCall(id))], { provider: "other" }),
		receipt(foreign[1], []),
		user("next"), assistant([text("discard"), toolCall("partial")], { stopReason: "aborted" }),
		assistant([text("discard error")], { stopReason: "error" }), assistant([toolCall("orphan")]),
	];
	const body = await payload({ messages });
	assert.equal(body.system_instruction, "First\n\nSecond");
	const ids = body.input.slice(8, 11).map((step: any) => step.id);
	assert.equal(new Set(ids).size, 3);
	for (const id of ids) assert.match(id, /^[a-zA-Z0-9_-]{1,64}$/);
	const missing = (id: string) => ({ type: "function_result", call_id: id, name: "read", is_error: true, result: [text("No result provided")] });
	assert.deepEqual(body.input, [
		{ type: "user_input", content: [text("user🙂"), wireImage] }, { type: "thought", signature: "YWJj", summary: [text("summary")] },
		{ type: "thought", signature: "eA==" }, { type: "thought", signature: "AY89a18tFAnVDb0ig_7rIyoV", summary: [text("url-safe")] },
		{ type: "model_output", content: [text("a"), text("b")] }, call("local", "read"), output("after"),
		{ type: "function_result", call_id: "local", name: "read", is_error: true, result: [text("one\ntwo"), wireImage] },
		...ids.map((id: string) => call(id, "read")), { type: "function_result", call_id: ids[1], name: "read", result: [text("")] },
		missing(ids[0]), missing("valid-call"), input("next"), call("orphan", "read"), missing("orphan"),
	]);
	assert.deepEqual((await payload({ messages })).input, body.input);
});

test("null content, non-vision placeholders and deferred sibling tool images follow the target model", async () => {
	const messages: Message[] = [{ role: "user", content: [image, image], timestamp: 0 }, assistant([toolCall("a"), toolCall("b")]),
		receipt("a", [image, image]), receipt("b", [text("caption"), image]), user("go")];
	const body = await payload({ messages }, { ...model, input: ["text"] });
	assert.deepEqual(body.input[0], input("(image omitted: model does not support images)"));
	assert.deepEqual(body.input[3].result, [text("(tool image omitted: model does not support images)")]);
	assert.deepEqual(body.input[4].result, [text("caption\n(tool image omitted: model does not support images)")]);
	for (const id of ["gemini-3-flash-preview", "gemma-4-31b-it", "gemini-2.5-flash"]) {
		const { input: steps } = await payload({ messages }, { ...catalog(id), input: ["text", "image"] });
		if (id.startsWith("gemini-2")) {
			assert.deepEqual(steps.slice(3), [
				{ type: "function_result", name: "read", call_id: "a", result: [text("(see attached image)")] },
				{ type: "function_result", name: "read", call_id: "b", result: [text("caption")] },
				{ type: "user_input", content: [text("Tool result image:"), wireImage, wireImage, wireImage] }, input("go"),
			]);
		} else {
			assert.deepEqual(steps[3].result, [wireImage, wireImage]);
			assert.deepEqual(steps[4].result, [text("caption"), wireImage]);
			assert.equal(steps.length, 6);
		}
	}
	const empty = await payload({ messages: [{ role: "system", content: null }, { role: "user" }, assistant([]),
		{ role: "toolResult", toolName: "old", toolCallId: "legacy", content: null }] as Message[] });
	assert.deepEqual(empty.input, [{ type: "function_result", call_id: "legacy", name: "old", result: [text("")] }]);
});

test("strict schemas respect Pi's subset, literal data, property order, preferences and tool choice precedence", async () => {
	const properties = { z: { type: "number", const: 4 }, const: { type: "string", const: "yes" },
		properties: { type: "object", properties: { nested: { type: "integer" } } },
		union: { anyOf: [{ type: "boolean" }, { type: "null" }] }, data: { type: "string", examples: [{ const: "literal" }] } };
	const strict: Tool = { ...tool, constrainedSampling: { type: "json_schema", strict: "require" }, parameters: { type: "object", properties, required: ["z"] } };
	const tools = [strict, { ...tool, name: "second" }];
	const body = await payload({ messages: [], tools });
	assert.deepEqual(body.tools.map((t: any) => t.name), ["read", "second"]);
	const p = body.tools[0].parameters;
	assert.deepEqual(Object.keys(p.properties), Object.keys(properties));
	assert.deepEqual(p.required, Object.keys(properties));
	assert.equal(p.additionalProperties, false);
	assert.deepEqual(p.properties.z, { type: "number", enum: [4] });
	assert.deepEqual(p.properties.const, { anyOf: [{ type: "string", enum: ["yes"] }, { type: "null" }] });
	assert.deepEqual(p.properties.properties.anyOf[0], { type: "object", properties: { nested: { anyOf: [{ type: "integer" }, { type: "null" }] } },
		required: ["nested"], additionalProperties: false });
	assert.deepEqual(p.properties.union, properties.union);
	assert.deepEqual(p.properties.data.anyOf[0].examples, [{ const: "literal" }]);
	assert.deepEqual(Object.keys(body.tools[0]), ["type", "name", "description", "parameters"]);
	assert.equal(body.generation_config.tool_choice, "validated");
	assert.equal(properties.z.const, 4);
	for (const choice of ["auto", "any", "none"] as const) {
		assert.equal((await payload({ messages: [], tools }, model, { toolChoice: choice })).generation_config.tool_choice, choice === "auto" ? "validated" : choice);
		assert.equal((await payload({ messages: [], tools: [tool] }, model, { toolChoice: choice })).generation_config.tool_choice, choice);
		assert.equal((await payload({ messages: [] }, model, { toolChoice: choice })).generation_config, undefined);
	}
	assert.equal((await payload({ messages: [], tools: [tool] })).generation_config, undefined);
	for (const parameters of [{ type: "object", $ref: "#/definitions/x" }, { type: "object", properties: { a: { oneOf: [] } } },
		{ type: "object", required: ["missing"] }, { type: "object", additionalProperties: true },
		{ type: "object", properties: { a: { anyOf: [{ type: "array" }] } } }, { type: "array", items: [{}] }]) {
		const prefer: Tool = { ...strict, parameters, constrainedSampling: { type: "json_schema", strict: "prefer" } };
		const body = await payload({ messages: [], tools: [prefer] });
		assert.deepEqual(body.tools[0].parameters, parameters);
		assert.equal(body.generation_config, undefined);
		const failed = await stream(model, normalizeContext({ messages: [], tools: [{ ...strict, parameters }] }), { apiKey: "offline" }).result();
		assert.match(failed.errorMessage!, /Tool "read" requires JSON-schema constrained sampling/);
	}
	const old = catalog("gemini-2.5-pro");
	const ctx = normalizeContext({ messages: [], tools: [strict] });
	assert.match((await stream(old, ctx, { apiKey: "offline" }).result()).errorMessage!, /strict tools are unsupported/);
	assert.equal((await payload(ctx, { ...old, compat: { supportsStrictMode: true } })).generation_config.tool_choice, "validated");
});

test("thinking levels, legacy GoogleOptions, service tiers and agent payloads use the GA wire fields", async () => {
	const cases: [string, SimpleStreamOptions["reasoning"], string | undefined][] = [
		["gemini-4-hydrogen", "max", "xhigh"], ["gemini-4-hydrogen", undefined, "low"], ["gemini-4-carbon", "xhigh", "high"],
		["gemini-3-flash-preview", undefined, "minimal"], ["gemini-3.1-pro-preview", "minimal", "low"],
		["gemini-3.1-flash-lite", "low", "low"], ["gemma-4-31b-it", undefined, "minimal"], ["gemma-4-31b-it", "medium", "high"],
		["gemini-2.5-pro", undefined, undefined], ["gemini-2.5-pro", "minimal", "low"], ["gemini-2.5-pro", "low", "low"],
		["gemini-2.5-pro", "medium", "medium"], ["gemini-2.5-flash", "xhigh", "high"], ["gemini-2.5-flash", "max", "high"],
	];
	for (const [id, reasoning, expected] of cases) {
		const mock = transport();
		await streamSimple(catalog(id), hello, { apiKey: "offline", fetch: mock.fetch, reasoning, temperature: 0, maxTokens: 1024,
			samplingParams: { service_tier: "flex" } }).result();
		const body = mock.requests[0].body;
		assert.deepEqual(body.generation_config, { temperature: 0, max_output_tokens: 1024, thinking_summaries: reasoning ? "auto" : "none",
			...(expected && { thinking_level: expected }) }, id);
		assert.equal(body.service_tier, "flex");
	}
	const old = catalog("gemini-2.5-flash");
	// Stored settings and untyped callers can explicitly supply Pi's "off" level.
	const off = transport();
	await streamSimple(old, hello, { apiKey: "offline", fetch: off.fetch, reasoning: "off" } as unknown as SimpleStreamOptions).result();
	assert.deepEqual(off.requests[0].body.generation_config, { max_output_tokens: old.maxTokens, thinking_summaries: "none" });
	for (const [thinking, expected] of [
		[{ enabled: true, level: "HIGH" }, "high"], [{ enabled: true, budgetTokens: 128 }, "low"],
		[{ enabled: true, budgetTokens: 2048 }, "low"], [{ enabled: true, budgetTokens: 8192 }, "medium"],
		[{ enabled: true, budgetTokens: 24576 }, "high"], [{ enabled: false }, undefined],
	] as const) {
		const options = { thinking } satisfies GoogleOptions;
		const body = await payload({ messages: [] }, old, { ...options, thinkingSummaries: "none", serviceTier: "priority", samplingParams: { service_tier: "flex" } });
		assert.equal(body.generation_config.thinking_level, expected);
		assert.equal(body.generation_config.thinking_summaries, "none");
		assert.equal(body.service_tier, "priority");
	}
	const legacy: GoogleOptions = { thinking: { enabled: true, level: "THINKING_LEVEL_UNSPECIFIED", budgetTokens: 2048 } };
	const legacyMock = transport();
	await stream(old, hello, { ...legacy, apiKey: "offline", fetch: legacyMock.fetch }).result();
	assert.equal(legacyMock.requests[0].body.generation_config.thinking_level, "low");
	for (const id of ["deep-research-preview-04-2026", "Antigravity-custom"]) {
		const body = await payload({ systemPrompt: "research", messages: [user("topic")], tools: [tool] }, { ...model, id },
			{ serviceTier: "deferred", store: false, thinkingSummaries: "none", maxTokens: 42 });
		assert.deepEqual(body, { agent: id, input: [input("topic")], stream: true, background: true, store: true, system_instruction: "research",
			agent_config: { type: "deep-research", thinking_summaries: "none" }, service_tier: "deferred", tools: [{ type: "function", ...tool }] });
	}
});

test("SSE frames span CR, LF, CRLF and UTF-8 boundaries; initial content and parallel argument deltas have paired Pi events", async () => {
	const usage = { total_input_tokens: 40, total_cached_tokens: 10, total_output_tokens: 6, total_thought_tokens: 4, total_tokens: 55 };
	const fixture = [
		created("initial", { total_input_tokens: 3 }), start(-1, output("bad index")), start(0.5, output("bad index")),
		start(4, { type: "thought", summary: [text("think")], signature: "YQ==" }),
		delta(4, { type: "thought_summary", content: text("🙂") }, { metadata: { total_usage: { total_output_tokens: 1 } } }),
		delta(4, { type: "thought_signature", signature: "Yg==" }), stop(4),
		start(7, output("initial ")), delta(7, { type: "text", text: "text" }), stop(7, { usage: { total_output_tokens: 2 } }),
		start(8, call("duplicate", "read", { stale: true })), start(10, call("duplicate", "write", { initial: "only" })),
		delta(8, { type: "arguments_delta", arguments: '{"path":"中' }), stop(10),
		delta(8, { type: "arguments_delta", arguments: '🙂"}' }), stop(8),
		delta(12, { type: "arguments_delta", name: "broken", arguments: '{"bad":' }), stop(12),
		{ event_type: "interaction.status_update", interaction_id: "ignored", status: "in_progress", usage: { total_input_tokens: 7 } },
		completed("later-id", [], "completed", usage),
	];
	const endings = ["\r\n", "\r", "\n"];
	const data = fixture.map((event, i) => {
		const eol = endings[i % 3];
		const json = JSON.stringify(event).replace(",", ",\ndata: ").replace("\n", eol);
		return [": heartbeat", "id: cursor", "event: " + event.event_type, "data: " + json, "", ""].join(eol);
	}).join("");
	const bytes = new TextEncoder().encode(data);
	let offset = 0;
	const mock = transport(() => new Response(new ReadableStream({ pull(controller) {
		if (offset === bytes.length) controller.close();
		else controller.enqueue(bytes.subarray(offset, ++offset));
	} }), { headers: { "x-observe": "yes" } }));
	const order: string[] = [];
	const priced = { ...model, cost: { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 0 } };
	const run = await collect(stream(priced, hello, { apiKey: "offline", fetch: mock.fetch,
		async onPayload(body, target) { assert.equal(target, priced); order.push("payload"); return { ...body as object, marker: 1 }; },
		async onResponse(response, target) { assert.equal(target, priced); assert.equal(response.headers["x-observe"], "yes"); order.push("response"); },
		async onProviderStreamEvent(event, target) { assert.equal(target, priced); order.push((event as { event_type: string }).event_type); },
	}));
	assert.equal(mock.requests[0].body.marker, 1);
	assert.deepEqual(order, ["payload", "response", ...fixture.map(event => event.event_type)]);
	const { result, types, events } = run;
	assert.equal(result.stopReason, "toolUse", result.errorMessage);
	assert.equal(result.responseId, "initial");
	assert.deepEqual(types, ["start", "thinking_start", "thinking_delta", "thinking_delta", "thinking_end",
		"text_start", "text_delta", "text_delta", "text_end", "toolcall_start", "toolcall_start", "toolcall_delta", "toolcall_delta", "toolcall_end",
		"toolcall_delta", "toolcall_end", "toolcall_start", "toolcall_delta", "toolcall_end", "done"]);
	assert.deepEqual(result.content.slice(0, 2), [{ type: "thinking", thinking: "think🙂", thinkingSignature: "Yg==" }, text("initial text")]);
	const calls = result.content.filter(c => c.type === "toolCall");
	assert.equal(calls[0].id, "duplicate");
	assert.equal(new Set(calls.map(c => c.id)).size, 3);
	assert.ok(calls.every(c => c.id));
	assert.deepEqual(calls.map(c => c.arguments), [{ path: "中🙂" }, { initial: "only" }, {}]);
	assert.match(calls[2].argumentsError!, /Received arguments:\n\{"bad":/);
	assert.deepEqual(events.filter(e => e.type === "toolcall_end").map(e => e.contentIndex), [3, 2, 4]);
	assert.deepEqual(events.filter(e => e.type === "toolcall_delta").map(e => e.delta), ['{"path":"中', '{"initial":"only"}', '🙂"}', '{"bad":']);
	assert.equal(result.usage.input, 30);
	assert.equal(result.usage.cacheRead, 10);
	assert.equal(result.usage.output, 10);
	assert.equal(result.usage.reasoning, 4);
	assert.equal(result.usage.totalTokens, 55);
	assert.ok(Math.abs(result.usage.cost.input - 30 * 2 / 1e6) < 1e-15);
	assert.ok(Math.abs(result.usage.cost.output - 10 * 8 / 1e6) < 1e-15);
	assert.ok(Math.abs(result.usage.cost.cacheRead - 10 * 0.5 / 1e6) < 1e-15);
	assert.equal(result.usage.cost.total, result.usage.cost.input + result.usage.cost.output + result.usage.cost.cacheRead);
});

test("completion snapshots materialize whole responses and hydrate calls whose step.stop omitted all arguments", async () => {
	const steps = [{ type: "thought", signature: "YQ==", summary: [text("first")] }, output("second"), call("c", "read", { id: 3 })];
	const run = await collect(stream(model, hello, { apiKey: "offline", fetch: async () => sse(completed("snapshot", steps)) }));
	assert.deepEqual(run.types, ["start", "thinking_start", "thinking_delta", "thinking_end", "text_start", "text_delta", "text_end",
		"toolcall_start", "toolcall_delta", "toolcall_end", "done"]);
	assert.deepEqual(run.result.content, [{ type: "thinking", thinking: "first", thinkingSignature: "YQ==" }, text("second"),
		{ type: "toolCall", id: "c", name: "read", arguments: { id: 3 } }]);
	const sparse = await collect(stream(model, hello, { apiKey: "offline", fetch: async () => sse(
		delta(0, { type: "thought", text: "auto" }), delta(0, { type: "thought_signature", signature: "YQ==" }), stop(0),
		delta(3, { type: "text", text: "auto-text" }), start(7, call("c", "read")), stop(7), completed("sparse", steps),
	) }));
	assert.deepEqual(sparse.types, ["start", "thinking_start", "thinking_delta", "thinking_end", "text_start", "text_delta",
		"toolcall_start", "text_end", "toolcall_delta", "toolcall_end", "done"]);
	const end = sparse.events.find(e => e.type === "toolcall_end");
	assert.deepEqual(end?.toolCall.arguments, { id: 3 });
	assert.deepEqual(sparse.result.content.slice(0, 2), [{ type: "thinking", thinking: "auto", thinkingSignature: "YQ==" }, text("auto-text")]);
	const reordered = await collect(stream(model, hello, { apiKey: "offline", fetch: async () => sse(
		start(1, call("b", "second")), start(2, call("a", "first")), stop(1), stop(2),
		delta(0, { type: "arguments_delta", arguments: '{"streamed":true}' }), stop(0),
		completed("hydrated", [call("late-id", "late-tool"), call("a", "first", { a: true }), call("b", "second", { b: true })]),
	) }));
	assert.deepEqual(reordered.events.filter(e => e.type === "toolcall_end").map(e => e.toolCall), [
		{ type: "toolCall", id: "b", name: "second", arguments: { b: true } }, { type: "toolCall", id: "a", name: "first", arguments: { a: true } },
		{ type: "toolCall", id: "late-id", name: "late-tool", arguments: { streamed: true } },
	]);
	const lateSig = await collect(stream(model, hello, { apiKey: "offline", fetch: async () => sse(
		start(0, { type: "thought", summary: [text("reasoning")] }), stop(0),
		completed("sig-hydrated", [{ type: "thought", signature: "c2ln", summary: [text("reasoning")] }, output("done")]),
	) }));
	assert.deepEqual(lateSig.result.content[0], { type: "thinking", thinking: "reasoning", thinkingSignature: "c2ln" });
});

test("status and usage are accepted on lifecycle and step events independently, including [DONE] and truncated streams", async () => {
	const cases = { completed: "stop", requires_action: "toolUse", incomplete: "length", requires_continuation: "length",
		cancelled: "aborted", failed: "error", budget_exceeded: "error" };
	for (const [status, reason] of Object.entries(cases)) {
		for (const event of [completed("end", [], status), { event_type: "interaction.status_update", interaction_id: "end", status }]) {
			const run = await collect(stream(model, hello, { apiKey: "offline", fetch: async () => sse(event) }));
			assert.equal(run.result.stopReason, reason);
			assert.equal(run.result.rawStopReason, status);
			assert.equal(run.result.responseId, "end");
			assert.equal(run.types.at(-1), reason === "aborted" || reason === "error" ? "error" : "done");
		}
	}
	for (const cached of [-2, 17]) {
		const usage = { total_input_tokens: 6, total_cached_tokens: cached, total_output_tokens: 2, total_thought_tokens: 1 };
		const status = { event_type: "interaction.status_update", status: "completed" };
		for (const events of [[created("start", usage), status], [delta(1, { type: "text", text: "a" }, { metadata: { total_usage: usage } }), status],
			[stop(0, { usage }), status], [{ ...status, usage }]]) {
			const result = await stream(model, hello, { apiKey: "offline", fetch: async () => sse(...events) }).result();
			assert.equal(result.usage.cacheRead, cached < 0 ? 0 : 6);
			assert.equal(result.usage.input, cached < 0 ? 6 : 0);
			assert.equal(result.usage.output, 3);
			assert.equal(result.usage.totalTokens, 9);
		}
	}
	for (const [body, expected] of [
		['event: interaction.status_update\rdata: {"status":"completed"}\r\rdata: [DONE]\r\rdata: invalid\r\r', "stop"],
		['event: interaction.completed\ndata: {"interaction":{"id":"eof","status":"completed"}}', "stop"],
		['data: {"event_type":"interaction.created","interaction":{"id":"partial"}}\n\ndata: [DONE]\n\n', "error"],
		["data: invalid json\n\n", "error"],
	]) {
		const result = await stream(model, hello, { apiKey: "offline", fetch: async () => new Response(body) }).result();
		assert.equal(result.stopReason, expected, result.errorMessage);
	}
});

test("a matching prefix sends only new turns, resends fresh settings and tools, and isolates stateless replays and edited branches", async () => {
	const mock = transport((_body, n) => reply("turn-" + n));
	const options = { apiKey: "offline", sessionId: "conversation", fetch: mock.fetch, maxTokens: 80 };
	const first = await stream(model, normalizeContext({ systemPrompt: "old", tools: [tool], messages: [user("one")] }), options).result();
	const messages = [user("one"), first, user("two")];
	const ctx = normalizeContext({ systemPrompt: "new", tools: [tool], messages: [...messages,
		{ role: "system", content: "", toolsAdded: [{ ...tool, name: "write" }], timestamp: 0 }] });
	for (const override of [{ cacheRetention: "none" as const }, { disableContinuation: true }, { sessionId: undefined }, { store: false }]) {
		await stream(model, ctx, { ...options, ...override }).result();
		const body = mock.requests.at(-1)!.body;
		assert.equal(body.store, false);
		assert.equal(body.previous_interaction_id, undefined);
		assert.deepEqual(body.input, [input("one"), output("OK"), input("two")]);
	}
	const second = await stream(model, ctx, { ...options, maxTokens: 100 }).result();
	assert.deepEqual(mock.requests[0].body.input, [input("one")]);
	assert.equal(mock.requests[0].body.store, true);
	const continued = mock.requests.at(-1)!.body;
	assert.equal(continued.previous_interaction_id, first.responseId);
	assert.deepEqual(continued.input, [input("two")]);
	assert.equal(continued.system_instruction, "new");
	assert.deepEqual(continued.tools.map((t: Tool) => t.name), ["read", "write"]);
	assert.deepEqual(continued.generation_config, { max_output_tokens: 100 });
	const edited = [user("edited"), first, user("two"), second, user("three")];
	const third = await stream(model, context(...edited), options).result();
	assert.equal(mock.requests.at(-1)!.body.store, true);
	assert.equal(mock.requests.at(-1)!.body.previous_interaction_id, undefined);
	assert.equal(mock.requests.at(-1)!.body.input.length, 5);
	cleanupSessionResources(options.sessionId);
	await stream(model, context(...edited, third, user("new chain")), options).result();
	assert.equal(mock.requests.at(-1)!.body.previous_interaction_id, undefined);
	assert.equal(mock.requests.at(-1)!.body.input.length, 7);
});

test("concurrent requests spend a continuation once; cleanup wins over an in-flight response", async () => {
	const options = { apiKey: "offline", sessionId: "parallel" };
	const first = await stream(model, hello, { ...options, fetch: async () => reply("one") }).result();
	const ctx = context(user("hello"), first, user("two"));
	const ready = gate(), release = gate();
	const mock = transport(async (_body, n) => {
		if (n === 1) { ready.resolve(); await release.promise; }
		return reply("reply-" + n);
	});
	const a = stream(model, ctx, { ...options, fetch: mock.fetch }).result();
	await ready.promise;
	const b = await stream(model, ctx, { ...options, fetch: mock.fetch }).result();
	assert.deepEqual(mock.requests.map(r => r.body.previous_interaction_id), ["one", undefined]);
	cleanupSessionResources("parallel");
	release.resolve();
	const late = await a;
	for (const turn of [b, late]) {
		await stream(model, context(...ctx.messages, turn, user("three")), { ...options, fetch: mock.fetch }).result();
		assert.equal(mock.requests.at(-1)!.body.previous_interaction_id, undefined);
	}
});

test("continuations are scoped to endpoint, provider, model and transcript, and only clean terminal turns seed a chain", async () => {
	for (const patch of [{ baseUrl: "https://other.example/v1beta" }, { provider: "proxy" }, { id: "other-model" }]) {
		clearGoogleInteractionState();
		const mock = transport(), options = { apiKey: "offline", fetch: mock.fetch, sessionId: "same" };
		const first = await stream(model, hello, options).result();
		await stream({ ...model, ...patch }, context(user("hello"), first, user("next")), options).result();
		assert.deepEqual(mock.requests[1].body.input, [input("hello"), output("OK"), input("next")]);
		assert.equal(mock.requests[1].body.previous_interaction_id, undefined);
	}
	for (const status of ["incomplete", "failed", "cancelled", "requires_continuation"]) {
		const mock = transport(() => sse(completed("partial-id", [output("partial")], status)));
		const options = { apiKey: "offline", fetch: mock.fetch, sessionId: status };
		const first = await stream(model, hello, options).result();
		await stream(model, context(user("hello"), first, user("next")), options).result();
		assert.equal(mock.requests[1].body.previous_interaction_id, undefined);
	}
	const mock = transport(), options = { apiKey: "offline", fetch: mock.fetch, sessionId: "compact" };
	await stream(model, hello, options).result();
	await stream(model, context(user("compacted handoff")), options).result();
	assert.deepEqual(mock.requests[1].body.input, [input("compacted handoff")]);
	assert.equal(mock.requests[1].body.previous_interaction_id, undefined);
});

test("bounded continuation storage evicts the oldest session and supports global cleanup", async () => {
	const options = { apiKey: "offline", fetch: async () => reply("saved") };
	let last!: AssistantMessage;
	for (let i = 0; i <= 10_000; i++) {
		last = await stream(model, hello, { ...options, sessionId: String(i) }).result();
	}
	const mock = transport();
	const next = context(user("hello"), last, user("next"));
	for (const id of ["1", "0", "10000"]) await stream(model, next, { ...options, fetch: mock.fetch, sessionId: id }).result();
	assert.deepEqual(mock.requests.map(r => r.body.previous_interaction_id), ["saved", undefined, "saved"]);
	cleanupSessionResources();
	await stream(model, next, { ...options, fetch: mock.fetch, sessionId: "5000" }).result();
	assert.equal(mock.requests.at(-1)!.body.previous_interaction_id, undefined);
});

const googleError = (status: number, message: string, headers?: HeadersInit, code?: string) =>
	Response.json({ error: { code: status, status: code, message } }, { status, headers });
const streamError = (code: string, message: string) => ({ event_type: "error", error: { code, message } });
const overflow = "The input token count (1200) exceeds the maximum number of tokens allowed (1000)";

test("expired continuations retry once using pristine history, rerun onPayload, and disable unsupported state fields for the session", async () => {
	for (const [failure, off] of [
		[() => googleError(404, "Requested entity was not found.", {}, "NOT_FOUND"), false],
		[() => googleError(400, "Cannot continue the previous interaction"), false],
		[() => googleError(400, 'Unknown name "previous_interaction_id": Cannot find field.'), true],
		[() => googleError(400, 'Unrecognized field "store".'), true],
		[() => sse(streamError("not_found", "gone")), false],
		[() => sse(created("do-not-keep", { total_input_tokens: 999 }), streamError("invalid_argument", "The previous interaction has expired")), false],
	] as const) {
		clearGoogleInteractionState();
		const mock = transport((_body, n) => n === 2 ? failure() : reply(n === 1 ? "one" : "fresh"));
		const options = { apiKey: "offline", sessionId: "fallback", fetch: mock.fetch };
		const first = await stream(model, hello, options).result();
		const ctx = context(user("hello"), first, user("two"));
		const hooks: string[] = [], statuses: number[] = [];
		const run = await collect(stream(model, ctx, { ...options,
			onResponse: ({ status }) => { statuses.push(status); },
			onProviderStreamEvent: event => { hooks.push((event as { event_type: string }).event_type); },
			onPayload(body) {
				const request = body as typeof mock.requests[number]["body"];
				if (request.previous_interaction_id) request.input[0].content[0].text = "modified on first try";
				request.hookInputCount = request.input.length;
			},
		}));
		assert.equal(run.result.stopReason, "stop", run.result.errorMessage);
		assert.deepEqual(run.types, ["start", "text_start", "text_delta", "text_end", "done"]);
		assert.equal(run.result.responseId, "fresh");
		assert.equal(run.result.usage.totalTokens, 0);
		assert.equal(run.result.diagnostics?.length, 1);
		const diagnostic = run.result.diagnostics![0];
		assert.equal(diagnostic.type, "google_interaction_fallback");
		assert.equal(diagnostic.details?.previousInteractionId, "one");
		assert.ok(diagnostic.timestamp && diagnostic.error?.message && diagnostic.details?.reason);
		assert.equal(statuses.length, 2);
		assert.equal(hooks.at(-1), "interaction.completed");
		const [, attempted, fallback] = mock.requests.map(r => r.body);
		assert.deepEqual(attempted.input, [input("modified on first try")]);
		assert.equal(attempted.previous_interaction_id, "one");
		assert.deepEqual(fallback.input, [input("hello"), output("OK"), input("two")]);
		assert.equal(fallback.previous_interaction_id, undefined);
		assert.equal(fallback.store, !off);
		assert.deepEqual([attempted.hookInputCount, fallback.hookInputCount], [1, 3]);
		await stream(model, context(...ctx.messages, run.result, user("three")), options).result();
		assert.equal(mock.requests[3].body.store, !off);
		assert.equal(mock.requests[3].body.previous_interaction_id, off ? undefined : "fresh");
	}
});

test("auth, rate limits, unrelated 404s, overflow and partial streams never replay; a rejected fallback ends the turn", async () => {
	for (const [failure, expected, partial] of [
		[() => googleError(401, "Invalid interaction credentials"), "Invalid interaction credentials", false],
		[() => googleError(429, "Too many requests for previous interaction"), "Too many requests", false],
		[() => googleError(404, "Model not found"), "Model not found", false],
		[() => googleError(400, "Invalid tool schema"), "Invalid tool schema", false],
		[() => googleError(400, overflow), overflow, false],
		[() => sse(streamError("invalid_argument", overflow)), overflow, false],
		[() => sse(streamError("permission_denied", "interaction access denied")), "interaction access denied", false],
		[() => sse(start(0, output("partial")), streamError("not_found", "interaction not found")), "interaction not found", true],
		[() => sse(start(0, { type: "thought" }), streamError("not_found", "interaction not found")), "interaction not found", true],
	] as const) {
		clearGoogleInteractionState();
		const mock = transport((_body, n) => n === 1 ? reply("one") : failure());
		const options = { apiKey: "offline", sessionId: "reject", fetch: mock.fetch };
		const first = await stream(model, hello, options).result();
		const run = await collect(stream(model, context(user("hello"), first, user("two")), options));
		assert.equal(run.result.stopReason, "error");
		assert.ok(run.result.errorMessage?.includes(expected));
		assert.equal(isContextOverflow(run.result), expected === overflow);
		assert.equal(run.result.diagnostics, undefined);
		assert.equal(mock.requests.length, 2);
		assert.equal(run.types.includes("start"), partial);
	}
	const mock = transport((_body, n) => n === 1 ? reply("one") : googleError(404, "Interaction not found"));
	const options = { apiKey: "offline", sessionId: "one-shot", fetch: mock.fetch };
	const first = await stream(model, hello, options).result();
	const run = await collect(stream(model, context(user("hello"), first, user("again")), options));
	assert.deepEqual(run.types, ["error"]);
	assert.equal(mock.requests.length, 3);
	assert.equal(run.result.diagnostics?.length, 1);
});

test("background agents keep storage enabled even when the endpoint rejects continuation fields", async () => {
	const agent = { ...model, id: "deep-research-preview" };
	const mock = transport((_body, n) => n === 2 ? googleError(400, 'Unknown field "previous_interaction_id"') : reply("agent-" + n));
	const options = { apiKey: "offline", fetch: mock.fetch, sessionId: "research" };
	const first = await stream(agent, hello, options).result();
	const second = await stream(agent, context(user("hello"), first, user("follow up")), options).result();
	await stream(agent, context(user("hello"), first, user("follow up"), second, user("next")), options).result();
	assert.deepEqual(mock.requests.map(r => r.body.previous_interaction_id), [undefined, "agent-1", undefined, undefined]);
	assert.ok(mock.requests.every(r => r.body.background && r.body.store && r.body.agent_config.thinking_summaries === "auto"));
});

test("only initial fetches retry, honoring status, server delays, x-should-retry and both retry limits", async () => {
	const failures = [408, 409, 429, 503, 400];
	const mock = transport((_body, n) => {
		if (n === 1) throw new TypeError("connection reset");
		const status = failures[n - 2];
		if (!status) return reply();
		const headers = new Headers({ "retry-after-ms": "1" });
		if (status === 409) { headers.delete("retry-after-ms"); headers.set("retry-after", new Date(0).toUTCString()); }
		if (status === 429) { headers.delete("retry-after-ms"); headers.set("retry-after", "0.001"); }
		if (status === 400) headers.set("x-should-retry", "true");
		return googleError(status, "retry", headers);
	});
	const statuses: number[] = [];
	const run = await collect(stream(model, hello, { apiKey: "offline", maxRetries: 6, fetch: mock.fetch, onResponse(response) { statuses.push(response.status); } }));
	assert.deepEqual(statuses, [...failures, 200]);
	assert.equal(mock.requests.length, 7);
	assert.ok(mock.requests.every(r => JSON.stringify(r.body) === JSON.stringify(mock.requests[0].body)));
	assert.deepEqual(run.types, ["start", "text_start", "text_delta", "text_end", "done"]);
	for (const [status, headers, limit, count] of [
		[503, { "retry-after-ms": "5", "x-should-retry": "false" }, 0, 1],
		[429, { "retry-after": "61" }, undefined, 1],
		[503, { "retry-after-ms": "20" }, 1, 1],
		[503, { "retry-after-ms": "2", "retry-after": "1000" }, 0, 2],
		[403, {}, 0, 1],
	] as const) {
		const mock = transport((_body, n) => n === 1 ? googleError(status, "provider detail", headers) : reply());
		const run = await collect(stream(model, hello, { apiKey: "offline", fetch: mock.fetch, maxRetries: 1, maxRetryDelayMs: limit }));
		assert.equal(mock.requests.length, count);
		if (count === 1) {
			assert.deepEqual(run.types, ["error"]);
			assert.match(run.result.errorMessage!, /provider detail/);
			if (limit !== 0) assert.match(run.result.errorMessage!, /Server requested .* retry delay/);
		}
	}
	const noRetry = transport(() => new Response("Gateway unavailable", { status: 502 }));
	const failed = await stream(model, hello, { apiKey: "offline", fetch: noRetry.fetch }).result();
	assert.equal(noRetry.requests.length, 1);
	assert.equal(failed.errorMessage, "Google API error (502): Gateway unavailable");
	const hooks = transport(() => reply());
	const observerError = await stream(model, hello, { apiKey: "offline", fetch: hooks.fetch, maxRetries: 3,
		onResponse() { throw new Error("observer failed"); } }).result();
	assert.equal(observerError.errorMessage, "observer failed");
	assert.equal(hooks.requests.length, 1);
	const denied = transport(() => { throw Object.assign(new Error("custom fetch denied"), { status: 401, headers: new Headers() }); });
	assert.equal((await stream(model, hello, { apiKey: "offline", fetch: denied.fetch, maxRetries: 2 }).result()).errorMessage, "custom fetch denied");
	assert.equal(denied.requests.length, 1);
	const huge = await stream(model, hello, { apiKey: "offline", fetch: async () => new Response("x".repeat(5000), { status: 502 }) }).result();
	assert.match(huge.errorMessage!, /^Google API error \(502\): x{4000}\.\.\. \[truncated 1000 chars\]$/);
	const network = await stream(model, hello, { apiKey: "offline", fetch: async () => {
		throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:443"), { code: "ECONNREFUSED" }) });
	} }).result();
	assert.equal(network.errorMessage, "fetch failed: connect ECONNREFUSED 127.0.0.1:443");
	const cancelFailure = await stream(model, hello, { apiKey: "offline", fetch: async () => new Response(new ReadableStream({
		start(controller) { controller.enqueue(new TextEncoder().encode("data: " + JSON.stringify(streamError("invalid_request", "real stream error")) + "\n\n")); },
		cancel() { throw new Error("cancel cleanup failed"); },
	})) }).result();
	assert.equal(cancelFailure.errorMessage, "real stream error");
	const customApiModel = { ...model, api: "custom-interactions" as Api };
	const customMock = transport((_body, n) => sse(completed("custom-" + n, [{ type: "thought", signature: "YWJj", summary: [text("t")] }, output("ok")])));
	const customFirst = await stream(customApiModel, hello, { apiKey: "offline", sessionId: "custom-api", fetch: customMock.fetch }).result();
	assert.equal(customFirst.api, "custom-interactions");
	await stream(customApiModel, context(user("hello"), customFirst, user("next")), { apiKey: "offline", sessionId: "custom-api", fetch: customMock.fetch }).result();
	assert.equal(customMock.requests[1].body.previous_interaction_id, "custom-1");
});

test("abort interrupts retry backoff and active body reads; header deadlines expire without imposing a stream deadline", async () => {
	const waiting = gate(), controller = new AbortController();
	const mock = transport(() => googleError(429, "slow down", { "retry-after": "60" }));
	const retry = collect(stream(model, hello, { apiKey: "offline", fetch: mock.fetch, maxRetries: 3, signal: controller.signal,
		onResponse() { waiting.resolve(); } }));
	await waiting.promise;
	await sleep(0);
	controller.abort();
	const aborted = await retry;
	assert.equal(aborted.result.stopReason, "aborted");
	assert.deepEqual(aborted.types, ["error"]);
	assert.equal(mock.requests.length, 1);

	const timeout = await stream(model, hello, { apiKey: "offline", timeoutMs: 3, fetch: async (_url, init) => {
		await sleep(100, undefined, { signal: init!.signal! }); return reply();
	} }).result();
	assert.equal(timeout.stopReason, "error");
	assert.match(timeout.errorMessage!, /timed out after 3ms/i);
	let headerSignal: AbortSignal | undefined;
	const slow = await stream(model, hello, { apiKey: "offline", timeoutMs: 3, fetch: async (_url, init) => {
		headerSignal = init!.signal!;
		return new Response(new ReadableStream({ async start(controller) {
			await sleep(20);
			controller.enqueue(new TextEncoder().encode("data: " + JSON.stringify(completed("slow", [output("long turn")])) + "\n\n"));
			controller.close();
		} }));
	} }).result();
	assert.equal(slow.stopReason, "stop");
	assert.equal(headerSignal?.aborted, false);

	const live = new AbortController();
	let cancelled = false;
	const response = stream(model, hello, { apiKey: "offline", signal: live.signal, fetch: async () => new Response(new ReadableStream({
		start(c) { c.enqueue(new TextEncoder().encode("data: " + JSON.stringify(start(0, output("partial"))) + "\n\n")); },
		cancel() { cancelled = true; },
	})) });
	for await (const event of response) if (event.type === "text_delta") live.abort();
	const partial = await response.result();
	assert.equal(partial.stopReason, "aborted");
	assert.deepEqual(partial.content, [text("partial")]);
	assert.ok(cancelled);
});

test("AgentSession discovers a deferred tool, continues with its result, and reopens the complete JSONL conversation", async t => {
	const dir = await tempDir(t);
	const credentials = new InMemoryCredentialStore();
	await credentials.modify("google", async () => ({ type: "api_key", key: "offline" }));
	const modelRuntime = await ModelRuntime.create({ credentials, modelsPath: null, modelsStore: new InMemoryModelsStore(), refreshOnCreate: false });
	const settingsManager = SettingsManager.inMemory({ extensions: ["-builtin:tool-search", "-builtin:codemode"],
		cacheWarming: "off", compaction: { enabled: false }, retry: { enabled: false } });
	const sessionManager = SessionManager.create(dir, dir);
	const calls: string[] = [];
	const mock = transport((_body, n) => {
		const usage = { total_input_tokens: 20, total_cached_tokens: 5, total_output_tokens: 4, total_thought_tokens: 2 };
		if (n === 1) return sse(completed("discovery", [{ type: "thought", signature: "c2ln", summary: [text("find the tool")] },
			call("search", "tool_search", { query: "lookup", limit: 1 })], "requires_action", usage));
		if (n === 2) return sse(start(0, call("lookup-1", "lookup")), stop(0), completed("looked-up", [call("lookup-1", "lookup", { value: "blue" })]));
		return sse(completed("answer-" + n, [output(n === 3 ? "First answer" : "Second answer")], "completed", usage));
	});
	t.mock.method(globalThis, "fetch", mock.fetch);
	const loader = new DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager,
		noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
		extensionFactories: [google, toolSearch, pi => {
			pi.registerTool({ name: "lookup", label: "Lookup", description: "Look up a value", exposure: "deferred",
				parameters: Type.Object({ value: Type.String() }),
				async execute(_id, { value }) { calls.push(value); return { content: [text("found " + value)], details: undefined }; },
			});
		}],
	});
	await loader.reload();
	assert.deepEqual(loader.getExtensions().errors, []);
	const { session } = await createAgentSession({ cwd: dir, agentDir: dir, model, modelRuntime, settingsManager, sessionManager,
		resourceLoader: loader, tools: ["tool_search", "lookup"] });
	t.after(() => session.dispose());
	const errors: unknown[] = [];
	await session.bindExtensions({ onError: error => errors.push(error) });
	session.setActiveToolsByName(["tool_search"]);
	await session.prompt("Find lookup and look up blue.");
	await session.prompt("Continue.");
	const bodies = mock.requests.map(r => r.body);
	assert.deepEqual(calls, ["blue"], JSON.stringify(session.messages));
	assert.deepEqual(bodies.map(b => b.previous_interaction_id), [undefined, "discovery", "looked-up", "answer-3"]);
	assert.ok(bodies.every(b => b.store && b.system_instruction && b.generation_config));
	assert.ok(!bodies[0].tools.some((t: Tool) => t.name === "lookup"));
	assert.ok(bodies[1].tools.some((t: Tool) => t.name === "lookup"));
	assert.deepEqual(bodies[1].input.map((s: any) => [s.type, s.call_id]), [["function_result", "search"]]);
	assert.deepEqual(bodies[2].input, [{ type: "function_result", name: "lookup", call_id: "lookup-1", result: [text("found blue")] }]);
	assert.deepEqual(bodies[3].input, [input("Continue.")]);
	assert.deepEqual(errors, []);
	const saved = SessionManager.open(sessionManager.getSessionFile()!).getEntries().filter(e => e.type === "message").map(e => e.message);
	assert.equal(saved.filter(m => m.role === "user").length, 2);
	assert.deepEqual(saved.filter(m => m.role === "toolResult").map(m => [m.toolCallId, m.isError]), [["search", false], ["lookup-1", false]]);
	const replies = saved.filter(m => m.role === "assistant");
	assert.deepEqual(replies.map(m => m.responseId), ["discovery", "looked-up", "answer-3", "answer-4"]);
	assert.ok(replies.every(m => m.api === GOOGLE_INTERACTIONS_API));
	assert.deepEqual(replies[0].content[0], { type: "thinking", thinking: "find the tool", thinkingSignature: "c2ln" });
	assert.deepEqual(replies[1].content[0], { type: "toolCall", id: "lookup-1", name: "lookup", arguments: { value: "blue" } });
	assert.equal(replies.at(-1)!.usage.cacheRead, 5);
	assert.equal(replies.at(-1)!.usage.reasoning, 2);
	assert.deepEqual(replies.at(-1)!.content, [text("Second answer")]);
});
