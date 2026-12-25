import { stripVTControlCharacters } from "node:util";
import { formatReadLineRange, type CodemodeToolDetails, type Theme } from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";
import { stripTerminalControls, terminalOutputSchema } from "../terminal/output.ts";
import { formatKeys, sessionTag, statusLine, styleOutput } from "../terminal/render.ts";
import type { TerminalOutput } from "../terminal/runtime.ts";

type Call = CodemodeToolDetails["calls"][number];

const clean = (text: string) => stripTerminalControls(text).replace(/\r/g, "").replaceAll("\0", "␀").replace(/[\x01-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f￹-￻]/g, "");

// Call previews are compact JSON cut at 200 characters, so recover the leading fields leniently.
export function parseArgs(args: string): Record<string, unknown> {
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

export function formatNestedCall(call: Call, theme: Theme): Call {
	if (call.name === "read") {
		// Only shorten complete, recognized arguments. A clipped path must not look authoritative.
		try {
			const args = JSON.parse(call.args);
			const { path, offset, limit, forEdit } = args;
			if (typeof path === "string" && path && !/[\x00-\x1f\x7f-\x9f]/.test(path)
				&& Object.keys(args).every(key => ["path", "offset", "limit", "forEdit"].includes(key))
				&& [offset, limit].every(n => n == null || (Number.isSafeInteger(n) && n > 0))
				&& (forEdit == null || typeof forEdit === "boolean")) {
				return { ...call, args: path + formatReadLineRange(offset, limit) + (forEdit ? " · for edit" : "") };
			}
		} catch {}
	}
	if (call.name === "exec_command") {
		const { cmd, tty, detach } = parseArgs(call.args);
		if (typeof cmd === "string") {
			const [first, ...rest] = clean(cmd).trim().split("\n");
			const more = rest.length ? ` +${rest.length} lines` : "";
			return { ...call, name: process.platform === "win32" ? "PS>" : "$", args: first + more + (tty ? " TTY" : detach ? " detach" : "") };
		}
	}
	if (call.name === "terminal_io") {
		const { session_id, chars, interrupt } = parseArgs(call.args);
		if (typeof session_id === "number" && Number.isSafeInteger(session_id) && session_id > 0) {
			const args = interrupt || (interrupt !== false && chars === "\x03") ? "^C interrupt"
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
	const body = styleOutput({ ...output, output: clean(output.output), source_context: output.source_context && clean(output.source_context) }, theme);
	return body ? `${status}\n${body}` : status;
}

// Arbitrary script objects keep their JSON if a card would hide fields or invent a process state.
export function isTerminalOutput(value: unknown): value is TerminalOutput {
	if (!Check(terminalOutputSchema, value)) return false;
	const hasSession = value.session_id !== undefined;
	const hasExitCode = value.exit_code !== undefined;
	const detached = value.detached_pid !== undefined;
	if (Number(hasSession) + Number(hasExitCode) + Number(detached) !== 1) return false;
	if (detached && !value.full_output_path) return false;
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

// A script can reorder or transform results. Label array items by index, never by presumed file.
function resultBlocks(value: unknown, theme: Theme, expandHint?: () => string): string | undefined {
	if (isTerminalOutput(value)) return terminalBlock(value, theme);
	let entries: ReadonlyArray<readonly [string | undefined, unknown]> = [];
	if (Array.isArray(value)) {
		// Keep ordinary lists of names, identifiers, etc. as JSON.
		if (value.every(item => typeof item === "string" && !item.trimEnd().includes("\n"))) return undefined;
		entries = value.map((item, index) => {
			const label = value.length > 1 ? `[${index}]` : undefined;
			return [label, item] as const;
		});
	} else if (value && typeof value === "object") {
		entries = Object.entries(value);
	}
	if (!entries.length) return undefined;
	const blocks: string[] = [];
	let textLines = 0;
	let multiline = 0;
	for (const [label, item] of entries) {
		const settled = item && typeof item === "object" && "status" in item && Object.keys(item).length === 2
			? item as { status: unknown; value?: unknown; reason?: unknown } : undefined;
		const result = settled?.status === "fulfilled" ? settled.value : item;
		if (isTerminalOutput(result)) blocks.push(terminalBlock(result, theme, label));
		else if (Array.isArray(value) && typeof result === "string") {
			const body = clean(result).replace(/\n$/, "");
			const count = body.split("\n").length;
			if (count > 1) multiline++;
			textLines += count;
			const title = [label, settled ? "✓" : "", count === 1 ? "1 line" : `${count} lines`].filter(Boolean).join("  ");
			blocks.push(theme.fg("muted", title) + "\n" + (body || '""'));
		} else if (settled?.status === "rejected") {
			const message = rejection(settled.reason);
			if (message === undefined) return undefined;
			blocks.push((label ? theme.fg("muted", `${label}  `) : "") + theme.fg("error", `✗ ${clean(message)}`));
		}
		else return undefined;
	}
	if (expandHint && multiline > 1 && multiline === entries.length) {
		return `${multiline} text blocks · ${textLines} lines · ${expandHint()}`;
	}
	return blocks.join("\n\n");
}

function formatJson(text: string, theme: Theme, expandHint?: () => string): string {
	const json = text.trim();
	if (!json.startsWith("{") && !json.startsWith("[")) return text;
	try {
		const value: unknown = JSON.parse(json);
		return text.replace(json, () => resultBlocks(value, theme, expandHint) ?? JSON.stringify(value, null, 2));
	} catch { return text; }
}

export function formatOutput(text: string, theme: Theme, expandHint?: () => string): string {
	// Pi joins adjacent text() results and labels them. Keep those boundaries in the preview.
	return text.split(/(?=^(?:==> text \d+\/\d+ <==|<console_output>|Script error:)\r?$)/m).map(section => {
		const heading = /^==> text \d+\/\d+ <==\r?\n/.exec(section)?.[0] ?? "";
		return heading + formatJson(section.slice(heading.length), theme, expandHint);
	}).join("");
}
