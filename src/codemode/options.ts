import { MAX_WAIT_MS } from "../terminal/runtime.ts";

export const DEFAULT_SCRIPT_OUTPUT_TOKENS = 10000;
export const DEFAULT_CODEMODE_YIELD_MS = 12_000;
export const MAX_RETAINED_JOBS = 32;
export const CANCEL_SETTLE_GRACE_MS = 1500;
export const CODEMODE_OPTIONS_PREFIX = "// @options:";
const SUPPORTED_PRIME_OPTIONS = new Set(["max_output_tokens", "timeout_ms", "yield_time_ms", "job_id", "cancel"]);
const SUPPORTED_PRIME_OPTIONS_TEXT = "`max_output_tokens`, `timeout_ms`, `yield_time_ms`, `job_id`, and `cancel`";

export function alignTruncation(text: string): string {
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

export function scriptDescription(description: string): string {
	const docsPath = /When a script does not work as described: (.+codemode\.md)\./.exec(description)?.[1];
	const lines = [
		"Run JavaScript in QuickJS with top-level await and return. Use tools for files, shell and network access. For Node APIs such as Buffer and process, run Node in the terminal.",
		"- `await tools.<name>(args)` returns text or the declared structured result. Calls without structured error results throw on failure. Check returned status before dependent work; for a shell command, exit_code=0 means success and session_id allows another wait.",
		"- Pending waits stop when the script ends. Started processes and completed actions can remain in effect.",
		`- Optional first line: \`// @options: {"max_output_tokens": ${DEFAULT_SCRIPT_OUTPUT_TOKENS}, "yield_time_ms": ${DEFAULT_CODEMODE_YIELD_MS}}\`. Scripts running past yield_time_ms (default ${DEFAULT_CODEMODE_YIELD_MS} ms, max ${MAX_WAIT_MS} ms; 0 starts in background) continue in background and return a job_id to collect or cancel later via \`// @options: {"job_id": "...", "yield_time_ms": ...}\` or \`"cancel": true\`. Set timeout_ms for a script-wide deadline.`,
		"",
		"Globals:",
		"- `text(value)`, `image(imageBlockOrDataUrlOrBase64)`, `console.log(...)`, and `return` show results. Pass Errors and Promise.allSettled results directly to preserve error fields. Use `exit()` to end the script.",
		"- `store(key, value)` and `load(key)` share JSON on this branch. Store changes are saved only when the script succeeds.",
		"- `await api(...)` inspects callable APIs (a namespace, tool names, or `{ query, namespace? }` to search); `ALL_TOOLS`, `await searchTools(query, { limit?, namespace? })`, `await describeTool(name)`, and `await describeNamespace(name)` also discover callable tools. Call them with `tools`. `describeTool(name)` throws if the tool is unavailable.",
		`- \`models\`: classifiers and image generation.${docsPath ? ` Models API reference: ${docsPath}.` : ""}`,
	];
	return lines.join("\n");
}

const MAX_TIMEOUT_MS = 2_147_483_647;

export type ParsedCode =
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

export function parsePrimeOptions(code: string): ParsedCode {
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

export function buildForwardCode(parsed: Extract<ParsedCode, { kind: "script" }>, remainingTimeoutMs?: number): string {
	if (remainingTimeoutMs === undefined || remainingTimeoutMs === parsed.timeoutMs) return parsed.forwardCode;
	const upstream: Record<string, unknown> = {};
	if (parsed.maxOutputTokens !== undefined) upstream.max_output_tokens = parsed.maxOutputTokens;
	upstream.timeout_ms = Math.max(1, Math.min(MAX_TIMEOUT_MS, Math.round(remainingTimeoutMs)));
	return `${CODEMODE_OPTIONS_PREFIX} ${JSON.stringify(upstream)}${parsed.eol}${parsed.body}`;
}
