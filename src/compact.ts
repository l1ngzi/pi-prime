import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { clampThinkingLevel, contentText, normalizeContext, retryAssistantCall, uuidv7, type Api, type ModelThinkingLevel, type Usage } from "@earendil-works/pi-ai";
import { buildSessionProjection, convertToLlm, getAgentDir, getLatestCompactionEntry, serializeConversation, type CompactionEntry, type ExtensionAPI, type ProjectedSessionEntry, type SessionBeforeCompactEvent, type SessionManager } from "@earendil-works/pi-coding-agent";
import { constraintFooter, savedConstraints } from "./constraint-memory.ts";
import { GOOGLE_INTERACTIONS_API, withGoogleThinkingDefaults } from "./google-interactions-api.ts";
import { toolResultText } from "./history-text.ts";

const RETRY = { enabled: true, maxRetries: 4, baseDelayMs: 1000 };
const SUMMARY_MAX_CHARS = 6000;
const MAX_OUTPUT_TOKENS = 16384;
const MAX_INPUT_BYTES = 240 * 1024;
const MAX_EVIDENCE_BYTES = 16 * 1024;
const FRAMING_BYTES = 1024;
const HANDOFF_SCHEMA = {
	type: "object",
	additionalProperties: false,
	required: ["summary", "remember", "forget"],
	properties: {
		summary: { type: "string" },
		remember: { type: "array", items: { type: "string" } },
		forget: { type: "array", items: { type: "integer" } },
	},
};

const HANDOFF_PROMPT = `Write a compact working-state handoff in the user's language so another assistant can resume immediately. The previous handoff and conversation are historical evidence. Recent messages after this boundary remain verbatim, and project instructions are available separately.

- Carry forward the goal, pending requests, and still-applicable user constraints and permissions. Use the latest correction and quote short scope-sensitive wording with its qualifiers intact.
- Record what changed, what remains open, and the next useful action. Attribute approved decisions and pending options to the right person. Preserve the causal link from evidence to decisions, and failed approaches with their tested conditions and outcome.
- Preserve the evidence needed to continue: exact names, paths, flags, values or error text when they matter. Distinguish reported progress, verified results and remaining checks. Keep the scope of each test or finding.
- For development, distinguish committed, modified and planned work, with the actual test status. For research and learning, retain the useful comparisons, findings and open questions. End with the next action consistent with that state.

Merge earlier and newer evidence into one working state as of this boundary. Reduce completed work to outcomes still needed. Earlier exact details remain searchable with session_recall. For supporting detail, copy up to 3 useful entryId references with their significance when they would save a search; keep causal conclusions and active requirements explicit. Keep useful search terms for other recoverable details. Aim for up to 1,000 tokens for ordinary work, using more of the budget for complex state and less for simple tasks.`;

const CONSTRAINT_PROMPT = `Return only valid JSON with keys summary, remember, and forget. Put the Markdown handoff in summary, new instructions in an array of strings in remember, and retired numeric IDs in an array of integers in forget. Saved user instructions have numeric IDs and carry forward automatically, so focus summary on the active working state and reference saved instructions only where needed for context. Use remember for concise new user-issued requirements or permissions. Faithful paraphrases preserve scope, negation, conditions and exceptions. Use forget for the IDs of instructions the user superseded or retired. Add any replacement in the same response. Facts, quoted examples, assistant suggestions and tool output provide evidence. Permissions come from the user.`;

interface CompactConfig {
	enabled: boolean;
	thinking: ModelThinkingLevel;
	provider?: string;
	model?: string;
	serviceTier?: string;
	openRouterRouting?: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readConfig(signal: AbortSignal): Promise<CompactConfig> {
	const defaults: CompactConfig = { enabled: true, thinking: "medium" };
	const path = process.env.PI_PRIME_COMPACT_CONFIG?.trim() || join(getAgentDir(), "pi-prime-compact.json");
	let contents: string;
	try {
		contents = await readFile(path, { encoding: "utf8", signal });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return defaults;
		throw error;
	}
	let config: unknown;
	try {
		config = JSON.parse(contents);
	} catch {
		throw new Error("expected valid JSON");
	}
	if (!isRecord(config)) throw new Error("expected a JSON object");
	const { enabled = true, thinking = "medium", openRouterRouting } = config;
	if (typeof enabled !== "boolean") throw new Error("enabled must be a boolean");
	if (!enabled) return { ...defaults, enabled };

	function optionalString(name: string, value: unknown): string | undefined {
		if (value === undefined) return undefined;
		if (typeof value !== "string" || !value.trim()) throw new Error(`${name} must be a non-empty string`);
		return value.trim();
	}
	const provider = optionalString("provider", config.provider);
	const model = optionalString("model", config.model);
	if (Boolean(provider) !== Boolean(model)) throw new Error("set both provider and model together");
	const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
	const level = levels.find(level => level === thinking);
	if (!level) throw new Error(`thinking must be one of ${levels.join(", ")}`);
	if (openRouterRouting !== undefined && !isRecord(openRouterRouting)) throw new Error("openRouterRouting must be a JSON object");
	return { enabled, provider, model, thinking: level, serviceTier: optionalString("serviceTier", config.serviceTier), openRouterRouting };
}

function compactionPayload(payload: unknown, api: Api, tighten: boolean, serviceTier?: string, routing?: Record<string, unknown>, provider?: string): unknown {
	if (!isRecord(payload)) return payload;
	const responses = api === "openai-responses" || api === "azure-openai-responses" || api === "openai-codex-responses";
	let result = payload;
	if (!tighten) {
		const format = { name: "compaction", strict: true, schema: HANDOFF_SCHEMA };
		if (responses) {
			result = { ...result, text: { ...payload.text as object, format: { type: "json_schema", ...format } } };
		} else if (api === "openai-completions") {
			result = { ...result, response_format: { type: "json_schema", json_schema: format } };
		} else if (api === "google-interactions") {
			result = { ...result, response_format: { type: "text", mime_type: "application/json", schema: HANDOFF_SCHEMA } };
		} else if (api === "google-generative-ai" || api === "google-vertex") {
			result = { ...result, config: { ...payload.config as object, responseMimeType: "application/json", responseJsonSchema: HANDOFF_SCHEMA } };
		}
	}
	const supportsServiceTier = responses || api === "openai-completions" || (api === "google-interactions" && provider !== "google-ai-ultra");
	if (serviceTier && supportsServiceTier && payload.service_tier === undefined) {
		result = { ...result, service_tier: serviceTier };
	}
	return routing ? { ...result, provider: { ...routing } } : result;
}

function parseDraft(text: string): { summary: string; remember: string[]; forget: number[] } {
	const fenced = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
	let draft: unknown;
	try {
		draft = JSON.parse(fenced ? fenced[1] : text);
	} catch {
		throw new Error("Compaction draft is not valid JSON");
	}
	if (!isRecord(draft) || typeof draft.summary !== "string" || !draft.summary.trim()) {
		throw new Error("Compaction draft requires a non-empty summary");
	}
	const { summary, remember, forget } = draft;
	if (!Array.isArray(remember) || !remember.every(item => typeof item === "string")) {
		throw new Error("Compaction draft requires remember to be an array of strings");
	}
	if (!Array.isArray(forget) || !forget.every(Number.isInteger)) {
		throw new Error("Compaction draft requires forget to be an array of integers");
	}
	if (Object.keys(draft).some(key => !Object.hasOwn(HANDOFF_SCHEMA.properties, key))) {
		throw new Error("Compaction draft must contain only summary, remember, and forget");
	}
	return { summary: summary.trim(), remember, forget };
}

function carryPreviousFiles(event: SessionBeforeCompactEvent, previous: CompactionEntry | null): void {
	// Pi skips file lists from hook-produced summaries on subsequent compactions.
	// Keep cumulative tracking in details, including when Pi handles a fallback.
	if (!previous?.fromHook || !isRecord(previous.details)) return;
	const { readFiles, modifiedFiles } = previous.details;
	if (Array.isArray(readFiles)) {
		for (const path of readFiles) if (typeof path === "string") event.preparation.fileOps.read.add(path);
	}
	if (Array.isArray(modifiedFiles)) {
		for (const path of modifiedFiles) if (typeof path === "string") event.preparation.fileOps.edited.add(path);
	}
}

type HistoryMessage = SessionBeforeCompactEvent["preparation"]["messagesToSummarize"][number];
type HistoryRow = { message: HistoryMessage; entryId?: string };

function projectedRows(entries: ProjectedSessionEntry[]): HistoryRow[] {
	return entries.flatMap(({ sourceEntry, messages }) => sourceEntry.type === "compaction" ? []
		: messages.filter((message) => message.role !== "system").map((message) => ({
			message, entryId: sourceEntry.id,
		})));
}

type SourcePart = string | { text: string; prose?: HistoryMessage["role"] };

function excerpt(text: string, limit: number): string {
	if (Buffer.byteLength(text) <= limit) return text;
	const marker = "\n[... omitted. Use session_recall for full content. ...]\n";
	if (limit < marker.length + 2) return limit >= 3 ? "..." : "";
	const headBytes = Math.floor((limit - marker.length) / 2);
	const tailBytes = limit - marker.length - headBytes;
	// Encode only the ends of a long output, cutting at UTF-8 character boundaries.
	const head = Buffer.from(text.slice(0, headBytes + 1));
	const tail = Buffer.from(text.slice(-tailBytes - 1));
	let end = headBytes, start = tail.length - tailBytes;
	while ((head[end] & 0xc0) === 0x80) end--;
	while ((tail[start] & 0xc0) === 0x80) start++;
	return head.toString("utf8", 0, end) + marker + tail.toString("utf8", start);
}

function packSource(parts: SourcePart[], available: number): string {
	for (const part of parts) if (typeof part === "string") available -= Buffer.byteLength(part);
	if (available < 0) throw new Error("Handoff, instructions and framing exceed the compaction input budget");
	const blocks = parts.filter(part => typeof part !== "string").map(part => ({ part, bytes: Buffer.byteLength(part.text) }));
	const tools = blocks.filter(({ part }) => !part.prose);
	const prose = blocks.filter(({ part }) => part.prose);
	let remaining = available - prose.reduce((sum, block) => sum + block.bytes, 0);
	if (remaining < 0) {
		// Excerpt older prose first, keeping ordinary user corrections and recent turns
		// verbatim when possible. Short receipts still get first use of the shared budget.
		const share = Math.min(MAX_EVIDENCE_BYTES, Math.floor(available / blocks.length));
		let reserved = tools.reduce((sum, block) => sum + Math.min(block.bytes, share), 0);
		const shortUser = (block: typeof prose[number]) => block.part.prose === "user" && block.bytes <= MAX_EVIDENCE_BYTES;
		prose.sort((a, b) => Number(shortUser(a)) - Number(shortUser(b)));
		for (const block of prose) {
			if (block.bytes <= share) continue;
			tools.push(block);
			remaining += block.bytes;
			reserved += share;
			if (remaining >= reserved) break;
		}
	}
	// Fill short receipts first, then divide what remains among the larger ones.
	tools.sort((a, b) => a.bytes - b.bytes);
	for (const [index, { part, bytes }] of tools.entries()) {
		const limit = Math.min(bytes, Math.floor(remaining / (tools.length - index)));
		if (bytes > limit) part.text = excerpt(part.text, limit);
		remaining -= limit;
	}
	return parts.map(part => typeof part === "string" ? part : part.text).join("");
}

function historyParts(rows: HistoryRow[]): SourcePart[] {
	const parts: SourcePart[] = [];
	for (const { message, entryId } of rows) {
		const body: SourcePart[] = [];
		const evidence = (text: string) => body.push({ text: excerpt(text, MAX_EVIDENCE_BYTES) }, "\n");
		for (const item of convertToLlm([message])) {
			if (item.role === "toolResult") {
				evidence("[Tool result]: " + toolResultText(item));
			} else if (message.role === "bashExecution") {
				evidence(serializeConversation([item]).replace(/^\[User\]:/, "[Bash execution]:"));
			} else if (item.role === "assistant") {
				const prose = serializeConversation([{ ...item, content: item.content.filter(block => block.type !== "toolCall") }]);
				if (prose) body.push({ text: prose, prose: message.role }, "\n");
				for (const block of item.content) if (block.type === "toolCall") evidence(serializeConversation([{ ...item, content: [block] }]));
			} else {
				const text = serializeConversation([item]);
				if (text) body.push({ text: message.role === "custom" ? text.replace(/^\[User\]:/, "[Custom]:") : text, prose: message.role }, "\n");
			}
		}
		if (!body.length) continue;
		if (entryId) parts.push(`[entryId=${entryId}]\n`);
		for (const part of body) parts.push(part);
		parts.push("\n");
	}
	return parts;
}

type FileTargets = { read: Set<string>; modified: Set<string> };

function trackTargets(message: HistoryMessage, targets: FileTargets): void {
	const calls = message.role === "toolResult" ? message.nestedCalls?.calls
		: message.role === "assistant" ? message.content.filter(block => block.type === "toolCall") : undefined;
	for (const call of calls ?? []) {
		const path = call.arguments?.path;
		if (typeof path !== "string" || !path) continue;
		if (call.name === "read") targets.read.add(path);
		if (call.name === "edit" || call.name === "write") targets.modified.add(path);
	}
}

function handoffHistory(event: SessionBeforeCompactEvent) {
	const { messagesToSummarize, turnPrefixMessages } = event.preparation;
	const entries = buildSessionProjection(event.branchEntries).entries;
	const cut = entries.findIndex(({ sourceEntry }) => sourceEntry.id === event.preparation.firstKeptEntryId);
	const before = cut < 0 ? [] : projectedRows(entries.slice(0, cut));
	const edited = new Set(event.branchEntries.flatMap(entry => entry.type === "context_edit" ? [entry.targetId] : []));
	const visible: FileTargets = { read: new Set(), modified: new Set() };
	const redacted: FileTargets = { read: new Set(), modified: new Set() };
	const byTime = new Map<number, HistoryRow[]>();
	for (const row of before) {
		const peers = byTime.get(row.message.timestamp);
		if (peers) peers.push(row);
		else byTime.set(row.message.timestamp, [row]);
	}
	const annotate = (messages: HistoryMessage[]): HistoryRow[] => messages.map(message => {
		const peers = byTime.get(message.timestamp) ?? [];
		const identical = peers.filter(row => row.message === message);
		const matches = identical.length ? identical : peers.filter(row => isDeepStrictEqual(row.message, message));
		// Pi can leave nestedCalls on a replaced tool receipt in the projection.
		if (message.role === "toolResult" && message.nestedCalls && matches.some(row => row.entryId && edited.has(row.entryId))) {
			trackTargets(message, redacted);
			message = { ...message };
			delete message.nestedCalls;
		} else {
			trackTargets(message, visible);
		}
		return { message, entryId: matches.length === 1 ? matches[0].entryId : undefined };
	});
	return { history: annotate(messagesToSummarize), turnPrefix: annotate(turnPrefixMessages), visible, redacted };
}

function handoffSource(
	event: SessionBeforeCompactEvent,
	rows: ReturnType<typeof handoffHistory>,
	saved: readonly string[],
): SourcePart[] {
	let previous = event.preparation.previousSummary?.replace(/^<(read-files|modified-files|compaction-source)>\r?\n[\s\S]*?^<\/\1>[ \t]*\r?$/gm, "").trimEnd();
	// Remove only the footer we can regenerate from this checkpoint's saved instructions.
	const footer = constraintFooter(saved);
	if (footer && previous?.endsWith(footer)) previous = previous.slice(0, -footer.length);
	return [
		previous ? `<previous-handoff>\n${previous}\n</previous-handoff>\n\n` : "",
		saved.length ? `<saved-user-instructions>\n${JSON.stringify(saved.map((text, i) => ({ id: i + 1, text })))}\n</saved-user-instructions>\n\n` : "",
		"<conversation>\n", ...historyParts(rows.history),
		...(rows.turnPrefix.length ? ["\n<active-turn-prefix>\nThis turn continues in the retained messages immediately after the compaction boundary. Describe progress as of this boundary.\n",
			...historyParts(rows.turnPrefix), "</active-turn-prefix>\n"] : []),
		"</conversation>",
		event.customInstructions ? `\n\nAdditional compaction instructions:\n${event.customInstructions}` : "",
	];
}

function addUsage(total: Usage | undefined, usage: Usage): Usage {
	if (!total) return { ...usage, cost: { ...usage.cost } };
	for (const key of ["input", "output", "cacheRead", "cacheWrite", "cacheWrite1h", "reasoning", "imageOutput", "totalTokens"] as const) {
		if (usage[key] !== undefined) total[key] = (total[key] ?? 0) + usage[key];
	}
	for (const key of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) {
		total.cost[key] += usage.cost[key];
	}
	if (total.cost.totalFromProvider !== undefined || usage.cost.totalFromProvider !== undefined) {
		total.cost.totalFromProvider = total.cost.totalFromProvider === true && usage.cost.totalFromProvider === true;
	}
	return total;
}

function sourcePointer(modified: Set<string>, recent: Set<string>): string {
	const anchors: string[] = [];
	let chars = 0;
	// A native checkpoint can seed fileOps with older paths ahead of this turn's calls.
	for (const path of new Set([...recent, ...modified])) {
		if (!modified.has(path)) continue;
		const quoted = JSON.stringify(path);
		if (anchors.length === 12) break;
		if (chars + quoted.length + 2 > 600) continue;
		anchors.push(quoted);
		chars += quoted.length + 2;
	}
	const omitted = modified.size - anchors.length;
	const remainder = omitted ? `${anchors.length ? " and " : ""}${omitted} more` : "";
	const targets = modified.size ? `\nHistorical edit/write targets (check current state): ${anchors.join(", ")}${remainder}.` : "";
	return `\n\n<compaction-source>
Use session_recall with entryId for cited evidence, or query to find earlier details. Use offset to page through long entries.${targets}
</compaction-source>`;
}

export default function compact(pi: ExtensionAPI): void {
	pi.on("session_before_compact", async (event, ctx) => {
		const { signal, preparation, branchEntries } = event;
		if (signal.aborted) return { cancel: true };
		const notify = (message: string) => {
			if (ctx.hasUI) ctx.ui.notify(message, "warning");
			else console.warn(`[compact] ${message}`);
		};
		const cancelled = (error: unknown) => signal.aborted || (error instanceof Error && error.name === "AbortError");
		const { fileOps, firstKeptEntryId, tokensBefore } = preparation;
		const recentTargets = [...fileOps.edited, ...fileOps.written];
		const checkpoint = getLatestCompactionEntry(branchEntries);
		carryPreviousFiles(event, checkpoint);

		let label = "pi-prime-compact.json";
		const fallback = (error: unknown) => {
			if (cancelled(error)) return { cancel: true };
			notify(`Compaction unavailable (${label}: ${error instanceof Error ? error.message : String(error)}); falling back to the active model.`);
		};
		let config: CompactConfig;
		let targetModel: typeof ctx.model;
		try {
			config = await readConfig(signal);
			signal.throwIfAborted();
			if (!config.enabled) return;
			if (config.provider && config.model) {
				label = `${config.provider}/${config.model}`;
				targetModel = ctx.modelRegistry.find(config.provider, config.model);
				if (!targetModel) throw new Error("model not found");
			} else {
				targetModel = ctx.model;
				if (!targetModel) return;
				label = `${targetModel.provider}/${targetModel.id}`;
			}
		} catch (error) {
			return fallback(error);
		}

		const routing = targetModel.provider === "openrouter" ? config.openRouterRouting : undefined;
		const requestModel = routing
			? { ...targetModel, compat: { ...targetModel.compat, openRouterRouting: { ...routing } } }
			: targetModel;
		let usage: Usage | undefined;
		let usageInCompaction = false;
		try {
			const rows = handoffHistory(event);
			// Pi derives fileOps before the extension sees the replaced receipts. Keep a path
			// only if the same operation also has visible evidence or an earlier checkpoint.
			const previousFiles = isRecord(checkpoint?.details) ? checkpoint.details : undefined;
			const removeRedacted = (paths: Set<string>, hidden: Set<string>, visible: Set<string>, previous: unknown) => {
				for (const path of hidden) {
					if (!visible.has(path) && !(Array.isArray(previous) && previous.includes(path))) paths.delete(path);
				}
			};
			removeRedacted(fileOps.read, rows.redacted.read, rows.visible.read, previousFiles?.readFiles);
			removeRedacted(fileOps.edited, rows.redacted.modified, rows.visible.modified, previousFiles?.modifiedFiles);
			removeRedacted(fileOps.written, rows.redacted.modified, rows.visible.modified, previousFiles?.modifiedFiles);
			const modified = new Set([...fileOps.edited, ...fileOps.written]);
			const historyPointer = pi.getAllTools().some(tool => tool.name === "session_recall" && tool.exposure !== "hidden")
				? sourcePointer(modified, new Set([...rows.visible.modified, ...recentTargets])) : "";
			const saved = savedConstraints(branchEntries);
			const availableChars = SUMMARY_MAX_CHARS - historyPointer.length;
			let summaryMaxChars = availableChars - constraintFooter(saved).length;

			const summarize = async (parts: SourcePart[], tighten = false): Promise<string> => {
				signal.throwIfAborted();
				const systemPrompt = `${HANDOFF_PROMPT}\nKeep the handoff within ${summaryMaxChars} characters.\n${tighten ? "Return only the rewritten handoff." : CONSTRAINT_PROMPT}`;
				const onPayload = (payload: unknown) => compactionPayload(payload, requestModel.api, tighten, config.serviceTier, routing, requestModel.provider);
				const wireBytes = Buffer.byteLength(JSON.stringify(onPayload({})));
				const source = packSource(parts, MAX_INPUT_BYTES - Buffer.byteLength(systemPrompt) - wireBytes - FRAMING_BYTES);
				const context = normalizeContext({ systemPrompt, messages: [{ role: "user", content: source, timestamp: Date.now() }] });
				const sessionId = uuidv7();
				const requested = tighten ? "low" : config.thinking;
				const thinkingModel = requestModel.api === GOOGLE_INTERACTIONS_API ? withGoogleThinkingDefaults(requestModel) : requestModel;
				const level = thinkingModel.reasoning && !(requestModel.api === GOOGLE_INTERACTIONS_API && requested === "off")
					? clampThinkingLevel(thinkingModel, requested) : "off";
				const response = await retryAssistantCall(
					async () => {
						const response = await ctx.modelRegistry.streamSimple(requestModel, context, {
							// SimpleStreamOptions represents disabled reasoning by omitting the option.
							...(level !== "off" && { reasoning: level }),
							...(config.serviceTier && requestModel.provider !== "google-ai-ultra" && { samplingParams: { service_tier: config.serviceTier } }),
							maxTokens: Math.min(MAX_OUTPUT_TOKENS, requestModel.maxTokens > 0 ? requestModel.maxTokens : MAX_OUTPUT_TOKENS),
							maxRetries: 0, // retryAssistantCall owns the retry budget for the whole draft.
							signal, cacheRetention: "none", sessionId, onPayload,
						}).result();
						usage = addUsage(usage, response.usage);
						signal.throwIfAborted();
						return response;
					},
					tighten ? { ...RETRY, enabled: false } : RETRY,
					signal,
					{ onRetryScheduled: (attempt, maxRetries, delayMs) => {
						if (!signal.aborted) notify(`Compaction retry ${attempt}/${maxRetries} in ${delayMs / 1000}s...`);
					} },
				);
				if (response.stopReason === "aborted") throw new DOMException("Compaction cancelled", "AbortError");
				if (response.stopReason !== "stop" || response.content.some(block => block.type === "toolCall")) {
					throw new Error(response.errorMessage || `Incomplete summary (${response.stopReason})`);
				}
				const text = contentText(response.content).trim();
				if (!text) throw new Error("Empty summary");
				return text;
			};

			const draft = parseDraft(await summarize(handoffSource(event, rows, saved)));
			const retired = new Set(draft.forget);
			const carried = saved.filter((_, i) => !retired.has(i + 1));
			const added = draft.remember.map(text => text.trim()).filter(Boolean);
			const constraints = [...new Set([...carried, ...added])];
			const footer = constraintFooter(constraints);
			summaryMaxChars = availableChars - footer.length;
			let summary = draft.summary;
			if (summary.length > Math.ceil(summaryMaxChars * 1.15)) {
				const targetChars = Math.max(1, Math.floor(summaryMaxChars * 0.9));
				try {
					const revised = await summarize([`<draft-handoff>\n${summary}\n</draft-handoff>

Rewrite this draft as a complete handoff within ${targetChars} characters. Condense low-priority history and recoverable detail first; preserve current requests, constraints, still-relevant questions and options, decision attribution, the scope of successful and failed findings, verification and next actions.
${event.customInstructions ? `Additional compaction instructions:\n${event.customInstructions}` : ""}`], true);
					if (revised.length <= summary.length) summary = revised;
				} catch (error) {
					if (cancelled(error)) throw error;
					// The first complete draft is still usable.
				}
			}
			signal.throwIfAborted();
			usageInCompaction = true;
			return { compaction: {
				summary: summary + footer + historyPointer, firstKeptEntryId, tokensBefore, usage,
				details: { constraints,
					readFiles: [...fileOps.read].filter(path => !modified.has(path)).sort(),
					modifiedFiles: [...modified].sort(),
				},
			} };
		} catch (error) {
			return fallback(error);
		} finally {
			if (!usageInCompaction && usage && (usage.totalTokens || usage.input || usage.output || usage.cacheRead || usage.cacheWrite || usage.cost.total)) {
				let recorded = false;
				let appendError: unknown;
				if (typeof pi.appendUsage === "function") {
					try {
						pi.appendUsage({ kind: "compaction", provider: requestModel.provider, model: requestModel.id, usage, note: "Compaction summary was not used" });
						recorded = true;
					} catch (err) { appendError = err; }
				}
				if (!recorded) {
					const ledger = ctx.sessionManager as typeof ctx.sessionManager & Partial<Pick<SessionManager, "appendUsage">>;
					if (typeof ledger.appendUsage === "function") {
						try {
							ledger.appendUsage("compaction", requestModel.provider, requestModel.id, usage, "Compaction summary was not used");
							recorded = true;
						} catch (err) { appendError ??= err; }
					}
				}
				if (!recorded && appendError) {
					console.warn(`[compact] Could not record unused compaction usage: ${appendError instanceof Error ? appendError.message : String(appendError)}`);
				}
			}
		}
	});
}
