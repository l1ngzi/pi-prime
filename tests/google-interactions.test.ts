import assert from "node:assert/strict";
import { copyFile, cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { beforeEach, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
	cleanupSessionResources, InMemoryCredentialStore, InMemoryModelsStore, isContextOverflow, isRetryableAssistantError, normalizeContext,
	type Api, type AssistantMessage, type AssistantMessageEvent, type AssistantMessageEventStream, type Context,
	type FetchFunction, type GoogleOptions, type Message, type Model, type Provider, type SimpleStreamOptions, type Tool,
} from "@earendil-works/pi-ai";
import { getApiProvider, getModel, getModels } from "@earendil-works/pi-ai/compat";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";
import { Type } from "typebox";
import {
	clearGoogleInteractionState, GOOGLE_INTERACTION_ENTRY_TYPE, GOOGLE_INTERACTIONS_API, restoreGoogleInteractionHistory,
	stream, streamSimple, takePublishedGoogleInteraction, withGoogleThinkingDefaults, type GoogleInteractionsOptions,
} from "../src/google-interactions-api.ts";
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
	await registration({ registerProvider: (value: Provider) => { provider = value; }, on() {} } as unknown as ExtensionAPI);
	return provider;
}

test("bundled Pi loads both Google modules with only the public virtual SDK", async t => {
	const dir = await tempDir(t);
	for (const name of ["google.ts", "google-interactions-api.ts", "provider-catalog.ts", "utils.ts"]) await copyFile(new URL("../src/" + name, import.meta.url), join(dir, name));
	await cp(new URL("../src/google-interactions", import.meta.url), join(dir, "google-interactions"), { recursive: true });
	const entry = join(dir, "google.ts");
	const jiti = createJiti(entry, { tryNative: false, moduleCache: false, virtualModules: {
		"@earendil-works/pi-ai": await import("@earendil-works/pi-ai"),
		"@earendil-works/pi-ai/compat": await import("@earendil-works/pi-ai/compat"),
		"@earendil-works/pi-coding-agent": await import("@earendil-works/pi-coding-agent"),
	} });
	const preExisting = getApiProvider(GOOGLE_INTERACTIONS_API);
	const provider = await register(await jiti.import<typeof google>(entry, { default: true }));
	assert.equal(provider.id, "google");
	assert.equal(provider.baseUrl, model.baseUrl);
	assert.ok(provider.auth.apiKey);
	assert.ok(provider.chatApis?.includes(GOOGLE_INTERACTIONS_API));
	assert.deepEqual(provider.getModels().map(m => m.id), getModels("google").map(m => m.id));
	assert.ok(provider.getModels().every(m => m.api === GOOGLE_INTERACTIONS_API));
	const mock = transport();
	assert.equal((await provider.streamSimple(model, hello, { apiKey: "offline", fetch: mock.fetch }).result()).stopReason, "stop");
	const registered = getApiProvider(GOOGLE_INTERACTIONS_API);
	assert.ok(registered);
	await register();
	assert.equal(getApiProvider(GOOGLE_INTERACTIONS_API), registered);
	if (preExisting) {
		// Pi registers its own built-in google-interactions API (:createPerUserQuota for google-ai-ultra).
		// pi-prime must leave that global API provider untouched while dispatching "google" API-key calls directly.
		assert.equal(registered, preExisting);
		assert.equal((await provider.stream(model, hello, { apiKey: "offline", fetch: mock.fetch }).result()).responseId, "reply");
	} else {
		assert.equal((await registered.stream(model, hello, { apiKey: "offline", fetch: mock.fetch }).result()).responseId, "reply");
	}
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

test("wire steps retain only verified same-origin or same-model thoughts, coalesce text, normalize foreign calls and synthesize missing results", async () => {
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
	const unsigned = { type: "thought", signature: "skip_thought_signature_validator" };
	const ids = body.input.slice(9, 12).map((step: any) => step.id);
	assert.equal(new Set(ids).size, 3);
	for (const id of ids) assert.match(id, /^[a-zA-Z0-9_-]{1,64}$/);
	const missing = (id: string) => ({ type: "function_result", call_id: id, name: "read", is_error: true, result: [text("No result provided")] });
	assert.deepEqual(body.input, [
		{ type: "user_input", content: [text("user🙂"), wireImage] }, { type: "thought", signature: "YWJj", summary: [text("summary")] },
		{ type: "thought", signature: "eA==" }, { type: "thought", signature: "AY89a18tFAnVDb0ig_7rIyoV", summary: [text("url-safe")] },
		{ type: "model_output", content: [text("a"), text("b")] }, call("local", "read"), output("after"),
		{ type: "function_result", call_id: "local", name: "read", is_error: true, result: [text("one\ntwo"), wireImage] },
		unsigned, ...ids.map((id: string) => call(id, "read")), { type: "function_result", call_id: ids[1], name: "read", result: [text("")] },
		missing(ids[0]), missing("valid-call"), input("next"), unsigned, call("orphan", "read"), missing("orphan"),
	]);
	assert.deepEqual((await payload({ messages })).input, body.input);
});

test("versionless Gemini 3+/4+ models (gemini-helium, gemini-flash-latest) preserve thought signatures and thinking defaults", async () => {
	const unsigned = { type: "thought", signature: "skip_thought_signature_validator" };
	const messages: Message[] = [
		user("switch model"),
		assistant([toolCall("foreign-1")], { provider: "other", api: "anthropic-messages", model: "claude-opus-5-6" }),
		receipt("foreign-1", [text("ok")]),
		user("continue"),
	];
	for (const target of [
		catalog("gemini-helium"),
		{ ...catalog("gemini-helium"), compat: undefined },
		catalog("gemini-flash-latest"),
	]) {
		const body = await payload({ messages }, target);
		assert.deepEqual(body.input.slice(1, 3), [unsigned, { type: "function_call", id: "foreign-1", name: "read", arguments: {} }]);
	}
	const withoutThinkingMap = (id: string): Model<Api> => {
		const { thinkingLevelMap: _, ...rest } = catalog(id);
		return rest;
	};
	assert.equal(withGoogleThinkingDefaults(withoutThinkingMap("gemini-flash-latest")).thinkingLevelMap?.minimal, null);
	assert.equal(withGoogleThinkingDefaults(withoutThinkingMap("gemini-flash-lite-latest")).thinkingLevelMap?.minimal, "minimal");
	assert.equal(withGoogleThinkingDefaults(withoutThinkingMap("gemini-helium")).thinkingLevelMap?.xhigh, "xhigh");
	assert.equal(withGoogleThinkingDefaults(withoutThinkingMap("gemini-helium")).thinkingLevelMap?.minimal, "minimal");

	// compat.supportsStrictMode must not override Gemini thought-signature rules on replay or snapshots.
	const g25Strict = { ...catalog("gemini-2.5-flash"), compat: { supportsStrictMode: true } };
	const g38NonStrict = { ...catalog("gemini-3.8-flash"), compat: { supportsStrictMode: false } };
	assert.deepEqual((await payload({ messages }, g25Strict)).input.slice(1, 2), [
		{ type: "function_call", id: "foreign-1", name: "read", arguments: {} },
	]);
	assert.deepEqual((await payload({ messages }, g38NonStrict)).input.slice(1, 3), [
		unsigned, { type: "function_call", id: "foreign-1", name: "read", arguments: {} },
	]);
	const unsignedSnapshot = (id: string) => wire((r, n) => n === 1
		? sse({ ...created(id), event_id: "e0" },
			start(0, { type: "thought", summary: [text("plan")] }), stop(0),
			start(1, output("OK")), stop(1),
			completed(id, [{ type: "thought", summary: [text("plan")] }, output("OK")]))
		: Response.json({ id, status: "completed", steps: [{ type: "thought", signature: "c2ln", summary: [text("plan")] }, output("OK")] }));
	const g25Snap = unsignedSnapshot("snap-25");
	const g25Res = await stream(g25Strict, hello, { apiKey: "offline", sessionId: "strict-25", fetch: g25Snap.fetch }).result();
	assert.equal(g25Res.stopReason, "stop");
	assert.equal(g25Snap.requests.filter(r => r.method === "GET").length, 0);
	const g38Snap = unsignedSnapshot("snap-38");
	const g38Res = await stream(g38NonStrict, hello, { apiKey: "offline", sessionId: "strict-38", fetch: g38Snap.fetch }).result();
	assert.equal(g38Res.stopReason, "stop");
	assert.equal(g38Snap.requests.filter(r => r.method === "GET").length, 1);
	assert.equal((g38Res.content[0] as { thinkingSignature?: string }).thinkingSignature, "c2ln");
});

test("null content, non-vision placeholders and deferred sibling tool images follow the target model", async () => {
	const messages: Message[] = [{ role: "user", content: [image, image], timestamp: 0 }, assistant([toolCall("a"), toolCall("b")]),
		receipt("a", [image, image]), receipt("b", [text("caption"), image]), user("go")];
	const body = await payload({ messages }, { ...model, input: ["text"] });
	assert.deepEqual(body.input[0], input("(image omitted: model does not support images)"));
	assert.deepEqual(body.input[4].result, [text("(tool image omitted: model does not support images)")]);
	assert.deepEqual(body.input[5].result, [text("caption\n(tool image omitted: model does not support images)")]);
	for (const id of ["gemini-3-flash-preview", "gemma-4-31b-it", "gemini-2.5-flash"]) {
		const { input: steps } = await payload({ messages }, { ...catalog(id), input: ["text", "image"] });
		if (id.startsWith("gemini-2")) {
			assert.deepEqual(steps.slice(3), [
				{ type: "function_result", name: "read", call_id: "a", result: [text("(see attached image)")] },
				{ type: "function_result", name: "read", call_id: "b", result: [text("caption")] },
				{ type: "user_input", content: [text("Tool result image:"), wireImage, wireImage, wireImage] }, input("go"),
			]);
		} else {
			const results = steps.filter((step: { type: string }) => step.type === "function_result");
			assert.deepEqual(results.map((step: { result: unknown }) => step.result), [[wireImage, wireImage], [text("caption"), wireImage]]);
			assert.deepEqual(steps.at(-1), input("go"));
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

test("continuations are scoped to endpoint, provider, API and compatible transcript, while chaining across models and agents", async () => {
	for (const patch of [{ baseUrl: "https://other.example/v1beta" }, { provider: "proxy" }, { api: "other-interactions" as Api }]) {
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

// Raw SSE bytes followed by a transport failure, as undici reports a reset socket.
function dropped(...events: object[]): Response {
	return new Response(new ReadableStream({
		start(controller) {
			controller.enqueue(new TextEncoder().encode(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("")));
			setTimeout(() => controller.error(new TypeError("terminated", { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) })), 0);
		},
	}), { headers: { "content-type": "text/event-stream" } });
}

function wire(respond: (request: Captured, n: number) => Response | Promise<Response>) {
	const requests: Captured[] = [];
	const fetch: FetchFunction = async (url, init) => {
		const request = new Request(url, init);
		const raw = await request.text();
		const captured = { url: request.url, headers: request.headers, body: raw ? JSON.parse(raw) : undefined, method: request.method };
		requests.push(captured);
		return respond(captured, requests.length);
	};
	return { requests, fetch };
}

const isCancel = (r: Captured) => r.method === "POST" && r.url.endsWith("/cancel");

test("a dropped background stream re-attaches after its cursor without repeating content, then keeps the chain", async () => {
	const mock = wire((r, n) => {
		if (n === 1) return dropped({ ...created("bg-1"), event_id: "e0" }, start(0, output("")), delta(0, { type: "text", text: "Hel" }, { event_id: "e1" }));
		if (r.method === "GET") {
			// Google replays the non-delta lifecycle events after the cursor.
			return sse(start(0, output("")), delta(0, { type: "text", text: "lo" }, { event_id: "e2" }), stop(0),
				completed("bg-1", [output("Hello")], "completed", { total_input_tokens: 9000, total_cached_tokens: 8000, total_output_tokens: 2 }));
		}
		return reply("next");
	});
	const options = { apiKey: "offline", sessionId: "resume", fetch: mock.fetch };
	const run = await collect(stream(model, hello, options));
	assert.equal(run.result.stopReason, "stop", run.result.errorMessage);
	assert.deepEqual(run.result.content, [text("Hello")]);
	assert.equal(run.events.filter(e => e.type === "text_delta").map(e => (e as { delta: string }).delta).join(""), "Hello");
	assert.deepEqual(run.types.filter(t => t === "start" || t === "text_start" || t === "text_end"), ["start", "text_start", "text_end"]);
	assert.equal(run.result.usage.cacheRead, 8000);
	const [post, resume] = mock.requests;
	assert.equal(post.body.background, true);
	assert.equal(post.body.store, true);
	assert.equal(resume.method, "GET");
	const url = new URL(resume.url);
	assert.equal(url.pathname, "/v1beta/interactions/bg-1");
	assert.equal(url.searchParams.get("stream"), "true");
	assert.equal(url.searchParams.get("last_event_id"), "e1");
	assert.equal(resume.headers.get("x-goog-api-key"), "offline");
	assert.deepEqual(run.result.diagnostics?.map(d => [d.type, d.details?.lastEventId]), [["google_stream_resumed", "e1"]]);
	assert.match(run.result.diagnostics![0].error!.message, /terminated: other side closed/);
	await stream(model, context(user("hello"), run.result, user("next")), options).result();
	assert.equal(mock.requests.at(-1)!.body.previous_interaction_id, "bg-1");
	assert.ok(!mock.requests.some(isCancel));
});

test("unresumable drops surface the transport error and cancel the orphaned background interaction", async () => {
	for (const [label, first, resume] of [
		// A delta without a cursor would be replayed by a resumed stream.
		["uncursored delta", () => dropped(created("bg"), start(0, output("")), delta(0, { type: "text", text: "partial" })), undefined],
		["rejected re-attach", () => dropped({ ...created("bg"), event_id: "e0" }),
			() => googleError(400, "Streaming retrieval of interactions is not supported for this model")],
	] as const) {
		const mock = wire((r, n) => n === 1 ? first() : isCancel(r) ? Response.json({ id: "bg", status: "cancelled" }) : resume!());
		const result = await stream(model, hello, { apiKey: "offline", sessionId: label, fetch: mock.fetch }).result();
		await sleep(5);
		assert.equal(result.stopReason, "error", label);
		assert.equal(result.errorMessage, "terminated: other side closed (UND_ERR_SOCKET)", label);
		assert.equal(mock.requests.filter(r => r.method === "GET").length, resume ? 1 : 0, label);
		const cancel = mock.requests.filter(isCancel);
		assert.equal(cancel.length, 1, label);
		assert.equal(new URL(cancel[0].url).pathname, "/v1beta/interactions/bg/cancel");
	}
	// Without storage or on a proxy, streams stay plain: nothing to re-attach or cancel.
	for (const [label, target, options] of [["stateless", model, {}], ["proxy", { ...model, baseUrl: "https://proxy.example/v1beta" }, { sessionId: "proxy" }]] as const) {
		const mock = wire(() => dropped({ ...created("plain"), event_id: "e0" }));
		const result = await stream(target, hello, { apiKey: "offline", fetch: mock.fetch, ...options }).result();
		await sleep(5);
		assert.equal(result.errorMessage, "terminated: other side closed (UND_ERR_SOCKET)", label);
		assert.equal(mock.requests.length, 1, label);
		assert.equal(mock.requests[0].body.background, undefined, label);
	}
	// A clean end of stream without a terminal status is a drop too.
	const eof = wire((r, n) => n === 1 ? sse({ ...created("eof"), event_id: "e0" }) : sse(completed("eof", [output("done")])));
	const recovered = await stream(model, hello, { apiKey: "offline", sessionId: "eof", fetch: eof.fetch }).result();
	assert.equal(recovered.stopReason, "stop", recovered.errorMessage);
	assert.deepEqual(recovered.content, [text("done")]);
	assert.equal(new URL(eof.requests[1].url).searchParams.get("last_event_id"), "e0");
});

test("aborting a background turn cancels it server-side; failed and aborted turns keep the continuation", async () => {
	const live = new AbortController();
	const mock = wire((r, n) => {
		if (n === 1) return reply("one");
		if (isCancel(r)) return Response.json({});
		if (n === 2) return new Response(new ReadableStream({ start(c) {
			c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ ...created("two"), event_id: "e0" })}\n\ndata: ${JSON.stringify(start(0, output("par")))}\n\n`));
		} }));
		if (n === 4) return sse(start(0, output("half")), streamError("unavailable", "This model is currently experiencing high demand."));
		return reply("after-" + n);
	});
	const options = { apiKey: "offline", sessionId: "keep", fetch: mock.fetch };
	const first = await stream(model, hello, options).result();
	const ctx = context(user("hello"), first, user("two"));
	const response = stream(model, ctx, { ...options, signal: live.signal });
	for await (const event of response) if (event.type === "text_delta") live.abort();
	assert.equal((await response.result()).stopReason, "aborted");
	await sleep(5);
	assert.equal(new URL(mock.requests[2].url).pathname, "/v1beta/interactions/two/cancel");
	const failed = await stream(model, ctx, options).result();
	assert.match(failed.errorMessage!, /high demand/);
	assert.equal(mock.requests[3].body.previous_interaction_id, "one");
	assert.equal(mock.requests.filter(isCancel).length, 1);
	await stream(model, ctx, options).result();
	assert.equal(mock.requests[4].body.previous_interaction_id, "one");
	assert.deepEqual(mock.requests[4].body.input, [input("two")]);
});

test("re-attach attempts stay bounded when replays only repeat lifecycle events, and background creation is never replayed blind", async () => {
	const status = { event_type: "interaction.status_update", interaction_id: "loop", status: "in_progress" };
	const loop = wire((r, n) => n === 1 ? dropped({ ...created("loop"), event_id: "e0" }) : isCancel(r) ? Response.json({}) : dropped(status));
	const stuck = await stream(model, hello, { apiKey: "offline", sessionId: "loop", fetch: loop.fetch, maxRetryDelayMs: 1 }).result();
	await sleep(5);
	assert.equal(stuck.stopReason, "error");
	assert.match(stuck.errorMessage!, /terminated/);
	assert.equal(loop.requests.filter(r => r.method === "GET").length, 4);
	assert.ok(loop.requests.filter(r => r.method === "GET").every(r => new URL(r.url).searchParams.get("last_event_id") === "e0"));
	assert.equal(loop.requests.filter(isCancel).length, 1);

	// Every re-attach that moves the cursor earns a fresh budget, however many drops it takes.
	const flaky = wire((r, n) => {
		if (n === 1) return dropped({ ...created("flaky"), event_id: "e0" }, start(0, output("")));
		if (n < 8) return dropped(delta(0, { type: "text", text: String(n) }, { event_id: "e" + n }));
		return sse(stop(0), completed("flaky", [output("234567")]));
	});
	const patient = await stream(model, hello, { apiKey: "offline", sessionId: "flaky", fetch: flaky.fetch, maxRetryDelayMs: 1 }).result();
	assert.equal(patient.stopReason, "stop", patient.errorMessage);
	assert.deepEqual(patient.content, [text("234567")]);
	assert.equal(flaky.requests.filter(r => r.method === "GET").length, 7);

	// Lost before headers: Google may already run the first POST, so a background creation is not re-sent.
	const reset = () => { throw new TypeError("fetch failed", { cause: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }) }); };
	const blind = wire((_r, n) => n === 1 ? reset() : reply());
	const lost = await stream(model, hello, { apiKey: "offline", sessionId: "blind", fetch: blind.fetch, maxRetries: 3 }).result();
	assert.equal(lost.errorMessage, "fetch failed: socket hang up (ECONNRESET)");
	assert.equal(blind.requests.length, 1);
	// An HTTP rejection proves nothing started; plain streams keep replaying transport failures.
	for (const [label, options, first] of [["background 503", { sessionId: "rejected" }, () => googleError(503, "busy", { "retry-after-ms": "1" })],
		["plain reset", {}, reset]] as const) {
		const mock = wire((_r, n) => n === 1 ? first() : reply());
		const result = await stream(model, hello, { apiKey: "offline", fetch: mock.fetch, maxRetries: 1, ...options }).result();
		assert.equal(result.stopReason, "stop", label);
		assert.equal(mock.requests.length, 2, label);
	}
});

test("drops inside an event or after a terminal status, and throwing hooks, settle background turns correctly", async () => {
	// A clean close in the middle of a frame drops the stream; the partial event was never applied.
	const cut = wire((_r, n) => n === 1
		? new Response(`data: ${JSON.stringify({ ...created("cut"), event_id: "e0" })}\n\ndata: {"event_type":"step.de`)
		: sse(start(0, output("whole")), completed("cut", [output("whole")])));
	const whole = await stream(model, hello, { apiKey: "offline", sessionId: "cut", fetch: cut.fetch, maxRetryDelayMs: 1 }).result();
	assert.equal(whole.stopReason, "stop", whole.errorMessage);
	assert.deepEqual(whole.content, [text("whole")]);
	assert.equal(new URL(cut.requests[1].url).searchParams.get("last_event_id"), "e0");

	// A server-reported failure or cancellation is final: keep that reason, do not re-attach or cancel.
	for (const [status, reason] of [["failed", "error"], ["cancelled", "aborted"]] as const) {
		const mock = wire(() => dropped({ ...created("done"), event_id: "e0" }, start(0, output("done")),
			{ event_type: "interaction.status_update", interaction_id: "done", status }));
		const result = await stream(model, hello, { apiKey: "offline", sessionId: "terminal-" + status, fetch: mock.fetch }).result();
		await sleep(5);
		assert.equal(result.stopReason, reason, result.errorMessage);
		assert.deepEqual(result.content, [text("done")]);
		assert.equal(mock.requests.length, 1, status);
	}
	// A non-error status_update before interaction.completed may still await the final snapshot
	// for steps or usage: re-attach to fetch it, and fail closed (without cancelling) if it cannot.
	const statusDone = { event_type: "interaction.status_update", interaction_id: "snap", status: "completed" };
	const recoveredSnap = wire((_r, n) => n === 1
		? dropped({ ...created("snap"), event_id: "e0" }, statusDone)
		: sse(completed("snap", [output("from snapshot")], "completed")));
	const snap = await stream(model, hello, { apiKey: "offline", sessionId: "snap-ok", fetch: recoveredSnap.fetch, maxRetryDelayMs: 1 }).result();
	assert.equal(snap.stopReason, "stop", snap.errorMessage);
	assert.deepEqual(snap.content, [text("from snapshot")]);
	assert.equal(recoveredSnap.requests.filter(r => r.method === "GET").length, 1);
	const lostSnap = wire((r, n) => {
		if (n === 1) {
			return dropped({ ...created("snap"), event_id: "e0" }, statusDone);
		}
		if (isCancel(r)) {
			return Response.json({});
		}
		return googleError(404, "Interaction not found");
	});
	const incomplete = await stream(model, hello, { apiKey: "offline", sessionId: "snap-lost", fetch: lostSnap.fetch, maxRetryDelayMs: 1 }).result();
	await sleep(5);
	assert.equal(incomplete.stopReason, "error");
	assert.equal(lostSnap.requests.filter(isCancel).length, 0);

	// A hook that throws on the creation event still leaves a known ID to cancel; one that
	// throws on a server error event must not cancel the already failed interaction.
	for (const [label, events, throwOn, cancels] of [
		["created", [{ ...created("hooked"), event_id: "e0" }], "interaction.created", 1],
		["error", [{ ...created("hooked"), event_id: "e0" }, streamError("unavailable", "busy")], "error", 0],
	] as const) {
		const mock = wire((r, n) => n === 1 ? sse(...events) : Response.json({}));
		const result = await stream(model, hello, { apiKey: "offline", sessionId: "hook-" + label, fetch: mock.fetch,
			onProviderStreamEvent: event => { if ((event as { event_type: string }).event_type === throwOn) throw new Error("hook failed"); } }).result();
		await sleep(5);
		assert.equal(result.errorMessage, "hook failed", label);
		assert.equal(mock.requests.filter(isCancel).length, cancels, label);
	}

	// A throwing response observer on the re-attach request is reported, not retried away.
	let responses = 0;
	const observed = wire((r, n) => n === 1 ? dropped({ ...created("observed"), event_id: "e0" }) : isCancel(r) ? Response.json({}) : reply("observed"));
	const result = await stream(model, hello, { apiKey: "offline", sessionId: "observed", fetch: observed.fetch, maxRetryDelayMs: 1,
		onResponse() { if (++responses === 2) throw new Error("observer failed"); } }).result();
	await sleep(5);
	assert.equal(result.errorMessage, "observer failed");
	assert.equal(observed.requests.filter(r => r.method === "GET").length, 1);
	assert.equal(observed.requests.filter(isCancel).length, 1);
});

test("overlapping failed turns keep the continuation, while cleanup and server rejections retire it", async () => {
	const first = await stream(model, hello, { apiKey: "offline", sessionId: "overlap", fetch: async () => reply("one") }).result();
	const ctx = context(user("hello"), first, user("two"));
	const busy = () => sse(start(0, output("half")), streamError("unavailable", "This model is currently experiencing high demand."));
	for (const cleanup of [false, true]) {
		clearGoogleInteractionState();
		await stream(model, hello, { apiKey: "offline", sessionId: "overlap", fetch: async () => reply("one") }).result();
		const ready = gate(), release = gate();
		const mock = wire(async (_r, n) => {
			if (n === 1) { ready.resolve(); await release.promise; }
			return n <= 2 ? busy() : reply("after");
		});
		const options = { apiKey: "offline", sessionId: "overlap", fetch: mock.fetch };
		const a = stream(model, ctx, options).result();
		await ready.promise;
		const b = await stream(model, ctx, options).result();
		if (cleanup) cleanupSessionResources("overlap");
		release.resolve();
		assert.match((await a).errorMessage!, /high demand/);
		assert.match(b.errorMessage!, /high demand/);
		assert.deepEqual(mock.requests.slice(0, 2).map(r => r.body.previous_interaction_id), ["one", undefined]);
		await stream(model, ctx, options).result();
		assert.equal(mock.requests[2].body.previous_interaction_id, cleanup ? undefined : "one", `cleanup=${cleanup}`);
	}
	for (const rejection of [
		() => sse(start(0, output("x")), streamError("invalid_argument", "The previous interaction has expired")),
		() => sse(start(0, output("x")), streamError("not_found", "gone")),
		() => sse({ event_type: "interaction.completed", interaction: { id: "f", status: "failed", error: { message: "Previous interaction not found" } } }),
	]) {
		clearGoogleInteractionState();
		const mock = wire((_r, n) => n === 1 ? reply("one") : n === 2 ? rejection() : reply("fresh"));
		const options = { apiKey: "offline", sessionId: "rejected", fetch: mock.fetch };
		const one = await stream(model, hello, options).result();
		const next = context(user("hello"), one, user("two"));
		assert.equal((await stream(model, next, options).result()).stopReason, "error");
		assert.equal(mock.requests[1].body.previous_interaction_id, "one");
		await stream(model, next, options).result();
		assert.equal(mock.requests[2].body.previous_interaction_id, undefined);
	}
});

test("replays of already applied cursors are skipped and never refill the budget; incomplete tool requests are re-read", async () => {
	// Every re-attach replays the same old events: nothing new, so the budget runs out and nothing repeats.
	const replay = wire((r, n) => {
		if (n === 1) {
			return dropped({ ...created("old"), event_id: "e0" }, start(0, output("")), delta(0, { type: "text", text: "a" }, { event_id: "e1" }));
		}
		if (isCancel(r)) {
			return Response.json({});
		}
		return dropped(delta(0, { type: "text", text: "a" }, { event_id: "e0" }), delta(0, { type: "text", text: "a" }, { event_id: "e1" }));
	});
	const events: string[] = [];
	const stale = stream(model, hello, { apiKey: "offline", sessionId: "old", fetch: replay.fetch, maxRetryDelayMs: 1,
		onProviderStreamEvent: event => { events.push((event as { event_id?: string }).event_id ?? "-"); } });
	const staleRun = await collect(stale);
	await sleep(5);
	assert.equal(staleRun.result.stopReason, "error");
	assert.equal(replay.requests.filter(r => r.method === "GET").length, 4);
	assert.equal(staleRun.events.filter(e => e.type === "text_delta").length, 1);
	assert.deepEqual(events, ["e0", "-", "e1"]);
	assert.equal(replay.requests.filter(isCancel).length, 1);

	// requires_action arrived but the call's arguments live only in the final snapshot: re-read it.
	const callStart = start(0, { type: "function_call", id: "c1", name: "read" });
	const action = { event_type: "interaction.status_update", interaction_id: "act", status: "requires_action" };
	const tools = wire((r, n) => n === 1 ? dropped({ ...created("act"), event_id: "e0" }, callStart, action)
		: sse(completed("act", [call("c1", "read", { id: "x" })], "requires_action")));
	const resolved = await stream(model, hello, { apiKey: "offline", sessionId: "act", fetch: tools.fetch, maxRetryDelayMs: 1 }).result();
	assert.equal(resolved.stopReason, "toolUse", resolved.errorMessage);
	assert.deepEqual(resolved.content, [toolCall("c1")].map(c => ({ ...c, arguments: { id: "x" } })));
	// If the snapshot cannot be re-read, fail rather than hand over a call without arguments.
	const gone = wire((_r, n) => n === 1 ? dropped({ ...created("act"), event_id: "e0" }, callStart, action) : googleError(404, "Interaction not found"));
	const broken = await stream(model, hello, { apiKey: "offline", sessionId: "gone", fetch: gone.fetch, maxRetryDelayMs: 1 }).result();
	assert.equal(broken.stopReason, "error");
	assert.equal(broken.diagnostics?.at(-1)?.type, "google_stream_resume_failed");
	// A request for action without any call is not deliverable either.
	const empty = wire((_r, n) => n === 1 ? dropped({ ...created("act"), event_id: "e0" }, action) : googleError(404, "Interaction not found"));
	assert.equal((await stream(model, hello, { apiKey: "offline", sessionId: "empty", fetch: empty.fetch, maxRetryDelayMs: 1 }).result()).stopReason, "error");
});

test("background framing, completion hooks, gateway errors and observers that throw strings are handled conservatively", async () => {
	// SSE discards an unterminated event at end of input; a background stream re-reads it after the cursor.
	const unterminated = wire((_r, n) => n === 1
		? new Response(`data: ${JSON.stringify({ ...created("frame"), event_id: "e0" })}\n\ndata: ${JSON.stringify(start(0, output("cut")))}`)
		: sse(start(0, output("whole")), completed("frame", [output("whole")])));
	const framed = await stream(model, hello, { apiKey: "offline", sessionId: "frame", fetch: unterminated.fetch, maxRetryDelayMs: 1 }).result();
	assert.equal(framed.stopReason, "stop", framed.errorMessage);
	assert.deepEqual(framed.content, [text("whole")]);

	// A hook failing on the completion event must not cancel the finished interaction.
	const finished = wire((r, n) => n === 1 ? sse({ ...created("fin"), event_id: "e0" }, completed("fin", [output("ok")])) : Response.json({}));
	const hooked = await stream(model, hello, { apiKey: "offline", sessionId: "fin", fetch: finished.fetch,
		onProviderStreamEvent: event => { if ((event as { event_type: string }).event_type === "interaction.completed") throw new Error("hook failed"); } }).result();
	await sleep(5);
	assert.equal(hooked.errorMessage, "hook failed");
	assert.equal(finished.requests.filter(isCancel).length, 0);

	// A gateway timeout does not prove the creation never started.
	const gateway = wire((_r, n) => n === 1 ? googleError(504, "Deadline exceeded", { "retry-after-ms": "1" }) : reply());
	const timedOut = await stream(model, hello, { apiKey: "offline", sessionId: "gateway", fetch: gateway.fetch, maxRetries: 2 }).result();
	assert.match(timedOut.errorMessage!, /504/);
	assert.equal(gateway.requests.length, 1);

	// A re-attach rejection carrying x-should-retry: false stops immediately instead of retrying.
	const stopRetry = wire((r, n) => n === 1 ? dropped({ ...created("stop"), event_id: "e0" })
		: isCancel(r) ? Response.json({}) : googleError(503, "do not retry", { "x-should-retry": "false" }));
	const stopped = await stream(model, hello, { apiKey: "offline", sessionId: "stop-retry", fetch: stopRetry.fetch, maxRetryDelayMs: 1, maxRetries: 3 }).result();
	await sleep(5);
	assert.equal(stopped.stopReason, "error");
	assert.equal(stopRetry.requests.filter(r => r.method === "GET").length, 1);
	assert.equal(stopRetry.requests.filter(isCancel).length, 1);

	// Observers may throw any value, even when cancelling the rejected body also fails;
	// the re-attach loop must report the observer's error instead of retrying past it.
	let responses = 0;
	const observed = wire((r, n) => {
		if (n === 1) return dropped({ ...created("str"), event_id: "e0" });
		if (isCancel(r)) return Response.json({});
		return new Response(new ReadableStream({ cancel() { throw new Error("body already broken"); } }));
	});
	const result = await stream(model, hello, { apiKey: "offline", sessionId: "str", fetch: observed.fetch, maxRetryDelayMs: 1, maxRetries: 3,
		onResponse() { if (++responses === 2) throw "observer said stop"; } }).result();
	assert.equal(result.errorMessage, "observer said stop");
	assert.equal(observed.requests.filter(r => r.method === "GET").length, 1);
});

test("continuation hand-back respects other sessions' cleanup, newer loans and non-continuation errors", async () => {
	const busy = () => sse(start(0, output("half")), streamError("unavailable", "This model is currently experiencing high demand."));
	// Cleaning up another session does not stop this one from keeping its link.
	const mock = wire((_r, n) => n === 1 ? reply("one") : n === 2 ? busy() : reply("after"));
	const options = { apiKey: "offline", sessionId: "mine", fetch: mock.fetch };
	const one = await stream(model, hello, options).result();
	const ctx = context(user("hello"), one, user("two"));
	const failing = stream(model, ctx, options).result();
	cleanupSessionResources("someone-else");
	await failing;
	await stream(model, ctx, options).result();
	assert.equal(mock.requests[2].body.previous_interaction_id, "one");

	// An older failed turn must not displace a newer link that another turn has on loan.
	clearGoogleInteractionState();
	const holdA = gate(), holdC = gate(), readyA = gate(), readyC = gate();
	const chain = wire(async (r, n) => {
		const id = r.body?.previous_interaction_id;
		if (n === 1) return reply("one");
		if (id === "one") {
			readyA.resolve();
			await holdA.promise;
			return busy();
		}
		if (id === "m") {
			const firstRequestForM = chain.requests.filter(request => request.body?.previous_interaction_id === "m").length === 1;
			if (firstRequestForM) {
				readyC.resolve();
				await holdC.promise;
				return busy();
			}
			return reply("d");
		}
		return reply("m");
	});
	const shared = { apiKey: "offline", sessionId: "loan", fetch: chain.fetch };
	const first = await stream(model, hello, shared).result();
	const base = context(user("hello"), first, user("two"));
	const a = stream(model, base, shared).result();
	await readyA.promise;
	const middle = await stream(model, base, shared).result();
	assert.equal(middle.responseId, "m");
	const next = context(user("hello"), first, user("two"), middle, user("three"));
	const c = stream(model, next, shared).result();
	await readyC.promise;
	holdA.resolve();
	await a;
	holdC.resolve();
	await c;
	await stream(model, next, shared).result();
	assert.equal(chain.requests.at(-1)!.body.previous_interaction_id, "m");

	// Expired credentials say nothing about the previous interaction.
	clearGoogleInteractionState();
	const auth = wire((_r, n) => n === 1 ? reply("one") : n === 2 ? googleError(401, "API key expired. Please renew the API key.") : reply("ok"));
	const authOptions = { apiKey: "offline", sessionId: "auth", fetch: auth.fetch };
	const seed = await stream(model, hello, authOptions).result();
	const after = context(user("hello"), seed, user("two"));
	assert.match((await stream(model, after, authOptions).result()).errorMessage!, /expired/);
	await stream(model, after, authOptions).result();
	assert.equal(auth.requests[2].body.previous_interaction_id, "one");
});

test("background turns hydrate dropped tool arguments, calls, thought signatures and empty completions from GET /interactions/{id}", async () => {
	// 1. Mixed parallel calls: c1 omits arguments_delta, c2 streams normally; GET includes input prefix.
	const mixed = wire((r, n) => {
		if (n === 1) return sse(
			{ ...created("bg-mix"), event_id: "e0" },
			start(0, { type: "thought" }), delta(0, { type: "thought_signature", signature: "YWJj" }, { event_id: "e1" }), stop(0),
			start(1, call("c1", "write")), stop(1),
			start(2, call("c2", "write")), delta(2, { type: "arguments_delta", arguments: '{"path":"b.py"}' }, { event_id: "e2" }), stop(2),
			{ event_type: "interaction.completed", interaction: { id: "bg-mix", status: "requires_action" } },
		);
		if (r.method === "GET") {
			return Response.json({
				id: "bg-mix", status: "requires_action",
				steps: [input("hello"), { type: "thought", signature: "YWJj" },
					call("c1", "write", { path: "a.py", content: "print(1)" }), call("c2", "write", { path: "b.py" })],
			});
		}
		return reply("after-mix");
	});
	const mixOpts = { apiKey: "offline", sessionId: "hydrate-mix", fetch: mixed.fetch };
	const mixRun = await collect(stream(model, hello, mixOpts));
	assert.equal(mixRun.result.stopReason, "toolUse", mixRun.result.errorMessage);
	const mixCalls = mixRun.result.content.filter(b => b.type === "toolCall");
	assert.deepEqual(mixCalls, [
		{ type: "toolCall", id: "c1", name: "write", arguments: { path: "a.py", content: "print(1)" } },
		{ type: "toolCall", id: "c2", name: "write", arguments: { path: "b.py" } },
	]);
	// c2 closed on step.stop and was not emitted twice; c1 hydrated and emitted once.
	assert.deepEqual(mixRun.events.filter(e => e.type === "toolcall_end").map(e => [e.toolCall.id, e.toolCall.arguments]), [
		["c2", { path: "b.py" }], ["c1", { path: "a.py", content: "print(1)" }],
	]);
	assert.deepEqual(mixRun.result.diagnostics?.map(d => [d.type, d.details]), [
		["google_interaction_hydrated", { interactionId: "bg-mix", attempt: 1, recoveredArguments: 1 }],
	]);
	const getReq = mixed.requests[1];
	assert.equal(getReq.method, "GET");
	assert.equal(new URL(getReq.url).pathname, "/v1beta/interactions/bg-mix");
	assert.equal(new URL(getReq.url).search, "");
	assert.equal(getReq.headers.get("accept"), "application/json");
	assert.equal(getReq.headers.has("content-type"), false);
	// Continuation prefix hash matches the hydrated assistant turn.
	await stream(model, context(user("hello"), mixRun.result, receipt("c1", [text("ok")]), receipt("c2", [text("ok")])), mixOpts).result();
	assert.equal(mixed.requests[2].body.previous_interaction_id, "bg-mix");

	// 2. Healthy turn where arguments_delta arrives makes zero GET calls.
	const healthy = wire(() => sse(
		{ ...created("bg-ok"), event_id: "e0" },
		start(0, call("ok-1", "read")), delta(0, { type: "arguments_delta", arguments: '{"id":"1"}' }, { event_id: "e1" }), stop(0),
		{ event_type: "interaction.completed", interaction: { id: "bg-ok", status: "requires_action" } },
	));
	const healthyRes = await stream(model, hello, { apiKey: "offline", sessionId: "hydrate-healthy", fetch: healthy.fetch }).result();
	assert.equal(healthyRes.stopReason, "toolUse");
	assert.equal(healthy.requests.length, 1);

	// 3. Multi-turn input with historical function_call + genuine zero-argument tool call: old calls never leak and {} succeeds cleanly.
	const zeroArg = wire((r, n) => n === 1
		? sse({ ...created("bg-zero"), event_id: "e0" }, start(0, { type: "thought" }),
			delta(0, { type: "thought_signature", signature: "YWJj" }, { event_id: "e1" }), stop(0),
			start(1, call("ping-1", "ping")), stop(1),
			{ event_type: "interaction.completed", interaction: { id: "bg-zero", status: "requires_action" } })
		: Response.json({
			id: "bg-zero", status: "requires_action",
			steps: [input("first"), call("old-call", "read", { id: "stale" }),
				{ type: "function_result", call_id: "old-call", name: "read", result: [text("old")] }, output("done"),
				input("ping now"), { type: "thought", signature: "YWJj" }, call("ping-1", "ping", {})],
		}));
	const history = context(user("first"), assistant([toolCall("old-call")]), receipt("old-call", [text("old")]), assistant([text("done")]), user("ping now"));
	const zeroRes = await stream(model, history, { apiKey: "offline", sessionId: "hydrate-zero", fetch: zeroArg.fetch }).result();
	assert.equal(zeroRes.stopReason, "toolUse", zeroRes.errorMessage);
	assert.deepEqual(zeroRes.content.filter(b => b.type === "toolCall"), [{ type: "toolCall", id: "ping-1", name: "ping", arguments: {} }]);
	assert.equal(zeroRes.diagnostics, undefined);
	assert.equal(zeroArg.requests.filter(r => r.method === "GET").length, 1);

	// 4. Dropped function_call step, missing thought_signature, and empty completed response are all hydrated.
	const missingAll = wire((r, n) => n === 1
		? sse({ ...created("bg-miss"), event_id: "e0" }, start(0, { type: "thought", summary: [text("plan")] }), stop(0),
			{ event_type: "interaction.completed", interaction: { id: "bg-miss", status: "requires_action" } })
		: Response.json({
			id: "bg-miss", status: "requires_action",
			steps: [input("hello"), { type: "thought", signature: "c2ln", summary: [text("plan")] }, call("late-1", "write", { path: "z.py" })],
		}));
	const missRun = await collect(stream(model, hello, { apiKey: "offline", sessionId: "hydrate-miss", fetch: missingAll.fetch }));
	assert.equal(missRun.result.stopReason, "toolUse", missRun.result.errorMessage);
	assert.deepEqual(missRun.result.content, [
		{ type: "thinking", thinking: "plan", thinkingSignature: "c2ln" },
		{ type: "toolCall", id: "late-1", name: "write", arguments: { path: "z.py" } },
	]);
	assert.deepEqual(missRun.result.diagnostics?.[0].details, { interactionId: "bg-miss", attempt: 1, recoveredCalls: 1, recoveredSignatures: 1 });

	const emptyText = wire((r, n) => n === 1
		? sse({ ...created("bg-empty"), event_id: "e0" }, { event_type: "interaction.completed", interaction: { id: "bg-empty", status: "completed" } })
		: Response.json({ id: "bg-empty", status: "completed", usage: { total_input_tokens: 10, total_output_tokens: 3 },
			steps: [input("hello"), output("from get")] }));
	const emptyRes = await stream(model, hello, { apiKey: "offline", sessionId: "hydrate-empty", fetch: emptyText.fetch }).result();
	assert.equal(emptyRes.stopReason, "stop", emptyRes.errorMessage);
	assert.deepEqual(emptyRes.content, [text("from get")]);
	assert.equal(emptyRes.usage.output, 3);
	assert.deepEqual(emptyRes.diagnostics?.[0].details, { interactionId: "bg-empty", attempt: 1, recoveredText: 1 });

	// 5. Mid-stream drop + SSE resume + snapshot hydration compose seamlessly.
	const dropAndHydrate = wire((r, n) => {
		if (n === 1) return dropped({ ...created("bg-combo"), event_id: "e0" });
		if (r.method === "GET" && new URL(r.url).searchParams.get("stream") === "true") {
			return sse(start(0, call("combo-1", "write")), stop(0),
				{ event_type: "interaction.completed", interaction: { id: "bg-combo", status: "requires_action" } });
		}
		return Response.json({ id: "bg-combo", status: "requires_action", steps: [input("hello"), call("combo-1", "write", { path: "combo.ts" })] });
	});
	const comboRes = await stream(model, hello, { apiKey: "offline", sessionId: "hydrate-combo", fetch: dropAndHydrate.fetch, maxRetryDelayMs: 1 }).result();
	assert.equal(comboRes.stopReason, "toolUse", comboRes.errorMessage);
	assert.deepEqual(comboRes.content, [{ type: "toolCall", id: "combo-1", name: "write", arguments: { path: "combo.ts" } }]);
	assert.deepEqual(comboRes.diagnostics?.map(d => d.type), ["google_stream_resumed", "google_interaction_hydrated"]);
});

test("snapshot hydration retries transient errors and eventual consistency, and fails closed without breaking continuations", async () => {
	// 1. Retries 503, in_progress lag, and partial replica missing a streamed call ID before succeeding on attempt 4.
	const flaky = wire((r, n) => {
		if (n === 1) return sse(
			{ ...created("bg-lag"), event_id: "e0" },
			start(0, call("c1", "write")), stop(0),
			start(1, call("c2", "write")), delta(1, { type: "arguments_delta", arguments: '{"path":"b"}' }, { event_id: "e1" }), stop(1),
			{ event_type: "interaction.completed", interaction: { id: "bg-lag", status: "requires_action" } },
		);
		if (n === 2) return googleError(503, "temporarily busy", { "retry-after-ms": "1" });
		if (n === 3) return Response.json({ id: "bg-lag", status: "in_progress", steps: [input("hello")] });
		if (n === 4) return Response.json({ id: "bg-lag", status: "requires_action", steps: [input("hello"), call("c2", "write", { path: "b" })] });
		return Response.json({ id: "bg-lag", status: "requires_action",
			steps: [input("hello"), call("c1", "write", { path: "a" }), call("c2", "write", { path: "b" })] });
	});
	const lagRes = await stream(model, hello, { apiKey: "offline", sessionId: "hydrate-lag", fetch: flaky.fetch, maxRetryDelayMs: 1 }).result();
	assert.equal(lagRes.stopReason, "toolUse", lagRes.errorMessage);
	assert.deepEqual(lagRes.content.map(b => b.type === "toolCall" ? b.arguments : null), [{ path: "a" }, { path: "b" }]);
	assert.deepEqual(lagRes.diagnostics?.map(d => [d.type, d.details?.attempt]), [
		["google_interaction_hydrate_failed", 1], ["google_interaction_hydrated", 4],
	]);

	// 2. Definitive 404 on hydration GET fails closed without cancelling, without fallback double-POST, and preserves previous_interaction_id.
	for (const [label, turnTwoStream] of [
		["missing tool args", () => sse({ ...created("turn-2"), event_id: "e0" }, start(0, call("c1", "read")), stop(0),
			{ event_type: "interaction.completed", interaction: { id: "turn-2", status: "requires_action" } })],
		["empty completed response", () => sse({ ...created("turn-2"), event_id: "e0" },
			{ event_type: "interaction.completed", interaction: { id: "turn-2", status: "completed" } })],
	] as const) {
		clearGoogleInteractionState();
		const mock = wire((r, n) => {
			if (n === 1) return reply("prev-1");
			if (n === 2) return turnTwoStream();
			if (r.method === "GET") return googleError(404, "Interaction not found", {}, "NOT_FOUND");
			if (isCancel(r)) return Response.json({});
			return reply("turn-3");
		});
		const opts = { apiKey: "offline", sessionId: "hydrate-404", fetch: mock.fetch, maxRetryDelayMs: 1 };
		const first = await stream(model, hello, opts).result();
		const next = context(user("hello"), first, user("two"));
		const failed = await stream(model, next, opts).result();
		await sleep(5);
		assert.equal(failed.stopReason, "error", label);
		assert.match(failed.errorMessage!, /404/, label);
		assert.equal(mock.requests.filter(r => r.method === "GET").length, 1, label);
		assert.equal(mock.requests.filter(isCancel).length, 0, label);
		assert.equal(mock.requests.filter(r => r.method === "POST").length, 2, label);
		assert.equal(failed.diagnostics?.at(-1)?.type, "google_interaction_hydrate_failed", label);
		// Next retry still continues from prev-1.
		await stream(model, next, opts).result();
		assert.equal(mock.requests.at(-1)!.body.previous_interaction_id, "prev-1", label);
	}

	// 3. Throwing onResponse observer on hydration GET propagates immediately without retrying.
	let responses = 0;
	const obs = wire((r, n) => n === 1
		? sse({ ...created("bg-obs"), event_id: "e0" }, start(0, call("c1", "read")), stop(0),
			{ event_type: "interaction.completed", interaction: { id: "bg-obs", status: "requires_action" } })
		: Response.json({ id: "bg-obs", status: "requires_action", steps: [input("hello"), call("c1", "read", { id: "x" })] }));
	const obsRes = await stream(model, hello, { apiKey: "offline", sessionId: "hydrate-obs", fetch: obs.fetch, maxRetryDelayMs: 1,
		onResponse() { if (++responses === 2) throw new Error("hydrate observer boom"); } }).result();
	assert.equal(obsRes.stopReason, "error");
	assert.equal(obsRes.errorMessage, "hydrate observer boom");
	assert.equal(obs.requests.filter(r => r.method === "GET").length, 1);
});

test("hydration recovers truncated args, empty text blocks, shifted anonymous calls, partial echoes, multi-thoughts and body aborts", async () => {
	// 1. Truncated arguments_delta stays open on step.stop and is replaced by GET snapshot (both suffix and reordered keys).
	for (const [label, partial, storedArgs] of [
		["prefix-suffix", '{"path":"sto', { path: "stored.txt" }],
		["reordered-keys", '{"path":"a.py","content":', { content: "print(1)", path: "a.py" }],
	] as const) {
		const mock = wire((r, n) => n === 1
			? sse({ ...created("bg-trunc"), event_id: "e0" },
				start(0, call("c1", "write")), delta(0, { type: "arguments_delta", arguments: partial }, { event_id: "e1" }), stop(0),
				{ event_type: "interaction.completed", interaction: { id: "bg-trunc", status: "requires_action" } })
			: Response.json({ id: "bg-trunc", status: "requires_action", steps: [input("hello"), call("c1", "write", storedArgs)] }));
		const run = await collect(stream(model, hello, { apiKey: "offline", sessionId: "trunc-" + label, fetch: mock.fetch }));
		assert.equal(run.result.stopReason, "toolUse", label);
		const [tc] = run.result.content.filter(b => b.type === "toolCall");
		assert.deepEqual(tc.arguments, storedArgs, label);
		assert.equal(tc.argumentsError, undefined, label);
		assert.equal(run.events.filter(e => e.type === "toolcall_end").length, 1, label);
		assert.equal(mock.requests.filter(r => r.method === "GET").length, 1, label);
		assert.deepEqual(run.result.diagnostics?.[0].details, { interactionId: "bg-trunc", attempt: 1, recoveredArguments: 1 }, label);
	}

	// 2. Empty model_output placeholder (start+stop with "") hydrates into the same text block once; lagging input-only GET retries or fails closed.
	const emptyBlock = wire((r, n) => {
		if (n === 1) {
			return sse({ ...created("bg-empty-blk"), event_id: "e0" }, start(0, output("")), stop(0),
				{ event_type: "interaction.completed", interaction: { id: "bg-empty-blk", status: "completed" } });
		}
		if (n === 2) {
			return Response.json({ id: "bg-empty-blk", status: "completed", steps: [input("hello")] });
		}
		return Response.json({ id: "bg-empty-blk", status: "completed", steps: [input("hello"), output("ready")] });
	});
	const emptyBlkRun = await collect(stream(model, hello, { apiKey: "offline", sessionId: "empty-blk", fetch: emptyBlock.fetch, maxRetryDelayMs: 1 }));
	assert.equal(emptyBlkRun.result.stopReason, "stop", emptyBlkRun.result.errorMessage);
	assert.deepEqual(emptyBlkRun.result.content, [text("ready")]);
	assert.deepEqual(emptyBlkRun.types, ["start", "text_start", "text_delta", "text_end", "done"]);
	assert.equal(emptyBlock.requests.filter(r => r.method === "GET").length, 2);

	// Exhausted input-only GET fails closed and preserves previous_interaction_id.
	clearGoogleInteractionState();
	const stuckEmpty = wire((r, n) => {
		if (n === 1) {
			return reply("seed-empty");
		}
		if (n === 2) {
			return sse({ ...created("turn-empty"), event_id: "e0" },
				{ event_type: "interaction.completed", interaction: { id: "turn-empty", status: "completed" } });
		}
		if (r.method === "GET") {
			return Response.json({ id: "turn-empty", status: "completed", steps: [input("two")] });
		}
		return reply("retry-ok");
	});
	const emptyOpts = { apiKey: "offline", sessionId: "stuck-empty", fetch: stuckEmpty.fetch, maxRetryDelayMs: 1 };
	const seedEmpty = await stream(model, hello, emptyOpts).result();
	const nextEmpty = context(user("hello"), seedEmpty, user("two"));
	const failedEmpty = await stream(model, nextEmpty, emptyOpts).result();
	assert.equal(failedEmpty.stopReason, "error");
	assert.match(failedEmpty.errorMessage!, /completed without output/);
	assert.equal(stuckEmpty.requests.filter(r => r.method === "GET").length, 4);
	await stream(model, nextEmpty, emptyOpts).result();
	assert.equal(stuckEmpty.requests.at(-1)!.body.previous_interaction_id, "seed-empty");

	// 3. Anonymous SSE tool placeholder (no wireId) shifted in GET index resolves into ONE toolcall_end.
	const shifted = wire((r, n) => n === 1
		? sse({ ...created("bg-shift"), event_id: "e0" }, start(1, { type: "function_call", name: "lookup", arguments: {} }), stop(1),
			{ event_type: "interaction.completed", interaction: { id: "bg-shift", status: "requires_action" } })
		: Response.json({ id: "bg-shift", status: "requires_action", steps: [input("hello"), call("real-id", "lookup", { item: "x" })] }));
	const shiftedRun = await collect(stream(model, hello, { apiKey: "offline", sessionId: "shifted-call", fetch: shifted.fetch }));
	assert.equal(shiftedRun.result.stopReason, "toolUse", shiftedRun.result.errorMessage);
	assert.deepEqual(shiftedRun.events.filter(e => e.type === "toolcall_end").map(e => e.toolCall), [
		{ type: "toolCall", id: "real-id", name: "lookup", arguments: { item: "x" } },
	]);

	// 4. Partial input echo on GET never replays a historical function_call; retries until full history + new output appear.
	const partialEcho = wire((r, n) => {
		if (n === 1) {
			return sse({ ...created("bg-echo"), event_id: "e0" },
				{ event_type: "interaction.completed", interaction: { id: "bg-echo", status: "requires_action" } });
		}
		if (n === 2) {
			return Response.json({ id: "bg-echo", status: "requires_action", steps: [input("first"), call("old-lookup", "read", { id: "old" })] });
		}
		return Response.json({ id: "bg-echo", status: "requires_action", steps: [input("first"), call("old-lookup", "read", { id: "old" }),
			{ type: "function_result", call_id: "old-lookup", name: "read", result: [text("old")] }, input("now"),
			call("new-lookup", "read", { id: "fresh" })] });
	});
	const echoHistory = context(user("first"), assistant([toolCall("old-lookup")]), receipt("old-lookup", [text("old")]), user("now"));
	const echoRun = await collect(stream(model, echoHistory, { apiKey: "offline", sessionId: "partial-echo", fetch: partialEcho.fetch, maxRetryDelayMs: 1 }));
	assert.equal(echoRun.result.stopReason, "toolUse", echoRun.result.errorMessage);
	assert.deepEqual(echoRun.result.content, [{ type: "toolCall", id: "new-lookup", name: "read", arguments: { id: "fresh" } }]);
	assert.equal(partialEcho.requests.filter(r => r.method === "GET").length, 2);

	// 5. GET returning call ID without arguments (or {} for tool with required params) retries until arguments populate.
	const reqTool: Tool = { name: "lookup", description: "Lookup", parameters: { type: "object", properties: { item: { type: "string" } }, required: ["item"] } };
	const omittedArgs = wire((r, n) => {
		if (n === 1) {
			return sse({ ...created("bg-noargs"), event_id: "e0" }, start(0, call("c1", "lookup")), stop(0),
				{ event_type: "interaction.completed", interaction: { id: "bg-noargs", status: "requires_action" } });
		}
		if (n === 2) {
			return Response.json({ id: "bg-noargs", status: "requires_action", steps: [input("hello"), { type: "function_call", id: "c1", name: "lookup" }] });
		}
		if (n === 3) {
			return Response.json({ id: "bg-noargs", status: "requires_action", steps: [input("hello"), call("c1", "lookup", {})] });
		}
		return Response.json({ id: "bg-noargs", status: "requires_action", steps: [input("hello"), call("c1", "lookup", { item: "found" })] });
	});
	const omittedRes = await stream(model, normalizeContext({ messages: [user("hello")], tools: [reqTool] }),
		{ apiKey: "offline", sessionId: "omitted-args", fetch: omittedArgs.fetch, maxRetryDelayMs: 1 }).result();
	assert.equal(omittedRes.stopReason, "toolUse", omittedRes.errorMessage);
	assert.deepEqual(omittedRes.content, [{ type: "toolCall", id: "c1", name: "lookup", arguments: { item: "found" } }]);
	assert.equal(omittedArgs.requests.filter(r => r.method === "GET").length, 3);

	// 6. Multi-thought signature attribution preserves exact index and summary ownership (never assigns A's signature to B).
	for (const [label, sseIndex] of [["exact-index", 1], ["shifted-index", 0]] as const) {
		const multiThought = wire((r, n) => n === 1
			? sse({ ...created("bg-sig"), event_id: "e0" }, start(sseIndex, { type: "thought", summary: [text("second")] }), stop(sseIndex),
				start(2, output("answer")), stop(2),
				{ event_type: "interaction.completed", interaction: { id: "bg-sig", status: "completed" } })
			: Response.json({ id: "bg-sig", status: "completed", steps: [
				input("hello"),
				{ type: "thought", summary: [text("first")], signature: "QQ==" },
				{ type: "thought", summary: [text("second")], signature: "Qg==" },
				output("answer"),
			] }));
		const sigRes = await stream(model, hello, { apiKey: "offline", sessionId: "multi-sig-" + label, fetch: multiThought.fetch }).result();
		assert.equal(sigRes.stopReason, "stop", label);
		const thoughts = sigRes.content.filter(b => b.type === "thinking");
		const secondBlock = thoughts.find(t => t.thinking === "second");
		const firstBlock = thoughts.find(t => t.thinking === "first");
		assert.equal(secondBlock?.thinkingSignature, "Qg==", label);
		assert.equal(firstBlock?.thinkingSignature, "QQ==", label);
	}

	// 7. Abort during hydration GET onResponse or mid-body (custom fetch ignoring init.signal) cancels body, emits no toolcall_end, and keeps prior continuation.
	for (const abortPoint of ["onResponse", "midBody"] as const) {
		clearGoogleInteractionState();
		let cancelled = 0;
		const bodyStarted = gate();
		let releaseChunk!: () => void;
		const chunkGate = new Promise<void>(resolve => { releaseChunk = resolve; });
		const controller = new AbortController();
		const mock = wire((r, n) => {
			if (n === 1) return reply("seed-abort");
			if (n === 2) return sse({ ...created("turn-abort"), event_id: "e0" }, start(0, call("c1", "read")), stop(0),
				{ event_type: "interaction.completed", interaction: { id: "turn-abort", status: "requires_action" } });
			if (r.method === "GET") {
				return new Response(new ReadableStream({
					async pull(ctrl) {
						bodyStarted.resolve();
						await chunkGate;
						ctrl.enqueue(new TextEncoder().encode(JSON.stringify({ id: "turn-abort", status: "requires_action", steps: [input("two"), call("c1", "read", { id: "late" })] })));
						ctrl.close();
					},
					cancel() { cancelled++; },
				}), { headers: { "content-type": "application/json" } });
			}
			return reply("turn-after-abort");
		});
		const opts = { apiKey: "offline", sessionId: "abort-" + abortPoint, fetch: mock.fetch };
		const first = await stream(model, hello, opts).result();
		const next = context(user("hello"), first, user("two"));
		let responses = 0;
		const runPromise = collect(stream(model, next, { ...opts, signal: controller.signal,
			onResponse() { if (abortPoint === "onResponse" && ++responses === 2) controller.abort(); } }));
		if (abortPoint === "midBody") {
			await bodyStarted.promise;
			controller.abort();
		}
		const abortedRun = await runPromise;
		releaseChunk();
		assert.equal(abortedRun.result.stopReason, "aborted", abortPoint);
		assert.equal(abortedRun.events.filter(e => e.type === "toolcall_end").length, 0, abortPoint);
		assert.equal(abortedRun.events.filter(e => e.type === "done").length, 0, abortPoint);
		assert.ok(cancelled >= 1, abortPoint);
		// Retry on original history still carries seed-abort.
		await stream(model, next, opts).result();
		assert.equal(mock.requests.at(-1)!.body.previous_interaction_id, "seed-abort", abortPoint);
	}
});

test("hydration handles string {} starts, missing GET ids/sigs, multi-text blocks, swapped anonymous calls, continuation echoes, hung cancels/503s and zero-arg '{' prefixes", async () => {
	const reqTool: Tool = { name: "lookup", description: "Lookup", parameters: { type: "object", properties: { item: { type: "string" } }, required: ["item"] } };
	const reqCtx = normalizeContext({ messages: [user("hello")], tools: [reqTool] });

	// 1. step.start with string "{}" + truncated delta does not close early or overwrite with {}.
	const strEmptyStart = wire((r, n) => n === 1
		? sse({ ...created("bg-str-empty"), event_id: "e0" },
			start(0, { type: "function_call", id: "c1", name: "lookup", arguments: "{}" }),
			delta(0, { type: "arguments_delta", arguments: '{"item":"sto' }, { event_id: "e1" }), stop(0),
			{ event_type: "interaction.completed", interaction: { id: "bg-str-empty", status: "requires_action" } })
		: Response.json({ id: "bg-str-empty", status: "requires_action", steps: [input("hello"), call("c1", "lookup", { item: "stored" })] }));
	const strEmptyRes = await stream(model, reqCtx, { apiKey: "offline", sessionId: "r2-str-empty", fetch: strEmptyStart.fetch }).result();
	assert.equal(strEmptyRes.stopReason, "toolUse", strEmptyRes.errorMessage);
	assert.deepEqual(strEmptyRes.content, [{ type: "toolCall", id: "c1", name: "lookup", arguments: { item: "stored" } }]);
	assert.equal(strEmptyStart.requests.filter(r => r.method === "GET").length, 1);

	// 2. Zero SSE blocks + GET missing call.id or Gemini 3 thought.signature retries until complete.
	const missingMeta = wire((r, n) => {
		if (n === 1) {
			return sse({ ...created("bg-meta"), event_id: "e0" }, { event_type: "interaction.completed", interaction: { id: "bg-meta", status: "requires_action" } });
		}
		if (n === 2) {
			return Response.json({ id: "bg-meta", status: "requires_action", steps: [input("hello"), { type: "function_call", name: "lookup", arguments: { item: "x" } }] });
		}
		if (n === 3) {
			return Response.json({ id: "bg-meta", status: "requires_action", steps: [input("hello"), { type: "thought", summary: [text("t")] }, call("real-c1", "lookup", { item: "x" })] });
		}
		return Response.json({ id: "bg-meta", status: "requires_action", steps: [input("hello"), { type: "thought", summary: [text("t")], signature: "c2ln" }, call("real-c1", "lookup", { item: "x" })] });
	});
	const metaRes = await stream(model, reqCtx, { apiKey: "offline", sessionId: "r2-meta", fetch: missingMeta.fetch, maxRetryDelayMs: 1 }).result();
	assert.equal(metaRes.stopReason, "toolUse", metaRes.errorMessage);
	assert.deepEqual(metaRes.content, [
		{ type: "thinking", thinking: "t", thinkingSignature: "c2ln" },
		{ type: "toolCall", id: "real-c1", name: "lookup", arguments: { item: "x" } },
	]);
	assert.equal(missingMeta.requests.filter(r => r.method === "GET").length, 3);

	// 3. Summary-less GET thought at index 0 never steals summary-matched SSE thought at index 0.
	const noSummaryThought = wire((r, n) => n === 1
		? sse({ ...created("bg-nosum"), event_id: "e0" }, start(0, { type: "thought", summary: [text("second")] }), stop(0),
			start(1, output("ok")), stop(1),
			{ event_type: "interaction.completed", interaction: { id: "bg-nosum", status: "completed" } })
		: Response.json({ id: "bg-nosum", status: "completed", steps: [
			input("hello"), { type: "thought", signature: "QQ==" }, { type: "thought", summary: [text("second")], signature: "Qg==" }, output("ok"),
		] }));
	const noSumRes = await stream(model, hello, { apiKey: "offline", sessionId: "r2-nosum", fetch: noSummaryThought.fetch }).result();
	const secondT = noSumRes.content.find(b => b.type === "thinking" && b.thinking === "second");
	const anonT = noSumRes.content.find(b => b.type === "thinking" && b.thinking === "");
	assert.equal(secondT?.type === "thinking" ? secondT.thinkingSignature : undefined, "Qg==");
	assert.equal(anonT?.type === "thinking" ? anonT.thinkingSignature : undefined, "QQ==");

	// 4. Two same-named anonymous SSE calls match by arguments instead of swapping server IDs.
	const swappedAnon = wire((r, n) => n === 1
		? sse({ ...created("bg-swap"), event_id: "e0" },
			start(0, { type: "function_call", name: "lookup", arguments: {} }), delta(0, { type: "arguments_delta", arguments: '{"item":"a"}' }, { event_id: "e1" }), stop(0),
			start(1, { type: "function_call", name: "lookup", arguments: {} }), delta(1, { type: "arguments_delta", arguments: '{"item":"b"}' }, { event_id: "e2" }), stop(1),
			{ event_type: "interaction.completed", interaction: { id: "bg-swap", status: "requires_action" } })
		: Response.json({ id: "bg-swap", status: "requires_action", steps: [
			input("hello"), call("server-B", "lookup", { item: "b" }), call("server-A", "lookup", { item: "a" }),
		] }));
	const swappedRun = await collect(stream(model, reqCtx, { apiKey: "offline", sessionId: "r2-swap", fetch: swappedAnon.fetch }));
	assert.deepEqual(swappedRun.result.content, [
		{ type: "toolCall", id: "server-A", name: "lookup", arguments: { item: "a" } },
		{ type: "toolCall", id: "server-B", name: "lookup", arguments: { item: "b" } },
	]);

	// 5. Incomplete tool call appearing first inside interaction.completed.steps stays open and triggers GET.
	const completedIncomplete = wire((r, n) => n === 1
		? sse({ ...created("bg-comp-inc"), event_id: "e0" },
			completed("bg-comp-inc", [{ type: "function_call", id: "c1", name: "lookup" }], "requires_action"))
		: Response.json({ id: "bg-comp-inc", status: "requires_action", steps: [input("hello"), call("c1", "lookup", { item: "done" })] }));
	const compIncRes = await stream(model, reqCtx, { apiKey: "offline", sessionId: "r2-comp-inc", fetch: completedIncomplete.fetch }).result();
	assert.equal(compIncRes.stopReason, "toolUse", compIncRes.errorMessage);
	assert.deepEqual(compIncRes.content, [{ type: "toolCall", id: "c1", name: "lookup", arguments: { item: "done" } }]);
	assert.equal(completedIncomplete.requests.filter(r => r.method === "GET").length, 1);

	// 6. Multi-text turn with non-empty head + empty tail hydrates tail into block 1.
	const multiText = wire((r, n) => n === 1
		? sse({ ...created("bg-mtext"), event_id: "e0" }, start(0, output("head")), stop(0), start(1, output("")), stop(1),
			{ event_type: "interaction.completed", interaction: { id: "bg-mtext", status: "completed" } })
		: Response.json({ id: "bg-mtext", status: "completed", steps: [input("hello"), output("head"), output("tail")] }));
	const multiTextRun = await collect(stream(model, hello, { apiKey: "offline", sessionId: "r2-mtext", fetch: multiText.fetch }));
	assert.deepEqual(multiTextRun.result.content, [text("head"), text("tail")]);
	assert.deepEqual(multiTextRun.events.filter(e => e.type === "text_end").map(e => e.content), ["head", "tail"]);

	// 7. Continued turn sending only new user_input rejects stale Turn-1 echo on GET and retries.
	clearGoogleInteractionState();
	const staleCont = wire((r, n) => {
		if (n === 1) return reply("turn-1");
		if (n === 2) return sse({ ...created("turn-2"), event_id: "e0" },
			{ event_type: "interaction.completed", interaction: { id: "turn-2", status: "completed" } });
		if (n === 3) return Response.json({ id: "turn-2", status: "completed", steps: [input("hello"), output("stale turn 1 answer")] });
		return Response.json({ id: "turn-2", status: "completed", steps: [input("turn two"), output("fresh turn 2 answer")] });
	});
	const contOpts = { apiKey: "offline", sessionId: "r2-stale-cont", fetch: staleCont.fetch, maxRetryDelayMs: 1 };
	const t1 = await stream(model, hello, contOpts).result();
	const t2 = await stream(model, context(user("hello"), t1, user("turn two")), contOpts).result();
	assert.deepEqual(t2.content, [text("fresh turn 2 answer")]);
	assert.equal(staleCont.requests.filter(r => r.method === "GET").length, 2);

	// 8. Abort during hung 503 error body AND hung 200 stream cancel() both unblock immediately and preserve continuation.
	for (const kind of ["hung503", "hungCancel"] as const) {
		clearGoogleInteractionState();
		const controller = new AbortController();
		const bodyStarted = gate();
		const never = new Promise<void>(() => {});
		const mock = wire((r, n) => {
			if (n === 1) return reply("seed-hang");
			if (n === 2) return sse({ ...created("turn-hang"), event_id: "e0" }, start(0, call("c1", "read")), stop(0),
				{ event_type: "interaction.completed", interaction: { id: "turn-hang", status: "requires_action" } });
			if (r.method === "GET") {
				return new Response(new ReadableStream({
					pull() { bodyStarted.resolve(); return never; },
					cancel() { return kind === "hungCancel" ? never : undefined; },
				}), { status: kind === "hung503" ? 503 : 200 });
			}
			return reply("after-hang");
		});
		const opts = { apiKey: "offline", sessionId: "r2-" + kind, fetch: mock.fetch };
		const seed = await stream(model, hello, opts).result();
		const next = context(user("hello"), seed, user("two"));
		const pending = stream(model, next, { ...opts, signal: controller.signal }).result();
		await bodyStarted.promise;
		controller.abort();
		const aborted = await Promise.race([pending, sleep(500).then(() => { throw new Error("abort hung: " + kind); })]);
		assert.equal(aborted.stopReason, "aborted", kind);
		await stream(model, next, opts).result();
		assert.equal(mock.requests.at(-1)!.body.previous_interaction_id, "seed-hang", kind);
	}

	// 9. Zero-arg tool streaming partial "{" is cleanly completed by GET explicit {}.
	const pingTool: Tool = { name: "ping", description: "Ping", parameters: { type: "object", properties: {}, required: [] } };
	const braceZero = wire((r, n) => n === 1
		? sse({ ...created("bg-brace"), event_id: "e0" },
			start(0, call("p1", "ping")), delta(0, { type: "arguments_delta", arguments: "{" }, { event_id: "e1" }), stop(0),
			{ event_type: "interaction.completed", interaction: { id: "bg-brace", status: "requires_action" } })
		: Response.json({ id: "bg-brace", status: "requires_action", steps: [input("hello"), call("p1", "ping", {})] }));
	const braceRun = await collect(stream(model, normalizeContext({ messages: [user("hello")], tools: [pingTool] }),
		{ apiKey: "offline", sessionId: "r2-brace", fetch: braceZero.fetch }));
	assert.equal(braceRun.result.stopReason, "toolUse", braceRun.result.errorMessage);
	assert.deepEqual(braceRun.result.content, [{ type: "toolCall", id: "p1", name: "ping", arguments: {} }]);
	assert.deepEqual(braceRun.events.filter(e => e.type === "toolcall_delta").map(e => e.delta), ["{", "}"]);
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
	assert.equal(bodies[0].tools.length, 1);
	assert.equal(bodies[0].tools[0].type, "tool_search");
	assert.equal(bodies[0].tools[0].execution, "client");
	assert.equal(bodies[0].tools[0].name, "tool_search");
	assert.ok(!bodies[0].tools.some((t: Tool) => t.name === "lookup"));
	// Prefix stays frozen: top-level tools never mutate when tool_search loads lookup on Gemini 4.
	assert.deepEqual(bodies[1].tools, bodies[0].tools);
	assert.deepEqual(bodies[2].tools, bodies[0].tools);
	assert.deepEqual(bodies[3].tools, bodies[0].tools);
	assert.equal(bodies[1].system_instruction, bodies[0].system_instruction);
	assert.deepEqual(bodies[1].input.map((s: any) => [s.type, s.call_id]), [["function_result", "search"]]);
	const injected = bodies[1].input[0].result.filter((part: any) => part.type === "function");
	assert.equal(injected.length, 1);
	assert.equal(injected[0].name, "lookup");
	assert.deepEqual(bodies[2].input, [{ type: "function_result", name: "lookup", call_id: "lookup-1", result: [text("found blue")] }]);
	assert.deepEqual(bodies[3].input, [input("Continue.")]);
	assert.deepEqual(errors, []);
	const reopened = SessionManager.open(sessionManager.getSessionFile()!);
	const persistedAnchors = reopened.getEntries().filter(e => e.type === "custom" && e.customType === GOOGLE_INTERACTION_ENTRY_TYPE);
	assert.equal(persistedAnchors.length, 4);
	const saved = reopened.getEntries().filter(e => e.type === "message").map(e => e.message);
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

test("Pi classifies transient MALFORMED_RESPONSE, internal_error wire codes, and empty completed turns as retryable", async () => {
	for (const error of [
		{ code: "MALFORMED_RESPONSE" },
		{ code: "malformed_response", message: "The model produced a malformed response." },
		{ code: "MALFORMED_RESPONSE", message: "Detail A17" },
		{ message: "MALFORMED_RESPONSE" },
		{ code: "internal_error", message: "Backend failed" },
	]) {
		for (const frame of [
			{ event_type: "interaction.status_update", interaction_id: "err-1", status: "failed", error },
			{ event_type: "error", error },
		]) {
			const res = await stream(model, hello, {
				apiKey: "offline", store: false,
				fetch: async () => sse(frame),
			}).result();
			assert.equal(res.stopReason, "error");
			assert.equal(isRetryableAssistantError(res), true, `expected retryable error for ${frame.event_type} ${JSON.stringify(error)}, got: ${res.errorMessage}`);
		}
	}

	const emptyWire = wire(r => r.method === "POST"
		? sse({ ...created("empty-1"), event_id: "e0" }, { event_type: "interaction.completed", interaction: { id: "empty-1", status: "completed" } })
		: Response.json({ id: "empty-1", status: "completed", steps: [input("hello")] }));
	const emptyCompleted = await stream(model, hello, {
		apiKey: "offline", sessionId: "empty-retry-180", maxRetryDelayMs: 1, fetch: emptyWire.fetch,
	}).result();
	assert.equal(emptyCompleted.stopReason, "error");
	assert.equal(isRetryableAssistantError(emptyCompleted), true, emptyCompleted.errorMessage);
});

test("cross-model and agent-to-model turns continue previous_interaction_id while respecting modality, deferred-image and rejection boundaries", async () => {
	const neon = catalog("gemini-4-neon");
	const hydrogen = catalog("gemini-4-hydrogen");
	const research = catalog("deep-research-preview-04-2026");
	const chain = transport((_body, n) => {
		if (n === 1) return sse(completed("plan-1", [{ type: "thought", signature: "cGxhbg==", summary: [text("planning")] }, output("Plan"), call("call.1", "read", { id: "a" })], "requires_action"));
		if (n === 2) return sse(completed("exec-2", [{ type: "thought", signature: "ZXhlYw==", summary: [text("executing")] }, output("Executed")]));
		if (n === 3) return sse(completed("review-3", [output("Signed off")]));
		return reply("next-" + n);
	});
	const options = { apiKey: "offline", sessionId: "orchestrator", fetch: chain.fetch };
	const plan = await stream({ ...neon, baseUrl: "" }, normalizeContext({ messages: [user("Design plan")], tools: [tool] }), options).result();
	const toolReply = receipt("call.1", [text("file body")]);
	const executed = await stream({ ...hydrogen, baseUrl: "https://generativelanguage.googleapis.com/v1beta/" },
		normalizeContext({ messages: [user("Design plan"), plan, toolReply], tools: [tool] }), options).result();
	const reviewed = await stream(neon, context(user("Design plan"), plan, toolReply, executed, user("Verify")), options).result();
	assert.equal(reviewed.stopReason, "stop");
	assert.deepEqual(chain.requests.map(r => [r.body.model, r.body.previous_interaction_id, r.body.input]), [
		["gemini-4-neon", undefined, [input("Design plan")]],
		["gemini-4-hydrogen", "plan-1", [{ type: "function_result", call_id: "call.1", name: "read", result: [text("file body")] }]],
		["gemini-4-neon", "exec-2", [input("Verify")]],
	]);

	// Deep Research agent interaction continues into a standard Gemini model.
	const agentChain = transport((_body, n) => reply("agent-step-" + n));
	const agentOpts = { apiKey: "offline", sessionId: "agent-handoff", fetch: agentChain.fetch };
	const gathered = await stream(research, context(user("Gather sources")), agentOpts).result();
	await stream(hydrogen, context(user("Gather sources"), gathered, user("Format as table")), agentOpts).result();
	assert.equal(agentChain.requests[0].body.agent, research.id);
	assert.equal(agentChain.requests[1].body.model, hydrogen.id);
	assert.equal(agentChain.requests[1].body.previous_interaction_id, "agent-step-1");
	assert.deepEqual(agentChain.requests[1].body.input, [input("Format as table")]);

	// Image-bearing turns reset continuation when switching between vision and text-only models, or Gemini 2.5 deferred tool images and Gemini 4 inline images.
	const visionMock = transport((_body, n) => reply("vis-" + n));
	const visionOpts = { apiKey: "offline", sessionId: "modality", fetch: visionMock.fetch };
	const withImg = await stream(neon, context({ role: "user", content: [text("inspect"), image], timestamp: 0 }), visionOpts).result();
	const textOnly = { ...hydrogen, input: ["text"] as Model<Api>["input"] };
	await stream(textOnly, context({ role: "user", content: [text("inspect"), image], timestamp: 0 }, withImg, user("summarize")), visionOpts).result();
	assert.equal(visionMock.requests[1].body.previous_interaction_id, undefined);
	assert.deepEqual(visionMock.requests[1].body.input[0], { type: "user_input", content: [text("inspect"), text("(image omitted: model does not support images)")] });

	const deferredMock = transport((_body, n) => n === 1 ? sse(completed("g25-call", [call("img-1", "read", { id: "x" })], "requires_action")) : reply("g25-" + n));
	const deferredOpts = { apiKey: "offline", sessionId: "deferred-img", fetch: deferredMock.fetch };
	const g25 = catalog("gemini-2.5-flash");
	const g25Call = await stream(g25, context(user("read img")), deferredOpts).result();
	const g25Done = await stream(g25, context(user("read img"), g25Call, receipt("img-1", [image])), deferredOpts).result();
	assert.equal(deferredMock.requests[1].body.previous_interaction_id, "g25-call");
	await stream(neon, context(user("read img"), g25Call, receipt("img-1", [image]), g25Done, user("more")), deferredOpts).result();
	assert.equal(deferredMock.requests[2].body.previous_interaction_id, undefined);
	assert.equal(deferredMock.requests[2].body.input.at(-1).content[0].text, "more");

	// Semantic cross-model rejection falls back once without disabling store/background for the session.
	for (const message of [
		"previous_interaction_id is not supported when switching models",
		"The previous_interaction_id parameter is not supported when switching models",
		"Field previous_interaction_id is not supported when switching models",
		"Interaction seed-1 cannot be continued with model gemini-2.5-flash",
		"Model gemini-2.5-flash is incompatible with interaction seed-1",
	]) {
		clearGoogleInteractionState();
		const mock = transport((_body, n) => {
			if (n === 1) return sse(completed("seed-1", [{ type: "thought", signature: "c2VlZA==", summary: [text("seed")] }, output("Seed")]));
			if (n === 2) return googleError(400, message);
			return reply("reseeded-" + n);
		});
		const opts = { apiKey: "offline", sessionId: "cross-reject", fetch: mock.fetch };
		const first = await stream(neon, hello, opts).result();
		const second = await stream(g25, context(user("hello"), first, user("two")), opts).result();
		assert.equal(second.stopReason, "stop", second.errorMessage);
		assert.equal(second.diagnostics?.[0]?.details?.reason, "invalid_interaction", message);
		assert.equal(mock.requests[2].body.store, true, message);
		assert.equal(mock.requests[2].body.background, true, message);
		assert.deepEqual(mock.requests[2].body.input, [
			input("hello"), { type: "thought", signature: "c2VlZA==", summary: [text("seed")] }, output("Seed"), input("two"),
		], message);
		await stream(g25, context(user("hello"), first, user("two"), second, user("three")), opts).result();
		assert.equal(mock.requests[3].body.previous_interaction_id, "reseeded-3", message);
	}

	// Switching endpoints drops both previous_interaction_id and prior-endpoint signed thoughts (including cloned messages and colliding responseIds).
	clearGoogleInteractionState();
	const nowBackup = Date.now;
	try {
		Date.now = () => 777;
		const colliding = transport(() => sse(completed("1", [{ type: "thought", signature: "c2FtZQ==", summary: [text("same thought")] }, output("Same reply")])));
		const fromOfficial = await stream(neon, hello, { apiKey: "offline", sessionId: "ep-a", fetch: colliding.fetch }).result();
		const clonedFromOfficial = structuredClone(fromOfficial);
		await stream({ ...neon, baseUrl: "https://proxy.example/v1beta" }, hello, { apiKey: "offline", sessionId: "ep-b", fetch: colliding.fetch }).result();
		await stream({ ...hydrogen, baseUrl: "https://proxy.example/v1beta" }, context(user("hello"), clonedFromOfficial, user("on proxy")),
			{ apiKey: "offline", sessionId: "ep-b", fetch: colliding.fetch }).result();
		assert.equal(colliding.requests[2].body.previous_interaction_id, undefined);
		assert.deepEqual(colliding.requests[2].body.input, [input("hello"), output("Same reply"), input("on proxy")]);
	} finally {
		Date.now = nowBackup;
	}

	// Different credentials, GCP project headers, or custom gateway tenant headers on the same endpoint never share interaction IDs.
	clearGoogleInteractionState();
	const multiProject = transport((_body, n) => reply("proj-" + n));
	const projA = await stream(neon, hello, { apiKey: "project-A", sessionId: "shared-session", fetch: multiProject.fetch }).result();
	const projB = await stream(hydrogen, context(user("hello"), projA, user("two")),
		{ apiKey: "project-B", sessionId: "shared-session", fetch: multiProject.fetch }).result();
	assert.equal(multiProject.requests[1].body.previous_interaction_id, undefined);
	await stream(neon, context(user("hello"), projA, user("two"), projB, user("three")),
		{ apiKey: "project-B", headers: { "x-goog-user-project": "billing-2" }, sessionId: "shared-session", fetch: multiProject.fetch }).result();
	assert.equal(multiProject.requests[2].body.previous_interaction_id, undefined);
	clearGoogleInteractionState();
	const gatewayA = await stream({ ...neon, baseUrl: "https://gateway.example/v1beta", headers: { "X-Api-Key": "tenant-A" } },
		hello, { apiKey: "shared-proxy-key", sessionId: "gw", fetch: multiProject.fetch }).result();
	await stream({ ...hydrogen, baseUrl: "https://gateway.example/v1beta", headers: { "X-Api-Key": "tenant-B" } },
		context(user("hello"), gatewayA, user("two")), { apiKey: "shared-proxy-key", sessionId: "gw", fetch: multiProject.fetch }).result();
	assert.equal(multiProject.requests[4].body.previous_interaction_id, undefined);
	clearGoogleInteractionState();
	const projB1 = await stream(neon, hello, { apiKey: "project-B", sessionId: "shared-b", fetch: multiProject.fetch }).result();
	await stream(hydrogen, context(user("hello"), projB1, user("two")),
		{ apiKey: "project-B", sessionId: "shared-b", fetch: multiProject.fetch }).result();
	assert.equal(multiProject.requests[6].body.previous_interaction_id, "proj-6");

	// Repeated per-session cleanups advance monotonically so an in-flight failed turn from after cleanup #1 cannot restore after cleanup #2.
	clearGoogleInteractionState();
	clearGoogleInteractionState("twice");
	const seededAfterFirst = await stream(neon, hello, { apiKey: "offline", sessionId: "twice", fetch: async () => reply("stale-after-1") }).result();
	const holdInFlight = gate(), startedInFlight = gate();
	const raceMock = wire(async (_r, n) => {
		if (n === 1) {
			startedInFlight.resolve();
			await holdInFlight.promise;
			return sse(start(0, output("half")), streamError("unavailable", "high demand"));
		}
		if (n === 2) return sse(start(0, output("half")), streamError("unavailable", "high demand"));
		return reply("fresh-after-2");
	});
	const inFlight = stream(hydrogen, context(user("hello"), seededAfterFirst, user("two")),
		{ apiKey: "offline", sessionId: "twice", fetch: raceMock.fetch }).result();
	await startedInFlight.promise;
	clearGoogleInteractionState("twice");
	// Create an empty slot in the new epoch without publishing a link.
	await stream(neon, hello, { apiKey: "offline", sessionId: "twice", fetch: raceMock.fetch }).result();
	holdInFlight.resolve();
	await inFlight;
	await stream(hydrogen, context(user("hello"), seededAfterFirst, user("two")),
		{ apiKey: "offline", sessionId: "twice", fetch: raceMock.fetch }).result();
	assert.equal(raceMock.requests[2].body.previous_interaction_id, undefined);

	// onPayload hooks that rewrite input do not publish a mismatched continuation prefix for subsequent models.
	clearGoogleInteractionState();
	const hookMock = transport((_body, n) => reply("hook-" + n));
	const hookedFirst = await stream(neon, context(user("secret"), user("question")), {
		apiKey: "offline", sessionId: "hook-rewrite", fetch: hookMock.fetch,
		onPayload(body) {
			const req = body as { input: unknown[] };
			req.input = req.input.slice(1);
			return req;
		},
	}).result();
	await stream(hydrogen, context(user("secret"), user("question"), hookedFirst, user("follow-up")),
		{ apiKey: "offline", sessionId: "hook-rewrite", fetch: hookMock.fetch }).result();
	assert.equal(hookMock.requests[1].body.previous_interaction_id, undefined);
	assert.equal(hookMock.requests[1].body.input.length, 4);

	// Field-level unsupported previous_interaction_id errors disable continuation for the session so later turns never repeat HTTP 400.
	for (const fieldError of [
		"Unsupported field: previous_interaction_id",
		'Field "previous_interaction_id" is not supported',
		"previous_interaction_id is not supported",
	]) {
		clearGoogleInteractionState();
		const fieldMock = transport((_body, n) => n === 2 ? googleError(400, fieldError) : reply("turn-" + n));
		const fieldOpts = { apiKey: "offline", sessionId: "field-off", fetch: fieldMock.fetch };
		const t1 = await stream(neon, hello, fieldOpts).result();
		const t2 = await stream(hydrogen, context(user("hello"), t1, user("two")), fieldOpts).result();
		assert.equal(t2.diagnostics?.[0]?.details?.reason, "unsupported_fields", fieldError);
		assert.equal(fieldMock.requests[2].body.store, false, fieldError);
		await stream(hydrogen, context(user("hello"), t1, user("two"), t2, user("three")), fieldOpts).result();
		assert.equal(fieldMock.requests.length, 4, fieldError);
		assert.equal(fieldMock.requests[3].body.previous_interaction_id, undefined, fieldError);
		assert.equal(fieldMock.requests[3].body.store, false, fieldError);
	}
});

test("custom Gemini 4 and Gemini 3 models without thinkingLevelMap avoid minimal 400s and preserve Neon/Hydrogen xhigh", async () => {
	const custom = (id: string, thinkingLevelMap?: Model<Api>["thinkingLevelMap"]): Model<Api> => ({
		...model, id, thinkingLevelMap,
		samplingParamsByThinkingLevel: { low: { top_p: 0.8 }, high: { top_p: 0.9 }, xhigh: { top_p: 0.95 } },
	});
	const cases: [Model<Api>, SimpleStreamOptions["reasoning"], string, number][] = [
		[custom("gemini-4-neon"), "minimal", "low", 0.8],
		[custom("gemini-4-neon"), undefined, "low", 0.8],
		[custom("gemini-4-neon"), "xhigh", "xhigh", 0.95],
		[custom("gemini-4-neon"), "max", "xhigh", 0.95],
		[custom("vendor/gemini-4-hydrogen-preview", { xhigh: "xhigh", minimal: undefined }), "minimal", "low", 0.8],
		[custom("gemini-4-carbon"), "minimal", "low", 0.8],
		[custom("gemini-4-carbon"), "xhigh", "high", 0.9],
		[custom("gemini-4-carbon"), "max", "high", 0.9],
		[custom("gemini-4-carbon", { xhigh: "high", max: "max" }), "xhigh", "high", 0.95],
		[custom("gemini-4-carbon", { xhigh: "high", max: "max" }), "max", "high", 0.5],
		[custom("custom-non-gemini-alias", { max: "max" }), "max", "high", 0.5],
		[custom("gemini-4-neon", { max: "max" }), "max", "xhigh", 0.5],
		[custom("gemini-4-hydrogen"), "max", "xhigh", 0.95],
		[custom("gemini-4-future"), "minimal", "low", 0.8],
		[custom("gemini-3.8-flash-custom"), "minimal", "low", 0.8],
		[custom("gemini-3.1-pro-custom"), "minimal", "low", 0.8],
		[custom("gemini-3-pro-preview"), "medium", "high", 0.9],
		[custom("gemini-3.6-flash-custom"), "minimal", "minimal", 0.5],
		[custom("gemini-4.1-flash-lite", { minimal: "minimal" }), "minimal", "minimal", 0.5],
	];
	for (const [target, reasoning, expected, expectedTopP] of cases) {
		const mock = transport();
		let observedTopP: unknown;
		await streamSimple({ ...target, samplingParams: { top_p: 0.5 } }, hello, {
			apiKey: "offline", fetch: mock.fetch, reasoning,
			onPayload(body, m) {
				assert.equal(m.id, target.id);
				return body;
			},
		}).result();
		// Verify wire thinking_level and summaries.
		assert.deepEqual(mock.requests[0].body.generation_config, {
			max_output_tokens: target.maxTokens,
			thinking_level: expected,
			thinking_summaries: reasoning ? "auto" : "none",
		}, `${target.id} (${String(reasoning)})`);
		// Verify samplingParamsByThinkingLevel resolved against the clamped level via service_tier.
		const tierTarget: Model<Api> = {
			...target,
			samplingParams: { service_tier: "standard" },
			samplingParamsByThinkingLevel: {
				low: { service_tier: "low-tier" },
				high: { service_tier: "high-tier" },
				xhigh: { service_tier: "xhigh-tier" },
			},
		};
		const tierMock = transport();
		await streamSimple(tierTarget, hello, { apiKey: "offline", fetch: tierMock.fetch, reasoning }).result();
		observedTopP = tierMock.requests[0].body.service_tier;
		const expectedTier = expectedTopP === 0.8 ? "low-tier" : expectedTopP === 0.9 ? "high-tier" : expectedTopP === 0.95 ? "xhigh-tier" : "standard";
		assert.equal(observedTopP, expectedTier, `${target.id} tier (${String(reasoning)})`);
	}

	// Direct stream() callers passing legacy budgetTokens or uppercase MINIMAL on custom Gemini 4 also clamp to low.
	for (const thinking of [
		{ enabled: true, level: "MINIMAL" as const },
		{ enabled: true, budgetTokens: 512 },
		{ enabled: false },
	]) {
		const body = await payload({ messages: [] }, custom("gemini-4-neon"), { thinking });
		assert.equal(body.generation_config.thinking_level, "low");
		assert.equal(body.generation_config.thinking_summaries, thinking.enabled ? "auto" : "none");
	}
	const maxMapped = await payload({ messages: [] }, custom("gemini-4-neon", { max: "max" }), { thinking: { enabled: true, level: "xhigh" } });
	assert.equal(maxMapped.generation_config.thinking_level, "xhigh");
});

test("client-side tool_search freezes top-level tools across discovery, clears stale injections on fold, and rejects ambiguous attribution", async () => {
	const searchTool: Tool = { name: "tool_search", description: "Find tools", parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } };
	const searchToolV2: Tool = { ...searchTool, description: "Find tools (updated)" };
	const diskTool: Tool = { name: "disk_usage", description: "Check disk usage", parameters: { type: "object", properties: { path: { type: "string" } } } };
	const otherTool: Tool = { name: "extra_tool", description: "Extra", parameters: { type: "object", properties: {} } };
	const sys = (content: string, extra: Partial<Extract<Message, { role: "system" }>> = {}): Message => ({ role: "system", content, timestamp: 0, ...extra });
	const searchRes = (callId: string, loaded?: string[], isError = false): Message => ({
		role: "toolResult", toolName: "tool_search", toolCallId: callId, content: [text("loaded")], isError,
		...(loaded !== undefined ? { details: { loaded } } : {}), timestamp: 0,
	});

	// Real session sequence (idx 62 -> 79 -> 92):
	// Turn 1: baseline + redefined tool_search before user -> folds into baseline tools.
	const mock = transport((_body, n) => {
		if (n === 1) return sse(completed("t1", [call("s1", "tool_search", { query: "disk" })], "requires_action"));
		if (n === 2) return sse(completed("t2", [call("d1", "disk_usage", { path: "." })], "requires_action"));
		if (n === 3) return sse(completed("t3", [output("10GB used")]));
		return reply("t" + n);
	});
	const opts = { apiKey: "offline", sessionId: "real-seq", fetch: mock.fetch };
	const baseHistory: Message[] = [
		sys("Base", { toolsAdded: [tool, searchTool] }),
		user("intro"),
		assistant([text("ready")]),
		sys("", { sections: { tools: "<tools>\n- tool_search\n</tools>" }, toolsRemoved: [{ name: "tool_search" }], toolsAdded: [searchToolV2] }),
		user("check disk"),
	];
	const r1 = await stream(model, normalizeContext({ messages: baseHistory }), opts).result();
	assert.equal(r1.stopReason, "toolUse");
	assert.equal(mock.requests[0].body.tools[1].type, "tool_search");
	assert.equal(mock.requests[0].body.tools[1].execution, "client");
	assert.equal(mock.requests[0].body.tools[1].description, "Find tools (updated)");

	// Turn 2 (idx 79): tool_search loads disk_usage -> top-level tools stay identical; disk_usage injected in function_result.result.
	const afterSearch: Message[] = [...baseHistory, r1, searchRes("s1", ["disk_usage"]), sys("", { toolsAdded: [diskTool] })];
	const r2 = await stream(model, normalizeContext({ messages: afterSearch }), opts).result();
	assert.equal(r2.stopReason, "toolUse");
	assert.equal(mock.requests[1].body.previous_interaction_id, "t1");
	assert.deepEqual(mock.requests[1].body.tools, mock.requests[0].body.tools);
	assert.equal(mock.requests[1].body.system_instruction, mock.requests[0].body.system_instruction);
	assert.deepEqual(mock.requests[1].body.input, [{
		type: "function_result", call_id: "s1", name: "tool_search",
		result: [text("loaded"), { type: "function", name: "disk_usage", description: "Check disk usage", parameters: diskTool.parameters }],
	}]);

	// Turn 3: execute disk_usage result -> continues on t2 with same frozen tools.
	const afterDisk: Message[] = [...afterSearch, r2, { role: "toolResult", toolName: "disk_usage", toolCallId: "d1", content: [text("10GB")], isError: false, timestamp: 0 }];
	const r3 = await stream(model, normalizeContext({ messages: afterDisk }), opts).result();
	assert.equal(mock.requests[2].body.previous_interaction_id, "t2");
	assert.deepEqual(mock.requests[2].body.tools, mock.requests[0].body.tools);

	// Turn 4 (idx 92): removes disk_usage & redefines tool_search -> forces fold, drops stale Function injection, starts fresh chain.
	const afterReset: Message[] = [
		...afterDisk, r3,
		sys("", { sections: { tools: "<tools>\n- read\n</tools>" }, toolsRemoved: [{ name: "tool_search" }, { name: "disk_usage" }], toolsAdded: [searchTool] }),
		user("next task"),
	];
	await stream(model, normalizeContext({ messages: afterReset }), opts).result();
	assert.equal(mock.requests[3].body.previous_interaction_id, undefined);
	assert.deepEqual(mock.requests[3].body.tools.map((t: any) => [t.type, t.name]), [["function", "read"], ["tool_search", "tool_search"]]);
	const replayedSearch = mock.requests[3].body.input.find((s: any) => s.type === "function_result" && s.call_id === "s1");
	assert.ok(replayedSearch);
	assert.ok(!replayedSearch.result.some((part: any) => part.type === "function"), "folded replay must strip revoked Function injection");

	// Ambiguous attribution folds safely: extra unrelated tool, parallel search without details.loaded, error result.
	for (const [label, msgs] of [
		["unrelated tool added alongside details.loaded", [
			sys("Base", { toolsAdded: [tool, searchTool] }), user("hi"),
			assistant([toolCall("s1", "tool_search")]), searchRes("s1", ["disk_usage"]),
			sys("", { toolsAdded: [diskTool, otherTool] }),
		]],
		["parallel batch without details.loaded", [
			sys("Base", { toolsAdded: [tool, searchTool] }), user("hi"),
			assistant([toolCall("s1", "tool_search"), toolCall("r1", "read")]),
			searchRes("s1"), receipt("r1", [text("ok")]),
			sys("", { toolsAdded: [diskTool] }),
		]],
		["error tool_search result", [
			sys("Base", { toolsAdded: [tool, searchTool] }), user("hi"),
			assistant([toolCall("s1", "tool_search")]), searchRes("s1", ["disk_usage"], true),
			sys("", { toolsAdded: [diskTool] }),
		]],
		["two tool_search calls with one missing details.loaded", [
			sys("Base", { toolsAdded: [tool, searchTool] }), user("hi"),
			assistant([toolCall("s1", "tool_search"), toolCall("s2", "tool_search")]),
			searchRes("s1", ["disk_usage"]), searchRes("s2"),
			sys("", { toolsAdded: [diskTool, otherTool] }),
		]],
	] as [string, Message[]][]) {
		const body = await payload({ messages: msgs });
		assert.ok(body.tools.some((t: any) => t.name === "disk_usage"), label);
		const res = body.input.find((s: any) => s.type === "function_result" && s.call_id === "s1");
		assert.ok(!res.result.some((p: any) => p.type === "function"), label);
	}

	// Parallel tool_search calls WITH complete details.loaded attribute each tool to its owning call_id.
	const parallelBody = await payload({
		messages: [
			sys("Base", { toolsAdded: [tool, searchTool] }), user("hi"),
			assistant([toolCall("s1", "tool_search"), toolCall("s2", "tool_search")]),
			searchRes("s1", ["disk_usage"]), searchRes("s2", ["extra_tool"]),
			sys("", { toolsAdded: [diskTool, otherTool] }),
		],
	});
	assert.deepEqual(parallelBody.tools.map((t: any) => [t.type, t.name]), [["function", "read"], ["tool_search", "tool_search"]]);
	const res1 = parallelBody.input.find((s: any) => s.type === "function_result" && s.call_id === "s1");
	const res2 = parallelBody.input.find((s: any) => s.type === "function_result" && s.call_id === "s2");
	assert.deepEqual(res1.result.filter((p: any) => p.type === "function").map((f: any) => f.name), ["disk_usage"]);
	assert.deepEqual(res2.result.filter((p: any) => p.type === "function").map((f: any) => f.name), ["extra_tool"]);

	// Unsupported models & agents keep standard function declaration + folded tools.
	for (const target of [catalog("gemini-2.5-flash"), { ...model, id: "gemini-4-hydrogen-preview" }, catalog("deep-research-preview-04-2026")]) {
		const body = await payload({
			messages: [
				sys("Base", { toolsAdded: [tool, searchTool] }), user("hi"),
				assistant([toolCall("s1", "tool_search")]), searchRes("s1", ["disk_usage"]),
				sys("", { toolsAdded: [diskTool] }),
			],
		}, target);
		assert.ok(body.tools.every((t: any) => t.type === "function"), target.id);
		assert.ok(body.tools.some((t: any) => t.name === "disk_usage"), target.id);
	}
});

test("mid-conversation system_input preserves frozen prefix, merges across skipped turns, and respects placement & model rules", async () => {
	const writeTool: Tool = { name: "write", description: "Write file", parameters: { type: "object", properties: { path: { type: "string" } } } };
	const writeToolV2: Tool = { ...writeTool, description: "Write file v2" };
	const sys = (content: string, extra: Partial<Extract<Message, { role: "system" }>> = {}): Message => ({ role: "system", content, timestamp: 0, ...extra });

	const mock = transport((_body, n) => reply("sys-" + n));
	const opts = { apiKey: "offline", sessionId: "sys-input", fetch: mock.fetch };
	const m1: Message[] = [sys("Base", { sections: { rules: "<rules>\n- a\n</rules>" }, toolsAdded: [tool] }), user("turn 1")];
	const a1 = await stream(model, normalizeContext({ messages: m1 }), opts).result();

	// Turn 2: adds writeTool + updates rules section before user_input -> emitted as system_input; top-level frozen.
	const m2: Message[] = [
		...m1, a1,
		sys("Be extra careful.", { sections: { rules: "<rules>\n- b\n</rules>" }, toolsAdded: [writeTool] }),
		user("turn 2"),
	];
	const a2 = await stream(model, normalizeContext({ messages: m2 }), opts).result();
	assert.equal(mock.requests[1].body.previous_interaction_id, "sys-1");
	assert.equal(mock.requests[1].body.system_instruction, mock.requests[0].body.system_instruction);
	assert.deepEqual(mock.requests[1].body.tools, mock.requests[0].body.tools);
	assert.equal(mock.requests[1].body.input.length, 2);
	assert.equal(mock.requests[1].body.input[0].type, "system_input");
	assert.match(mock.requests[1].body.input[0].content[0].text, /Be extra careful\./);
	assert.match(mock.requests[1].body.input[0].content[0].text, /Updated system prompt section "rules"/);
	assert.deepEqual(mock.requests[1].body.input[0].added_tools, [{ type: "function", name: "write", description: "Write file", parameters: writeTool.parameters }]);
	assert.equal(mock.requests[1].body.input[1].type, "user_input");

	// Turn 3: redefines writeTool (added via system_input) and removes initial read tool -> legal removed_tools + added_tools.
	const m3: Message[] = [
		...m2, a2,
		sys("", { toolsRemoved: [{ name: "read" }, { name: "write" }], toolsAdded: [writeToolV2] }),
		user("turn 3"),
	];
	const a3 = await stream(model, normalizeContext({ messages: m3 }), opts).result();
	assert.equal(mock.requests[2].body.previous_interaction_id, "sys-2");
	assert.deepEqual(mock.requests[2].body.tools, mock.requests[0].body.tools);
	assert.deepEqual(mock.requests[2].body.input[0], {
		type: "system_input",
		removed_tools: [{ type: "function", name: "read" }, { type: "function", name: "write" }],
		added_tools: [{ type: "function", name: "write", description: "Write file v2", parameters: writeToolV2.parameters }],
	});

	// Turn 4: re-adding an initial top-level tool ("read") would violate Google's re-declaration 400 -> folds & starts fresh chain.
	const m4: Message[] = [...m3, a3, sys("", { toolsAdded: [tool] }), user("turn 4")];
	await stream(model, normalizeContext({ messages: m4 }), opts).result();
	assert.equal(mock.requests[3].body.previous_interaction_id, undefined);
	assert.deepEqual(mock.requests[3].body.tools.map((t: any) => t.name), ["write", "read"]);
	assert.ok(!mock.requests[3].body.input.some((s: any) => s.type === "system_input"));

	// Non-contiguous SystemMessages separated by empty user + aborted assistant merge into ONE system_input before image-only user.
	const mergedBody = await payload({
		messages: [
			sys("Base"), user("u1"), assistant([text("a1")]),
			sys("Rule 1"), user(""), assistant([text("aborted")], { stopReason: "aborted" }), sys("Rule 2"),
			{ role: "user", content: [image], timestamp: 0 },
		],
	});
	const sysSteps = mergedBody.input.filter((s: any) => s.type === "system_input");
	assert.equal(sysSteps.length, 1);
	assert.equal(sysSteps[0].content[0].text, "Rule 1\n\nRule 2");
	assert.equal(mergedBody.input.at(-2).type, "system_input");
	assert.equal(mergedBody.input.at(-1).type, "user_input");

	// SystemMessage right after toolResult before steering user folds instead of mixing function_result + system_input.
	const afterToolBody = await payload({
		messages: [
			sys("Base", { toolsAdded: [tool] }), user("u1"),
			assistant([toolCall("c1", "read")]), receipt("c1", [text("ok")]),
			sys("Mid rule"), user("steer"),
		],
	});
	assert.equal(afterToolBody.system_instruction, "Base\n\nMid rule");
	assert.ok(!afterToolBody.input.some((s: any) => s.type === "system_input"));

	// Leading SystemMessages before Turn 1 fold into system_instruction (never Turn-1 system_input).
	const leadingBody = await payload({ messages: [sys("A"), user(""), sys("B"), user("first real")] });
	assert.equal(leadingBody.system_instruction, "A\n\nB");
	assert.deepEqual(leadingBody.input, [input("first real")]);

	// Models supporting tool_search only (gemini-4-argon, gemini-3.8-flash) never emit system_input.
	for (const id of ["gemini-4-argon", "gemini-3.8-flash"]) {
		const target = { ...model, id };
		const body = await payload({ messages: [sys("Base"), user("u1"), assistant([text("a1")]), sys("Later"), user("u2")] }, target);
		assert.equal(body.system_instruction, "Base\n\nLater", id);
		assert.ok(!body.input.some((s: any) => s.type === "system_input"), id);
	}
});

test("chain-root baseline tools contract and strict/explicit toolChoice guards prevent invalid continuations and weakened constraints", async () => {
	const writeTool: Tool = { name: "write", description: "Write", parameters: { type: "object", properties: {} } };
	const altTool: Tool = { name: "alt", description: "Alt", parameters: { type: "object", properties: {} } };
	const strictTool: Tool = {
		name: "strict_op", description: "Strict", constrainedSampling: { type: "json_schema", strict: "require" },
		parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
	};
	const searchTool: Tool = { name: "tool_search", description: "Search", parameters: { type: "object", properties: { query: { type: "string" } } } };
	const sys = (content: string, extra: Partial<Extract<Message, { role: "system" }>> = {}): Message => ({ role: "system", content, timestamp: 0, ...extra });

	// 1. Plain Turn 1 [read] -> Turn 2 rewrites messages[0] to [alt] AND tries first system_input(added_tools: [write]) -> must start fresh chain.
	const rewriteMock = transport((_body, n) => reply("rw-" + n));
	const rwOpts = { apiKey: "offline", sessionId: "rw-root", fetch: rewriteMock.fetch };
	const rw1 = await stream(model, normalizeContext({ messages: [sys("Base", { toolsAdded: [tool] }), user("u1")] }), rwOpts).result();
	await stream(model, normalizeContext({ messages: [sys("Base", { toolsAdded: [altTool] }), user("u1"), rw1, sys("", { toolsAdded: [writeTool] }), user("u2")] }), rwOpts).result();
	assert.equal(rewriteMock.requests[1].body.previous_interaction_id, undefined);
	assert.equal(rewriteMock.requests[1].body.input.length, 4);

	// 2. Earlier plain turn mutated top-level tools (toolsStable=false) -> later incremental tool delta must start fresh chain.
	const driftMock = transport((_body, n) => reply("dr-" + n));
	const drOpts = { apiKey: "offline", sessionId: "drift-root", fetch: driftMock.fetch };
	const d1 = await stream(model, normalizeContext({ messages: [sys("Base", { toolsAdded: [tool] }), user("u1")] }), drOpts).result();
	const d2 = await stream(model, normalizeContext({ messages: [sys("Base", { toolsAdded: [altTool] }), user("u1"), d1, user("u2")] }), drOpts).result();
	assert.equal(driftMock.requests[1].body.previous_interaction_id, "dr-1");
	await stream(model, normalizeContext({ messages: [sys("Base", { toolsAdded: [altTool] }), user("u1"), d1, user("u2"), d2, sys("", { toolsAdded: [writeTool] }), user("u3")] }), drOpts).result();
	assert.equal(driftMock.requests[2].body.previous_interaction_id, undefined);

	// 3. onPayload mutating tools prevents publishing a mismatched anchor.
	const hookMock = transport((_body, n) => reply("hk-" + n));
	const hkOpts = { apiKey: "offline", sessionId: "hook-tools", fetch: hookMock.fetch };
	const h1 = await stream(model, normalizeContext({ messages: [sys("Base", { toolsAdded: [tool] }), user("u1")] }), {
		...hkOpts,
		onPayload(body) { (body as any).tools = []; return body; },
	}).result();
	await stream(model, normalizeContext({ messages: [sys("Base", { toolsAdded: [tool] }), user("u1"), h1, user("u2")] }), hkOpts).result();
	assert.equal(hookMock.requests[1].body.previous_interaction_id, undefined);

	// 4. Strict validated tool or explicit toolChoice=none/any folds conservatively so tool_choice governs every effective tool.
	const strictSearchBody = await payload({
		messages: [
			sys("Base", { toolsAdded: [searchTool] }), user("hi"),
			assistant([toolCall("s1", "tool_search")]),
			{ role: "toolResult", toolName: "tool_search", toolCallId: "s1", content: [text("ok")], details: { loaded: ["strict_op"] }, isError: false, timestamp: 0 },
			sys("", { toolsAdded: [strictTool] }),
		],
	});
	assert.equal(strictSearchBody.generation_config?.tool_choice, "validated");
	assert.ok(strictSearchBody.tools.every((t: any) => t.type === "function"));
	assert.ok(strictSearchBody.tools.some((t: any) => t.name === "strict_op"));

	const emptyBaseExplicitChoice = await payload({
		messages: [sys("Base"), user("u1"), assistant([text("a1")]), sys("", { toolsAdded: [writeTool] }), user("u2")],
	}, model, { toolChoice: "any" });
	assert.equal(emptyBaseExplicitChoice.generation_config?.tool_choice, "any");
	assert.deepEqual(emptyBaseExplicitChoice.tools.map((t: any) => t.name), ["write"]);
	assert.ok(!emptyBaseExplicitChoice.input.some((s: any) => s.type === "system_input"));
});

test("feature fallback disables only explicit unsupported features scoped by origin+model and never replays created interactions", async () => {
	const searchTool: Tool = { name: "tool_search", description: "Search", parameters: { type: "object", properties: { query: { type: "string" } } } };
	const writeTool: Tool = { name: "write", description: "Write", parameters: { type: "object", properties: {} } };
	const sys = (content: string, extra: Partial<Extract<Message, { role: "system" }>> = {}): Message => ({ role: "system", content, timestamp: 0, ...extra });

	// 1. Explicit unsupported system_input 400 falls back once to collapsed mode and caches disablement for (origin, model) only.
	const fbMock = transport((body, n) => {
		if (n === 2 && body.input?.some((s: any) => s.type === "system_input")) {
			return googleError(400, 'Unknown step type "system_input": not supported by this proxy');
		}
		return reply("fb-" + n);
	});
	const opts = { apiKey: "offline", sessionId: "feat-fb", fetch: fbMock.fetch };
	const t1 = await stream(model, normalizeContext({ messages: [sys("Base", { toolsAdded: [tool] }), user("u1")] }), opts).result();
	const t2 = await stream(model, normalizeContext({ messages: [sys("Base", { toolsAdded: [tool] }), user("u1"), t1, sys("Mid", { toolsAdded: [writeTool] }), user("u2")] }), opts).result();
	assert.equal(t2.stopReason, "stop");
	assert.equal(t2.diagnostics?.[0]?.type, "google_interaction_feature_fallback");
	assert.equal(t2.diagnostics?.[0]?.details?.feature, "systemInput");
	assert.equal(fbMock.requests.length, 3);
	assert.equal(fbMock.requests[2].body.previous_interaction_id, undefined);
	assert.equal(fbMock.requests[2].body.system_instruction, "Base\n\nMid");
	assert.deepEqual(fbMock.requests[2].body.tools.map((t: any) => t.name), ["read", "write"]);

	// Subsequent turn on same (origin, model) skips system_input upfront (no extra 400); switching model still tries system_input.
	await stream(model, normalizeContext({ messages: [sys("Base", { toolsAdded: [tool] }), user("u1"), t1, sys("Mid", { toolsAdded: [writeTool] }), user("u2"), t2, sys("Rule 3"), user("u3")] }), opts).result();
	assert.equal(fbMock.requests.length, 4);
	assert.ok(!fbMock.requests[3].body.input.some((s: any) => s.type === "system_input"));
	const neon = catalog("gemini-4-neon");
	await stream(neon, normalizeContext({ messages: [sys("Base", { toolsAdded: [tool] }), user("u1"), t1, sys("Mid"), user("u2")] }), opts).result();
	assert.ok(fbMock.requests[4].body.input.some((s: any) => s.type === "system_input"));

	// 2. Ordinary schema/parameter errors mentioning system_input, added_tools, or tool_search must NOT trigger fallback or disable capabilities.
	for (const [label, errMsg, msgs] of [
		["added_tools invalid argument", "Invalid argument at added_tools[0].parameters.properties: missing type",
			[sys("Base"), user("u1"), assistant([text("a1")]), sys("", { toolsAdded: [writeTool] }), user("u2")]],
		["added_tools unknown nested format field", 'Unknown field "format" at added_tools[0].parameters.properties.path',
			[sys("Base"), user("u1"), assistant([text("a1")]), sys("", { toolsAdded: [writeTool] }), user("u2")]],
		["system_input nested parameter invalid value", "Invalid value at input[2].system_input.added_tools[0].parameters.properties.mode.type",
			[sys("Base"), user("u1"), assistant([text("a1")]), sys("", { toolsAdded: [writeTool] }), user("u2")]],
		["system_input content validation error", "Invalid system_input: content must not be empty",
			[sys("Base"), user("u1"), assistant([text("a1")]), sys("Mid"), user("u2")]],
		["system_input subfield path validation error", "Invalid system_input.added_tools[0].name: invalid identifier",
			[sys("Base"), user("u1"), assistant([text("a1")]), sys("", { toolsAdded: [writeTool] }), user("u2")]],
		["tool_search schema patternProperties", "Unsupported keyword 'patternProperties' in parameters for tool_search",
			[sys("Base", { toolsAdded: [searchTool] }), user("u1")]],
	] as [string, string, Message[]][]) {
		clearGoogleInteractionState();
		const schemaMock = transport((_body, n) => n === 1 ? googleError(400, errMsg) : reply("ok-" + n));
		const schemaErr = await stream(model, normalizeContext({ messages: msgs }), { apiKey: "offline", sessionId: "schema-err", fetch: schemaMock.fetch }).result();
		assert.equal(schemaErr.stopReason, "error", label);
		assert.equal(schemaMock.requests.length, 1, label);
		// Next valid request on the same origin+model still uses the feature (not poisoned).
		const validRes = await stream(model, normalizeContext({ messages: msgs }), { apiKey: "offline", sessionId: "schema-err-2", fetch: schemaMock.fetch }).result();
		assert.equal(validRes.stopReason, "stop", label);
		if (label.includes("tool_search")) {
			assert.equal(schemaMock.requests[1].body.tools[0].type, "tool_search", label);
		} else {
			assert.ok(schemaMock.requests[1].body.input.some((s: any) => s.type === "system_input"), label);
		}
	}

	// 2b. Feature disablement is isolated by origin (same model on different endpoint or API key keeps features enabled).
	clearGoogleInteractionState();
	const isoMock = transport((body, n) => n === 1 && body.input?.some((s: any) => s.type === "system_input")
		? googleError(400, 'Unknown step type "system_input"')
		: reply("iso-" + n));
	const sysMsgs = normalizeContext({ messages: [sys("Base"), user("u1"), assistant([text("a1")]), sys("Mid"), user("u2")] });
	await stream(model, sysMsgs, { apiKey: "key-A", sessionId: "iso-a", fetch: isoMock.fetch }).result();
	assert.equal(isoMock.requests.length, 2);
	await stream(model, sysMsgs, { apiKey: "key-B", sessionId: "iso-b", fetch: isoMock.fetch }).result();
	assert.ok(isoMock.requests[2].body.input.some((s: any) => s.type === "system_input"), "different API key must keep system_input enabled");
	await stream({ ...model, baseUrl: "https://other-endpoint.example/v1beta" }, sysMsgs, { apiKey: "key-A", sessionId: "iso-c", fetch: isoMock.fetch }).result();
	assert.ok(isoMock.requests[3].body.input.some((s: any) => s.type === "system_input"), "different endpoint must keep system_input enabled");

	// 2c. Sequential rejection of BOTH tool_search and system_input by a legacy proxy degrades each once and succeeds on attempt 3.
	clearGoogleInteractionState();
	const dualRejectMock = transport(body => {
		if (body.tools?.some((t: any) => t.type === "tool_search")) return googleError(400, 'Unknown tool type "tool_search"');
		if (body.input?.some((s: any) => s.type === "system_input")) return googleError(400, 'Unknown step type "system_input"');
		return reply("dual-ok");
	});
	const dualMsgs = normalizeContext({ messages: [sys("Base", { toolsAdded: [searchTool] }), user("u1"), assistant([text("a1")]), sys("Mid rule"), user("u2")] });
	const dualRes = await stream(model, dualMsgs, { apiKey: "offline", sessionId: "dual-fb", fetch: dualRejectMock.fetch }).result();
	assert.equal(dualRes.stopReason, "stop", dualRes.errorMessage);
	assert.equal(dualRejectMock.requests.length, 3);
	assert.deepEqual(dualRes.diagnostics?.map(d => d.details?.feature), ["clientToolSearch", "systemInput"]);
	assert.ok(dualRejectMock.requests[2].body.tools.every((t: any) => t.type === "function"));
	assert.ok(!dualRejectMock.requests[2].body.input.some((s: any) => s.type === "system_input"));
	assert.equal(dualRejectMock.requests[2].body.system_instruction, "Base\n\nMid rule");
	// Next turn on the same origin+model sends collapsed directly in 1 POST.
	const dualNext = await stream(model, dualMsgs, { apiKey: "offline", sessionId: "dual-fb-2", fetch: dualRejectMock.fetch }).result();
	assert.equal(dualNext.stopReason, "stop");
	assert.equal(dualRejectMock.requests.length, 4);

	// 2d. Feature rejections that mention enum/required/schema in explanatory prose or index paths like tools[0] still fall back cleanly.
	for (const [label, errMsg, expectedFeature, msgs] of [
		["system_input rejected with enum prose", 'Unknown step type "system_input". Expected enum value: user_input, model_output', "systemInput",
			[sys("Base"), user("u1"), assistant([text("a1")]), sys("Mid"), user("u2")]],
		["system_input rejected with required prose", "system_input is not supported; a user_input step is required", "systemInput",
			[sys("Base"), user("u1"), assistant([text("a1")]), sys("Mid"), user("u2")]],
		["system_input rejected with schema prose", 'Unsupported step type "system_input" in request schema', "systemInput",
			[sys("Base"), user("u1"), assistant([text("a1")]), sys("Mid"), user("u2")]],
		["tool_search execution rejected via tools[0] path", 'Unknown field "execution" at tools[0]', "clientToolSearch",
			[sys("Base", { toolsAdded: [searchTool] }), user("u1")]],
	] as [string, string, "systemInput" | "clientToolSearch", Message[]][]) {
		clearGoogleInteractionState();
		const proseMock = transport((_body, n) => n === 1 ? googleError(400, errMsg) : reply("prose-ok"));
		const proseRes = await stream(model, normalizeContext({ messages: msgs }),
			{ apiKey: "offline", sessionId: "prose-fb", fetch: proseMock.fetch }).result();
		assert.equal(proseRes.stopReason, "stop", `${label}: ${proseRes.errorMessage}`);
		assert.equal(proseMock.requests.length, 2, label);
		assert.equal(proseRes.diagnostics?.[0]?.details?.feature, expectedFeature, label);
	}

	// 3. Stream error AFTER interaction.created (responseId already set) never retries with a second POST.
	clearGoogleInteractionState();
	const createdMock = transport(() => sse(created("already-created"), streamError("invalid_argument", 'Unknown type "tool_search"')));
	const createdErr = await stream(model, normalizeContext({ messages: [sys("Base", { toolsAdded: [searchTool] }), user("u1")] }),
		{ apiKey: "offline", sessionId: "created-err", fetch: createdMock.fetch }).result();
	assert.equal(createdErr.stopReason, "error");
	assert.equal(createdMock.requests.length, 1);
});

test("GET hydration strips system_input echoes and rejects mismatched function_result Function declarations", async () => {
	const searchTool: Tool = { name: "tool_search", description: "Search", parameters: { type: "object", properties: { query: { type: "string" } } } };
	const diskTool: Tool = { name: "disk_usage", description: "Check disk", parameters: { type: "object", properties: { path: { type: "string" } } } };
	const sys = (content: string, extra: Partial<Extract<Message, { role: "system" }>> = {}): Message => ({ role: "system", content, timestamp: 0, ...extra });

	// 1. GET echoing system_input + user_input ahead of output steps recovers output cleanly.
	const sysWire = wire((r, n) => n === 1
		? sse({ ...created("bg-sys"), event_id: "e0" }, { event_type: "interaction.completed", interaction: { id: "bg-sys", status: "completed" } })
		: Response.json({
			id: "bg-sys", status: "completed",
			steps: [
				input("u1"), output("a1"),
				{ type: "system_input", content: [text("Mid rule")] },
				input("u2"),
				output("Hydrated reply"),
			],
		}));
	const sysRes = await stream(model, normalizeContext({ messages: [sys("Base"), user("u1"), assistant([text("a1")]), sys("Mid rule"), user("u2")] }),
		{ apiKey: "offline", sessionId: "get-sys", maxRetryDelayMs: 1, fetch: sysWire.fetch }).result();
	assert.equal(sysRes.stopReason, "stop", sysRes.errorMessage);
	assert.deepEqual(sysRes.content, [text("Hydrated reply")]);

	// 2. GET echoing function_result with missing/mismatched Function schema fails closed instead of accepting mismatched input boundary.
	const badFnWire = wire((r, n) => n === 1
		? sse({ ...created("bg-fn"), event_id: "e0" }, { event_type: "interaction.completed", interaction: { id: "bg-fn", status: "requires_action" } })
		: Response.json({
			id: "bg-fn", status: "requires_action",
			steps: [
				{ type: "function_result", call_id: "s1", name: "tool_search", result: [text("loaded")] },
				call("d1", "disk_usage", { path: "." }),
			],
		}));
	const seedRes = await stream(model, normalizeContext({ messages: [sys("Base", { toolsAdded: [searchTool] }), user("hi")] }),
		{ apiKey: "offline", sessionId: "get-fn", fetch: async () => sse(completed("seed-fn", [call("s1", "tool_search", { query: "disk" })], "requires_action")) }).result();
	const badFnRes = await stream(model, normalizeContext({
		messages: [
			sys("Base", { toolsAdded: [searchTool] }), user("hi"), seedRes,
			{ role: "toolResult", toolName: "tool_search", toolCallId: "s1", content: [text("loaded")], details: { loaded: ["disk_usage"] }, isError: false, timestamp: 0 },
			sys("", { toolsAdded: [diskTool] }),
		],
	}), { apiKey: "offline", sessionId: "get-fn", maxRetryDelayMs: 1, fetch: badFnWire.fetch }).result();
	assert.equal(badFnRes.stopReason, "error");
	assert.match(badFnRes.errorMessage ?? "", /incomplete input history/i);

	// 3. GET echoing conflicting prior system_input (text or added_tools) ahead of identical user_input fails closed.
	clearGoogleInteractionState();
	const weatherTool: Tool = { name: "weather", description: "Weather", parameters: { type: "object", properties: {} } };
	const calendarTool: Tool = { name: "calendar", description: "Calendar", parameters: { type: "object", properties: {} } };
	for (const [label, sentSys, echoedSteps] of [
		["conflicting system_input text", sys("current rule"), [
			input("start"), output("ready"), { type: "system_input", content: [text("prior rule")] }, input("continue"), output("PRIOR"),
		]],
		["conflicting system_input added_tools", sys("", { toolsAdded: [weatherTool] }), [
			{ type: "system_input", added_tools: [{ type: "function", name: "calendar", description: "Calendar", parameters: calendarTool.parameters }] },
			input("continue"), output("calendar reply"),
		]],
	] as [string, Message, object[]][]) {
		clearGoogleInteractionState();
		const seed = await stream(model, normalizeContext({ messages: [sys("Base"), user("start")] }),
			{ apiKey: "offline", sessionId: "get-sys-conflict", fetch: async () => sse(completed("seed-sys", [output("ready")])) }).result();
		const conflictWire = wire((_r, n) => n === 1
			? sse({ ...created("bg-conflict"), event_id: "e0" }, { event_type: "interaction.completed", interaction: { id: "bg-conflict", status: "completed" } })
			: Response.json({ id: "bg-conflict", status: "completed", steps: echoedSteps }));
		const conflictRes = await stream(model, normalizeContext({ messages: [sys("Base"), user("start"), seed, sentSys, user("continue")] }),
			{ apiKey: "offline", sessionId: "get-sys-conflict", maxRetryDelayMs: 1, fetch: conflictWire.fetch }).result();
		assert.equal(conflictRes.stopReason, "error", label);
		assert.match(conflictRes.errorMessage ?? "", /incomplete input history/i, label);
	}

	// 4. Parallel tool_search results: conflict on earlier result s1 fails closed even when later result s2 matches.
	clearGoogleInteractionState();
	const toolA: Tool = { name: "tool_a", description: "A", parameters: { type: "object", properties: { q: { type: "string" } } } };
	const toolB: Tool = { name: "tool_b", description: "B", parameters: { type: "object", properties: { q: { type: "string" } } } };
	const seedPar = await stream(model, normalizeContext({ messages: [sys("Base", { toolsAdded: [searchTool] }), user("hi")] }), {
		apiKey: "offline", sessionId: "get-par",
		fetch: async () => sse(completed("seed-par", [call("s1", "tool_search", { query: "a" }), call("s2", "tool_search", { query: "b" })], "requires_action")),
	}).result();
	const badParWire = wire((_r, n) => n === 1
		? sse({ ...created("bg-par"), event_id: "e0" }, { event_type: "interaction.completed", interaction: { id: "bg-par", status: "completed" } })
		: Response.json({
			id: "bg-par", status: "completed",
			steps: [
				{ type: "function_result", call_id: "s1", name: "tool_search", result: [text("loaded a"), { type: "function", name: "tool_a", description: "A", parameters: { type: "object", properties: { q: { type: "number" } } } }] },
				{ type: "function_result", call_id: "s2", name: "tool_search", result: [text("loaded b"), { type: "function", name: "tool_b", description: "B", parameters: toolB.parameters }] },
				output("wrongly recovered"),
			],
		}));
	const badParRes = await stream(model, normalizeContext({
		messages: [
			sys("Base", { toolsAdded: [searchTool] }), user("hi"), seedPar,
			{ role: "toolResult", toolName: "tool_search", toolCallId: "s1", content: [text("loaded a")], details: { loaded: ["tool_a"] }, isError: false, timestamp: 0 },
			{ role: "toolResult", toolName: "tool_search", toolCallId: "s2", content: [text("loaded b")], details: { loaded: ["tool_b"] }, isError: false, timestamp: 0 },
			sys("", { toolsAdded: [toolA, toolB] }),
		],
	}), { apiKey: "offline", sessionId: "get-par", maxRetryDelayMs: 1, fetch: badParWire.fetch }).result();
	assert.equal(badParRes.stopReason, "error");
	assert.match(badParRes.errorMessage ?? "", /incomplete input history/i);

	// 5. Parallel function_result text conflict (identical Function declarations or ordinary text results) fails closed.
	clearGoogleInteractionState();
	const seedTextPar = await stream(model, normalizeContext({ messages: [sys("Base", { toolsAdded: [tool] }), user("hi")] }), {
		apiKey: "offline", sessionId: "get-text-par",
		fetch: async () => sse(completed("seed-tpar", [call("r1", "read", { id: "1" }), call("r2", "read", { id: "2" })], "requires_action")),
	}).result();
	const badTextParWire = wire((_r, n) => n === 1
		? sse({ ...created("bg-tpar"), event_id: "e0" }, { event_type: "interaction.completed", interaction: { id: "bg-tpar", status: "completed" } })
		: Response.json({
			id: "bg-tpar", status: "completed",
			steps: [
				{ type: "function_result", call_id: "r1", name: "read", result: [text("stale body")] },
				{ type: "function_result", call_id: "r2", name: "read", result: [text("second ok")] },
				output("stale reply"),
			],
		}));
	const badTextParRes = await stream(model, normalizeContext({
		messages: [sys("Base", { toolsAdded: [tool] }), user("hi"), seedTextPar, receipt("r1", [text("fresh body")]), receipt("r2", [text("second ok")])],
	}), { apiKey: "offline", sessionId: "get-text-par", maxRetryDelayMs: 1, fetch: badTextParWire.fetch }).result();
	assert.equal(badTextParRes.stopReason, "error");
	assert.match(badTextParRes.errorMessage ?? "", /incomplete input history/i);

	// 6. Cumulative GET snapshot where Turn 1 started with the same prompt as Turn 2 never leaks Turn 1's output or historical function_calls.
	for (const [label, cumulativeSteps] of [
		["repeated text prompt", [input("continue"), output("earlier"), input("continue"), output("current")]],
		["repeated prompt with earlier tool call", [input("continue"), call("old-1", "read", { id: "1" }), { type: "function_result", call_id: "old-1", name: "read", result: [text("old")] }, output("earlier"), input("continue"), output("current")]],
	] as [string, object[]][]) {
		clearGoogleInteractionState();
		const dupWire = wire((_r, n) => {
			if (n === 1) return sse(completed("dup-1", [output("earlier")]));
			if (n === 2) return sse({ ...created("dup-2"), event_id: "e0" }, { event_type: "interaction.completed", interaction: { id: "dup-2", status: "completed" } });
			return Response.json({ id: "dup-2", status: "completed", steps: cumulativeSteps });
		});
		const dupOpts = { apiKey: "offline", sessionId: "dup-prompt", maxRetryDelayMs: 1, fetch: dupWire.fetch };
		const first = await stream(model, context(user("continue")), dupOpts).result();
		const second = await stream(model, context(user("continue"), first, user("continue")), dupOpts).result();
		assert.equal(second.stopReason, "stop", `${label}: ${second.errorMessage}`);
		assert.deepEqual(second.content, [text("current")], label);
	}
});

test("AgentSession persists continuation anchors across process restarts, toolUse boundaries, /tree, context_edit, expiry, and cross-model origin", async t => {
	const dir = await tempDir(t);
	const credentials = new InMemoryCredentialStore();
	await credentials.modify("google", async () => ({ type: "api_key", key: "proj-key-1" }));
	const settingsManager = SettingsManager.inMemory({
		extensions: ["-builtin:tool-search", "-builtin:codemode"],
		cacheWarming: "off", compaction: { enabled: false }, retry: { enabled: false },
	});

	const openSession = async (sessionManager: SessionManager, targetModel: Model<Api> = model) => {
		const modelRuntime = await ModelRuntime.create({ credentials, modelsPath: null, modelsStore: new InMemoryModelsStore(), refreshOnCreate: false });
		const loader = new DefaultResourceLoader({
			cwd: dir, agentDir: dir, settingsManager,
			noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
			extensionFactories: [google],
		});
		await loader.reload();
		assert.deepEqual(loader.getExtensions().errors, []);
		const { session } = await createAgentSession({
			cwd: dir, agentDir: dir, model: targetModel, modelRuntime, settingsManager, sessionManager, resourceLoader: loader, tools: [],
		});
		await session.bindExtensions({ onError: error => { throw new Error(String(error)); } });
		return session;
	};

	// Process 1: run two turns on gemini-4-neon, persist JSONL, dispose and wipe all in-memory state.
	const neon = catalog("gemini-4-neon");
	const sm1 = SessionManager.create(dir, dir);
	const mock1 = transport((_body, n) => sse(completed("p1-turn-" + n, [{ type: "thought", signature: "cDF0aG91Z2h0", summary: [text("think " + n)] }, output("reply " + n)])));
	t.mock.method(globalThis, "fetch", mock1.fetch);
	const s1 = await openSession(sm1, neon);
	await s1.prompt("Hello process 1");
	await s1.prompt("Second turn process 1");
	const sessionFile = sm1.getSessionFile()!;
	assert.ok(sessionFile);
	s1.dispose();
	clearGoogleInteractionState(); // Simulate full cold process restart!

	// Process 2: reopen same JSONL on gemini-4-hydrogen (same endpoint + key) -> continues from p1-turn-2!
	const mock2 = transport((_body, n) => reply("p2-turn-" + n));
	t.mock.method(globalThis, "fetch", mock2.fetch);
	const sm2 = SessionManager.open(sessionFile);
	const s2 = await openSession(sm2, model);
	await s2.prompt("Resumed after restart");
	assert.equal(mock2.requests.length, 1);
	assert.equal(mock2.requests[0].body.previous_interaction_id, "p1-turn-2");
	// Pi emits an incremental <model> system_input patch when resuming on a different model while preserving previous_interaction_id.
	assert.deepEqual(mock2.requests[0].body.input, [
		{ type: "system_input", content: [text(`Updated system prompt section "model":\n\n<model>\nYou are powered by the model ${model.name} (id: ${model.id}, provider: ${model.provider}).\n</model>`)] },
		input("Resumed after restart"),
	]);
	s2.dispose();

	// Process 3: server reports p2-turn-1 expired (404) -> falls back once to full stateless replay WITH preserved same-origin thought signatures across models!
	clearGoogleInteractionState();
	const mock3 = transport((_body, n) => n === 1
		? googleError(404, "Interaction p2-turn-1 not found", undefined, "NOT_FOUND")
		: reply("p3-recovered"));
	t.mock.method(globalThis, "fetch", mock3.fetch);
	const sm3 = SessionManager.open(sessionFile);
	const s3 = await openSession(sm3, model);
	await s3.prompt("After server expiry");
	assert.equal(mock3.requests.length, 2);
	assert.equal(mock3.requests[0].body.previous_interaction_id, "p2-turn-1");
	assert.equal(mock3.requests[1].body.previous_interaction_id, undefined);
	assert.ok(mock3.requests[1].body.input.some((step: any) => step.type === "thought" && step.signature === "cDF0aG91Z2h0"),
		"same-origin thought signature must survive restart + cross-model fallback");

	// Process 4: switching API key drops BOTH previous_interaction_id AND prior-credential thought signatures!
	s3.dispose();
	clearGoogleInteractionState();
	await credentials.modify("google", async () => ({ type: "api_key", key: "proj-key-2" }));
	const mock4 = transport(() => reply("p4-new-cred"));
	t.mock.method(globalThis, "fetch", mock4.fetch);
	const sm4 = SessionManager.open(sessionFile);
	const s4 = await openSession(sm4, model);
	await s4.prompt("New credential");
	assert.equal(mock4.requests[0].body.previous_interaction_id, undefined);
	assert.ok(!mock4.requests[0].body.input.some((step: any) => step.type === "thought"),
		"cross-credential restart must strip prior-project thought signatures");

	// Process 5: context_edit omitting the latest assistant falls back cleanly to the last intact ancestor (p3-recovered),
	// malformed custom entries are ignored, and editing an earlier user message invalidates all anchors.
	s4.dispose();
	clearGoogleInteractionState();
	await credentials.modify("google", async () => ({ type: "api_key", key: "proj-key-1" }));
	const sm5 = SessionManager.open(sessionFile);
	sm5.appendCustomEntry(GOOGLE_INTERACTION_ENTRY_TYPE, { v: 1, interactionId: "../evil", prefixStepCount: 1, prefixHash: "0".repeat(64), toolsHash: "0".repeat(64), toolsStable: true, statefulTools: false, originHash: "0".repeat(64), responseFingerprint: "0".repeat(64) });
	sm5.appendCustomEntry(GOOGLE_INTERACTION_ENTRY_TYPE, { v: 1, interactionId: "bad-count", prefixStepCount: 0, prefixHash: "0".repeat(64), toolsHash: "0".repeat(64), toolsStable: true, statefulTools: false, originHash: "0".repeat(64), responseFingerprint: "0".repeat(64) });
	const lastAssistantEntry = [...sm5.getBranch()].reverse().find(e => e.type === "message" && e.message.role === "assistant")!;
	sm5.appendContextEdit(lastAssistantEntry.id, null);
	const mock5 = transport(() => reply("p5-edited"));
	t.mock.method(globalThis, "fetch", mock5.fetch);
	const s5 = await openSession(sm5, model);
	await s5.prompt("After omitting p4");
	assert.equal(mock5.requests[0].body.previous_interaction_id, "p3-recovered");
	assert.deepEqual(mock5.requests[0].body.input, [input("New credential"), input("After omitting p4")]);
	s5.dispose();

	clearGoogleInteractionState();
	const sm5b = SessionManager.open(sessionFile);
	const firstUserForEdit = sm5b.getBranch().find(e => e.type === "message" && e.message.role === "user")!;
	sm5b.appendContextEdit(firstUserForEdit.id, { content: "Rewritten root prompt" });
	const mock5b = transport(() => reply("p5b-fresh"));
	t.mock.method(globalThis, "fetch", mock5b.fetch);
	const s5b = await openSession(sm5b, model);
	await s5b.prompt("After editing root");
	assert.equal(mock5b.requests[0].body.previous_interaction_id, undefined);
	assert.equal(mock5b.requests[0].body.input[0].content[0].text, "Rewritten root prompt");
	s5b.dispose();

	// Process 6: /tree branch switch clears/switches anchor, preserves anchor when selecting an assistant leaf directly,
	// and invalidates stale pending turn_end records.
	clearGoogleInteractionState();
	const sm6 = SessionManager.open(sessionFile);
	const firstUserEntry = sm6.getBranch().find(e => e.type === "message" && e.message.role === "user")!;
	const firstAssistantEntry = sm6.getBranch().find(e => e.type === "message" && e.message.role === "assistant")!;
	const s6 = await openSession(sm6, model);
	const branchTurn = await stream(model, hello, { apiKey: "proj-key-1", sessionId: sm6.getSessionId(), fetch: async () => reply("stale-branch-reply") }).result();
	// Navigating tree bumps session epoch -> stale pending record cannot be claimed.
	await s6.navigateTree(firstUserEntry.id);
	assert.equal(takePublishedGoogleInteraction(sm6.getSessionId(), branchTurn), undefined);
	// Navigating directly to an assistant message entry still finds its child turn_end anchor!
	await s6.navigateTree(firstAssistantEntry.id);
	const treeMock = transport(() => reply("tree-cont"));
	t.mock.method(globalThis, "fetch", treeMock.fetch);
	await s6.prompt("Branch from first assistant");
	assert.equal(treeMock.requests[0].body.previous_interaction_id, "p1-turn-1");
	assert.deepEqual(treeMock.requests[0].body.input, [
		{ type: "system_input", content: [text(`Updated system prompt section "model":\n\n<model>\nYou are powered by the model ${model.name} (id: ${model.id}, provider: ${model.provider}).\n</model>`)] },
		input("Branch from first assistant"),
	]);
	s6.dispose();

	// Process 6b: compaction preserves originHash for assistant messages kept via firstKeptEntryId
	// while still preventing continuation across the compaction boundary.
	clearGoogleInteractionState();
	const compDir = await tempDir(t);
	const smComp = SessionManager.create(compDir, compDir);
	const compMock1 = transport((_body, n) => sse(completed("comp-" + n, [{ type: "thought", signature: "Y29tcHNpZw==", summary: [text("kept think")] }, output("kept reply " + n)])));
	t.mock.method(globalThis, "fetch", compMock1.fetch);
	const sc1 = await openSession(smComp, neon);
	await sc1.prompt("Turn before compaction");
	const keptUserEntry = smComp.getBranch().find(e => e.type === "message" && e.message.role === "user")!;
	smComp.appendCompaction("Compacted summary", keptUserEntry.id, 100);
	const compFile = smComp.getSessionFile()!;
	sc1.dispose();
	clearGoogleInteractionState();

	// Reopen on DIFFERENT model with SAME key: no continuation across compaction, but kept thought signature IS preserved!
	const compMock2 = transport(() => reply("comp-cross-model"));
	t.mock.method(globalThis, "fetch", compMock2.fetch);
	const sc2 = await openSession(SessionManager.open(compFile), model);
	await sc2.prompt("After compaction same key");
	assert.equal(compMock2.requests[0].body.previous_interaction_id, undefined);
	assert.ok(compMock2.requests[0].body.input.some((s: any) => s.type === "thought" && s.signature === "Y29tcHNpZw=="),
		"kept assistant message across compaction must retain originHash for same-key cross-model replay");
	sc2.dispose();

	// Reopen on SAME model (neon) with DIFFERENT key: kept thought signature MUST be stripped!
	clearGoogleInteractionState();
	await credentials.modify("google", async () => ({ type: "api_key", key: "proj-key-other" }));
	const compMock3 = transport(() => reply("comp-other-key"));
	t.mock.method(globalThis, "fetch", compMock3.fetch);
	const sc3 = await openSession(SessionManager.open(compFile), neon);
	await sc3.prompt("After compaction other key");
	assert.equal(compMock3.requests[0].body.previous_interaction_id, undefined);
	assert.ok(!compMock3.requests[0].body.input.some((s: any) => s.type === "thought"),
		"kept assistant message across compaction must drop thought signature when credentials change");
	sc3.dispose();
	await credentials.modify("google", async () => ({ type: "api_key", key: "proj-key-1" }));

	// Process 6c: turn_end checks branch membership via O(1) leaf/parent walk without calling getBranch().
	let turnEndHandler: ((event: any, ctx: any) => any) | undefined;
	await google({
		registerProvider() {},
		on(event: string, handler: any) { if (event === "turn_end") turnEndHandler = handler; },
	} as unknown as ExtensionAPI);
	assert.ok(turnEndHandler);
	const probeMsg = await stream(model, hello, { apiKey: "offline", sessionId: "o1-check", fetch: async () => reply("o1-turn") }).result();
	let getBranchCalls = 0;
	const o1Result = turnEndHandler({ message: probeMsg, messageEntryId: "leaf-1", entries: [] }, {
		sessionManager: {
			getSessionId: () => "o1-check",
			getLeafId: () => "leaf-1",
			getEntry: (id: string) => id === "leaf-1" ? { id: "leaf-1", parentId: null } : undefined,
			getBranch: () => { getBranchCalls++; return []; },
		},
	});
	assert.equal(getBranchCalls, 0, "turn_end must not scan full getBranch() when getLeafId/getEntry are available");
	assert.equal(o1Result?.entries?.length, 1);
	assert.equal(o1Result.entries[0].data.messageEntryId, "leaf-1");

	// Process 7: restart right after toolUse + toolResult resumes with previous_interaction_id and sends toolResult exactly once.
	clearGoogleInteractionState();
	const toolDir = await tempDir(t);
	const smTool = SessionManager.create(toolDir, toolDir);
	const runToolSession = async (sm: SessionManager) => {
		const modelRuntime = await ModelRuntime.create({ credentials, modelsPath: null, modelsStore: new InMemoryModelsStore(), refreshOnCreate: false });
		const loader = new DefaultResourceLoader({
			cwd: toolDir, agentDir: toolDir, settingsManager,
			noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
			extensionFactories: [google, pi => {
				pi.registerTool({
					name: "ping", label: "Ping", description: "Ping", parameters: Type.Object({ value: Type.String() }),
					async execute(_id, { value }) { return { content: [text("pong " + value)], details: undefined }; },
				});
			}],
		});
		await loader.reload();
		const { session } = await createAgentSession({
			cwd: toolDir, agentDir: toolDir, model, modelRuntime, settingsManager, sessionManager: sm, resourceLoader: loader, tools: ["ping"],
		});
		await session.bindExtensions({ onError: error => { throw new Error(String(error)); } });
		return session;
	};
	const toolMock1 = transport((_body, n) => n === 1
		? sse(completed("tool-turn-1", [call("p-1", "ping", { value: "ok" })], "requires_action"))
		: googleError(500, "simulated crash before second turn"));
	t.mock.method(globalThis, "fetch", toolMock1.fetch);
	const st1 = await runToolSession(smTool);
	await st1.prompt("Run ping");
	const toolSessionFile = smTool.getSessionFile()!;
	st1.dispose();
	clearGoogleInteractionState();

	// Reopen and continue from the pending toolResult without duplicating it.
	const toolMock2 = transport(() => reply("tool-turn-2"));
	t.mock.method(globalThis, "fetch", toolMock2.fetch);
	const smTool2 = SessionManager.open(toolSessionFile);
	// Drop the failed error assistant entry so the branch ends right at the persisted toolResult + anchor.
	const errEntry = [...smTool2.getBranch()].reverse().find(e => e.type === "message" && e.message.role === "assistant" && e.message.stopReason === "error");
	if (errEntry?.parentId) smTool2.branch(errEntry.parentId);
	const st2 = await runToolSession(smTool2);
	await st2.agent.continue();
	assert.equal(toolMock2.requests.length, 1);
	assert.equal(toolMock2.requests[0].body.previous_interaction_id, "tool-turn-1");
	assert.deepEqual(toolMock2.requests[0].body.input, [{ type: "function_result", call_id: "p-1", name: "ping", result: [text("pong ok")] }]);
	st2.dispose();

	// Process 7b: /tree selecting a toolUse assistant node directly (anchor sits AFTER toolResult) AND forking off a signed
	// assistant node onto a sibling branch both recover originHash and continuation after cold restart.
	clearGoogleInteractionState();
	const smTool3 = SessionManager.open(toolSessionFile);
	const toolAssistantEntry = smTool3.getBranch().find(e => e.type === "message" && e.message.role === "assistant" && e.message.responseId === "tool-turn-1")!;
	smTool3.branch(toolAssistantEntry.id);
	const toolMock3 = transport(() => reply("tool-from-assistant"));
	t.mock.method(globalThis, "fetch", toolMock3.fetch);
	const st3 = await runToolSession(smTool3);
	await st3.prompt("Branch right off toolUse assistant");
	assert.equal(toolMock3.requests[0].body.previous_interaction_id, "tool-turn-1");
	st3.dispose();

	// Fork off firstAssistantEntry on sessionFile onto a sibling branch, persist a new turn, cold-restart with a DIFFERENT
	// credential on the SAME model (neon): sibling anchor's originHash MUST still strip the old thought signature!
	clearGoogleInteractionState();
	const smFork = SessionManager.open(sessionFile);
	const forkParent = smFork.getBranch().find(e => e.type === "message" && e.message.role === "assistant" && e.message.responseId === "p1-turn-1")!;
	smFork.branch(forkParent.id);
	const forkMock1 = transport(() => reply("fork-reply"));
	t.mock.method(globalThis, "fetch", forkMock1.fetch);
	const sf1 = await openSession(smFork, neon);
	await sf1.prompt("Sibling branch prompt");
	sf1.dispose();

	clearGoogleInteractionState();
	await credentials.modify("google", async () => ({ type: "api_key", key: "proj-key-fork-other" }));
	const forkMock2 = transport(() => reply("fork-other-cred"));
	t.mock.method(globalThis, "fetch", forkMock2.fetch);
	const smForkReopen = SessionManager.open(sessionFile);
	const forkLeaf = smForkReopen.getEntries().find(e => e.type === "message" && e.message.role === "assistant" && e.message.responseId === "fork-reply")!;
	smForkReopen.branch(forkLeaf.id);
	const sf2 = await openSession(smForkReopen, neon);
	await sf2.prompt("Cold restart on forked branch with new key");
	assert.equal(forkMock2.requests[0].body.previous_interaction_id, undefined);
	assert.ok(!forkMock2.requests[0].body.input.some((s: any) => s.type === "thought"),
		"forked branch cold restart must restore ancestor originHash from sibling anchor and strip cross-credential thought signatures");
	sf2.dispose();
	await credentials.modify("google", async () => ({ type: "api_key", key: "proj-key-1" }));

	// Unit check: restoreGoogleInteractionHistory respects "off" state and linear scaling on alternating folds.
	clearGoogleInteractionState();
	const offMock = transport((_body, n) => n === 2 ? googleError(400, 'Unknown field "previous_interaction_id"') : reply("off-" + n));
	const offOpts = { apiKey: "offline", sessionId: "stay-off", fetch: offMock.fetch };
	const o1 = await stream(model, hello, offOpts).result();
	await stream(model, context(user("hello"), o1, user("two")), offOpts).result();
	restoreGoogleInteractionHistory("stay-off", [{ type: "custom", customType: GOOGLE_INTERACTION_ENTRY_TYPE, data: { v: 1, interactionId: "x", prefixStepCount: 1, prefixHash: "a".repeat(64), toolsHash: "b".repeat(64), toolsStable: true, statefulTools: false, originHash: "c".repeat(64), responseFingerprint: "d".repeat(64) } }], [o1], { force: true });
	await stream(model, context(user("hello"), o1, user("three")), offOpts).result();
	assert.equal(offMock.requests.at(-1)!.body.store, false);

	// Linear-time stress check: 60 alternating tool_search redefinitions plan cleanly without quadratic blowup.
	const alternating: Message[] = [{ role: "system", content: "Base", toolsAdded: [tool], timestamp: 0 }];
	for (let i = 0; i < 60; i++) {
		alternating.push(user(`u-${i}`), assistant([text(`a-${i}`)]), {
			role: "system", content: "",
			toolsRemoved: i > 0 ? [{ name: "tool_search" }] : undefined,
			toolsAdded: [{ name: "tool_search", description: `desc-${i}`, parameters: { type: "object", properties: {} } }],
			timestamp: i,
		});
	}
	alternating.push(user("final"));
	const started = performance.now();
	const stressBody = await payload({ messages: alternating });
	assert.ok(performance.now() - started < 2000, "planner must remain linear on repeated folds");
	assert.equal(stressBody.tools.find((t: any) => t.name === "tool_search")?.description, "desc-59");
});

test("pi-prime leaves Pi's google-ai-ultra OAuth provider, endpoint, and turn_end isolation intact", async t => {
	const dir = await tempDir(t);
	const credentials = new InMemoryCredentialStore();
	await credentials.modify("google", async () => ({ type: "api_key", key: "api-key-1" }));
	await credentials.modify("google-ai-ultra", async () => ({
		type: "oauth",
		access: "ultra-access-token",
		refresh: "ultra-refresh-token",
		expires: Date.now() + 3_600_000,
	}));
	const runtime = await ModelRuntime.create({ credentials, modelsPath: null, modelsStore: new InMemoryModelsStore(), refreshOnCreate: false });
	let turnEndHandler: ((event: any, ctx: any) => any) | undefined;
	await google({
		registerProvider: (provider: Provider) => runtime.registerNativeProvider(provider),
		on(event: string, handler: any) { if (event === "turn_end") turnEndHandler = handler; },
	} as unknown as ExtensionAPI);

	// 1. google-ai-ultra stays untouched with Pi's built-in OAuth subscription provider and 4 models.
	const ultraProvider = runtime.getProvider("google-ai-ultra");
	assert.ok(ultraProvider, "Pi must provide google-ai-ultra");
	assert.equal(ultraProvider.auth.oauth?.isSubscription, true);
	const ultraModel = runtime.getModel("google-ai-ultra", "gemini-4-neon")!;
	assert.ok(ultraModel);
	assert.equal(ultraModel.api, GOOGLE_INTERACTIONS_API);
	assert.equal(ultraModel.provider, "google-ai-ultra");

	// 2. Streaming through google-ai-ultra hits :createPerUserQuota with Bearer auth and store: false.
	const ultraMock = transport(() => sse(
		start(0, { type: "thought", signature: "dWx0cmEtc2ln" }),
		delta(0, { type: "thought_summary", content: text("ultra thinking") }),
		stop(0),
		start(1, { type: "model_output" }),
		delta(1, { type: "text", text: "ultra reply" }),
		stop(1),
		completed("ultra-id-1", [], "completed", { total_input_tokens: 10, total_output_tokens: 5 }),
	));
	const ultraRes = await runtime.streamSimple(ultraModel, hello, { reasoning: "high", fetch: ultraMock.fetch }).result();
	assert.equal(ultraRes.stopReason, "stop", ultraRes.errorMessage);
	assert.equal(ultraRes.responseId, "ultra-id-1");
	assert.equal(ultraMock.requests.length, 1);
	assert.ok(ultraMock.requests[0].url.endsWith("/interactions:createPerUserQuota"), ultraMock.requests[0].url);
	assert.equal(ultraMock.requests[0].headers.get("authorization"), "Bearer ultra-access-token");
	assert.equal(ultraMock.requests[0].headers.get("x-goog-api-key"), null);
	assert.equal(ultraMock.requests[0].body.store, false);

	// 3. turn_end skips branch traversal and persistence completely for google-ai-ultra turns.
	let leafReads = 0;
	const turnEndResult = turnEndHandler?.(
		{ message: ultraRes, messageEntryId: "ultra-entry", entries: [] },
		{ sessionManager: { getSessionId: () => "mixed-session", getLeafId: () => { leafReads++; return "ultra-entry"; }, getEntry: () => undefined } },
	);
	assert.equal(turnEndResult, undefined);
	assert.equal(leafReads, 0, "turn_end must ignore google-ai-ultra messages without walking the branch");

	// 4. Switching from google-ai-ultra to pi-prime's google API-key model in the same transcript
	// strips ultra's thought signature and hits /interactions with x-goog-api-key.
	const apiKeyModel = runtime.getModel("google", "gemini-4-neon")!;
	const apiKeyMock = transport(() => reply("api-key-turn-1"));
	const apiKeyRes = await runtime.streamSimple(apiKeyModel, context(user("hello"), ultraRes, user("continue on api key")), {
		sessionId: "mixed-session",
		fetch: apiKeyMock.fetch,
	}).result();
	assert.equal(apiKeyRes.stopReason, "stop", apiKeyRes.errorMessage);
	assert.equal(apiKeyMock.requests.length, 1);
	assert.ok(apiKeyMock.requests[0].url.endsWith("/interactions"), apiKeyMock.requests[0].url);
	assert.equal(apiKeyMock.requests[0].headers.get("x-goog-api-key"), "api-key-1");
	assert.equal(apiKeyMock.requests[0].body.store, true);
	assert.ok(!apiKeyMock.requests[0].body.input.some((s: any) => s.type === "thought"),
		"thought signatures from google-ai-ultra must not leak to google API-key requests");

	// 5. Custom API-key provider aliases using pi-prime's Interactions adapter keep turn_end persistence.
	const aliasModel = { ...apiKeyModel, provider: "office-gemini" };
	const aliasMock = transport(() => reply("alias-turn-1"));
	const aliasRes = await stream(aliasModel, hello, {
		apiKey: "alias-key",
		sessionId: "alias-session",
		fetch: aliasMock.fetch,
	}).result();
	assert.equal(aliasRes.stopReason, "stop", aliasRes.errorMessage);
	const aliasTurnEnd = turnEndHandler?.(
		{ message: aliasRes, messageEntryId: "alias-entry", entries: [] },
		{ sessionManager: { getSessionId: () => "alias-session", getLeafId: () => "alias-entry", getEntry: () => ({ id: "alias-entry", parentId: null }) } },
	);
	assert.equal(aliasTurnEnd?.entries?.length, 1);
	assert.equal(aliasTurnEnd?.entries?.[0]?.customType, GOOGLE_INTERACTION_ENTRY_TYPE);

	// 6. Reverse switch (google API-key -> google-ai-ultra) hits :createPerUserQuota cleanly and
	// cross-process branch restoration ignores google-ai-ultra messages while keeping google anchors.
	const backToUltraMock = transport(() => sse(completed("ultra-id-2", [output("back on ultra")])));
	const backToUltraRes = await runtime.streamSimple(
		ultraModel,
		context(user("hello"), ultraRes, user("continue on api key"), apiKeyRes, user("back to ultra")),
		{ fetch: backToUltraMock.fetch },
	).result();
	assert.equal(backToUltraRes.stopReason, "stop", backToUltraRes.errorMessage);
	assert.ok(backToUltraMock.requests[0].url.endsWith("/interactions:createPerUserQuota"));
	assert.equal(backToUltraMock.requests[0].body.store, false);

	const apiKeyAnchor = turnEndHandler?.(
		{ message: apiKeyRes, messageEntryId: "api-key-entry", entries: [] },
		{ sessionManager: { getSessionId: () => "mixed-session", getLeafId: () => "api-key-entry", getEntry: () => ({ id: "api-key-entry", parentId: null }) } },
	)?.entries?.[0];
	assert.ok(apiKeyAnchor, "api-key google turn must persist an anchor");
	clearGoogleInteractionState("mixed-session");
	restoreGoogleInteractionHistory(
		"mixed-session",
		[
			{ type: "message", id: "u1", parentId: null, timestamp: "", message: user("hello") },
			{ type: "message", id: "ultra-entry", parentId: "u1", timestamp: "", message: ultraRes },
			{ type: "message", id: "u2", parentId: "ultra-entry", timestamp: "", message: user("continue on api key") },
			{ type: "message", id: "api-key-entry", parentId: "u2", timestamp: "", message: apiKeyRes },
			{ type: "custom", id: "anchor-entry", parentId: "api-key-entry", timestamp: "", customType: GOOGLE_INTERACTION_ENTRY_TYPE, data: apiKeyAnchor.data },
			{ type: "message", id: "u3", parentId: "anchor-entry", timestamp: "", message: user("back to ultra") },
			{ type: "message", id: "ultra-entry-2", parentId: "u3", timestamp: "", message: backToUltraRes },
		],
		[user("hello"), ultraRes, user("continue on api key"), apiKeyRes, user("back to ultra"), backToUltraRes],
		{ force: true },
	);
	const resumedMock = transport(() => reply("api-key-resumed"));
	const resumedRes = await runtime.streamSimple(
		apiKeyModel,
		context(user("hello"), ultraRes, user("continue on api key"), apiKeyRes, user("back to ultra"), backToUltraRes, user("after restart")),
		{ sessionId: "mixed-session", fetch: resumedMock.fetch },
	).result();
	assert.equal(resumedRes.stopReason, "stop", resumedRes.errorMessage);
	assert.equal(resumedMock.requests[0].body.previous_interaction_id, apiKeyRes.responseId,
		"restoration must resume from the persisted api-key google anchor and ignore google-ai-ultra responseIds");
	void dir;
});

test("strict hydration replaces streamed {} or partial-key objects missing required params while preserving complete and zero-required-param calls", async () => {
	const lookupTool: Tool = {
		name: "lookup", description: "Lookup query",
		parameters: { type: "object", properties: { q: { type: "string" }, page: { type: "number" } }, required: ["q"] },
	};
	const emptyReqTool: Tool = {
		name: "ping", description: "Ping",
		parameters: { type: "object", properties: { note: { type: "string" } }, required: [] },
	};
	const noReqTool: Tool = {
		name: "status", description: "Status",
		parameters: { type: "object", properties: { verbose: { type: "boolean" } } },
	};
	const toolsCtx = normalizeContext({ messages: [user("hello")], tools: [lookupTool, emptyReqTool, noReqTool] });

	// 1. Streamed "{}" on required-param tool triggers GET hydration and emits toolcall_end with hydrated { q: "hello" }.
	const hydratedEmpty = wire((r, n) => {
		if (n === 1) {
			return sse(
				{ ...created("bg-req-empty"), event_id: "e0" },
				start(0, call("c1", "lookup")),
				delta(0, { type: "arguments_delta", arguments: "{}" }, { event_id: "e1" }),
				stop(0),
				{ event_type: "interaction.completed", interaction: { id: "bg-req-empty", status: "requires_action" } },
			);
		}
		if (r.method === "GET") {
			return Response.json({
				id: "bg-req-empty", status: "requires_action",
				steps: [input("hello"), call("c1", "lookup", { q: "hello" })],
			});
		}
		return reply("after-hydrated-empty");
	});
	const opts = { apiKey: "offline", sessionId: "r1-001-get", fetch: hydratedEmpty.fetch };
	const run = await collect(stream(model, toolsCtx, opts));
	assert.equal(run.result.stopReason, "toolUse", run.result.errorMessage);
	assert.equal(hydratedEmpty.requests.filter(r => r.method === "GET").length, 1);
	const endEvents = run.events.filter(e => e.type === "toolcall_end");
	assert.equal(endEvents.length, 1);
	assert.deepEqual(endEvents[0].toolCall, { type: "toolCall", id: "c1", name: "lookup", arguments: { q: "hello" } });
	assert.deepEqual(run.result.content, [{ type: "toolCall", id: "c1", name: "lookup", arguments: { q: "hello" } }]);
	assert.deepEqual(run.result.diagnostics?.map(d => [d.type, d.details]), [
		["google_interaction_hydrated", { interactionId: "bg-req-empty", attempt: 1, recoveredArguments: 1 }],
	]);
	// Prefix hash of the hydrated turn matches the server's stored interaction on continuation.
	await stream(model, normalizeContext({
		messages: [user("hello"), run.result, { role: "toolResult", toolName: "lookup", toolCallId: "c1", content: [text("found")], isError: false, timestamp: 0 }],
		tools: [lookupTool, emptyReqTool, noReqTool],
	}), opts).result();
	assert.equal(hydratedEmpty.requests[2].body.previous_interaction_id, "bg-req-empty");

	// 2. Anonymous SSE call streaming "{}" for required-param tool matches GET snapshot and replaces {}.
	const anonEmpty = wire((_r, n) => n === 1
		? sse(
			{ ...created("bg-anon-empty"), event_id: "e0" },
			start(0, { type: "function_call", name: "lookup" }),
			delta(0, { type: "arguments_delta", arguments: "{}" }, { event_id: "e1" }),
			stop(0),
			{ event_type: "interaction.completed", interaction: { id: "bg-anon-empty", status: "requires_action" } },
		)
		: Response.json({ id: "bg-anon-empty", status: "requires_action", steps: [input("hello"), call("real-c1", "lookup", { q: "hello" })] }));
	const anonRun = await collect(stream(model, toolsCtx, { apiKey: "offline", sessionId: "r1-001-anon", fetch: anonEmpty.fetch }));
	assert.equal(anonRun.result.stopReason, "toolUse", anonRun.result.errorMessage);
	assert.deepEqual(anonRun.events.filter(e => e.type === "toolcall_end").map(e => e.toolCall), [
		{ type: "toolCall", id: "real-c1", name: "lookup", arguments: { q: "hello" } },
	]);

	// 3. Inline interaction.completed snapshot providing { q: "inline" } resolves streamed "{}" without an extra GET.
	const inlineEmpty = wire(() => sse(
		{ ...created("bg-inline-empty"), event_id: "e0" },
		start(0, call("c2", "lookup")),
		delta(0, { type: "arguments_delta", arguments: "{}" }, { event_id: "e1" }),
		stop(0),
		completed("bg-inline-empty", [call("c2", "lookup", { q: "inline" })], "requires_action"),
	));
	const inlineRun = await collect(stream(model, toolsCtx, { apiKey: "offline", sessionId: "r1-001-inline", fetch: inlineEmpty.fetch }));
	assert.equal(inlineRun.result.stopReason, "toolUse", inlineRun.result.errorMessage);
	assert.equal(inlineEmpty.requests.length, 1);
	assert.deepEqual(inlineRun.events.filter(e => e.type === "toolcall_end").map(e => e.toolCall), [
		{ type: "toolCall", id: "c2", name: "lookup", arguments: { q: "inline" } },
	]);

	// 4. Zero-required-param tools (empty required: [] or omitted required) streaming "{}" close immediately with {} and zero GETs.
	for (const toolName of ["ping", "status"] as const) {
		const zeroMock = wire(() => sse(
			{ ...created("bg-zero-" + toolName), event_id: "e0" },
			start(0, call("z1", toolName)),
			delta(0, { type: "arguments_delta", arguments: "{}" }, { event_id: "e1" }),
			stop(0),
			{ event_type: "interaction.completed", interaction: { id: "bg-zero-" + toolName, status: "requires_action" } },
		));
		const zeroRun = await collect(stream(model, toolsCtx, { apiKey: "offline", sessionId: "r1-001-" + toolName, fetch: zeroMock.fetch }));
		assert.equal(zeroRun.result.stopReason, "toolUse", toolName);
		assert.equal(zeroMock.requests.length, 1, toolName);
		assert.deepEqual(zeroRun.events.filter(e => e.type === "toolcall_end").map(e => e.toolCall), [
			{ type: "toolCall", id: "z1", name: toolName, arguments: {} },
		], toolName);
	}

	// 5. Non-empty valid JSON missing required param ({"page":1} missing "q") retries lagging GET and emits { page: 1, q: "hello" }.
	const partialKeys = wire((r, n) => {
		if (n === 1) {
			return sse(
				{ ...created("bg-partial-keys"), event_id: "e0" },
				start(0, call("c-part", "lookup")),
				delta(0, { type: "arguments_delta", arguments: '{"page":1}' }, { event_id: "e1" }),
				stop(0),
				{ event_type: "interaction.completed", interaction: { id: "bg-partial-keys", status: "requires_action" } },
			);
		}
		if (r.method === "GET" && n === 2) {
			return Response.json({
				id: "bg-partial-keys", status: "requires_action",
				steps: [input("hello"), call("c-part", "lookup", { page: 1 })],
			});
		}
		if (r.method === "GET") {
			return Response.json({
				id: "bg-partial-keys", status: "requires_action",
				steps: [input("hello"), call("c-part", "lookup", { page: 1, q: "hello" })],
			});
		}
		return reply("after-partial-keys");
	});
	const partialOpts = { apiKey: "offline", sessionId: "r2-001-partial", maxRetryDelayMs: 1, fetch: partialKeys.fetch };
	const partialRun = await collect(stream(model, toolsCtx, partialOpts));
	assert.equal(partialRun.result.stopReason, "toolUse", partialRun.result.errorMessage);
	assert.equal(partialKeys.requests.filter(r => r.method === "GET").length, 2);
	const partialEnds = partialRun.events.filter(e => e.type === "toolcall_end");
	assert.equal(partialEnds.length, 1);
	assert.deepEqual(partialEnds[0].toolCall, { type: "toolCall", id: "c-part", name: "lookup", arguments: { page: 1, q: "hello" } });
	assert.deepEqual(partialRun.result.content, [{ type: "toolCall", id: "c-part", name: "lookup", arguments: { page: 1, q: "hello" } }]);
	assert.deepEqual(partialRun.result.diagnostics?.map(d => [d.type, d.details]), [
		["google_interaction_hydrated", { interactionId: "bg-partial-keys", attempt: 2, recoveredArguments: 1 }],
	]);

	// Anonymous SSE call streaming {"page":1} also matches GET snapshot and replaces with { page: 1, q: "hello" }.
	const anonPartial = wire((_r, n) => n === 1
		? sse(
			{ ...created("bg-anon-part"), event_id: "e0" },
			start(0, { type: "function_call", name: "lookup" }),
			delta(0, { type: "arguments_delta", arguments: '{"page":1}' }, { event_id: "e1" }),
			stop(0),
			{ event_type: "interaction.completed", interaction: { id: "bg-anon-part", status: "requires_action" } },
		)
		: Response.json({ id: "bg-anon-part", status: "requires_action", steps: [input("hello"), call("anon-p1", "lookup", { page: 1, q: "hello" })] }));
	const anonPartialRun = await collect(stream(model, toolsCtx, { apiKey: "offline", sessionId: "r2-001-anon-part", fetch: anonPartial.fetch }));
	assert.equal(anonPartialRun.result.stopReason, "toolUse", anonPartialRun.result.errorMessage);
	assert.deepEqual(anonPartialRun.events.filter(e => e.type === "toolcall_end").map(e => e.toolCall), [
		{ type: "toolCall", id: "anon-p1", name: "lookup", arguments: { page: 1, q: "hello" } },
	]);

	// Normal call already containing all required params makes zero GET requests.
	const completeReq = wire(() => sse(
		{ ...created("bg-complete-req"), event_id: "e0" },
		start(0, call("c-ok", "lookup")),
		delta(0, { type: "arguments_delta", arguments: '{"page":1,"q":"ready"}' }, { event_id: "e1" }),
		stop(0),
		{ event_type: "interaction.completed", interaction: { id: "bg-complete-req", status: "requires_action" } },
	));
	const completeReqRun = await collect(stream(model, toolsCtx, { apiKey: "offline", sessionId: "r2-001-ok", fetch: completeReq.fetch }));
	assert.equal(completeReqRun.result.stopReason, "toolUse");
	assert.equal(completeReq.requests.length, 1);
	assert.deepEqual(completeReqRun.events.filter(e => e.type === "toolcall_end").map(e => e.toolCall), [
		{ type: "toolCall", id: "c-ok", name: "lookup", arguments: { page: 1, q: "ready" } },
	]);
});

test("completion and GET snapshots recover unmatched trailing model_output steps without duplicating matched or reformatted text", async () => {
	// 1. Streamed text block A matched in interaction.completed [A, B] -> A stays at contentIndex 0 once, B recovered at contentIndex 1.
	const inlineTwo = wire(() => sse(
		{ ...created("bg-two-text"), event_id: "e0" },
		start(0, output("")),
		delta(0, { type: "text", text: "Block A" }, { event_id: "e1" }),
		stop(0),
		completed("bg-two-text", [output("Block A"), output("Block B")]),
	));
	const inlineRun = await collect(stream(model, hello, { apiKey: "offline", sessionId: "r1-006-inline", fetch: inlineTwo.fetch }));
	assert.equal(inlineRun.result.stopReason, "stop", inlineRun.result.errorMessage);
	assert.equal(inlineTwo.requests.length, 1);
	assert.deepEqual(inlineRun.result.content, [text("Block A"), text("Block B")]);
	assert.deepEqual(
		inlineRun.events
			.filter((e): e is Extract<AssistantMessageEvent, { type: "text_start" | "text_delta" | "text_end" }> =>
				e.type === "text_start" || e.type === "text_delta" || e.type === "text_end")
			.map(e => e.type === "text_start" ? [e.type, e.contentIndex]
				: e.type === "text_delta" ? [e.type, e.contentIndex, e.delta]
				: [e.type, e.contentIndex, e.content]),
		[
			["text_start", 0], ["text_delta", 0, "Block A"], ["text_end", 0, "Block A"],
			["text_start", 1], ["text_delta", 1, "Block B"], ["text_end", 1, "Block B"],
		],
	);

	// 2. Interleaved blocks during GET hydration ([A, toolCall, B]) preserve existing contentIndices for A (0) and toolCall (1) and recover B at 2.
	const getInterleaved = wire((r, n) => {
		if (n === 1) {
			return sse(
				{ ...created("bg-interleaved"), event_id: "e0" },
				start(0, output("Intro")), stop(0),
				start(1, call("c1", "read")), stop(1),
				{ event_type: "interaction.completed", interaction: { id: "bg-interleaved", status: "requires_action" } },
			);
		}
		if (r.method === "GET") {
			return Response.json({
				id: "bg-interleaved", status: "requires_action",
				steps: [input("hello"), output("Intro"), call("c1", "read", { id: "42" }), output("Outro")],
			});
		}
		return reply();
	});
	const interleavedRun = await collect(stream(model, hello, { apiKey: "offline", sessionId: "r1-006-get", fetch: getInterleaved.fetch }));
	assert.equal(interleavedRun.result.stopReason, "toolUse", interleavedRun.result.errorMessage);
	assert.deepEqual(interleavedRun.result.content, [
		text("Intro"),
		{ type: "toolCall", id: "c1", name: "read", arguments: { id: "42" } },
		text("Outro"),
	]);
	assert.deepEqual(interleavedRun.events.filter(e => e.type === "text_end").map(e => [e.contentIndex, e.content]), [
		[0, "Intro"], [2, "Outro"],
	]);
	assert.deepEqual(interleavedRun.events.filter(e => e.type === "toolcall_end").map(e => [e.contentIndex, e.toolCall.arguments]), [
		[1, { id: "42" }],
	]);

	// 3. Streamed combined/reformatted text that does NOT match snapshot steps [part1, part2] is never duplicated.
	const reformatted = await collect(stream(model, hello, {
		apiKey: "offline",
		fetch: async () => sse(
			start(0, output("Hello world")), stop(0),
			completed("reformatted-id", [output("Hello "), output("world")]),
		),
	}));
	assert.equal(reformatted.result.stopReason, "stop");
	assert.deepEqual(reformatted.result.content, [text("Hello world")]);

	// 4. Unmatched earlier/middle snapshot model_output steps before a later matched streamed block are never appended out of order.
	const onlyTail = await collect(stream(model, hello, {
		apiKey: "offline",
		fetch: async () => sse(
			start(1, output("Block B")), stop(1),
			completed("only-b", [output("Block A"), output("Block B")]),
		),
	}));
	assert.equal(onlyTail.result.stopReason, "stop");
	assert.deepEqual(onlyTail.result.content, [text("Block B")]);

	const skippedMiddle = await collect(stream(model, hello, {
		apiKey: "offline",
		fetch: async () => sse(
			start(0, output("Block A")), stop(0),
			start(2, output("Block C")), stop(2),
			completed("skip-mid", [output("Block A"), output("Block B"), output("Block C")]),
		),
	}));
	assert.equal(skippedMiddle.result.stopReason, "stop");
	assert.deepEqual(skippedMiddle.result.content, [text("Block A"), text("Block C")]);

	const skippedMiddleWithTrailing = await collect(stream(model, hello, {
		apiKey: "offline",
		fetch: async () => sse(
			start(0, output("Block A")), stop(0),
			start(2, output("Block C")), stop(2),
			completed("skip-mid-trail", [output("Block A"), output("Block B"), output("Block C"), output("Block D")]),
		),
	}));
	assert.equal(skippedMiddleWithTrailing.result.stopReason, "stop");
	assert.deepEqual(skippedMiddleWithTrailing.result.content, [text("Block A"), text("Block C"), text("Block D")]);
});

test("hydration never downgrades complete tool args, resolves bipartite anonymous tool matches, and preserves text order around tools", async () => {
	const searchTool: Tool = {
		name: "search",
		description: "Search",
		parameters: {
			type: "object",
			properties: { q: { type: "string" }, format: { type: "string" } },
			required: ["q", "format"],
		},
	};
	const searchCtx = normalizeContext({ messages: [user("hello")], tools: [searchTool] });

	// 1. Complete args on SSE step.start (no arguments_delta) are never downgraded by an incomplete snapshot object.
	const noDowngradeStart = wire((r, n) => n === 1
		? sse(
			{ ...created("bg-no-downgrade-start"), event_id: "e0" },
			start(0, call("c1", "search", { q: "pi", format: "json" })), stop(0),
			start(1, { type: "thought", summary: [text("thinking")] }), stop(1),
			{ event_type: "interaction.completed", interaction: { id: "bg-no-downgrade-start", status: "requires_action" } },
		)
		: Response.json({
			id: "bg-no-downgrade-start", status: "requires_action",
			steps: [
				input("hello"),
				call("c1", "search", { q: "pi" }),
				{ type: "thought", summary: [text("thinking")], signature: "c2ln" },
			],
		}));
	const noDowngradeRun = await collect(stream(model, searchCtx, { apiKey: "offline", sessionId: "r1-002-start", fetch: noDowngradeStart.fetch }));
	assert.equal(noDowngradeRun.result.stopReason, "toolUse", noDowngradeRun.result.errorMessage);
	assert.deepEqual(noDowngradeRun.result.content, [
		{ type: "toolCall", id: "c1", name: "search", arguments: { q: "pi", format: "json" } },
		{ type: "thinking", thinking: "thinking", thinkingSignature: "c2ln" },
	]);
	assert.deepEqual(noDowngradeRun.events.filter(e => e.type === "toolcall_end").map(e => e.toolCall.arguments), [
		{ q: "pi", format: "json" },
	]);

	// 2. Previously hydrated complete args are never downgraded by a subsequent lagging snapshot carrying incomplete args.
	const noDowngradeHydrated = wire((r, n) => n === 1
		? sse(
			{ ...created("bg-no-downgrade-hyd"), event_id: "e0" },
			start(0, call("c1", "search")),
			delta(0, { type: "arguments_delta", arguments: '{"q":"pi"}' }, { event_id: "e1" }), stop(0),
			start(1, { type: "thought", summary: [text("thinking")] }), stop(1),
			completed("bg-no-downgrade-hyd", [
				call("c1", "search", { q: "pi", format: "json" }),
				{ type: "thought", summary: [text("thinking")] },
			], "requires_action"),
		)
		: Response.json({
			id: "bg-no-downgrade-hyd", status: "requires_action",
			steps: [
				input("hello"),
				call("c1", "search", { q: "pi" }),
				{ type: "thought", summary: [text("thinking")], signature: "c2ln" },
			],
		}));
	const noDowngradeHydRun = await collect(stream(model, searchCtx, { apiKey: "offline", sessionId: "r1-003-hyd", fetch: noDowngradeHydrated.fetch }));
	assert.equal(noDowngradeHydRun.result.stopReason, "toolUse", noDowngradeHydRun.result.errorMessage);
	assert.deepEqual(noDowngradeHydRun.result.content, [
		{ type: "toolCall", id: "c1", name: "search", arguments: { q: "pi", format: "json" } },
		{ type: "thinking", thinking: "thinking", thinkingSignature: "c2ln" },
	]);

	// 3. Ambiguous subset-compatible anonymous call at index 0 never steals the only valid snapshot step for sibling at index 1.
	const bipartiteAnon = wire((r, n) => n === 1
		? sse(
			{ ...created("bg-bipartite"), event_id: "e0" },
			start(0, { type: "function_call", name: "search", arguments: {} }),
			delta(0, { type: "arguments_delta", arguments: '{"q":"pi"}' }, { event_id: "e1" }), stop(0),
			start(1, { type: "function_call", name: "search", arguments: {} }),
			delta(1, { type: "arguments_delta", arguments: '{"q":"pi","format":"json"}' }, { event_id: "e2" }), stop(1),
			{ event_type: "interaction.completed", interaction: { id: "bg-bipartite", status: "requires_action" } },
		)
		: Response.json({
			id: "bg-bipartite", status: "requires_action",
			steps: [
				input("hello"),
				call("server-json", "search", { q: "pi", format: "json" }),
				call("server-yaml", "search", { q: "pi", format: "yaml" }),
			],
		}));
	const bipartiteRun = await collect(stream(model, searchCtx, { apiKey: "offline", sessionId: "r1-004-bipartite", fetch: bipartiteAnon.fetch }));
	assert.equal(bipartiteRun.result.stopReason, "toolUse", bipartiteRun.result.errorMessage);
	assert.deepEqual(bipartiteRun.result.content, [
		{ type: "toolCall", id: "server-yaml", name: "search", arguments: { q: "pi", format: "yaml" } },
		{ type: "toolCall", id: "server-json", name: "search", arguments: { q: "pi", format: "json" } },
	]);
	assert.equal(bipartiteAnon.requests.filter(r => r.method === "GET").length, 1);

	// 4. Unmatched snapshot text occurring before an already-emitted tool call is never appended after the tool call.
	const preToolMidText = await collect(stream(model, searchCtx, {
		apiKey: "offline",
		fetch: async () => sse(
			start(0, output("Block A")), stop(0),
			start(2, call("c1", "search", { q: "pi", format: "json" })), stop(2),
			completed("pre-tool-mid", [
				output("Block A"),
				output("Block B"),
				call("c1", "search", { q: "pi", format: "json" }),
			], "requires_action"),
		),
	}));
	assert.equal(preToolMidText.result.stopReason, "toolUse");
	assert.deepEqual(preToolMidText.result.content, [
		text("Block A"),
		{ type: "toolCall", id: "c1", name: "search", arguments: { q: "pi", format: "json" } },
	]);

	const preToolLeadText = await collect(stream(model, searchCtx, {
		apiKey: "offline",
		fetch: async () => sse(
			start(1, call("c1", "search", { q: "pi", format: "json" })), stop(1),
			completed("pre-tool-lead", [
				output("Block A"),
				call("c1", "search", { q: "pi", format: "json" }),
			], "requires_action"),
		),
	}));
	assert.equal(preToolLeadText.result.stopReason, "toolUse");
	assert.deepEqual(preToolLeadText.result.content, [
		{ type: "toolCall", id: "c1", name: "search", arguments: { q: "pi", format: "json" } },
	]);
});
