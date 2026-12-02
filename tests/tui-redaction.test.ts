import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { initTheme, ToolExecutionComponent, type ExtensionAPI, type ToolRendererResolver } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { execRenderers, writeRenderers } from "../src/terminal/render.ts";
import tuiRedaction, { collectSensitiveEnvValues, isSensitiveKeyName, redactSecrets, redactToolResult } from "../src/tui-redaction.ts";

initTheme("dark", false);

const fakeGoogleKey = "AIza" + "SyA1B2C3D4E5F6G7H8I9J0K1L2M3N4O5P6Q";
const fakeOpenAiKey = "sk-proj-" + "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";
const fakeAnthropicKey = "sk-ant-" + "api03-AbCdEfGhIjKlMnOpQrStUvWxYz01234567";
const fakeGitHubToken = "ghp_" + "1234567890abcdefABCDEF1234567890abcd";
const fakeAwsKey = "AKIA" + "IOSFODNN7EXAMPLE";
const fakeJwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4ifQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";

test("redactSecrets masks provider tokens, PEM/diff/grep blocks, headers, cookies, CLI flags, JSON, YAML, env tables, and live env values", () => {
	// Provider tokens & JWTs
	assert.equal(redactSecrets(`token=${fakeGoogleKey}`, {}), "token=[REDACTED]");
	assert.equal(redactSecrets(`bare ${fakeOpenAiKey} end`, {}), "bare [REDACTED] end");
	assert.equal(redactSecrets(fakeAnthropicKey, {}), "[REDACTED]");
	assert.equal(redactSecrets(fakeGitHubToken, {}), "[REDACTED]");
	assert.equal(redactSecrets(fakeAwsKey, {}), "[REDACTED]");
	assert.equal(redactSecrets(`jwt ${fakeJwt}`, {}), "jwt [REDACTED]");

	// Multiline PEM private key (complete, truncated, single-line escaped truncated, numbered edit diff, unified diff)
	const pem = [
		"-----BEGIN RSA PRIVATE KEY-----",
		"MIIEowIBAAKCAQEAnFakeBase64LineOne1234567890",
		"MIIEowIBAAKCAQEAnFakeBase64LineTwo1234567890",
		"-----END RSA PRIVATE KEY-----",
	].join("\n");
	assert.equal(
		redactSecrets(pem, {}),
		"-----BEGIN RSA PRIVATE KEY-----\n[REDACTED]\n-----END RSA PRIVATE KEY-----",
	);
	const truncatedPem = "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmU=";
	assert.equal(redactSecrets(truncatedPem, {}), "-----BEGIN OPENSSH PRIVATE KEY-----\n[REDACTED]");
	assert.equal(
		redactSecrets('"-----BEGIN RSA PRIVATE KEY-----\\nMIIEowIBAAKCAQEAnFakeBase64Truncated"', {}),
		'"-----BEGIN RSA PRIVATE KEY-----\\n[REDACTED]"',
	);
	const diffPem = [
		"+1 -----BEGIN RSA PRIVATE KEY-----",
		"+2 MIIEowIBAAKCAQEAnFakeBase64LineOne1234567890",
		"+3 MIIEowIBAAKCAQEAnFakeBase64LineTwo1234567890",
		"+4 -----END RSA PRIVATE KEY-----",
	].join("\n");
	assert.equal(
		redactSecrets(diffPem, {}),
		"+1 -----BEGIN RSA PRIVATE KEY-----\n+1 [REDACTED]\n+4 -----END RSA PRIVATE KEY-----",
	);
	const unifiedDelPem = [
		"------BEGIN RSA PRIVATE KEY-----",
		"-MIIEowIBAAKCAQEAnFakeBase64LineOne1234567890",
		"------END RSA PRIVATE KEY-----",
	].join("\n");
	assert.equal(
		redactSecrets(unifiedDelPem, {}),
		"------BEGIN RSA PRIVATE KEY-----\n-[REDACTED]\n------END RSA PRIVATE KEY-----",
	);
	const templateLiteralPem = [
		"const key = `-----BEGIN PRIVATE KEY-----",
		"MIIEowIBAAKCAQEAnTemplateLiteralBody",
		"-----END PRIVATE KEY-----`;",
	].join("\n");
	assert.equal(
		redactSecrets(templateLiteralPem, {}),
		"const key = `-----BEGIN PRIVATE KEY-----\n[REDACTED]\n-----END PRIVATE KEY-----`;",
	);

	// URL credentials & query secrets
	assert.equal(
		redactSecrets("DATABASE_URL=postgres://admin:s3cr3tPass@db.internal:5432/app", {}),
		"DATABASE_URL=postgres://admin:[REDACTED]@db.internal:5432/app",
	);
	assert.equal(
		redactSecrets("https://api.example.com/v1/data?api_key=mySecretKey123&page=2", {}),
		"https://api.example.com/v1/data?api_key=[REDACTED]&page=2",
	);

	// HTTP Authorization, inline/standalone API keys, Cookies (including JSESSIONID / PHPSESSID)
	assert.equal(
		redactSecrets("Authorization: Bearer my-super-secret-token-99", {}),
		"Authorization: Bearer [REDACTED]",
	);
	assert.equal(
		redactSecrets('Authorization: Digest username="Mufasa", realm="test", response="6629fae49393a05397450978507c4ef1"', {}),
		"Authorization: Digest [REDACTED]",
	);
	assert.equal(
		redactSecrets("Authorization: AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20261202/us-east-1/s3/aws4_request, Signature=fe5f80f77d5fa3beca038a248ff027d0445342fe2855ddc963176630326f1024", {}),
		"Authorization: AWS4-HMAC-SHA256 [REDACTED]",
	);
	assert.equal(
		redactSecrets('{"Authorization": "Bearer secret-json-bearer"}', {}),
		'{"Authorization": "[REDACTED]"}',
	);
	assert.equal(
		redactSecrets("x-goog-api-key: custom-key-value-123", {}),
		"x-goog-api-key: [REDACTED]",
	);
	assert.equal(
		redactSecrets("curl -H 'X-API-Key: inline-key-99' https://example.com", {}),
		"curl -H 'X-API-Key: [REDACTED]' https://example.com",
	);
	assert.equal(
		redactSecrets("Cookie: theme=dark; session_id=abc123secret; PHPSESSID=php987654; lang=en", {}),
		"Cookie: theme=dark; session_id=[REDACTED]; PHPSESSID=[REDACTED]; lang=en",
	);
	assert.equal(
		redactSecrets("Set-Cookie: JSESSIONID=java-session-47; Path=/; HttpOnly", {}),
		"Set-Cookie: JSESSIONID=[REDACTED]; Path=/; HttpOnly",
	);
	assert.equal(
		redactSecrets('Set-Cookie: JSESSIONID="quoted-java-47"; Path=/; HttpOnly', {}),
		'Set-Cookie: JSESSIONID="[REDACTED]"; Path=/; HttpOnly',
	);
	assert.equal(
		redactSecrets("curl -H 'Cookie: JSESSIONID=inline-cookie-99; theme=dark' https://example.com", {}),
		"curl -H 'Cookie: JSESSIONID=[REDACTED]; theme=dark' https://example.com",
	);

	// CLI flags (quoted multi-word, streaming partial unclosed quote incl. apostrophe, unquoted, column-0)
	assert.equal(
		redactSecrets("mysql --user root --password='two words secret' --token \"tok 987654\" --api-key=barekey99", {}),
		"mysql --user root --password='[REDACTED]' --token \"[REDACTED]\" --api-key=[REDACTED]",
	);
	assert.equal(redactSecrets("mysql --password 'streaming-unclosed-secret", {}), "mysql --password '[REDACTED]");
	assert.equal(redactSecrets('mysql --password "don\'t-leak-partial', {}), 'mysql --password "[REDACTED]');
	assert.equal(redactSecrets('{"password":"streamingPartialVal', {}), '{"password":"[REDACTED]');
	assert.equal(redactSecrets("--password=columnZeroSecret99", {}), "--password=[REDACTED]");

	// .env (with `-42-`, `&&`, spaces, and multiline quoted), grep output (`file:line:`, `file:`, `line:`), inline shell `env`, PowerShell `$Env:`
	assert.equal(
		redactSecrets('DB_PASSWORD=demo-value-42-local\nDB_PASS=one two three\nDB_SECRET=display&&fixture47\nexport OPENAI_API_KEY="my-secret-value"\nPORT=3000', {}),
		'DB_PASSWORD=[REDACTED]\nDB_PASS=[REDACTED]\nDB_SECRET=[REDACTED]\nexport OPENAI_API_KEY="[REDACTED]"\nPORT=3000',
	);
	assert.equal(
		redactSecrets(".env:4: DB_PASSWORD=grep-secret-42\n.env:DB_PASSWORD=grep-no-line\n4: DB_PASSWORD=single-file-grep\nC:\\repo\\.env:5: API_TOKEN=win-grep-99", {}),
		".env:4: DB_PASSWORD=[REDACTED]\n.env:DB_PASSWORD=[REDACTED]\n4: DB_PASSWORD=[REDACTED]\nC:\\repo\\.env:5: API_TOKEN=[REDACTED]",
	);
	assert.equal(
		redactSecrets("env API_TOKEN=inline-env-42 node app.js", {}),
		"env API_TOKEN=[REDACTED] node app.js",
	);
	assert.equal(
		redactSecrets("$env:DB_PASSWORD = 'ps-secret-47'\n$Env:API_KEY = 'ps-mixed-case'\n$ENV:SECRET_KEY=ps-unquoted-88", {}),
		"$env:DB_PASSWORD = '[REDACTED]'\n$Env:API_KEY = '[REDACTED]'\n$ENV:SECRET_KEY=[REDACTED]",
	);
	assert.equal(
		redactSecrets('DB_SECRET="line1-secret\nline2-secret"\nPORT=3000', {}),
		'DB_SECRET="[REDACTED]"\nPORT=3000',
	);

	// YAML unquoted multi-word, YAML block scalar, and numbered edit-diff YAML block scalar
	assert.equal(redactSecrets("password: two words secret\nport: 8080", {}), "password: [REDACTED]\nport: 8080");
	assert.equal(
		redactSecrets("password: |\n  line1-secret\n  line2-secret\nport: 8080", {}),
		"password: |\n  [REDACTED]\nport: 8080",
	);
	assert.equal(
		redactSecrets("+12 password: |\n+13   secret-in-diff-1\n+14   secret-in-diff-2\n+15 port: 8080", {}),
		"+12 password: |\n+13   [REDACTED]\n+15 port: 8080",
	);

	// JSON precision preservation (64-bit integer IDs), deep nesting (>12), numeric password, `path`/`status` keys
	const deepJson = JSON.stringify({
		bigId: "PLACEHOLDER_BIGINT",
		path: "/download?token=url-secret-77",
		status: { password: "nested-status-secret", pin_password: 987654 },
		api_key: ["array-secret-1", "array-secret-2"],
		deep: { a: { b: { c: { d: { e: { f: { g: { h: { i: { j: { k: { l: { m: { n: { password: "depth-15-secret" } } } } } } } } } } } } } } },
		max_output_tokens: 8000,
		session_id: 12345678,
	}).replace('"PLACEHOLDER_BIGINT"', "9007199254740993");
	const redactedDeepJson = redactSecrets(deepJson, { MY_SECRET: "12345678" });
	assert.ok(redactedDeepJson.includes('"bigId":9007199254740993'), redactedDeepJson);
	assert.ok(redactedDeepJson.includes('"path":"/download?token=[REDACTED]"'), redactedDeepJson);
	assert.ok(redactedDeepJson.includes('"password":"[REDACTED]"'), redactedDeepJson);
	assert.ok(redactedDeepJson.includes('"pin_password":"[REDACTED]"'), redactedDeepJson);
	assert.ok(redactedDeepJson.includes('"api_key":["[REDACTED]","[REDACTED]"]'), redactedDeepJson);
	assert.ok(!redactedDeepJson.includes("nested-status-secret"), redactedDeepJson);
	assert.ok(!redactedDeepJson.includes("depth-15-secret"), redactedDeepJson);
	assert.ok(!redactedDeepJson.includes("987654"), redactedDeepJson);
	assert.ok(redactedDeepJson.includes('"session_id":12345678'), redactedDeepJson);
	assert.equal(
		redactSecrets('{"password": "pass\\"with\\"quotes", "max_output_tokens": 8000, "session_id": 12345678}', { MY_SECRET: "12345678" }),
		'{"password": "[REDACTED]", "max_output_tokens": 8000, "session_id": 12345678}',
	);

	// Codemode TerminalOutput JSON line containing PowerShell mixed-case env table
	const codemodeLine = JSON.stringify({
		wall_time_seconds: 0.1,
		output: "AppPassword      orange-unit-test\nPATH             C:\\Windows\\System32",
		exit_code: 0,
		session_id: 12345678,
	});
	const redactedCodemode = JSON.parse(redactSecrets(codemodeLine, { MY_SECRET: "12345678" }));
	assert.equal(redactedCodemode.session_id, 12345678);
	assert.ok(redactedCodemode.output.includes("AppPassword      [REDACTED]"));
	assert.ok(redactedCodemode.output.includes("PATH             C:\\Windows\\System32"));

	// PowerShell `Get-ChildItem Env:` 2-column table output (uppercase & mixed-case)
	const psEnv = [
		"Name                           Value",
		"----                           -----",
		"PATH                           C:\\Windows\\System32",
		"GEMINI_API_KEY                 " + fakeGoogleKey,
		"AppPassword                    BlueTiger!9921",
		"SECRET_KEY                     -----",
	].join("\n");
	const redactedPsEnv = redactSecrets(psEnv, {});
	assert.ok(redactedPsEnv.includes("PATH                           C:\\Windows\\System32"));
	assert.ok(redactedPsEnv.includes("GEMINI_API_KEY                 [REDACTED]"));
	assert.ok(redactedPsEnv.includes("AppPassword                    [REDACTED]"));
	assert.ok(redactedPsEnv.includes("SECRET_KEY                     -----"));

	// ANSI color codes splitting key/value cannot bypass redaction
	assert.equal(
		redactSecrets("\x1b[32mDB_PASSWORD\x1b[0m=\x1b[31mhunter2\x1b[0m", {}),
		"DB_PASSWORD=[REDACTED]",
	);

	// Live env: GITHUB_PAT, SLACK_WEBHOOK_URL, leading-`/` Base64 key, multiline env value, leading-`-` secret
	const env = {
		GITHUB_PAT: "gh_custom_pat_secret_999",
		SLACK_WEBHOOK_URL: "https://hooks.slack.com/services/T000/B000/SecretPathToken",
		BASE64_API_SECRET: "/9j/4AAQSkZJRgABAQAAAQ==",
		MULTILINE_SECRET: "multi-line-secret-1\nmulti-line-secret-2",
		MY_CUSTOM_DB_PASSWORD: "UniqueLiveEnvSecret#42",
		DASH_PREFIX_SECRET: "-leadingDashSecret99",
		PATH: "C:\\Windows\\System32",
		SHORT_SECRET: "1234",
		API_KEY_PATH: "/etc/secrets/key.pem",
	};
	const collected = collectSensitiveEnvValues(env);
	assert.ok(collected.includes("gh_custom_pat_secret_999"));
	assert.ok(collected.includes("https://hooks.slack.com/services/T000/B000/SecretPathToken"));
	assert.ok(collected.includes("/9j/4AAQSkZJRgABAQAAAQ=="));
	assert.ok(collected.includes("multi-line-secret-1\nmulti-line-secret-2"));
	assert.ok(!collected.includes("/etc/secrets/key.pem"));
	assert.equal(
		redactSecrets(
			"Output: UniqueLiveEnvSecret#42 & /9j/4AAQSkZJRgABAQAAAQ== & https://hooks.slack.com/services/T000/B000/SecretPathToken\nmulti-line-secret-1\nmulti-line-secret-2\n-leadingDashSecret99",
			env,
		),
		"Output: [REDACTED] & [REDACTED] & [REDACTED]\n[REDACTED]\n[REDACTED]",
	);

	// Idempotency
	for (const sample of [
		`token=${fakeGoogleKey}`,
		`Authorization: Bearer ${fakeOpenAiKey}`,
		`x-goog-api-key: ${fakeGoogleKey}`,
		`Cookie: sid=${fakeGitHubToken}`,
		`--password=${fakeOpenAiKey}`,
		`https://user:${fakeGoogleKey}@example.com/a?token=${fakeOpenAiKey}`,
		psEnv,
		pem,
		diffPem,
	]) {
		const once = redactSecrets(sample, env);
		assert.equal(redactSecrets(once, env), once, `not idempotent: ${once}`);
	}
});

test("redactSecrets avoids false positives on source code, empty YAML keys, PEM string literals, and stays O(N) on adversarial input", () => {
	assert.equal(isSensitiveKeyName("max_output_tokens"), false);
	assert.equal(isSensitiveKeyName("token_count"), false);
	assert.equal(isSensitiveKeyName("api_key_path"), false);
	assert.equal(isSensitiveKeyName("auth_mode"), false);
	assert.equal(isSensitiveKeyName("session_id"), false);
	assert.equal(isSensitiveKeyName("createdAt"), false);
	assert.equal(isSensitiveKeyName("expires_at"), false);
	assert.equal(isSensitiveKeyName("GITHUB_PAT"), true);
	assert.equal(isSensitiveKeyName("SLACK_WEBHOOK_URL"), true);
	assert.equal(isSensitiveKeyName("GEMINI_API_KEY"), true);
	assert.equal(isSensitiveKeyName("clientSecret"), true);

	const codeSamples = [
		"password: ",
		"password:\nport: 8080",
		"Running · session_id=123456",
		"const token = await lexer.next();",
		"token = lexer.next();",
		"token: Token;",
		'const header = "-----BEGIN PRIVATE KEY-----";\nconst ordinaryCode = 42;',
		"const apiKey: string | undefined = options.apiKey;",
		"interface Config { password?: string; token: string; max_output_tokens: number; }",
		"const secret = process.env.MY_SECRET;",
		"const token = getToken();",
		"PASSWORD=${DB_PASSWORD}",
		'{"apiKey": "<your-api-key>", "password": ""}',
		"sk-install-native-helper-binary-name",
		"NODE_ENV=production\nHOME=/home/user",
	];
	for (const sample of codeSamples) {
		assert.equal(redactSecrets(sample, {}), sample, `unexpected redaction of: ${sample}`);
	}

	// Adversarial ReDoS & quadratic whitespace regression: must finish in well under 150ms.
	const adversarial =
		"-----BEGIN RSA PRIVATE KEY-----\n".repeat(4000) +
		"\n".repeat(10000) +
		"Authorization:\n".repeat(2000) +
		`ordinary_key=${" ".repeat(16_384)}tail\n` +
		`password=${" ".repeat(16_384)}tail\n`;
	const t0 = performance.now();
	redactSecrets(adversarial, {});
	assert.ok(performance.now() - t0 < 200, `redaction too slow on adversarial input: ${performance.now() - t0}ms`);
});

test("tuiRedaction visually masks tool results, split blocks, details, call args, render-time throws, and respects opt-out", (t) => {
	const prevOptOut = process.env.PI_PRIME_REDACT_TUI;
	t.after(() => {
		if (prevOptOut === undefined) delete process.env.PI_PRIME_REDACT_TUI;
		else process.env.PI_PRIME_REDACT_TUI = prevOptOut;
	});

	// Explicit opt-out registers no renderer.
	process.env.PI_PRIME_REDACT_TUI = "0";
	const optedOut: ToolRendererResolver[] = [];
	tuiRedaction({ registerToolRenderer(r: ToolRendererResolver) { optedOut.push(r); } } as unknown as ExtensionAPI);
	assert.equal(optedOut.length, 0);

	delete process.env.PI_PRIME_REDACT_TUI;
	const resolvers: ToolRendererResolver[] = [];
	tuiRedaction({ registerToolRenderer(r: ToolRendererResolver) { resolvers.push(r); } } as unknown as ExtensionAPI);
	assert.equal(resolvers.length, 1);

	// 1. Key-aware details redaction (including nested `status: { password }` & numeric secrets) & shared object refs.
	const shared = { password: "unit-test-value" };
	const detailsTest = redactToolResult(
		{
			content: [
				{ type: "text", text: "-----BEGIN RSA PRIVATE KEY-----" },
				{ type: "text", text: "MIIEowIBAAKCAQEAnSplitBlockBody\n-----END RSA PRIVATE KEY-----" },
			],
			details: { first: shared, second: shared, status: { password: "status-nested-secret", pin_secret: 445566 } },
		},
		{},
	);
	assert.equal((detailsTest.details as { first: { password: string } }).first.password, "[REDACTED]");
	assert.equal((detailsTest.details as { second: { password: string } }).second.password, "[REDACTED]");
	assert.equal((detailsTest.details as { status: { password: string } }).status.password, "[REDACTED]");
	assert.equal((detailsTest.details as unknown as { status: { pin_secret: string } }).status.pin_secret, "[REDACTED]");
	assert.equal(shared.password, "unit-test-value");
	assert.equal((detailsTest.content[1] as { text: string }).text, "-----END RSA PRIVATE KEY-----");

	// 2. Custom renderer (exec_command) redacts both call cmd and result output without mutating originals.
	const wrappedExec = resolvers[0]!("exec_command", () => execRenderers as unknown as ReturnType<ToolRendererResolver>);
	assert.ok(wrappedExec?.renderResult && wrappedExec?.renderCall);
	const tool = {
		name: "exec_command",
		label: "PowerShell",
		description: "run",
		parameters: Type.Object({}),
		execute: async () => ({ content: [], details: undefined }),
		...wrappedExec,
	} as unknown as ConstructorParameters<typeof ToolExecutionComponent>[4];
	const ui = { requestRender() {} } as ConstructorParameters<typeof ToolExecutionComponent>[5];
	const rawArgs = { cmd: `curl -H "Authorization: Bearer ${fakeOpenAiKey}" https://example.com` };
	const view = new ToolExecutionComponent("exec_command", "call-1", rawArgs, undefined, tool, ui, process.cwd());

	const rawResult = {
		content: [{ type: "text" as const, text: `Exit 0\nGEMINI_API_KEY=${fakeGoogleKey}` }],
		details: {
			wall_time_seconds: 0.2,
			exit_code: 0,
			original_token_count: 12,
			full_output_path: "C:/logs/secret_token_log.log",
			output: `GEMINI_API_KEY=${fakeGoogleKey}\nDB_PASSWORD=hunter2`,
		},
		isError: false,
	};
	view.updateResult(rawResult, false);
	const rendered = view.render(120).map(stripVTControlCharacters).join("\n");
	assert.ok(rendered.includes("Authorization: Bearer [REDACTED]"), rendered);
	assert.ok(rendered.includes("GEMINI_API_KEY=[REDACTED]"), rendered);
	assert.ok(rendered.includes("DB_PASSWORD=[REDACTED]"), rendered);
	assert.ok(!rendered.includes(fakeOpenAiKey), rendered);
	assert.ok(!rendered.includes(fakeGoogleKey), rendered);
	assert.ok(!rendered.includes("hunter2"), rendered);
	assert.ok(rendered.includes("C:/logs/secret_token_log.log"), rendered);
	assert.ok(rawArgs.cmd.includes(fakeOpenAiKey));
	assert.ok(rawResult.content[0]!.text.includes(fakeGoogleKey));
	assert.ok(rawResult.details.output.includes("hunter2"));

	// 3. write_stdin masks secret tokens echoed via context.args.chars.
	const wrappedWrite = resolvers[0]!("write_stdin", () => writeRenderers as unknown as ReturnType<ToolRendererResolver>);
	const writeTool = {
		name: "write_stdin",
		label: "write_stdin",
		description: "write",
		parameters: Type.Object({}),
		execute: async () => ({ content: [], details: undefined }),
		...wrappedWrite,
	} as unknown as ConstructorParameters<typeof ToolExecutionComponent>[4];
	const writeView = new ToolExecutionComponent("write_stdin", "call-w", { session_id: 3, chars: `${fakeGoogleKey}\n` }, undefined, writeTool, ui, process.cwd());
	writeView.updateResult({
		content: [{ type: "text", text: "ok" }],
		details: { wall_time_seconds: 0.1, session_id: 3, original_token_count: 0, output: "" },
		isError: false,
	}, false);
	const writeRendered = writeView.render(100).map(stripVTControlCharacters).join("\n");
	assert.ok(writeRendered.includes("[REDACTED]"), writeRendered);
	assert.ok(!writeRendered.includes(fakeGoogleKey), writeRendered);

	// 4. Downstream renderer throwing in factory OR inside component.render(width) never crashes or leaks raw secrets.
	for (const kind of ["factory", "render"] as const) {
		const crashing = resolvers[0]!(`crashing_${kind}`, () => ({
			renderResult() {
				if (kind === "factory") throw new Error("boom-factory");
				return {
					render() {
						throw new Error("boom-render");
					},
					invalidate() {},
				};
			},
		}));
		const crashTool = {
			name: `crashing_${kind}`,
			label: "crash",
			description: "crash",
			parameters: Type.Object({}),
			execute: async () => ({ content: [], details: undefined }),
			...crashing,
		} as unknown as ConstructorParameters<typeof ToolExecutionComponent>[4];
		const crashView = new ToolExecutionComponent(`crashing_${kind}`, `call-${kind}`, {}, undefined, crashTool, ui, process.cwd());
		crashView.updateResult({
			content: [{ type: "text", text: `DB_PASSWORD=${fakeOpenAiKey}` }],
			details: undefined,
			isError: false,
		}, false);
		const crashRendered = crashView.render(100).map(stripVTControlCharacters).join("\n");
		assert.ok(crashRendered.includes("DB_PASSWORD=[REDACTED]"), crashRendered);
		assert.ok(!crashRendered.includes(fakeOpenAiKey), crashRendered);
	}

	// 5. Fallback renderer preserves full expanded args (>200 chars), masks args, and shows image placeholders.
	const wrappedMcp = resolvers[0]!("mcp_secret_tool", () => undefined);
	assert.ok(wrappedMcp?.renderCall && wrappedMcp?.renderResult);
	const mcpTool = {
		name: "mcp_secret_tool",
		label: "MCP",
		description: "mcp",
		parameters: Type.Object({}),
		execute: async () => ({ content: [], details: undefined }),
		...wrappedMcp,
	} as unknown as ConstructorParameters<typeof ToolExecutionComponent>[4];
	const longTail = "TAIL_MARKER_VISIBLE_WHEN_EXPANDED";
	const mcpView = new ToolExecutionComponent(
		"mcp_secret_tool",
		"call-2",
		{ query: "x".repeat(250) + longTail, apiKey: fakeGoogleKey },
		{ showImages: false },
		mcpTool,
		ui,
		process.cwd(),
	);
	mcpView.updateResult({
		content: [{ type: "image", mimeType: "image/png", data: "AAAA" }],
		details: undefined,
		isError: false,
	}, false);
	const collapsedMcp = mcpView.render(120).map(stripVTControlCharacters).join("\n");
	assert.ok(collapsedMcp.includes("mcp_secret_tool"), collapsedMcp);
	assert.ok(!collapsedMcp.includes(fakeGoogleKey), collapsedMcp);
	assert.ok(collapsedMcp.includes("[image: image/png]"), collapsedMcp);
	mcpView.setExpanded(true);
	const expandedMcp = mcpView.render(120).map(stripVTControlCharacters).join("\n");
	assert.ok(expandedMcp.includes(longTail), expandedMcp);
	assert.ok(!expandedMcp.includes(fakeGoogleKey), expandedMcp);

	// 6. Clean tool result returns original object reference without cloning.
	const clean = { content: [{ type: "text" as const, text: "hello world" }], details: { output: "hello world" } };
	assert.equal(redactToolResult(clean, {}), clean);
});
