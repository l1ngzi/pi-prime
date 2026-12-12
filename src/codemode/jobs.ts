import type { Usage } from "@earendil-works/pi-ai";
import type { AgentToolResult, AgentToolUpdateCallback, CodemodeToolDetails, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { compactArgumentError } from "../tool-diagnostics.ts";
import { searchDescription } from "../tool-discovery.ts";
import { addUsage } from "../utils.ts";
import { CODEMODE_OPTIONS_PREFIX, DEFAULT_CODEMODE_YIELD_MS } from "./options.ts";
import {
	fileOutcome, formatWallSeconds, inFlight, nestedOutcome, READ_ONLY_TOOLS, recordTerminalResult,
	summarizeLiveCalls, terminalNextStep, UNKNOWN_OUTCOME,
	type NestedCall, type Receipt,
} from "./receipt.ts";

type SlotAdmissionOutcome = "admitted" | "busy" | "timeout" | "aborted" | "reset";

export function maxCodemodeWorkers(): number {
	const value = Number(process.env.PI_CODEMODE_MAX_WORKERS);
	return Number.isInteger(value) && value > 0 ? value : 2;
}

export function createWorkerSlotPool(getEpoch: () => number) {
	const slotQueue: Array<{ tryGrant: () => boolean; cancelReset: () => void }> = [];
	let reservedSlots = 0;

	const drainSlotQueue = () => {
		while (reservedSlots < maxCodemodeWorkers() && slotQueue.length > 0) {
			const next = slotQueue.shift()!;
			if (next.tryGrant()) reservedSlots++;
		}
	};

	return {
		release() {
			reservedSlots = Math.max(0, reservedSlots - 1);
			drainSlotQueue();
		},
		cancelQueued() {
			for (const queued of slotQueue.splice(0)) queued.cancelReset();
		},
		acquire(
			foregroundDeadline: number,
			hardDeadline: number | undefined,
			epoch: number,
			signal?: AbortSignal,
		): "admitted" | Promise<SlotAdmissionOutcome> {
			if (signal?.aborted) return Promise.resolve("aborted");
			if (getEpoch() !== epoch) return Promise.resolve("reset");
			const now = performance.now();
			if (hardDeadline !== undefined && now >= hardDeadline) return Promise.resolve("timeout");
			// Synchronous atomic fast-path: reserve immediately without yielding to the microtask queue.
			if (reservedSlots < maxCodemodeWorkers() && slotQueue.length === 0) {
				reservedSlots++;
				return "admitted";
			}
			const expiresByHardTimeout = hardDeadline !== undefined && hardDeadline <= foregroundDeadline;
			const admitDeadline = expiresByHardTimeout ? hardDeadline : foregroundDeadline;
			const remaining = admitDeadline - now;
			if (remaining <= 0) {
				return Promise.resolve(expiresByHardTimeout ? "timeout" : "busy");
			}
			return new Promise(resolve => {
				let done = false;
				const cleanup = () => {
					clearTimeout(timer);
					signal?.removeEventListener("abort", onAbort);
					const index = slotQueue.indexOf(entry);
					if (index >= 0) slotQueue.splice(index, 1);
				};
				const finish = (outcome: SlotAdmissionOutcome) => {
					if (done) return;
					done = true;
					cleanup();
					resolve(outcome);
				};
				const onAbort = () => finish("aborted");
				const timer = setTimeout(() => {
					finish(expiresByHardTimeout || (hardDeadline !== undefined && performance.now() >= hardDeadline) ? "timeout" : "busy");
				}, Math.ceil(remaining));
				const entry = {
					tryGrant(): boolean {
						if (done) return false;
						if (signal?.aborted) { finish("aborted"); return false; }
						if (getEpoch() !== epoch) { finish("reset"); return false; }
						const current = performance.now();
						if (hardDeadline !== undefined && current >= hardDeadline) { finish("timeout"); return false; }
						if (current >= foregroundDeadline) { finish("busy"); return false; }
						finish("admitted");
						return true;
					},
					cancelReset() {
						finish("reset");
					},
				};
				slotQueue.push(entry);
				signal?.addEventListener("abort", onAbort, { once: true });
			});
		},
	};
}

export function scriptPreview(code: string): string {
	const lines = code.split(/\r?\n/);
	const body = lines[0]?.trimStart().startsWith(CODEMODE_OPTIONS_PREFIX) ? lines.slice(1) : lines;
	const first = body.map(line => line.trim()).find(line => line && !line.startsWith("//"));
	return (first ?? "(script)").replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 80);
}

export type JobWaiter = {
	callId: string;
	onUpdate?: AgentToolUpdateCallback<unknown>;
	ctx?: ExtensionToolContext;
};

type BufferedEntry = { customType: string; data: unknown };
type JobState = "running" | "completed" | "failed" | "cancelled";

export interface BackgroundJob {
	id: string;
	epoch: number;
	startedAt: number;
	timeoutMs?: number;
	hardDeadline?: number;
	preview: string;
	controller: AbortController;
	receipt: Receipt;
	lastDetails: CodemodeToolDetails;
	waiters: JobWaiter[];
	settleWaiters: Set<() => void>;
	activeCollectors: number;
	resetReason?: string;
	detached: boolean;
	cancelRequested: boolean;
	evicted: boolean;
	pendingStoreEntries: BufferedEntry[];
	unreportedUsage?: Usage;
	state: JobState;
	settled: boolean;
	settledError?: unknown;
	hasSettledError: boolean;
	finalResult?: AgentToolResult<unknown>;
	collected: boolean;
	done: Promise<AgentToolResult<unknown>>;
}

export interface JobTombstone {
	id: string;
	outcome: string;
	preview: string;
}

function activeWaiter(job: BackgroundJob): JobWaiter | undefined {
	for (let i = job.waiters.length - 1; i >= 0; i--) {
		if (job.waiters[i]!.ctx) return job.waiters[i];
	}
	return job.waiters.at(-1);
}

export function discoveryContext(
	ctx: ExtensionToolContext,
	receipt: Receipt,
	job?: BackgroundJob,
	onOrphanUsage?: (usage: Usage, epoch: number) => void,
): ExtensionToolContext {
	const executeTool: ExtensionToolContext["executeTool"] = async (name, args, options) => {
		const owner = job ? activeWaiter(job) : undefined;
		const runCtx = owner?.ctx ?? ctx;
		const ownerCallId = owner?.callId;
		const parameters = args as { path?: unknown; session_id?: unknown } | undefined;
		const filePath = (name === "write" || name === "edit") && typeof parameters?.path === "string" ? parameters.path : undefined;
		const sessionId = name === "write_stdin" && typeof parameters?.session_id === "number" ? parameters.session_id : undefined;
		const terminalTool = name === "exec_command" || name === "write_stdin";
		const summary = terminalTool
			? `${UNKNOWN_OUTCOME}. ${terminalNextStep("terminal_sessions", '{action:"list"}', receipt.direct)}` : UNKNOWN_OUTCOME;
		const call: NestedCall = { name, summary, sessionId };
		// Reconcile only sessions already known when the snapshot was requested.
		const trackedSessions = name === "terminal_sessions" ? receipt.calls.flatMap(call => call.sessionId ?? []) : undefined;
		receipt.calls.push(call);
		try {
			const outcome = await runCtx.executeTool(name, args, {
				...options,
				onUpdate(partial) {
					const terminal = recordTerminalResult(receipt, call, partial);
					const summary = nestedOutcome(name, { result: partial, isError: false }, receipt.direct);
					if (summary || terminal) {
						call.summary = summary;
						call.running = terminal?.session_id !== undefined;
					}
					options?.onUpdate?.(partial);
				},
			});
			call.id = outcome.toolCall?.id;
			const { result, isError } = outcome;
			// If this nested call finished after its originating parent call detached (or started while detached),
			// AgentSession's takeRecord(ownerCallId) will never see result.usage; preserve it for delivery on collect.
			if (job && result.usage) {
				const stillAttachedToOwner = ownerCallId !== undefined && job.waiters.some(waiter => waiter.callId === ownerCallId);
				if (!stillAttachedToOwner) {
					if (job.collected || job.evicted) onOrphanUsage?.(result.usage, job.epoch);
					else job.unreportedUsage = addUsage(job.unreportedUsage, result.usage);
				}
			}
			const terminal = recordTerminalResult(receipt, call, result);
			call.status = isError ? "error" : "ok";
			const state = result.structuredContent;
			if (trackedSessions && !isError && state && typeof state === "object") {
				if ("closed_session_id" in state && typeof state.closed_session_id === "number") receipt.completedSessions.add(state.closed_session_id);
				if ("sessions" in state && Array.isArray(state.sessions)) {
					const running = new Set(state.sessions.filter(session => session.status === "running").map(session => session.session_id));
					for (const id of trackedSessions) if (!running.has(id)) receipt.completedSessions.add(id);
				}
			}
			// Cancellation can omit the recovery data already reported in a partial result.
			if (!(isError && !state && call.terminal)) {
				call.summary = nestedOutcome(name, outcome, receipt.direct);
				call.running = terminal?.session_id !== undefined;
				if (!isError && filePath) call.summary = fileOutcome(result.details, filePath);
				else if (!isError && !terminal && !READ_ONLY_TOOLS.has(name)) {
					call.summary = result.content.find(part => part.type === "text")?.text.slice(0, 500).trim();
				}
			}
			const content = outcome.isError ? outcome.result.content.map(part => part.type === "text" ? { ...part, text: compactArgumentError(part.text, name) } : part) : outcome.result.content;
			return { ...outcome, result: { ...outcome.result, content } };
		} catch (error) {
			call.status = "error";
			call.summary = compactArgumentError(error instanceof Error ? error.message : String(error), name).slice(0, 700);
			throw error;
		} finally {
			// Pi aborts pending calls when its sandbox closes, before tool.execute returns.
			call.late = options?.signal?.aborted || !!receipt.onSettled;
			if (!inFlight(receipt)) receipt.onSettled?.();
		}
	};
	return Object.create(ctx, {
		executeTool: { value: executeTool },
		// Pi 1.10 looks up tools again when a pending namespace becomes ready mid-script.
		tools: { get: () => ctx.tools.map(tool => ({ ...tool, description: searchDescription(tool) })) },
	}) as ExtensionToolContext;
}


export function runningStatusResult(job: BackgroundJob, options: { waitCancelled?: boolean } = {}): AgentToolResult<unknown> {
	const wall = formatWallSeconds(job.startedAt);
	const heading = options.waitCancelled
		? "Wait cancelled; script still running in background"
		: "Script running in background";
	const meta = [`Wall time ${wall} seconds · job_id=${job.id}`];
	if (job.timeoutMs !== undefined && job.hardDeadline !== undefined) {
		const remaining = Math.max(0, job.hardDeadline - performance.now());
		meta.push(`Hard timeout: ${(remaining / 1000).toFixed(1)}s remaining (timeout_ms=${job.timeoutMs})`);
	}
	const activity = summarizeLiveCalls(job.receipt);
	const lines = [
		heading,
		meta.join(" · "),
		...(activity ? [`Progress: ${activity}`] : []),
		"Continue other work, or wait/collect the final result later with codemode:",
		`${CODEMODE_OPTIONS_PREFIX} {"job_id": ${JSON.stringify(job.id)}, "yield_time_ms": ${DEFAULT_CODEMODE_YIELD_MS}}`,
		"// wait",
		"To cancel this background script:",
		`${CODEMODE_OPTIONS_PREFIX} {"job_id": ${JSON.stringify(job.id)}, "cancel": true}`,
		"// cancel",
	];
	return {
		content: [{ type: "text", text: lines.join("\n") }],
		details: { calls: job.lastDetails.calls.map(call => ({ ...call })) },
	};
}

/** Wait for job settlement without attaching a permanent .then() handler to job.done. */
export function waitForJob(
	job: BackgroundJob,
	waitMs: number,
	signal?: AbortSignal,
): Promise<{ kind: "settled"; value: AgentToolResult<unknown> } | { kind: "timeout" } | { kind: "aborted" } | { kind: "reset"; reason: string }> {
	if (job.resetReason) return Promise.resolve({ kind: "reset", reason: job.resetReason });
	if (job.settled) {
		if (job.hasSettledError) return Promise.reject(job.settledError);
		return Promise.resolve({ kind: "settled", value: job.finalResult! });
	}
	if (signal?.aborted) return Promise.resolve({ kind: "aborted" });
	return new Promise((resolve, reject) => {
		let finished = false;
		const cleanup = () => {
			clearTimeout(timer);
			job.settleWaiters.delete(onSettled);
			signal?.removeEventListener("abort", onAbort);
		};
		const onSettled = () => {
			if (finished) return;
			finished = true;
			cleanup();
			if (job.resetReason) resolve({ kind: "reset", reason: job.resetReason });
			else if (job.hasSettledError) reject(job.settledError);
			else resolve({ kind: "settled", value: job.finalResult! });
		};
		const onAbort = () => {
			if (finished) return;
			finished = true;
			cleanup();
			resolve({ kind: "aborted" });
		};
		const timer = setTimeout(() => {
			if (finished) return;
			finished = true;
			cleanup();
			resolve({ kind: "timeout" });
		}, Math.ceil(Math.max(0, waitMs)));
		job.settleWaiters.add(onSettled);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}
