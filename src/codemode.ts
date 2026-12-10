import { stripVTControlCharacters } from "node:util";
import type { Usage } from "@earendil-works/pi-ai";
import { createCodemodeExtension, type AgentToolResult, type AgentToolUpdateCallback, type CodemodeToolDetails, type ExtensionAPI, type ExtensionToolContext, type Theme, type ToolDefinition, type ToolInfo, type ToolLoadout } from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";
import { stripTerminalControls, terminalOutputSchema } from "./terminal/output.ts";
import { formatKeys, isOutput, sessionTag, statusLine, styleOutput } from "./terminal/render.ts";
import { MAX_WAIT_MS, type TerminalOutput } from "./terminal/runtime.ts";
import { closestToolNames, compactArgumentError, scriptDiagnostic, toolErrorHint } from "./tool-diagnostics.ts";
import { parseToolQuery, searchDescription } from "./tool-discovery.ts";
import { configureToolMode, defaultToolOptions } from "./tool-mode.ts";
import { archiveText } from "./artifacts.ts";
import type { FileMutationOutcome } from "./file-contract.ts";

type Call = CodemodeToolDetails["calls"][number];
const DEFAULT_SCRIPT_OUTPUT_TOKENS = 10000;
export const DEFAULT_CODEMODE_YIELD_MS = 12_000;
const MAX_RETAINED_JOBS = 32;
const CANCEL_SETTLE_GRACE_MS = 1500;
const CODEMODE_OPTIONS_PREFIX = "// @options:";
const SUPPORTED_PRIME_OPTIONS = new Set(["max_output_tokens", "timeout_ms", "yield_time_ms", "job_id", "cancel"]);
const SUPPORTED_PRIME_OPTIONS_TEXT = "`max_output_tokens`, `timeout_ms`, `yield_time_ms`, `job_id`, and `cancel`";

const clean = (text: string) => stripTerminalControls(text).replace(/\r/g, "").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f￹-￻]/g, "");

// Call previews are compact JSON cut at 200 characters, so recover the leading fields leniently.
function parseArgs(args: string): Record<string, unknown> {
	try {
		const value = JSON.parse(args);
		if (value && typeof value === "object") return value;
	} catch {}
	const fields: Record<string, unknown> = {};
	for (const [, key, literal, body, closed] of args.matchAll(/"(\w+)":(?:(-?\d+(?:\.\d+)?|true|false)|"((?:[^"\\]|\\.)*)(")?)/g)) {
		if (literal !== undefined) { fields[key] = JSON.parse(literal); continue; }
		const raw = closed ? body : body.replace(/\.\.\.$/, "").replace(/\\(?:u[0-9a-fA-F]{0,3})?$/, "");
		try { fields[key] = JSON.parse(`"${raw}"`) + (closed ? "" : "…"); } catch { fields[key] = raw; }
	}
	return fields;
}

function formatTerminalCall(call: Call, theme: Theme): Call {
	if (call.name === "exec_command") {
		const { cmd, tty } = parseArgs(call.args);
		if (typeof cmd === "string") {
			const [first, ...rest] = clean(cmd).trim().split("\n");
			const more = rest.length ? ` +${rest.length} lines` : "";
			return { ...call, name: process.platform === "win32" ? "PS>" : "$", args: first + more + (tty ? " TTY" : "") };
		}
	}
	if (call.name === "write_stdin") {
		const { session_id, chars, interrupt } = parseArgs(call.args);
		if (typeof session_id === "number" && Number.isSafeInteger(session_id) && session_id > 0) {
			const args = interrupt || chars === "\x03" ? "^C interrupt"
				: typeof chars === "string" && chars ? `› ${stripVTControlCharacters(formatKeys(chars, theme, true)).trimEnd()}`
				: "⋯ collect output";
			return { ...call, name: sessionTag(theme, session_id), args };
		}
	}
	return call;
}

// The status leads each block: collapsed previews keep the start, so it stays visible.
function terminalBlock(output: TerminalOutput, theme: Theme, label?: string): string {
	const status = (label ? theme.fg("muted", `${label}  `) : "") + statusLine(output, theme);
	const body = styleOutput({ ...output, output: clean(output.output) }, theme);
	return body ? `${status}\n${body}` : status;
}

// Arbitrary script objects keep their JSON if a card would hide fields or invent a process state.
function isTerminalOutput(value: unknown): value is TerminalOutput {
	return Check(terminalOutputSchema, value)
		&& (value.session_id !== undefined) !== (value.exit_code !== undefined)
		&& (value.stdin_pending_bytes === undefined || value.session_id !== undefined)
		&& (value.termination_reason === undefined || value.exit_code !== undefined);
}

// Old sessions may contain empty reasons; keep richer error metadata as JSON.
function rejection(reason: unknown): string | undefined {
	if (typeof reason === "string") return reason;
	if (!reason || typeof reason !== "object" || Array.isArray(reason)) return undefined;
	const keys = Object.keys(reason);
	if (!keys.length) return "rejected";
	if ("message" in reason && typeof reason.message === "string" && keys.every(key => key === "name" || key === "message")) {
		const name = "name" in reason ? reason.name : undefined;
		if (name !== undefined && typeof name !== "string") return undefined;
		return name && name !== "Error" ? `${name}: ${reason.message}` : reason.message;
	}
	return undefined;
}

// Promise.all / Promise.allSettled arrays and { name: result } maps of terminal results.
function terminalBlocks(value: unknown, theme: Theme): string | undefined {
	if (isTerminalOutput(value)) return terminalBlock(value, theme);
	const entries = Array.isArray(value) ? value.map((item, i) => [value.length > 1 ? `[${i}]` : undefined, item] as const)
		: value && typeof value === "object" ? Object.entries(value) : [];
	if (!entries.length) return undefined;
	const blocks: string[] = [];
	for (const [label, item] of entries) {
		const settled = item && typeof item === "object" && "status" in item && Object.keys(item).length === 2
			? item as { status: unknown; value?: unknown; reason?: unknown } : undefined;
		if (isTerminalOutput(item)) blocks.push(terminalBlock(item, theme, label));
		else if (settled?.status === "fulfilled" && isTerminalOutput(settled.value)) blocks.push(terminalBlock(settled.value, theme, label));
		else if (settled?.status === "rejected") {
			const message = rejection(settled.reason);
			if (message === undefined) return undefined;
			blocks.push((label ? theme.fg("muted", `${label}  `) : "") + theme.fg("error", `✗ ${clean(message)}`));
		}
		else return undefined;
	}
	return blocks.join("\n\n");
}

function formatJson(text: string, theme: Theme): string {
	const json = text.trim();
	if (!json.startsWith("{") && !json.startsWith("[")) return text;
	try {
		const value: unknown = JSON.parse(json);
		return text.replace(json, () => terminalBlocks(value, theme) ?? JSON.stringify(value, null, 2));
	} catch { return text; }
}

function formatOutput(text: string, theme: Theme): string {
	// Pi joins adjacent text() results and labels them. Keep those boundaries in the preview.
	return text.split(/(?=^(?:==> text \d+\/\d+ <==|<console_output>|Script error:)\r?$)/m).map(section => {
		const heading = /^==> text \d+\/\d+ <==\r?\n/.exec(section)?.[0] ?? "";
		return heading + formatJson(section.slice(heading.length), theme);
	}).join("");
}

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
				const copy = {};
				for (const key of Object.keys(source)) copy[key] = sanitize(source[key]);
				return copy;
			} finally { stack.delete(item); }
		};
		const json = JSON.stringify(sanitize(value));
		return json ?? String(value);
	}
}`.replace(/\n\s*/g, " ");
const identifierPattern = /^[^A-Za-z_$]|[^A-Za-z0-9_$]/gu;
const scriptIdentifier = (name: string) => name.replace(identifierPattern, "_") || "_";
// Exact multi-name queries keep query order. Capability queries use Pi's ranker.
const searchScope = `(index, knownNames, rank, identifier, parseQuery) => async (query, options) => {
	if (typeof query !== "string" || (options?.namespace != null && typeof options.namespace !== "string")
		|| !Number.isInteger(options?.limit ?? 8) || (options?.limit ?? 8) <= 0) return rank(query, options);
	const candidates = options?.namespace ? index.filter(tool => tool.namespaces?.some(name => identifier(name) === identifier(options.namespace))) : index;
	const { names, explicit } = parseQuery(query, new Set([...knownNames, ...index.flatMap(tool => [tool.name, tool.id])]));
	if (!explicit) return rank(query, options);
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
			const hint = typeof globalThis.api === "function" ? "Use searchTools or api(...) to find a callable tool." : "Use searchTools to find a callable tool.";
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

function wrapScript(code: string, ctx?: ExtensionToolContext, pi?: ExtensionAPI): string {
	if (!code.trim()) return code;
	// Let the original parser diagnose misplaced headers against the user's input.
	if (code.split(/\r?\n/).some((line, index) => index > 0 && line.trimStart().startsWith("// @options:"))) return code;
	const newline = code.indexOf("\n");
	const firstLine = newline === -1 ? code : code.slice(0, newline);
	const hasOptions = firstLine.trimStart().startsWith("// @options:");
	// Preserve the bundled parser's errors for an options line without a script.
	if (hasOptions && (newline === -1 || !code.slice(newline + 1).trim())) return code;
	const header = hasOptions ? code.slice(0, newline + 1) : "";
	const body = hasOptions ? code.slice(newline + 1) : code;
	// Put user code on its own line, preserving columns and directive prologues.
	// scriptDiagnostic maps the one generated line back to the original source.
	const registry = new Map(pi?.getAllTools().map(tool => [tool.name, tool]));
	const index = ctx?.tools.map(tool => {
		const namespace = registry.get(tool.name)?.namespace;
		return { name: tool.name, id: scriptIdentifier(tool.name), namespaces: namespace && [namespace.name, ...(namespace.aliases ?? [])] };
	});
	const search = index ? `(${searchScope})(${JSON.stringify(index)}, ${JSON.stringify([...registry.keys()])}, globalThis.searchTools, name => name.replace(${identifierPattern}, "_") || "_", ${parseToolQuery.toString()})` : "globalThis.searchTools";
	return header + outputScope + "\n" + body + '\n})()); } catch (error) { if (storeChanged) globalThis.console.warn("Store changes from this script were not saved; previously saved values remain."); throw error; } })(' + serializeOutput + ", " + search + ");";
}

type NestedCall = {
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
type Receipt = { direct: ReadonlySet<string>; calls: NestedCall[]; completedSessions: Set<number>; onSettled?: () => void };
type NestedOutcome = Awaited<ReturnType<ExtensionToolContext["executeTool"]>>;

const UNKNOWN_OUTCOME = "outcome not yet available; inspect current state before repeating actions";
// When a script stops awaiting a call, Pi aborts the call without waiting for it to end.
// A command launch in progress still reports its session moments later.
const PENDING_CALL_GRACE_MS = 1000;

const inFlight = (receipt: Receipt) => receipt.calls.some(call => !call.status);

/** Give calls the script stopped awaiting a bounded chance to report how they ended. */
function awaitPendingCalls(receipt: Receipt): Promise<void> {
	return new Promise(resolve => {
		const done = () => { clearTimeout(timer); receipt.onSettled = undefined; resolve(); };
		const timer = setTimeout(done, PENDING_CALL_GRACE_MS);
		receipt.onSettled = done;
	});
}

function terminalNextStep(name: "write_stdin" | "terminal_sessions", args: string, direct: ReadonlySet<string>, purpose = ""): string {
	const call = direct.has(name) ? `Call ${name}` : `In codemode, use tools.${name}`;
	return `${call}(${args})${purpose}.`;
}

function terminalOutput(name: string, result: { structuredContent?: unknown }): TerminalOutput | undefined {
	const output = name === "exec_command" || name === "write_stdin" ? result.structuredContent : undefined;
	return isTerminalOutput(output) ? output : undefined;
}

function recordTerminalResult(receipt: Receipt, call: NestedCall, result: { structuredContent?: unknown }): TerminalOutput | undefined {
	const terminal = terminalOutput(call.name, result);
	if (!terminal) return;
	call.terminal = terminal;
	call.sessionId = terminal.session_id ?? call.sessionId;
	if (terminal.exit_code !== undefined && call.sessionId !== undefined) receipt.completedSessions.add(call.sessionId);
	return terminal;
}

const READ_ONLY_TOOLS = new Set(["read", "session_recall", "tool_search"]);

/** One recovery receipt per call; a normal poll's consumed output survives a later script error. */
async function nestedReport(calls: readonly NestedCall[], failed: boolean, visible: string): Promise<string | undefined> {
	const shown = (text: string) => Boolean(text) && (visible.includes(text) || visible.includes(JSON.stringify(text).slice(1, -1)));
	const records = calls.flatMap((call, index) => {
		const recover = failed || call.late;
		if (!recover && call.status && !call.running) return [];
		const id = call.id ?? String(index + 1);
		const terminalShown = Boolean(call.terminal && shown(JSON.stringify(call.terminal)));
		if (!recover && (!call.summary || shown(call.summary) || terminalShown)) return [];
		if (call.status === "ok" && !call.summary && !call.terminal && READ_ONLY_TOOLS.has(call.name)) return [];
		const state = call.running && call.terminal?.cancelled ? "wait stopped" : call.status ?? "outcome unknown";
		const summary = call.summary && shown(call.summary) ? undefined
			: recover && call.terminal && !terminalShown ? call.summary?.replace(/ (?:Full output|Partial log): .+$/, "") : call.summary;
		const label = `- ${call.name} [${id}] (${state})${summary ? `: ${summary}` : ""}`;
		if (!recover || !call.terminal || terminalShown || (!call.terminal.output && !call.terminal.full_output_path)) return [label];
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

function fileOutcome(details: unknown, path: string): string {
	if (details && typeof details === "object" && "changed" in details && "path" in details) {
		const file = details as FileMutationOutcome;
		return `${file.changed ? "file action completed" : "no write needed"}: ${JSON.stringify(file.path)}`;
	}
	return `file action completed: ${JSON.stringify(path)}`;
}

function nestedOutcome(name: string, outcome: Pick<NestedOutcome, "result" | "isError">, direct: ReadonlySet<string>): string | undefined {
	const terminal = terminalOutput(name, outcome.result);
	if (terminal) {
		if (terminal.session_id !== undefined) {
			const state = terminal.cancelled ? "wait stopped; process may still be running" : "process still running";
			const poll = terminalNextStep("write_stdin", `{session_id:${terminal.session_id}}`, direct);
			const close = terminal.cancelled ? " " + terminalNextStep("terminal_sessions", `{action:"close",session_id:${terminal.session_id}}`, direct, " if you no longer need this session") : "";
			return `${state}. ${poll}${close}${terminal.full_output_path ? ` ${terminal.log_truncated ? "Partial log" : "Full output"}: ${terminal.full_output_path}` : ""}`;
		}
		if (terminal.exit_code === 0) return;
		return `command ${terminal.termination_reason === "ctrl_c" ? "interrupted, " : ""}exited with code ${terminal.exit_code}${terminal.full_output_path ? `. Full output: ${terminal.full_output_path}` : ""}`;
	}
	if (!outcome.isError) return;
	const message = outcome.result.content.find(part => part.type === "text")?.text.trim();
	return message ? compactArgumentError(message, name).slice(0, 700) : "call failed";
}

function alignTruncation(text: string): string {
	if (!text.startsWith("Warning: truncated output (original token count:")) return text;
	return text.replace(/([^]*?)…\d+ tokens truncated…([^]*)/, (_match, head: string, tail: string) => {
		const header = /Total output lines: \d+\r?\n\r?\n/.exec(head);
		const bodyStart = header ? header.index + header[0].length : 0;
		const footerAt = tail.indexOf("\n\n[Full output:");
		const footer = footerAt < 0 ? "" : tail.slice(footerAt);
		if (footerAt >= 0) tail = tail.slice(0, footerAt);
		const end = head.lastIndexOf("\n"), start = tail.indexOf("\n");
		if (end >= bodyStart && head.slice(bodyStart, end + 1).trim()) head = head.slice(0, end + 1);
		if (start >= 0 && tail.slice(start + 1).trim()) tail = tail.slice(start + 1);
		return `${head.trimEnd()}\n... output truncated ...\n${tail}${footer}`;
	});
}

function scriptDescription(description: string, supportsApi = /\bapi\s*\(/.test(description)): string {
	const docsPath = /(?:Read |When a script does not work as described: )(.+codemode\.md)(?: first)?\./.exec(description)?.[1];
	const nestedAt = description.indexOf("\n\nNested tools:");
	const nested = nestedAt < 0 ? "" : description.slice(nestedAt);
	const discoveryLine = supportsApi
		? "- `await api(...)` inspects callable APIs (a namespace, tool names, or `{ query, namespace? }` to search); `ALL_TOOLS`, `await searchTools(query, { limit?, namespace? })`, `await describeTool(name)`, and `await describeNamespace(name)` also discover callable tools. Call them with `tools`. `describeTool(name)` throws if the tool is unavailable."
		: "- `ALL_TOOLS`, `await searchTools(query, { limit?, namespace? })`, `await describeTool(name)`, and `await describeNamespace(name)` discover callable tools. Call them with `tools`. `describeTool(name)` throws if the tool is unavailable.";
	const lines = [
		"Run JavaScript in QuickJS with top-level await and return. Use tools for files, shell and network access. For Node APIs such as Buffer and process, run Node in the terminal.",
		"- `await tools.<name>(args)` returns text or the declared structured result. Calls without structured error results throw on failure. Check returned status before dependent work; for a shell command, exit_code=0 means success and session_id allows another wait.",
		"- Pending waits stop when the script ends. Started processes and completed actions can remain in effect.",
		`- Optional first line: \`// @options: {"max_output_tokens": ${DEFAULT_SCRIPT_OUTPUT_TOKENS}, "yield_time_ms": ${DEFAULT_CODEMODE_YIELD_MS}}\`. Scripts running past yield_time_ms (default ${DEFAULT_CODEMODE_YIELD_MS} ms, max ${MAX_WAIT_MS} ms; 0 starts in background) continue in background and return a job_id to collect or cancel later via \`// @options: {"job_id": "...", "yield_time_ms": ...}\` or \`"cancel": true\`. Set timeout_ms for a script-wide deadline.`,
		"",
		"Globals:",
		"- `text(value)`, `image(imageBlockOrDataUrlOrBase64)`, `console.log(...)`, and `return` show results. Pass Errors and Promise.allSettled results directly to preserve error fields. Use `exit()` to end the script.",
		"- `store(key, value)` and `load(key)` share JSON on this branch. Store changes are saved only when the script succeeds.",
		discoveryLine,
		`- \`models\`: classifiers and image generation.${docsPath ? ` Models API reference: ${docsPath}.` : ""}`,
	];
	return lines.join("\n") + nested;
}

const MAX_TIMEOUT_MS = 2_147_483_647;

type ParsedCode =
	| { kind: "passthrough"; yieldTimeMs: number }
	| { kind: "script"; yieldTimeMs: number; timeoutMs?: number; maxOutputTokens?: number; hasOptionsHeader: boolean; eol: string; body: string; forwardCode: string }
	| { kind: "job"; jobId: string; cancel: boolean; yieldTimeMs: number };

function isNonNegSafeInt(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** True when text contains only whitespace and JS line/block comments (for grammar-valid control stubs). */
function isCommentsAndWhitespaceOnly(text: string): boolean {
	let i = 0;
	while (i < text.length) {
		const ch = text[i];
		if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\f" || ch === "\v" || ch === "\u00a0" || ch === "\ufeff" || ch === "\u2028" || ch === "\u2029") {
			i++;
			continue;
		}
		if (ch === "/" && text[i + 1] === "/") {
			i += 2;
			while (i < text.length && text[i] !== "\n" && text[i] !== "\r" && text[i] !== "\u2028" && text[i] !== "\u2029") {
				i++;
			}
			continue;
		}
		if (ch === "/" && text[i + 1] === "*") {
			const end = text.indexOf("*/", i + 2);
			if (end < 0) return false;
			i = end + 2;
			continue;
		}
		return false;
	}
	return true;
}

function parsePrimeOptions(code: string): ParsedCode {
	if (!code.trim()) return { kind: "passthrough", yieldTimeMs: DEFAULT_CODEMODE_YIELD_MS };
	const lines = code.split("\n");
	if (lines.some((line, index) => index > 0 && line.trimStart().startsWith(CODEMODE_OPTIONS_PREFIX))) {
		return { kind: "passthrough", yieldTimeMs: DEFAULT_CODEMODE_YIELD_MS };
	}
	const firstLine = lines[0]!.replace(/\r$/, "");
	const trimmed = firstLine.trimStart();
	if (!trimmed.startsWith(CODEMODE_OPTIONS_PREFIX)) {
		return { kind: "script", yieldTimeMs: DEFAULT_CODEMODE_YIELD_MS, hasOptionsHeader: false, eol: "\n", body: code, forwardCode: code };
	}
	const directive = trimmed.slice(CODEMODE_OPTIONS_PREFIX.length).trim();
	if (!directive) return { kind: "passthrough", yieldTimeMs: DEFAULT_CODEMODE_YIELD_MS };
	let raw: unknown;
	try {
		raw = JSON.parse(directive);
	} catch {
		return { kind: "passthrough", yieldTimeMs: DEFAULT_CODEMODE_YIELD_MS };
	}
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		return { kind: "passthrough", yieldTimeMs: DEFAULT_CODEMODE_YIELD_MS };
	}
	const fields = raw as Record<string, unknown>;
	for (const key of Object.keys(fields)) {
		if (!SUPPORTED_PRIME_OPTIONS.has(key)) {
			throw new Error(`@options only supports ${SUPPORTED_PRIME_OPTIONS_TEXT}; got \`${key}\``);
		}
	}
	const { max_output_tokens, timeout_ms, yield_time_ms, job_id, cancel } = fields;
	if (max_output_tokens !== undefined && !isNonNegSafeInt(max_output_tokens)) {
		throw new Error("@options field `max_output_tokens` must be a non-negative safe integer");
	}
	if (timeout_ms !== undefined && (!isNonNegSafeInt(timeout_ms) || timeout_ms === 0 || timeout_ms > MAX_TIMEOUT_MS)) {
		throw new Error(`@options field \`timeout_ms\` must be a positive integer up to ${MAX_TIMEOUT_MS}`);
	}
	if (yield_time_ms !== undefined && !isNonNegSafeInt(yield_time_ms)) {
		throw new Error("@options field `yield_time_ms` must be a non-negative safe integer");
	}
	if (cancel !== undefined && typeof cancel !== "boolean") {
		throw new Error("@options field `cancel` must be a boolean");
	}
	if (job_id !== undefined && (typeof job_id !== "string" || !job_id.trim())) {
		throw new Error("@options field `job_id` must be a non-empty string");
	}
	if (cancel !== undefined && job_id === undefined) {
		throw new Error("@options field `cancel` requires `job_id`.");
	}
	const yieldTimeMs = Math.min(MAX_WAIT_MS, yield_time_ms ?? DEFAULT_CODEMODE_YIELD_MS);
	const newline = code.indexOf("\n");
	const body = newline === -1 ? "" : code.slice(newline + 1);
	if (job_id !== undefined) {
		if (max_output_tokens !== undefined || timeout_ms !== undefined) {
			throw new Error("@options field `job_id` cannot be combined with `max_output_tokens` or `timeout_ms`.");
		}
		if (body && !isCommentsAndWhitespaceOnly(body)) {
			throw new Error("Do not include executable JavaScript when passing `job_id`; run a separate codemode call for new code.");
		}
		return { kind: "job", jobId: job_id.trim(), cancel: cancel === true, yieldTimeMs };
	}
	if (newline === -1 || !body.trim()) {
		return { kind: "passthrough", yieldTimeMs };
	}
	const eol = newline > 0 && code[newline - 1] === "\r" ? "\r\n" : "\n";
	if (yield_time_ms === undefined) {
		return { kind: "script", yieldTimeMs, timeoutMs: timeout_ms, maxOutputTokens: max_output_tokens, hasOptionsHeader: true, eol, body, forwardCode: code };
	}
	const upstream: Record<string, unknown> = {};
	if (max_output_tokens !== undefined) upstream.max_output_tokens = max_output_tokens;
	if (timeout_ms !== undefined) upstream.timeout_ms = timeout_ms;
	return {
		kind: "script",
		yieldTimeMs,
		timeoutMs: timeout_ms,
		maxOutputTokens: max_output_tokens,
		hasOptionsHeader: true,
		eol,
		body,
		forwardCode: `${CODEMODE_OPTIONS_PREFIX} ${JSON.stringify(upstream)}${eol}${body}`,
	};
}

function buildForwardCode(parsed: Extract<ParsedCode, { kind: "script" }>, remainingTimeoutMs?: number): string {
	if (remainingTimeoutMs === undefined || remainingTimeoutMs === parsed.timeoutMs) return parsed.forwardCode;
	const upstream: Record<string, unknown> = {};
	if (parsed.maxOutputTokens !== undefined) upstream.max_output_tokens = parsed.maxOutputTokens;
	upstream.timeout_ms = Math.max(1, Math.min(MAX_TIMEOUT_MS, Math.round(remainingTimeoutMs)));
	return `${CODEMODE_OPTIONS_PREFIX} ${JSON.stringify(upstream)}${parsed.eol}${parsed.body}`;
}

function addUsage(total: Usage | undefined, usage: Usage | undefined): Usage | undefined {
	if (!usage) return total;
	if (!total) return { ...usage, cost: { ...usage.cost } };
	const combined: Usage = { ...total, cost: { ...total.cost } };
	for (const key of ["input", "output", "cacheRead", "cacheWrite", "cacheWrite1h", "reasoning", "imageOutput", "totalTokens"] as const) {
		if (usage[key] !== undefined) combined[key] = (combined[key] ?? 0) + usage[key];
	}
	for (const key of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) {
		combined.cost[key] += usage.cost[key];
	}
	if (combined.cost.totalFromProvider !== undefined || usage.cost.totalFromProvider !== undefined) {
		combined.cost.totalFromProvider = combined.cost.totalFromProvider === true && usage.cost.totalFromProvider === true;
	}
	return combined;
}

function maxCodemodeWorkers(): number {
	const value = Number(process.env.PI_CODEMODE_MAX_WORKERS);
	return Number.isInteger(value) && value > 0 ? value : 2;
}

function scriptPreview(code: string): string {
	const lines = code.split(/\r?\n/);
	const body = lines[0]?.trimStart().startsWith(CODEMODE_OPTIONS_PREFIX) ? lines.slice(1) : lines;
	const first = body.map(line => line.trim()).find(line => line && !line.startsWith("//"));
	return (first ?? "(script)").replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 80);
}

type JobWaiter = {
	callId: string;
	onUpdate?: AgentToolUpdateCallback<unknown>;
	ctx?: ExtensionToolContext;
};

type BufferedEntry = { customType: string; data: unknown };
type JobState = "running" | "completed" | "failed" | "cancelled";

interface BackgroundJob {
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

interface JobTombstone {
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

function discoveryContext(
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
	const base = withSessionManager(ctx);
	return Object.create(base, {
		executeTool: { value: executeTool },
		tools: { value: ctx.tools.map(tool => ({ ...tool, description: searchDescription(tool) })) },
	}) as ExtensionToolContext;
}

function withSessionManager(ctx: ExtensionToolContext): ExtensionToolContext {
	if (ctx.sessionManager && typeof ctx.sessionManager.getSessionId === "function") return ctx;
	const sessionManager = ctx.sessionManager
		? Object.assign(Object.create(ctx.sessionManager), { getSessionId: () => undefined })
		: { getBranch: () => [], getSessionId: () => undefined };
	return Object.create(ctx, { sessionManager: { value: sessionManager } }) as ExtensionToolContext;
}

function formatWallSeconds(startedAt: number): string {
	return ((performance.now() - startedAt) / 1000).toFixed(1);
}

function summarizeLiveCalls(receipt: Receipt): string | undefined {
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

function runningStatusResult(job: BackgroundJob, options: { waitCancelled?: boolean } = {}): AgentToolResult<unknown> {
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
function waitForJob(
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

	const safeGetSettings = (): ReturnType<ExtensionAPI["getSettings"]> =>
		typeof pi.getSettings === "function" ? pi.getSettings() : ({} as ReturnType<ExtensionAPI["getSettings"]>);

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
			// Prevent per-execution listener accumulation on Pi 1.9.0+ (which hooks before_agent_start).
			on: (() => () => {}) as ExtensionAPI["on"],
			getSettings: safeGetSettings,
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
		getSettings: safeGetSettings,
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
			const supportsApi = /\bapi\s*\(/.test(tool.description);
			pi.registerTool({
				...tool,
				...defaultToolOptions(),
				description: scriptDescription(tool.description, supportsApi),
				prepareLoadout(loadout) {
					const prepared = tool.prepareLoadout?.(loadout);
					const description = prepared?.descriptions?.[tool.name] ?? tool.description;
					const docs = scriptDescription(description, supportsApi);
					const hasInlineNested = description.includes("\n\nNested tools:");
					const hidden = prepared?.hiddenDeclarations ?? [];
					// On Pi 1.9.0+, before_agent_start writes direct tool declarations into sections.codemode when
					// mode is "only". If a mid-run model switch flips "on" -> "only", prepareLoadout runs before
					// before_agent_start, or hidden direct tools/schemas change mid-run, attach only the missing
					// or updated declarations here so the model never loses hidden tool docs without duplicating them.
					const declaredByName = new Map(loadout.declared.map(item => [item.name, item]));
					const missingHidden = mode.mode === "only" && !hasInlineNested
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
					const removedWritten = mode.mode === "only" && !hasInlineNested
						? [...sectionWrittenTools.keys()].filter(name => !callableNames.has(name))
						: [];
					const removedNote = removedWritten.length > 0 ? ` No longer callable this turn: ${removedWritten.join(", ")}.` : "";
					const discoverHint = supportsApi
						? "Discover other callable APIs with `api(...)` or `searchTools(query)`."
						: "Find more callable tools with searchTools(query).";
					// A mid-run model switch rebuilds descriptions but reuses the system prompt rules,
					// so routing that depends on the tool surface lives here and the rule below fits both.
					const routing = mode.mode === "only"
						? (fallbackSection && hasWrittenHidden
							? `Use codemode for routine calls to the tools in the \`codemode\` section and listed below, batching independent calls in one script. ${discoverHint}`
							: (fallbackSection || hasInlineNested)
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
