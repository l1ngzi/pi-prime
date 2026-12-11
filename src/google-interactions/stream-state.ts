import { randomUUID } from "node:crypto";
import {
	calculateCost, ToolCallArgumentsStream,
	type AssistantMessage, type AssistantMessageEventStream, type StreamOptions, type TextContent, type ThinkingContent, type ToolCall, type Usage,
} from "@earendil-works/pi-ai";
import { fallbackReason, formatWireError, InteractionError, rejectsContinuation } from "./errors.ts";
import { sseFrames, StreamDropped } from "./http.ts";
import {
	canonicalJson, geminiMajorVersion, isRecord, stepText,
	type ChatModel, type HydrationSummary, type Snapshot, type StreamEvent, type TokenUsage,
} from "./types.ts";

export function usageFor(model: ChatModel, usage: TokenUsage = {}): Usage {
	const totalInput = usage.total_input_tokens ?? 0;
	const cacheRead = Math.min(totalInput, Math.max(0, usage.total_cached_tokens ?? 0));
	const reasoning = usage.total_thought_tokens ?? 0;
	const output = (usage.total_output_tokens ?? 0) + reasoning;
	const result = { input: Math.max(0, totalInput - cacheRead), output, cacheRead, cacheWrite: 0, reasoning,
		totalTokens: usage.total_tokens ?? totalInput + output, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
	calculateCost(model, result);
	return result;
}


type OpenBlock = { index: number; closed?: boolean } & (
	| { kind: "thinking"; block: ThinkingContent }
	| { kind: "text"; block: TextContent }
	| { kind: "tool"; block: ToolCall; args: ToolCallArgumentsStream; initial?: string; wireId?: string });

export function parseArgumentRecord(value: unknown): Record<string, unknown> | undefined {
	if (isRecord(value)) return value;
	if (typeof value !== "string" || !value.trim()) return undefined;
	const probe = new ToolCallArgumentsStream();
	probe.append(value);
	const res = probe.finish();
	return res.argumentsError ? undefined : res.arguments;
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
export const TERMINAL_STATUSES = new Set(["completed", "requires_action", "incomplete", "requires_continuation", "cancelled", "failed", "budget_exceeded"]);

export class InteractionStream {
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

	private model: ChatModel;
	private events: AssistantMessageEventStream;
	private output: AssistantMessage;
	private lifecycle: { started: boolean };
	private strict: boolean;
	private requiredToolParams: ReadonlyMap<string, string[]>;

	/**
	 * @param strict Discard an event left unterminated at end of input, as SSE requires,
	 * so a resumable stream re-reads it instead of applying a possibly cut event.
	 */
	constructor(model: ChatModel, events: AssistantMessageEventStream, output: AssistantMessage,
		lifecycle: { started: boolean }, strict = false,
		requiredToolParams: ReadonlyMap<string, string[]> = new Map()) {
		this.model = model;
		this.events = events;
		this.output = output;
		this.lifecycle = lifecycle;
		this.strict = strict;
		this.requiredToolParams = requiredToolParams;
	}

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
