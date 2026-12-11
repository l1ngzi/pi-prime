import { stripVTControlCharacters } from "node:util";
import type { CodemodeToolDetails, Theme } from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";
import { stripTerminalControls, terminalOutputSchema } from "../terminal/output.ts";
import { formatKeys, sessionTag, statusLine, styleOutput } from "../terminal/render.ts";
import type { TerminalOutput } from "../terminal/runtime.ts";

type Call = CodemodeToolDetails["calls"][number];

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

export function formatTerminalCall(call: Call, theme: Theme): Call {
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
export function isTerminalOutput(value: unknown): value is TerminalOutput {
	if (!Check(terminalOutputSchema, value)) return false;
	const hasSession = value.session_id !== undefined;
	const hasExitCode = value.exit_code !== undefined;
	if (hasSession === hasExitCode) return false;
	if (value.stdin_pending_bytes !== undefined && !hasSession) return false;
	return value.termination_reason === undefined || hasExitCode;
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
	let entries: ReadonlyArray<readonly [string | undefined, unknown]> = [];
	if (Array.isArray(value)) {
		entries = value.map((item, index) => {
			const label = value.length > 1 ? `[${index}]` : undefined;
			return [label, item] as const;
		});
	} else if (value && typeof value === "object") {
		entries = Object.entries(value);
	}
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

export function formatOutput(text: string, theme: Theme): string {
	// Pi joins adjacent text() results and labels them. Keep those boundaries in the preview.
	return text.split(/(?=^(?:==> text \d+\/\d+ <==|<console_output>|Script error:)\r?$)/m).map(section => {
		const heading = /^==> text \d+\/\d+ <==\r?\n/.exec(section)?.[0] ?? "";
		return heading + formatJson(section.slice(heading.length), theme);
	}).join("");
}
