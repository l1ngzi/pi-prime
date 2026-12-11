export const MASK = "[REDACTED]";
export const FALLBACK_PREVIEW_LINES = 10;
export const COLLAPSED_ARGS_CHARS = 100;
export const MAX_OBJECT_DEPTH = 64;

// Top-level / scalar tool-detail metadata keys that must stay clickable and machine-readable.
// Only skipped for non-object scalar values inside `result.details` (never skipped for nested
// objects, arbitrary JSON text, or tool arguments).
export const SKIP_SCALAR_DETAIL_KEYS = new Set([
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
export const PROVIDER_TOKEN_RE =
	/\b(?:sk-ant-[A-Za-z0-9_-]{16,}|sk-(?:proj|svcacct)-[A-Za-z0-9_-]{16,}|sk-or-v1-[0-9a-fA-F]{32,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|xai-[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{35}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|(?:AKIA|ASIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA)[0-9A-Z]{16}|xox[baprs]-[0-9A-Za-z-]{10,}|npm_[A-Za-z0-9]{30,}|pypi-[A-Za-z0-9_-]{30,}|glpat-[A-Za-z0-9_-]{20,}|hf_[A-Za-z0-9]{25,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}|dp\.(?:st|pt|ct|sa)\.[A-Za-z0-9_-]{20,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g;

// Generic `sk-<alnum>` keys (require both letters and digits to avoid hyphenated slugs).
export const GENERIC_SK_RE = /\bsk-(?=[A-Za-z0-9]*[A-Za-z])(?=[A-Za-z0-9]*\d)[A-Za-z0-9]{20,}\b/g;

// PEM markers (matched per-line in an O(N) state machine — never multi-line backtracking regexes).
// End-of-line anchor matches both standalone PEM headers and multiline JS template literals
// (``const k = `-----BEGIN PRIVATE KEY-----``), while ignoring single-line string constants
// like `const header = "-----BEGIN PRIVATE KEY-----";` that have trailing quotes/semicolons.
export const PEM_BEGIN_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/;
export const PEM_END_RE = /-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/;
export const PEM_BEGIN_LINE_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[ \t]*$/;
export const PEM_END_LINE_RE = /-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/;

// Optional edit-diff line prefix: consume ONLY the single separator space after line numbers
// so YAML / source indentation on the line body is preserved intact.
export const DIFF_PREFIX_RE = /^([+-][ \t]*\d+[ \t]|[ \t]+\d+[ \t]|\+(?!\+)|-(?!-)|-(?=-----(?:BEGIN|END) ))/;
// Optional grep/ripgrep prefixes (`file:line: `, `file-line- `, single-file `line: `, or `file:`):
// strictly forbids `=` before the separator so `.env` values like `DB_PASSWORD=demo-value-42-local`
// are NEVER mistaken for a grep context prefix.
export const GREP_PREFIX_RE =
	/^((?![a-zA-Z][a-zA-Z0-9+.-]*:\/\/)(?:(?:[A-Za-z]:[\\/])?[^\s:=][^:=\r\n]{0,240}:\d+:[ \t]?|(?:[A-Za-z]:[\\/])?[A-Za-z0-9_./\\-]*[./\\][A-Za-z0-9_.-]+-\d+-[ \t]?|\d+:[ \t]?|(?:[A-Za-z]:[\\/])?[A-Za-z0-9_./\\-]*[./\\][A-Za-z0-9_.-]+:[ \t]?))/;

// URL userinfo passwords: scheme://user:password@host
export const URL_CREDENTIAL_RE = /(\b[a-z][a-z0-9+.-]{1,15}:\/\/[^/\s:@"'`<>\\]{0,128}:)(?!\[REDACTED\])([^/\s@"'`<>\\\x00-\x1f]+)(@)/gi;

// Sensitive URL query parameters.
export const QUERY_SECRET_RE =
	/([?&](?:api[_-]?key|access[_-]?token|auth[_-]?token|id[_-]?token|refresh[_-]?token|token|secret|password|passwd|client[_-]?secret|private[_-]?key|sig|signature|x-amz-signature|x-amz-security-token|x-amz-credential)=)(?!\[REDACTED\])([^&\s"'`<>#\\\x00-\x1f]+)/gi;

// Single-line HTTP Authorization / API key / Cookie headers (horizontal whitespace only — O(N)).
export const AUTH_LINE_RE =
	/^([ \t]*(?:["']?(?:proxy-)?authorization["']?)[ \t]*[:=][ \t]*)(["']?)(bearer|basic|token|digest|apikey|aws4-hmac-sha256)([ \t]+)(.+)$/i;
export const AUTH_INLINE_RE =
	/(\b(?:proxy-)?authorization[ \t]*[:=][ \t]*)(["']?)(bearer|basic|token|digest|apikey|aws4-hmac-sha256)([ \t]+)(?!\[REDACTED\])([^"'\r\n}]+)/gi;
export const API_KEY_HEADER_LINE_RE =
	/^([ \t]*(?:["']?(?:x-api-key|x-goog-api-key|x-auth-token|x-access-token|x-secret-key|api-key)["']?)[ \t]*[:=][ \t]*)(["']?)(?!\[REDACTED\])([^"'\r\n]+)(\2[ \t]*,?)$/i;
export const API_KEY_HEADER_INLINE_RE =
	/(\b(?:x-api-key|x-goog-api-key|x-auth-token|x-access-token|x-secret-key|api-key)[ \t]*:[ \t]*)(?!\[REDACTED\])([^"'\r\n},;\s]+)/gi;
export const COOKIE_HEADER_LINE_RE = /^([ \t]*(?:set-)?cookie[ \t]*:[ \t]*)([^\r\n]+)$/i;
export const COOKIE_HEADER_INLINE_RE = /(\b(?:set-)?cookie[ \t]*:[ \t]*)([^"'\r\n}]+)/gi;
export const COOKIE_PAIR_RE =
	/(\b(?:session(?:_?id)?|jsessionid|phpsessid|asp\.net_sessionid|aspsessionid[a-z0-9]*|sid|auth(?:_?token)?|access_?token|refresh_?token|id_?token|jwt|token|csrf(?:_?token)?|xsrf(?:[_-]?token)?|connect\.sid|__secure-[a-z0-9_-]+)=)(?!\[REDACTED\]|"\[REDACTED\]")(?:"([^"\r\n;]{4,})"|([^;\s"',}\]\x00-\x1f\\]{4,}))/gi;

// CLI flags supporting quoted values with spaces (`--password 'two words'`), streaming unclosed quotes, and unquoted tokens.
export const CLI_FLAG_QUOTED_RE =
	/(--(?:password|passwd|passphrase|token|api-key|apikey|secret|client-secret|access-token|auth-token|private-key)(?:=|[ \t]+))(?:"((?:[^"\\]|\\.)+)"|'((?:[^'\\]|\\.)+)')/gi;
export const CLI_FLAG_UNCLOSED_DQ_RE =
	/(--(?:password|passwd|passphrase|token|api-key|apikey|secret|client-secret|access-token|auth-token|private-key)(?:=|[ \t]+))"((?:[^"\\]|\\.)+)$/i;
export const CLI_FLAG_UNCLOSED_SQ_RE =
	/(--(?:password|passwd|passphrase|token|api-key|apikey|secret|client-secret|access-token|auth-token|private-key)(?:=|[ \t]+))'((?:[^'\\]|\\.)+)$/i;
export const CLI_FLAG_UNQUOTED_RE =
	/(--(?:password|passwd|passphrase|token|api-key|apikey|secret|client-secret|access-token|auth-token|private-key)(?:=|[ \t]+))(?!["']|\[REDACTED\])([^\s"'\\\x00-\x1f]+)/gi;

// Webhook URLs are bearer credentials despite ending in `_URL` / `Url`.
export const WEBHOOK_URL_KEY_RE = /(?:^|[_-])webhook[_-]?url$|webhookUrl$/i;

// Core sensitive identifier patterns (for env vars, JSON/YAML/TOML keys, PowerShell env tables).
// Note: `session_id` / `sessionId` is excluded from generic KV because terminal outputs use numeric `session_id`.
export const SENSITIVE_KEY_PART_RE =
	/(?:^|[_-])(?:api[_-]?key|secret|pass(?:word|wd|phrase)?|private[_-]?key|access[_-]?key|auth[_-]?token|access[_-]?token|refresh[_-]?token|bearer[_-]?token|id[_-]?token|session[_-]?token|client[_-]?secret|signing[_-]?key|encryption[_-]?key|master[_-]?key|webhook[_-]?secret|credential|cookie|jwt|token|pat|authorization)(?:$|[_-])/i;
export const CAMEL_SENSITIVE_KEY_RE =
	/(?:apiKey|secretKey|clientSecret|privateKey|accessKey|signingKey|encryptionKey|masterKey|webhookSecret|authToken|accessToken|refreshToken|bearerToken|idToken|sessionToken|password|passwd|passphrase|secret|credential|cookie|token|authorization)$/i;

// Word-boundary benign metadata suffixes: separate snake/kebab (case-insensitive) and camelCase (case-sensitive!)
// so uppercase `GITHUB_PAT` is NOT misclassified as ending in `at`.
export const BENIGN_DELIM_SUFFIX_RE =
	/[_-](?:count|tokens|limit|max|min|length|len|size|timeout|ms|seconds|ttl|mode|type|kind|format|header|env|var|name|path|file|dir|directory|ext|prefix|suffix|enabled|disabled|required|optional|prompt|hint|label|description|title|message|error|status|code|state|index|offset|port|host|hostname|url|uri|endpoint|domain|region|version|algo|algorithm|expires|expiry|at|date|time|age|duration|retry|retries|interval|check|valid|verified|present|missing|exists|found|set|redacted|masked)$/i;
export const BENIGN_CAMEL_SUFFIX_RE =
	/[a-z](?:Count|Tokens|Limit|Max|Min|Length|Len|Size|Timeout|Ms|Seconds|Ttl|Mode|Type|Kind|Format|Header|Env|Var|Name|Path|File|Dir|Directory|Ext|Prefix|Suffix|Enabled|Disabled|Required|Optional|Prompt|Hint|Label|Description|Title|Message|Error|Status|Code|State|Index|Offset|Port|Host|Hostname|Url|Uri|Endpoint|Domain|Region|Version|Algo|Algorithm|Expires|Expiry|At|Date|Time|Age|Duration|Retry|Retries|Interval|Check|Valid|Verified|Present|Missing|Exists|Found|Set|Redacted|Masked)$/;

export const PLACEHOLDER_RE =
	/^(?:true|false|null|undefined|none|nil|nan|0|1|[-=_~]{2,}|\*{2,}|•{2,}|\.{3,}|\[redacted\]|<[^>]+>|\[[^\]]+\]|\$\{?[\w.-]+\}?|%[\w.-]+%|\{\{[^}]+\}\}|your[_-]?[a-z0-9_-]*|replace[_-]?me|changeme|placeholder|example|dummy|sample|todo|xxx+)$/i;

export const CODE_TYPE_OR_EXPR_RE =
	/^(?:string|number|boolean|unknown|any|void|never|object|bigint|symbol|true|false|null|undefined)(?:\[\]|\s*\|\s*(?:string|number|boolean|unknown|any|void|never|null|undefined))*$|^(?:process\.env|env|ctx|args|options|config|params|this|req|res|headers|settings|secrets?)\.[A-Za-z0-9_$.?-]+$|^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*\([^)]*\)$/;
export const CODE_STATEMENT_RE =
	/^(?:await|new|return|typeof|void|delete|yield|throw|function|async)\b|=>|===|!==|&&|\|\||\?\./;
export const TS_TYPE_ANNOTATION_RE = /^[A-Z][A-Za-z0-9_]*(?:<[^<>]+>)?(?:\[\])?(?:[ \t]*\|[ \t]*(?:[A-Z][A-Za-z0-9_]*|string|number|boolean|null|undefined))*$/;

// Filesystem path heuristic for live env filtering (avoids falsely discarding Base64 secrets starting with `/`).
export const FS_PATH_RE =
	/^(?:[A-Za-z]:[\\/]|\\\\[^\\]+\\|\/(?:etc|usr|var|tmp|home|root|opt|bin|sbin|lib|lib64|srv|mnt|media|proc|sys|dev|run|Users|Volumes|Applications|Library|System|private)(?:\/|$))/;

// Single-line KV patterns (horizontal whitespace `[ \t]*` only — never crosses newlines!).
export const DOUBLE_QUOTED_KV_RE =
	/((?:^|[{, \t])(?:(?:export|env)[ \t]+)?(?:\$[eE][nN][vV]:)?(["']?)([A-Za-z_][A-Za-z0-9_.-]{1,63})\2[ \t]*[:=][ \t]*)"((?:[^"\\]|\\.)+)"/g;
export const SINGLE_QUOTED_KV_RE =
	/((?:^|[{, \t])(?:(?:export|env)[ \t]+)?(?:\$[eE][nN][vV]:)?(["']?)([A-Za-z_][A-Za-z0-9_.-]{1,63})\2[ \t]*[:=][ \t]*)'((?:[^'\\]|\\.)+)'/g;
export const STREAMING_UNCLOSED_JSON_KV_RE =
	/((?:^|[{, \t])"([A-Za-z_][A-Za-z0-9_.-]{1,63})"[ \t]*:[ \t]*)"((?:[^"\\]|\\.)+)$/;
export const INLINE_ENV_ASSIGN_RE =
	/((?:^|[ \t;|&(])(?:(?:export|env)[ \t]+)?(?:\$[eE][nN][vV]:)?)([A-Za-z_][A-Za-z0-9_]{1,63})=(?!["']|\[REDACTED\])([^\s"'\\\x00-\x1f;|&)]+)/g;
export const UNQUOTED_KV_LINE_RE =
	/^([ \t]*(?:export[ \t]+)?(?:\$[eE][nN][vV]:)?([A-Za-z_][A-Za-z0-9_.-]{1,63})[ \t]*([:=])[ \t]*)(?!["'\s]|\[REDACTED\])(.+)$/;
export const UNCLOSED_QUOTED_KV_LINE_RE =
	/^([ \t]*(?:(?:export|env)[ \t]+)?(?:\$[eE][nN][vV]:)?([A-Za-z_][A-Za-z0-9_.-]{1,63})[ \t]*[:=][ \t]*)(["'])(.*)$/;
export const YAML_BLOCK_SCALAR_RE =
	/^([ \t]*)([A-Za-z_][A-Za-z0-9_.-]{1,63})[ \t]*:[ \t]*([|>][+-]?\d*)[ \t]*(?:#.*)?$/;
// PowerShell `Get-ChildItem Env:` columns (case-insensitive variable names, 2+ spaces separator).
export const PS_ENV_TABLE_LINE_RE = /^([ \t]*([A-Za-z_][A-Za-z0-9_]{2,63})[ \t]{2,})([^\r\n]+)$/;

export function isSensitiveKeyName(name: string): boolean {
	const trimmed = name.trim();
	if (!trimmed || trimmed.length > 96) return false;
	if (WEBHOOK_URL_KEY_RE.test(trimmed)) return true;
	if (BENIGN_DELIM_SUFFIX_RE.test(trimmed) || BENIGN_CAMEL_SUFFIX_RE.test(trimmed)) return false;
	return SENSITIVE_KEY_PART_RE.test(trimmed) || CAMEL_SENSITIVE_KEY_RE.test(trimmed);
}

export function isPlaceholderOrCode(value: string, quoted: boolean): boolean {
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
export function findInlineCommentIndex(value: string): number {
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

export function redactInlinePem(line: string): string {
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
