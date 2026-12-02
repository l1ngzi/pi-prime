import { stripVTControlCharacters } from "node:util";
import type { AgentToolResult, ExtensionAPI, KeybindingHints, Theme, ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import { Container, getCapabilities, Text, type Component } from "@earendil-works/pi-tui";

const MASK = "[REDACTED]";
const FALLBACK_PREVIEW_LINES = 10;
const COLLAPSED_ARGS_CHARS = 100;
const MAX_OBJECT_DEPTH = 64;

// Top-level / scalar tool-detail metadata keys that must stay clickable and machine-readable.
// Only skipped for non-object scalar values inside `result.details` (never skipped for nested
// objects, arbitrary JSON text, or tool arguments).
const SKIP_SCALAR_DETAIL_KEYS = new Set([
	"full_output_path",
	"fullOutputPath",
	"path",
	"file_path",
	"cwd",
	"workdir",
	"mimeType",
	"termination_reason",
	"status",
	"close_status",
	"toolName",
	"name",
	"id",
	"type",
	"role",
	"session_id",
	"exit_code",
]);

// High-confidence token prefixes that are secrets even without a surrounding key name.
const PROVIDER_TOKEN_RE =
	/\b(?:sk-ant-[A-Za-z0-9_-]{16,}|sk-(?:proj|svcacct)-[A-Za-z0-9_-]{16,}|sk-or-v1-[0-9a-fA-F]{32,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|xai-[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{35}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|(?:AKIA|ASIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA)[0-9A-Z]{16}|xox[baprs]-[0-9A-Za-z-]{10,}|npm_[A-Za-z0-9]{30,}|pypi-[A-Za-z0-9_-]{30,}|glpat-[A-Za-z0-9_-]{20,}|hf_[A-Za-z0-9]{25,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}|dp\.(?:st|pt|ct|sa)\.[A-Za-z0-9_-]{20,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g;

// Generic `sk-<alnum>` keys (require both letters and digits to avoid hyphenated slugs).
const GENERIC_SK_RE = /\bsk-(?=[A-Za-z0-9]*[A-Za-z])(?=[A-Za-z0-9]*\d)[A-Za-z0-9]{20,}\b/g;

// PEM markers (matched per-line in an O(N) state machine — never multi-line backtracking regexes).
// End-of-line anchor matches both standalone PEM headers and multiline JS template literals
// (``const k = `-----BEGIN PRIVATE KEY-----``), while ignoring single-line string constants
// like `const header = "-----BEGIN PRIVATE KEY-----";` that have trailing quotes/semicolons.
const PEM_BEGIN_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/;
const PEM_END_RE = /-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/;
const PEM_BEGIN_LINE_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[ \t]*$/;
const PEM_END_LINE_RE = /-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/;

// Optional edit-diff line prefix: consume ONLY the single separator space after line numbers
// so YAML / source indentation on the line body is preserved intact.
const DIFF_PREFIX_RE = /^([+-][ \t]*\d+[ \t]|[ \t]+\d+[ \t]|\+(?!\+)|-(?!-)|-(?=-----(?:BEGIN|END) ))/;
// Optional grep/ripgrep prefixes (`file:line: `, `file-line- `, single-file `line: `, or `file:`):
// strictly forbids `=` before the separator so `.env` values like `DB_PASSWORD=demo-value-42-local`
// are NEVER mistaken for a grep context prefix.
const GREP_PREFIX_RE =
	/^((?![a-zA-Z][a-zA-Z0-9+.-]*:\/\/)(?:(?:[A-Za-z]:[\\/])?[^\s:=][^:=\r\n]{0,240}:\d+:[ \t]?|(?:[A-Za-z]:[\\/])?[A-Za-z0-9_./\\-]*[./\\][A-Za-z0-9_.-]+-\d+-[ \t]?|\d+:[ \t]?|(?:[A-Za-z]:[\\/])?[A-Za-z0-9_./\\-]*[./\\][A-Za-z0-9_.-]+:[ \t]?))/;

// URL userinfo passwords: scheme://user:password@host
const URL_CREDENTIAL_RE = /(\b[a-z][a-z0-9+.-]{1,15}:\/\/[^/\s:@"'`<>\\]{0,128}:)(?!\[REDACTED\])([^/\s@"'`<>\\\x00-\x1f]+)(@)/gi;

// Sensitive URL query parameters.
const QUERY_SECRET_RE =
	/([?&](?:api[_-]?key|access[_-]?token|auth[_-]?token|id[_-]?token|refresh[_-]?token|token|secret|password|passwd|client[_-]?secret|private[_-]?key|sig|signature|x-amz-signature|x-amz-security-token|x-amz-credential)=)(?!\[REDACTED\])([^&\s"'`<>#\\\x00-\x1f]+)/gi;

// Single-line HTTP Authorization / API key / Cookie headers (horizontal whitespace only — O(N)).
const AUTH_LINE_RE =
	/^([ \t]*(?:["']?(?:proxy-)?authorization["']?)[ \t]*[:=][ \t]*)(["']?)(bearer|basic|token|digest|apikey|aws4-hmac-sha256)([ \t]+)(.+)$/i;
const AUTH_INLINE_RE =
	/(\b(?:proxy-)?authorization[ \t]*[:=][ \t]*)(["']?)(bearer|basic|token|digest|apikey|aws4-hmac-sha256)([ \t]+)(?!\[REDACTED\])([^"'\r\n}]+)/gi;
const API_KEY_HEADER_LINE_RE =
	/^([ \t]*(?:["']?(?:x-api-key|x-goog-api-key|x-auth-token|x-access-token|x-secret-key|api-key)["']?)[ \t]*[:=][ \t]*)(["']?)(?!\[REDACTED\])([^"'\r\n]+)(\2[ \t]*,?)$/i;
const API_KEY_HEADER_INLINE_RE =
	/(\b(?:x-api-key|x-goog-api-key|x-auth-token|x-access-token|x-secret-key|api-key)[ \t]*:[ \t]*)(?!\[REDACTED\])([^"'\r\n},;\s]+)/gi;
const COOKIE_HEADER_LINE_RE = /^([ \t]*(?:set-)?cookie[ \t]*:[ \t]*)([^\r\n]+)$/i;
const COOKIE_HEADER_INLINE_RE = /(\b(?:set-)?cookie[ \t]*:[ \t]*)([^"'\r\n}]+)/gi;
const COOKIE_PAIR_RE =
	/(\b(?:session(?:_?id)?|jsessionid|phpsessid|asp\.net_sessionid|aspsessionid[a-z0-9]*|sid|auth(?:_?token)?|access_?token|refresh_?token|id_?token|jwt|token|csrf(?:_?token)?|xsrf(?:[_-]?token)?|connect\.sid|__secure-[a-z0-9_-]+)=)(?!\[REDACTED\]|"\[REDACTED\]")(?:"([^"\r\n;]{4,})"|([^;\s"',}\]\x00-\x1f\\]{4,}))/gi;

// CLI flags supporting quoted values with spaces (`--password 'two words'`), streaming unclosed quotes, and unquoted tokens.
const CLI_FLAG_QUOTED_RE =
	/(--(?:password|passwd|passphrase|token|api-key|apikey|secret|client-secret|access-token|auth-token|private-key)(?:=|[ \t]+))(?:"((?:[^"\\]|\\.)+)"|'((?:[^'\\]|\\.)+)')/gi;
const CLI_FLAG_UNCLOSED_DQ_RE =
	/(--(?:password|passwd|passphrase|token|api-key|apikey|secret|client-secret|access-token|auth-token|private-key)(?:=|[ \t]+))"((?:[^"\\]|\\.)+)$/i;
const CLI_FLAG_UNCLOSED_SQ_RE =
	/(--(?:password|passwd|passphrase|token|api-key|apikey|secret|client-secret|access-token|auth-token|private-key)(?:=|[ \t]+))'((?:[^'\\]|\\.)+)$/i;
const CLI_FLAG_UNQUOTED_RE =
	/(--(?:password|passwd|passphrase|token|api-key|apikey|secret|client-secret|access-token|auth-token|private-key)(?:=|[ \t]+))(?!["']|\[REDACTED\])([^\s"'\\\x00-\x1f]+)/gi;

// Webhook URLs are bearer credentials despite ending in `_URL` / `Url`.
const WEBHOOK_URL_KEY_RE = /(?:^|[_-])webhook[_-]?url$|webhookUrl$/i;

// Core sensitive identifier patterns (for env vars, JSON/YAML/TOML keys, PowerShell env tables).
// Note: `session_id` / `sessionId` is excluded from generic KV because terminal outputs use numeric `session_id`.
const SENSITIVE_KEY_PART_RE =
	/(?:^|[_-])(?:api[_-]?key|secret|pass(?:word|wd|phrase)?|private[_-]?key|access[_-]?key|auth[_-]?token|access[_-]?token|refresh[_-]?token|bearer[_-]?token|id[_-]?token|session[_-]?token|client[_-]?secret|signing[_-]?key|encryption[_-]?key|master[_-]?key|webhook[_-]?secret|credential|cookie|jwt|token|pat|authorization)(?:$|[_-])/i;
const CAMEL_SENSITIVE_KEY_RE =
	/(?:apiKey|secretKey|clientSecret|privateKey|accessKey|signingKey|encryptionKey|masterKey|webhookSecret|authToken|accessToken|refreshToken|bearerToken|idToken|sessionToken|password|passwd|passphrase|secret|credential|cookie|token|authorization)$/i;

// Word-boundary benign metadata suffixes: separate snake/kebab (case-insensitive) and camelCase (case-sensitive!)
// so uppercase `GITHUB_PAT` is NOT misclassified as ending in `at`.
const BENIGN_DELIM_SUFFIX_RE =
	/[_-](?:count|tokens|limit|max|min|length|len|size|timeout|ms|seconds|ttl|mode|type|kind|format|header|env|var|name|path|file|dir|directory|ext|prefix|suffix|enabled|disabled|required|optional|prompt|hint|label|description|title|message|error|status|code|state|index|offset|port|host|hostname|url|uri|endpoint|domain|region|version|algo|algorithm|expires|expiry|at|date|time|age|duration|retry|retries|interval|check|valid|verified|present|missing|exists|found|set|redacted|masked)$/i;
const BENIGN_CAMEL_SUFFIX_RE =
	/[a-z](?:Count|Tokens|Limit|Max|Min|Length|Len|Size|Timeout|Ms|Seconds|Ttl|Mode|Type|Kind|Format|Header|Env|Var|Name|Path|File|Dir|Directory|Ext|Prefix|Suffix|Enabled|Disabled|Required|Optional|Prompt|Hint|Label|Description|Title|Message|Error|Status|Code|State|Index|Offset|Port|Host|Hostname|Url|Uri|Endpoint|Domain|Region|Version|Algo|Algorithm|Expires|Expiry|At|Date|Time|Age|Duration|Retry|Retries|Interval|Check|Valid|Verified|Present|Missing|Exists|Found|Set|Redacted|Masked)$/;

const PLACEHOLDER_RE =
	/^(?:true|false|null|undefined|none|nil|nan|0|1|[-=_~]{2,}|\*{2,}|•{2,}|\.{3,}|\[redacted\]|<[^>]+>|\[[^\]]+\]|\$\{?[\w.-]+\}?|%[\w.-]+%|\{\{[^}]+\}\}|your[_-]?[a-z0-9_-]*|replace[_-]?me|changeme|placeholder|example|dummy|sample|todo|xxx+)$/i;

const CODE_TYPE_OR_EXPR_RE =
	/^(?:string|number|boolean|unknown|any|void|never|object|bigint|symbol|true|false|null|undefined)(?:\[\]|\s*\|\s*(?:string|number|boolean|unknown|any|void|never|null|undefined))*$|^(?:process\.env|env|ctx|args|options|config|params|this|req|res|headers|settings|secrets?)\.[A-Za-z0-9_$.?-]+$|^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*\([^)]*\)$/;
const CODE_STATEMENT_RE =
	/^(?:await|new|return|typeof|void|delete|yield|throw|function|async)\b|=>|===|!==|&&|\|\||\?\./;
const TS_TYPE_ANNOTATION_RE = /^[A-Z][A-Za-z0-9_]*(?:<[^<>]+>)?(?:\[\])?(?:[ \t]*\|[ \t]*(?:[A-Z][A-Za-z0-9_]*|string|number|boolean|null|undefined))*$/;

// Filesystem path heuristic for live env filtering (avoids falsely discarding Base64 secrets starting with `/`).
const FS_PATH_RE =
	/^(?:[A-Za-z]:[\\/]|\\\\[^\\]+\\|\/(?:etc|usr|var|tmp|home|root|opt|bin|sbin|lib|lib64|srv|mnt|media|proc|sys|dev|run|Users|Volumes|Applications|Library|System|private)(?:\/|$))/;

// Single-line KV patterns (horizontal whitespace `[ \t]*` only — never crosses newlines!).
const DOUBLE_QUOTED_KV_RE =
	/((?:^|[{, \t])(?:(?:export|env)[ \t]+)?(?:\$[eE][nN][vV]:)?(["']?)([A-Za-z_][A-Za-z0-9_.-]{1,63})\2[ \t]*[:=][ \t]*)"((?:[^"\\]|\\.)+)"/g;
const SINGLE_QUOTED_KV_RE =
	/((?:^|[{, \t])(?:(?:export|env)[ \t]+)?(?:\$[eE][nN][vV]:)?(["']?)([A-Za-z_][A-Za-z0-9_.-]{1,63})\2[ \t]*[:=][ \t]*)'((?:[^'\\]|\\.)+)'/g;
const STREAMING_UNCLOSED_JSON_KV_RE =
	/((?:^|[{, \t])"([A-Za-z_][A-Za-z0-9_.-]{1,63})"[ \t]*:[ \t]*)"((?:[^"\\]|\\.)+)$/;
const INLINE_ENV_ASSIGN_RE =
	/((?:^|[ \t;|&(])(?:(?:export|env)[ \t]+)?(?:\$[eE][nN][vV]:)?)([A-Za-z_][A-Za-z0-9_]{1,63})=(?!["']|\[REDACTED\])([^\s"'\\\x00-\x1f;|&)]+)/g;
const UNQUOTED_KV_LINE_RE =
	/^([ \t]*(?:export[ \t]+)?(?:\$[eE][nN][vV]:)?([A-Za-z_][A-Za-z0-9_.-]{1,63})[ \t]*([:=])[ \t]*)(?!["'\s]|\[REDACTED\])(.+)$/;
const UNCLOSED_QUOTED_KV_LINE_RE =
	/^([ \t]*(?:(?:export|env)[ \t]+)?(?:\$[eE][nN][vV]:)?([A-Za-z_][A-Za-z0-9_.-]{1,63})[ \t]*[:=][ \t]*)(["'])(.*)$/;
const YAML_BLOCK_SCALAR_RE =
	/^([ \t]*)([A-Za-z_][A-Za-z0-9_.-]{1,63})[ \t]*:[ \t]*([|>][+-]?\d*)[ \t]*(?:#.*)?$/;
// PowerShell `Get-ChildItem Env:` columns (case-insensitive variable names, 2+ spaces separator).
const PS_ENV_TABLE_LINE_RE = /^([ \t]*([A-Za-z_][A-Za-z0-9_]{2,63})[ \t]{2,})([^\r\n]+)$/;

export function isSensitiveKeyName(name: string): boolean {
	const trimmed = name.trim();
	if (!trimmed || trimmed.length > 96) return false;
	if (WEBHOOK_URL_KEY_RE.test(trimmed)) return true;
	if (BENIGN_DELIM_SUFFIX_RE.test(trimmed) || BENIGN_CAMEL_SUFFIX_RE.test(trimmed)) return false;
	return SENSITIVE_KEY_PART_RE.test(trimmed) || CAMEL_SENSITIVE_KEY_RE.test(trimmed);
}

function isPlaceholderOrCode(value: string, quoted: boolean): boolean {
	const trimmed = value.trim();
	if (!trimmed) return true;
	if (PLACEHOLDER_RE.test(trimmed)) return true;
	if (!quoted) {
		if (CODE_TYPE_OR_EXPR_RE.test(trimmed) || CODE_STATEMENT_RE.test(trimmed)) return true;
		if (/^[{}\[\]()<>,;:=!&|?+\-/*]+$/.test(trimmed)) return true;
		// Reject multi-token code expressions containing function calls or member accesses.
		if (/[()]/.test(trimmed) && /[ \t]/.test(trimmed)) return true;
	}
	return false;
}

export function collectSensitiveEnvValues(env: NodeJS.ProcessEnv = process.env): string[] {
	const values = new Set<string>();
	for (const [key, raw] of Object.entries(env)) {
		if (!raw || !isSensitiveKeyName(key)) continue;
		const trimmed = raw.trim();
		if (trimmed.length < 8) continue;
		if (PLACEHOLDER_RE.test(trimmed)) continue;
		// Skip local filesystem paths without discarding leading-`/` Base64 secrets or webhook URLs.
		if (FS_PATH_RE.test(trimmed)) continue;
		values.add(trimmed);
	}
	return [...values].sort((a, b) => b.length - a.length);
}

/** O(N) linear finder for inline shell/YAML `#` comments preceded by horizontal whitespace. */
function findInlineCommentIndex(value: string): number {
	let pos = value.indexOf("#");
	while (pos !== -1) {
		if (pos > 0 && (value[pos - 1] === " " || value[pos - 1] === "\t")) {
			let start = pos - 1;
			while (start > 0 && (value[start - 1] === " " || value[start - 1] === "\t")) start--;
			return start;
		}
		pos = value.indexOf("#", pos + 1);
	}
	return -1;
}

function redactInlinePem(line: string): string {
	let out = line;
	let cursor = 0;
	while (cursor < out.length) {
		const beginMatch = PEM_BEGIN_RE.exec(out.slice(cursor));
		if (!beginMatch) break;
		const beginStart = cursor + beginMatch.index;
		const beginEnd = beginStart + beginMatch[0].length;
		const endMatch = PEM_END_RE.exec(out.slice(beginEnd));
		if (!endMatch) {
			// Single-line truncated JSON-escaped PEM (`-----BEGIN ...-----\nMIIE...`)
			if (out.slice(beginEnd).startsWith("\\n")) {
				const tail = out.slice(beginEnd + 2);
				// Stop at closing unescaped double quote if embedded inside a JSON string.
				let stop = tail.length;
				for (let i = 0; i < tail.length; i++) {
					if (tail[i] === "\\") {
						i++;
						continue;
					}
					if (tail[i] === '"') {
						stop = i;
						break;
					}
				}
				const replacement = `${beginMatch[0]}\\n${MASK}`;
				out = out.slice(0, beginStart) + replacement + tail.slice(stop);
				cursor = beginStart + replacement.length;
				continue;
			}
			break;
		}
		const endStart = beginEnd + endMatch.index;
		const endEnd = endStart + endMatch[0].length;
		const sep = out.slice(beginEnd, endStart).includes("\\n") ? "\\n" : "\n";
		const replacement = `${beginMatch[0]}${sep}${MASK}${sep}${endMatch[0]}`;
		out = out.slice(0, beginStart) + replacement + out.slice(endEnd);
		cursor = beginStart + replacement.length;
	}
	return out;
}

/**
 * Exact O(N) zero-precision-loss JSON token redactor.
 * - Preserves 64-bit integer literals verbatim (no IEEE-754 rounding via JSON.parse/stringify).
 * - Preserves original formatting, whitespace, and arbitrary nesting depth.
 * - Redacts sensitive string and numeric fields by key name, and runs linear text redaction on
 *   decoded non-sensitive string values (so embedded `\n`, URLs, and env tables are redacted cleanly).
 * Returns `null` if the input is not valid JSON so callers fall through to linear text scanning.
 */
function redactJsonText(text: string, envValues: readonly string[]): string | null {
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
				const redacted = redactTextLinear(decoded, envValues);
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

function redactSingleLine(line: string, envValues: readonly string[]): string {
	if (!line) return line;
	// If the line is a standalone JSON object/array (e.g. codemode `text(r)` TerminalOutput),
	// run the precision-preserving O(N) JSON redactor so escaped newlines & 64-bit IDs stay intact.
	const trimmedStart = line.trimStart();
	if (
		(trimmedStart.startsWith("{") && trimmedStart.trimEnd().endsWith("}")) ||
		(trimmedStart.startsWith("[") && trimmedStart.trimEnd().endsWith("]"))
	) {
		const redactedJson = redactJsonText(line, envValues);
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
			const redactedJson = redactJsonText(text, envValues);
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

function redactArgs(args: unknown, env?: NodeJS.ProcessEnv): unknown {
	if (!args || typeof args !== "object") return args;
	const envValues = collectSensitiveEnvValues(env ?? process.env);
	return redactValueInternal(args, envValues, new WeakMap(), new WeakMap(), 0, false);
}

function sanitizeDisplayText(text: string): string {
	return stripVTControlCharacters(text)
		.replace(/\r\n/g, "\n")
		.replace(/\r/g, "")
		.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
}

function renderFallbackCall(name: string, args: unknown, theme: Theme, expanded: boolean): Component {
	const header = theme.fg("toolTitle", theme.bold(name));
	if (args == null) return new Text(header, 0, 0);
	const entries =
		typeof args === "object" && !Array.isArray(args)
			? Object.entries(args as Record<string, unknown>)
			: [["args", args] as const];
	if (entries.length === 0) return new Text(header, 0, 0);
	if (expanded) {
		const lines = entries.map(([key, value]) => {
			let text: string;
			if (typeof value === "string") {
				text = value;
			} else {
				try {
					text = JSON.stringify(value, null, 2) ?? String(value);
				} catch {
					text = String(value);
				}
			}
			const clean = sanitizeDisplayText(text).replace(/\t/g, "   ");
			return `  ${key}: ${clean.split("\n").join("\n    ")}`;
		});
		return new Text(`${header}\n${theme.fg("muted", lines.join("\n"))}`, 0, 0);
	}
	const pairs = entries
		.map(([key, value]) => {
			let encoded: string;
			try {
				encoded = JSON.stringify(value) ?? String(value);
			} catch {
				encoded = String(value);
			}
			return `${key}=${sanitizeDisplayText(encoded)}`;
		})
		.join(" ");
	const preview = pairs.length > COLLAPSED_ARGS_CHARS ? `${pairs.slice(0, COLLAPSED_ARGS_CHARS - 3)}...` : pairs;
	return new Text(`${header} ${theme.fg("muted", preview)}`, 0, 0);
}

function renderFallbackResult(
	result: AgentToolResult<unknown>,
	options: ToolRenderResultOptions,
	theme: Theme,
	context: Pick<KeybindingHints, "keyHint"> & { isError: boolean; showImages?: boolean },
): Component {
	const rawText = result.content
		.filter((c): c is { type: "text"; text: string } => c.type === "text")
		.map(c => c.text)
		.join("\n");
	const output = sanitizeDisplayText(rawText);
	const images = result.content.filter((c): c is { type: "image"; mimeType: string; data: string } => c.type === "image");
	const canShowImages = (context.showImages ?? true) && Boolean(getCapabilities().images);
	const imagePlaceholders =
		images.length > 0 && !canShowImages ? images.map(img => `[image: ${img.mimeType}]`) : [];
	const combinedOutput = [output, ...imagePlaceholders].filter(Boolean).join("\n");
	if (!combinedOutput) {
		return new Container();
	}
	const lines = combinedOutput.split("\n");
	const displayLines = options.expanded ? lines : lines.slice(0, FALLBACK_PREVIEW_LINES);
	const remaining = lines.length - displayLines.length;
	const color = context.isError ? "error" : "toolOutput";
	let text = displayLines.map(line => theme.fg(color, line)).join("\n");
	if (remaining > 0) {
		text += `${theme.fg("muted", `\n... (${remaining} more lines,`)} ${context.keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
	}
	return new Text(text, 0, 0);
}

// Track wrapped -> inner component so stateful downstream renderers receive their own `lastComponent`
// while any throw inside `component.render(width)` still falls back to redacted output.
const innerComponents = new WeakMap<Component, Component>();

function guardComponent(inner: Component, fallback: () => Component): Component {
	let failed = false;
	let fallbackComp: Component | undefined;
	const proxy: Component = {
		render(width: number) {
			if (!failed) {
				try {
					return inner.render(width);
				} catch {
					failed = true;
				}
			}
			fallbackComp ??= fallback();
			return fallbackComp.render(width);
		},
		invalidate() {
			if (failed) {
				fallbackComp?.invalidate?.();
			} else {
				try {
					inner.invalidate?.();
				} catch {
					failed = true;
				}
			}
		},
		...(inner.handleInput
			? {
					handleInput(data) {
						if (!failed) {
							try {
								inner.handleInput?.(data);
							} catch {
								failed = true;
							}
						}
					},
				}
			: {}),
		...(inner.handleMouse
			? {
					handleMouse(event) {
						if (!failed) {
							try {
								return inner.handleMouse?.(event);
							} catch {
								failed = true;
							}
						}
						return undefined;
					},
				}
			: {}),
	};
	innerComponents.set(proxy, inner);
	return proxy;
}

function unwrapLastComponent(component: Component | undefined): Component | undefined {
	return component ? (innerComponents.get(component) ?? component) : undefined;
}

export default function tuiRedaction(pi: ExtensionAPI): void {
	if (process.env.PI_PRIME_REDACT_TUI === "0") return;
	pi.registerToolRenderer((name, next) => {
		const renderers = next();
		const innerCall = renderers?.renderCall;
		const innerResult = renderers?.renderResult;
		return {
			...renderers,
			renderCall(args, theme, context) {
				const expanded = Boolean(context?.expanded);
				let safeArgs: unknown;
				try {
					safeArgs = redactArgs(args);
				} catch {
					return new Text(theme.fg("toolTitle", theme.bold(name)), 0, 0);
				}
				const safeContext =
					context && typeof context === "object"
						? { ...context, args: safeArgs, lastComponent: unwrapLastComponent(context.lastComponent) }
						: context;
				const fallback = () => renderFallbackCall(name, safeArgs, theme, expanded);
				if (innerCall) {
					try {
						return guardComponent(innerCall(safeArgs, theme, safeContext as never), fallback);
					} catch {
						return fallback();
					}
				}
				return fallback();
			},
			renderResult(result, options, theme, context) {
				let redacted: AgentToolResult<unknown>;
				let safeArgs: unknown;
				try {
					redacted = redactToolResult(result);
					safeArgs = redactArgs(context?.args);
				} catch {
					return new Text(theme.fg("muted", "[Tool output hidden]"), 0, 0);
				}
				const safeContext =
					context && typeof context === "object"
						? { ...context, args: safeArgs, lastComponent: unwrapLastComponent(context.lastComponent) }
						: context;
				const fallback = () => renderFallbackResult(redacted, options, theme, safeContext);
				if (innerResult) {
					try {
						return guardComponent(innerResult(redacted, options, theme, safeContext as never), fallback);
					} catch {
						// Never let a downstream renderer crash fall back to Pi's unredacted raw result.
						return fallback();
					}
				}
				return fallback();
			},
		};
	});
}
