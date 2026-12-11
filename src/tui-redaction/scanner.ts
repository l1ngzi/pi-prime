import { stripVTControlCharacters } from "node:util";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { redactJsonText } from "./json-redact.ts";
import {
	API_KEY_HEADER_INLINE_RE, API_KEY_HEADER_LINE_RE, AUTH_INLINE_RE, AUTH_LINE_RE,
	CLI_FLAG_QUOTED_RE, CLI_FLAG_UNCLOSED_DQ_RE, CLI_FLAG_UNCLOSED_SQ_RE, CLI_FLAG_UNQUOTED_RE,
	CODE_TYPE_OR_EXPR_RE, collectSensitiveEnvValues, COOKIE_HEADER_INLINE_RE, COOKIE_HEADER_LINE_RE, COOKIE_PAIR_RE,
	DIFF_PREFIX_RE, DOUBLE_QUOTED_KV_RE, findInlineCommentIndex, GENERIC_SK_RE, GREP_PREFIX_RE,
	INLINE_ENV_ASSIGN_RE, isPlaceholderOrCode, isSensitiveKeyName, MASK, MAX_OBJECT_DEPTH,
	PEM_BEGIN_LINE_RE, PEM_BEGIN_RE, PEM_END_LINE_RE, PEM_END_RE, PROVIDER_TOKEN_RE,
	PS_ENV_TABLE_LINE_RE, QUERY_SECRET_RE, redactInlinePem, SINGLE_QUOTED_KV_RE,
	SKIP_SCALAR_DETAIL_KEYS, STREAMING_UNCLOSED_JSON_KV_RE, TS_TYPE_ANNOTATION_RE, UNCLOSED_QUOTED_KV_LINE_RE,
	UNQUOTED_KV_LINE_RE, URL_CREDENTIAL_RE, WEBHOOK_URL_KEY_RE, YAML_BLOCK_SCALAR_RE,
} from "./patterns.ts";

function redactSingleLine(line: string, envValues: readonly string[]): string {
	if (!line) return line;
	// If the line is a standalone JSON object/array (e.g. codemode `text(r)` TerminalOutput),
	// run the precision-preserving O(N) JSON redactor so escaped newlines & 64-bit IDs stay intact.
	const trimmedStart = line.trimStart();
	if (
		(trimmedStart.startsWith("{") && trimmedStart.trimEnd().endsWith("}")) ||
		(trimmedStart.startsWith("[") && trimmedStart.trimEnd().endsWith("]"))
	) {
		const redactedJson = redactJsonText(line, envValues, redactTextLinear);
		if (redactedJson !== null) return redactedJson;
	}

	let out = line;
	if (out.includes("PRIVATE KEY")) out = redactInlinePem(out);

	// 1. Unambiguous provider tokens & JWTs.
	out = out.replace(PROVIDER_TOKEN_RE, MASK);
	out = out.replace(GENERIC_SK_RE, MASK);

	// 2. URL embedded credentials & sensitive query parameters.
	if (out.includes("://")) {
		out = out.replace(URL_CREDENTIAL_RE, (full, prefix: string, secret: string, at: string) =>
			isPlaceholderOrCode(secret, true) ? full : `${prefix}${MASK}${at}`,
		);
	}
	if (out.includes("?") || out.includes("&")) {
		out = out.replace(QUERY_SECRET_RE, (full, prefix: string, secret: string) =>
			isPlaceholderOrCode(secret, true) ? full : `${prefix}${MASK}`,
		);
	}

	// 3. HTTP Authorization / API key / Cookie headers (both standalone and inline e.g. `curl -H`).
	const authLine = AUTH_LINE_RE.exec(out);
	if (authLine) {
		const [, prefix, quote, scheme, sp, rest] = authLine;
		const trailingComma = rest!.endsWith(",") ? "," : "";
		const withoutComma = trailingComma ? rest!.slice(0, -1) : rest!;
		const closingQuote = quote && withoutComma.endsWith(quote) ? quote : "";
		const value = closingQuote ? withoutComma.slice(0, -closingQuote.length) : withoutComma;
		if (!isPlaceholderOrCode(value, Boolean(quote))) {
			out = `${prefix}${quote}${scheme}${sp}${MASK}${closingQuote}${trailingComma}`;
		}
	} else if (/authorization/i.test(out)) {
		out = out.replace(AUTH_INLINE_RE, (full, prefix: string, quote: string, scheme: string, sp: string, val: string) =>
			isPlaceholderOrCode(val, Boolean(quote)) ? full : `${prefix}${quote}${scheme}${sp}${MASK}`,
		);
	}
	const apiHeader = API_KEY_HEADER_LINE_RE.exec(out);
	if (apiHeader) {
		const [, prefix, quote, value, suffix] = apiHeader;
		if (!isPlaceholderOrCode(value!, Boolean(quote))) {
			out = `${prefix}${quote}${MASK}${suffix}`;
		}
	} else if (/(?:api-key|auth-token|access-token|secret-key)/i.test(out)) {
		out = out.replace(API_KEY_HEADER_INLINE_RE, (full, prefix: string, value: string) =>
			isPlaceholderOrCode(value, false) ? full : `${prefix}${MASK}`,
		);
	}
	const maskCookiePairs = (body: string) =>
		body.replace(
			COOKIE_PAIR_RE,
			(pair, prefix: string, dqSecret: string | undefined, bareSecret: string | undefined) => {
				const secret = dqSecret ?? bareSecret ?? "";
				if (isPlaceholderOrCode(secret, dqSecret !== undefined)) return pair;
				return dqSecret !== undefined ? `${prefix}"${MASK}"` : `${prefix}${MASK}`;
			},
		);
	const cookieLine = COOKIE_HEADER_LINE_RE.exec(out);
	if (cookieLine) {
		const [, headerPrefix, body] = cookieLine;
		out = `${headerPrefix}${maskCookiePairs(body!)}`;
	} else if (/cookie[ \t]*:/i.test(out)) {
		out = out.replace(COOKIE_HEADER_INLINE_RE, (_full, headerPrefix: string, body: string) => `${headerPrefix}${maskCookiePairs(body)}`);
	}

	// 4. CLI flags (`--password 'two words'`, streaming unclosed `--password "don't-leak`, `--token=abc`).
	if (out.includes("--")) {
		out = out.replace(CLI_FLAG_QUOTED_RE, (full, prefix: string, dq: string | undefined, sq: string | undefined) => {
			const q = dq !== undefined ? '"' : "'";
			const val = dq ?? sq ?? "";
			return isPlaceholderOrCode(val, true) ? full : `${prefix}${q}${MASK}${q}`;
		});
		out = out.replace(CLI_FLAG_UNCLOSED_DQ_RE, (full, prefix: string, val: string) =>
			isPlaceholderOrCode(val, true) ? full : `${prefix}"${MASK}`,
		);
		out = out.replace(CLI_FLAG_UNCLOSED_SQ_RE, (full, prefix: string, val: string) =>
			isPlaceholderOrCode(val, true) ? full : `${prefix}'${MASK}`,
		);
		out = out.replace(CLI_FLAG_UNQUOTED_RE, (full, prefix: string, secret: string) =>
			isPlaceholderOrCode(secret, false) ? full : `${prefix}${MASK}`,
		);
	}

	// 5. Quoted key-value pairs (supports `\"`, `$Env:KEY = '...'`, `export KEY="..."`, `env KEY='...'`, streaming unclosed JSON).
	out = out.replace(DOUBLE_QUOTED_KV_RE, (full, prefix: string, _kq: string, key: string, value: string) => {
		if (!isSensitiveKeyName(key) || isPlaceholderOrCode(value, true)) return full;
		return `${prefix}"${MASK}"`;
	});
	out = out.replace(SINGLE_QUOTED_KV_RE, (full, prefix: string, _kq: string, key: string, value: string) => {
		if (!isSensitiveKeyName(key) || isPlaceholderOrCode(value, true)) return full;
		return `${prefix}'${MASK}'`;
	});
	out = out.replace(STREAMING_UNCLOSED_JSON_KV_RE, (full, prefix: string, key: string, value: string) => {
		if (!isSensitiveKeyName(key) || isPlaceholderOrCode(value, true)) return full;
		return `${prefix}"${MASK}`;
	});

	// 6. Whole-line unquoted key-value assignment (O(N) comment scan, env/YAML/code-aware).
	const unquoted = !authLine && !apiHeader && !cookieLine ? UNQUOTED_KV_LINE_RE.exec(out) : null;
	if (unquoted) {
		const [, prefix, key, sep, rawVal] = unquoted;
		const isCookieHeader = /^(?:set-)?cookie$/i.test(key!) && rawVal!.includes("=");
		if (!isCookieHeader && isSensitiveKeyName(key!)) {
			const commentIdx = findInlineCommentIndex(rawVal!);
			const body = commentIdx >= 0 ? rawVal!.slice(0, commentIdx) : rawVal!;
			const comment = commentIdx >= 0 ? rawVal!.slice(commentIdx) : "";
			const trailing = /[,;]$/.exec(body)?.[0] ?? "";
			const cleanVal = trailing ? body.slice(0, -1).trimEnd() : body.trimEnd();
			const isEnvStyle =
				sep === "=" &&
				(/^[A-Z0-9_]+$/.test(key!) ||
					/^[ \t]*(?:export[ \t]+|\$[eE][nN][vV]:)/.test(prefix!));
			const isCodeTypeDecl =
				trailing === ";" &&
				!isEnvStyle &&
				(TS_TYPE_ANNOTATION_RE.test(cleanVal) || CODE_TYPE_OR_EXPR_RE.test(cleanVal));
			const skip = isEnvStyle
				? isPlaceholderOrCode(cleanVal, true)
				: isCodeTypeDecl || isPlaceholderOrCode(cleanVal, false);
			if (!skip && (isEnvStyle || sep === ":" || !/[ \t]/.test(cleanVal))) {
				out = `${prefix}${MASK}${trailing}${comment}`;
			}
		}
	}

	// 7. Inline shell env assignments (`env API_TOKEN=secret app`, `$Env:API_KEY=val`).
	if (out.includes("=")) {
		out = out.replace(INLINE_ENV_ASSIGN_RE, (full, prefix: string, key: string, secret: string) => {
			if (!isSensitiveKeyName(key)) return full;
			const isEnvPrefix = /(?:^|[ \t;|&(])(?:(?:export|env)[ \t]+|\$[eE][nN][vV]:)$/.test(prefix);
			if (!isEnvPrefix && !/^[A-Z][A-Z0-9_]{2,}$/.test(key)) return full;
			if (isPlaceholderOrCode(secret, true)) return full;
			return `${prefix}${key}=${MASK}`;
		});
	}

	// 8. PowerShell `Get-ChildItem Env:` columns (case-insensitive variable names).
	const psEnv = PS_ENV_TABLE_LINE_RE.exec(out);
	if (psEnv) {
		const [, prefix, key, value] = psEnv;
		if (isSensitiveKeyName(key!) && !isPlaceholderOrCode(value!.trim(), true)) {
			out = `${prefix}${MASK}`;
		}
	}

	// 9. Live sensitive single-line environment variable values printed bare.
	for (const secret of envValues) {
		if (!secret.includes("\n") && out.includes(secret)) {
			out = out.split(secret).join(MASK);
		}
	}

	return out;
}

function hasUnclosedQuote(rest: string, quote: string): boolean {
	for (let i = 0; i < rest.length; i++) {
		if (rest[i] === "\\" && quote === '"') {
			i++;
			continue;
		}
		if (rest[i] === quote) return false;
	}
	return true;
}

interface LineScanState {
	inPem: boolean;
	inQuotedSecret: string | null;
	yamlBlockIndent: number | null;
	yamlBlockEmittedMask: boolean;
}

function createLineScanState(): LineScanState {
	return {
		inPem: false,
		inQuotedSecret: null,
		yamlBlockIndent: null,
		yamlBlockEmittedMask: false,
	};
}

function redactTextLinear(text: string, envValues: readonly string[], state?: LineScanState): string {
	if (!text) return text;

	// If not inside an ongoing cross-block multiline state and the entire text is valid JSON,
	// redact structurally in O(N) without IEEE-754 number loss or depth limits.
	const activeMultiline =
		state !== undefined && (state.inPem || state.inQuotedSecret !== null || state.yamlBlockIndent !== null);
	if (!activeMultiline) {
		const trimmed = text.trim();
		if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
			const redactedJson = redactJsonText(text, envValues, redactTextLinear);
			if (redactedJson !== null) return redactedJson;
		}
	}

	// Strip ANSI escape codes when present so color sequences cannot split key names or values.
	let source = text.includes("\x1b") ? stripVTControlCharacters(text) : text;

	// Replace multiline live sensitive env values (e.g. non-PEM multiline keys) before line splitting.
	for (const secret of envValues) {
		if (secret.includes("\n") && source.includes(secret)) {
			source = source.split(secret).join(MASK);
		}
	}

	const scan = state ?? createLineScanState();
	const lines = source.split("\n");
	const out: string[] = [];

	for (let i = 0; i < lines.length; i++) {
		const rawLine = lines[i]!;
		const cr = rawLine.endsWith("\r") ? "\r" : "";
		const line = cr ? rawLine.slice(0, -1) : rawLine;

		// Preserve optional edit-diff prefix (`+12 `, ` 12 `, `+`, `-`) and optional grep `file:line: ` prefix.
		const diffMatch = DIFF_PREFIX_RE.exec(line);
		const diffPrefix = diffMatch ? diffMatch[1]! : "";
		const afterDiff = diffPrefix ? line.slice(diffPrefix.length) : line;
		const grepMatch = GREP_PREFIX_RE.exec(afterDiff);
		const candidateGrep = grepMatch ? grepMatch[1]! : "";
		const grepPrefix =
			candidateGrep && !isSensitiveKeyName(candidateGrep.split(/[:-]\d+[:-]/)[0] ?? "")
				? candidateGrep
				: "";
		const linePrefix = diffPrefix + grepPrefix;
		const body = grepPrefix ? afterDiff.slice(grepPrefix.length) : afterDiff;

		// 1. Inside a multiline PEM private key block.
		if (scan.inPem) {
			if (PEM_END_LINE_RE.test(body)) {
				scan.inPem = false;
				out.push(line + cr);
			}
			continue;
		}

		// 2. Inside a multiline quoted `.env` / shell secret.
		if (scan.inQuotedSecret !== null) {
			if (!hasUnclosedQuote(body, scan.inQuotedSecret)) {
				scan.inQuotedSecret = null;
			}
			continue;
		}

		// 3. Inside a YAML block scalar (`password: |` / `secret: >`).
		if (scan.yamlBlockIndent !== null) {
			const indentMatch = /^([ \t]*)(.*)$/.exec(body)!;
			const indent = indentMatch[1]!.length;
			const content = indentMatch[2]!;
			if (content === "" || indent > scan.yamlBlockIndent) {
				if (content !== "" && !scan.yamlBlockEmittedMask) {
					out.push(`${linePrefix}${indentMatch[1]}${MASK}${cr}`);
					scan.yamlBlockEmittedMask = true;
				}
				continue;
			}
			scan.yamlBlockIndent = null;
			scan.yamlBlockEmittedMask = false;
		}

		// Check for start of multiline PEM block (standalone header or multiline template literal).
		if (PEM_BEGIN_LINE_RE.test(body) && !PEM_END_RE.test(body)) {
			out.push(line + cr);
			out.push(`${linePrefix}${MASK}${cr}`);
			scan.inPem = true;
			continue;
		}

		// Check for start of YAML block scalar under a sensitive key.
		const yamlBlock = YAML_BLOCK_SCALAR_RE.exec(body);
		if (yamlBlock && isSensitiveKeyName(yamlBlock[2]!)) {
			scan.yamlBlockIndent = yamlBlock[1]!.length;
			scan.yamlBlockEmittedMask = false;
			out.push(line + cr);
			continue;
		}

		// Check for start of multiline unclosed quoted secret (`.env` / streaming partial output).
		const unclosed = UNCLOSED_QUOTED_KV_LINE_RE.exec(body);
		if (unclosed && isSensitiveKeyName(unclosed[2]!) && hasUnclosedQuote(unclosed[4]!, unclosed[3]!)) {
			const [, prefix, , quote] = unclosed;
			scan.inQuotedSecret = quote!;
			out.push(`${linePrefix}${prefix}${quote}${MASK}${quote}${cr}`);
			continue;
		}

		const redactedBody = redactSingleLine(body, envValues);
		let fullLine = `${linePrefix}${redactedBody}`;
		if (linePrefix) {
			for (const secret of envValues) {
				if (!secret.includes("\n") && fullLine.includes(secret)) {
					fullLine = fullLine.split(secret).join(MASK);
				}
			}
		}
		out.push(`${fullLine}${cr}`);
	}

	const joined = out.join("\n");
	return joined === text ? text : joined;
}

export function redactSecrets(text: string, env?: NodeJS.ProcessEnv): string {
	if (!text) return text;
	const envValues = collectSensitiveEnvValues(env ?? process.env);
	return redactTextLinear(text, envValues);
}

function redactValueInternal(
	value: unknown,
	envValues: readonly string[],
	seen: WeakMap<object, unknown>,
	seenSensitive: WeakMap<object, unknown>,
	depth: number,
	skipScalarDetailKeys: boolean,
	parentSensitive = false,
): unknown {
	if (typeof value === "string") {
		if (parentSensitive && !isPlaceholderOrCode(value, true)) return value === MASK ? value : MASK;
		return redactTextLinear(value, envValues);
	}
	if (typeof value === "number" && parentSensitive && value !== 0 && value !== 1) return MASK;
	if (!value || typeof value !== "object" || depth > MAX_OBJECT_DEPTH) return value;
	if (value instanceof Uint8Array || value instanceof Date || value instanceof RegExp) return value;
	const cache = parentSensitive ? seenSensitive : seen;
	if (cache.has(value)) return cache.get(value);

	if (Array.isArray(value)) {
		const copy: unknown[] = new Array(value.length);
		cache.set(value, copy);
		let changed = false;
		for (let i = 0; i < value.length; i++) {
			const item = value[i];
			const redacted = redactValueInternal(
				item,
				envValues,
				seen,
				seenSensitive,
				depth + 1,
				skipScalarDetailKeys,
				parentSensitive,
			);
			if (redacted !== item) changed = true;
			copy[i] = redacted;
		}
		if (!changed) {
			cache.set(value, value);
			return value;
		}
		return copy;
	}

	// Only clone plain objects / shallow records; leave class instances untouched.
	const proto = Object.getPrototypeOf(value);
	if (proto !== Object.prototype && proto !== null) return value;

	const record = value as Record<string, unknown>;
	const copy: Record<string, unknown> = {};
	seen.set(value, copy);
	let changed = false;
	for (const [k, v] of Object.entries(record)) {
		if (skipScalarDetailKeys && SKIP_SCALAR_DETAIL_KEYS.has(k) && (v === null || typeof v !== "object")) {
			copy[k] = v;
			continue;
		}
		const keySensitive = isSensitiveKeyName(k);
		if (typeof v === "string" && keySensitive && !isPlaceholderOrCode(v, true)) {
			copy[k] = MASK;
			if (v !== MASK) changed = true;
			continue;
		}
		if (typeof v === "number" && keySensitive && v !== 0 && v !== 1) {
			copy[k] = MASK;
			changed = true;
			continue;
		}
		const redacted = redactValueInternal(
			v,
			envValues,
			seen,
			seenSensitive,
			depth + 1,
			skipScalarDetailKeys,
			keySensitive && Array.isArray(v),
		);
		if (redacted !== v) changed = true;
		copy[k] = redacted;
	}
	if (!changed) {
		seen.set(value, value);
		return value;
	}
	return copy;
}

export function redactToolResult<T>(result: AgentToolResult<T>, env?: NodeJS.ProcessEnv): AgentToolResult<T> {
	const envValues = collectSensitiveEnvValues(env ?? process.env);
	const scanState = createLineScanState();
	let contentChanged = false;
	const content = result.content.map(block => {
		if (block.type !== "text") return block;
		const text = redactTextLinear(block.text, envValues, scanState);
		if (text === block.text) return block;
		contentChanged = true;
		return { ...block, text };
	});
	const details = redactValueInternal(result.details, envValues, new WeakMap(), new WeakMap(), 0, true) as T;
	if (!contentChanged && details === result.details) return result;
	return { ...result, content: contentChanged ? content : result.content, details };
}

export function redactArgs(args: unknown, env?: NodeJS.ProcessEnv): unknown {
	if (!args || typeof args !== "object") return args;
	const envValues = collectSensitiveEnvValues(env ?? process.env);
	return redactValueInternal(args, envValues, new WeakMap(), new WeakMap(), 0, false);
}
