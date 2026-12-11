import type { Usage } from "@earendil-works/pi-ai";
import { createCodemodeExtension, type AgentToolResult, type AgentToolUpdateCallback, type CodemodeToolDetails, type ExtensionAPI, type ExtensionToolContext, type ToolDefinition, type ToolInfo, type ToolLoadout } from "@earendil-works/pi-coding-agent";
import { closestToolNames, compactArgumentError, scriptDiagnostic, toolErrorHint } from "../tool-diagnostics.ts";
import { configureToolMode, defaultToolOptions } from "../tool-mode.ts";
import {
	activeWaiter, addUsage, discoveryContext, maxCodemodeWorkers, runningStatusResult, scriptPreview, waitForJob,
	type BackgroundJob, type JobState, type JobTombstone, type JobWaiter,
} from "./jobs.ts";
import {
	alignTruncation, buildForwardCode, CANCEL_SETTLE_GRACE_MS, CODEMODE_OPTIONS_PREFIX, DEFAULT_CODEMODE_YIELD_MS,
	MAX_RETAINED_JOBS, parsePrimeOptions, scriptDescription, type ParsedCode,
} from "./options.ts";
import {
	awaitPendingCalls, formatWallSeconds, inFlight, nestedReport, scriptIdentifier,
	withSessionManager, wrapScript, type Receipt,
} from "./receipt.ts";
import { formatOutput, formatTerminalCall } from "./render.ts";

export { DEFAULT_CODEMODE_YIELD_MS };

// Replaces Pi's built-in codemode automatically; disable "-builtin:codemode" to silence the startup notice.
export default function codemode(pi: ExtensionAPI): void {
	const jobs = new Map<string, BackgroundJob>();
	const runningJobs = new Set<BackgroundJob>();
	const tombstones = new Map<string, JobTombstone>();
	const slotQueue: Array<{ tryGrant: () => boolean; cancelReset: () => void }> = [];
	let reservedSlots = 0;
	let sessionEpoch = 0;
	let pendingSessionUsage: Usage | undefined;
	let nextJobNumber = 0;
	// Direct tool declaration signatures written into sections.codemode on the last before_agent_start (mode: "only").
	const sectionWrittenTools = new Map<string, string>();

	const toolDeclarationSignature = (
		description: string,
		parameters: unknown,
		outputSchema: unknown,
		promptGuidelines: readonly string[] | undefined,
	): string => {
		const encode = (value: unknown) => {
			try { return JSON.stringify(value) ?? ""; } catch { return ""; }
		};
		return `${description}\0${encode(parameters)}\0${encode(outputSchema ?? null)}\0${encode(promptGuidelines ?? [])}`;
	};

	const drainSlotQueue = () => {
		while (reservedSlots < maxCodemodeWorkers() && slotQueue.length > 0) {
			const next = slotQueue.shift()!;
			if (next.tryGrant()) reservedSlots++;
		}
	};

	const releaseSlot = () => {
		reservedSlots = Math.max(0, reservedSlots - 1);
		drainSlotQueue();
	};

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
		tombstones.delete(id);
		tombstones.set(id, { id, outcome, preview });
		while (tombstones.size > MAX_RETAINED_JOBS) {
			const oldest = tombstones.keys().next().value;
			if (oldest === undefined) break;
			tombstones.delete(oldest);
		}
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
		for (const queued of slotQueue.splice(0)) queued.cancelReset();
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

	const renderHiddenDirectSection = (loadout: ToolLoadout, hidden: readonly string[]): string | undefined => {
		if (!hidden.length) return undefined;
		const hiddenSet = new Set(hidden);
		const registered = new Map(pi.getAllTools().map(item => [item.name, item]));
		const tools: ToolInfo[] = loadout.declared
			.filter(item => hiddenSet.has(item.name))
			.map(item => {
				const existing = registered.get(item.name);
				return {
					...existing,
					name: item.name,
					description: item.description,
					parameters: item.parameters,
					outputSchema: item.outputSchema,
					promptGuidelines: [...loadout.getPromptGuidelines(item.name)],
					exposure: loadout.getExposure(item.name),
					namespace: loadout.getNamespace(item.name),
					sourceInfo: existing?.sourceInfo ?? {
						path: `builtin:${item.name}`,
						source: "builtin",
						scope: "temporary",
						origin: "top-level",
					},
				};
			});
		if (!tools.length) return undefined;
		let onBeforeStart: ((event: { systemPromptOptions: { sections: Record<string, string> } }) => void) | undefined;
		createCodemodeExtension({ mode: "only", inlineBudget: 0 })({
			...pi,
			getSettings: () => ({} as ReturnType<ExtensionAPI["getSettings"]>),
			getAllTools: () => tools,
			getActiveTools: () => ["codemode", ...tools.map(item => item.name)],
			registerTool: () => {},
			on: ((event: string, handler: unknown) => {
				if (event === "before_agent_start") onBeforeStart = handler as typeof onBeforeStart;
				return () => {};
			}) as ExtensionAPI["on"],
		});
		const sections: Record<string, string> = {};
		onBeforeStart?.({ systemPromptOptions: { sections } });
		return sections.codemode;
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

	const deliverSettledJob = (job: BackgroundJob, note?: string): AgentToolResult<unknown> => {
		if (job.collected || !job.finalResult) {
			return attachPendingSessionUsage({
				content: [{ type: "text", text: `Background script ${job.id} (${job.state}) result was already delivered.` }],
				details: { calls: job.lastDetails.calls.map(call => ({ ...call })) },
			}, job.epoch);
		}
		job.collected = true;
		const tracked = jobs.get(job.id) === job && job.epoch === sessionEpoch;
		if (tracked) {
			jobs.delete(job.id);
			recordTombstone(job.id, job.state, job.preview);
		}
		if (tracked && !job.cancelRequested && job.state === "completed") {
			for (const entry of job.pendingStoreEntries.splice(0)) {
				pi.appendEntry?.(entry.customType, entry.data);
			}
		} else {
			job.pendingStoreEntries.length = 0;
		}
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
		if (job.collected) {
			return attachPendingSessionUsage({
				content: [{ type: "text", text: `Background script ${job.id} (${job.state}) result was already delivered.` }],
				details: { calls: job.lastDetails.calls.map(call => ({ ...call })) },
			}, job.epoch);
		}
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
		for (const call of job.receipt.calls) {
			if (call.running && call.sessionId !== undefined && job.receipt.completedSessions.has(call.sessionId)) {
				call.running = false;
				call.summary = undefined;
			}
		}
		const report = await nestedReport(job.receipt.calls, true, "");
		return attachPendingSessionUsage({
			content: [
				{ type: "text", text: `${header}Cancellation requested; pending work is still winding down.` },
				...(report ? [{ type: "text" as const, text: report }] : []),
			],
			details: { calls: job.lastDetails.calls.map(call => ({ ...call })) },
			...(mergedUsage ? { usage: mergedUsage } : {}),
		}, job.epoch);
	};

	const acquireWorkerSlot = (
		foregroundDeadline: number,
		hardDeadline: number | undefined,
		epoch: number,
		signal?: AbortSignal,
	): "admitted" | Promise<"admitted" | "busy" | "timeout" | "aborted" | "reset"> => {
		if (signal?.aborted) return Promise.resolve("aborted");
		if (sessionEpoch !== epoch) return Promise.resolve("reset");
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
			const finish = (outcome: "admitted" | "busy" | "timeout" | "aborted" | "reset") => {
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
					if (sessionEpoch !== epoch) { finish("reset"); return false; }
					const now = performance.now();
					if (hardDeadline !== undefined && now >= hardDeadline) { finish("timeout"); return false; }
					if (now >= foregroundDeadline) { finish("busy"); return false; }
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
		for (const call of receipt.calls) {
			if (call.running && call.sessionId !== undefined && receipt.completedSessions.has(call.sessionId)) {
				call.running = false;
				call.summary = undefined;
			}
		}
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
			return { ...item, text: text
				+ (matches.length ? `\n\nTool interface: ${matches.map(name => `tools.${name}`).join(", ")}. Use describeTool for the arguments.` : "") };
		});
		const report = await nestedReport(receipt.calls, !!result.isError, content.filter(item => item.type === "text").map(item => item.text).join("\n"));
		if (report) content.push({ type: "text", text: report });
		if (footer) content.filter(item => item.type === "text").at(-1)!.text += footer;
		return { ...result, content };
	};

	createCodemodeExtension({
		get mode() { return mode.mode; },
	})({
		...pi,
		on: ((event: string, handler: (...args: unknown[]) => unknown) => {
			if (event === "before_agent_start") {
				return (pi.on as (event: string, handler: (...args: unknown[]) => unknown) => unknown)(event, (...args: unknown[]) => {
					const result = handler(...args);
					sectionWrittenTools.clear();
					const active = new Set(pi.getActiveTools());
					const written = (args[0] as { systemPromptOptions?: { sections?: Record<string, string> } } | undefined)?.systemPromptOptions?.sections?.codemode;
					if (typeof written === "string" && active.has("codemode") && mode.mode === "only") {
						for (const info of pi.getAllTools()) {
							if (info.exposure === "direct" && active.has(info.name)) {
								sectionWrittenTools.set(
									info.name,
									toolDeclarationSignature(info.description, info.parameters, info.outputSchema, info.promptGuidelines),
								);
							}
						}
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
					const prepared = tool.prepareLoadout?.(loadout);
					const description = prepared?.descriptions?.[tool.name] ?? tool.description;
					const docs = scriptDescription(description);
					const hidden = prepared?.hiddenDeclarations ?? [];
					// before_agent_start writes direct tool declarations into sections.codemode when
					// mode is "only". If a mid-run model switch flips "on" -> "only", prepareLoadout runs before
					// before_agent_start, or hidden direct tools/schemas change mid-run, attach only the missing
					// or updated declarations here so the model never loses hidden tool docs without duplicating them.
					const declaredByName = new Map(loadout.declared.map(item => [item.name, item]));
					const missingHidden = mode.mode === "only"
						? hidden.filter(name => {
							const item = declaredByName.get(name);
							if (!item) return false;
							const sig = toolDeclarationSignature(item.description, item.parameters, item.outputSchema, loadout.getPromptGuidelines(name));
							return sectionWrittenTools.get(name) !== sig;
						})
						: [];
					const fallbackSection = missingHidden.length > 0 ? renderHiddenDirectSection(loadout, missingHidden) : undefined;
					const missingSet = new Set(missingHidden);
					const hasWrittenHidden = hidden.some(name => !missingSet.has(name) && sectionWrittenTools.has(name));
					const callableNames = new Set(loadout.callable.map(item => item.name));
					const removedWritten = mode.mode === "only"
						? [...sectionWrittenTools.keys()].filter(name => !callableNames.has(name))
						: [];
					const removedNote = removedWritten.length > 0 ? ` No longer callable this turn: ${removedWritten.join(", ")}.` : "";
					const discoverHint = "Discover other callable APIs with `api(...)` or `searchTools(query)`.";
					// A mid-run model switch rebuilds descriptions but reuses the system prompt rules,
					// so routing that depends on the tool surface lives here and the rule below fits both.
					const routing = mode.mode === "only"
						? (fallbackSection && hasWrittenHidden
							? `Use codemode for routine calls to the tools in the \`codemode\` section and listed below, batching independent calls in one script. ${discoverHint}`
							: fallbackSection
								? `Use codemode for routine calls to the tools listed below, batching independent calls in one script. ${discoverHint}`
								: `Use codemode for routine calls to the tools in the \`codemode\` section, batching independent calls in one script. ${discoverHint}`) + removedNote
						: "Call other tools directly for straightforward calls and independent parallel work. Use codemode for dependent chains, filtering, and aggregation.";
					const fullDescription = fallbackSection ? `${routing}\n\n${docs}\n\n${fallbackSection}` : `${routing}\n\n${docs}`;
					return { ...prepared, descriptions: { ...prepared?.descriptions, [tool.name]: fullDescription } };
				},
				promptGuidelines: undefined,
				async execute(id, params, signal, onUpdate, ctx) {
					const input = params as { code: string };
					const parsed = parsePrimeOptions(input.code);
					const epoch = sessionEpoch;

					// Host-managed control calls (collect / wait / cancel) use zero QuickJS workers.
					if (parsed.kind === "job") {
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
							job.controller.abort(new Error(`Background script ${job.id} cancelled`));
							job.activeCollectors++;
							try {
								const settled = await waitForJob(job, CANCEL_SETTLE_GRACE_MS, signal).catch(() => ({ kind: "timeout" as const }));
								if (settled.kind === "reset" || job.epoch !== sessionEpoch) {
									return {
										content: [{ type: "text", text: `Background script ${job.id} was cancelled because the session or branch changed.` }],
										details: { calls: job.lastDetails.calls.map(call => ({ ...call })) },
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
						onUpdate?.({ content: [], details: { calls: job.lastDetails.calls.map(call => ({ ...call })) } });
						try {
							const waited = await waitForJob(job, parsed.yieldTimeMs, signal);
							if (waited.kind === "reset" || job.epoch !== sessionEpoch) {
								return {
									content: [{ type: "text", text: `Background script ${job.id} was cancelled because the session or branch changed.` }],
									details: { calls: job.lastDetails.calls.map(call => ({ ...call })) },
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
					}

					// Let upstream parse/reject invalid or empty inputs immediately without allocating a job.
					if (parsed.kind === "passthrough" || signal?.aborted) {
						const active = new Set(ctx?.tools ? pi.getActiveTools() : []);
						const direct = new Set((ctx?.tools ? pi.getAllTools() : []).filter(t => active.has(t.name)
							&& (t.exposure === "deferred" || (mode.mode === "on" && t.exposure === "direct"))).map(t => t.name));
						const receipt: Receipt = { direct, calls: [], completedSessions: new Set() };
						const nested = ctx?.tools ? discoveryContext(ctx, receipt) : undefined;
						const result = await tool.execute(id, { ...input, code: wrapScript(input.code, nested, pi) }, signal, onUpdate, nested ?? (ctx && withSessionManager(ctx)));
						return attachPendingSessionUsage(await finalizeScriptResult(result, input.code, receipt, ctx), epoch);
					}

					const startedAt = performance.now();
					const foregroundDeadline = startedAt + parsed.yieldTimeMs;
					const hardDeadline = parsed.timeoutMs !== undefined ? startedAt + parsed.timeoutMs : undefined;
					const slotResult = acquireWorkerSlot(foregroundDeadline, hardDeadline, epoch, signal);
					const admission = typeof slotResult === "string" ? slotResult : await slotResult;
					if (admission === "aborted" || admission === "reset") {
						const reason = admission === "reset" ? "Session or branch changed before script started" : signal?.reason;
						const message = reason instanceof Error ? reason.message : typeof reason === "string" ? reason : "Execution aborted";
						return attachPendingSessionUsage({
							content: [
								{ type: "text", text: `Script failed\nWall time ${formatWallSeconds(startedAt)} seconds\nOutput:\n` },
								{ type: "text", text: `Script error:\nScript aborted: ${message}\n\nThe script did not start.` },
							],
							details: { calls: [] },
							isError: true,
						}, epoch);
					}
					if (admission === "timeout") {
						return attachPendingSessionUsage({
							content: [
								{ type: "text", text: `Script failed\nWall time ${formatWallSeconds(startedAt)} seconds\nOutput:\n` },
								{ type: "text", text: `Script error:\nScript timed out: Execution timed out after ${parsed.timeoutMs} ms while waiting for a free codemode worker\n\nThe script did not start.` },
							],
							details: { calls: [] },
							isError: true,
						}, epoch);
					}
					if (admission === "busy") {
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
						const list = listLines.join("\n");
						const cancellable = sameEpoch.find(job => job.detached && jobs.has(job.id));
						const hint = cancellable
							? `\nCollect or cancel a background script without needing a worker:\n${CODEMODE_OPTIONS_PREFIX} {"job_id": ${JSON.stringify(cancellable.id)}, "cancel": true}\n// cancel`
							: "";
						return attachPendingSessionUsage({
							content: [{
								type: "text",
								text: `All ${maxCodemodeWorkers()} codemode workers are currently occupied by active scripts. The new script did not start and is safe to retry.\n${list}${hint}`,
							}],
							details: { calls: [] },
							isError: true,
						}, epoch);
					}

					let slotHeld = true;
					const freeSlot = () => {
						if (!slotHeld) return;
						slotHeld = false;
						releaseSlot();
					};
					const abortedBeforeStart = () => {
						const reason = sessionEpoch !== epoch ? "Session or branch changed before script started" : signal?.reason;
						const message = reason instanceof Error ? reason.message : typeof reason === "string" ? reason : "Execution aborted";
						return attachPendingSessionUsage({
							content: [
								{ type: "text", text: `Script failed\nWall time ${formatWallSeconds(startedAt)} seconds\nOutput:\n` },
								{ type: "text", text: `Script error:\nScript aborted: ${message}\n\nThe script did not start.` },
							],
							details: { calls: [] },
							isError: true,
						}, epoch);
					};
					const timedOutBeforeStart = () => attachPendingSessionUsage({
						content: [
							{ type: "text", text: `Script failed\nWall time ${formatWallSeconds(startedAt)} seconds\nOutput:\n` },
							{ type: "text", text: `Script error:\nScript timed out: Execution timed out after ${parsed.timeoutMs} ms while waiting for a free codemode worker\n\nThe script did not start.` },
						],
						details: { calls: [] },
						isError: true,
					}, epoch);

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
						const active = new Set(ctx?.tools ? pi.getActiveTools() : []);
						const direct = new Set((ctx?.tools ? pi.getAllTools() : []).filter(t => active.has(t.name)
							&& (t.exposure === "deferred" || (mode.mode === "on" && t.exposure === "direct"))).map(t => t.name));
						receipt = { direct, calls: [], completedSessions: new Set() };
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
							if (partial.details && typeof partial.details === "object" && "calls" in partial.details) {
								job.lastDetails = partial.details as CodemodeToolDetails;
							}
							for (const waiter of [...job.waiters]) waiter.onUpdate?.(partial);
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
								nested ?? (ctx && withSessionManager(ctx)),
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
								details: { calls: job.lastDetails.calls.map(call => ({ ...call })) },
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
							if (!job.cancelRequested && job.epoch === sessionEpoch && job.state === "completed") {
								for (const entry of job.pendingStoreEntries.splice(0)) {
									pi.appendEntry?.(entry.customType, entry.data);
								}
							} else {
								job.pendingStoreEntries.length = 0;
							}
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
								details: { calls: job.lastDetails.calls.map(call => ({ ...call })) },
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
								details: { calls: job.lastDetails.calls.map(call => ({ ...call })) },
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
