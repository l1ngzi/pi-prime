import {
	AUTH_INLINE_RE, API_KEY_HEADER_INLINE_RE, CLI_FLAG_QUOTED_RE, CLI_FLAG_UNCLOSED_DQ_RE,
	CLI_FLAG_UNCLOSED_SQ_RE, CLI_FLAG_UNQUOTED_RE, COOKIE_HEADER_INLINE_RE, COOKIE_PAIR_RE,
	GENERIC_SK_RE, isPlaceholderOrCode, isSensitiveKeyName, MASK, PROVIDER_TOKEN_RE,
	QUERY_SECRET_RE, redactInlinePem, URL_CREDENTIAL_RE, WEBHOOK_URL_KEY_RE,
} from "./patterns.ts";

export function redactJsonText(
	text: string,
	envValues: readonly string[],
	redactText: (value: string, envValues: readonly string[]) => string,
): string | null {
	const len = text.length;
	let pos = 0;
	let changed = false;
	const chunks: string[] = [];
	let lastEmit = 0;

	const skipWs = () => {
		while (pos < len) {
			const c = text.charCodeAt(pos);
			if (c === 32 || c === 9 || c === 10 || c === 13) pos++;
			else break;
		}
	};

	const scanStringEnd = (): number => {
		if (text.charCodeAt(pos) !== 34) return -1;
		let i = pos + 1;
		while (i < len) {
			const c = text.charCodeAt(i);
			if (c === 92) {
				i += 2;
				continue;
			}
			if (c === 34) return i + 1;
			if (c < 0x20) return -1;
			i++;
		}
		return -1;
	};

	const scanNumberEnd = (): number => {
		let i = pos;
		if (text.charCodeAt(i) === 45) i++;
		if (i >= len) return -1;
		if (text.charCodeAt(i) === 48) {
			i++;
		} else if (text.charCodeAt(i) >= 49 && text.charCodeAt(i) <= 57) {
			while (i < len && text.charCodeAt(i) >= 48 && text.charCodeAt(i) <= 57) i++;
		} else {
			return -1;
		}
		if (i < len && text.charCodeAt(i) === 46) {
			i++;
			const fracStart = i;
			while (i < len && text.charCodeAt(i) >= 48 && text.charCodeAt(i) <= 57) i++;
			if (i === fracStart) return -1;
		}
		if (i < len && (text.charCodeAt(i) === 101 || text.charCodeAt(i) === 69)) {
			i++;
			if (i < len && (text.charCodeAt(i) === 43 || text.charCodeAt(i) === 45)) i++;
			const expStart = i;
			while (i < len && text.charCodeAt(i) >= 48 && text.charCodeAt(i) <= 57) i++;
			if (i === expStart) return -1;
		}
		return i;
	};

	const emitReplace = (start: number, end: number, replacement: string) => {
		chunks.push(text.slice(lastEmit, start), replacement);
		lastEmit = end;
		changed = true;
	};

	// Explicit iterative state machine (unlimited JSON depth, zero stack overflow risk).
	type Frame =
		| { kind: "object"; expect: "key_or_end" | "colon" | "value" | "comma_or_end"; key: string | null }
		| { kind: "array"; expect: "value_or_end" | "comma_or_end"; sensitive: boolean };
	const stack: Frame[] = [];
	let needRoot = true;

	const parseValue = (sensitive: boolean): boolean => {
		skipWs();
		if (pos >= len) return false;
		const ch = text.charCodeAt(pos);
		if (ch === 123) {
			pos++;
			stack.push({ kind: "object", expect: "key_or_end", key: null });
			return true;
		}
		if (ch === 91) {
			pos++;
			stack.push({ kind: "array", expect: "value_or_end", sensitive });
			return true;
		}
		if (ch === 34) {
			const start = pos;
			const end = scanStringEnd();
			if (end === -1) return false;
			pos = end;
			const rawToken = text.slice(start, end);
			let decoded: string;
			try {
				decoded = JSON.parse(rawToken);
			} catch {
				return false;
			}
			if (sensitive && !isPlaceholderOrCode(decoded, true)) {
				if (decoded !== MASK) emitReplace(start, end, `"${MASK}"`);
			} else {
				const redacted = redactText(decoded, envValues);
				if (redacted !== decoded) emitReplace(start, end, JSON.stringify(redacted));
			}
			return true;
		}
		if (ch === 45 || (ch >= 48 && ch <= 57)) {
			const start = pos;
			const end = scanNumberEnd();
			if (end === -1) return false;
			pos = end;
			if (sensitive) {
				const numText = text.slice(start, end);
				if (numText !== "0" && numText !== "1") {
					emitReplace(start, end, `"${MASK}"`);
				}
			}
			return true;
		}
		if (text.startsWith("true", pos)) {
			pos += 4;
			return true;
		}
		if (text.startsWith("false", pos)) {
			pos += 5;
			return true;
		}
		if (text.startsWith("null", pos)) {
			pos += 4;
			return true;
		}
		return false;
	};

	while (true) {
		if (needRoot) {
			needRoot = false;
			skipWs();
			if (pos >= len) return null;
			const ch = text.charCodeAt(pos);
			if (ch !== 123 && ch !== 91) return null;
			if (!parseValue(false)) return null;
			continue;
		}
		const top = stack[stack.length - 1];
		if (!top) break;
		skipWs();
		if (pos >= len) return null;
		const ch = text.charCodeAt(pos);
		if (top.kind === "object") {
			if (top.expect === "key_or_end") {
				if (ch === 125) {
					pos++;
					stack.pop();
					continue;
				}
				const end = scanStringEnd();
				if (end === -1) return null;
				let decodedKey: string;
				try {
					decodedKey = JSON.parse(text.slice(pos, end));
				} catch {
					return null;
				}
				pos = end;
				top.key = decodedKey;
				top.expect = "colon";
			} else if (top.expect === "colon") {
				if (ch !== 58) return null;
				pos++;
				top.expect = "comma_or_end";
				const currentKey = top.key;
				top.key = null;
				if (!parseValue(currentKey !== null && isSensitiveKeyName(currentKey))) return null;
			} else {
				if (ch === 125) {
					pos++;
					stack.pop();
				} else if (ch === 44) {
					pos++;
					skipWs();
					if (pos >= len || text.charCodeAt(pos) === 125) return null;
					top.expect = "key_or_end";
				} else {
					return null;
				}
			}
		} else {
			if (top.expect === "value_or_end") {
				if (ch === 93) {
					pos++;
					stack.pop();
					continue;
				}
				top.expect = "comma_or_end";
				if (!parseValue(top.sensitive)) return null;
			} else {
				if (ch === 93) {
					pos++;
					stack.pop();
				} else if (ch === 44) {
					pos++;
					skipWs();
					if (pos >= len || text.charCodeAt(pos) === 93) return null;
					top.expect = "value_or_end";
				} else {
					return null;
				}
			}
		}
	}

	skipWs();
	if (pos !== len) return null;
	if (!changed) return text;
	chunks.push(text.slice(lastEmit));
	return chunks.join("");
}
