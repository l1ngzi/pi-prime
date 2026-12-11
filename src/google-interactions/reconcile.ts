import {
	ToolCallArgumentsStream,
	type AssistantMessage, type TextContent, type ThinkingContent, type ToolCall,
} from "@earendil-works/pi-ai";
import { isRecord } from "../utils.ts";
import { canonicalJson, geminiMajorVersion, stepText, type ChatModel, type Snapshot } from "./types.ts";

type OpenThinkingBlock = { index: number; closed?: boolean; kind: "thinking"; block: ThinkingContent };
type OpenTextBlock = { index: number; closed?: boolean; kind: "text"; block: TextContent };
export type OpenToolBlock = {
	index: number;
	closed?: boolean;
	kind: "tool";
	block: ToolCall;
	args: ToolCallArgumentsStream;
	initial?: string;
	hydrated?: boolean;
	wireId?: string;
};
export type OpenBlock = OpenThinkingBlock | OpenTextBlock | OpenToolBlock;

export function parseArgumentRecord(value: unknown): Record<string, unknown> | undefined {
	if (isRecord(value)) return value;
	if (typeof value !== "string" || !value.trim()) return undefined;
	const probe = new ToolCallArgumentsStream();
	probe.append(value);
	const res = probe.finish();
	return res.argumentsError ? undefined : res.arguments;
}

export function isEmptyArgumentObject(value: unknown): boolean {
	const parsed = parseArgumentRecord(value);
	return Boolean(parsed && Object.keys(parsed).length === 0);
}

export function argumentText(value: unknown): string | undefined {
	if (typeof value === "string") return value.trim() && !isEmptyArgumentObject(value) ? value : undefined;
	return isRecord(value) && Object.keys(value).length ? JSON.stringify(value) : undefined;
}

function missingRequiredParamCount(
	args: Record<string, unknown>,
	requiredToolParams: ReadonlyMap<string, string[]>,
	toolName: string,
): number {
	const required = requiredToolParams.get(toolName);
	if (!required?.length) return 0;
	return required.filter(key => !Object.hasOwn(args, key) || args[key] === undefined).length;
}

function hasMissingRequiredParams(
	args: Record<string, unknown>,
	requiredToolParams: ReadonlyMap<string, string[]>,
	toolName: string,
): boolean {
	return missingRequiredParamCount(args, requiredToolParams, toolName) > 0;
}

export function shouldHydrateToolArgs(
	state: OpenToolBlock,
	nextArgs: string,
	requiredToolParams: ReadonlyMap<string, string[]>,
): boolean {
	const parsedNext = parseArgumentRecord(nextArgs);
	const parsedCurrent = state.initial ? parseArgumentRecord(state.initial) : undefined;
	const streamedFinished = state.args.text.trim() ? state.args.finish() : undefined;
	const parsedStreamed = streamedFinished && !streamedFinished.argumentsError ? streamedFinished.arguments : undefined;
	if (!parsedNext) {
		return !parsedCurrent && !parsedStreamed;
	}
	const nextMissing = missingRequiredParamCount(parsedNext, requiredToolParams, state.block.name);
	if (parsedCurrent && nextMissing > missingRequiredParamCount(parsedCurrent, requiredToolParams, state.block.name)) {
		return false;
	}
	if (parsedStreamed && nextMissing > missingRequiredParamCount(parsedStreamed, requiredToolParams, state.block.name)) {
		return false;
	}
	return true;
}

export function hasCompleteToolArgs(
	state: OpenToolBlock,
	strict: boolean,
	requiredToolParams: ReadonlyMap<string, string[]>,
	toolName = state.block.name,
): boolean {
	const streamed = state.args.text.trim();
	const requiresParams = (requiredToolParams.get(toolName)?.length ?? 0) > 0;
	if (streamed) {
		const finished = state.args.finish();
		if (!finished.argumentsError) {
			if (strict && hasMissingRequiredParams(finished.arguments, requiredToolParams, toolName)) {
				const parsedInitial = state.hydrated && state.initial ? parseArgumentRecord(state.initial) : undefined;
				return Boolean(parsedInitial && !hasMissingRequiredParams(parsedInitial, requiredToolParams, toolName));
			}
			return true;
		}
		// Streamed JSON is truncated/invalid: only a hydrated replacement (initial) makes it complete.
		const parsedInitial = state.initial ? parseArgumentRecord(state.initial) : undefined;
		if (!parsedInitial) return false;
		if (Object.keys(parsedInitial).length === 0) {
			return "{}".startsWith(streamed) && !requiresParams;
		}
		if (strict && hasMissingRequiredParams(parsedInitial, requiredToolParams, toolName)) {
			return false;
		}
		return true;
	}
	const parsedInitial = state.initial ? parseArgumentRecord(state.initial) : undefined;
	if (!parsedInitial) return false;
	if (strict && hasMissingRequiredParams(parsedInitial, requiredToolParams, toolName)) {
		return false;
	}
	return true;
}

export function shouldReplaceToolArgs(
	state: OpenToolBlock,
	requiredToolParams: ReadonlyMap<string, string[]>,
): state is OpenToolBlock & { initial: string } {
	if (!state.initial) return false;
	if (!state.args.text.trim()) return true;
	const finished = state.args.finish();
	if (finished.argumentsError) return true;
	if (!state.hydrated || !hasMissingRequiredParams(finished.arguments, requiredToolParams, state.block.name)) {
		return false;
	}
	const parsedInitial = parseArgumentRecord(state.initial);
	if (!parsedInitial || Object.keys(parsedInitial).length === 0) return false;
	const missingBefore = missingRequiredParamCount(finished.arguments, requiredToolParams, state.block.name);
	const missingAfter = missingRequiredParamCount(parsedInitial, requiredToolParams, state.block.name);
	return missingAfter < missingBefore;
}

export function hasVisibleAssistantOutput(output: AssistantMessage): boolean {
	return output.content.some(block => block.type === "toolCall" || (block.type === "text" && block.text.length > 0));
}

function toolArgumentsStatus(
	step: Snapshot,
	name: string,
	requiredToolParams: ReadonlyMap<string, string[]>,
	partialStreamedText = "",
): string | undefined {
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
	if (hasMissingRequiredParams(parsed, requiredToolParams, name)) {
		return "snapshot carried arguments missing required parameters";
	}
	return undefined;
}

function createMatchPlan<B extends OpenBlock>() {
	const byStep = new Map<number, B>();
	const byBlock = new Map<B, Snapshot>();
	const bind = (index: number, step: Snapshot, block: B) => {
		byStep.set(index, block);
		byBlock.set(block, step);
	};
	return { byStep, byBlock, bind };
}

export function planThoughtMatches(blocks: ReadonlyMap<number, OpenBlock>, steps: readonly Snapshot[]) {
	const thoughts = [...blocks.values()].filter((state): state is OpenThinkingBlock => state.kind === "thinking");
	const entries = steps.map((step, index) => [index, step] as const).filter(([, step]) => step.type === "thought");
	const { byStep, byBlock, bind } = createMatchPlan<OpenThinkingBlock>();
	const compatibleSummary = (block: OpenThinkingBlock, step: Snapshot) => {
		const summary = stepText(step.summary);
		return !block.block.thinking || !summary || block.block.thinking === summary;
	};
	// Pass 1a: exact signature match.
	for (const [index, step] of entries) {
		if (!step.signature) continue;
		const indexed = blocks.get(index);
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
		const indexed = blocks.get(index);
		if (indexed?.kind === "thinking" && !byBlock.has(indexed) && indexed.block.thinking === summary) {
			bind(index, step, indexed);
			continue;
		}
		const candidates = thoughts.filter(block => !byBlock.has(block) && block.block.thinking === summary);
		const competingSteps = entries.filter(([i, s]) => !byStep.has(i) && stepText(s.summary) === summary);
		if (candidates.length === 1 && competingSteps.length === 1) bind(index, step, candidates[0]!);
	}
	// Pass 1c: exact index match when summaries do not conflict.
	for (const [index, step] of entries) {
		if (byStep.has(index)) continue;
		const indexed = blocks.get(index);
		if (indexed?.kind === "thinking" && !byBlock.has(indexed) && compatibleSummary(indexed, step)) {
			bind(index, step, indexed);
		}
	}
	// Pass 1d: remaining exact index match (e.g., non-strict completion snapshots with rewritten summary text).
	for (const [index, step] of entries) {
		if (byStep.has(index)) continue;
		const indexed = blocks.get(index);
		if (indexed?.kind === "thinking" && !byBlock.has(indexed)) bind(index, step, indexed);
	}
	// Pass 2: 1:1 non-conflicting fallback only.
	const remSteps = entries.filter(([index]) => !byStep.has(index));
	const remBlocks = thoughts.filter(block => !byBlock.has(block));
	if (remSteps.length === 1 && remBlocks.length === 1 && compatibleSummary(remBlocks[0]!, remSteps[0]![1])) {
		bind(remSteps[0]![0], remSteps[0]![1], remBlocks[0]!);
	}
	return { byStep, byBlock };
}

export function planTextMatches(blocks: ReadonlyMap<number, OpenBlock>, steps: readonly Snapshot[]) {
	const textBlocks = [...blocks.values()].filter((state): state is OpenTextBlock => state.kind === "text");
	const entries = steps.map((step, index) => [index, step] as const).filter(([, step]) => step.type === "model_output");
	const { byStep, byBlock, bind } = createMatchPlan<OpenTextBlock>();
	// Pass 1a: match already-populated text blocks by exact index + text, then by exact text.
	for (const [index, step] of entries) {
		const indexed = blocks.get(index);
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
		const indexed = blocks.get(index);
		if (indexed?.kind === "text" && indexed.block.text && !byBlock.has(indexed)) bind(index, step, indexed);
	}
	// Pass 2: match open empty text blocks by exact index first, then remaining non-empty model_output steps.
	for (const [index, step] of entries) {
		if (byStep.has(index) || !stepText(step.content)) continue;
		const indexed = blocks.get(index);
		if (indexed?.kind === "text" && !indexed.closed && !indexed.block.text && !byBlock.has(indexed)) bind(index, step, indexed);
	}
	for (const [index, step] of entries) {
		if (byStep.has(index) || !stepText(step.content)) continue;
		const empty = textBlocks.find(block => !block.closed && !block.block.text && !byBlock.has(block));
		if (empty) bind(index, step, empty);
	}
	return { byStep, byBlock };
}

export function planToolMatches(
	blocks: ReadonlyMap<number, OpenBlock>,
	steps: readonly Snapshot[],
	strict = false,
	requiredToolParams?: ReadonlyMap<string, string[]>,
) {
	const tools = [...blocks.values()].filter((state): state is OpenToolBlock => state.kind === "tool");
	const entries = steps.map((step, index) => [index, step] as const).filter(([, step]) => step.type === "function_call");
	const { byStep, byBlock, bind } = createMatchPlan<OpenToolBlock>();
	// Pass 1a: exact index + exact wireId.
	for (const [index, step] of entries) {
		const indexed = blocks.get(index);
		if (indexed?.kind === "tool" && !byBlock.has(indexed) && step.id && indexed.wireId === step.id) bind(index, step, indexed);
	}
	// Pass 1b: cross-index exact wireId / block.id.
	for (const [index, step] of entries) {
		if (byStep.has(index) || !step.id) continue;
		const found = tools.find(tool => !byBlock.has(tool) && (tool.wireId === step.id || tool.block.id === step.id));
		if (found) bind(index, step, found);
	}
	const argsCompatible = (tool: OpenToolBlock, step: Snapshot) => {
		const streamed = tool.args.text.trim();
		if (!streamed) return true;
		const stepObj = parseArgumentRecord(step.arguments);
		if (!stepObj) return step.arguments === undefined;
		if (Object.keys(stepObj).length === 0) return !tool.args.finish().argumentsError || "{}".startsWith(streamed);
		const finished = tool.args.finish();
		if (!finished.argumentsError) {
			if (strict && requiredToolParams
				&& hasMissingRequiredParams(finished.arguments, requiredToolParams, tool.block.name || step.name || "")) {
				return Object.entries(finished.arguments).every(([key, value]) =>
					Object.hasOwn(stepObj, key) && canonicalJson(value) === canonicalJson(stepObj[key]));
			}
			return canonicalJson(finished.arguments) === canonicalJson(stepObj);
		}
		const partialEntries = Object.entries(tool.block.arguments);
		if (!partialEntries.length) return true;
		return partialEntries.every(([key, value]) => {
			if (!Object.hasOwn(stepObj, key)) return false;
			const target = stepObj[key];
			if (typeof value === "string" && typeof target === "string") return target.startsWith(value);
			return canonicalJson(value) === canonicalJson(target);
		});
	};
	const compatibleAnon = (tool: OpenToolBlock, step: Snapshot) =>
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
			const [stepIndex, step] = compat[0]!;
			const competing = remAnon.filter(other => !byBlock.has(other) && compatibleAnon(other, step));
			if (competing.length === 1) {
				bind(stepIndex, step, tool);
				progressed = true;
			}
		}
	}
	// Pass 2b: maximum bipartite matching for remaining compatible anonymous placeholders
	// so an exact-index match never starves a sibling whose only compatible step sits there.
	const remAnon = tools.filter(tool => !byBlock.has(tool) && !tool.wireId).sort((a, b) => a.index - b.index);
	const remSteps = entries.filter(([index]) => !byStep.has(index));
	if (remAnon.length > 0 && remSteps.length > 0) {
		const adj = remAnon.map(tool => {
			const edges: number[] = [];
			for (let s = 0; s < remSteps.length; s++) {
				if (compatibleAnon(tool, remSteps[s]![1])) edges.push(s);
			}
			return edges;
		});
		const matchTool = new Int32Array(remAnon.length).fill(-1);
		const matchStep = new Int32Array(remSteps.length).fill(-1);
		if (remAnon.length !== remSteps.length) {
			for (let s = 0; s < remSteps.length; s++) {
				const indexed = blocks.get(remSteps[s]![0]);
				if (indexed?.kind !== "tool") continue;
				const t = remAnon.indexOf(indexed);
				if (t >= 0 && matchTool[t] === -1 && adj[t]!.includes(s)) {
					matchTool[t] = s;
					matchStep[s] = t;
				}
			}
		}
		const tryAugment = (t: number, visited: Uint8Array): boolean => {
			for (const s of adj[t]!) {
				if (visited[s]) continue;
				visited[s] = 1;
				const prev = matchStep[s]!;
				if (prev === -1 || tryAugment(prev, visited)) {
					matchTool[t] = s;
					matchStep[s] = t;
					return true;
				}
			}
			return false;
		};
		for (let t = 0; t < remAnon.length; t++) {
			if (matchTool[t] === -1) tryAugment(t, new Uint8Array(remSteps.length));
		}
		for (let t = 0; t < remAnon.length; t++) {
			const s = matchTool[t]!;
			if (s >= 0) bind(remSteps[s]![0], remSteps[s]![1], remAnon[t]!);
		}
	}
	return { byStep, byBlock };
}

export function checkSnapshotReadiness(
	context: {
		blocks: ReadonlyMap<number, OpenBlock>;
		output: AssistantMessage;
		model: ChatModel;
		strict: boolean;
		requiredToolParams: ReadonlyMap<string, string[]>;
	},
	steps: readonly Snapshot[],
	effectiveStatus?: string,
): string | undefined {
	if (effectiveStatus === "failed" || effectiveStatus === "cancelled" || effectiveStatus === "budget_exceeded") {
		return undefined;
	}
	const { blocks, output, model, strict, requiredToolParams } = context;
	const callSteps = steps.filter(step => step.type === "function_call");
	if (effectiveStatus === "requires_action" && !callSteps.length) {
		return "reported requires_action without any function call";
	}
	const needsSig = (geminiMajorVersion(model) ?? 0) >= 3;
	if (!blocks.size) {
		for (const step of callSteps) {
			if (!step.id || !step.name) return "snapshot omitted function call identity";
			const argErr = toolArgumentsStatus(step, step.name, requiredToolParams);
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
	const { byStep: toolByStep, byBlock: toolByBlock } = planToolMatches(blocks, steps, strict, requiredToolParams);
	for (const state of blocks.values()) {
		if (state.kind !== "tool" || state.closed) continue;
		const step = toolByBlock.get(state);
		if (!step) return "snapshot omitted streamed function call(s)";
		const resolvedName = state.block.name || step.name || "";
		if (!(state.wireId || step.id) || !resolvedName) return "snapshot omitted function call identity";
		if (!hasCompleteToolArgs(state, strict, requiredToolParams, resolvedName)) {
			const argErr = toolArgumentsStatus(step, resolvedName, requiredToolParams, state.args.text);
			if (argErr) return argErr;
		}
	}
	for (const [stepIdx, step] of steps.entries()) {
		if (step.type !== "function_call" || toolByStep.has(stepIdx)) continue;
		if (!step.id || !step.name) return "snapshot omitted function call identity";
		const argErr = toolArgumentsStatus(step, step.name, requiredToolParams);
		if (argErr) return argErr;
	}
	const openEmptyText = [...blocks.values()].filter((state): state is OpenTextBlock =>
		state.kind === "text" && !state.closed && !state.block.text);
	if (openEmptyText.length) {
		const { byBlock: textByBlock } = planTextMatches(blocks, steps);
		if (!callSteps.length && openEmptyText.some(block => !stepText(textByBlock.get(block)?.content))) {
			return "completed without output (returned an empty response)";
		}
	} else if (effectiveStatus === "completed" && !hasVisibleAssistantOutput(output)) {
		const snapshotHasOutput = callSteps.length > 0 || steps.some(step => step.type === "model_output" && stepText(step.content).length > 0);
		if (!snapshotHasOutput) return "completed without output (returned an empty response)";
	}
	if (needsSig) {
		const { byStep: thoughtByStep, byBlock: thoughtByBlock } = planThoughtMatches(blocks, steps);
		for (const state of blocks.values()) {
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
