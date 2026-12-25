import type {
	Api, GoogleOptions, ImageContent, Model, StreamOptions, TextContent, Tool, ToolCall,
} from "@earendil-works/pi-ai";
import { isRecord } from "../utils.ts";

export const GOOGLE_INTERACTIONS_API = "google-interactions" as const;
export const GOOGLE_INTERACTION_ENTRY_TYPE = "pi-prime:google-interaction" as const;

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

export type ChatModel = Model<Api>;
// A caller typed against generateContent can also pass its "unspecified" enum sentinel.
export type RequestOptions = Omit<GoogleInteractionsOptions, "thinking"> & {
	thinking?: GoogleInteractionsOptions["thinking"] | GoogleOptions["thinking"];
};
export type WireText = { type: "text"; text: string };
export type WireImage = { type: "image"; mime_type: string; data: string };
export type Subcontent = WireText | WireImage;
export type WireFunctionTool = { type: "function"; name: string; description: string; parameters: unknown };
type WireToolSearchTool = { type: "tool_search"; execution: "client"; name: string; description: string; parameters: unknown };
export type WireTool = WireFunctionTool | WireToolSearchTool;
type WireToolRef = { type: "function"; name: string };
export type FunctionResultItem = Subcontent | WireFunctionTool;
export type Step =
	| { type: "system_input"; content?: WireText[]; added_tools?: WireFunctionTool[]; removed_tools?: WireToolRef[] }
	| { type: "user_input"; content: Subcontent[] }
	| { type: "model_output"; content: WireText[] }
	| { type: "thought"; signature: string; summary?: WireText[] }
	| { type: "function_call"; id: string; name: string; arguments: ToolCall["arguments"] }
	| { type: "function_result"; call_id: string; name: string; is_error?: true; result: FunctionResultItem[] };

export function cleanText(text: string): string {
	return text.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "");
}

export function wireText(text: string): WireText {
	return { type: "text", text: cleanText(text) };
}

export function subcontent(blocks: (TextContent | ImageContent)[], vision: boolean, placeholder: string): Subcontent[] {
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

const VERSIONLESS_GEMINI_3_PLUS = /^gemini-(?:helium|(?:pro|flash(?:-lite)?)-latest)(?:$|[^a-z0-9])/i;

export function geminiMajorVersion(model: ChatModel): number | undefined {
	const version = /gemini(?:-live)?-(\d+)/i.exec(model.id);
	return version ? Number(version[1]) : undefined;
}

export function isGemini3OrLater(model: ChatModel): boolean {
	const compat = model.compat as { requiresToolCallId?: boolean } | undefined;
	if (compat?.requiresToolCallId !== undefined) return compat.requiresToolCallId;
	return (geminiMajorVersion(model) ?? 0) >= 3 || VERSIONLESS_GEMINI_3_PLUS.test(normalizedModelKey(model.id));
}

const CLIENT_TOOL_SEARCH_MODELS = new Set([
	"gemini-4-carbon",
	"gemini-4-neon",
	"gemini-4-hydrogen",
	"gemini-4-argon",
	"gemini-3.8-flash",
	"gemini-3.6-flash",
]);
const SYSTEM_INPUT_MODELS = new Set([
	"gemini-4-carbon",
	"gemini-4-neon",
	"gemini-4-hydrogen",
]);
export const isAgentModel = (modelId: string) => /^deep-research-|^antigravity-/i.test(modelId);
export const normalizedModelKey = (modelId: string) => modelId.trim().replace(/^models\//i, "").toLowerCase();
export const supportsClientToolSearch = (model: ChatModel) => !isAgentModel(model.id) && CLIENT_TOOL_SEARCH_MODELS.has(normalizedModelKey(model.id));
export const supportsSystemInput = (model: ChatModel) => !isAgentModel(model.id) && SYSTEM_INPUT_MODELS.has(normalizedModelKey(model.id));


export interface FeatureCaps {
	clientToolSearch: boolean;
	systemInput: boolean;
}

export interface PlannedTranscript {
	baselineInstruction: string;
	baselineTools: WireTool[];
	effectiveTools: Tool[];
	effectiveValidated: boolean;
	fullSteps: Step[];
	usedClientToolSearch: boolean;
	usedSystemInput: boolean;
	usesIncrementalTools: boolean;
}


export interface TokenUsage {
	total_input_tokens?: number;
	total_cached_tokens?: number;
	total_output_tokens?: number;
	total_thought_tokens?: number;
	total_tokens?: number;
}


export interface Snapshot {
	type: string;
	id?: string;
	call_id?: string;
	name?: string;
	arguments?: unknown;
	signature?: string;
	summary?: Subcontent[];
	content?: Subcontent[];
	is_error?: boolean;
	result?: unknown;
	added_tools?: unknown[];
	removed_tools?: unknown[];
}

export interface HydrationSummary {
	recoveredArguments: number;
	recoveredCalls: number;
	recoveredSignatures: number;
	recoveredText: number;
}

interface WireError {
	message?: string;
	code?: string | number;
}

export interface StreamEvent {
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

export function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (isRecord(value)) {
		return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
	}
	return JSON.stringify(value);
}


export interface PersistedGoogleInteraction {
	v: 1;
	interactionId: string;
	prefixStepCount: number;
	prefixHash: string;
	toolsHash: string;
	toolsStable: boolean;
	statefulTools: boolean;
	originHash: string;
	responseFingerprint: string;
	messageEntryId?: string;
}

export interface Continuation {
	interactionId: string;
	prefixStepCount: number;
	prefixHash: string;
	toolsHash: string;
	toolsStable: boolean;
	statefulTools: boolean;
}
// `loan` is the link this slot's turn claimed; an older failed turn must not displace it.
export interface SessionState { previous?: Continuation; loan?: Continuation }
export interface PendingPersist { epoch: string; entry: PersistedGoogleInteraction }
export interface DisabledFeatures { clientToolSearch?: boolean; systemInput?: boolean }

export function stepText(parts?: Subcontent[]): string {
	return (parts ?? []).filter((part): part is WireText => part.type === "text").map(part => part.text).join("");
}
