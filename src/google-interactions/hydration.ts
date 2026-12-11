import { setTimeout as sleep } from "node:timers/promises";
import { appendAssistantMessageDiagnostic, type AssistantMessage, type StreamOptions } from "@earendil-works/pi-ai";
import { isRecord } from "../utils.ts";
import { errorText, formatWireError, InteractionError, readTextBody, retryDelay, shouldRetry } from "./errors.ts";
import { interactionUrl, jsonHeaders, openResponse, StreamDropped } from "./http.ts";
import { parseArgumentRecord } from "./reconcile.ts";
import { TERMINAL_STATUSES, type InteractionStream } from "./stream-state.ts";
import {
	canonicalJson, stepText,
	type ChatModel, type Snapshot, type Subcontent, type TokenUsage, type WireFunctionTool, type WireImage,
} from "./types.ts";

const MAX_RESUME_ATTEMPTS = 4;
const MAX_HYDRATE_ATTEMPTS = 4;

function stepImages(parts?: unknown): WireImage[] {
	if (!Array.isArray(parts)) return [];
	return parts.filter((part): part is WireImage =>
		isRecord(part) && part.type === "image" && typeof part.mime_type === "string" && typeof part.data === "string");
}

function wireFunctionItems(items: unknown): WireFunctionTool[] {
	if (!Array.isArray(items)) return [];
	return items.filter((item): item is WireFunctionTool =>
		isRecord(item) && item.type === "function" && typeof item.name === "string");
}

function sameFunctionLists(sent: readonly WireFunctionTool[], wire: readonly WireFunctionTool[]): boolean {
	if (sent.length !== wire.length) return false;
	return sent.every((fn, i) => {
		const other = wire[i];
		if (other.name !== fn.name) return false;
		if (other.description !== undefined && fn.description !== undefined && other.description !== fn.description) return false;
		if (other.parameters !== undefined && fn.parameters !== undefined
			&& canonicalJson(other.parameters) !== canonicalJson(fn.parameters)) return false;
		return true;
	});
}

function sameToolRefLists(sent: unknown, wire: unknown): boolean {
	const extract = (list: unknown): string[] | undefined => {
		if (list === undefined) return [];
		if (!Array.isArray(list)) return undefined;
		const names: string[] = [];
		for (const item of list) {
			if (!isRecord(item) || typeof item.name !== "string") return undefined;
			names.push(item.name);
		}
		return names;
	};
	const a = extract(sent), b = extract(wire);
	return Boolean(a && b && a.length === b.length && a.every((name, i) => name === b[i]));
}

function sameInputStep(sent: Record<string, unknown>, wire: Snapshot | undefined): boolean {
	if (!wire || wire.type !== sent.type) return false;
	switch (wire.type) {
		case "system_input": {
			const sentText = stepText(Array.isArray(sent.content) ? sent.content as Subcontent[] : undefined);
			const wireTextVal = stepText(wire.content);
			if (sentText !== wireTextVal) return false;
			if (!sameToolRefLists(sent.removed_tools, wire.removed_tools)) return false;
			const sentAdded = wireFunctionItems(sent.added_tools);
			const wireAdded = wireFunctionItems(wire.added_tools);
			return sameFunctionLists(sentAdded, wireAdded);
		}
		case "user_input": {
			if (stepText(wire.content) !== stepText(Array.isArray(sent.content) ? sent.content as Subcontent[] : undefined)) return false;
			const sentImgs = stepImages(sent.content);
			const wireImgs = stepImages(wire.content);
			if (wireImgs.length > 0 && (wireImgs.length !== sentImgs.length
				|| wireImgs.some((img, i) => img.mime_type !== sentImgs[i].mime_type || (img.data && sentImgs[i].data && img.data !== sentImgs[i].data)))) {
				return false;
			}
			return true;
		}
		case "model_output": return stepText(wire.content) === stepText(Array.isArray(sent.content) ? sent.content as Subcontent[] : undefined);
		case "function_call": {
			if (wire.id !== sent.id) return false;
			if (wire.name !== undefined && wire.name !== sent.name) return false;
			if (wire.arguments !== undefined && sent.arguments !== undefined) {
				const parsedWire = parseArgumentRecord(wire.arguments);
				const parsedSent = parseArgumentRecord(sent.arguments);
				if (parsedWire && parsedSent && canonicalJson(parsedWire) !== canonicalJson(parsedSent)) return false;
			}
			return true;
		}
		case "function_result": {
			if (wire.call_id !== sent.call_id) return false;
			if (wire.name !== undefined && wire.name !== sent.name) return false;
			if (wire.is_error !== undefined && Boolean(wire.is_error) !== Boolean(sent.is_error)) return false;
			const sentFns = wireFunctionItems(sent.result);
			const sentText = stepText(Array.isArray(sent.result) ? sent.result as Subcontent[] : undefined);
			const sentImgs = stepImages(sent.result);
			if (Array.isArray(wire.result)) {
				const wireFns = wireFunctionItems(wire.result);
				if (!sameFunctionLists(sentFns, wireFns)) return false;
				if (stepText(wire.result as Subcontent[]) !== sentText) return false;
				const wireImgs = stepImages(wire.result);
				if (wireImgs.length > 0 && (wireImgs.length !== sentImgs.length
					|| wireImgs.some((img, i) => img.mime_type !== sentImgs[i].mime_type || (img.data && sentImgs[i].data && img.data !== sentImgs[i].data)))) {
					return false;
				}
			} else if (typeof wire.result === "string") {
				if (sentFns.length > 0 || sentImgs.length > 0 || wire.result !== sentText) return false;
			} else if (wire.result !== undefined) {
				if (sentFns.length > 0) return false;
			}
			return true;
		}
		case "thought": return wire.signature === sent.signature;
		default: return false;
	}
}

interface ExtractedOutputSteps {
	steps: Snapshot[];
	incompleteInputEcho: boolean;
}

const isTurnInputStep = (step: { type?: unknown }): boolean =>
	step.type === "system_input" || step.type === "user_input" || step.type === "function_result";

function matchesSentTail(sentTail: readonly Record<string, unknown>[], echoedPrefix: readonly Snapshot[]): boolean {
	if (echoedPrefix.length < sentTail.length) return false;
	const tailSlice = echoedPrefix.slice(echoedPrefix.length - sentTail.length);
	if (sentTail.every((step, i) => sameInputStep(step, tailSlice[i]))) return true;
	// Allow reordered parallel function_result echoes only when every sent result matches 1:1.
	if (sentTail.length > 1 && sentTail.every(step => step.type === "function_result")
		&& tailSlice.every(step => step.type === "function_result")) {
		const used = new Set<number>();
		return sentTail.every(sentStep => {
			const matchIdx = tailSlice.findIndex((wireStep, idx) => !used.has(idx) && sameInputStep(sentStep, wireStep));
			if (matchIdx < 0) return false;
			used.add(matchIdx);
			return true;
		});
	}
	return false;
}

/**
 * `GET /interactions/{id}` stores the turn's input steps ahead of its generated output steps
 * inside `steps`. Strip the sent input prefix so output steps align with SSE indices and
 * historical `function_call` inputs can never be confused with this turn's tool calls.
 */
function outputStepsFromInteraction(steps: Snapshot[], sentInput: unknown): ExtractedOutputSteps {
	let sent: Record<string, unknown>[] = [];
	if (Array.isArray(sentInput)) {
		sent = sentInput.filter(isRecord);
	} else if (typeof sentInput === "string" && sentInput) {
		sent = [{ type: "user_input", content: [{ type: "text", text: sentInput }] }];
	}
	if (sent.length > 0) {
		if (steps.length >= sent.length && sent.every((step, i) => sameInputStep(step, steps[i]))
			&& !steps.slice(sent.length).some(step => isTurnInputStep(step))) {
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
		if (isTurnInputStep(step) || (step.type === "function_call" && step.id && sentCallIds.has(step.id))) {
			start = i + 1;
		}
	}
	if (start > 0 && sent.length > 0) {
		let tailStart = sent.length;
		while (tailStart > 0 && isTurnInputStep(sent[tailStart - 1])) tailStart--;
		const sentTail = sent.slice(tailStart);
		if (sentTail.length > 0 && !matchesSentTail(sentTail, steps.slice(0, start))) {
			return { steps: [], incompleteInputEcho: true };
		}
	}
	return { steps: steps.slice(start), incompleteInputEcho: false };
}

function withSingleAttemptObserver(options: StreamOptions): {
	requestOptions: StreamOptions;
	didObserverFail: () => boolean;
} {
	let observerFailed = false;
	const onResponse = options.onResponse;
	const requestOptions: StreamOptions = {
		...options,
		maxRetries: 0,
		...(onResponse && {
			onResponse: async (...args: Parameters<typeof onResponse>) => {
				try {
					await onResponse(...args);
				} catch (error) {
					observerFailed = true;
					throw error;
				}
			},
		}),
	};
	return { requestOptions, didObserverFail: () => observerFailed };
}

function clampRetryDelay(delay: number, maxRetryDelayMs?: number): number {
	return maxRetryDelayMs && maxRetryDelayMs > 0 ? Math.min(delay, maxRetryDelayMs) : delay;
}

/**
 * Fetch the authoritative interaction record when a background SSE stream completes with
 * missing tool arguments, missing tool calls, missing thought signatures, or empty output.
 */
async function hydrateInteraction(model: ChatModel, base: URL, headers: Headers, id: string, sentInput: unknown,
	stream: InteractionStream, output: AssistantMessage, options: StreamOptions): Promise<void> {
	const { requestOptions: hydrateOptions, didObserverFail } = withSingleAttemptObserver(options);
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
			if (didObserverFail()) throw error;
			const definitive = error instanceof InteractionError && error.status !== undefined && !shouldRetry(error.status, error.headers);
			appendAssistantMessageDiagnostic(output, { type: "google_interaction_hydrate_failed", timestamp: Date.now(),
				error: { message: errorText(error) }, details: { interactionId: id, attempt } });
			if (definitive || attempt >= MAX_HYDRATE_ATTEMPTS) throw error;
			const retryHeaders = error instanceof InteractionError ? error.headers : undefined;
			const hasServerDelay = Boolean(retryHeaders?.get("retry-after-ms") || retryHeaders?.get("retry-after"));
			const delay = retryDelay(retryHeaders, attempt - 1, options.maxRetryDelayMs ?? 60_000, errorText(error));
			const waitMs = !hasServerDelay ? clampRetryDelay(delay, options.maxRetryDelayMs) : delay;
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
		let pendingReason: string | undefined;
		if (status && !TERMINAL_STATUSES.has(status)) {
			pendingReason = `remained ${status} while hydrating snapshot`;
		} else if (extracted.incompleteInputEcho) {
			pendingReason = "snapshot echoed incomplete input history";
		} else {
			pendingReason = stream.snapshotReadinessError(extracted.steps, effectiveStatus);
		}
		if (pendingReason) {
			if (attempt >= MAX_HYDRATE_ATTEMPTS) {
				const error = new Error(`Google interaction ${id} ${pendingReason}`);
				appendAssistantMessageDiagnostic(output, { type: "google_interaction_hydrate_failed", timestamp: Date.now(),
					error: { message: error.message }, details: { interactionId: id, attempt } });
				throw error;
			}
			const waitMs = clampRetryDelay(retryDelay(undefined, attempt - 1, 0, ""), options.maxRetryDelayMs);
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

export async function readInteraction(model: ChatModel, base: URL, headers: Headers, first: Response, stream: InteractionStream,
	output: AssistantMessage, background: boolean, sentInput: unknown, options: StreamOptions): Promise<Exclude<AssistantMessage["stopReason"], "pending">> {
	let response: Response | undefined = first, dropped: unknown, failures = 0;
	// This loop is the only retry policy for re-attaching; it must see observer failures, whatever they throw.
	const { requestOptions: attach, didObserverFail } = withSingleAttemptObserver(options);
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
		const delay = clampRetryDelay(retryDelay(undefined, failures - 1, 0, ""), options.maxRetryDelayMs);
		await sleep(delay, undefined, { signal: options.signal });
		const url = interactionUrl(base, id);
		url.searchParams.set("stream", "true");
		if (stream.lastEventId) url.searchParams.set("last_event_id", stream.lastEventId);
		try {
			response = await openResponse(model, url, headers, undefined, attach);
		} catch (error) {
			options.signal?.throwIfAborted();
			if (didObserverFail()) throw error;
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
