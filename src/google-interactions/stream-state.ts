import { randomUUID } from "node:crypto";
import {
	calculateCost, ToolCallArgumentsStream,
	type AssistantMessage, type AssistantMessageEventStream, type StreamOptions, type Usage,
} from "@earendil-works/pi-ai";
import { fallbackReason, formatWireError, InteractionError, rejectsContinuation } from "./errors.ts";
import { sseFrames, StreamDropped } from "./http.ts";
import {
	argumentText, checkSnapshotReadiness, hasCompleteToolArgs, hasVisibleAssistantOutput,
	isEmptyArgumentObject, planTextMatches, planThoughtMatches, planToolMatches,
	shouldHydrateToolArgs, shouldReplaceToolArgs,
	type OpenBlock, type OpenToolBlock,
} from "./reconcile.ts";
import {
	geminiMajorVersion, stepText,
	type ChatModel, type HydrationSummary, type Snapshot, type StreamEvent, type TokenUsage,
} from "./types.ts";

export function usageFor(model: ChatModel, usage: TokenUsage = {}): Usage {
	const totalInput = usage.total_input_tokens ?? 0;
	const cacheRead = Math.min(totalInput, Math.max(0, usage.total_cached_tokens ?? 0));
	const reasoning = usage.total_thought_tokens ?? 0;
	const output = (usage.total_output_tokens ?? 0) + reasoning;
	const result = {
		input: Math.max(0, totalInput - cacheRead),
		output,
		cacheRead,
		cacheWrite: 0,
		reasoning,
		totalTokens: usage.total_tokens ?? totalInput + output,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	calculateCost(model, result);
	return result;
}

// Statuses after which the interaction produces nothing more (see InteractionStream.status).
export const TERMINAL_STATUSES = new Set([
	"completed", "requires_action", "incomplete", "requires_continuation", "cancelled", "failed", "budget_exceeded",
]);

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
	constructor(
		model: ChatModel,
		events: AssistantMessageEventStream,
		output: AssistantMessage,
		lifecycle: { started: boolean },
		strict = false,
		requiredToolParams: ReadonlyMap<string, string[]> = new Map(),
	) {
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

	private hasCompleteArgs(state: OpenToolBlock): boolean {
		return hasCompleteToolArgs(state, this.strict, this.requiredToolParams);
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
		if (this.output.rawStopReason === "completed" && !hasVisibleAssistantOutput(this.output)) return true;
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
			const status = type === "interaction.completed"
				? event.interaction?.status ?? "completed"
				: type === "interaction.status_update" ? event.status : undefined;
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
			} else if (type === "step.delta") {
				this.dirty = true;
			}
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
		return checkSnapshotReadiness(
			{
				blocks: this.blocks,
				output: this.output,
				model: this.model,
				strict: this.strict,
				requiredToolParams: this.requiredToolParams,
			},
			steps,
			effectiveStatus,
		);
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
				state = {
					kind: "thinking",
					index: contentIndex,
					block: { type: "thinking", thinking: "", ...(step.signature && { thinkingSignature: step.signature }) },
				};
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
				state = {
					kind: "tool",
					index: contentIndex,
					block: { type: "toolCall", id, name: step.name ?? "", arguments: {} },
					args: new ToolCallArgumentsStream(),
					initial: argumentText(step.arguments),
					wireId: step.id,
				};
				type = "toolcall_start";
				break;
			}
			default:
				return undefined;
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
			let type: "model_output" | "function_call" | "thought" | undefined;
			switch (kind) {
				case "text":
					type = "model_output";
					break;
				case "arguments_delta":
					type = "function_call";
					break;
				case "thought":
				case "thought_summary":
				case "thought_signature":
					type = "thought";
					break;
			}
			if (type) state = this.open(index, { type, id: delta.id, name: delta.name });
		}
		if (!state || state.closed) return;
		if (state.kind === "thinking") {
			if (kind === "thought_signature" && delta.signature) state.block.thinkingSignature = delta.signature;
			if (kind === "thought_summary" || kind === "thought") {
				this.append(state, delta.content?.type === "text" ? delta.content.text : delta.text);
			}
		} else if (state.kind === "tool" && kind === "arguments_delta") {
			this.append(state, delta.arguments);
		} else if (state.kind === "text" && kind === "text") {
			this.append(state, delta.text);
		}
	}

	private close(state: OpenBlock): void {
		if (state.closed) return;
		const event = { contentIndex: state.index, partial: this.output };
		switch (state.kind) {
			case "thinking":
				this.events.push({ type: "thinking_end", content: state.block.thinking, ...event });
				break;
			case "text":
				this.events.push({ type: "text_end", content: state.block.text, ...event });
				break;
			case "tool":
				if (shouldReplaceToolArgs(state, this.requiredToolParams)) {
					const replaced = state.args.replace(state.initial);
					state.block.arguments = replaced.arguments;
					if (replaced.delta) {
						this.events.push({ type: "toolcall_delta", contentIndex: state.index, delta: replaced.delta, partial: this.output });
					}
				}
				Object.assign(state.block, state.args.finish());
				this.events.push({ type: "toolcall_end", toolCall: state.block, ...event });
				break;
		}
		state.closed = true;
	}

	private hydrateCall(state: OpenToolBlock, step: Snapshot): void {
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
			if (shouldHydrateToolArgs(state, nextArgs, this.requiredToolParams)) {
				state.initial = nextArgs;
				state.hydrated = true;
			}
		} else if (isEmptyArgumentObject(step.arguments)) {
			const streamed = state.args.text.trim();
			if (streamed && "{}".startsWith(streamed) && Boolean(state.args.finish().argumentsError)) {
				state.initial = "{}";
				state.hydrated = true;
			}
		}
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
		const thoughtMatches = planThoughtMatches(this.blocks, steps);
		const textMatches = planTextMatches(this.blocks, steps);
		const toolMatches = planToolMatches(this.blocks, steps, this.strict, this.requiredToolParams);
		const allNonEmptyTextMatched = [...this.blocks.values()].every(state => {
			if (state.kind !== "text" || !state.block.text) return true;
			const matched = textMatches.byBlock.get(state);
			return matched !== undefined && stepText(matched.content) === state.block.text;
		});
		let maxMatchedContentStepIndex = -1;
		for (const stepIndex of thoughtMatches.byStep.keys()) {
			maxMatchedContentStepIndex = Math.max(maxMatchedContentStepIndex, stepIndex);
		}
		for (const stepIndex of textMatches.byStep.keys()) {
			maxMatchedContentStepIndex = Math.max(maxMatchedContentStepIndex, stepIndex);
		}
		for (const stepIndex of toolMatches.byStep.keys()) {
			maxMatchedContentStepIndex = Math.max(maxMatchedContentStepIndex, stepIndex);
		}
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
				if (allNonEmptyTextMatched && index > maxMatchedContentStepIndex) {
					const opened = this.open(allocateSlot(index), step);
					if (opened?.kind === "text" && opened.block.text) summary.recoveredText++;
				}
				return;
			}
			if (step.type !== "function_call") return;
			const state = toolMatches.byStep.get(index);
			if (state) {
				const resolvedName = state.block.name || step.name || "";
				const hadComplete = hasCompleteToolArgs(state, this.strict, this.requiredToolParams, resolvedName);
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
			case "completed":
				this.output.stopReason = this.output.content.some(block => block.type === "toolCall") ? "toolUse" : "stop";
				break;
			case "requires_action":
				this.output.stopReason = "toolUse";
				break;
			case "incomplete":
			case "requires_continuation":
				this.output.stopReason = "length";
				break;
			case "cancelled":
				this.output.stopReason = "aborted";
				break;
			case "failed":
			case "budget_exceeded":
				this.output.stopReason = "error";
				break;
			default:
				return;
		}
		this.output.rawStopReason = status;
		if (this.output.stopReason === "aborted" || this.output.stopReason === "error") {
			this.output.errorMessage = message || `Google interaction ${status}`;
		}
	}

	private handle(type: string | undefined, event: StreamEvent): void {
		const index = event.index;
		const validIndex = index !== undefined && Number.isSafeInteger(index) && index >= 0;
		const usage = event.interaction?.usage ?? event.metadata?.total_usage ?? event.usage;
		if (usage) this.output.usage = usageFor(this.model, usage);
		switch (type) {
			case "interaction.created":
				this.output.responseId ||= event.interaction?.id;
				break;
			case "step.start":
				if (validIndex && event.step) this.open(index, event.step);
				break;
			case "step.delta":
				if (validIndex && event.delta) this.delta(index, event.delta);
				break;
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
