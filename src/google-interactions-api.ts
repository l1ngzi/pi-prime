import { createHash, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import {
	appendAssistantMessageDiagnostic, calculateCost, clampThinkingLevel, collapseSystemMessages, createAssistantMessageEventStream,
	getCurrentTools, getIdentityHeaders, getInitialSystemMessage, getSystemMessageText, isContextOverflow, isRetryableAssistantError,
	registerSessionResourceCleanup, ToolCallArgumentsStream, withoutInitialSystemMessage,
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

const MAX_ORIGIN_ENTRIES = 10_000;
const AMBIGUOUS_ORIGIN = Symbol("ambiguous_origin");
const messageEndpoints = new WeakMap<AssistantMessage, string>();
const responseEndpoints = new Map<string, string | typeof AMBIGUOUS_ORIGIN>();
function responseFingerprint(message: Pick<AssistantMessage, "provider" | "api" | "model" | "responseId" | "timestamp" | "content">): string {
	return createHash("sha256").update(JSON.stringify([
		message.provider, message.api, message.model, message.responseId ?? "", message.timestamp, message.content,
	])).digest("hex");
}

function rememberOriginEndpoint(message: AssistantMessage, href: string): void {
	messageEndpoints.set(message, href);
	const key = responseFingerprint(message);
	const existing = responseEndpoints.get(key);
	const next = existing === undefined || existing === href ? href : AMBIGUOUS_ORIGIN;
	responseEndpoints.delete(key);
	responseEndpoints.set(key, next);
	if (responseEndpoints.size > MAX_ORIGIN_ENTRIES) responseEndpoints.delete(responseEndpoints.keys().next().value!);
}

function sameInteractionOrigin(model: ChatModel, targetHref: string, message: AssistantMessage): boolean {
	if (message.provider !== model.provider || message.api !== model.api) return false;
	const direct = messageEndpoints.get(message);
	if (direct !== undefined) return direct === targetHref;
	const recorded = responseEndpoints.get(responseFingerprint(message));
	if (recorded === AMBIGUOUS_ORIGIN) return false;
	return recorded !== undefined ? recorded === targetHref : message.model === model.id;
}

function assistantSteps(model: ChatModel, targetHref: string, message: AssistantMessage, normalizeId: (id: string) => string): Step[] {
	const same = sameInteractionOrigin(model, targetHref, message);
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

function transcriptSteps(model: ChatModel, targetHref: string, messages: Message[]): Step[] {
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
			for (const step of assistantSteps(model, targetHref, message, normalizeId)) {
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

function defaultThinkingLevelMap(modelId: string): Partial<Record<ModelThinkingLevel, GoogleInteractionsThinkingLevel | null>> | undefined {
	const major = geminiMajorVersion({ id: modelId } as ChatModel);
	if (major !== undefined && major >= 4) {
		const xhigh = /gemini(?:-live)?-4(?:\.\d+)?-(?:neon|hydrogen)(?:$|[^a-z0-9])/i.test(modelId) ? "xhigh" : null;
		return { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh, max: null };
	}
	if (major === 3) {
		if (/gemini(?:-live)?-3(?:\.0)?-pro(?:$|[^a-z0-9])/i.test(modelId)) {
			return { off: null, minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: null };
		}
		const noMinimal = /gemini(?:-live)?-3(?:\.\d+-pro|\.(?:[7-9]|\d{2,})-flash)(?:$|[^a-z0-9])/i.test(modelId);
		return { off: null, minimal: noMinimal ? null : "minimal", low: "low", medium: "medium", high: "high", xhigh: null, max: null };
	}
	if (/gemini-pro-latest(?:$|[^a-z0-9])/i.test(modelId)) {
		return { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null };
	}
	if (/gemini-flash(?:-lite)?-latest(?:$|[^a-z0-9])/i.test(modelId)) {
		return { off: null, minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: null, max: null };
	}
	if (/gemini-2\.5-/i.test(modelId)) {
		return { minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null };
	}
	return undefined;
}

export function withGoogleThinkingDefaults<T extends ChatModel>(model: T): T {
	const defaults = defaultThinkingLevelMap(model.id);
	if (!defaults) return model;
	const merged: NonNullable<ChatModel["thinkingLevelMap"]> = { ...defaults };
	for (const [key, value] of Object.entries(model.thinkingLevelMap ?? {})) {
		if (value !== undefined) merged[key as ModelThinkingLevel] = value;
	}
	return { ...model, thinkingLevelMap: merged };
}

function thinkingLevel(model: ChatModel, requested: ModelThinkingLevel): GoogleInteractionsThinkingLevel | undefined {
	const effective = withGoogleThinkingDefaults(model);
	const level = clampThinkingLevel(effective, requested);
	if (level === "off") return undefined;
	const resolveWire = (candidate: ModelThinkingLevel): string => {
		const mapped = effective.thinkingLevelMap?.[candidate];
		return typeof mapped === "string" ? mapped.toLowerCase() : candidate;
	};
	let value = resolveWire(level);
	if (value === "max") {
		const rawXhigh = effective.thinkingLevelMap?.xhigh;
		const xhigh = typeof rawXhigh === "string" ? rawXhigh.toLowerCase() : undefined;
		value = xhigh && xhigh !== "max" ? xhigh : "high";
	}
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

/** Read a text response body while honoring caller cancellation even for custom fetches. */
async function readTextBody(response: Response, signal?: AbortSignal): Promise<string> {
	if (signal?.aborted) {
		void response.body?.cancel(signal.reason).catch(() => {});
		signal.throwIfAborted();
	}
	if (!response.body) {
		const text = await response.text();
		signal?.throwIfAborted();
		return text;
	}
	const reader = response.body.getReader(), utf8 = new TextDecoder();
	let text = "";
	let rejectAbort: ((reason?: unknown) => void) | undefined;
	const aborted = signal ? new Promise<never>((_resolve, reject) => { rejectAbort = reject; }) : undefined;
	aborted?.catch(() => {});
	const onAbort = () => {
		void reader.cancel(signal?.reason).catch(() => {});
		rejectAbort?.(signal?.reason);
	};
	signal?.addEventListener("abort", onAbort, { once: true });
	try {
		for (;;) {
			signal?.throwIfAborted();
			const next = reader.read();
			if (aborted) next.catch(() => {});
			const { done, value } = aborted ? await Promise.race([next, aborted]) : await next;
			signal?.throwIfAborted();
			if (done) break;
			text += utf8.decode(value, { stream: true });
		}
		text += utf8.decode();
		signal?.throwIfAborted();
		return text;
	} finally {
		signal?.removeEventListener("abort", onAbort);
		if (signal?.aborted) {
			void reader.cancel(signal.reason).catch(() => {});
		} else {
			try { await reader.cancel(); } catch { /* Ignore cleanup cancellation errors. */ }
			try { reader.releaseLock(); } catch { /* Ignore lock release errors. */ }
		}
	}
}

async function responseError(response: Response, signal?: AbortSignal): Promise<InteractionError> {
	const text = await readTextBody(response, signal);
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
				if (options.signal?.aborted) void response.body?.cancel(options.signal.reason).catch(() => {});
				else try { await response.body?.cancel(); } catch { /* Preserve the observer error. */ }
				throw error;
			}
			if (options.signal?.aborted) {
				void response.body?.cancel(options.signal.reason).catch(() => {});
				options.signal.throwIfAborted();
			}
			if (response.ok) return response;
			failure = await responseError(response, options.signal);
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
	call_id?: string;
	name?: string;
	arguments?: unknown;
	signature?: string;
	summary?: Subcontent[];
	content?: Subcontent[];
}

interface HydrationSummary {
	recoveredArguments: number;
	recoveredCalls: number;
	recoveredSignatures: number;
	recoveredText: number;
}

interface WireError {
	message?: string;
	code?: string | number;
}

interface StreamEvent {
	event_id?: string;
	event_type?: string;
	type?: string;
	index?: number;
	step?: Snapshot;
	delta?: { type: string; content?: Subcontent; text?: string; signature?: string; arguments?: string; name?: string; id?: string };
	interaction?: { id?: string; status?: string; usage?: TokenUsage; steps?: Snapshot[]; error?: WireError };
	interaction_id?: string;
	status?: string;
	error?: WireError;
	usage?: TokenUsage;
	metadata?: { total_usage?: TokenUsage };
}

const probeError = (errorMessage: string): AssistantMessage => ({
	role: "assistant", api: GOOGLE_INTERACTIONS_API, provider: "google", model: "", content: [],
	usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	stopReason: "error", errorMessage, timestamp: 0,
});

function formatWireError(error: unknown): string | undefined {
	if (!isRecord(error)) return undefined;
	const code = typeof error.code === "string" || typeof error.code === "number" ? String(error.code).trim() : "";
	const message = typeof error.message === "string" ? error.message.trim() : "";
	if (/^malformed[_ ]response$/i.test(code) || /\bmalformed[_ ]response\b/i.test(message)) {
		return message && !/^provider stopped with:\s*malformed_response\b/i.test(message)
			? `Provider stopped with: MALFORMED_RESPONSE (${message})`
			: message || "Provider stopped with: MALFORMED_RESPONSE";
	}
	if (code && message && !message.toLowerCase().includes(code.toLowerCase())
		&& isRetryableAssistantError(probeError(code)) && !isRetryableAssistantError(probeError(message))) {
		return `${code}: ${message}`;
	}
	return message || code || undefined;
}

type OpenBlock = { index: number; closed?: boolean } & (
	| { kind: "thinking"; block: ThinkingContent }
	| { kind: "text"; block: TextContent }
	| { kind: "tool"; block: ToolCall; args: ToolCallArgumentsStream; initial?: string; wireId?: string });

function parseArgumentRecord(value: unknown): Record<string, unknown> | undefined {
	if (isRecord(value)) return value;
	if (typeof value !== "string" || !value.trim()) return undefined;
	const probe = new ToolCallArgumentsStream();
	probe.append(value);
	const res = probe.finish();
	return res.argumentsError ? undefined : res.arguments;
}

function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (isRecord(value)) {
		return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
	}
	return JSON.stringify(value);
}

function isEmptyArgumentObject(value: unknown): boolean {
	const parsed = parseArgumentRecord(value);
	return Boolean(parsed && Object.keys(parsed).length === 0);
}

function argumentText(value: unknown): string | undefined {
	if (typeof value === "string") return value.trim() && !isEmptyArgumentObject(value) ? value : undefined;
	return isRecord(value) && Object.keys(value).length ? JSON.stringify(value) : undefined;
}

function isCompleteArgumentJson(text: string | undefined): boolean {
	if (!text?.trim()) return false;
	const probe = new ToolCallArgumentsStream();
	probe.append(text);
	return !probe.finish().argumentsError;
}

function toolArgumentsStatus(step: Snapshot, name: string, requiredToolParams: ReadonlyMap<string, string[]>,
	partialStreamedText = ""): string | undefined {
	if (!Object.hasOwn(step, "arguments") || step.arguments === undefined || step.arguments === null) {
		return "snapshot omitted function call arguments";
	}
	const parsed = parseArgumentRecord(step.arguments);
	if (!parsed) {
		return typeof step.arguments === "string"
			? "snapshot carried incomplete function call arguments"
			: "snapshot carried invalid function call arguments";
	}
	if (Object.keys(parsed).length === 0) {
		const trimmed = partialStreamedText.trim();
		if (trimmed && !"{}".startsWith(trimmed)) return "snapshot carried incomplete function call arguments";
		if ((requiredToolParams.get(name)?.length ?? 0) > 0) return "snapshot carried empty arguments for tool with required parameters";
	}
	return undefined;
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
	/** Currently fetching the authoritative snapshot after the stream already settled. */
	hydrating = false;

	/**
	 * @param strict Discard an event left unterminated at end of input, as SSE requires,
	 * so a resumable stream re-reads it instead of applying a possibly cut event.
	 */
	constructor(private model: ChatModel, private events: AssistantMessageEventStream, private output: AssistantMessage,
		private lifecycle: { started: boolean }, private strict = false,
		private requiredToolParams: ReadonlyMap<string, string[]> = new Map()) {}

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

	private hasCompleteArgs(state: Extract<OpenBlock, { kind: "tool" }>): boolean {
		const streamed = state.args.text.trim();
		if (streamed) {
			const finished = state.args.finish();
			if (!finished.argumentsError) {
				if (this.strict && Object.keys(finished.arguments).length === 0 && (this.requiredToolParams.get(state.block.name)?.length ?? 0) > 0) {
					return false;
				}
				return true;
			}
			// Streamed JSON is truncated/invalid: only a hydrated replacement (initial) makes it complete.
			if (!state.initial || !isCompleteArgumentJson(state.initial)) return false;
			if (isEmptyArgumentObject(state.initial)) {
				return "{}".startsWith(streamed) && (this.requiredToolParams.get(state.block.name)?.length ?? 0) === 0;
			}
			return true;
		}
		if (!isCompleteArgumentJson(state.initial)) return false;
		if (this.strict && isEmptyArgumentObject(state.initial) && (this.requiredToolParams.get(state.block.name)?.length ?? 0) > 0) {
			return false;
		}
		return true;
	}

	private hasVisibleOutput(): boolean {
		return this.output.content.some(block => block.type === "toolCall" || (block.type === "text" && block.text.length > 0));
	}

	/**
	 * Whether the live stream ended with unresolved content that a stored server snapshot
	 * (`GET /interactions/{id}`) can complete — notably `background: true` live SSE turns
	 * where Google occasionally omits or truncates `arguments_delta` and leaves
	 * `interaction.completed` without `steps`.
	 */
	get needsHydration(): boolean {
		if (this.terminated || this.output.stopReason === "pending") return false;
		for (const state of this.blocks.values()) {
			if (state.kind === "tool" && !state.closed && (!state.wireId || !state.block.name || !this.hasCompleteArgs(state))) return true;
			if (state.kind === "text" && !state.closed && !state.block.text) return true;
			if (state.kind === "thinking" && !state.block.thinkingSignature && (geminiMajorVersion(this.model) ?? 0) >= 3) return true;
		}
		if (this.output.rawStopReason === "requires_action" && !this.output.content.some(block => block.type === "toolCall")) return true;
		if (this.output.rawStopReason === "completed" && !this.hasVisibleOutput()) return true;
		return false;
	}

	async read(response: Response, options: StreamOptions): Promise<void> {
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
				const err = new InteractionError(formatWireError(event.error) || "Google stream error", undefined, code);
				if (fallbackReason(err, this.output)) this.rejectedContinuation = true;
			} else if (status && TERMINAL_STATUSES.has(status)) {
				this.reported = true;
				const message = formatWireError(event.interaction?.error ?? event.error);
				if (message && rejectsContinuation(message)) this.rejectedContinuation = true;
			}
			await options.onProviderStreamEvent?.(event, this.model);
			options.signal?.throwIfAborted();
			if (type === "error") {
				const code = String(event.error?.code ?? "");
				throw new InteractionError(formatWireError(event.error) || "Google stream error", undefined, code);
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
	}

	/**
	 * Verify that a `GET /interactions/{id}` snapshot resolves every gap that triggered
	 * hydration before committing it. Returns a human-readable reason when the snapshot
	 * is still incomplete (eventual consistency lag) so the caller can retry or fail closed.
	 */
	snapshotReadinessError(steps: Snapshot[], effectiveStatus?: string): string | undefined {
		if (effectiveStatus === "failed" || effectiveStatus === "cancelled" || effectiveStatus === "budget_exceeded") return undefined;
		const callSteps = steps.filter(step => step.type === "function_call");
		if (effectiveStatus === "requires_action" && !callSteps.length) {
			return "reported requires_action without any function call";
		}
		const needsSig = (geminiMajorVersion(this.model) ?? 0) >= 3;
		if (!this.blocks.size) {
			for (const step of callSteps) {
				if (!step.id || !step.name) return "snapshot omitted function call identity";
				const argErr = toolArgumentsStatus(step, step.name, this.requiredToolParams);
				if (argErr) return argErr;
			}
			if (needsSig && steps.some(step => step.type === "thought" && !step.signature)) {
				return "snapshot omitted thought signature";
			}
			if (effectiveStatus === "completed" && !callSteps.length && !steps.some(step => step.type === "model_output" && stepText(step.content).length > 0)) {
				return "completed without output (returned an empty response)";
			}
			return undefined;
		}
		const { byStep: toolByStep, byBlock: toolByBlock } = this.planToolMatches(steps);
		for (const state of this.blocks.values()) {
			if (state.kind !== "tool" || state.closed) continue;
			const step = toolByBlock.get(state);
			if (!step) return "snapshot omitted streamed function call(s)";
			const resolvedName = state.block.name || step.name || "";
			if (!(state.wireId || step.id) || !resolvedName) return "snapshot omitted function call identity";
			if (!this.hasCompleteArgs(state)) {
				const argErr = toolArgumentsStatus(step, resolvedName, this.requiredToolParams, state.args.text);
				if (argErr) return argErr;
			}
		}
		for (const [stepIdx, step] of steps.entries()) {
			if (step.type !== "function_call" || toolByStep.has(stepIdx)) continue;
			if (!step.id || !step.name) return "snapshot omitted function call identity";
			const argErr = toolArgumentsStatus(step, step.name, this.requiredToolParams);
			if (argErr) return argErr;
		}
		const openEmptyText = [...this.blocks.values()].filter((state): state is Extract<OpenBlock, { kind: "text" }> =>
			state.kind === "text" && !state.closed && !state.block.text);
		if (openEmptyText.length) {
			const { byBlock: textByBlock } = this.planTextMatches(steps);
			if (!callSteps.length && openEmptyText.some(block => !stepText(textByBlock.get(block)?.content))) {
				return "completed without output (returned an empty response)";
			}
		} else if (effectiveStatus === "completed" && !this.hasVisibleOutput()) {
			const snapshotHasOutput = callSteps.length > 0 || steps.some(step => step.type === "model_output" && stepText(step.content).length > 0);
			if (!snapshotHasOutput) return "completed without output (returned an empty response)";
		}
		if (needsSig) {
			const { byStep: thoughtByStep, byBlock: thoughtByBlock } = this.planThoughtMatches(steps);
			for (const state of this.blocks.values()) {
				if (state.kind !== "thinking" || state.block.thinkingSignature) continue;
				const step = thoughtByBlock.get(state);
				if (!step?.signature) return "snapshot omitted thought signature";
			}
			for (const [stepIdx, step] of steps.entries()) {
				if (step.type === "thought" && !thoughtByStep.has(stepIdx) && !step.signature) {
					return "snapshot omitted thought signature";
				}
			}
		}
		return undefined;
	}

	/** Apply an authoritative stored snapshot fetched via `GET /interactions/{id}`. */
	hydrateSnapshot(steps: Snapshot[], status?: string, usage?: TokenUsage, errorMessage?: string): HydrationSummary {
		if (usage && (usage.total_tokens || usage.total_input_tokens || usage.total_output_tokens || !this.output.usage.totalTokens)) {
			this.output.usage = usageFor(this.model, usage);
		}
		const summary = this.completed(steps);
		if (errorMessage && rejectsContinuation(errorMessage)) this.rejectedContinuation = true;
		this.status(status ?? this.output.rawStopReason, errorMessage);
		return summary;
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
				if (state.initial && (!state.args.text || Boolean(state.args.finish().argumentsError))) {
					const replaced = state.args.replace(state.initial);
					state.block.arguments = replaced.arguments;
					if (replaced.delta) this.events.push({ type: "toolcall_delta", contentIndex: state.index, delta: replaced.delta, partial: this.output });
				}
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
		const nextArgs = argumentText(step.arguments);
		if (nextArgs !== undefined) {
			state.initial = nextArgs;
		} else if (isEmptyArgumentObject(step.arguments)) {
			const streamed = state.args.text.trim();
			if (streamed && "{}".startsWith(streamed) && Boolean(state.args.finish().argumentsError)) {
				state.initial = "{}";
			}
		}
	}

	private planThoughtMatches(steps: Snapshot[]) {
		const thoughts = [...this.blocks.values()].filter((state): state is Extract<OpenBlock, { kind: "thinking" }> => state.kind === "thinking");
		const entries = steps.map((step, index) => [index, step] as const).filter(([, step]) => step.type === "thought");
		const byStep = new Map<number, Extract<OpenBlock, { kind: "thinking" }>>();
		const byBlock = new Map<Extract<OpenBlock, { kind: "thinking" }>, Snapshot>();
		const bind = (index: number, step: Snapshot, block: Extract<OpenBlock, { kind: "thinking" }>) => {
			byStep.set(index, block);
			byBlock.set(block, step);
		};
		const compatibleSummary = (block: Extract<OpenBlock, { kind: "thinking" }>, step: Snapshot) => {
			const summary = stepText(step.summary);
			return !block.block.thinking || !summary || block.block.thinking === summary;
		};
		// Pass 1a: exact signature match.
		for (const [index, step] of entries) {
			if (!step.signature) continue;
			const indexed = this.blocks.get(index);
			if (indexed?.kind === "thinking" && !byBlock.has(indexed) && indexed.block.thinkingSignature === step.signature) {
				bind(index, step, indexed);
				continue;
			}
			const found = thoughts.find(block => !byBlock.has(block) && block.block.thinkingSignature === step.signature);
			if (found) bind(index, step, found);
		}
		// Pass 1b: unique exact non-empty summary match before any summary-less index match can steal it.
		for (const [index, step] of entries) {
			if (byStep.has(index)) continue;
			const summary = stepText(step.summary);
			if (!summary) continue;
			const indexed = this.blocks.get(index);
			if (indexed?.kind === "thinking" && !byBlock.has(indexed) && indexed.block.thinking === summary) {
				bind(index, step, indexed);
				continue;
			}
			const candidates = thoughts.filter(block => !byBlock.has(block) && block.block.thinking === summary);
			const competingSteps = entries.filter(([i, s]) => !byStep.has(i) && stepText(s.summary) === summary);
			if (candidates.length === 1 && competingSteps.length === 1) bind(index, step, candidates[0]);
		}
		// Pass 1c: exact index match when summaries do not conflict.
		for (const [index, step] of entries) {
			if (byStep.has(index)) continue;
			const indexed = this.blocks.get(index);
			if (indexed?.kind === "thinking" && !byBlock.has(indexed) && compatibleSummary(indexed, step)) {
				bind(index, step, indexed);
			}
		}
		// Pass 1d: remaining exact index match (e.g., non-strict completion snapshots with rewritten summary text).
		for (const [index, step] of entries) {
			if (byStep.has(index)) continue;
			const indexed = this.blocks.get(index);
			if (indexed?.kind === "thinking" && !byBlock.has(indexed)) bind(index, step, indexed);
		}
		// Pass 2: 1:1 non-conflicting fallback only.
		const remSteps = entries.filter(([index]) => !byStep.has(index));
		const remBlocks = thoughts.filter(block => !byBlock.has(block));
		if (remSteps.length === 1 && remBlocks.length === 1 && compatibleSummary(remBlocks[0], remSteps[0][1])) {
			bind(remSteps[0][0], remSteps[0][1], remBlocks[0]);
		}
		return { byStep, byBlock };
	}

	private planTextMatches(steps: Snapshot[]) {
		const textBlocks = [...this.blocks.values()].filter((state): state is Extract<OpenBlock, { kind: "text" }> => state.kind === "text");
		const entries = steps.map((step, index) => [index, step] as const).filter(([, step]) => step.type === "model_output");
		const byStep = new Map<number, Extract<OpenBlock, { kind: "text" }>>();
		const byBlock = new Map<Extract<OpenBlock, { kind: "text" }>, Snapshot>();
		const bind = (index: number, step: Snapshot, block: Extract<OpenBlock, { kind: "text" }>) => {
			byStep.set(index, block);
			byBlock.set(block, step);
		};
		// Pass 1a: match already-populated text blocks by exact index + text, then by exact text.
		for (const [index, step] of entries) {
			const indexed = this.blocks.get(index);
			if (indexed?.kind === "text" && indexed.block.text && !byBlock.has(indexed) && indexed.block.text === stepText(step.content)) {
				bind(index, step, indexed);
			}
		}
		for (const [index, step] of entries) {
			if (byStep.has(index)) continue;
			const text = stepText(step.content);
			if (!text) continue;
			const found = textBlocks.find(block => !byBlock.has(block) && block.block.text === text);
			if (found) bind(index, step, found);
		}
		// Pass 1b: remaining already-populated text blocks at exact index.
		for (const [index, step] of entries) {
			if (byStep.has(index)) continue;
			const indexed = this.blocks.get(index);
			if (indexed?.kind === "text" && indexed.block.text && !byBlock.has(indexed)) bind(index, step, indexed);
		}
		// Pass 2: match open empty text blocks by exact index first, then remaining non-empty model_output steps.
		for (const [index, step] of entries) {
			if (byStep.has(index) || !stepText(step.content)) continue;
			const indexed = this.blocks.get(index);
			if (indexed?.kind === "text" && !indexed.closed && !indexed.block.text && !byBlock.has(indexed)) bind(index, step, indexed);
		}
		for (const [index, step] of entries) {
			if (byStep.has(index) || !stepText(step.content)) continue;
			const empty = textBlocks.find(block => !block.closed && !block.block.text && !byBlock.has(block));
			if (empty) bind(index, step, empty);
		}
		return { byStep, byBlock };
	}

	private planToolMatches(steps: Snapshot[]) {
		const tools = [...this.blocks.values()].filter((state): state is Extract<OpenBlock, { kind: "tool" }> => state.kind === "tool");
		const entries = steps.map((step, index) => [index, step] as const).filter(([, step]) => step.type === "function_call");
		const byStep = new Map<number, Extract<OpenBlock, { kind: "tool" }>>();
		const byBlock = new Map<Extract<OpenBlock, { kind: "tool" }>, Snapshot>();
		const bind = (index: number, step: Snapshot, block: Extract<OpenBlock, { kind: "tool" }>) => {
			byStep.set(index, block);
			byBlock.set(block, step);
		};
		// Pass 1a: exact index + exact wireId.
		for (const [index, step] of entries) {
			const indexed = this.blocks.get(index);
			if (indexed?.kind === "tool" && !byBlock.has(indexed) && step.id && indexed.wireId === step.id) bind(index, step, indexed);
		}
		// Pass 1b: cross-index exact wireId / block.id.
		for (const [index, step] of entries) {
			if (byStep.has(index) || !step.id) continue;
			const found = tools.find(tool => !byBlock.has(tool) && (tool.wireId === step.id || tool.block.id === step.id));
			if (found) bind(index, step, found);
		}
		const argsCompatible = (tool: Extract<OpenBlock, { kind: "tool" }>, step: Snapshot) => {
			const streamed = tool.args.text.trim();
			if (!streamed) return true;
			const stepObj = parseArgumentRecord(step.arguments);
			if (!stepObj) return step.arguments === undefined;
			if (Object.keys(stepObj).length === 0) return !tool.args.finish().argumentsError || "{}".startsWith(streamed);
			const finished = tool.args.finish();
			if (!finished.argumentsError) return canonicalJson(finished.arguments) === canonicalJson(stepObj);
			const partialEntries = Object.entries(tool.block.arguments);
			if (!partialEntries.length) return true;
			return partialEntries.every(([key, value]) => {
				if (!Object.hasOwn(stepObj, key)) return false;
				const target = stepObj[key];
				if (typeof value === "string" && typeof target === "string") return target.startsWith(value);
				return canonicalJson(value) === canonicalJson(target);
			});
		};
		const compatibleAnon = (tool: Extract<OpenBlock, { kind: "tool" }>, step: Snapshot) =>
			(!tool.block.name || !step.name || tool.block.name === step.name) && argsCompatible(tool, step);
		// Pass 2a: unique compatible match (including exact arguments matching across shifted indices).
		let progressed = true;
		while (progressed) {
			progressed = false;
			const remAnon = tools.filter(tool => !byBlock.has(tool) && !tool.wireId);
			const remSteps = entries.filter(([index]) => !byStep.has(index));
			if (!remAnon.length || !remSteps.length) break;
			for (const tool of remAnon) {
				if (byBlock.has(tool)) continue;
				const compat = remSteps.filter(([index, step]) => !byStep.has(index) && compatibleAnon(tool, step));
				if (compat.length !== 1) continue;
				const [stepIndex, step] = compat[0];
				const competing = remAnon.filter(other => !byBlock.has(other) && compatibleAnon(other, step));
				if (competing.length === 1) {
					bind(stepIndex, step, tool);
					progressed = true;
				}
			}
		}
		// Pass 2b: exact index for remaining compatible anonymous placeholders.
		for (const [index, step] of entries) {
			if (byStep.has(index)) continue;
			const indexed = this.blocks.get(index);
			if (indexed?.kind === "tool" && !byBlock.has(indexed) && !indexed.wireId && compatibleAnon(indexed, step)) bind(index, step, indexed);
		}
		// Pass 2c: same-order fallback when equal counts remain and every pair is compatible.
		const remAnon = tools.filter(tool => !byBlock.has(tool) && !tool.wireId);
		const remSteps = entries.filter(([index]) => !byStep.has(index));
		if (remAnon.length > 0 && remAnon.length === remSteps.length && remAnon.every((tool, i) => compatibleAnon(tool, remSteps[i][1]))) {
			remAnon.forEach((tool, i) => bind(remSteps[i][0], remSteps[i][1], tool));
		}
		return { byStep, byBlock };
	}

	private completed(steps: Snapshot[]): HydrationSummary {
		const summary: HydrationSummary = { recoveredArguments: 0, recoveredCalls: 0, recoveredSignatures: 0, recoveredText: 0 };
		if (!this.blocks.size) {
			steps.forEach((step, index) => {
				const state = this.open(index, step);
				if (!state) return;
				if (state.kind === "tool") summary.recoveredCalls++;
				else if (state.kind === "text" && state.block.text) summary.recoveredText++;
				else if (state.kind === "thinking" && state.block.thinkingSignature) summary.recoveredSignatures++;
				// Under strict/background mode, leave incomplete blocks open so GET hydration can still run.
				const keepOpen = this.strict && (
					(state.kind === "tool" && (!state.wireId || !state.block.name || !this.hasCompleteArgs(state)))
					|| (state.kind === "text" && !state.block.text)
				);
				if (!keepOpen) this.close(state);
			});
			return summary;
		}
		// A step.stop can precede the only copy of the arguments. Keep that call open
		// until its final snapshot so toolcall_end always carries executable arguments.
		const thoughtMatches = this.planThoughtMatches(steps);
		const textMatches = this.planTextMatches(steps);
		const toolMatches = this.planToolMatches(steps);
		const hasAnyNonEmptyText = [...this.blocks.values()].some(state => state.kind === "text" && state.block.text.length > 0);
		let nextFreeIndex = Math.max(-1, ...this.blocks.keys()) + 1;
		const allocateSlot = (preferred: number) => {
			const slot = this.blocks.has(preferred) ? nextFreeIndex++ : preferred;
			if (slot >= nextFreeIndex) nextFreeIndex = slot + 1;
			return slot;
		};
		steps.forEach((step, index) => {
			if (step.type === "thought") {
				const target = thoughtMatches.byStep.get(index);
				if (target) {
					if (!target.block.thinkingSignature && step.signature) {
						target.block.thinkingSignature = step.signature;
						summary.recoveredSignatures++;
					}
				} else if (step.signature) {
					// Append missed thoughts at a new contentIndex so already-emitted event indices stay immutable.
					const opened = this.open(allocateSlot(index), step);
					if (opened?.kind === "thinking") summary.recoveredSignatures++;
				}
				return;
			}
			if (step.type === "model_output") {
				if (!stepText(step.content)) return;
				const target = textMatches.byStep.get(index);
				if (target) {
					if (!target.closed && !target.block.text) {
						for (const part of step.content ?? []) if (part.type === "text") this.append(target, part.text);
						if (target.block.text) summary.recoveredText++;
					}
					return;
				}
				if (!hasAnyNonEmptyText) {
					const opened = this.open(allocateSlot(index), step);
					if (opened?.kind === "text" && opened.block.text) summary.recoveredText++;
				}
				return;
			}
			if (step.type !== "function_call") return;
			const state = toolMatches.byStep.get(index);
			if (state) {
				const hadComplete = this.hasCompleteArgs(state);
				const hadIdentity = Boolean(state.wireId && state.block.name);
				this.hydrateCall(state, step);
				if (!hadComplete && this.hasCompleteArgs(state)) summary.recoveredArguments++;
				if (!hadIdentity && Boolean(state.wireId && state.block.name)) summary.recoveredCalls++;
				return;
			}
			if (this.open(allocateSlot(index), step)) summary.recoveredCalls++;
		});
		return summary;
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
				if (!state) break;
				if (state.kind === "tool") {
					const ready = state.wireId && state.block.name && (this.strict ? this.hasCompleteArgs(state) : Boolean(state.args.text || state.initial));
					if (ready) this.close(state);
				} else if (state.kind === "text") {
					if (!this.strict || state.block.text) this.close(state);
				} else {
					this.close(state);
				}
				break;
			}
			case "interaction.status_update":
				this.output.responseId ||= event.interaction_id;
				this.status(event.status, formatWireError(event.error));
				break;
			case "interaction.completed":
				this.output.responseId ||= event.interaction?.id;
				this.completed(event.interaction?.steps ?? []);
				this.status(event.interaction?.status ?? this.output.rawStopReason ?? "completed", formatWireError(event.interaction?.error));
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
let nextSessionEpoch = 0;
const sessionEpochs = new Map<string, number>();
const epochOf = (sessionId: string) => `${globalEpoch}:${sessionEpochs.get(sessionId) ?? 0}`;

export function clearGoogleInteractionState(sessionId?: string): void {
	if (sessionId === undefined) {
		globalEpoch++;
		sessions.clear();
		sessionEpochs.clear();
		responseEndpoints.clear();
		return;
	}
	sessions.delete(sessionId);
	sessionEpochs.delete(sessionId);
	sessionEpochs.set(sessionId, ++nextSessionEpoch);
	if (sessionEpochs.size > MAX_CONTINUATION_ENTRIES) sessionEpochs.delete(sessionEpochs.keys().next().value!);
}

/** Whether an error says the referenced previous interaction cannot be continued. */
function rejectsContinuation(message: string): boolean {
	return /previous_interaction_id|previous interaction|interaction.{0,40}(?:not found|expired|incompatible|mismatch)|(?:incompatible|mismatch).{0,40}interaction|cannot (?:be )?continu/i.test(message);
}
registerSessionResourceCleanup(clearGoogleInteractionState);

const IGNORED_CREDENTIAL_HEADERS = new Set(["accept", "content-type", "user-agent"]);

function headerIdentity(headers: Headers): [string, string][] {
	const pairs: [string, string][] = [];
	headers.forEach((value, key) => {
		const lower = key.toLowerCase();
		if (!IGNORED_CREDENTIAL_HEADERS.has(lower)) pairs.push([lower, value.trim()]);
	});
	return pairs.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
}

function prefixHash(model: ChatModel, url: URL, headers: Headers, steps: Step[]): string {
	// Google carries turns forward across models and agents on the same Interactions endpoint
	// and credential/header scope. Model selection, tools, instructions and generation settings belong to each request.
	return createHash("sha256").update(JSON.stringify([model.provider, url.href, model.api, headerIdentity(headers), steps])).digest("hex");
}

function beginContinuation(model: ChatModel, url: URL, headers: Headers, steps: Step[], options: RequestOptions) {
	const id = options.sessionId;
	if (!id || options.cacheRetention === "none" || options.disableContinuation || options.store === false) return;
	const saved = sessions.get(id);
	if (saved === "off") return;
	const candidate = saved?.previous;
	const previous = candidate && steps.length > candidate.prefixStepCount
		&& prefixHash(model, url, headers, steps.slice(0, candidate.prefixStepCount)) === candidate.prefixHash ? candidate : undefined;
	// Claim a matching ID synchronously. Check the slot's identity before publishing
	// so overlapping requests and requests finishing after cleanup cannot revive it.
	const slot: SessionState = previous ? { loan: previous } : { previous: candidate };
	sessions.delete(id);
	sessions.set(id, slot);
	if (sessions.size > MAX_CONTINUATION_ENTRIES) sessions.delete(sessions.keys().next().value!);
	return { id, slot, previous };
}

function isUnsupportedContinuationField(message: string): boolean {
	if (/(?:unknown|unrecognized|unexpected|cannot find field)/i.test(message)
		&& /\b(?:previous_interaction_id|store)\b/i.test(message)) return true;
	if (!/(?:unsupported|not supported|not allowed)/i.test(message) || !/\b(?:previous_interaction_id|store)\b/i.test(message)) return false;
	if (/\bstore\b/i.test(message)) return true;
	return !/\b(?:switch\w*|mix\w*|cross[- ]model|different\s+(?:model|agent)|between\s+(?:models|agents)|from\s+(?:model|agent)|with\s+(?:model|agent)|modality)\b/i.test(message);
}

function fallbackReason(error: unknown, output: AssistantMessage): "unsupported_fields" | "invalid_interaction" | undefined {
	if (!(error instanceof InteractionError) || isContextOverflow({ ...output, stopReason: "error", errorMessage: error.message })) return;
	if (error.status !== undefined && error.status !== 400 && error.status !== 404) return;
	const code = error.code?.toLowerCase() ?? "";
	if (/^(401|403|429|unauthenticated|unauthorized|permission_denied|resource_exhausted|rate_limit_exceeded|too_many_requests|context_length_exceeded)$/.test(code)) return;
	const message = error.message;
	if (isUnsupportedContinuationField(message)) return "unsupported_fields";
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
// Bounded attempts to fetch an authoritative stored snapshot via GET /interactions/{id}.
const MAX_HYDRATE_ATTEMPTS = 4;

function interactionUrl(base: URL, id: string, suffix = ""): URL {
	const url = new URL(base);
	url.pathname = `${base.pathname}/${encodeURIComponent(id)}${suffix}`;
	return url;
}

function jsonHeaders(headers: Headers): Headers {
	const next = new Headers(headers);
	next.set("accept", "application/json");
	next.delete("content-type");
	return next;
}

function stepText(parts?: Subcontent[]): string {
	return (parts ?? []).map(part => part.type === "text" ? part.text : "").join("");
}

function sameInputStep(sent: Record<string, unknown>, wire: Snapshot | undefined): boolean {
	if (!wire || wire.type !== sent.type) return false;
	switch (wire.type) {
		case "user_input":
		case "model_output": return stepText(wire.content) === stepText(Array.isArray(sent.content) ? sent.content as Subcontent[] : undefined);
		case "function_call": return wire.id === sent.id;
		case "function_result": return wire.call_id === sent.call_id;
		case "thought": return wire.signature === sent.signature;
		default: return true;
	}
}

interface ExtractedOutputSteps {
	steps: Snapshot[];
	incompleteInputEcho: boolean;
}

/**
 * `GET /interactions/{id}` stores the turn's input steps ahead of its generated output steps
 * inside `steps`. Strip the sent input prefix so output steps align with SSE indices and
 * historical `function_call` inputs can never be confused with this turn's tool calls.
 */
function outputStepsFromInteraction(steps: Snapshot[], sentInput: unknown): ExtractedOutputSteps {
	const sent = Array.isArray(sentInput) ? sentInput.filter(isRecord)
		: typeof sentInput === "string" && sentInput ? [{ type: "user_input", content: [{ type: "text", text: sentInput }] }] : [];
	if (sent.length > 0) {
		if (steps.length >= sent.length && sent.every((step, i) => sameInputStep(step, steps[i]))) {
			return { steps: steps.slice(sent.length), incompleteInputEcho: false };
		}
		if (steps.length > 0 && steps.length < sent.length && steps.every((step, i) => sameInputStep(sent[i], step))) {
			return { steps: [], incompleteInputEcho: true };
		}
	}
	const sentCallIds = new Set(sent.filter(s => s.type === "function_call" && typeof s.id === "string").map(s => s.id as string));
	let start = 0;
	for (let i = 0; i < steps.length; i++) {
		const step = steps[i];
		if (step.type === "user_input" || step.type === "function_result"
			|| (step.type === "function_call" && step.id && sentCallIds.has(step.id))) {
			start = i + 1;
		}
	}
	if (start > 0 && sent.length > 0) {
		const lastSent = sent.at(-1)!;
		if ((lastSent.type === "user_input" || lastSent.type === "function_result")
			&& !sameInputStep(lastSent, steps[start - 1])) {
			const sawLastSent = steps.slice(0, start).some(step => sameInputStep(lastSent, step));
			if (!sawLastSent) return { steps: [], incompleteInputEcho: true };
		}
	}
	return { steps: steps.slice(start), incompleteInputEcho: false };
}

/**
 * Fetch the authoritative interaction record when a background SSE stream completes with
 * missing tool arguments, missing tool calls, missing thought signatures, or empty output.
 */
async function hydrateInteraction(model: ChatModel, base: URL, headers: Headers, id: string, sentInput: unknown,
	stream: InteractionStream, output: AssistantMessage, options: StreamOptions): Promise<void> {
	let observerFailed = false;
	const onResponse = options.onResponse;
	const hydrateOptions: StreamOptions = { ...options, maxRetries: 0, ...(onResponse && { onResponse: async (...args: Parameters<typeof onResponse>) => {
		try { await onResponse(...args); } catch (error) { observerFailed = true; throw error; }
	} }) };
	const url = interactionUrl(base, id);
	const requestHeaders = jsonHeaders(headers);
	for (let attempt = 1; ; attempt++) {
		options.signal?.throwIfAborted();
		let data: unknown;
		try {
			const response = await openResponse(model, url, requestHeaders, undefined, hydrateOptions);
			data = JSON.parse(await readTextBody(response, options.signal));
		} catch (error) {
			options.signal?.throwIfAborted();
			if (observerFailed) throw error;
			const definitive = error instanceof InteractionError && error.status !== undefined && !shouldRetry(error.status, error.headers);
			appendAssistantMessageDiagnostic(output, { type: "google_interaction_hydrate_failed", timestamp: Date.now(),
				error: { message: errorText(error) }, details: { interactionId: id, attempt } });
			if (definitive || attempt >= MAX_HYDRATE_ATTEMPTS) throw error;
			const retryHeaders = error instanceof InteractionError ? error.headers : undefined;
			const hasServerDelay = Boolean(retryHeaders?.get("retry-after-ms") || retryHeaders?.get("retry-after"));
			const delay = retryDelay(retryHeaders, attempt - 1, options.maxRetryDelayMs ?? 60_000, errorText(error));
			const waitMs = !hasServerDelay && options.maxRetryDelayMs && options.maxRetryDelayMs > 0 ? Math.min(delay, options.maxRetryDelayMs) : delay;
			await sleep(waitMs, undefined, { signal: options.signal });
			continue;
		}
		options.signal?.throwIfAborted();
		if (!isRecord(data)) throw new Error(`Google interaction ${id} snapshot was not a JSON object`);
		const status = typeof data.status === "string" ? data.status : undefined;
		const rawSteps = (Array.isArray(data.steps) ? data.steps : Array.isArray(data.outputs) ? data.outputs : [])
			.filter((step): step is Record<string, unknown> & { type: string } => isRecord(step) && typeof step.type === "string") as Snapshot[];
		const extracted = outputStepsFromInteraction(rawSteps, sentInput);
		const effectiveStatus = status ?? output.rawStopReason;
		const pendingReason = status && !TERMINAL_STATUSES.has(status)
			? `remained ${status} while hydrating snapshot`
			: extracted.incompleteInputEcho ? "snapshot echoed incomplete input history"
			: stream.snapshotReadinessError(extracted.steps, effectiveStatus);
		if (pendingReason) {
			if (attempt >= MAX_HYDRATE_ATTEMPTS) {
				const error = new Error(`Google interaction ${id} ${pendingReason}`);
				appendAssistantMessageDiagnostic(output, { type: "google_interaction_hydrate_failed", timestamp: Date.now(),
					error: { message: error.message }, details: { interactionId: id, attempt } });
				throw error;
			}
			const backoff = retryDelay(undefined, attempt - 1, 0, "");
			const waitMs = options.maxRetryDelayMs && options.maxRetryDelayMs > 0 ? Math.min(backoff, options.maxRetryDelayMs) : backoff;
			await sleep(waitMs, undefined, { signal: options.signal });
			continue;
		}
		options.signal?.throwIfAborted();
		const usage = isRecord(data.usage) ? data.usage as TokenUsage : undefined;
		const errorMessage = formatWireError(data.error);
		const summary = stream.hydrateSnapshot(extracted.steps, status, usage, errorMessage);
		if (summary.recoveredArguments || summary.recoveredCalls || summary.recoveredSignatures || summary.recoveredText) {
			appendAssistantMessageDiagnostic(output, { type: "google_interaction_hydrated", timestamp: Date.now(), details: {
				interactionId: id, attempt,
				...(summary.recoveredArguments && { recoveredArguments: summary.recoveredArguments }),
				...(summary.recoveredCalls && { recoveredCalls: summary.recoveredCalls }),
				...(summary.recoveredSignatures && { recoveredSignatures: summary.recoveredSignatures }),
				...(summary.recoveredText && { recoveredText: summary.recoveredText }),
			} });
		}
		return;
	}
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
	output: AssistantMessage, background: boolean, sentInput: unknown, options: StreamOptions): Promise<Exclude<AssistantMessage["stopReason"], "pending">> {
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
				await stream.read(response, options);
				break;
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
	if (background && output.responseId && stream.needsHydration) {
		stream.hydrating = true;
		await hydrateInteraction(model, base, headers, output.responseId, sentInput, stream, output, options);
		stream.hydrating = false;
	}
	options.signal?.throwIfAborted();
	return stream.finish();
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
			const fullSteps = transcriptSteps(model, url.href, withoutInitialSystemMessage(messages));
			const fields = requestFields(model, messages, options, simpleLevel);
			const requiredToolParams = new Map<string, string[]>();
			for (const tool of getCurrentTools(messages)) {
				const required = isRecord(tool.parameters) && Array.isArray(tool.parameters.required)
					? tool.parameters.required.filter((key): key is string => typeof key === "string") : [];
				if (required.length) requiredToolParams.set(tool.name, required);
			}
			const lifecycle = { started: false };
			let session = beginContinuation(model, url, headers, fullSteps, options);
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
					const sentInput = isRecord(payload) ? payload.input : undefined;
					let reader: InteractionStream | undefined;
					try {
						const response = await openResponse(model, url, headers, payload, options, !background);
						reader = new InteractionStream(model, events, output, lifecycle, background, requiredToolParams);
						stopReason = await readInteraction(model, url, headers, response, reader, output, background, sentInput, options);
					} catch (error) {
						// Unless Google reported an outcome, the interaction is still running and billing.
						if (background && output.responseId && reader && !reader.settled) cancelInteraction(url, output.responseId, headers, options);
						if (continued && !reader?.hydrating && (reader?.rejectedContinuation || fallbackReason(error, output))) claimed = undefined;
						if (!previous || output.content.length || options.signal?.aborted || !continued || reader?.hydrating || !isRecord(payload)) throw error;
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
					rememberOriginEndpoint(output, url.href);
					if (continued && reader?.rejectedContinuation) claimed = undefined;
					if (session && sessions.get(session.id) === session.slot && isRecord(payload) && payload.store === true
						&& payload.previous_interaction_id === request.previous_interaction_id && isDeepStrictEqual(payload.input, request.input)
						&& output.responseId && (stopReason === "stop" || stopReason === "toolUse")) {
						// Only steps actually returned by Google belong to the saved prefix. The
						// tool results for an assistant function_call are input to the next turn.
						const prefix = [...fullSteps, ...assistantSteps(model, url.href, output, id => id)];
						session.slot.previous = { interactionId: output.responseId, prefixStepCount: prefix.length, prefixHash: prefixHash(model, url, headers, prefix) };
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
	const level = clampThinkingLevel(withGoogleThinkingDefaults(model), requested);
	return streamInteraction(model, context, { ...options, maxTokens: options.maxTokens ?? model.maxTokens,
		samplingParams: { ...model.samplingParams, ...model.samplingParamsByThinkingLevel?.[level], ...options.samplingParams },
		thinking: { enabled: requested !== "off" && level !== "off" } }, requested, requestHeaders(model, options));
};
