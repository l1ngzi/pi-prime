import { addAbortListener } from "node:events";
import type { Usage } from "@earendil-works/pi-ai";
import {
	createCodemodeExtension,
	type AgentToolResult, type AgentToolUpdateCallback, type CodemodeToolDetails,
	type ExtensionAPI, type ExtensionContext, type ExtensionToolContext, type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Container, Text, type Component } from "@earendil-works/pi-tui";
import { closestToolNames, compactArgumentError, scriptDiagnostic, toolErrorHint } from "../tool-diagnostics.ts";
import { isDeclarableInputSchema, signatureLookup } from "../tool-discovery.ts";
import { configureToolMode, defaultToolOptions } from "../tool-mode.ts";
import { addUsage, lruSet } from "../utils.ts";
import {
	createWorkerSlotPool, discoveryContext, maxCodemodeWorkers, runningStatusResult, scriptPreview, waitForJob,
	type BackgroundJob, type JobTombstone, type JobWaiter,
} from "./jobs.ts";
import { prepareCodemodeLoadout, recordWrittenSectionTools } from "./loadout.ts";
import { beginCheckpoint, interruptedScripts, type Checkpoint } from "./recovery.ts";
import {
	alignTruncation, buildForwardCode, CANCEL_SETTLE_GRACE_MS, CODEMODE_OPTIONS_PREFIX,
	MAX_RETAINED_JOBS, parsePrimeOptions, scriptDescription, type ParsedCode,
} from "./options.ts";
import {
	awaitPendingCalls, formatWallSeconds, inFlight, nestedReport, scriptIdentifier,
	wrapScript, type Receipt,
} from "./receipt.ts";
import { formatNestedCall, formatOutput } from "./render.ts";

// Pi displays the last eight calls in its collapsed view. Beyond that,
// forwarding its cumulative snapshots at every start and finish makes the
// host repeatedly serialize and render the entire history of a busy script.
const CALL_PREVIEW_COUNT = 8;
const PROGRESS_FRAME_MS = 50;

// A progress observer can return a promise even though Pi's callback type is void.
// Detach a failed view without blocking the script or its other observers.
function notifyWaiter(waiter: JobWaiter, partial: AgentToolResult<unknown>) {
	const sent: unknown = waiter.onUpdate?.(partial);
	if (sent) Promise.resolve(sent).catch(() => { waiter.onUpdate = undefined; });
}

function jobProgress(job: BackgroundJob) {
	let progressTimer: ReturnType<typeof setTimeout> | undefined;
	const publish = (partial: AgentToolResult<unknown>, deferred = false) => {
		for (const waiter of [...job.waiters]) {
			try {
				notifyWaiter(waiter, partial);
			} catch (error) {
				if (!job.detached && !deferred) throw error;
				waiter.onUpdate = undefined;
			}
		}
	};
	const update: AgentToolUpdateCallback<unknown> = partial => {
		const details = partial.details as CodemodeToolDetails | undefined;
		if (!Array.isArray(details?.calls)) return publish(partial);
		if (job.checkpoint && details.calls.at(-1)?.name.startsWith("models.")) {
			job.checkpoint.disable("The interrupted script used a model. Its calls will not be repeated.");
		}
		job.lastDetails = details;
		if (details.calls.length <= CALL_PREVIEW_COUNT || partial.content.length) return publish(partial);
		if (progressTimer || !job.waiters.some(waiter => waiter.onUpdate)) return;
		// Flush the newest snapshot even if the next operation blocks.
		progressTimer = setTimeout(() => {
			progressTimer = undefined;
			if (!job.settled && !job.resetReason) publish({ content: [], details: job.lastDetails }, true);
		}, PROGRESS_FRAME_MS);
	};
	return { update, stop: () => clearTimeout(progressTimer) };
}

function cloneJobDetails(job: BackgroundJob): CodemodeToolDetails {
	return { calls: job.lastDetails.calls.map(call => ({ ...call })) };
}

function reconcileCompletedSessions(receipt: Receipt): void {
	for (const call of receipt.calls) {
		if (call.running && call.sessionId !== undefined && receipt.completedSessions.has(call.sessionId)) {
			call.running = false;
			if (call.terminal?.read_in_progress) continue;
			if (call.terminal?.input_sent === false) {
				call.summary = "process exited before input was sent.";
				continue;
			}
			call.summary = undefined;
		}
	}
}

async function cancellationReport(receipt: Receipt) {
	reconcileCompletedSessions(receipt);
	const report = await nestedReport(receipt.calls, true, "");
	return report ? [{ type: "text" as const, text: report }] : [];
}

// Replaces Pi's built-in codemode automatically; disable "-builtin:codemode" to silence the startup notice.
export default function codemode(pi: ExtensionAPI): void {
	const jobs = new Map<string, BackgroundJob>();
	let interrupted = new Map<string, Checkpoint>();
	const runningJobs = new Set<BackgroundJob>();
	const tombstones = new Map<string, JobTombstone>();
	let sessionEpoch = 0;
	let pendingSessionUsage: Usage | undefined;
	let nextJobNumber = 0;
	const slots = createWorkerSlotPool(() => sessionEpoch);
	// Direct tool declaration signatures written into sections.codemode on the last before_agent_start (mode: "only").
	const sectionWrittenTools = new Map<string, string>();

	const recordOrphanUsage = (usage: Usage | undefined, epoch: number) => {
		if (!usage || epoch !== sessionEpoch) return;
		pendingSessionUsage = addUsage(pendingSessionUsage, usage);
	};

	const attachPendingSessionUsage = (result: AgentToolResult<unknown>, epoch: number): AgentToolResult<unknown> => {
		if (!pendingSessionUsage || epoch !== sessionEpoch) return result;
		const merged = addUsage(result.usage, pendingSessionUsage);
		pendingSessionUsage = undefined;
		return merged ? { ...result, usage: merged } : result;
	};

	const recordTombstone = (id: string, outcome: string, preview: string) => {
		lruSet(tombstones, id, { id, outcome, preview }, MAX_RETAINED_JOBS);
	};

	const pruneSettledJobs = () => {
		if (jobs.size <= MAX_RETAINED_JOBS) return;
		for (const [id, job] of jobs) {
			if (jobs.size <= MAX_RETAINED_JOBS) break;
			if (job.state === "running" || job.waiters.length > 0 || job.activeCollectors > 0) continue;
			job.evicted = true;
			job.checkpoint?.discard();
			recordOrphanUsage(addUsage(job.finalResult?.usage, job.unreportedUsage), job.epoch);
			job.unreportedUsage = undefined;
			job.pendingStoreEntries.length = 0;
			job.finalResult = undefined;
			jobs.delete(id);
			recordTombstone(id, `${job.state} and evicted before collection`, job.preview);
		}
	};

	const formatJobList = (): string => {
		const active = [...jobs.values()].map(job => `- ${job.id} (${job.state}, ${formatWallSeconds(job.startedAt)}s): ${job.preview}`);
		for (const id of interrupted.keys()) active.push(`- ${id} (interrupted)`);
		if (active.length) return `Background scripts:\n${active.join("\n")}`;
		const recent = [...tombstones.values()].slice(-5).map(item => `- ${item.id} (${item.outcome}): ${item.preview}`);
		return recent.length ? `Recent background scripts:\n${recent.join("\n")}` : "No background scripts are active.";
	};

	const resetJobs = (reason: string) => {
		sessionEpoch++;
		pendingSessionUsage = undefined;
		sectionWrittenTools.clear();
		slots.cancelQueued();
		const toReset = new Set<BackgroundJob>([...jobs.values(), ...runningJobs]);
		jobs.clear();
		interrupted.clear();
		tombstones.clear();
		for (const job of toReset) {
			if (job.cancelRequested || job.collected) job.checkpoint?.discard();
			else job.checkpoint?.interrupt();
			job.resetReason = reason;
			job.cancelRequested = true;
			job.pendingStoreEntries.length = 0;
			job.waiters.length = 0;
			if (job.state === "running") job.controller.abort(new Error(reason));
			for (const wake of [...job.settleWaiters]) wake();
			job.settleWaiters.clear();
		}
	};

	// Register lifecycle cleanup before configureToolMode so single-slot test mocks keep mode handlers intact.
	const restore = async (ctx: ExtensionContext, reason: string) => {
		resetJobs(reason);
		const epoch = sessionEpoch;
		const pending = await interruptedScripts(ctx);
		if (epoch !== sessionEpoch) return;
		interrupted = pending;
		if (interrupted.size && ctx.hasUI) {
			ctx.ui.notify(`Interrupted file script: ${[...interrupted.keys()].join(", ")}. Ask Pi to resume verification or cancel.`, "info");
		}
	};
	pi.on("session_start", (_, ctx) => restore(ctx, "Session changed"));
	pi.on("session_tree", (_, ctx) => restore(ctx, "Session branch changed"));
	pi.on("session_shutdown", () => resetJobs("Session ended"));

	// Validation and unknown-tool failures skip tool_result, but still end a message.
	pi.on("message_end", ({ message }) => {
		if (message.role !== "toolResult" || !message.isError) return;
		const error = message.content.filter(item => item.type === "text").map(item => item.text).join("\n");
		const compact = compactArgumentError(error, message.toolName);
		const active = pi.getActiveTools();
		const hint = toolErrorHint(error, pi.getAllTools(), active, mode.mode === "only" && active.includes("codemode"));
		if (compact !== error || hint) {
			const content = compact === error ? message.content : [{ type: "text" as const, text: compact }];
			return { message: { ...message, content: hint ? [...content, { type: "text", text: hint }] : content } };
		}
	});
	const mode = configureToolMode(pi);

	const buildDirectToolSet = (ctx: ExtensionToolContext | undefined): Set<string> => {
		if (!ctx?.tools) return new Set();
		const active = new Set(pi.getActiveTools());
		return new Set(
			pi.getAllTools()
				.filter(t => active.has(t.name) && (t.exposure === "deferred" || (mode.mode === "on" && t.exposure === "direct")))
				.map(t => t.name),
		);
	};

	const createIsolatedExecutor = (job: BackgroundJob): ToolDefinition => {
		let isolated!: ToolDefinition;
		createCodemodeExtension({
			get mode() { return mode.mode; },
			models: !job.checkpoint?.recovering,
		})({
			...pi,
			// Prevent per-execution listener accumulation (Pi's codemode hooks before_agent_start).
			on: (() => () => {}) as ExtensionAPI["on"],
			appendEntry(customType: string, data?: unknown) {
				if (!job.cancelRequested && job.epoch === sessionEpoch) job.pendingStoreEntries.push({ customType, data });
			},
			registerTool(definition) {
				isolated = definition as ToolDefinition;
			},
		});
		return isolated;
	};

	const alreadyDeliveredResult = (job: BackgroundJob): AgentToolResult<unknown> =>
		attachPendingSessionUsage({
			content: [{ type: "text", text: `Background script ${job.id} (${job.state}) result was already delivered.` }],
			details: cloneJobDetails(job),
		}, job.epoch);

	const flushPendingStoreEntries = (job: BackgroundJob, allowCommit: boolean): void => {
		job.checkpoint?.discard();
		if (allowCommit && !job.cancelRequested && job.epoch === sessionEpoch && job.state === "completed") {
			for (const entry of job.pendingStoreEntries.splice(0)) {
				pi.appendEntry?.(entry.customType, entry.data);
			}
		} else {
			job.pendingStoreEntries.length = 0;
		}
	};

	const preStartFailureResult = (startedAt: number, errorDetail: string, epoch: number): AgentToolResult<unknown> =>
		attachPendingSessionUsage({
			content: [
				{ type: "text", text: `Script failed\nWall time ${formatWallSeconds(startedAt)} seconds\nOutput:\n` },
				{ type: "text", text: `Script error:\n${errorDetail}\n\nThe script did not start.` },
			],
			details: { calls: [] },
			isError: true,
		}, epoch);

	const deliverSettledJob = (job: BackgroundJob, note?: string): AgentToolResult<unknown> => {
		if (job.collected || !job.finalResult) return alreadyDeliveredResult(job);
		job.collected = true;
		const tracked = jobs.get(job.id) === job && job.epoch === sessionEpoch;
		if (tracked) {
			jobs.delete(job.id);
			recordTombstone(job.id, job.state, job.preview);
		}
		flushPendingStoreEntries(job, tracked);
		const base = job.finalResult;
		const mergedUsage = addUsage(base.usage, job.unreportedUsage);
		job.unreportedUsage = undefined;
		const content = note ? [{ type: "text" as const, text: note }, ...base.content] : base.content;
		return attachPendingSessionUsage({
			...base,
			content,
			...(mergedUsage ? { usage: mergedUsage } : {}),
		}, job.epoch);
	};

	const buildCancelledResult = async (job: BackgroundJob, settled?: AgentToolResult<unknown>): Promise<AgentToolResult<unknown>> => {
		if (job.collected) return alreadyDeliveredResult(job);
		job.collected = true;
		job.state = "cancelled";
		job.checkpoint?.discard();
		job.pendingStoreEntries.length = 0;
		if (jobs.get(job.id) === job && job.epoch === sessionEpoch) {
			jobs.delete(job.id);
			recordTombstone(job.id, "cancelled", job.preview);
		}
		const wall = formatWallSeconds(job.startedAt);
		const header = `Script cancelled\nWall time ${wall} seconds · job_id=${job.id}\n`;
		const mergedUsage = addUsage(settled?.usage, job.unreportedUsage);
		job.unreportedUsage = undefined;
		if (settled) {
			// Reuse partial output and recovery report from the settled aborted result, replacing the failure header.
			const body = settled.content.filter((part, index) => !(index === 0 && part.type === "text" && /^Script (?:completed|failed)\n/.test(part.text)));
			return attachPendingSessionUsage({
				content: [{ type: "text", text: header }, ...body],
				details: settled.details,
				...(mergedUsage ? { usage: mergedUsage } : {}),
			}, job.epoch);
		}
		return attachPendingSessionUsage({
			content: [
				{ type: "text", text: `${header}Cancellation requested; pending work is still winding down.` },
				...await cancellationReport(job.receipt),
			],
			details: cloneJobDetails(job),
			...(mergedUsage ? { usage: mergedUsage } : {}),
		}, job.epoch);
	};

	const finalizeScriptResult = async (
		result: AgentToolResult<unknown>,
		rawCode: string,
		receipt: Receipt,
		ctx: ExtensionToolContext | undefined,
	): Promise<AgentToolResult<unknown>> => {
		if (inFlight(receipt)) await awaitPendingCalls(receipt);
		// A later poll or close supersedes running hints, even if another call
		// returns an older partial result. Keep every call's output for recovery.
		reconcileCompletedSessions(receipt);
		const fullPath = (result.details as CodemodeToolDetails | undefined)?.fullOutputPath;
		const tracked = new Set(receipt.calls.map(call => call.name));
		let footer = "";
		const content = result.content.map(item => {
			if (item.type !== "text") return item;
			if (fullPath) item = { ...item, text: alignTruncation(item.text) };
			if (!result.isError) return item;
			const end = fullPath ? item.text.lastIndexOf(`\n\n[Full output: ${fullPath} (`) : -1;
			if (end >= 0) {
				footer = item.text.slice(end);
				item = { ...item, text: item.text.slice(0, end) };
			}
			const start = item.text.lastIndexOf("Script error:\n");
			if (start < 0) return item;
			const error = item.text.slice(start).replace(/\n\n(Tool calls made before the failure \(they are not undone\): )([^\n]*)/, (_line, label, calls: string) => {
				const other = calls.split(", ").filter(call => !tracked.has(call.split(" (")[0]));
				return other.length ? `\n\n${label}${other.join(", ")}` : "";
			});
			const missing = /TypeError: tools\.([\w$]+) does not exist\./.exec(error)?.[1];
			const matches = missing && ctx?.tools ? closestToolNames(missing, ctx.tools.map(tool => scriptIdentifier(tool.name))) : [];
			const diagnostic = scriptDiagnostic(rawCode, error);
			const text = item.text.slice(0, start) + diagnostic;
			return {
				...item,
				text: text + (matches.length ? `\n\nTool interface: ${matches.map(name => `tools.${name}`).join(", ")}. Inspect a signature with ${signatureLookup(matches[0])}.` : ""),
			};
		});
		const report = await nestedReport(receipt.calls, Boolean(result.isError), content.filter(item => item.type === "text").map(item => item.text).join("\n"));
		if (report) content.push({ type: "text", text: report });
		if (footer) content.filter(item => item.type === "text").at(-1)!.text += footer;
		return { ...result, content };
	};

	const handleJobControl = async (
		id: string,
		parsed: Extract<ParsedCode, { kind: "job" }>,
		epoch: number,
		signal: AbortSignal | undefined,
		onUpdate: AgentToolUpdateCallback<unknown> | undefined,
		ctx: ExtensionToolContext | undefined,
	): Promise<AgentToolResult<unknown>> => {
		signal?.throwIfAborted();
		const job = jobs.get(parsed.jobId);
		if (!job) {
			const checkpoint = interrupted.get(parsed.jobId);
			if (checkpoint && ctx) {
				const result = (text: string, isError = false) => ({ content: [{ type: "text" as const, text }], details: { calls: [] }, isError });
				if (parsed.cancel) {
					interrupted.delete(checkpoint.id);
					checkpoint.discard();
					return result(`Discarded ${checkpoint.id}. File changes were not undone.`);
				}
				if (!parsed.yieldTimeMs) return result(`${checkpoint.id} was interrupted. Wait with a positive yield_time_ms to resume verification, or cancel to discard.`);
				interrupted.delete(checkpoint.id);
				try {
					const { code, remaining } = await checkpoint.claim(ctx, signal);
					if (epoch !== sessionEpoch) throw new Error("Session changed.");
					const script = parsePrimeOptions(code);
					if (script.kind !== "script") throw new Error("Invalid original script.");
					return await runManagedScript(id, { code }, { ...script, yieldTimeMs: parsed.yieldTimeMs, timeoutMs: remaining },
						epoch, signal, onUpdate, ctx, checkpoint);
				} catch (error) {
					return result(`Recovery paused. No writes were repeated. ${error instanceof Error ? error.message : String(error)}`, true);
				} finally {
					if (!jobs.has(checkpoint.id)) {
						checkpoint.interrupt();
						if (epoch === sessionEpoch) {
							const retry = (await interruptedScripts(ctx)).get(checkpoint.id);
							if (retry && epoch === sessionEpoch) interrupted.set(checkpoint.id, retry);
						}
					}
				}
			}
			const prior = tombstones.get(parsed.jobId);
			if (prior) {
				return attachPendingSessionUsage({
					content: [{ type: "text", text: `Background script ${parsed.jobId} was already ${prior.outcome}.\n${formatJobList()}` }],
					details: { calls: [] },
				}, epoch);
			}
			throw new Error(`Unknown codemode job_id ${JSON.stringify(parsed.jobId)}.\n${formatJobList()}`);
		}
		if (parsed.cancel) {
			if (job.state !== "running") {
				return deliverSettledJob(job, `Note: background script ${job.id} had already ${job.state} before cancellation.`);
			}
			job.cancelRequested = true;
			job.pendingStoreEntries.length = 0;
			job.activeCollectors++;
			try {
				job.controller.abort(new Error(`Background script ${job.id} cancelled`));
				const settled = await waitForJob(job, CANCEL_SETTLE_GRACE_MS, signal).catch(() => ({ kind: "timeout" as const }));
				if (settled.kind === "reset" || job.epoch !== sessionEpoch) {
					return {
						content: [{ type: "text", text: `Background script ${job.id} was cancelled because the session or branch changed.` }],
						details: cloneJobDetails(job),
					};
				}
				if (settled.kind === "settled") return await buildCancelledResult(job, settled.value);
				return await buildCancelledResult(job);
			} finally {
				job.activeCollectors--;
				pruneSettledJobs();
			}
		}
		if (job.state !== "running") {
			return deliverSettledJob(job);
		}
		if (parsed.yieldTimeMs === 0) {
			return attachPendingSessionUsage(runningStatusResult(job), epoch);
		}
		const waiter: JobWaiter = { callId: id, onUpdate, ctx };
		job.waiters.push(waiter);
		job.activeCollectors++;
		try {
			notifyWaiter(waiter, { content: [], details: cloneJobDetails(job) });
			const waited = await waitForJob(job, parsed.yieldTimeMs, signal);
			if (waited.kind === "reset" || job.epoch !== sessionEpoch) {
				return {
					content: [{ type: "text", text: `Background script ${job.id} was cancelled because the session or branch changed.` }],
					details: cloneJobDetails(job),
					isError: true,
				};
			}
			if (waited.kind === "settled") return deliverSettledJob(job);
			return attachPendingSessionUsage(runningStatusResult(job, { waitCancelled: waited.kind === "aborted" }), epoch);
		} finally {
			const idx = job.waiters.indexOf(waiter);
			if (idx >= 0) job.waiters.splice(idx, 1);
			job.activeCollectors--;
			pruneSettledJobs();
		}
	};

	const formatBusyWorkersResult = (epoch: number): AgentToolResult<unknown> => {
		const activeScripts = [...runningJobs];
		const sameEpoch = activeScripts.filter(job => job.epoch === epoch);
		const priorEpochCount = activeScripts.length - sameEpoch.length;
		const listLines = sameEpoch.map(job => {
			const state = job.detached ? (jobs.has(job.id) ? job.state : "cancelling") : "foreground";
			return `- ${job.id} (${state}, ${formatWallSeconds(job.startedAt)}s): ${job.preview}`;
		});
		if (priorEpochCount > 0) {
			listLines.push(`- (${priorEpochCount} script${priorEpochCount === 1 ? "" : "s"} from a previous session/branch still cancelling)`);
		}
		const cancellable = sameEpoch.find(job => job.detached && jobs.has(job.id));
		const hint = cancellable
			? `\nYou can wait for a background job even when all workers are busy. Add "cancel": true to request cancellation.\n${CODEMODE_OPTIONS_PREFIX} {"job_id": ${JSON.stringify(cancellable.id)}}\n// wait`
			: "";
		return attachPendingSessionUsage({
			content: [{
				type: "text",
				text: `All ${maxCodemodeWorkers()} codemode workers are currently occupied by active scripts. The new script did not start. Retry when a worker is free.\n${listLines.join("\n")}${hint}`,
			}],
			details: { calls: [] },
			isError: true,
		}, epoch);
	};

	const runManagedScript = async (
		id: string,
		input: { code: string },
		parsed: Extract<ParsedCode, { kind: "script" }>,
		epoch: number,
		signal: AbortSignal | undefined,
		onUpdate: AgentToolUpdateCallback<unknown> | undefined,
		ctx: ExtensionToolContext,
		recovery?: Checkpoint,
	): Promise<AgentToolResult<unknown>> => {
		const startedAt = performance.now();
		const foregroundDeadline = startedAt + parsed.yieldTimeMs;
		const hardDeadline = parsed.timeoutMs !== undefined ? startedAt + parsed.timeoutMs : undefined;
		const abortBeforeStartMessage = (reset: boolean) => {
			const reason = reset ? "Session or branch changed before script started" : signal?.reason;
			const message = reason instanceof Error ? reason.message : typeof reason === "string" ? reason : "Execution aborted";
			return preStartFailureResult(startedAt, `Script aborted: ${message}`, epoch);
		};
		const timedOutBeforeStart = () =>
			preStartFailureResult(startedAt, `Script timed out: Execution timed out after ${parsed.timeoutMs} ms while waiting for a free codemode worker`, epoch);

		const slotResult = slots.acquire(foregroundDeadline, hardDeadline, epoch, signal);
		const admission = typeof slotResult === "string" ? slotResult : await slotResult;
		if (admission === "aborted" || admission === "reset") return abortBeforeStartMessage(admission === "reset");
		if (admission === "timeout") return timedOutBeforeStart();
		if (admission === "busy") return formatBusyWorkersResult(epoch);

		let prepared: { job: BackgroundJob; executor: ToolDefinition; code: string; context: ExtensionToolContext } | undefined;
		try {
			if (signal?.aborted || sessionEpoch !== epoch) return abortBeforeStartMessage(sessionEpoch !== epoch);
			const receipt: Receipt = { direct: buildDirectToolSet(ctx), calls: [], completedSessions: new Set() };
			const checkpoint = recovery ?? beginCheckpoint(ctx, id, input.code, parsed.timeoutMs);
			const job: BackgroundJob = {
				checkpoint,
				id: checkpoint?.id ?? `cm_${++nextJobNumber}`,
				epoch,
				startedAt,
				timeoutMs: parsed.timeoutMs,
				hardDeadline,
				preview: scriptPreview(input.code),
				controller: new AbortController(),
				receipt,
				lastDetails: { calls: [] },
				waiters: [{ callId: id, onUpdate, ctx }],
				settleWaiters: new Set(),
				activeCollectors: 0,
				detached: false,
				cancelRequested: false,
				evicted: false,
				pendingStoreEntries: [],
				state: "running",
				settled: false,
				collected: false,
			};
			const nested = ctx?.tools ? discoveryContext(ctx, receipt, job, recordOrphanUsage) : undefined;
			const executor = createIsolatedExecutor(job);
			const body = wrapScript(parsed.body, nested, pi);
			// Tool discovery and wrapping use part of the script's time budget.
			const remaining = hardDeadline === undefined ? undefined : hardDeadline - performance.now();
			if (remaining !== undefined && remaining <= 0) return timedOutBeforeStart();
			const code = buildForwardCode(parsed, body, remaining);
			prepared = { job, executor, code, context: nested ?? ctx };
		} finally {
			if (!prepared) slots.release();
		}

		const { job, executor, code, context } = prepared;
		const progress = jobProgress(job);
		const onForegroundAbort = () => {
			job.cancelRequested = true;
			job.controller.abort(signal?.reason ?? new Error("Execution aborted"));
		};
		const abortListener = signal && addAbortListener(signal, onForegroundAbort);
		runningJobs.add(job);
		const executeScript = async () => {
			try {
				const raw = await executor.execute(id, { ...input, code }, job.controller.signal, progress.update, context);
				if (recovery?.problem) {
					raw.isError = true;
					raw.content = [{ type: "text", text: `Recovery paused. No writes were repeated. ${recovery.problem}` }];
				} else if (recovery) {
					raw.content.unshift({ type: "text", text: "Resumed from confirmed file operations. No writes were repeated." });
				}
				const finalized = await finalizeScriptResult(raw, input.code, job.receipt, ctx);
				job.finalResult = finalized;
				job.state = job.cancelRequested ? "cancelled" : finalized.isError ? "failed" : "completed";
			} catch (error) {
				// Preserve synchronous/pre-start rejections while still in foreground; convert late
				// background failures into a failed tool result so they never cause unhandled rejections.
				job.state = "failed";
				if (!job.detached) {
					job.foregroundFailure = { error };
					return;
				}
				const message = error instanceof Error ? error.message : String(error);
				job.finalResult = {
					content: [
						{ type: "text", text: `Script failed\nWall time ${formatWallSeconds(job.startedAt)} seconds\nOutput:\n` },
						{ type: "text", text: `Script error:\n${message}` },
					],
					details: cloneJobDetails(job),
					isError: true,
				};
			} finally {
				job.settled = true;
				if (job.state !== "completed" || job.collected) job.checkpoint?.discard();
				progress.stop();
				runningJobs.delete(job);
				if (job.collected) {
					recordOrphanUsage(addUsage(job.finalResult?.usage, job.unreportedUsage), job.epoch);
					job.unreportedUsage = undefined;
					job.finalResult = undefined;
				}
				for (const wake of [...job.settleWaiters]) wake();
				job.settleWaiters.clear();
				slots.release();
				pruneSettledJobs();
			}
		};
		void executeScript();

		const finishForeground = (result: AgentToolResult<unknown>) => {
			const usage = addUsage(result.usage, job.unreportedUsage);
			job.unreportedUsage = undefined;
			return attachPendingSessionUsage(usage ? { ...result, usage } : result, epoch);
		};
		const remainingMs = Math.max(0, foregroundDeadline - performance.now());
		try {
			let outcome = remainingMs > 0 || job.settled || job.resetReason
				? await waitForJob(job, remainingMs, signal)
				: { kind: "timeout" as const };
			if (outcome.kind === "timeout" && !job.cancelRequested && job.epoch === sessionEpoch) {
				job.detached = true;
				jobs.set(job.id, job);
				pruneSettledJobs();
				return attachPendingSessionUsage(runningStatusResult(job), epoch);
			}
			// Allow cancelled calls to finish, then check the branch after the last wait.
			if (outcome.kind === "aborted" || outcome.kind === "timeout") {
				job.cancelRequested = true;
				outcome = await waitForJob(job, CANCEL_SETTLE_GRACE_MS, undefined);
			}
			job.collected = true;
			flushPendingStoreEntries(job, true);
			if (outcome.kind === "settled" && job.epoch === sessionEpoch) return finishForeground(outcome.value);
			const report = outcome.kind === "timeout" ? await cancellationReport(job.receipt) : [];
			const changed = job.epoch !== sessionEpoch;
			const aborted: AgentToolResult<unknown> = {
				content: [
					{ type: "text", text: `Script failed\nWall time ${formatWallSeconds(job.startedAt)} seconds\nOutput:\n` },
					{ type: "text", text: "Script error:\nScript aborted: " + (changed ? "Session changed" : "Execution aborted") },
					...(changed ? [] : report),
				],
				details: changed ? { calls: [] } : cloneJobDetails(job),
				isError: true,
			};
			return changed ? aborted : finishForeground(aborted);
		} catch (error) {
			job.collected = true;
			job.checkpoint?.discard();
			job.pendingStoreEntries.length = 0;
			throw error;
		} finally {
			abortListener?.[Symbol.dispose]();
			job.waiters.length = 0;
		}
	};

	createCodemodeExtension({
		get mode() { return mode.mode; },
	})({
		...pi,
		on: ((event: string, handler: (...args: unknown[]) => unknown) => {
			if (event === "before_agent_start") {
				return (pi.on as (event: string, handler: (...args: unknown[]) => unknown) => unknown)(event, (...args: unknown[]) => {
					const result = handler(...args);
					const written = (args[0] as { systemPromptOptions?: { sections?: Record<string, string> } } | undefined)?.systemPromptOptions?.sections?.codemode;
					recordWrittenSectionTools(pi, mode.mode, sectionWrittenTools, written);
					if (interrupted.size && written) {
						const sections = (args[0] as { systemPromptOptions: { sections: Record<string, string> } }).systemPromptOptions.sections;
						sections.codemode += `\nInterrupted file script job_id(s): ${[...interrupted.keys()].join(", ")}. When continuing this task, wait by job_id to replay confirmed results and finish read-only verification. Cancel to discard. Never blindly repeat writes.`;
					}
					return result;
				});
			}
			return (pi.on as (event: string, handler: (...args: unknown[]) => unknown) => unknown)(event, handler);
		}) as ExtensionAPI["on"],
		registerTool(definition) {
			const tool = definition as ToolDefinition;
			pi.registerTool({
				...tool,
				...defaultToolOptions(),
				description: scriptDescription(tool.description),
				prepareLoadout(loadout) {
					return prepareCodemodeLoadout(pi, tool, loadout, mode.mode, sectionWrittenTools);
				},
				directCallError(name, loadout) {
					const fallback = tool.directCallError?.(name, loadout);
					if (!fallback) return undefined;
					const target = loadout.callable.find(item => item.name === name);
					if (target && mode.mode !== "only" && pi.getActiveTools().includes("tool_search")
						&& loadout.getExposure(name) === "deferred" && isDeclarableInputSchema(target.parameters)) {
						return `Tool ${name} is not loaded as a direct tool call: load it with tool_search({query:${JSON.stringify(name)}}) or call it in codemode after inspecting its signature with ${signatureLookup(name)}.`;
					}
					return fallback;
				},
				promptGuidelines: undefined,
				async execute(id, params, signal, onUpdate, ctx) {
					const input = params as { code: string };
					const parsed = parsePrimeOptions(input.code);
					const epoch = sessionEpoch;
					if (parsed.kind === "job") {
						return handleJobControl(id, parsed, epoch, signal, onUpdate, ctx);
					}
					if (parsed.kind === "passthrough") return tool.execute(id, input, signal, onUpdate, ctx);
					return runManagedScript(id, input, parsed, epoch, signal, onUpdate, ctx);
				},
			});
		},
	});
	// Pi renders the script before the result. Only the latter knows whether
	// a successful batch can be summarized. Keep Pi's own script for expansion.
	const scripts = new WeakMap<object, { box: Container; full: Component }>();
	pi.registerToolRenderer((name, next) => {
		const renderers = next();
		const renderCall = renderers?.renderCall;
		const renderResult = renderers?.renderResult;
		if (name !== "codemode" || !renderCall || !renderResult) return renderers;
		return {
			...renderers,
			renderCall(args, theme, context) {
				const previous = scripts.get(context.state);
				scripts.delete(context.state);
				const full = renderCall(args, theme, previous && context.lastComponent === previous.box
					? { ...context, lastComponent: previous.full } : context);
				if (context.expanded || context.isPartial || context.isError) return full;
				const box = new Container();
				box.addChild(full);
				scripts.set(context.state, { box, full });
				return box;
			},
			renderResult(result, options, theme, context) {
				const details = result.details as CodemodeToolDetails | undefined;
				const calls = details?.calls?.map(call => formatNestedCall(call, theme));
				const batch = !options.expanded && !options.isPartial && !context.isError &&
					details?.calls?.some(call => call.name === "read") && details.calls.every(call =>
						call.status === "ok" && (call.name === "read" || call.name === "exec_command")) &&
					context.keyText("app.tools.expand");
				const expandHint = batch ? () => {
					const script = scripts.get(context.state);
					if (script) {
						script.box.clear();
						script.box.addChild(new Text(theme.fg("toolTitle", theme.bold("codemode")), 0, 0));
					}
					return context.keyHint("app.tools.expand", "to expand");
				} : undefined;
				const content = options.isPartial ? result.content : result.content.map(item => {
					if (item.type !== "text") return item;
					return { ...item, text: formatOutput(item.text, theme, expandHint) };
				});
				return renderResult({ ...result, content, details: calls ? { ...details, calls } : details }, options, theme, context);
			},
		};
	});
}
