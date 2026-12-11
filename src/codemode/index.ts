import type { Usage } from "@earendil-works/pi-ai";
import {
	createCodemodeExtension,
	type AgentToolResult, type AgentToolUpdateCallback, type CodemodeToolDetails,
	type ExtensionAPI, type ExtensionToolContext, type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { closestToolNames, compactArgumentError, scriptDiagnostic, toolErrorHint } from "../tool-diagnostics.ts";
import { configureToolMode, defaultToolOptions } from "../tool-mode.ts";
import { addUsage, lruSet } from "../utils.ts";
import {
	createWorkerSlotPool, discoveryContext, maxCodemodeWorkers, runningStatusResult, scriptPreview, waitForJob,
	type BackgroundJob, type JobTombstone, type JobWaiter,
} from "./jobs.ts";
import { prepareCodemodeLoadout, recordWrittenSectionTools } from "./loadout.ts";
import {
	alignTruncation, buildForwardCode, CANCEL_SETTLE_GRACE_MS, CODEMODE_OPTIONS_PREFIX,
	MAX_RETAINED_JOBS, parsePrimeOptions, scriptDescription, type ParsedCode,
} from "./options.ts";
import {
	awaitPendingCalls, formatWallSeconds, inFlight, nestedReport, scriptIdentifier,
	wrapScript, type Receipt,
} from "./receipt.ts";
import { formatOutput, formatTerminalCall } from "./render.ts";

function cloneJobDetails(job: BackgroundJob): CodemodeToolDetails {
	return { calls: job.lastDetails.calls.map(call => ({ ...call })) };
}

function reconcileCompletedSessions(receipt: Receipt): void {
	for (const call of receipt.calls) {
		if (call.running && call.sessionId !== undefined && receipt.completedSessions.has(call.sessionId)) {
			call.running = false;
			call.summary = undefined;
		}
	}
}

// Replaces Pi's built-in codemode automatically; disable "-builtin:codemode" to silence the startup notice.
export default function codemode(pi: ExtensionAPI): void {
	const jobs = new Map<string, BackgroundJob>();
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
		tombstones.clear();
		for (const job of toReset) {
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
	pi.on("session_start", () => resetJobs("Session changed"));
	pi.on("session_tree", () => resetJobs("Session branch changed"));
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
		reconcileCompletedSessions(job.receipt);
		const report = await nestedReport(job.receipt.calls, true, "");
		return attachPendingSessionUsage({
			content: [
				{ type: "text", text: `${header}Cancellation requested; pending work is still winding down.` },
				...(report ? [{ type: "text" as const, text: report }] : []),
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
				text: text + (matches.length ? `\n\nTool interface: ${matches.map(name => `tools.${name}`).join(", ")}. Use describeTool for the arguments.` : ""),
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
			onUpdate?.({ content: [], details: cloneJobDetails(job) });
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
			? `\nCollect or cancel a background script without needing a worker:\n${CODEMODE_OPTIONS_PREFIX} {"job_id": ${JSON.stringify(cancellable.id)}, "cancel": true}\n// cancel`
			: "";
		return attachPendingSessionUsage({
			content: [{
				type: "text",
				text: `All ${maxCodemodeWorkers()} codemode workers are currently occupied by active scripts. The new script did not start and is safe to retry.\n${listLines.join("\n")}${hint}`,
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

		let slotHeld = true;
		const freeSlot = () => {
			if (!slotHeld) return;
			slotHeld = false;
			slots.release();
		};
		const abortedBeforeStart = () => abortBeforeStartMessage(sessionEpoch !== epoch);

		let receipt!: Receipt;
		let job!: BackgroundJob;
		let nested: ExtensionToolContext | undefined;
		let liveUpdate!: AgentToolUpdateCallback<unknown>;
		let onForegroundAbort: (() => void) | undefined;
		let isolatedTool!: ToolDefinition;
		let wrappedCode!: string;
		try {
			if (signal?.aborted || sessionEpoch !== epoch) {
				freeSlot();
				return abortedBeforeStart();
			}
			if (hardDeadline !== undefined && performance.now() >= hardDeadline) {
				freeSlot();
				return timedOutBeforeStart();
			}
			receipt = { direct: buildDirectToolSet(ctx), calls: [], completedSessions: new Set() };
			const jobId = `cm_${++nextJobNumber}`;
			job = {
				id: jobId,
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
				hasSettledError: false,
				collected: false,
				done: undefined as unknown as Promise<AgentToolResult<unknown>>,
			};
			nested = ctx?.tools ? discoveryContext(ctx, receipt, job, recordOrphanUsage) : undefined;
			liveUpdate = (partial) => {
				if (partial.details && typeof partial.details === "object" && "calls" in partial.details && Array.isArray((partial.details as CodemodeToolDetails).calls)) {
					job.lastDetails = partial.details as CodemodeToolDetails;
				}
				for (const waiter of [...job.waiters]) {
					if (!job.detached) {
						waiter.onUpdate?.(partial);
						continue;
					}
					const cb = waiter.onUpdate;
					if (!cb) continue;
					try {
						const maybePromise: unknown = cb(partial);
						if (maybePromise && typeof (maybePromise as PromiseLike<unknown>).then === "function") {
							Promise.resolve(maybePromise).catch(() => {
								if (waiter.onUpdate === cb) waiter.onUpdate = undefined;
							});
						}
					} catch {
						waiter.onUpdate = undefined;
					}
				}
			};
			onForegroundAbort = () => {
				if (!job.detached) {
					job.cancelRequested = true;
					job.controller.abort(signal?.reason ?? new Error("Execution aborted"));
				}
			};
			isolatedTool = createIsolatedExecutor(job);
			signal?.addEventListener("abort", onForegroundAbort, { once: true });
			if (signal?.aborted || sessionEpoch !== epoch) {
				signal?.removeEventListener("abort", onForegroundAbort);
				freeSlot();
				return abortedBeforeStart();
			}
			// Compute remaining hard timeout AFTER all host preparation (tool enumeration, executor creation).
			let remainingTimeoutMs: number | undefined;
			if (hardDeadline !== undefined) {
				remainingTimeoutMs = hardDeadline - performance.now();
				if (remainingTimeoutMs <= 0) {
					signal?.removeEventListener("abort", onForegroundAbort);
					freeSlot();
					return timedOutBeforeStart();
				}
			}
			const effectiveForwardCode = buildForwardCode(parsed, remainingTimeoutMs);
			wrappedCode = wrapScript(effectiveForwardCode, nested, pi);
			if (signal?.aborted || sessionEpoch !== epoch) {
				signal?.removeEventListener("abort", onForegroundAbort);
				freeSlot();
				return abortedBeforeStart();
			}
			if (hardDeadline !== undefined && performance.now() >= hardDeadline) {
				signal?.removeEventListener("abort", onForegroundAbort);
				freeSlot();
				return timedOutBeforeStart();
			}
		} catch (error) {
			if (onForegroundAbort) signal?.removeEventListener("abort", onForegroundAbort);
			freeSlot();
			throw error;
		}

		runningJobs.add(job);
		job.done = (async () => {
			try {
				const raw = await isolatedTool.execute(
					id,
					{ ...input, code: wrappedCode },
					job.controller.signal,
					liveUpdate,
					nested ?? ctx,
				);
				const finalized = await finalizeScriptResult(raw, input.code, receipt, ctx);
				job.finalResult = finalized;
				job.state = job.cancelRequested ? "cancelled" : finalized.isError ? "failed" : "completed";
				job.settled = true;
				return finalized;
			} catch (error) {
				// Preserve synchronous/pre-start rejections while still in foreground; convert late
				// background failures into a failed tool result so they never cause unhandled rejections.
				if (!job.detached) {
					job.settledError = error;
					job.hasSettledError = true;
					job.state = "failed";
					job.settled = true;
					throw error;
				}
				const message = error instanceof Error ? error.message : String(error);
				const failed: AgentToolResult<unknown> = {
					content: [
						{ type: "text", text: `Script failed\nWall time ${formatWallSeconds(job.startedAt)} seconds\nOutput:\n` },
						{ type: "text", text: `Script error:\n${message}` },
					],
					details: cloneJobDetails(job),
					isError: true,
				};
				job.finalResult = failed;
				job.state = "failed";
				job.settled = true;
				return failed;
			} finally {
				runningJobs.delete(job);
				if (job.collected) {
					recordOrphanUsage(addUsage(job.finalResult?.usage, job.unreportedUsage), job.epoch);
					job.unreportedUsage = undefined;
					job.finalResult = undefined;
				}
				for (const wake of [...job.settleWaiters]) wake();
				job.settleWaiters.clear();
				freeSlot();
				pruneSettledJobs();
			}
		})();
		// Prevent unhandled rejections if a detached job fails after the foreground call already returned.
		job.done.catch(() => {});

		const remainingMs = Math.max(0, foregroundDeadline - performance.now());
		try {
			const outcome = remainingMs > 0 || job.settled || Boolean(job.resetReason)
				? await waitForJob(job, remainingMs, signal)
				: { kind: "timeout" as const };
			if (outcome.kind === "settled") {
				if (onForegroundAbort) signal?.removeEventListener("abort", onForegroundAbort);
				job.waiters.length = 0;
				job.collected = true;
				flushPendingStoreEntries(job, true);
				const mergedUsage = addUsage(outcome.value.usage, job.unreportedUsage);
				job.unreportedUsage = undefined;
				return attachPendingSessionUsage(mergedUsage ? { ...outcome.value, usage: mergedUsage } : outcome.value, epoch);
			}
			// If the session/branch reset while we were waiting, do not register this job in the new session.
			if (outcome.kind === "reset" || job.epoch !== sessionEpoch) {
				if (onForegroundAbort) signal?.removeEventListener("abort", onForegroundAbort);
				job.waiters.length = 0;
				job.collected = true;
				job.pendingStoreEntries.length = 0;
				return {
					content: [
						{ type: "text", text: `Script failed\nWall time ${formatWallSeconds(job.startedAt)} seconds\nOutput:\n` },
						{ type: "text", text: "Script error:\nScript aborted: Session changed" },
					],
					details: cloneJobDetails(job),
					isError: true,
				};
			}
			// If foreground signal aborted before timeout fired, wait boundedly for cancellation to settle.
			if (signal?.aborted || job.cancelRequested) {
				job.cancelRequested = true;
				job.pendingStoreEntries.length = 0;
				if (onForegroundAbort) signal?.removeEventListener("abort", onForegroundAbort);
				const settled = await waitForJob(job, CANCEL_SETTLE_GRACE_MS, undefined);
				job.waiters.length = 0;
				job.collected = true;
				if (settled.kind === "settled") {
					const mergedUsage = addUsage(settled.value.usage, job.unreportedUsage);
					job.unreportedUsage = undefined;
					return attachPendingSessionUsage(mergedUsage ? { ...settled.value, usage: mergedUsage } : settled.value, epoch);
				}
				const mergedUsage = job.unreportedUsage;
				job.unreportedUsage = undefined;
				return attachPendingSessionUsage({
					content: [
						{ type: "text", text: `Script failed\nWall time ${formatWallSeconds(job.startedAt)} seconds\nOutput:\n` },
						{ type: "text", text: "Script error:\nScript aborted: Execution aborted" },
					],
					details: cloneJobDetails(job),
					...(mergedUsage ? { usage: mergedUsage } : {}),
					isError: true,
				}, epoch);
			}
			// Foreground budget elapsed: transition cleanly to background and return resumable handle.
			job.detached = true;
			if (onForegroundAbort) signal?.removeEventListener("abort", onForegroundAbort);
			job.waiters.length = 0;
			jobs.set(job.id, job);
			pruneSettledJobs();
			return attachPendingSessionUsage(runningStatusResult(job), epoch);
		} catch (error) {
			if (onForegroundAbort) signal?.removeEventListener("abort", onForegroundAbort);
			job.waiters.length = 0;
			job.collected = true;
			job.pendingStoreEntries.length = 0;
			throw error;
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
				promptGuidelines: undefined,
				async execute(id, params, signal, onUpdate, ctx) {
					const input = params as { code: string };
					const parsed = parsePrimeOptions(input.code);
					const epoch = sessionEpoch;
					if (parsed.kind === "job") {
						return handleJobControl(id, parsed, epoch, signal, onUpdate, ctx);
					}
					if (parsed.kind === "passthrough" || signal?.aborted) {
						const receipt: Receipt = { direct: buildDirectToolSet(ctx), calls: [], completedSessions: new Set() };
						const nested = ctx?.tools ? discoveryContext(ctx, receipt) : undefined;
						const result = await tool.execute(id, { ...input, code: wrapScript(input.code, nested, pi) }, signal, onUpdate, nested ?? ctx);
						return attachPendingSessionUsage(await finalizeScriptResult(result, input.code, receipt, ctx), epoch);
					}
					return runManagedScript(id, input, parsed, epoch, signal, onUpdate, ctx);
				},
			});
		},
	});
	pi.registerToolRenderer((name, next) => {
		const renderers = next();
		const renderResult = renderers?.renderResult;
		if (name !== "codemode" || !renderResult) return renderers;
		return {
			...renderers,
			renderResult(result, options, theme, context) {
				const details = result.details as CodemodeToolDetails | undefined;
				const calls = details?.calls?.map(call => formatTerminalCall(call, theme));
				const content = options.isPartial ? result.content : result.content.map(item => {
					if (item.type !== "text") return item;
					return { ...item, text: formatOutput(item.text, theme) };
				});
				return renderResult({ ...result, content, details: calls ? { ...details, calls } : details }, options, theme, context);
			},
		};
	});
}
