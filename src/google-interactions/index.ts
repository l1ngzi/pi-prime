import { isDeepStrictEqual } from "node:util";
import {
	appendAssistantMessageDiagnostic, clampThinkingLevel, createAssistantMessageEventStream,
	type Api, type AssistantMessage, type AssistantMessageEventStream, type GoogleOptions,
	type ModelThinkingLevel, type SimpleStreamOptions, type StreamFunction, type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
	beginContinuation, buildStepHash, clearGoogleInteractionState, epochOf, feedStep,
	getDisabledFeatures, hashWireTools, markFeatureDisabled, originDigest,
	recordPendingPersist, restoreGoogleInteractionHistory, sessions, takePublishedGoogleInteraction,
} from "./continuation.ts";
import { errorText, fallbackReason, unsupportedFeatureReason } from "./errors.ts";
import { cancelInteraction, endpoint, OFFICIAL_HOST, openResponse, requestHeaders } from "./http.ts";
import { readInteraction } from "./hydration.ts";
import { withGoogleThinkingDefaults } from "./schema.ts";
import { InteractionStream, usageFor } from "./stream-state.ts";
import { assistantSteps, planTranscript, rememberOrigin, requestFields, responseFingerprint } from "./transcript.ts";
import { isRecord } from "../utils.ts";
import {
	GOOGLE_INTERACTION_ENTRY_TYPE, GOOGLE_INTERACTIONS_API,
	supportsClientToolSearch, supportsSystemInput,
	type ChatModel, type Continuation, type FeatureCaps, type GoogleInteractionsOptions,
	type GoogleInteractionsServiceTier, type GoogleInteractionsThinkingLevel,
	type PersistedGoogleInteraction, type RequestOptions,
} from "./types.ts";

export {
	clearGoogleInteractionState,
	GOOGLE_INTERACTION_ENTRY_TYPE,
	GOOGLE_INTERACTIONS_API,
	restoreGoogleInteractionHistory,
	takePublishedGoogleInteraction,
	withGoogleThinkingDefaults,
	type GoogleInteractionsOptions,
	type GoogleInteractionsServiceTier,
	type GoogleInteractionsThinkingLevel,
	type PersistedGoogleInteraction,
};

function resetPendingOutput(output: AssistantMessage, model: ChatModel): void {
	delete output.responseId;
	delete output.rawStopReason;
	delete output.errorMessage;
	output.usage = usageFor(model);
	output.stopReason = "pending";
}

function streamInteraction(model: ChatModel, context: TranscriptContext, options: RequestOptions,
	simpleLevel?: ModelThinkingLevel, simpleHeaders?: Headers): AssistantMessageEventStream {
	const events = createAssistantMessageEventStream();
	const output: AssistantMessage = { role: "assistant", api: model.api, provider: model.provider, model: model.id,
		content: [], usage: usageFor(model), stopReason: "pending", timestamp: Date.now() };
	void (async () => {
		try {
			options.signal?.throwIfAborted();
			const url = endpoint(model), headers = simpleHeaders ?? requestHeaders(model, options);
			const origin = originDigest(url, headers);
			const disabled = getDisabledFeatures(model, origin);
			let caps: FeatureCaps = {
				clientToolSearch: supportsClientToolSearch(model) && !disabled?.clientToolSearch,
				systemInput: supportsSystemInput(model) && !disabled?.systemInput,
			};
			const buildRequestState = (nextCaps: FeatureCaps) => {
				const plan = planTranscript(model, origin, context.messages, options, nextCaps);
				const fields = requestFields(model, plan, options, simpleLevel);
				const toolsHash = hashWireTools(plan.baselineTools);
				const requiredToolParams = new Map<string, string[]>();
				for (const tool of plan.effectiveTools) {
					const required = isRecord(tool.parameters) && Array.isArray(tool.parameters.required)
						? tool.parameters.required.filter((key: unknown): key is string => typeof key === "string") : [];
					if (required.length) requiredToolParams.set(tool.name, required);
				}
				return { plan, fields, toolsHash, requiredToolParams };
			};
			let state = buildRequestState(caps);
			const lifecycle = { started: false };
			let { session, previous, hasher } = beginContinuation(model, url, headers, state.plan.fullSteps, state.toolsHash,
				state.plan.usesIncrementalTools, options);
			// A failed turn must not cost the chain: hand the claimed link back unless a turn
			// published a newer one, cleanup ran, or the server rejected it. An overlapping
			// newer turn may own the slot by then; it can still use the link.
			let claimed = previous, published = false;
			let retriedContinuation = false;
			const retriedFeatures = new Set<"clientToolSearch" | "systemInput">();
			const epoch = session && epochOf(session.id);
			const restore = () => {
				if (published || !claimed || !session || epochOf(session.id) !== epoch) return;
				const current = sessions.get(session.id);
				// Never displace a link, published or out on loan to a newer turn.
				if (current && current !== "off" && !current.previous && (current === session.slot || !current.loan)) current.previous = claimed;
			};
			let stopReason: Exclude<AssistantMessage["stopReason"], "pending">;
			try {
				for (;;) {
					options.signal?.throwIfAborted();
					const store = Boolean(session) || "agent" in state.fields;
					// Background interactions outlive their connection, so a dropped stream
					// can be re-attached instead of re-sending and re-generating the turn.
					const request = { ...state.fields, store, ...(store && !("agent" in state.fields) && url.hostname === OFFICIAL_HOST && { background: true }),
						input: previous ? state.plan.fullSteps.slice(previous.prefixStepCount) : state.plan.fullSteps,
						...(previous && { previous_interaction_id: previous.interactionId }) };
					let payload: unknown = request;
					if (options.onPayload) {
						// Hooks may mutate in place. A fallback must start from pristine full history.
						const copy = structuredClone(request);
						const replacement = await options.onPayload(copy, model);
						payload = replacement === undefined ? copy : replacement;
					}
					const background = isRecord(payload) && payload.background === true;
					const continued = isRecord(payload) && Boolean(payload.previous_interaction_id);
					const sentInput = isRecord(payload) ? payload.input : undefined;
					const payloadMatchesPlan = isRecord(payload)
						&& payload.store === true
						&& payload.previous_interaction_id === request.previous_interaction_id
						&& isDeepStrictEqual(payload.input, request.input)
						&& isDeepStrictEqual(payload.tools, request.tools)
						&& payload.system_instruction === request.system_instruction;
					let reader: InteractionStream | undefined;
					try {
						const response = await openResponse(model, url, headers, payload, options, !background);
						reader = new InteractionStream(model, events, output, lifecycle, background, state.requiredToolParams);
						stopReason = await readInteraction(model, url, headers, response, reader, output, background, sentInput, options);
					} catch (error) {
						// Unless Google reported an outcome, the interaction is still running and billing.
						if (background && output.responseId && reader && !reader.settled) cancelInteraction(url, output.responseId, headers, options);
						if (continued && !reader?.hydrating && (reader?.rejectedContinuation || fallbackReason(error, output))) claimed = undefined;
						if (!retriedContinuation && previous && !output.content.length && !options.signal?.aborted && continued && !reader?.hydrating && isRecord(payload)) {
							const reason = fallbackReason(error, output);
							if (reason) {
								appendAssistantMessageDiagnostic(output, { type: "google_interaction_fallback", timestamp: Date.now(),
									error: { message: errorText(error) }, details: { reason, previousInteractionId: String(payload.previous_interaction_id) } });
								if (reason === "unsupported_fields") {
									if (session && sessions.get(session.id) === session.slot) sessions.set(session.id, "off");
									session = undefined;
								}
								claimed = previous = undefined;
								retriedContinuation = true;
								resetPendingOutput(output, model);
								continue;
							}
						}
						if (!output.responseId && !output.content.length && !options.signal?.aborted && !reader?.hydrating) {
							const rejectedFeature = unsupportedFeatureReason(error, output, state.plan.usedClientToolSearch, state.plan.usedSystemInput);
							if (rejectedFeature && !retriedFeatures.has(rejectedFeature)) {
								appendAssistantMessageDiagnostic(output, { type: "google_interaction_feature_fallback", timestamp: Date.now(),
									error: { message: errorText(error) }, details: { feature: rejectedFeature } });
								markFeatureDisabled(model, origin, rejectedFeature);
								caps = { ...caps, [rejectedFeature]: false };
								state = buildRequestState(caps);
								hasher = buildStepHash(model, url, headers, state.plan.fullSteps).full;
								previous = undefined;
								retriedFeatures.add(rejectedFeature);
								resetPendingOutput(output, model);
								continue;
							}
						}
						throw error;
					}
					rememberOrigin(output, origin);
					if (continued && reader?.rejectedContinuation) claimed = undefined;
					if (session && sessions.get(session.id) === session.slot && epochOf(session.id) === epoch && payloadMatchesPlan
						&& output.responseId && (stopReason === "stop" || stopReason === "toolUse")) {
						// Only steps actually returned by Google belong to the saved prefix. The
						// tool results for an assistant function_call are input to the next turn.
						const outSteps = assistantSteps(model, origin, output, id => id);
						const nextHash = hasher.copy();
						for (const step of outSteps) feedStep(nextHash, step);
						const nextContinuation: Continuation = {
							interactionId: output.responseId,
							prefixStepCount: state.plan.fullSteps.length + outSteps.length,
							prefixHash: nextHash.digest("hex"),
							toolsHash: state.toolsHash,
							toolsStable: previous ? previous.toolsStable && previous.toolsHash === state.toolsHash : true,
							statefulTools: previous ? previous.statefulTools || state.plan.usesIncrementalTools : state.plan.usesIncrementalTools,
						};
						session.slot.previous = nextContinuation;
						recordPendingPersist(session.id, epoch!, {
							v: 1,
							...nextContinuation,
							originHash: origin,
							responseFingerprint: responseFingerprint(output),
						});
						published = true;
					}
					break;
				}
			} finally {
				restore();
			}
			if (stopReason === "error" || stopReason === "aborted") events.push({ type: "error", reason: stopReason, error: output });
			else events.push({ type: "done", reason: stopReason, message: output });
		} catch (error) {
			output.stopReason = options.signal?.aborted ? "aborted" : "error";
			output.errorMessage = errorText(error);
			events.push({ type: "error", reason: output.stopReason, error: output });
		} finally {
			events.end();
		}
	})();
	return events;
}

export const stream: StreamFunction<Api, GoogleInteractionsOptions> & StreamFunction<Api, GoogleOptions> = (model, context, options = {}) =>
	streamInteraction(model, context, options);

export const streamSimple: StreamFunction<Api, SimpleStreamOptions> = (model, context, options = {}) => {
	const requested = options.reasoning ?? "off";
	const level = clampThinkingLevel(withGoogleThinkingDefaults(model), requested);
	return streamInteraction(model, context, { ...options, maxTokens: options.maxTokens ?? model.maxTokens,
		samplingParams: { ...model.samplingParams, ...model.samplingParamsByThinkingLevel?.[level], ...options.samplingParams },
		thinking: { enabled: requested !== "off" && level !== "off" } }, requested, requestHeaders(model, options));
};
