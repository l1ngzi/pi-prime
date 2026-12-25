import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { archiveText } from "../artifacts.ts";
import type { FileMutationOutcome } from "../file-contract.ts";
import type { TerminalOutput } from "../terminal/runtime.ts";
import { compactArgumentError } from "../tool-diagnostics.ts";
import { parseToolQuery } from "../tool-discovery.ts";
import { isTerminalOutput } from "./render.ts";

// QuickJS freezes its built-ins. Scope output adapters to this script instead:
// Errors keep their fields. text/console/return preserve ordinary data; image() opts into decoding.
const serializeOutput = `(value, asText = false, safeFallback = true) => {
	if (value === null || (typeof value !== "object" && typeof value !== "function")) return value;
	const toErrorPlain = item => {
		const error = { ...item, name: item.name, message: item.message };
		for (const key of ["cause", "errors"]) if (key in item) error[key] = item[key];
		return error;
	};
	try {
		const errors = new WeakMap();
		const json = JSON.stringify(value, (_key, item) => {
			if (!(item instanceof Error)) return item;
			let error = errors.get(item);
			if (!error) { error = toErrorPlain(item); errors.set(item, error); }
			return error;
		});
		return json === undefined ? value : !asText && json.startsWith('"') ? JSON.parse(json) : json;
	} catch (error) {
		if (!safeFallback) throw error;
		const stack = new WeakSet();
		const sanitize = item => {
			if (typeof item === "bigint") return String(item) + "n";
			if (item === null || typeof item !== "object") return item;
			if (stack.has(item)) return "[Circular]";
			stack.add(item);
			try {
				if (typeof item.toJSON === "function") return sanitize(item.toJSON());
				if (Array.isArray(item)) return item.map(sanitize);
				const source = item instanceof Error ? toErrorPlain(item) : item;
				const copy = Object.create(null);
				for (const key of Object.keys(source)) copy[key] = sanitize(source[key]);
				return copy;
			} finally { stack.delete(item); }
		};
		const json = JSON.stringify(sanitize(value));
		return json ?? String(value);
	}
}`.replace(/\n\s*/g, " ");
const identifierPattern = /^[^A-Za-z_$]|[^A-Za-z0-9_$]/gu;
export const scriptIdentifier = (name: string) => name.replace(identifierPattern, "_") || "_";
// Keep explicit lists in query order, looking up only the pending namespaces they name.
// Capability searches use Pi's ranker without waiting on unrelated connections.
const searchScope = `(index, knownNames, pending, rank, identifier, parseQuery) => async (query, options) => {
	if (typeof query !== "string" || (options?.namespace != null && typeof options.namespace !== "string")
		|| !Number.isInteger(options?.limit ?? 8) || (options?.limit ?? 8) <= 0) return rank(query, options);
	const inScope = namespaces => !options?.namespace || namespaces?.some(name => identifier(name) === identifier(options.namespace));
	const known = new Set([...knownNames, ...index.flatMap(tool => [tool.name, tool.id])]);
	const matches = (ns, name) => name.startsWith(identifier(ns[0]) + "__");
	const { names, explicit } = parseQuery(query, { has: name => known.has(name) || pending.some(ns => matches(ns, name)) });
	if (!explicit) return rank(query, options);
	const candidates = index.filter(tool => inScope(tool.namespaces));
	const wanted = pending.filter(ns => inScope(ns) && names.some(name => matches(ns, name)));
	await Promise.all(wanted.map(async ns => {
		const live = await globalThis.describeNamespace(ns[0]);
		for (const id of live?.tools ?? []) candidates.push({ name: id, id });
	}));
	const exact = [...new Set(names.flatMap(term => candidates.filter(tool => tool.name === term || tool.id === term).map(tool => tool.id)))];
	const unavailable = names.filter(term => !candidates.some(tool => tool.name === term || tool.id === term));
	const scope = options?.namespace ? "namespace " + JSON.stringify(options.namespace) : "this script";
	if (unavailable.length) globalThis.console.warn("Tools unavailable in " + scope + ": " + unavailable.join(", ") + ". Check the names or search for the capability separately.");
	return Promise.all(exact.slice(0, options?.limit ?? 8).map(async name => ({ name, description: await globalThis.describeTool(name) })));
}`.replace(/\n\s*/g, " ");

const outputScope = `return await (async (__piPrimeSerializeOutput, searchTools) => {
	let storeChanged = false;
	const store = (key, value) => {
		if (key === "__proto__") throw new Error('store() key "__proto__" is not supported.');
		const result = globalThis.store(key, value);
		storeChanged = true;
		return result;
	};
	const image = value => {
		if (value && typeof value === "object" && !("type" in value) && Array.isArray(value.content)) {
			const blocks = value.content.filter(part => part && typeof part === "object" && part.type === "image");
			if (blocks.length) { let last; for (const block of blocks) last = globalThis.image(block); return last; }
		}
		return globalThis.image(typeof value === "string" && !/^[a-z][a-z0-9+.-]*:/i.test(value) ? { type: "image", data: value } : value);
	};
	const describeTool = async name => {
		const description = await globalThis.describeTool(name);
		if (description === undefined) {
			const hint = "Use searchTools or api(...) to find a callable tool.";
			throw new Error("Tool " + JSON.stringify(name) + " is not available in this script. " + hint);
		}
		return description;
	};
	const text = value => globalThis.text(__piPrimeSerializeOutput(value, true));
	const console = Object.freeze(Object.fromEntries(["log", "info", "warn", "error", "debug"].map(
		level => [level, (...args) => globalThis.console[level](...args.map(value => {
			if (value instanceof Error) return value;
			try { return __piPrimeSerializeOutput(value, true, false); } catch { return value; }
		}))]
	)));
	try { return __piPrimeSerializeOutput(await (async () => {`.replace(/\n\s*/g, " ");

export function wrapScript(body: string, ctx: ExtensionToolContext | undefined, pi: ExtensionAPI): string {
	// Put user code on its own line, preserving columns and directive prologues.
	// scriptDiagnostic maps the one generated line back to the original source.
	const registry = new Map(pi.getAllTools().map(tool => [tool.name, tool]));
	const pending = pi.getPendingNamespaces().map(({ namespace }) => [namespace.name, ...(namespace.aliases ?? [])]);
	const index = ctx?.tools.map(tool => {
		const namespace = registry.get(tool.name)?.namespace;
		return { name: tool.name, id: scriptIdentifier(tool.name), namespaces: namespace && [namespace.name, ...(namespace.aliases ?? [])] };
	});
	const search = index ? `(${searchScope})(${JSON.stringify(index)}, ${JSON.stringify([...registry.keys()])}, ${JSON.stringify(pending)}, globalThis.searchTools, name => name.replace(${identifierPattern}, "_") || "_", ${parseToolQuery.toString()})` : "globalThis.searchTools";
	return outputScope + "\n" + body + '\n})()); } catch (error) { if (storeChanged) globalThis.console.warn("Store changes from this script were not saved; previously saved values remain."); throw error; } })(' + serializeOutput + ", " + search + ");";
}

export type NestedCall = {
	id?: string;
	name: string;
	summary?: string;
	/** Keep returned data until the parent script reports success or failure. */
	terminal?: TerminalOutput;
	sessionId?: number;
	/** Set when the call ends; absent while it is in flight. */
	status?: "ok" | "error";
	late?: boolean;
	/** The call reported a terminal session that may still be running. */
	running?: boolean;
};
export type Receipt = { direct: ReadonlySet<string>; calls: NestedCall[]; completedSessions: Set<number>; onSettled?: () => void };
type NestedOutcome = Awaited<ReturnType<ExtensionToolContext["executeTool"]>>;

export const UNKNOWN_OUTCOME = "outcome not yet available; inspect current state before repeating actions";
// When a script stops awaiting a call, Pi aborts the call without waiting for it to end.
// A command launch in progress still reports its session moments later.
const PENDING_CALL_GRACE_MS = 1000;

export const inFlight = (receipt: Receipt) => receipt.calls.some(call => !call.status);

/** Give calls the script stopped awaiting a bounded chance to report how they ended. */
export function awaitPendingCalls(receipt: Receipt): Promise<void> {
	return new Promise(resolve => {
		const done = () => {
			clearTimeout(timer);
			receipt.onSettled = undefined;
			resolve();
		};
		const timer = setTimeout(done, PENDING_CALL_GRACE_MS);
		receipt.onSettled = done;
	});
}

export function terminalNextStep(name: "terminal_io" | "terminal_sessions", args: string, direct: ReadonlySet<string>, purpose = ""): string {
	const call = direct.has(name) ? `Call ${name}` : `In codemode, use tools.${name}`;
	return `${call}(${args})${purpose}.`;
}

function terminalOutput(name: string, result: { structuredContent?: unknown }): TerminalOutput | undefined {
	const output = name === "exec_command" || name === "terminal_io" ? result.structuredContent : undefined;
	return isTerminalOutput(output) ? output : undefined;
}

export function recordTerminalResult(receipt: Receipt, call: NestedCall, result: { structuredContent?: unknown }): TerminalOutput | undefined {
	const terminal = terminalOutput(call.name, result);
	if (!terminal) return;
	call.terminal = terminal;
	call.sessionId = terminal.session_id ?? call.sessionId;
	if (terminal.exit_code !== undefined && call.sessionId !== undefined) receipt.completedSessions.add(call.sessionId);
	return terminal;
}

export const READ_ONLY_TOOLS = new Set(["read", "session_recall", "tool_search"]);

/** One recovery receipt per call; a normal poll's consumed output survives a later script error. */
export async function nestedReport(calls: readonly NestedCall[], failed: boolean, visible: string): Promise<string | undefined> {
	const shown = (text: string) => Boolean(text) && (visible.includes(text) || visible.includes(JSON.stringify(text).slice(1, -1)));
	// Ordinary success receipts describe live jobs. Keep one current pointer
	// per job, but never merge recovery, interruption or late outcomes.
	const latest = new Map<number, NestedCall>();
	const routine = (call: NestedCall) => call.running && call.status === "ok" && !call.late &&
		call.terminal?.session_id && !call.terminal.cancelled && !call.terminal.preempted && !call.terminal.interrupt_sent &&
		!call.terminal.stdin_pending_bytes && !call.terminal.read_in_progress && call.terminal.input_sent !== false;
	if (!failed) {
		for (const call of calls) if (routine(call)) latest.set(call.terminal!.session_id!, call);
	}
	const records = calls.flatMap((call, index) => {
		const recover = failed || call.late;
		if (!recover && call.status && !call.running && !call.terminal?.detached_pid && call.terminal?.input_sent !== false) return [];
		const id = call.id ?? String(index + 1);
		const terminalShown = Boolean(call.terminal && shown(JSON.stringify(call.terminal)));
		if (!recover && call.terminal?.session_id && routine(call) && latest.get(call.terminal.session_id) !== call) return [];
		if (!recover && (!call.summary || shown(call.summary) || terminalShown)) return [];
		if (call.status === "ok" && !call.summary && !call.terminal && READ_ONLY_TOOLS.has(call.name)) return [];
		const state = call.running && call.terminal?.cancelled ? "wait stopped" : call.status ?? "outcome unknown";
		let summary = call.summary;
		if (summary && shown(summary)) {
			summary = undefined;
		} else if (recover && call.terminal && !terminalShown) {
			summary = summary?.replace(/ (?:Full output|Partial log): .+$/, "");
		}
		const label = `- ${call.name} [${id}] (${state})${summary ? `: ${summary}` : ""}`;
		const hasState = Boolean(call.terminal && (call.terminal.output || call.terminal.full_output_path
			|| call.terminal.input_sent !== undefined || call.terminal.read_in_progress
			|| call.terminal.preempted || call.terminal.interrupt_sent || call.terminal.stdin_pending_bytes));
		if (!recover || !call.terminal || terminalShown || !hasState) return [label];
		const { output, ...status } = call.terminal;
		const omitOutput = Boolean(output && shown(output));
		return [`${label}\n${JSON.stringify(status)}${output && !omitOutput ? `\n${output}` : ""}`];
	});
	if (!records.length) return;
	const heading = "Nested tool outcomes (completed actions remain in effect):";
	const body = records.join("\n\n");
	if (body.length <= 4000) return `${heading}\n${body}`;
	try {
		const saved = await archiveText("codemode", "terminal-results.txt", body);
		return `${heading}\nRead the ${saved.truncated ? "archived excerpt" : "complete results"} at ${saved.path}.\nPreview:\n${body.slice(0, 1500)}\n[Preview ends.]`;
	} catch {
		return `${heading}\n${body.slice(0, 3000)}\n[Additional results could not be archived.]\n${body.slice(-1000)}`;
	}
}

export function fileOutcome(details: unknown, path: string): string {
	if (details && typeof details === "object" && "changed" in details && "path" in details) {
		const file = details as FileMutationOutcome;
		return `${file.changed ? "file action completed" : "no write needed"}: ${JSON.stringify(file.path)}`;
	}
	return `file action completed: ${JSON.stringify(path)}`;
}

export function nestedOutcome(name: string, outcome: Pick<NestedOutcome, "result" | "isError">, direct: ReadonlySet<string>): string | undefined {
	const terminal = terminalOutput(name, outcome.result);
	if (terminal) {
		if (terminal.detached_pid !== undefined) {
			return `detached PID ${terminal.detached_pid}. Live log: ${terminal.full_output_path}`;
		}
		const log = terminal.full_output_path ? ` ${terminal.log_truncated ? "Partial log" : "Full output"}: ${terminal.full_output_path}` : "";
		if (terminal.session_id !== undefined) {
			if (terminal.read_in_progress) return `Another call is collecting output from #${terminal.session_id}. ${terminal.input_sent === false ? "No input was sent." : "This call did not read it."}`;
			if (terminal.input_sent === false) {
				const poll = terminalNextStep("terminal_io", `{session_id:${terminal.session_id}}`, direct);
				return `process exited before input was sent; output is still draining. ${poll}${log}`;
			}
			const state = terminal.cancelled ? "wait stopped; process may still be running" : terminal.preempted ? "wait yielded to pending input" : "process still running";
			const input = terminal.input_sent && (terminal.cancelled || terminal.preempted) ? " The terminal accepted the input. Do not resend it." : "";
			const poll = terminalNextStep("terminal_io", `{session_id:${terminal.session_id}}`, direct);
			const close = terminal.cancelled ? " " + terminalNextStep("terminal_sessions", `{action:"close",session_id:${terminal.session_id}}`, direct, " if you no longer need this session") : "";
			return `${state}.${input} ${poll}${close}${log}`;
		}
		if (terminal.input_sent === false) {
			return `process exited with code ${terminal.exit_code} before input was sent.${log}`;
		}
		if (terminal.exit_code === 0) return;
		return `command ${terminal.termination_reason === "ctrl_c" ? "interrupted, " : ""}exited with code ${terminal.exit_code}${log ? "." + log : ""}`;
	}
	if (!outcome.isError) return;
	const message = outcome.result.content.find(part => part.type === "text")?.text.trim();
	return message ? compactArgumentError(message, name).slice(0, 700) : "call failed";
}


export function formatWallSeconds(startedAt: number): string {
	return ((performance.now() - startedAt) / 1000).toFixed(1);
}

export function summarizeLiveCalls(receipt: Receipt): string | undefined {
	const active = receipt.calls.filter(call => !call.status);
	const completed = receipt.calls.length - active.length;
	const parts: string[] = [];
	if (completed > 0) parts.push(`completed calls: ${completed}`);
	if (active.length > 0) {
		const desc = active.slice(-4).map(call => {
			const sid = call.sessionId ?? call.terminal?.session_id;
			return sid !== undefined ? `${call.name} (session_id=${sid})` : call.name;
		});
		parts.push(`in flight: ${desc.join(", ")}${active.length > 4 ? ` (+${active.length - 4} more)` : ""}`);
	}
	return parts.length ? parts.join("; ") : undefined;
}
