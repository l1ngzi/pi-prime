import { setTimeout as sleep } from "node:timers/promises";
import { getIdentityHeaders, type StreamOptions } from "@earendil-works/pi-ai";
import {
	errorText, InteractionError, readTextBody, responseError, retryDelay, shouldRetry,
} from "./errors.ts";
import { isRecord, type ChatModel } from "./types.ts";

export const OFFICIAL_HOST = "generativelanguage.googleapis.com";

export function endpoint(model: ChatModel): URL {
	const url = new URL(model.baseUrl || "https://generativelanguage.googleapis.com/v1beta");
	const path = url.hostname === "generativelanguage.googleapis.com" && url.pathname === "/" ? "/v1beta" : url.pathname;
	url.pathname = path.replace(/\/+$/, "") + "/interactions";
	return url;
}

export function requestHeaders(model: ChatModel, options: StreamOptions): Headers {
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


export async function fetchHeaders(url: URL, init: RequestInit, options: StreamOptions): Promise<Response> {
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
export async function openResponse(model: ChatModel, url: URL, headers: Headers, payload: unknown, options: StreamOptions,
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

export interface SseFrame { event?: string; data: string; partial?: boolean }

// The connection, not the interaction, failed: a background interaction keeps running
// server-side and can be re-attached. Carries the transport error for reporting.
export class StreamDropped extends Error {
	readonly reason: unknown;

	constructor(reason: unknown) {
		super("Google Interactions stream dropped", { cause: reason });
		this.reason = reason;
	}
}

export class SseDecoder {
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

export async function* sseFrames(response: Response, signal?: AbortSignal): AsyncGenerator<SseFrame> {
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


export function interactionUrl(base: URL, id: string, suffix = ""): URL {
	const url = new URL(base);
	url.pathname = `${base.pathname}/${encodeURIComponent(id)}${suffix}`;
	return url;
}

export function jsonHeaders(headers: Headers): Headers {
	const next = new Headers(headers);
	next.set("accept", "application/json");
	next.delete("content-type");
	return next;
}


export function cancelInteraction(base: URL, id: string, headers: Headers, options: StreamOptions): void {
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
