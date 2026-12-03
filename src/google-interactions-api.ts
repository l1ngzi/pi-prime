import { createHash, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
	appendAssistantMessageDiagnostic, calculateCost, clampThinkingLevel, collapseSystemMessages, createAssistantMessageEventStream,
	getCurrentTools, getIdentityHeaders, getInitialSystemMessage, getSystemMessageText, isContextOverflow, registerSessionResourceCleanup,
	ToolCallArgumentsStream, withoutInitialSystemMessage,
	type Api, type AssistantMessage, type AssistantMessageEventStream, type GoogleCompat, type GoogleOptions, type ImageContent, type Message,
	type Model, type ModelThinkingLevel, type SimpleStreamOptions, type StreamFunction, type StreamOptions,
	type TextContent, type ThinkingContent, type Tool, type ToolCall, type TranscriptContext, type Usage,
} from "@earendil-works/pi-ai";

export const GOOGLE_INTERACTIONS_API = "google-interactions" as const;
export type GoogleInteractionsThinkingLevel = "minimal" | "low" | "medium" | "high" | "xhigh";
export type GoogleInteractionsServiceTier = "flex" | "standard" | "priority" | "deferred" | (string & {});
export interface GoogleInteractionsOptions extends StreamOptions {
	toolChoice?: "auto" | "none" | "any";
	thinking?: {
		enabled: boolean;
		level?: GoogleInteractionsThinkingLevel | Uppercase<GoogleInteractionsThinkingLevel>;
		budgetTokens?: number;
	};
	thinkingSummaries?: "auto" | "none";
	serviceTier?: GoogleInteractionsServiceTier;
	store?: boolean;
}

type ChatModel = Model<Api>;
// A caller typed against generateContent can also pass its "unspecified" enum sentinel.
type RequestOptions = Omit<GoogleInteractionsOptions, "thinking"> & {
	thinking?: GoogleInteractionsOptions["thinking"] | GoogleOptions["thinking"];
};
type WireText = { type: "text"; text: string };
type WireImage = { type: "image"; mime_type: string; data: string };
type Subcontent = WireText | WireImage;
type Step =
	| { type: "user_input"; content: Subcontent[] }
	| { type: "model_output"; content: WireText[] }
	| { type: "thought"; signature: string; summary?: WireText[] }
	| { type: "function_call"; id: string; name: string; arguments: ToolCall["arguments"] }
	| { type: "function_result"; call_id: string; name: string; is_error?: true; result: Subcontent[] };

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cleanText(text: string): string {
	return text.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "");
}

function wireText(text: string): WireText {
	return { type: "text", text: cleanText(text) };
}

function subcontent(blocks: (TextContent | ImageContent)[], vision: boolean, placeholder: string): Subcontent[] {
	const result: Subcontent[] = [];
	for (const block of blocks) {
		if (block.type === "text") result.push(wireText(block.text));
		else if (vision) result.push({ type: "image", mime_type: block.mimeType, data: block.data });
		else {
			const previous = result.at(-1);
			if (previous?.type !== "text" || previous.text !== placeholder) result.push(wireText(placeholder));
		}
	}
	return result;
}

function geminiMajorVersion(model: ChatModel): number | undefined {
	const version = /gemini(?:-live)?-(\d+)/i.exec(model.id);
	return version ? Number(version[1]) : undefined;
}

function sameModel(model: ChatModel, message: AssistantMessage): boolean {
	return message.provider === model.provider && message.api === model.api && message.model === model.id;
}

function assistantSteps(model: ChatModel, message: AssistantMessage, normalizeId: (id: string) => string): Step[] {
	const same = sameModel(model, message);
	const steps: Step[] = [];
	for (const block of message.content ?? []) {
		switch (block.type) {
			case "thinking": {
				const signature = block.thinkingSignature;
				if (!same || !signature || signature.length % 4 !== 0 || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(signature)) break;
				const summary = wireText(block.thinking ?? "");
				steps.push({ type: "thought", signature, ...(summary.text && { summary: [summary] }) });
				break;
			}
			case "text": {
				const text = wireText(block.text);
				if (!text.text) break;
				const previous = steps.at(-1);
				if (previous?.type === "model_output") previous.content.push(text);
				else steps.push({ type: "model_output", content: [text] });
				break;
			}
			case "toolCall":
				steps.push({ type: "function_call", id: same ? block.id : normalizeId(block.id), name: block.name, arguments: block.arguments ?? {} });
				break;
		}
	}
	return steps;
}

function transcriptSteps(model: ChatModel, messages: Message[]): Step[] {
	const vision = model.input.includes("image");
	const inlineImages = (geminiMajorVersion(model) ?? 3) >= 3;
	const steps: Step[] = [], deferredImages: WireImage[] = [];
	const pending = new Map<string, string>(), aliases = new Map<string, string>();
	// Reserve existing IDs, including IDs from later turns, before minting a replacement.
	const reserved = new Set<string>();
	for (const message of messages) {
		if (message.role === "assistant") for (const block of message.content ?? []) {
			if (block.type === "toolCall") reserved.add(block.id);
		}
	}
	function normalizeId(id: string): string {
		if (/^[a-zA-Z0-9_-]{1,64}$/.test(id)) return id;
		const existing = aliases.get(id);
		if (existing) return existing;
		let suffix = 0, candidate: string;
		do {
			candidate = createHash("sha256").update(JSON.stringify([id, suffix++])).digest("hex");
		} while (reserved.has(candidate));
		reserved.add(candidate);
		aliases.set(id, candidate);
		return candidate;
	}
	function finishResults(): void {
		for (const [id, name] of pending) {
			steps.push({ type: "function_result", call_id: id, name, is_error: true, result: [wireText("No result provided")] });
		}
		pending.clear();
		if (deferredImages.length) {
			steps.push({ type: "user_input", content: [wireText("Tool result image:"), ...deferredImages] });
			deferredImages.length = 0;
		}
	}
	for (const message of messages) {
		if (message.role === "system") continue;
		if (message.role === "toolResult") {
			const id = pending.has(message.toolCallId) ? message.toolCallId : aliases.get(message.toolCallId) ?? message.toolCallId;
			pending.delete(id);
			const content = subcontent(message.content ?? [], vision, "(tool image omitted: model does not support images)");
			const images = content.filter((part): part is WireImage => part.type === "image");
			const text = content.filter((part): part is WireText => part.type === "text").map(part => part.text).join("\n");
			const result: Subcontent[] = [];
			if (text || !images.length) result.push(wireText(text));
			if (inlineImages) result.push(...images);
			else if (images.length) {
				if (!text) result.push(wireText("(see attached image)"));
				deferredImages.push(...images);
			}
			steps.push({ type: "function_result", call_id: id, name: message.toolName, ...(message.isError && { is_error: true }), result });
			continue;
		}
		finishResults();
		if (message.role === "user") {
			const content = typeof message.content === "string" ? [wireText(message.content)]
				: subcontent(message.content ?? [], vision, "(image omitted: model does not support images)");
			if (content.some(part => part.type === "image" || part.text)) steps.push({ type: "user_input", content });
		} else if (message.stopReason !== "error" && message.stopReason !== "aborted") {
			for (const step of assistantSteps(model, message, normalizeId)) {
				steps.push(step);
				if (step.type === "function_call") pending.set(step.id, step.name);
			}
		}
	}
	finishResults();
	return steps;
}

// Pi's strict sampling subset. Only schema positions are visited: property names and literal
// data in default, examples and enum can themselves contain words like "const" or "$ref".
const unsupportedStrictKeys = ["$ref", "$defs", "definitions", "allOf", "oneOf", "patternProperties", "dependentSchemas",
	"dependencies", "unevaluatedProperties", "propertyNames", "contains", "prefixItems", "not", "if", "then", "else"];
const nameMaps = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas", "dependencies"]);
const subschemas = new Set(["additionalProperties", "unevaluatedProperties", "propertyNames", "items", "prefixItems", "additionalItems",
	"unevaluatedItems", "contains", "allOf", "anyOf", "oneOf", "not", "if", "then", "else", "contentSchema"]);

function rewriteConstAsEnum(schema: unknown): unknown {
	if (Array.isArray(schema)) return schema.map(rewriteConstAsEnum);
	if (!isRecord(schema)) return schema;
	return Object.fromEntries(Object.entries(schema).map(([key, value]) => {
		if (key === "const" && schema.enum === undefined && (typeof value === "string" || typeof value === "number")) return ["enum", [value]];
		if (nameMaps.has(key) && isRecord(value)) {
			return [key, Object.fromEntries(Object.entries(value).map(([name, property]) => [name, rewriteConstAsEnum(property)]))];
		}
		return [key, subschemas.has(key) ? rewriteConstAsEnum(value) : value];
	}));
}

function allowsNull(schema: unknown): boolean {
	return isRecord(schema) && (schema.type === "null" || (Array.isArray(schema.type) && schema.type.includes("null"))
		|| schema.const === null || (Array.isArray(schema.enum) && schema.enum.includes(null))
		|| (Array.isArray(schema.anyOf) && schema.anyOf.some(allowsNull)));
}

class UnsupportedSchema extends Error {}

function makeStrict(schema: unknown): void {
	if (!isRecord(schema)) throw new UnsupportedSchema("boolean schemas are unsupported");
	const key = unsupportedStrictKeys.find(key => schema[key] !== undefined);
	if (key) throw new UnsupportedSchema(`${key} schemas are unsupported`);
	if (schema.type === undefined && schema.anyOf === undefined && schema.enum === undefined) throw new UnsupportedSchema("schemas without a type are unsupported");
	if (schema.anyOf !== undefined) {
		if (!Array.isArray(schema.anyOf) || !schema.anyOf.length) throw new UnsupportedSchema("anyOf must contain at least one schema");
		for (const variant of schema.anyOf) {
			if (isRecord(variant)) {
				const types = Array.isArray(variant.type) ? variant.type : [variant.type];
				if (types.includes("object") || types.includes("array") || variant.properties !== undefined || variant.items !== undefined) {
					throw new UnsupportedSchema("object and array unions are unsupported");
				}
			}
			makeStrict(variant);
		}
	}
	if (schema.items !== undefined) {
		if (Array.isArray(schema.items)) throw new UnsupportedSchema("tuple schemas are unsupported");
		makeStrict(schema.items);
	}
	if (schema.type !== "object") {
		if (schema.properties !== undefined) throw new UnsupportedSchema("properties require type object");
		return;
	}
	if (schema.additionalProperties !== undefined && schema.additionalProperties !== false) throw new UnsupportedSchema("schema-valued or true additionalProperties is unsupported");
	if (schema.properties !== undefined && !isRecord(schema.properties)) throw new UnsupportedSchema("object properties must be a schema map");
	if (schema.required !== undefined && (!Array.isArray(schema.required) || schema.required.some(key => typeof key !== "string"))) {
		throw new UnsupportedSchema("object required must be a string array");
	}
	const properties = schema.properties ?? {};
	const keys = Object.keys(properties), required = new Set(schema.required);
	if ([...required].some(key => !Object.hasOwn(properties, key))) throw new UnsupportedSchema("required contains an unknown property");
	for (const [name, property] of Object.entries(properties)) {
		makeStrict(property);
		if (!required.has(name) && !allowsNull(property)) properties[name] = { anyOf: [property, { type: "null" }] };
	}
	schema.required = keys;
	schema.additionalProperties = false;
}

function toolParameters(tool: Tool, supported: boolean): { parameters: unknown; strict: boolean } {
	const sampling = tool.constrainedSampling;
	if (sampling && sampling.type === "json_schema") {
		try {
			if (!supported) throw new UnsupportedSchema("strict tools are unsupported");
			const schema = structuredClone(tool.parameters);
			if (!isRecord(schema) || schema.type !== "object") throw new UnsupportedSchema("root schema must have type object");
			makeStrict(schema);
			return { parameters: rewriteConstAsEnum(schema), strict: true };
		} catch (error) {
			if (!(error instanceof UnsupportedSchema)) throw error;
			if (sampling.strict === "require") throw new Error(`Tool "${tool.name}" requires JSON-schema constrained sampling, but ${error.message}.`);
		}
	}
	return { parameters: rewriteConstAsEnum(tool.parameters), strict: false };
}

function thinkingLevel(model: ChatModel, requested: ModelThinkingLevel): GoogleInteractionsThinkingLevel | undefined {
	const level = clampThinkingLevel(model, requested);
	if (level === "off") return undefined;
	const mapped = model.thinkingLevelMap?.[level];
	const value = typeof mapped === "string" ? mapped.toLowerCase() : level;
	if (/gemini-2\.5-/i.test(model.id) && value === "minimal") return "low";
	if (value === "max" || (/gemini-2\.5-/i.test(model.id) && value === "xhigh")) return "high";
	switch (value) {
		case "minimal": case "low": case "medium": case "high": case "xhigh": return value;
		default: throw new Error(`Unsupported Google thinking level mapping for ${model.provider}/${model.id}: ${level} -> ${value}`);
	}
}

function budgetLevel(budget?: number): GoogleInteractionsThinkingLevel {
	// Legacy GoogleOptions budgets use 2,048 tokens for low and 8,192 for medium.
	if (budget === undefined || budget < 0) return "medium";
	if (budget <= 1024) return "minimal";
	if (budget <= 2048) return "low";
	return budget <= 8192 ? "medium" : "high";
}

function requestFields(model: ChatModel, messages: Message[], options: RequestOptions, simpleLevel?: ModelThinkingLevel) {
	const initial = getInitialSystemMessage(messages);
	const instruction = initial && cleanText(getSystemMessageText(initial));
	const supported = (model.compat as GoogleCompat | undefined)?.supportsStrictMode ?? (geminiMajorVersion(model) ?? 0) >= 3;
	let validated = false;
	const tools = getCurrentTools(messages).map(tool => {
		const { parameters, strict } = toolParameters(tool, supported);
		validated ||= strict;
		return { type: "function", name: tool.name, description: tool.description, parameters };
	});
	const tier = options.serviceTier ?? options.samplingParams?.service_tier;
	const common = { stream: true, ...(instruction && { system_instruction: instruction }), ...(tools.length > 0 && { tools }),
		...(typeof tier === "string" && { service_tier: tier }) };
	if (/^deep-research-|^antigravity-/i.test(model.id)) {
		return { ...common, agent: model.id, background: true, agent_config: { type: "deep-research", thinking_summaries: options.thinkingSummaries ?? "auto" } };
	}
	const config: Record<string, unknown> = {};
	if (options.maxTokens !== undefined) config.max_output_tokens = options.maxTokens;
	if (options.temperature !== undefined) config.temperature = options.temperature;
	if (tools.length && (options.toolChoice || validated)) {
		config.tool_choice = options.toolChoice === "none" || options.toolChoice === "any" ? options.toolChoice : validated ? "validated" : "auto";
	}
	if (model.reasoning && options.thinking) {
		const { enabled, level, budgetTokens } = options.thinking;
		const requested = level === "THINKING_LEVEL_UNSPECIFIED" ? undefined : level?.toLowerCase() as GoogleInteractionsThinkingLevel | undefined;
		const effective = thinkingLevel(model, simpleLevel ?? (enabled ? requested ?? budgetLevel(budgetTokens) : "off"));
		if (effective) config.thinking_level = effective;
		config.thinking_summaries = options.thinkingSummaries ?? (enabled ? "auto" : "none");
	} else if (model.reasoning && options.thinkingSummaries) {
		config.thinking_summaries = options.thinkingSummaries;
	}
	return { ...common, model: model.id, ...(Object.keys(config).length > 0 && { generation_config: config }) };
}

function endpoint(model: ChatModel): URL {
	const url = new URL(model.baseUrl || "https://generativelanguage.googleapis.com/v1beta");
	const path = url.hostname === "generativelanguage.googleapis.com" && url.pathname === "/" ? "/v1beta" : url.pathname;
	url.pathname = path.replace(/\/+$/, "") + "/interactions";
	return url;
}

function requestHeaders(model: ChatModel, options: StreamOptions): Headers {
	const headers = new Headers({ ...getIdentityHeaders(model, options.identity), "content-type": "application/json", accept: "text/event-stream" });
	if (options.apiKey) headers.set("x-goog-api-key", options.apiKey);
	for (const source of [model.headers, options.headers]) {
		for (const [key, value] of Object.entries(source ?? {})) {
			if (value === null) headers.delete(key);
			else headers.set(key, value);
		}
	}
	if (!options.apiKey?.trim() && !headers.get("x-goog-api-key")?.trim() && !headers.get("authorization")?.trim()) {
		throw new Error(`No API key for provider: ${model.provider}`);
	}
	return headers;
}

const MAX_ERROR_BODY_CHARS = 4000;
const MAX_CAUSE_DEPTH = 5;

class InteractionError extends Error {
	constructor(message: string, readonly status?: number, readonly code?: string, readonly headers?: Headers) {
		super(message);
	}
}

function errorText(error: unknown): string {
	if (!(error instanceof Error)) return String(error);
	let deepest: Error | undefined;
	let current: unknown = error.cause;
	for (let depth = 0; depth < MAX_CAUSE_DEPTH && current instanceof Error; depth++) {
		deepest = current;
		current = current.cause;
	}
	if (!deepest) return error.message;
	let detail = (deepest.message || deepest.name).trim();
	const code = (deepest as { code?: unknown }).code;
	if ((typeof code === "string" || typeof code === "number") && !detail.includes(String(code))) {
		detail = detail ? `${detail} (${code})` : String(code);
	}
	if (!detail || error.message.includes(detail)) return error.message;
	return error.message ? `${error.message}: ${detail}` : detail;
}

function truncateText(text: string, maxChars: number): string {
	return text.length <= maxChars ? text : `${text.slice(0, maxChars)}... [truncated ${text.length - maxChars} chars]`;
}

async function responseError(response: Response): Promise<InteractionError> {
	const text = await response.text();
	let detail: unknown;
	try { detail = JSON.parse(text); } catch { /* Proxies also return plain text. */ }
	const error = isRecord(detail) ? detail.error ?? detail : undefined;
	const message = isRecord(error) ? error.message : error;
	const code = isRecord(error) ? error.status ?? error.code : undefined;
	const body = typeof message === "string" ? message : text ? truncateText(text.trim(), MAX_ERROR_BODY_CHARS) : response.statusText;
	return new InteractionError(`Google API error (${response.status}): ${body}`,
		response.status, typeof code === "string" ? code : undefined, response.headers);
}

function retryDelay(headers: Headers | undefined, attempt: number, limit: number, message: string): number {
	const ms = Number.parseFloat(headers?.get("retry-after-ms") ?? "");
	const after = headers?.get("retry-after") ?? "";
	const seconds = Number.parseFloat(after);
	const delay = Number.isFinite(ms) ? ms : Number.isNaN(seconds) ? Date.parse(after) - Date.now() : seconds * 1000;
	if (!Number.isFinite(delay)) return Math.min(0.5 * 2 ** attempt, 8) * 1000 * (1 - Math.random() * 0.25);
	if (limit > 0 && delay > limit) throw new Error(`Server requested ${Math.ceil(delay / 1000)}s retry delay (max: ${Math.ceil(limit / 1000)}s). ${message}`);
	return Math.max(0, delay);
}

function shouldRetry(status?: number, headers?: Headers): boolean {
	const override = headers?.get("x-should-retry");
	if (override === "true" || override === "false") return override === "true";
	return status === undefined || status === 408 || status === 409 || status === 429 || status >= 500;
}

async function fetchHeaders(url: URL, init: RequestInit, options: StreamOptions): Promise<Response> {
	const fetch = options.fetch ?? globalThis.fetch;
	if (options.timeoutMs === undefined) return fetch(url, { ...init, signal: options.signal });
	// Detach the deadline as soon as headers arrive. The caller's signal stays connected
	// to fetch for the lifetime of the body, including while a consumer is between reads.
	const deadline = AbortSignal.timeout(options.timeoutMs);
	const headerAbort = new AbortController();
	const timeout = () => headerAbort.abort(deadline.reason);
	deadline.addEventListener("abort", timeout, { once: true });
	try {
		const signal = options.signal ? AbortSignal.any([headerAbort.signal, options.signal]) : headerAbort.signal;
		return await fetch(url, { ...init, signal });
	} catch (error) {
		if (deadline.aborted && !options.signal?.aborted) {
			throw new Error(`Google Interactions response headers timed out after ${options.timeoutMs}ms`);
		}
		throw error;
	} finally {
		deadline.removeEventListener("abort", timeout);
	}
}

/**
 * Open a request, retrying per `maxRetries`. A creation that may already be running
 * server-side (`replayable: false`) is retried only after a rejection that proves it never
 * started (429 quota, 503 overload). A transport failure before headers or a gateway error
 * leaves that unknown, and a second POST would start a twin this client can neither read
 * nor cancel.
 */
async function openResponse(model: ChatModel, url: URL, headers: Headers, payload: unknown, options: StreamOptions,
	replayable = true): Promise<Response> {
	const init: RequestInit = payload === undefined ? { method: "GET", headers } : { method: "POST", headers, body: JSON.stringify(payload) };
	for (let attempt = 0; ; attempt++) {
		options.signal?.throwIfAborted();
		let response: Response | undefined, failure: unknown;
		try {
			response = await fetchHeaders(url, init, options);
		} catch (error) {
			failure = error;
		}
		if (response) {
			try {
				await options.onResponse?.({ status: response.status, headers: Object.fromEntries(response.headers) }, model);
			} catch (error) {
				try { await response.body?.cancel(); } catch { /* Preserve the observer error. */ }
				throw error;
			}
			if (response.ok) return response;
			failure = await responseError(response);
		}
		options.signal?.throwIfAborted();
		if (attempt >= (options.maxRetries ?? 0) || (!replayable && response?.status !== 429 && response?.status !== 503)) throw failure;
		const status = response?.status ?? (isRecord(failure) && typeof failure.status === "number" ? failure.status : undefined);
		const retryHeaders = response?.headers ?? (isRecord(failure) && failure.headers instanceof Headers ? failure.headers : undefined);
		if (!shouldRetry(status, retryHeaders)) throw failure;
		await sleep(retryDelay(retryHeaders, attempt, options.maxRetryDelayMs ?? 60_000, errorText(failure)), undefined, { signal: options.signal });
	}
}

interface SseFrame { event?: string; data: string; partial?: boolean }

// The connection, not the interaction, failed: a background interaction keeps running
// server-side and can be re-attached. Carries the transport error for reporting.
class StreamDropped extends Error {
	constructor(readonly reason: unknown) {
		super("Google Interactions stream dropped", { cause: reason });
	}
}

class SseDecoder {
	private line = "";
	private skipLF = false;
	private event?: string;
	private data: string[] = [];

	*push(chunk: string): Generator<SseFrame> {
		let start = 0;
		for (let i = 0; i < chunk.length; i++) {
			const c = chunk[i];
			if (this.skipLF) {
				this.skipLF = false;
				if (c === "\n") { start = i + 1; continue; }
			}
			if (c !== "\r" && c !== "\n") continue;
			this.line += chunk.slice(start, i);
			const frame = this.endLine();
			if (frame) yield frame;
			this.skipLF = c === "\r";
			start = i + 1;
		}
		this.line += chunk.slice(start);
	}

	// Data still pending at end of input was never terminated by a blank line.
	*finish(): Generator<SseFrame> {
		if (this.line) this.endLine();
		const frame = this.endLine();
		if (frame) yield { ...frame, partial: true };
	}

	private endLine(): SseFrame | undefined {
		const line = this.line;
		this.line = "";
		if (!line) {
			const frame = this.data.length ? { event: this.event, data: this.data.join("\n") } : undefined;
			this.event = undefined;
			this.data = [];
			return frame;
		}
		const colon = line.indexOf(":");
		const field = colon < 0 ? line : line.slice(0, colon);
		const value = colon < 0 ? "" : line.slice(colon + (line[colon + 1] === " " ? 2 : 1));
		if (field === "data") this.data.push(value);
		else if (field === "event") this.event = value;
	}
}

async function* sseFrames(response: Response, signal?: AbortSignal): AsyncGenerator<SseFrame> {
	if (!response.body) throw new Error("Google Interactions response has no stream body");
	const reader = response.body.getReader(), utf8 = new TextDecoder(), sse = new SseDecoder();
	const abort = () => { void reader.cancel(signal?.reason).catch(() => {}); };
	signal?.addEventListener("abort", abort, { once: true });
	try {
		for (;;) {
			signal?.throwIfAborted();
			let chunk: ReadableStreamReadResult<Uint8Array>;
			try {
				chunk = await reader.read();
			} catch (error) {
				signal?.throwIfAborted();
				throw new StreamDropped(error);
			}
			signal?.throwIfAborted();
			const { done, value } = chunk;
			if (done) break;
			yield* sse.push(utf8.decode(value, { stream: true }));
		}
		yield* sse.push(utf8.decode());
		yield* sse.finish();
	} finally {
		signal?.removeEventListener("abort", abort);
		try { await reader.cancel(); } catch { /* Ignore cleanup cancellation errors. */ }
		try { reader.releaseLock(); } catch { /* Ignore lock release errors. */ }
	}
}

interface TokenUsage {
	total_input_tokens?: number;
	total_cached_tokens?: number;
	total_output_tokens?: number;
	total_thought_tokens?: number;
	total_tokens?: number;
}

function usageFor(model: ChatModel, usage: TokenUsage = {}): Usage {
	const totalInput = usage.total_input_tokens ?? 0;
	const cacheRead = Math.min(totalInput, Math.max(0, usage.total_cached_tokens ?? 0));
	const reasoning = usage.total_thought_tokens ?? 0;
	const output = (usage.total_output_tokens ?? 0) + reasoning;
	const result = { input: Math.max(0, totalInput - cacheRead), output, cacheRead, cacheWrite: 0, reasoning,
		totalTokens: usage.total_tokens ?? totalInput + output, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
	calculateCost(model, result);
	return result;
}

interface Snapshot {
	type: string;
	id?: string;
	name?: string;
	arguments?: unknown;
	signature?: string;
	summary?: Subcontent[];
	content?: Subcontent[];
}

interface StreamEvent {
	event_id?: string;
	event_type?: string;
	type?: string;
	index?: number;
	step?: Snapshot;
	delta?: { type: string; content?: Subcontent; text?: string; signature?: string; arguments?: string; name?: string; id?: string };
	interaction?: { id?: string; status?: string; usage?: TokenUsage; steps?: Snapshot[]; error?: { message?: string } };
	interaction_id?: string;
	status?: string;
	error?: { message?: string; code?: string | number };
	usage?: TokenUsage;
	metadata?: { total_usage?: TokenUsage };
}

type OpenBlock = { index: number; closed?: boolean } & (
	| { kind: "thinking"; block: ThinkingContent }
	| { kind: "text"; block: TextContent }
	| { kind: "tool"; block: ToolCall; args: ToolCallArgumentsStream; initial?: string; wireId?: string });

function argumentText(value: unknown): string | undefined {
	if (typeof value === "string") return value || undefined;
	return isRecord(value) && Object.keys(value).length ? JSON.stringify(value) : undefined;
}

// Statuses after which the interaction produces nothing more (see InteractionStream.status).
const TERMINAL_STATUSES = new Set(["completed", "requires_action", "incomplete", "requires_continuation", "cancelled", "failed", "budget_exceeded"]);

class InteractionStream {
	private blocks = new Map<number, OpenBlock>();
	private callIds = new Set<string>();
	/** Resume cursor: the newest event carrying an `event_id`. */
	lastEventId?: string;
	/** New cursors seen. Replays carry no ID or an already seen one, so they never count as progress. */
	advances = 0;
	// Every applied event ID. A re-attached stream may replay any of them; those were already applied.
	private seen = new Set<string>();
	// A delta applied after the cursor would be replayed by a resumed stream.
	private dirty = false;
	// Google reported an outcome (error event or terminal status), recorded before hooks run.
	private reported = false;
	/** The server said the referenced previous interaction cannot be continued. */
	rejectedContinuation = false;

	/**
	 * @param strict Discard an event left unterminated at end of input, as SSE requires,
	 * so a resumable stream re-reads it instead of applying a possibly cut event.
	 */
	constructor(private model: ChatModel, private events: AssistantMessageEventStream, private output: AssistantMessage,
		private lifecycle: { started: boolean }, private strict = false) {}

	/** Whether re-attaching after `lastEventId` replays only events this stream handles idempotently. */
	get resumable(): boolean {
		return !this.dirty;
	}

	/** Whether the server reported a terminal status or an error. */
	get settled(): boolean {
		return this.reported || this.output.stopReason !== "pending";
	}

	/**
	 * A failed or cancelled status is final on its own; any other status may still await
	 * `interaction.completed` for steps, tool arguments, thought signatures or usage.
	 */
	get terminated(): boolean {
		return this.output.stopReason === "error" || this.output.stopReason === "aborted";
	}

	async read(response: Response, options: StreamOptions): Promise<Exclude<AssistantMessage["stopReason"], "pending">> {
		for await (const frame of sseFrames(response, options.signal)) {
			if (frame.partial && this.strict) throw new StreamDropped(new Error("Google Interactions stream ended inside an event"));
			if (frame.data.trim() === "[DONE]") break;
			let event: StreamEvent;
			try {
				event = JSON.parse(frame.data);
			} catch (error) {
				// A connection that closes cleanly inside an event cut it short; the event was never applied.
				if (frame.partial) throw new StreamDropped(new Error("Google Interactions stream ended inside an event"));
				throw error;
			}
			const id = typeof event.event_id === "string" && event.event_id ? event.event_id : undefined;
			if (id && this.seen.has(id)) continue;
			const type = event.event_type ?? event.type ?? frame.event;
			// Record what cleanup depends on before caller hooks run: a throwing hook must
			// neither orphan a running interaction nor cancel or misjudge a finished one.
			if (type?.startsWith("interaction.")) this.output.responseId ||= event.interaction?.id ?? event.interaction_id;
			const status = type === "interaction.completed" ? event.interaction?.status ?? "completed" : type === "interaction.status_update" ? event.status : undefined;
			if (type === "error") {
				this.reported = true;
				const code = String(event.error?.code ?? "");
				const err = new InteractionError(event.error?.message || code || "Google stream error", undefined, code);
				if (fallbackReason(err, this.output)) this.rejectedContinuation = true;
			} else if (status && TERMINAL_STATUSES.has(status)) {
				this.reported = true;
				const message = event.interaction?.error?.message ?? event.error?.message;
				if (message && rejectsContinuation(message)) this.rejectedContinuation = true;
			}
			await options.onProviderStreamEvent?.(event, this.model);
			options.signal?.throwIfAborted();
			if (type === "error") {
				const code = String(event.error?.code ?? "");
				throw new InteractionError(event.error?.message || code || "Google stream error", undefined, code);
			}
			if (!this.lifecycle.started) {
				this.events.push({ type: "start", partial: this.output });
				this.lifecycle.started = true;
			}
			this.handle(type, event);
			if (id) {
				this.seen.add(id);
				this.advances++;
				this.lastEventId = id;
				this.dirty = false;
			} else if (type === "step.delta") this.dirty = true;
			if (type === "interaction.completed") break;
		}
		options.signal?.throwIfAborted();
		if (this.output.stopReason === "pending") throw new StreamDropped(new Error("Google Interactions stream ended without a terminal status"));
		return this.finish();
	}

	/** Close open blocks once the server reported a terminal status. */
	finish(): Exclude<AssistantMessage["stopReason"], "pending"> {
		for (const state of this.blocks.values()) this.close(state);
		return this.output.stopReason as Exclude<AssistantMessage["stopReason"], "pending">;
	}

	private append(state: OpenBlock, text: string | undefined): void {
		if (!text || state.closed) return;
		const event = { contentIndex: state.index, delta: text, partial: this.output };
		switch (state.kind) {
			case "thinking":
				state.block.thinking += text;
				this.events.push({ type: "thinking_delta", ...event });
				break;
			case "text":
				state.block.text += text;
				this.events.push({ type: "text_delta", ...event });
				break;
			case "tool":
				state.block.arguments = state.args.append(text);
				this.events.push({ type: "toolcall_delta", ...event });
				break;
		}
	}

	private open(index: number, step: Snapshot): OpenBlock | undefined {
		const existing = this.blocks.get(index);
		if (existing) {
			if (existing.kind === "tool" && step.type === "function_call") this.hydrateCall(existing, step);
			return existing;
		}
		const contentIndex = this.output.content.length;
		let state: OpenBlock;
		let type: "thinking_start" | "text_start" | "toolcall_start";
		switch (step.type) {
			case "thought":
				state = { kind: "thinking", index: contentIndex, block: { type: "thinking", thinking: "",
					...(step.signature && { thinkingSignature: step.signature }) } };
				type = "thinking_start";
				break;
			case "model_output":
				state = { kind: "text", index: contentIndex, block: { type: "text", text: "" } };
				type = "text_start";
				break;
			case "function_call": {
				let id = step.id;
				while (!id || this.callIds.has(id)) id = randomUUID();
				this.callIds.add(id);
				state = { kind: "tool", index: contentIndex, block: { type: "toolCall", id, name: step.name ?? "", arguments: {} },
					args: new ToolCallArgumentsStream(), initial: argumentText(step.arguments), wireId: step.id };
				type = "toolcall_start";
				break;
			}
			default: return undefined;
		}
		this.blocks.set(index, state);
		this.output.content.push(state.block);
		this.events.push({ type, contentIndex, partial: this.output });
		const parts = step.type === "thought" ? step.summary : step.content;
		for (const part of parts ?? []) if (part.type === "text") this.append(state, part.text);
		return state;
	}

	private delta(index: number, delta: NonNullable<StreamEvent["delta"]>): void {
		const kind = delta.type;
		let state = this.blocks.get(index);
		if (!state) {
			const type = kind === "text" ? "model_output" : kind === "arguments_delta" ? "function_call"
				: ["thought", "thought_summary", "thought_signature"].includes(kind) ? "thought" : undefined;
			if (type) state = this.open(index, { type, id: delta.id, name: delta.name });
		}
		if (!state || state.closed) return;
		if (state.kind === "thinking") {
			if (kind === "thought_signature" && delta.signature) state.block.thinkingSignature = delta.signature;
			if (kind === "thought_summary" || kind === "thought") this.append(state, delta.content?.type === "text" ? delta.content.text : delta.text);
		} else if (state.kind === "tool" && kind === "arguments_delta") this.append(state, delta.arguments);
		else if (state.kind === "text" && kind === "text") this.append(state, delta.text);
	}

	private close(state: OpenBlock): void {
		if (state.closed) return;
		const event = { contentIndex: state.index, partial: this.output };
		switch (state.kind) {
			case "thinking": this.events.push({ type: "thinking_end", content: state.block.thinking, ...event }); break;
			case "text": this.events.push({ type: "text_end", content: state.block.text, ...event }); break;
			case "tool":
				if (!state.args.text) this.append(state, state.initial);
				Object.assign(state.block, state.args.finish());
				this.events.push({ type: "toolcall_end", toolCall: state.block, ...event });
				break;
		}
		state.closed = true;
	}

	private hydrateCall(state: Extract<OpenBlock, { kind: "tool" }>, step: Snapshot): void {
		if (state.closed) return;
		if (!state.wireId && step.id) {
			if (!this.callIds.has(step.id)) {
				this.callIds.delete(state.block.id);
				state.block.id = step.id;
				this.callIds.add(step.id);
			}
			state.wireId = step.id;
		}
		state.block.name ||= step.name ?? "";
		state.initial = argumentText(step.arguments) ?? state.initial;
	}

	private completed(steps: Snapshot[]): void {
		if (!this.blocks.size) {
			steps.forEach((step, index) => {
				const state = this.open(index, step);
				if (state) this.close(state);
			});
		} else {
			// A step.stop can precede the only copy of the arguments. Keep that call open
			// until its final snapshot so toolcall_end always carries executable arguments.
			const byId = new Map([...this.blocks.values()].filter(state => state.kind === "tool").map(state => [state.block.id, state]));
			steps.forEach((step, index) => {
				const indexed = this.blocks.get(index);
				if (step.type === "thought") {
					if (indexed?.kind === "thinking" && !indexed.block.thinkingSignature && step.signature) {
						indexed.block.thinkingSignature = step.signature;
					}
					return;
				}
				if (step.type !== "function_call") return;
				const state = indexed?.kind === "tool" && indexed.wireId === step.id ? indexed : byId.get(step.id ?? "") ?? indexed;
				if (state?.kind === "tool") this.hydrateCall(state, step);
			});
		}
	}

	private status(status?: string, message?: string): void {
		switch (status) {
			case "completed": this.output.stopReason = this.output.content.some(block => block.type === "toolCall") ? "toolUse" : "stop"; break;
			case "requires_action": this.output.stopReason = "toolUse"; break;
			case "incomplete": case "requires_continuation": this.output.stopReason = "length"; break;
			case "cancelled": this.output.stopReason = "aborted"; break;
			case "failed": case "budget_exceeded": this.output.stopReason = "error"; break;
			default: return;
		}
		this.output.rawStopReason = status;
		if (this.output.stopReason === "aborted" || this.output.stopReason === "error") this.output.errorMessage = message || `Google interaction ${status}`;
	}

	private handle(type: string | undefined, event: StreamEvent): void {
		const index = event.index;
		const validIndex = index !== undefined && Number.isSafeInteger(index) && index >= 0;
		const usage = event.interaction?.usage ?? event.metadata?.total_usage ?? event.usage;
		if (usage) this.output.usage = usageFor(this.model, usage);
		switch (type) {
			case "interaction.created": this.output.responseId ||= event.interaction?.id; break;
			case "step.start": if (validIndex && event.step) this.open(index, event.step); break;
			case "step.delta": if (validIndex && event.delta) this.delta(index, event.delta); break;
			case "step.stop": {
				const state = validIndex && this.blocks.get(index);
				if (state && (state.kind !== "tool" || (state.wireId && state.block.name && (state.args.text || state.initial)))) this.close(state);
				break;
			}
			case "interaction.status_update":
				this.output.responseId ||= event.interaction_id;
				this.status(event.status, event.error?.message);
				break;
			case "interaction.completed":
				this.output.responseId ||= event.interaction?.id;
				this.completed(event.interaction?.steps ?? []);
				this.status(event.interaction?.status ?? this.output.rawStopReason ?? "completed", event.interaction?.error?.message);
				break;
		}
	}
}

interface Continuation { interactionId: string; prefixStepCount: number; prefixHash: string }
// `loan` is the link this slot's turn claimed; an older failed turn must not displace it.
interface SessionState { previous?: Continuation; loan?: Continuation }
const MAX_CONTINUATION_ENTRIES = 10_000;
const sessions = new Map<string, SessionState | "off">();
// Bumped by cleanup so turns that began earlier cannot hand links back afterwards.
let globalEpoch = 0;
const sessionEpochs = new Map<string, number>();
const epochOf = (sessionId: string) => `${globalEpoch}:${sessionEpochs.get(sessionId) ?? 0}`;

export function clearGoogleInteractionState(sessionId?: string): void {
	if (sessionId === undefined) {
		globalEpoch++;
		sessions.clear();
		sessionEpochs.clear();
		return;
	}
	sessions.delete(sessionId);
	sessionEpochs.delete(sessionId);
	sessionEpochs.set(sessionId, (sessionEpochs.get(sessionId) ?? 0) + 1);
	if (sessionEpochs.size > MAX_CONTINUATION_ENTRIES) sessionEpochs.delete(sessionEpochs.keys().next().value!);
}

/** Whether an error says the referenced previous interaction cannot be continued. */
function rejectsContinuation(message: string): boolean {
	return /previous_interaction_id|previous interaction|interaction.{0,40}(?:not found|expired)|cannot continue/i.test(message);
}
registerSessionResourceCleanup(clearGoogleInteractionState);

function prefixHash(model: ChatModel, steps: Step[]): string {
	// Google carries only turns forward. Tools, instructions and generation settings
	// belong to this request and can change without invalidating a conversation prefix.
	return createHash("sha256").update(JSON.stringify([model.provider, model.baseUrl, model.id, steps])).digest("hex");
}

function beginContinuation(model: ChatModel, steps: Step[], options: RequestOptions) {
	const id = options.sessionId;
	if (!id || options.cacheRetention === "none" || options.disableContinuation || options.store === false) return;
	const saved = sessions.get(id);
	if (saved === "off") return;
	const candidate = saved?.previous;
	const previous = candidate && steps.length > candidate.prefixStepCount
		&& prefixHash(model, steps.slice(0, candidate.prefixStepCount)) === candidate.prefixHash ? candidate : undefined;
	// Claim a matching ID synchronously. Check the slot's identity before publishing
	// so overlapping requests and requests finishing after cleanup cannot revive it.
	const slot: SessionState = previous ? { loan: previous } : { previous: candidate };
	sessions.delete(id);
	sessions.set(id, slot);
	if (sessions.size > MAX_CONTINUATION_ENTRIES) sessions.delete(sessions.keys().next().value!);
	return { id, slot, previous };
}

function fallbackReason(error: unknown, output: AssistantMessage): "unsupported_fields" | "invalid_interaction" | undefined {
	if (!(error instanceof InteractionError) || isContextOverflow({ ...output, stopReason: "error", errorMessage: error.message })) return;
	if (error.status !== undefined && error.status !== 400 && error.status !== 404) return;
	const code = error.code?.toLowerCase() ?? "";
	if (/^(401|403|429|unauthenticated|unauthorized|permission_denied|resource_exhausted|rate_limit_exceeded|too_many_requests|context_length_exceeded)$/.test(code)) return;
	const message = error.message;
	if (/(?:unknown|unrecognized|unsupported|unexpected|not supported|not allowed|cannot find field)/i.test(message)
		&& /\b(previous_interaction_id|store)\b/i.test(message)) return "unsupported_fields";
	const reference = rejectsContinuation(message);
	if (reference || (error.status === undefined && (code === "not_found" || /interaction|continuation/i.test(message)))) return "invalid_interaction";
	if (error.status === 404 && (/interaction|continuation/i.test(message) || /: (?:requested entity (?:was )?)?not found\.?$/i.test(message)
		|| (code === "not_found" && !/\b(model|agent|endpoint|tool|route)\b/i.test(message)))) return "invalid_interaction";
}

// Only Google's own endpoint is known to run model interactions in the background and
// serve resumable streams; proxies keep plain streaming.
const OFFICIAL_HOST = "generativelanguage.googleapis.com";
// Consecutive re-attach attempts that deliver no new event before the turn fails.
const MAX_RESUME_ATTEMPTS = 4;

function interactionUrl(base: URL, id: string, suffix = ""): URL {
	const url = new URL(base);
	url.pathname = `${base.pathname}/${encodeURIComponent(id)}${suffix}`;
	return url;
}

/** Ask Google to stop a background interaction this client no longer reads. Best effort. */
function cancelInteraction(base: URL, id: string, headers: Headers, options: StreamOptions): void {
	const fetch = options.fetch ?? globalThis.fetch;
	void (async () => {
		const response = await fetch(interactionUrl(base, id, "/cancel"), { method: "POST", headers, body: "{}", signal: AbortSignal.timeout(10_000) });
		await response.body?.cancel();
	})().catch(() => {});
}

/**
 * Read a turn to its terminal status. When the connection of a background interaction
 * drops, re-attach with `GET /interactions/{id}?stream=true&last_event_id=…`; Google
 * replays only events after the cursor, so already-rendered content is not repeated.
 */
async function readInteraction(model: ChatModel, base: URL, headers: Headers, first: Response, stream: InteractionStream,
	output: AssistantMessage, background: boolean, options: StreamOptions): Promise<Exclude<AssistantMessage["stopReason"], "pending">> {
	let response: Response | undefined = first, dropped: unknown, failures = 0;
	// This loop is the only retry policy for re-attaching; it must see observer failures, whatever they throw.
	let observerFailed = false;
	const onResponse = options.onResponse;
	const attach: StreamOptions = { ...options, maxRetries: 0, ...(onResponse && { onResponse: async (...args: Parameters<typeof onResponse>) => {
		try { await onResponse(...args); } catch (error) { observerFailed = true; throw error; }
	} }) };
	for (;;) {
		const progress = stream.advances;
		if (response) {
			try {
				return await stream.read(response, options);
			} catch (error) {
				if (!(error instanceof StreamDropped)) throw error;
				dropped = error.reason;
			}
		}
		// A server-reported failure or cancellation is final; keep that reason instead of re-attaching.
		if (stream.terminated) return stream.finish();
		const id = output.responseId;
		if (!background || !id || !stream.resumable || options.signal?.aborted) throw dropped;
		failures = stream.advances > progress ? 1 : failures + 1;
		if (failures > MAX_RESUME_ATTEMPTS) throw dropped;
		appendAssistantMessageDiagnostic(output, { type: "google_stream_resumed", timestamp: Date.now(), error: { message: errorText(dropped) },
			details: { interactionId: id, attempt: failures, ...(stream.lastEventId && { lastEventId: stream.lastEventId }) } });
		const backoff = retryDelay(undefined, failures - 1, 0, "");
		const delay = options.maxRetryDelayMs && options.maxRetryDelayMs > 0 ? Math.min(backoff, options.maxRetryDelayMs) : backoff;
		await sleep(delay, undefined, { signal: options.signal });
		const url = interactionUrl(base, id);
		url.searchParams.set("stream", "true");
		if (stream.lastEventId) url.searchParams.set("last_event_id", stream.lastEventId);
		try {
			response = await openResponse(model, url, headers, undefined, attach);
		} catch (error) {
			options.signal?.throwIfAborted();
			if (observerFailed) throw error;
			const definitive = error instanceof InteractionError && error.status !== undefined && !shouldRetry(error.status, error.headers);
			appendAssistantMessageDiagnostic(output, { type: "google_stream_resume_failed", timestamp: Date.now(), error: { message: errorText(error) },
				details: { interactionId: id, attempt: failures } });
			// A definitive rejection (unsupported, gone, denied) will not change on retry.
			// Report the drop that ended the turn; the rejection stays in diagnostics.
			if (definitive) throw dropped;
			response = undefined;
		}
	}
}

function streamInteraction(model: ChatModel, context: TranscriptContext, options: RequestOptions,
	simpleLevel?: ModelThinkingLevel, simpleHeaders?: Headers): AssistantMessageEventStream {
	const events = createAssistantMessageEventStream();
	const output: AssistantMessage = { role: "assistant", api: model.api, provider: model.provider, model: model.id,
		content: [], usage: usageFor(model), stopReason: "pending", timestamp: Date.now() };
	void (async () => {
		try {
			options.signal?.throwIfAborted();
			const url = endpoint(model), headers = simpleHeaders ?? requestHeaders(model, options);
			const messages = collapseSystemMessages({ ...context, messages: context.messages.map(message =>
				message.content == null ? { ...message, content: [] } : message) }).messages;
			const fullSteps = transcriptSteps(model, withoutInitialSystemMessage(messages));
			const fields = requestFields(model, messages, options, simpleLevel);
			const lifecycle = { started: false };
			let session = beginContinuation(model, fullSteps, options);
			let previous = session?.previous;
			// A failed turn must not cost the chain: hand the claimed link back unless a turn
			// published a newer one, cleanup ran, or the server rejected it. An overlapping
			// newer turn may own the slot by then; it can still use the link.
			let claimed = previous, published = false;
			const epoch = session && epochOf(session.id);
			const restore = () => {
				if (published || !claimed || !session || epochOf(session.id) !== epoch) return;
				const current = sessions.get(session.id);
				// Never displace a link, published or out on loan to a newer turn.
				if (current && current !== "off" && !current.previous && (current === session.slot || !current.loan)) current.previous = claimed;
			};
			let stopReason: Exclude<AssistantMessage["stopReason"], "pending">;
			try {
				for (;;) {
					options.signal?.throwIfAborted();
					const store = Boolean(session) || "agent" in fields;
					// Background interactions outlive their connection, so a dropped stream
					// can be re-attached instead of re-sending and re-generating the turn.
					const request = { ...fields, store, ...(store && !("agent" in fields) && url.hostname === OFFICIAL_HOST && { background: true }),
						input: previous ? fullSteps.slice(previous.prefixStepCount) : fullSteps,
						...(previous && { previous_interaction_id: previous.interactionId }) };
					let payload: unknown = request;
					if (options.onPayload) {
						// Hooks may mutate in place. A fallback must start from pristine full history.
						const copy = structuredClone(request);
						const replacement = await options.onPayload(copy, model);
						payload = replacement === undefined ? copy : replacement;
					}
					const background = isRecord(payload) && payload.background === true;
					const continued = isRecord(payload) && Boolean(payload.previous_interaction_id);
					let reader: InteractionStream | undefined;
					try {
						const response = await openResponse(model, url, headers, payload, options, !background);
						reader = new InteractionStream(model, events, output, lifecycle, background);
						stopReason = await readInteraction(model, url, headers, response, reader, output, background, options);
					} catch (error) {
						// Unless Google reported an outcome, the interaction is still running and billing.
						if (background && output.responseId && reader && !reader.settled) cancelInteraction(url, output.responseId, headers, options);
						if (continued && (reader?.rejectedContinuation || fallbackReason(error, output))) claimed = undefined;
						if (!previous || output.content.length || options.signal?.aborted || !continued || !isRecord(payload)) throw error;
						const reason = fallbackReason(error, output);
						if (!reason) throw error;
						appendAssistantMessageDiagnostic(output, { type: "google_interaction_fallback", timestamp: Date.now(),
							error: { message: errorText(error) }, details: { reason, previousInteractionId: String(payload.previous_interaction_id) } });
						if (reason === "unsupported_fields") {
							if (session && sessions.get(session.id) === session.slot) sessions.set(session.id, "off");
							session = undefined;
						}
						claimed = previous = undefined;
						delete output.responseId;
						delete output.rawStopReason;
						delete output.errorMessage;
						output.usage = usageFor(model);
						output.stopReason = "pending";
						continue;
					}
					if (continued && reader?.rejectedContinuation) claimed = undefined;
					if (session && sessions.get(session.id) === session.slot && isRecord(payload) && payload.store === true
						&& output.responseId && (stopReason === "stop" || stopReason === "toolUse")) {
						// Only steps actually returned by Google belong to the saved prefix. The
						// tool results for an assistant function_call are input to the next turn.
						const prefix = [...fullSteps, ...assistantSteps(model, output, id => id)];
						session.slot.previous = { interactionId: output.responseId, prefixStepCount: prefix.length, prefixHash: prefixHash(model, prefix) };
						published = true;
					}
					break;
				}
			} finally {
				restore();
			}
			if (stopReason === "error" || stopReason === "aborted") events.push({ type: "error", reason: stopReason, error: output });
			else events.push({ type: "done", reason: stopReason, message: output });
		} catch (error) {
			output.stopReason = options.signal?.aborted ? "aborted" : "error";
			output.errorMessage = errorText(error);
			events.push({ type: "error", reason: output.stopReason, error: output });
		} finally {
			events.end();
		}
	})();
	return events;
}

export const stream: StreamFunction<Api, GoogleInteractionsOptions> & StreamFunction<Api, GoogleOptions> = (model, context, options = {}) =>
	streamInteraction(model, context, options);

export const streamSimple: StreamFunction<Api, SimpleStreamOptions> = (model, context, options = {}) => {
	const requested = options.reasoning ?? "off";
	const level = clampThinkingLevel(model, requested);
	return streamInteraction(model, context, { ...options, maxTokens: options.maxTokens ?? model.maxTokens,
		samplingParams: { ...model.samplingParams, ...model.samplingParamsByThinkingLevel?.[level], ...options.samplingParams },
		thinking: { enabled: requested !== "off" && level !== "off" } }, requested, requestHeaders(model, options));
};
