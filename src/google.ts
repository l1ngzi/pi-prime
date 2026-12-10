import { getApiProvider, InMemoryCredentialStore, registerApiProvider, type AnyModel, type Api, type AssistantMessage, type Model } from "@earendil-works/pi-ai/compat";
import { ModelRuntime, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	GOOGLE_INTERACTION_ENTRY_TYPE, GOOGLE_INTERACTIONS_API, restoreGoogleInteractionHistory, stream, streamSimple,
	takePublishedGoogleInteraction, type GoogleInteractionsOptions,
} from "./google-interactions-api.ts";

export function toInteractionsModel(model: Model<Api>): Model<Api>;
export function toInteractionsModel(model: AnyModel): AnyModel;
export function toInteractionsModel(model: AnyModel): AnyModel {
	return (model.type === undefined || model.type === "chat") && model.api === "google-generative-ai"
		? { ...model, api: GOOGLE_INTERACTIONS_API } : model;
}

const MAX_HYDRATED_SESSIONS = 10_000;

type SessionReader = ExtensionContext["sessionManager"];

/**
 * Check whether `targetId` lies on the active leaf-to-root path in O(distance from leaf).
 * Ordinary text turns hit on the first comparison; tool turns walk only this turn's results.
 */
function isEntryOnCurrentBranch(sm: SessionReader, targetId: string): boolean {
	if (typeof sm.getLeafId === "function" && typeof sm.getEntry === "function") {
		let cursor = sm.getLeafId();
		const visited = new Set<string>();
		while (cursor) {
			if (cursor === targetId) return true;
			if (visited.has(cursor)) return false;
			visited.add(cursor);
			cursor = sm.getEntry(cursor)?.parentId ?? null;
		}
		return false;
	}
	return (sm.getBranch?.() ?? []).some(entry => entry.id === targetId);
}

export default async function google(pi: ExtensionAPI): Promise<void> {
	const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
	const provider = runtime.getProvider("google");
	if (!provider) throw new Error("Built-in Google provider is unavailable.");
	// Pi 1.9.0+ registers its own "google-interactions" API for google-ai-ultra (:createPerUserQuota OAuth).
	// Keep Pi's built-in entry untouched when present; our "google" provider dispatches API-key /interactions directly.
	if (!getApiProvider(GOOGLE_INTERACTIONS_API)) registerApiProvider({ api: GOOGLE_INTERACTIONS_API, stream, streamSimple });
	pi.registerProvider({
		...provider,
		getModels: () => provider.getModels().map(model => toInteractionsModel(model)),
		getAllModels: () => (provider.getAllModels?.() ?? provider.getModels()).map(toInteractionsModel),
		stream(model, context, options) {
			return model.api === GOOGLE_INTERACTIONS_API ? stream(model, context, options as GoogleInteractionsOptions) : provider.stream(model, context, options);
		},
		streamSimple(model, context, options) {
			return model.api === GOOGLE_INTERACTIONS_API ? streamSimple(model, context, options) : provider.streamSimple(model, context, options);
		},
	});
	if (typeof pi.on !== "function") return;
	// Track sessions already synchronized with their branch so long non-Google sessions skip
	// O(T^2) branch scans on before_agent_start and explicit clearGoogleInteractionState() calls
	// are not silently resurrected until the next session/tree/compaction lifecycle event.
	const hydratedSessions = new Set<string>();
	const syncFromBranch = (ctx: ExtensionContext, force: boolean) => {
		const sm = ctx.sessionManager;
		const sessionId = sm?.getSessionId?.();
		if (!sessionId) return;
		if (!force && hydratedSessions.has(sessionId)) return;
		const branch = sm.getBranch?.() ?? [];
		const projected = sm.buildSessionProjection?.().messages ?? [];
		const sessionEntries = sm.getEntries?.();
		restoreGoogleInteractionHistory(sessionId, branch, projected, { force, sessionEntries });
		hydratedSessions.delete(sessionId);
		hydratedSessions.add(sessionId);
		if (hydratedSessions.size > MAX_HYDRATED_SESSIONS) hydratedSessions.delete(hydratedSessions.values().next().value!);
	};
	pi.on("session_start", (_event, ctx) => syncFromBranch(ctx, true));
	pi.on("session_tree", (_event, ctx) => syncFromBranch(ctx, true));
	pi.on("session_compact", (_event, ctx) => syncFromBranch(ctx, true));
	pi.on("before_agent_start", (_event, ctx) => syncFromBranch(ctx, false));
	pi.on("turn_end", (event, ctx) => {
		if (event.message.role !== "assistant") return;
		const assistant = event.message as AssistantMessage;
		if (assistant.provider === "google-ai-ultra" || assistant.api !== GOOGLE_INTERACTIONS_API || !assistant.responseId) return;
		const sm = ctx.sessionManager;
		const sessionId = sm?.getSessionId?.();
		if (!sessionId || !isEntryOnCurrentBranch(sm, event.messageEntryId)) return;
		const entry = takePublishedGoogleInteraction(sessionId, assistant, event.messageEntryId);
		if (!entry) return;
		return { entries: [...event.entries, { type: "custom", customType: GOOGLE_INTERACTION_ENTRY_TYPE, data: entry }] };
	});
}
