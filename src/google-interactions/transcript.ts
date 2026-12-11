import { createHash } from "node:crypto";
import {
	contentText, getCurrentTools, getToolStateChanges, renderSystemMessageUpdate,
	type AssistantMessage, type GoogleCompat, type Message, type ModelThinkingLevel,
	type SystemMessage, type ThinkingContent, type Tool, type ToolCall, type ToolResultMessage,
} from "@earendil-works/pi-ai";
import { budgetLevel, thinkingLevel, toolParameters, toWireFunctionTool } from "./schema.ts";
import {
	cleanText, geminiMajorVersion, isAgentModel, isRecord, subcontent, wireText,
	type ChatModel, type FeatureCaps, type FunctionResultItem, type GoogleInteractionsThinkingLevel,
	type PlannedTranscript, type RequestOptions, type Step, type Subcontent, type WireFunctionTool,
	type WireImage, type WireText, type WireTool, type WireToolRef,
} from "./types.ts";

export const MAX_ORIGIN_ENTRIES = 10_000;
const AMBIGUOUS_ORIGIN = Symbol("ambiguous_origin");
const messageOrigins = new WeakMap<AssistantMessage, string>();
export const responseOrigins = new Map<string, string | typeof AMBIGUOUS_ORIGIN>();
export function responseFingerprint(message: Pick<AssistantMessage, "provider" | "api" | "model" | "responseId" | "timestamp" | "content">): string {
	return createHash("sha256").update(JSON.stringify([
		message.provider, message.api, message.model, message.responseId ?? "", message.timestamp, message.content,
	])).digest("hex");
}

export function recordResponseOrigin(key: string, origin: string): void {
	const existing = responseOrigins.get(key);
	const next = existing === undefined || existing === origin ? origin : AMBIGUOUS_ORIGIN;
	responseOrigins.delete(key);
	responseOrigins.set(key, next);
	if (responseOrigins.size > MAX_ORIGIN_ENTRIES) responseOrigins.delete(responseOrigins.keys().next().value!);
}

export function rememberOrigin(message: AssistantMessage, origin: string): void {
	messageOrigins.set(message, origin);
	recordResponseOrigin(responseFingerprint(message), origin);
}

export function sameInteractionOrigin(model: ChatModel, targetOrigin: string, message: AssistantMessage): boolean {
	if (message.provider !== model.provider || message.api !== model.api) return false;
	const direct = messageOrigins.get(message);
	if (direct !== undefined) return direct === targetOrigin;
	const recorded = responseOrigins.get(responseFingerprint(message));
	if (recorded === AMBIGUOUS_ORIGIN) return false;
	return recorded !== undefined ? recorded === targetOrigin : message.model === model.id;
}

function validThoughtSignature(signature: string | undefined): signature is string {
	return Boolean(signature && signature.length % 4 === 0 && /^[A-Za-z0-9+/_-]+={0,2}$/.test(signature));
}

export function assistantSteps(model: ChatModel, targetOrigin: string, message: AssistantMessage, normalizeId: (id: string) => string): Step[] {
	const same = sameInteractionOrigin(model, targetOrigin, message);
	const steps: Step[] = [];
	for (const block of message.content ?? []) {
		switch (block.type) {
			case "thinking": {
				const signature = block.thinkingSignature;
				if (!same || !validThoughtSignature(signature)) break;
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

function messageHasUserWireContent(message: Extract<Message, { role: "user" }>, vision: boolean): boolean {
	if (typeof message.content === "string") return cleanText(message.content).length > 0;
	return subcontent(message.content ?? [], vision, "(image omitted: model does not support images)")
		.some(part => part.type === "image" || part.text.length > 0);
}

function messageHasAssistantWireContent(model: ChatModel, targetOrigin: string, message: AssistantMessage): boolean {
	if (message.stopReason === "error" || message.stopReason === "aborted") return false;
	const same = sameInteractionOrigin(model, targetOrigin, message);
	for (const block of message.content ?? []) {
		if (block.type === "toolCall") return true;
		if (block.type === "text" && cleanText(block.text).length > 0) return true;
		if (block.type === "thinking" && same && validThoughtSignature(block.thinkingSignature)) return true;
	}
	return false;
}

interface TranscriptEmitOptions {
	systemInputByUserIdx?: ReadonlyMap<number, Extract<Step, { type: "system_input" }>>;
	injectedByResultIdx?: ReadonlyMap<number, WireFunctionTool[]>;
}

export function transcriptSteps(model: ChatModel, targetOrigin: string, messages: Message[], emit: TranscriptEmitOptions = {}): Step[] {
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
	for (let idx = 0; idx < messages.length; idx++) {
		const message = messages[idx];
		if (message.role === "system") continue;
		if (message.role === "toolResult") {
			const id = pending.has(message.toolCallId) ? message.toolCallId : aliases.get(message.toolCallId) ?? message.toolCallId;
			pending.delete(id);
			const content = subcontent(message.content ?? [], vision, "(tool image omitted: model does not support images)");
			const images = content.filter((part): part is WireImage => part.type === "image");
			const text = content.filter((part): part is WireText => part.type === "text").map(part => part.text).join("\n");
			const result: FunctionResultItem[] = [];
			if (text || !images.length) result.push(wireText(text));
			if (inlineImages) result.push(...images);
			else if (images.length) {
				if (!text) result.push(wireText("(see attached image)"));
				deferredImages.push(...images);
			}
			const injected = emit.injectedByResultIdx?.get(idx);
			if (injected?.length) result.push(...injected);
			steps.push({ type: "function_result", call_id: id, name: message.toolName, ...(message.isError && { is_error: true }), result });
			continue;
		}
		finishResults();
		if (message.role === "user") {
			const content = typeof message.content === "string" ? [wireText(message.content)]
				: subcontent(message.content ?? [], vision, "(image omitted: model does not support images)");
			if (content.some(part => part.type === "image" || part.text)) {
				const systemInput = emit.systemInputByUserIdx?.get(idx);
				if (systemInput) steps.push(systemInput);
				steps.push({ type: "user_input", content });
			}
		} else if (message.stopReason !== "error" && message.stopReason !== "aborted") {
			for (const step of assistantSteps(model, targetOrigin, message, normalizeId)) {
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


function systemStateText(contentParts: readonly string[], sections: ReadonlyMap<string, string>): string {
	const parts = [contentParts.join("\n\n"), ...sections.values()].filter(part => part.length > 0);
	return cleanText(parts.join("\n\n"));
}

function loadedToolNames(message: ToolResultMessage): Set<string> | undefined {
	if (!isRecord(message.details) || !Array.isArray(message.details.loaded)) return undefined;
	if (!message.details.loaded.every((name): name is string => typeof name === "string")) return undefined;
	return new Set(message.details.loaded);
}


export function planTranscript(model: ChatModel, targetOrigin: string, rawMessages: readonly Message[], options: RequestOptions,
	caps: FeatureCaps): PlannedTranscript {
	const messages: Message[] = rawMessages.map(message =>
		message.content == null ? { ...message, content: message.role === "system" ? "" : [] } as Message : message);
	const strictSupported = (model.compat as GoogleCompat | undefined)?.supportsStrictMode ?? (geminiMajorVersion(model) ?? 0) >= 3;
	const effectiveTools = getCurrentTools(messages);
	let effectiveValidated = false;
	for (const tool of effectiveTools) {
		if (toolParameters(tool, strictSupported).strict) { effectiveValidated = true; break; }
	}
	const effectiveToolChoice = effectiveTools.length && (options.toolChoice || effectiveValidated)
		? (options.toolChoice === "none" || options.toolChoice === "any" ? options.toolChoice : effectiveValidated ? "validated" : "auto")
		: undefined;
	// Google's tool_choice (validated/none/any) only governs initial top-level function tools,
	// so keep top-level declarations folded whenever strict or explicit tool_choice applies.
	const restrictiveChoice = effectiveToolChoice === "validated" || effectiveToolChoice === "none" || effectiveToolChoice === "any";
	const allowClientToolSearch = caps.clientToolSearch && !restrictiveChoice;
	const allowSystemInput = caps.systemInput && !restrictiveChoice;
	const vision = model.input.includes("image");

	const cumContent: string[] = [];
	const cumSections = new Map<string, string>();
	const cumTools = new Map<string, Tool>();
	const applySystemMessage = (message: SystemMessage) => {
		const text = contentText(message.content);
		if (text.length > 0) cumContent.push(text);
		for (const [name, value] of Object.entries(message.sections ?? {})) {
			if (value === null) cumSections.delete(name);
			else cumSections.set(name, value);
		}
		for (const removed of message.toolsRemoved ?? []) cumTools.delete(removed.name);
		for (const added of message.toolsAdded ?? []) cumTools.set(added.name, added);
	};

	if (!allowClientToolSearch && !allowSystemInput) {
		for (const message of messages) if (message.role === "system") applySystemMessage(message);
		const baselineTools = [...cumTools.values()].map(tool => toWireFunctionTool(tool, strictSupported));
		return {
			baselineInstruction: systemStateText(cumContent, cumSections),
			baselineTools,
			effectiveTools,
			effectiveValidated,
			fullSteps: transcriptSteps(model, targetOrigin, messages),
			usedClientToolSearch: false,
			usedSystemInput: false,
			usesIncrementalTools: false,
		};
	}

	type ToolProvenance = "initial" | "tool_search_decl" | "loaded_via_tool_search" | "added_via_system_input";
	let baseContent: string[] = [];
	let baseSections = new Map<string, string>();
	let baseTools = new Map<string, Tool>();
	let initialToolNames = new Set<string>();
	const provenance = new Map<string, ToolProvenance>();
	const injectedByResultIdx = new Map<number, WireFunctionTool[]>();
	const systemInputByUserIdx = new Map<number, Extract<Step, { type: "system_input" }>>();

	let lastWireKind: "none" | "user" | "assistant" | "toolResultBatch" = "none";
	let lastAssistantToolSearchCallIds = new Set<string>();
	let lastToolResultBatch: Array<{ idx: number; msg: ToolResultMessage }> = [];
	const pendingCallIds = new Set<string>();

	const resetFold = () => {
		baseContent = [...cumContent];
		baseSections = new Map(cumSections);
		baseTools = new Map(cumTools);
		initialToolNames = new Set(baseTools.keys());
		provenance.clear();
		for (const name of baseTools.keys()) {
			provenance.set(name, allowClientToolSearch && name === "tool_search" ? "tool_search_decl" : "initial");
		}
		injectedByResultIdx.clear();
		systemInputByUserIdx.clear();
		lastAssistantToolSearchCallIds = new Set();
		lastToolResultBatch = [];
	};

	const isWireEmitting = (message: Message): boolean => {
		if (message.role === "system") return false;
		if (message.role === "toolResult") return true;
		if (message.role === "user") return messageHasUserWireContent(message, vision);
		return messageHasAssistantWireContent(model, targetOrigin, message);
	};

	for (let idx = 0; idx < messages.length;) {
		const message = messages[idx];
		if (message.role !== "system") {
			if (isWireEmitting(message)) {
				if (message.role === "user") {
					pendingCallIds.clear();
					lastWireKind = "user";
					lastToolResultBatch = [];
					lastAssistantToolSearchCallIds = new Set();
				} else if (message.role === "assistant") {
					pendingCallIds.clear();
					lastWireKind = "assistant";
					lastToolResultBatch = [];
					lastAssistantToolSearchCallIds = new Set();
					for (const block of message.content ?? []) {
						if (block.type !== "toolCall") continue;
						pendingCallIds.add(block.id);
						if (allowClientToolSearch && provenance.get("tool_search") === "tool_search_decl" && block.name === "tool_search") {
							lastAssistantToolSearchCallIds.add(block.id);
						}
					}
				} else {
					pendingCallIds.delete(message.toolCallId);
					if (lastWireKind !== "toolResultBatch") {
						lastWireKind = "toolResultBatch";
						lastToolResultBatch = [];
					}
					lastToolResultBatch.push({ idx, msg: message });
				}
			}
			idx++;
			continue;
		}

		// Collect every SystemMessage until the next wire-emitting step (skipping empty users
		// and error/aborted/empty assistants so two runs can never target the same user_input).
		const bundle: SystemMessage[] = [];
		let cursor = idx;
		while (cursor < messages.length && !isWireEmitting(messages[cursor])) {
			if (messages[cursor].role === "system") bundle.push(messages[cursor] as SystemMessage);
			cursor++;
		}
		const nextWireIdx = cursor < messages.length ? cursor : -1;
		const nextWireRole = nextWireIdx >= 0 ? messages[nextWireIdx].role : undefined;

		const prevSections = new Map(cumSections);
		const prevTools = [...cumTools.values()];
		const addedTexts: string[] = [];
		for (const sys of bundle) {
			const text = contentText(sys.content);
			if (text.length > 0) addedTexts.push(text);
			applySystemMessage(sys);
		}
		idx = cursor;

		// Leading system messages before the very first wire-emitting turn always form the baseline.
		if (lastWireKind === "none") {
			resetFold();
			continue;
		}

		const sectionDiff: Record<string, string | null> = {};
		for (const [name, value] of cumSections) {
			if (prevSections.get(name) !== value) sectionDiff[name] = value;
		}
		for (const name of prevSections.keys()) {
			if (!cumSections.has(name)) sectionDiff[name] = null;
		}
		const promptUpdate = cleanText(renderSystemMessageUpdate({
			role: "system",
			content: addedTexts.join("\n\n"),
			...(Object.keys(sectionDiff).length > 0 ? { sections: sectionDiff } : {}),
			timestamp: 0,
		}));
		const toolChanges = getToolStateChanges(prevTools, [...cumTools.values()]);
		if (!promptUpdate && !toolChanges.toolsAdded.length && !toolChanges.toolsRemoved.length) {
			continue;
		}

		// Route 1: Client-side tool_search delivery into the matching function_result.result.
		let attributed: Map<number, Tool[]> | undefined;
		if (allowClientToolSearch
			&& provenance.get("tool_search") === "tool_search_decl"
			&& !promptUpdate
			&& toolChanges.toolsRemoved.length === 0
			&& toolChanges.toolsAdded.length > 0
			&& lastWireKind === "toolResultBatch"
			&& lastAssistantToolSearchCallIds.size > 0
			&& toolChanges.toolsAdded.every(tool => tool.name !== "tool_search" && !initialToolNames.has(tool.name) && !provenance.has(tool.name))) {
			const searchResults = lastToolResultBatch.filter(({ msg }) =>
				!msg.isError && msg.toolName === "tool_search" && lastAssistantToolSearchCallIds.has(msg.toolCallId));
			if (searchResults.length === 1) {
				const only = searchResults[0];
				const loaded = loadedToolNames(only.msg);
				const valid = loaded !== undefined
					? toolChanges.toolsAdded.every(tool => loaded.has(tool.name))
					: lastToolResultBatch.length === 1;
				if (valid) attributed = new Map([[only.idx, toolChanges.toolsAdded]]);
			} else if (searchResults.length > 1) {
				const loadedByResult = searchResults.map(entry => ({ idx: entry.idx, loaded: loadedToolNames(entry.msg) }));
				if (loadedByResult.every(entry => entry.loaded !== undefined)) {
					const map = new Map<number, Tool[]>();
					let ok = true;
					for (const tool of toolChanges.toolsAdded) {
						const owner = loadedByResult.find(entry => entry.loaded!.has(tool.name));
						if (!owner) { ok = false; break; }
						const list = map.get(owner.idx) ?? [];
						list.push(tool);
						map.set(owner.idx, list);
					}
					if (ok) attributed = map;
				}
			}
		}
		if (attributed) {
			for (const [resIdx, tools] of attributed) {
				const existing = injectedByResultIdx.get(resIdx) ?? [];
				for (const tool of tools) {
					existing.push(toWireFunctionTool(tool, strictSupported));
					provenance.set(tool.name, "loaded_via_tool_search");
				}
				injectedByResultIdx.set(resIdx, existing);
			}
			continue;
		}

		// Route 2: Mid-conversation system_input directly before a real user_input.
		// Google rejects system_input during a function-calling loop (returning function_result),
		// so require no preceding toolResult batch and no unclosed tool calls that would synthesize one.
		const canEmitSystemInput = allowSystemInput
			&& lastWireKind !== "toolResultBatch"
			&& pendingCallIds.size === 0
			&& nextWireRole === "user"
			&& nextWireIdx >= 0
			&& toolChanges.toolsRemoved.every(removed => {
				const origin = provenance.get(removed.name);
				return origin === "initial" || origin === "added_via_system_input";
			})
			&& toolChanges.toolsAdded.every(added =>
				added.name !== "tool_search"
				&& !initialToolNames.has(added.name)
				&& provenance.get(added.name) !== "loaded_via_tool_search");
		if (canEmitSystemInput) {
			const step: Extract<Step, { type: "system_input" }> = {
				type: "system_input",
				...(promptUpdate && { content: [wireText(promptUpdate)] }),
				...(toolChanges.toolsRemoved.length > 0 && {
					removed_tools: toolChanges.toolsRemoved.map(removed => ({ type: "function" as const, name: removed.name })),
				}),
				...(toolChanges.toolsAdded.length > 0 && {
					added_tools: toolChanges.toolsAdded.map(added => toWireFunctionTool(added, strictSupported)),
				}),
			};
			systemInputByUserIdx.set(nextWireIdx, step);
			for (const removed of toolChanges.toolsRemoved) provenance.delete(removed.name);
			for (const added of toolChanges.toolsAdded) provenance.set(added.name, "added_via_system_input");
			continue;
		}

		// Route 3: Unrepresentable change -> fold cumulative baseline to here in O(active_tools).
		resetFold();
	}

	const baselineTools: WireTool[] = [...baseTools.values()].map(tool =>
		allowClientToolSearch && tool.name === "tool_search"
			? { type: "tool_search", execution: "client", name: tool.name, description: tool.description, parameters: toolParameters(tool, strictSupported).parameters }
			: toWireFunctionTool(tool, strictSupported));
	const fullSteps = transcriptSteps(model, targetOrigin, messages, { systemInputByUserIdx, injectedByResultIdx });
	const usedClientToolSearch = baselineTools.some(tool => tool.type === "tool_search");
	const usedSystemInput = systemInputByUserIdx.size > 0;
	const usesIncrementalTools = injectedByResultIdx.size > 0
		|| [...systemInputByUserIdx.values()].some(step => Boolean(step.added_tools?.length || step.removed_tools?.length));
	return {
		baselineInstruction: systemStateText(baseContent, baseSections),
		baselineTools,
		effectiveTools,
		effectiveValidated,
		fullSteps,
		usedClientToolSearch,
		usedSystemInput,
		usesIncrementalTools,
	};
}

export function requestFields(model: ChatModel, plan: PlannedTranscript, options: RequestOptions, simpleLevel?: ModelThinkingLevel) {
	const instruction = plan.baselineInstruction;
	const tools = plan.baselineTools;
	const tier = options.serviceTier ?? options.samplingParams?.service_tier;
	const common = { stream: true, ...(instruction && { system_instruction: instruction }), ...(tools.length > 0 && { tools }),
		...(typeof tier === "string" && { service_tier: tier }) };
	if (isAgentModel(model.id)) {
		return { ...common, agent: model.id, background: true, agent_config: { type: "deep-research", thinking_summaries: options.thinkingSummaries ?? "auto" } };
	}
	const config: Record<string, unknown> = {};
	if (options.maxTokens !== undefined) config.max_output_tokens = options.maxTokens;
	if (options.temperature !== undefined) config.temperature = options.temperature;
	if (plan.effectiveTools.length && (options.toolChoice || plan.effectiveValidated)) {
		config.tool_choice = options.toolChoice === "none" || options.toolChoice === "any" ? options.toolChoice : plan.effectiveValidated ? "validated" : "auto";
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
