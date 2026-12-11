import { createHash, type Hash } from "node:crypto";
import {
	registerSessionResourceCleanup, type AssistantMessage, type Message, type StreamOptions,
} from "@earendil-works/pi-ai";
import { recordResponseOrigin, responseFingerprint, responseOrigins } from "./transcript.ts";
import {
	GOOGLE_INTERACTION_ENTRY_TYPE, GOOGLE_INTERACTIONS_API, isRecord, normalizedModelKey,
	type ChatModel, type Continuation, type DisabledFeatures, type PendingPersist,
	type PersistedGoogleInteraction, type RequestOptions, type SessionState, type Step, type WireTool,
} from "./types.ts";


const MAX_CONTINUATION_ENTRIES = 10_000;
export const sessions = new Map<string, SessionState | "off">();
const pendingPersist = new Map<string, PendingPersist>();
const disabledFeatures = new Map<string, DisabledFeatures>();
// Bumped by cleanup and branch switches so turns that began earlier cannot publish or hand links back afterwards.
let globalEpoch = 0;
let nextSessionEpoch = 0;
const sessionEpochs = new Map<string, number>();
export const epochOf = (sessionId: string) => `${globalEpoch}:${sessionEpochs.get(sessionId) ?? 0}`;

function bumpSessionEpoch(sessionId: string): string {
	sessionEpochs.delete(sessionId);
	sessionEpochs.set(sessionId, ++nextSessionEpoch);
	if (sessionEpochs.size > MAX_CONTINUATION_ENTRIES) sessionEpochs.delete(sessionEpochs.keys().next().value!);
	const prefix = `${sessionId}\0`;
	for (const key of pendingPersist.keys()) {
		if (key.startsWith(prefix)) pendingPersist.delete(key);
	}
	return epochOf(sessionId);
}

export function clearGoogleInteractionState(sessionId?: string): void {
	if (sessionId === undefined) {
		globalEpoch++;
		sessions.clear();
		sessionEpochs.clear();
		responseOrigins.clear();
		pendingPersist.clear();
		disabledFeatures.clear();
		return;
	}
	sessions.delete(sessionId);
	bumpSessionEpoch(sessionId);
}

const SHA256_HEX = /^[0-9a-f]{64}$/;
const SAFE_INTERACTION_ID = /^[^\s/\\?#%]{1,256}$/;

function isValidPersistedGoogleInteraction(value: unknown): value is PersistedGoogleInteraction {
	if (!isRecord(value) || value.v !== 1) return false;
	if (typeof value.interactionId !== "string" || !SAFE_INTERACTION_ID.test(value.interactionId)
		|| value.interactionId === "." || value.interactionId === "..") return false;
	if (typeof value.prefixStepCount !== "number" || !Number.isSafeInteger(value.prefixStepCount) || value.prefixStepCount <= 0) return false;
	if (typeof value.prefixHash !== "string" || !SHA256_HEX.test(value.prefixHash)) return false;
	if (typeof value.toolsHash !== "string" || !SHA256_HEX.test(value.toolsHash)) return false;
	if (typeof value.originHash !== "string" || !SHA256_HEX.test(value.originHash)) return false;
	if (typeof value.responseFingerprint !== "string" || !SHA256_HEX.test(value.responseFingerprint)) return false;
	if (typeof value.toolsStable !== "boolean" || typeof value.statefulTools !== "boolean") return false;
	if (value.messageEntryId !== undefined && (typeof value.messageEntryId !== "string" || !value.messageEntryId)) return false;
	return true;
}

export function recordPendingPersist(sessionId: string, epoch: string, entry: PersistedGoogleInteraction): void {
	const key = `${sessionId}\0${entry.interactionId}`;
	pendingPersist.delete(key);
	pendingPersist.set(key, { epoch, entry });
	if (pendingPersist.size > MAX_CONTINUATION_ENTRIES) pendingPersist.delete(pendingPersist.keys().next().value!);
}

export function takePublishedGoogleInteraction(sessionId: string, message: AssistantMessage, messageEntryId?: string): PersistedGoogleInteraction | undefined {
	if (!sessionId || message.api !== GOOGLE_INTERACTIONS_API || !message.responseId) return undefined;
	const key = `${sessionId}\0${message.responseId}`;
	const pending = pendingPersist.get(key);
	if (!pending) return undefined;
	pendingPersist.delete(key);
	if (pending.epoch !== epochOf(sessionId)) return undefined;
	if (pending.entry.responseFingerprint !== responseFingerprint(message)) return undefined;
	return messageEntryId ? { ...pending.entry, messageEntryId } : pending.entry;
}

export function restoreGoogleInteractionHistory(sessionId: string, branchEntries: readonly unknown[], projectedMessages: readonly unknown[],
	options: { force?: boolean; sessionEntries?: readonly unknown[] } = {}): void {
	if (!sessionId) return;
	const force = options.force === true;
	const existing = sessions.get(sessionId);
	// Never re-enable continuation on a session whose endpoint already rejected continuation fields.
	if (!force && existing !== undefined) return;

	// Build an index of projected Google Interactions assistant messages on this branch.
	const projectedFingerprints = new Map<string, Set<string>>();
	for (const raw of projectedMessages) {
		if (!isRecord(raw) || raw.role !== "assistant" || raw.api !== GOOGLE_INTERACTIONS_API || raw.provider === "google-ai-ultra" || typeof raw.responseId !== "string" || !raw.responseId) continue;
		const fp = responseFingerprint(raw as unknown as AssistantMessage);
		const ids = projectedFingerprints.get(raw.responseId) ?? new Set<string>();
		ids.add(fp);
		projectedFingerprints.set(raw.responseId, ids);
	}

	const branchEntryIds = new Set<string>();
	let compactionStartIdx = 0;
	for (let i = 0; i < branchEntries.length; i++) {
		const entry = branchEntries[i];
		if (!isRecord(entry)) continue;
		if (typeof entry.id === "string" && entry.id) branchEntryIds.add(entry.id);
		if (entry.type === "compaction") compactionStartIdx = i + 1;
	}

	const isMatchedAnchor = (data: PersistedGoogleInteraction): boolean => {
		if (data.messageEntryId !== undefined && branchEntryIds.size > 0 && !branchEntryIds.has(data.messageEntryId)) return false;
		return Boolean(projectedFingerprints.get(data.interactionId)?.has(data.responseFingerprint));
	};

	// Index all valid anchors in the session file (including anchors recorded on sibling branches
	// after forking off an assistant node, or after toolResults when /tree selects an assistant or
	// intermediate toolResult). Every matched anchor restores originHash for its projected assistant.
	const anchorsByMessageId = new Map<string, PersistedGoogleInteraction>();
	const anchorsByResponseKey = new Map<string, PersistedGoogleInteraction>();
	const scanEntries = options.sessionEntries ?? branchEntries;
	const seenEntries = new Set<unknown>();
	const indexAnchor = (entry: unknown) => {
		if (seenEntries.has(entry)) return;
		seenEntries.add(entry);
		if (!isRecord(entry) || entry.type !== "custom" || entry.customType !== GOOGLE_INTERACTION_ENTRY_TYPE) return;
		if (!isValidPersistedGoogleInteraction(entry.data)) return;
		const data = entry.data;
		if (!isMatchedAnchor(data)) return;
		recordResponseOrigin(data.responseFingerprint, data.originHash);
		if (data.messageEntryId !== undefined) anchorsByMessageId.set(data.messageEntryId, data);
		anchorsByResponseKey.set(`${data.interactionId}\0${data.responseFingerprint}`, data);
	};
	for (const entry of scanEntries) indexAnchor(entry);
	for (const entry of branchEntries) indexAnchor(entry);

	// Select the newest eligible continuation anchor strictly after the latest compaction boundary,
	// matching both inline custom entries on the branch and anchors bound to post-compaction assistant
	// entries on the active branch (so /tree on an assistant, intermediate toolResult, or forked branch
	// still reuses that assistant's verified server-side interaction).
	let latest: PersistedGoogleInteraction | undefined;
	for (let i = compactionStartIdx; i < branchEntries.length; i++) {
		const entry = branchEntries[i];
		if (!isRecord(entry)) continue;
		if (entry.type === "custom" && entry.customType === GOOGLE_INTERACTION_ENTRY_TYPE && isValidPersistedGoogleInteraction(entry.data)) {
			if (isMatchedAnchor(entry.data)) latest = entry.data;
			continue;
		}
		if (entry.type === "message" && isRecord(entry.message) && entry.message.role === "assistant"
			&& entry.message.provider !== "google-ai-ultra"
			&& entry.message.api === GOOGLE_INTERACTIONS_API && typeof entry.message.responseId === "string" && entry.message.responseId) {
			const fp = responseFingerprint(entry.message as unknown as AssistantMessage);
			if (!projectedFingerprints.get(entry.message.responseId)?.has(fp)) continue;
			const byId = typeof entry.id === "string" && entry.id ? anchorsByMessageId.get(entry.id) : undefined;
			const matched = byId && byId.interactionId === entry.message.responseId && byId.responseFingerprint === fp
				? byId
				: anchorsByResponseKey.get(`${entry.message.responseId}\0${fp}`);
			if (matched) latest = matched;
		}
	}

	if (existing === "off") {
		if (force) bumpSessionEpoch(sessionId);
		return;
	}
	if (force) {
		bumpSessionEpoch(sessionId);
		if (latest) {
			sessions.delete(sessionId);
			sessions.set(sessionId, { previous: {
				interactionId: latest.interactionId,
				prefixStepCount: latest.prefixStepCount,
				prefixHash: latest.prefixHash,
				toolsHash: latest.toolsHash,
				toolsStable: latest.toolsStable,
				statefulTools: latest.statefulTools,
			} });
			if (sessions.size > MAX_CONTINUATION_ENTRIES) sessions.delete(sessions.keys().next().value!);
		} else {
			sessions.delete(sessionId);
		}
	} else if (latest) {
		sessions.set(sessionId, { previous: {
			interactionId: latest.interactionId,
			prefixStepCount: latest.prefixStepCount,
			prefixHash: latest.prefixHash,
			toolsHash: latest.toolsHash,
			toolsStable: latest.toolsStable,
			statefulTools: latest.statefulTools,
		} });
		if (sessions.size > MAX_CONTINUATION_ENTRIES) sessions.delete(sessions.keys().next().value!);
	}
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

export function originDigest(url: URL, headers: Headers): string {
	return createHash("sha256").update(JSON.stringify([url.href, headerIdentity(headers)])).digest("hex");
}

function featureScopeKey(model: ChatModel, origin: string): string {
	return `${model.provider}\0${model.api}\0${origin}\0${normalizedModelKey(model.id)}`;
}

export function getDisabledFeatures(model: ChatModel, origin: string): DisabledFeatures | undefined {
	return disabledFeatures.get(featureScopeKey(model, origin));
}

export function markFeatureDisabled(model: ChatModel, origin: string, feature: "clientToolSearch" | "systemInput"): void {
	const key = featureScopeKey(model, origin);
	const current = disabledFeatures.get(key) ?? {};
	disabledFeatures.delete(key);
	disabledFeatures.set(key, { ...current, [feature]: true });
	if (disabledFeatures.size > MAX_CONTINUATION_ENTRIES) disabledFeatures.delete(disabledFeatures.keys().next().value!);
}

export function hashWireTools(tools: readonly WireTool[]): string {
	return createHash("sha256").update(JSON.stringify(tools)).digest("hex");
}

function createPrefixHasher(model: ChatModel, url: URL, headers: Headers): Hash {
	const hash = createHash("sha256");
	const header = JSON.stringify([model.provider, url.href, model.api, headerIdentity(headers)]);
	hash.update(`v2:${header.length}:${header}\n`);
	return hash;
}

export function feedStep(hash: Hash, step: Step): void {
	const encoded = JSON.stringify(step);
	hash.update(`${encoded.length}:${encoded}\n`);
}

export function buildStepHash(model: ChatModel, url: URL, headers: Headers, steps: readonly Step[], splitAt?: number): { full: Hash; prefixDigest?: string } {
	const hash = createPrefixHasher(model, url, headers);
	let prefixDigest: string | undefined;
	for (let i = 0; i < steps.length; i++) {
		if (splitAt !== undefined && i === splitAt) prefixDigest = hash.copy().digest("hex");
		feedStep(hash, steps[i]);
	}
	if (splitAt !== undefined && splitAt === steps.length) prefixDigest = hash.copy().digest("hex");
	return { full: hash, prefixDigest };
}

export function beginContinuation(model: ChatModel, url: URL, headers: Headers, steps: readonly Step[], toolsHash: string,
	usesIncrementalTools: boolean, options: RequestOptions) {
	const id = options.sessionId;
	if (!id || options.cacheRetention === "none" || options.disableContinuation || options.store === false) {
		return { session: undefined, previous: undefined, hasher: createPrefixHasher(model, url, headers) };
	}
	const saved = sessions.get(id);
	if (saved === "off") {
		return { session: undefined, previous: undefined, hasher: createPrefixHasher(model, url, headers) };
	}
	const candidate = saved?.previous;
	const checkToolsContract = Boolean(candidate && (candidate.statefulTools || usesIncrementalTools));
	const toolsCompatible = !checkToolsContract || (candidate!.toolsStable && candidate!.toolsHash === toolsHash);
	const splitAt = candidate && toolsCompatible && steps.length > candidate.prefixStepCount ? candidate.prefixStepCount : undefined;
	const { full: hasher, prefixDigest } = buildStepHash(model, url, headers, steps, splitAt);
	const previous = splitAt !== undefined && prefixDigest === candidate!.prefixHash ? candidate : undefined;
	// Claim a matching ID synchronously. Check the slot's identity before publishing
	// so overlapping requests and requests finishing after cleanup cannot revive it.
	const slot: SessionState = previous ? { loan: previous } : { previous: candidate };
	sessions.delete(id);
	sessions.set(id, slot);
	if (sessions.size > MAX_CONTINUATION_ENTRIES) sessions.delete(sessions.keys().next().value!);
	return { session: { id, slot, previous }, previous, hasher };
}
