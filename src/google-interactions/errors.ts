import { isContextOverflow, isRetryableAssistantError, type AssistantMessage } from "@earendil-works/pi-ai";
import { isRecord } from "../utils.ts";
import { GOOGLE_INTERACTIONS_API } from "./types.ts";

const probeError = (errorMessage: string): AssistantMessage => ({
	role: "assistant", api: GOOGLE_INTERACTIONS_API, provider: "google", model: "", content: [],
	usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	stopReason: "error", errorMessage, timestamp: 0,
});

const MAX_ERROR_BODY_CHARS = 4000;
const MAX_CAUSE_DEPTH = 5;

export class InteractionError extends Error {
	readonly status?: number;
	readonly code?: string;
	readonly headers?: Headers;

	constructor(message: string, status?: number, code?: string, headers?: Headers) {
		super(message);
		this.status = status;
		this.code = code;
		this.headers = headers;
	}
}

export function errorText(error: unknown): string {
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
export async function readTextBody(response: Response, signal?: AbortSignal): Promise<string> {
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

export async function responseError(response: Response, signal?: AbortSignal): Promise<InteractionError> {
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

export function retryDelay(headers: Headers | undefined, attempt: number, limit: number, message: string): number {
	const ms = Number.parseFloat(headers?.get("retry-after-ms") ?? "");
	const after = headers?.get("retry-after") ?? "";
	const seconds = Number.parseFloat(after);
	let delay: number;
	if (Number.isFinite(ms)) {
		delay = ms;
	} else if (Number.isNaN(seconds)) {
		delay = Date.parse(after) - Date.now();
	} else {
		delay = seconds * 1000;
	}
	if (!Number.isFinite(delay)) return Math.min(0.5 * 2 ** attempt, 8) * 1000 * (1 - Math.random() * 0.25);
	if (limit > 0 && delay > limit) throw new Error(`Server requested ${Math.ceil(delay / 1000)}s retry delay (max: ${Math.ceil(limit / 1000)}s). ${message}`);
	return Math.max(0, delay);
}

export function shouldRetry(status?: number, headers?: Headers): boolean {
	const override = headers?.get("x-should-retry");
	if (override === "true" || override === "false") return override === "true";
	return status === undefined || status === 408 || status === 409 || status === 429 || status >= 500;
}


export function formatWireError(error: unknown): string | undefined {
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


/** Whether an error says the referenced previous interaction cannot be continued. */
export function rejectsContinuation(message: string): boolean {
	return /previous_interaction_id|previous interaction|interaction.{0,40}(?:not found|expired|incompatible|mismatch)|(?:incompatible|mismatch).{0,40}interaction|cannot (?:be )?continu/i.test(message);
}

function isUnsupportedContinuationField(message: string): boolean {
	if (/(?:unknown|unrecognized|unexpected|cannot find field)/i.test(message)
		&& /\b(?:previous_interaction_id|store)\b/i.test(message)) return true;
	if (!/(?:unsupported|not supported|not allowed)/i.test(message) || !/\b(?:previous_interaction_id|store)\b/i.test(message)) return false;
	if (/\bstore\b/i.test(message)) return true;
	return !/\b(?:switch\w*|mix\w*|cross[- ]model|different\s+(?:model|agent)|between\s+(?:models|agents)|from\s+(?:model|agent)|with\s+(?:model|agent)|modality)\b/i.test(message);
}

export function unsupportedFeatureReason(error: unknown, output: AssistantMessage, usedClientToolSearch: boolean,
	usedSystemInput: boolean): "clientToolSearch" | "systemInput" | undefined {
	if (!(error instanceof InteractionError) || isContextOverflow({ ...output, stopReason: "error", errorMessage: error.message })) return;
	if (error.status !== undefined && error.status !== 400) return;
	const code = error.code?.toLowerCase() ?? "";
	if (/^(401|403|429|unauthenticated|unauthorized|permission_denied|resource_exhausted|rate_limit_exceeded|too_many_requests|context_length_exceeded)$/.test(code)) return;
	const message = error.message;
	if (usedSystemInput && (
		/(?:unknown|unrecognized|unexpected|unsupported|not supported|not allowed|invalid)(?:\s+(?:step|input|message))?\s+(?:type|kind|value)\s*[:=]?\s*["'`]?\bsystem_input\b(?![.\[])/i.test(message)
		|| /(?:unknown|unrecognized|unexpected|unsupported|not supported|not allowed)(?:\s+(?:step|input|message))?\s*[:=]?\s*["'`]?\bsystem_input\b(?![.\[])/i.test(message)
		|| /["'`]?\bsystem_input\b(?![.\[])["'`]?\s*(?:step\s*)?(?:is\s+)?(?:unknown|unrecognized|unexpected|unsupported|not supported|not allowed)/i.test(message)
		|| /(?:unknown|unrecognized|unexpected|cannot find|unsupported|not supported|not allowed)\s+(?:field|name|property|parameter)?\s*[:=]?\s*["'`]?\b(?:added_tools|removed_tools)\b(?![.\[])/i.test(message)
		|| /["'`]?\b(?:added_tools|removed_tools)\b(?![.\[])["'`]?\s*(?:field\s*)?(?:is\s+)?(?:unknown|unrecognized|unexpected|unsupported|not supported|not allowed)/i.test(message)
	)) {
		return "systemInput";
	}
	if (usedClientToolSearch && !/\b(?:parameters|properties)\b[^.\n]{0,30}\btool_search\b|\btool_search\b[^.\n]{0,30}\b(?:parameters|properties)\b/i.test(message) && (
		/(?:unknown|unrecognized|unexpected|unsupported|not supported|not allowed|invalid)(?:\s+(?:tool|declaration))?\s+(?:type|kind|value)\s*[:=]?\s*["'`]?\b(?:tool_search|tool\s+retrieval)\b(?![.\[])/i.test(message)
		|| /(?:unknown|unrecognized|unexpected|unsupported|not supported|not allowed)(?:\s+(?:tool|declaration))?\s*[:=]?\s*["'`]?\b(?:tool_search|tool\s+retrieval)\b(?![.\[])/i.test(message)
		|| /["'`]?\b(?:tool_search|tool\s+retrieval)\b(?![.\[])["'`]?\s*(?:tool\s*)?(?:is\s+)?(?:unknown|unrecognized|unexpected|unsupported|not supported|not allowed)/i.test(message)
		|| (/(?:\btool_search\b|\btools\[\d+\](?!\w))/i.test(message) && (
			/(?:unknown|unrecognized|unexpected|cannot find|unsupported|not supported|not allowed)\s+(?:field|name|property|parameter|value)?\s*[:=]?\s*["'`]?\bexecution\b(?![.\[])/i.test(message)
			|| /["'`]?\bexecution\b(?![.\[])["'`]?\s*(?:field\s*)?(?:is\s+)?(?:unknown|unrecognized|unexpected|unsupported|not supported|not allowed)/i.test(message)
		))
		|| (/\bfunction_result\b/i.test(message) && /(?:unsupported|not supported|not allowed|unknown|invalid)(?:\s+(?:content|result|part|item))?(?:\s+(?:type|kind))?\s*[:=]?\s*["'`]?\bfunction\b(?![.\[])/i.test(message))
	)) {
		return "clientToolSearch";
	}
}

export function fallbackReason(error: unknown, output: AssistantMessage): "unsupported_fields" | "invalid_interaction" | undefined {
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
