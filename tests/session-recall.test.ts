import assert from "node:assert/strict";
import test from "node:test";
import { SessionManager, type ExtensionAPI, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import sessionRecall from "../src/session-recall.ts";

const textOf = (result: { content: { type: string; text?: string }[] }) =>
	result.content.filter(part => part.type === "text").map(part => part.text ?? "").join("\n");

function setupRecall() {
	let tool!: ToolDefinition;
	let active: string[] = ["read", "edit", "write"];
	const handlers = new Map<string, Function[]>();
	const pi = {
		on(name: string, fn: Function) {
			const list = handlers.get(name) ?? [];
			list.push(fn);
			handlers.set(name, list);
		},
		registerTool(def: ToolDefinition) { tool = def; },
		getActiveTools: () => active,
		setActiveTools(next: string[]) { active = next; },
	} as unknown as ExtensionAPI;
	sessionRecall(pi);
	return { tool, getActive: () => active, emit: (name: string, ctx: unknown) => handlers.get(name)?.forEach(fn => fn({}, ctx)) };
}

test("recall searches original pre-compaction text, respects branch edits, and pages exact output", async () => {
	const { tool: recall, getActive, emit } = setupRecall();
	const session = SessionManager.inMemory();
	const root = session.appendMessage({ role: "user", content: "最初允许部署 staging。", timestamp: 0 });
	const decision = session.appendMessage({ role: "user", content: "算了，保持 Pi extension 的形态。", timestamp: 0 });
	for (let i = 0; i < 7; i++) {
		session.appendMessage({
			role: "assistant",
			api: "openai-completions", provider: "offline", model: "test", stopReason: "stop",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			content: [{ type: "text", text: "Pi extension plugin MCP 的旧方案讨论。".repeat(200) }],
			timestamp: 0,
		});
	}
	const removed = session.appendMessage({ role: "user", content: "obsolete-sensitive-value", timestamp: 1 });
	const edited = session.appendMessage({ role: "user", content: "旧边界 production allowed", timestamp: 2 });
	const output = session.appendMessage({
		role: "toolResult", toolCallId: "run", toolName: "exec_command", isError: true,
		content: [{
			type: "text",
			text: "begin: RootCauseParserError imported\n" + "diagnostic line\n".repeat(600)
				+ "RootCauseParserError at parser.ts:42\n" + "tail\n".repeat(600),
		}],
		timestamp: 3,
	});
	const kept = session.appendMessage({ role: "user", content: "继续定位 parser.ts", timestamp: 4 });
	emit("session_start", { sessionManager: session });
	assert.ok(!getActive().includes("session_recall"));

	session.appendCompaction("A summary that forgot the error", kept, 20000, undefined, true);
	emit("session_compact", { sessionManager: session });
	assert.ok(getActive().includes("session_recall"));

	session.appendContextEdit(removed, null);
	session.appendContextEdit(edited, { content: "新边界 production needs approval" });
	const leaf = session.getLeafId()!;
	session.branch(root);
	const sibling = session.appendMessage({ role: "user", content: "sibling-branch-secret", timestamp: 5 });
	session.branch(leaf);

	const before = JSON.stringify(session.getEntries());
	const call = (args: Record<string, unknown>) =>
		recall.execute("test", args, new AbortController().signal, undefined, { sessionManager: session } as never);
	assert.equal(recall.exposure, "direct");
	assert.equal(recall.defaultActive, false);
	assert.equal(((await call({ query: "Pi extension" })).details as { entries: string[] }).entries[0], decision);
	assert.deepEqual(((await call({ query: "extension", role: "user" })).details as { entries: string[] }).entries, [decision]);
	assert.match(textOf(await call({ query: "staging", role: "user" })), /Next user turn .*保持 Pi extension/s);

	const search = await call({ query: "RootCauseParserError parser.ts" });
	assert.equal((search.details as { entries: string[] }).entries[0], output);
	assert.match(textOf(search), /RootCauseParserError at parser\.ts:42/);
	assert.ok(textOf(search).length < 6000);

	const page = await call({ entryId: output, offset: 6000 });
	assert.match(textOf(page), /RootCauseParserError/);
	assert.equal((page.details as { nextOffset?: number }).nextOffset, 12000);

	assert.equal(((await call({ query: '"production needs approval"' })).details as { entries: string[] }).entries[0], edited);
	assert.equal(((await call({ query: 'obsolete-sensitive-value "production allowed" sibling-branch-secret' })).details as { matches: number }).matches, 0);
	await assert.rejects(call({ entryId: sibling }), /current branch/);
	await assert.rejects(call({ entryId: removed }), /current branch/);
	await assert.rejects(call({ entryId: output, role: "user" }), /\{entryId\}.*Only searches take role/);
	assert.match(textOf(await call({ entryId: output, offset: 20000 })), /End of entry/);
	assert.match(textOf(await call({ query: "extension", role: "user", offset: 5 })), /No more results/);
	assert.equal(JSON.stringify(session.getEntries()), before);
});

test("recall recovers nested codemode calls and shell executions after compaction", async () => {
	const { tool: recall } = setupRecall();
	const session = SessionManager.inMemory();
	const nested = session.appendMessage({
		role: "toolResult", toolCallId: "script", toolName: "codemode", isError: false, timestamp: 1,
		content: [{ type: "text", text: "Done." }],
		nestedCalls: {
			complete: false,
			calls: [
				{ id: "script/1", name: "read", arguments: { path: "nested-only.ts" }, status: "ok" },
				{ id: "script/2", name: "exec_command", arguments: { cmd: "check_nested" }, status: "error", error: "NestedOnlyError" },
			],
		},
	} as never);
	const shell = session.appendMessage({
		role: "bashExecution", command: "shell_probe", timestamp: 2, exitCode: 7, cancelled: false, truncated: false,
		output: "OMITTED BASH MIDDLE\nError: shell middle failure",
	} as never);
	const kept = session.appendMessage({ role: "user", content: "Continue.", timestamp: 3 });
	session.appendCompaction("Compacted.", kept, 5000, undefined, true);

	const call = (args: Record<string, unknown>) =>
		recall.execute("test", args, new AbortController().signal, undefined, { sessionManager: session } as never);
	const nestedSearch = await call({ query: "NestedOnlyError nested-only.ts" });
	assert.equal((nestedSearch.details as { entries: string[] }).entries[0], nested);
	assert.match(textOf(nestedSearch), /nested-only\.ts/);
	const shellSearch = await call({ query: "shell middle failure", role: "toolResult" });
	assert.equal((shellSearch.details as { entries: string[] }).entries[0], shell);
	assert.match(textOf(shellSearch), /OMITTED BASH MIDDLE/);

	session.appendContextEdit(nested, { content: "Visible replacement." });
	const replaced = textOf(await call({ entryId: nested }));
	assert.match(replaced, /Visible replacement\./);
	assert.doesNotMatch(replaced, /nested calls|nested-only\.ts|check_nested|NestedOnlyError|Done\./);
	assert.deepEqual((await call({ query: "nested-only.ts NestedOnlyError check_nested" })).details, { matches: 0, entries: [], nextOffset: undefined });
});

test("entry pages keep surrogate pairs intact at both boundaries", async () => {
	const { tool } = setupRecall();
	const session = SessionManager.inMemory();
	const prefix = "a".repeat(5999 - "[user]\n".length);
	const entryId = session.appendMessage({ role: "user", content: prefix + "😀tail", timestamp: 0 });
	const page = (offset: number) => tool.execute("recall", { entryId, offset }, undefined, undefined, { sessionManager: session } as never);
	const first = await page(0);
	assert.deepEqual(first.details, { entryId, nextOffset: 5999 });
	assert.ok(textOf(first).includes("[user]\n" + prefix + "\nContinue"));
	const next = await page(5999);
	assert.match(textOf(next), /chars 5999–6005 \/ 6005\n😀tail$/);
	assert.deepEqual(next.details, { entryId, nextOffset: undefined });
	assert.deepEqual(await page(6000), next);
});

test("constraint pages use branch checkpoints, enforce exclusive modes and preserve surrogate pairs", async () => {
	const { tool } = setupRecall();
	const session = SessionManager.inMemory();
	const call = (args: Record<string, unknown>) => tool.execute("recall", args, undefined, undefined, { sessionManager: session } as never);
	assert.match(textOf(await call({ constraints: true })), /No separate user instructions were saved\.$/);
	for (const args of [{ entryId: "id" }, { query: "term" }, { role: "user" }]) {
		await assert.rejects(call({ ...args, constraints: true }), {
			message: /\{ref\}.*\{entryId\}.*\{constraints:true\}.*query, toolName or isError.*offset/,
		});
	}
	const kept = session.appendMessage({ role: "user", content: "Continue", timestamp: 0 });
	const long = "a".repeat(5997) + "😀tail";
	session.appendCompaction("Saved instructions", kept, 100, { constraints: [long] }, true);
	session.appendCompaction("Unrelated extension metadata", kept, 100, { constraints: [42] }, true);
	const first = await call({ constraints: true });
	assert.match(textOf(first), /chars 0–5999 .*Continue with constraints=true, offset=5999\./s);
	const next = await call({ constraints: true, offset: 5999 });
	assert.match(textOf(next), /chars 5999–6005 \/ 6005\n😀tail$/);
	assert.deepEqual(await call({ constraints: true, offset: 6000 }), next);
	assert.match(textOf(await call({ constraints: true, offset: 6005 })), /End of Saved user instructions/);
	assert.equal((await call({ query: "Continue", constraints: false })).content[0].type, "text");
});

test("search finds co-located clues deep in an original ahead of summaries and recall receipts", async () => {
	const { tool } = setupRecall();
	const session = SessionManager.inMemory();
	const plan = "parser.ts ".repeat(320) + "directory\n" + " ".repeat(4800)
		+ "reserved " + "Z".repeat(4100) + "parser.ts:82 — reserved syntax must remain unchanged.";
	const original = session.appendMessage({ role: "user", content: plan, timestamp: 1 });
	const correction = session.appendMessage({ role: "user", content: "Only change docs.", timestamp: 2 });
	session.appendCompaction("Summary: parser.ts reserved", correction, 10000, undefined, true);
	session.appendMessage({ role: "toolResult", toolName: "session_recall", toolCallId: "lookup", isError: false,
		content: [{ type: "text", text: "parser.ts reserved" }], timestamp: 3 });
	const result = await tool.execute("recall", { query: "parser.ts reserved" }, undefined, undefined, { sessionManager: session } as never);
	assert.equal((result.details as { entries: string[] }).entries[0], original);
	assert.match(textOf(result), /parser\.ts:82 — reserved syntax must remain unchanged/);
	assert.match(textOf(result), /Next user turn .*Only change docs/s);
	assert.doesNotMatch(textOf(result), /directory/);
});

test("adjacent query words distinguish similar headings and short later hits release space", async () => {
	const { tool } = setupRecall();
	const session = SessionManager.inMemory();
	const call = (query: string) => tool.execute("recall", { query }, undefined, undefined, { sessionManager: session } as never);
	session.appendMessage({ role: "user", timestamp: 1,
		content: "Phase 1: verify 2 items. ".repeat(240) + "\n## Phase 2\nAudit the schema." });
	assert.match(textOf(await call("phase 2")), /Audit the schema/);

	const guide = session.appendMessage({ role: "user", timestamp: 2,
		content: "Migration checklist\n" + "x".repeat(4000) + "\nDo not publish.\n" + "y".repeat(1200) });
	for (let i = 0; i < 4; i++) {
		session.appendMessage({ role: "toolResult", toolName: "read", toolCallId: String(i), isError: false,
			content: [{ type: "text", text: "Migration " + i }], timestamp: 3 + i });
	}
	const result = await call("migration checklist");
	assert.equal((result.details as { entries: string[] }).entries[0], guide);
	assert.match(textOf(result), /Do not publish/);
	for (let i = 0; i < 4; i++) assert.ok(textOf(result).includes("Migration " + i));
});

test("a specific label beats a dense list of generic terms from another stage", async () => {
	const { tool } = setupRecall();
	const session = SessionManager.inMemory();
	const gap = "Other migration work.\n".repeat(230);
	const stage = "- **Stage 3 验收门槛**\n  npm run build && npx tsx --test tests/migration.test.ts";
	session.appendMessage({ role: "user", timestamp: 1, content: [
		"## Stage 3", gap, stage, gap, "## Stage 30", "Stage 30 验收门槛",
		"TypeScript 测试 npm test\n".repeat(40), "## Stage 4", "Stage 4 验收门槛",
	].join("\n") });
	for (const prefix of ["Stage 3 验收", '"Stage 3" 验收', '"Stage 3 验收"']) {
		const result = await tool.execute("lookup", { query: prefix + " TypeScript 测试 npm test" },
			undefined, undefined, { sessionManager: session } as never);
		assert.ok(textOf(result).includes(stage), prefix);
		assert.doesNotMatch(textOf(result), /Stage 30/);
	}
});

test("a quoted phrase is a stronger clue than unrelated keywords or a partial number", async () => {
	const { tool } = setupRecall();
	const session = SessionManager.inMemory();
	session.appendMessage({ role: "user", timestamp: 1, content:
		"build 114: verify the docker image and publish the tag\n".repeat(100)
		+ "build 11: skip this release.\n" + "detail\n".repeat(900) });
	const find = async (query: string) => textOf(await tool.execute("lookup", { query },
		undefined, undefined, { sessionManager: session } as never));
	assert.match(await find('"build 11" docker image publish tag'), /skip this release/);
	assert.match(await find("11"), /skip this release/);
	assert.match(await find("114"), /verify the docker image/);
	assert.match(await find("14"), /build 114/);
});

test("a search for a visible entry ID finds the source ahead of mentions and honors filters and edits", async () => {
	const { tool } = setupRecall();
	const session = SessionManager.inMemory();
	const receipt = session.appendMessage({ role: "toolResult", toolName: "read", toolCallId: "a", timestamp: 1,
		isError: false, content: [{ type: "text", text: "Original content" }] });
	const question = session.appendMessage({ role: "user", content: "What was in " + receipt + "?", timestamp: 2 });
	session.appendCompaction("See " + receipt, question, 5000, undefined, true);
	const call = (args = {}) => tool.execute("lookup", { query: receipt, ...args }, undefined, undefined,
		{ sessionManager: session } as never);
	const result = await call();
	assert.equal((result.details as { entries: string[] }).entries[0], receipt);
	assert.match(textOf(result), /Original content/);
	assert.doesNotMatch(textOf(await call({ role: "user" })), /Original content/);
	assert.doesNotMatch(textOf(await call({ isError: true })), /Original content/);
	session.appendContextEdit(receipt, { content: "Revised content" });
	assert.match(textOf(await call({ toolName: "read" })), /Revised content/);
	session.appendContextEdit(receipt, null);
	assert.deepEqual((await call({ role: "toolResult" })).details, { matches: 0, entries: [], nextOffset: undefined });
});

test("a matching heading does not claim the preceding chapter's closing instructions", async () => {
	const { tool } = setupRecall();
	const session = SessionManager.inMemory();
	session.appendMessage({ role: "user", timestamp: 1, content: [
		"~~~md", "## Wave 2", "~~~", "## Wave 1", "Preparation\n".repeat(500),
		"Acceptance: run the old suite.", "## Wave 2", "Implementation.\n".repeat(360),
		"Wave 2 acceptance: run the integration suite.", "## Wave 3", "Acceptance: publish now.",
	].join("\n") });
	const result = await tool.execute("lookup", { query: '"Wave 2" "acceptance"', role: "user" },
		undefined, undefined, { sessionManager: session } as never);
	assert.match(textOf(result), /Wave 2 acceptance: run the integration suite/);
	assert.doesNotMatch(textOf(result), /old suite|publish now/);
});

test("separate requirements and examples keep their source offsets and count as one search hit", async () => {
	const { tool } = setupRecall();
	const session = SessionManager.inMemory();
	const middle = "Unrelated material\n".repeat(350);
	const request = [
		"## Rules", "Preserve Alpha and Beta.", "## Other", middle,
		"## Examples", "expect(combine(Alpha, Beta)).toEqual(42)", "## Closing", "Continue locally.",
	].join("\n");
	const entryId = session.appendMessage({ role: "user", content: request, timestamp: 1 });
	const call = (args: Record<string, unknown>) => tool.execute("lookup", args, undefined, undefined, { sessionManager: session } as never);
	const result = await call({ query: "Alpha Beta" });
	const source = "[user]\n" + request;
	const lo = source.indexOf("## Other"), hi = source.indexOf("## Examples");
	assert.deepEqual(result.details, { matches: 1, entries: [entryId], nextOffset: undefined });
	assert.ok(textOf(result).includes(`[… chars ${lo}–${hi} omitted …]`));
	assert.match(textOf(result), /Preserve Alpha and Beta\..*omitted.*toEqual\(42\)/s);
	assert.doesNotMatch(textOf(result), /Unrelated material/);
	const single = await call({ query: "Alpha", role: "user" });
	assert.equal(textOf(single), textOf(result));
	assert.match(textOf(await call({ entryId, offset: lo })), /## Other\nUnrelated material/);
	assert.match(textOf(await call({ entryId, offset: hi })), /## Examples\nexpect/);
});

test("a named section can show its own later checklist without other chapters' references", async () => {
	const { tool } = setupRecall();
	const session = SessionManager.inMemory();
	const content = [
		"## Wave 1", "Deferred until Wave 2.", "## Wave 2", "### Procedures", "Implement.\n".repeat(600),
		"### Signoff", "Wave 2 requires an offline run.", "## Wave 3", "Revert the Wave 2 changes.",
	].join("\n");
	session.appendMessage({ role: "user", content, timestamp: 1 });
	const result = await tool.execute("lookup", { query: '"Wave 2"', role: "user" },
		undefined, undefined, { sessionManager: session } as never);
	assert.match(textOf(result), /## Wave 2.*omitted.*Wave 2 requires an offline run/s);
	assert.doesNotMatch(textOf(result), /Deferred|Revert/);
});

test("a numbered subsection keeps its heading with distant closing lines without discarding a middle clue", async () => {
	const { tool } = setupRecall();
	const session = SessionManager.inMemory();
	const title = "### 3.7 Migrate the parser";
	const content = [
		"## Sprint 3", title, "Port the tokenizer.\n".repeat(285), "Keep the legacy delimiter.",
		"Verify.\n".repeat(635), "Sprint sign-off: approve the parser.", "### 3.70", "Sprint sign-off: reject.",
	].join("\n");
	const entryId = session.appendMessage({ role: "user", content, timestamp: 0 });
	const call = async (args: Record<string, unknown>) => textOf(await tool.execute("lookup", args,
		undefined, undefined, { sessionManager: session } as never));
	const result = await call({ query: "Sprint 3.7 sign-off" });
	assert.match(result, /### 3\.7 Migrate the parser\n\[… chars .*omitted …\]\n.*approve the parser/s);
	assert.doesNotMatch(result, /reject/);
	const [, from, to] = result.match(/\[… chars (\d+)–(\d+) omitted/) ?? [];
	assert.equal(Number(from), "[user]\n## Sprint 3\n".length + title.length);
	const suffix = ("[user]\n" + content).slice(Number(to), Number(to) + 80);
	assert.ok(result.includes("omitted …]\n" + suffix));
	assert.ok((await call({ entryId, offset: Number(to) })).includes(suffix));
	assert.match(await call({ query: "3.7 delimiter" }), /3\.7 Migrate the parser.*omitted.*legacy delimiter/s);
});

test("many tiny separated sections cannot overflow the page with gap markers", async () => {
	const { tool } = setupRecall();
	const session = SessionManager.inMemory();
	session.appendMessage({ role: "user", timestamp: 0, content: ("## a b\n## optional\n" + "x".repeat(80) + "\n").repeat(300) });
	const result = await tool.execute("lookup", { query: "a b" }, undefined, undefined, { sessionManager: session } as never);
	assert.match(textOf(result), /## a b/);
	assert.ok(textOf(result).length < 5000);
});

test("a wider excerpt keeps the evidence already found with a full results page", async () => {
	const { tool } = setupRecall();
	const session = SessionManager.inMemory();
	session.appendMessage({ role: "user", timestamp: 1, content:
		"x".repeat(600) + " cache " + "x".repeat(2400) + " entry draft " + "x".repeat(3800)
		+ " cache " + "x".repeat(1400) + " entry verified " + "x".repeat(6000) });
	const lookup = () => tool.execute("lookup", { query: "cache entry" },
		undefined, undefined, { sessionManager: session } as never);
	const wide = textOf(await lookup());
	for (let i = 0; i < 4; i++) {
		session.appendMessage({ role: "toolResult", toolName: "read", toolCallId: String(i), isError: false,
			content: [{ type: "text", text: "cache " + "x".repeat(400) }], timestamp: 2 + i });
	}
	const narrow = textOf(await lookup());
	assert.match(narrow, /entry verified/);
	assert.match(wide, /entry verified/);
});

test("equally relevant original briefs can show both decisions without losing later corrections", async () => {
	const { tool } = setupRecall();
	const session = SessionManager.inMemory();
	for (const scope of ["initial", "amended"]) {
		session.appendMessage({ role: "user", timestamp: 1, content: scope + " version\n" + "x".repeat(3000)
			+ " snapshot order\n" + "context\n".repeat(85) + scope + " condition" + "y".repeat(2500) });
	}
	session.appendMessage({ role: "user", timestamp: 2, content: "Keep all changes local." });
	const result = await tool.execute("lookup", { query: "snapshot", role: "user" },
		undefined, undefined, { sessionManager: session } as never);
	assert.match(textOf(result), /initial condition/);
	assert.match(textOf(result), /amended condition/);
	assert.match(textOf(result), /Next user turn .*Keep all changes local/s);
	assert.ok(textOf(result).length < 6000);
});

test("targeted receipt search distinguishes standalone labels and recent runs from substring matches", async () => {
	const { tool } = setupRecall();
	const session = SessionManager.inMemory();
	const log = (text: string, i: number) => session.appendMessage({ role: "toolResult", toolName: "exec_command",
		toolCallId: String(i), isError: false, content: [{ type: "text", text }], timestamp: i });
	for (let i = 0; i < 6; i++) log("first batch\n".repeat(50) + "skipped 0", i);
	const latest = log("final checks\n".repeat(180) + "skipped 2", 7);
	log("unskipped other checks", 8);
	const result = await tool.execute("lookup", { query: "skipped", role: "toolResult" },
		undefined, undefined, { sessionManager: session } as never);
	assert.equal((result.details as { entries: string[] }).entries[0], latest);
	assert.match(textOf(result), /skipped 2/);
});

test("a slightly longer final receipt outranks earlier runs that also fit in a snippet", async () => {
	const { tool } = setupRecall();
	const session = SessionManager.inMemory();
	const add = (text: string, timestamp: number) => session.appendMessage({ role: "toolResult",
		toolName: "exec_command", toolCallId: String(timestamp), isError: false, timestamp,
		content: [{ type: "text", text }] });
	const runs = Array.from({ length: 6 }, (_, i) => add("duration " + i, i));
	const final = add("duration 123.45", 7);
	const call = (offset: number) => tool.execute("lookup", { query: "duration", role: "toolResult", offset },
		undefined, undefined, { sessionManager: session } as never);
	const first = await call(0);
	assert.deepEqual(first.details, { entries: [final, ...runs.slice(2).reverse()], matches: 7, nextOffset: 5 });
	assert.match(textOf(first), /duration 123\.45.*More results: .*offset=5\.$/s);
	assert.deepEqual((await call(5)).details, { entries: [runs[1], runs[0]], matches: 7, nextOffset: undefined });
});

test("a clipped longer number cannot masquerade as a full label at the edge of a search window", async () => {
	const { tool } = setupRecall();
	const session = SessionManager.inMemory();
	const prefix = "x".repeat(3000 - "[user]\n build 11".length);
	session.appendMessage({ role: "user", timestamp: 0, content: prefix + " build 114: wrong\n"
		+ "y".repeat(5500) + " build 11: correct\n" + "z".repeat(4000) });
	const result = await tool.execute("lookup", { query: '"build 11"' },
		undefined, undefined, { sessionManager: session } as never);
	assert.ok(textOf(result).includes("build 11: correct"));
});

test("search snippets preserve code points and show the beginning of oversized phrases", async () => {
	const { tool } = setupRecall();
	const session = SessionManager.inMemory();
	const call = (query: string) => tool.execute("recall", { query }, undefined, undefined, { sessionManager: session } as never);
	session.appendMessage({ role: "user", content: "match " + "😀".repeat(2500), timestamp: 1 });
	session.appendMessage({ role: "user", content: "🥳".repeat(300), timestamp: 2 });
	const text = textOf(await call("match"));
	assert.doesNotMatch(text, /[\uD800-\uDFFF]/u);
	session.appendMessage({ role: "user", content: "😀" + "x".repeat(4495) + "tail", timestamp: 2 });
	const ending = textOf(await call("tail"));
	assert.match(ending, /chars 9–4508 \/ 4508/);
	assert.ok(ending.endsWith("tail"));
	const phrase = "DistinctiveBeginning" + "a".repeat(3500);
	session.appendMessage({ role: "user", content: "x".repeat(9000) + phrase + "z".repeat(5000), timestamp: 3 });
	assert.match(textOf(await call(phrase)), /DistinctiveBeginning/);
	const fitting = "quoted start " + "b".repeat(4100) + " exact end";
	session.appendMessage({ role: "user", content: "x".repeat(9000) + fitting + "z".repeat(5000), timestamp: 4 });
	assert.ok(textOf(await call('"' + fitting + '"')).includes(fitting));
});

test("live keyword search ignores its own call and spends a short question's spare space on the original", async () => {
	const { tool } = setupRecall();
	const session = SessionManager.inMemory();
	const original = session.appendMessage({ role: "user", timestamp: 1,
		content: "Parser migration\n" + "x".repeat(1200) + "Use the existing token stream." + "y".repeat(4000) });
	const current = session.appendMessage({ role: "user", content: "Continue the parser migration.", timestamp: 2 });
	session.appendCompaction("What about the parser migration proposal?", current, 8000, {}, true);
	const query = "parser migration proposal";
	const inflight = session.appendMessage({
		role: "assistant", api: "openai-completions", provider: "offline", model: "test", stopReason: "toolUse",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		content: [{ type: "toolCall", name: "session_recall", arguments: { query }, id: "live" }], timestamp: 3,
	});
	const run = (args: Record<string, unknown>) => tool.execute("live", args, undefined, undefined, { sessionManager: session } as never);
	const result = await run({ query });
	const entries = (result.details as { entries: string[] }).entries;
	assert.deepEqual(entries.slice(0, 2), [current, original]);
	assert.ok(!entries.includes(inflight));
	assert.match(textOf(result), /Use the existing token stream/);
	assert.match(textOf(await run({ entryId: inflight })), /session_recall/);
	assert.match(textOf(await run({ query, role: "compaction" })), /proposal/);
});

test("a search inside codemode cannot find itself or follow an earlier search's pagination", async () => {
	const { tool } = setupRecall();
	const session = SessionManager.inMemory();
	const call = (args: Record<string, unknown>) => tool.execute("batch/2", args, undefined, undefined, { sessionManager: session } as never);
	const expected = [];
	for (let i = 0; i < 6; i++) {
		expected.push(session.appendMessage({ role: "toolResult", toolName: "edit", toolCallId: `edit-${i}`, isError: i === 5,
			content: [{ type: "text", text: i === 5 ? "No exact match." : "Applied." }], timestamp: i }));
	}
	const query = { role: "toolResult", query: "[edit]" };
	const first = textOf(await call(query));
	assert.match(first, /No exact match/);
	assert.match(first, /More results: .*offset=5/);
	const copy = session.appendMessage({ role: "toolResult", toolName: "codemode", toolCallId: "previous", isError: false,
		nestedCalls: { complete: true, calls: [{ id: "previous/1", name: "session_recall", arguments: query, status: "ok" }] },
		content: [{ type: "text", text: first }], timestamp: 7 });
	session.appendMessage({ role: "toolResult", toolName: "session_recall", toolCallId: "direct", isError: false,
		content: [{ type: "text", text: first }], timestamp: 8 });
	const live = session.appendMessage({
		role: "assistant", api: "openai-completions", provider: "offline", model: "test", stopReason: "toolUse",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		content: [{ type: "toolCall", id: "batch", name: "codemode", arguments: { code: 'text(await tools.session_recall({ query: "Applied" }))' } }],
		timestamp: 9,
	});
	assert.doesNotMatch(textOf(await call({ query: "Applied" })), /tools\.session_recall/);
	const page = await call({ ...query, offset: 5 });
	assert.deepEqual(page.details, { matches: 6, entries: [expected[0]], nextOffset: undefined });
	assert.match(textOf(page), /Applied/);
	assert.doesNotMatch(textOf(page), /No exact match/);
	assert.doesNotMatch(textOf(page), /More results:/);
	assert.match(textOf(await call({ entryId: copy })), /More results:/);
	assert.match(textOf(await call({ entryId: live })), /tools\.session_recall/);
});

test("error searches find handled failures in recall-only batches", async () => {
	const { tool } = setupRecall();
	const session = SessionManager.inMemory();
	const call = (args: Record<string, unknown>) => tool.execute("now", args, undefined, undefined, { sessionManager: session } as never);
	const batch = session.appendMessage({ role: "toolResult", toolName: "codemode", toolCallId: "batch", isError: false,
		content: [{ type: "text", text: "Caught and handled." }], timestamp: 1,
		nestedCalls: { complete: true, calls: [
			{ id: "batch/1", name: "session_recall", status: "error", error: "Unknown citation" },
		] } });
	assert.deepEqual((await call({ isError: true })).details, { matches: 1, entries: [batch], nextOffset: undefined });
	assert.match(textOf(await call({ query: "Caught" })), /No matching entries/);
	session.appendContextEdit(batch, { content: "Redacted" });
	assert.match(textOf(await call({ isError: true })), /No matching entries/);
});

test("tool filters use the same call's recorded name and outcome, including visible nested calls", async () => {
	const { tool } = setupRecall();
	const session = SessionManager.inMemory();
	const call = (args: Record<string, unknown>) => tool.execute("now", args, undefined, undefined, { sessionManager: session } as never);
	session.appendMessage({ role: "user", content: "[edit] [error] copied into a question.", timestamp: 0 });
	const failure = session.appendMessage({ role: "toolResult", toolName: "edit", toolCallId: "edit-1", isError: true,
		content: [{ type: "text", text: "Ambiguous original." }], timestamp: 1 });
	const mixed = session.appendMessage({ role: "toolResult", toolName: "codemode", toolCallId: "batch", isError: true,
		content: [{ type: "text", text: "Includes [edit] [error] quoted by a lookup." }], timestamp: 2,
		nestedCalls: { complete: true, calls: [
			{ id: "batch/1", name: "session_recall", status: "ok" },
			{ id: "batch/2", name: "edit", status: "ok" },
			{ id: "batch/3", name: "read", status: "error", error: "Read failed" },
		] } });
	const nested = session.appendMessage({ role: "toolResult", toolName: "codemode", toolCallId: "other", isError: false,
		content: [{ type: "text", text: "Caught and handled." }], timestamp: 3,
		nestedCalls: { complete: false, calls: [
			{ id: "other/1", name: "edit", status: "error", error: "Unavailable" },
			{ id: "other/2", name: "edit", status: "unfinished" },
		] } });
	const entries = async (args: Record<string, unknown>) => (await call(args)).details as { entries: string[] };
	const failures = { toolName: "edit", isError: true };
	assert.deepEqual((await entries(failures)).entries, [failure, nested]);
	assert.deepEqual((await entries({ ...failures, isError: false })).entries, [mixed]);
	assert.deepEqual((await entries({ toolName: "read", isError: true })).entries, [mixed]);
	assert.deepEqual((await entries({ ...failures, role: "toolResult", query: "Ambiguous" })).entries, [failure]);
	assert.deepEqual((await entries({ isError: true })).entries, [failure, mixed, nested]);
	assert.deepEqual((await entries({ toolName: "edit" })).entries, [failure, mixed, nested]);
	await assert.rejects(call({ ...failures, role: "user" }), /toolResult/);
	await assert.rejects(call({ toolName: " " }), /toolName/);
	await assert.rejects(call({ ...failures, entryId: failure }), /entryId/);
	await assert.rejects(call({ ...failures, ref: 1 }), /ref/);
	await assert.rejects(call({ ...failures, constraints: true }), /constraints/);
	session.appendContextEdit(nested, { content: "Redacted" });
	session.appendContextEdit(failure, null);
	assert.deepEqual((await entries(failures)).entries, []);
	assert.doesNotMatch(textOf(await call({ isError: true })), /Unavailable|Ambiguous/);
});

test("filtered pages pack complete receipts, identify clipping and hide obsolete cursors only in search", async () => {
	const { tool } = setupRecall();
	const session = SessionManager.inMemory();
	const call = (args: Record<string, unknown>) => tool.execute("now", args, undefined, undefined, { sessionManager: session } as never);
	const ids: string[] = [];
	for (let i = 0; i < 9; i++) {
		ids.push(session.appendMessage({ role: "toolResult", toolName: "read", toolCallId: `read-${i}`, isError: true,
			content: [{ type: "text", text: `File ${i} not found.` }], timestamp: i }));
	}
	const filter = { toolName: "read", isError: true };
	const full = await call(filter);
	assert.deepEqual(full.details, { matches: 9, entries: ids, nextOffset: undefined });
	assert.match(textOf(full), /Full visible text shown/);
	assert.doesNotMatch(textOf(full), /More results:|Read entryId/);

	const long = session.appendMessage({ role: "toolResult", toolName: "read", toolCallId: "large", isError: true,
		content: [{ type: "text", text: "x".repeat(6000) }], timestamp: 10 });
	const page = await call(filter);
	assert.deepEqual(page.details, { matches: 10, entries: ids, nextOffset: 9 });
	assert.match(textOf(page), /More results: .*offset=9\.$/);
	const last = await call({ ...filter, offset: 9 });
	assert.deepEqual(last.details, { matches: 10, entries: [long], nextOffset: undefined });
	assert.match(textOf(last), /Read entryId for the full visible text/);
	assert.ok(textOf(last).length < 6000);

	const mixed = session.appendMessage({ role: "toolResult", toolName: "codemode", toolCallId: "multi", isError: false,
		content: [{ type: "text", text: "Original computation.\n" + textOf(page) }], timestamp: 11,
		nestedCalls: { complete: true, calls: [
			{ id: "multi/1", name: "session_recall", status: "ok" },
			{ id: "multi/2", name: "edit", status: "error", error: "No match." },
			{ id: "multi/3", name: "edit", status: "error", error: "Read again." },
		] } });
	const found = textOf(await call({ toolName: "edit", isError: true }));
	assert.match(found, /matching nested calls: 2/);
	assert.match(found, /Original computation/);
	assert.doesNotMatch(found, /More results:|offset=9/);
	assert.match(textOf(await call({ entryId: mixed })), /More results: .*offset=9\.$/);
});

test("a line starting with an inline code span preserves the next citation boundary", async () => {
	const { tool } = setupRecall();
	const session = SessionManager.inMemory();
	const content = "## Build\n```npm run build``` compiles the project.\n## Release\nPublish.";
	const entryId = session.appendMessage({ role: "user", content, timestamp: 1 });
	const kept = session.appendMessage({ role: "user", content: "Continue.", timestamp: 2 });
	session.appendCompaction("Build [@1]", kept, 7500, {
		references: [{ ref: 1, entryId, offset: "[user]\n".length }],
	}, true);
	const page = await tool.execute("read", { ref: 1 }, undefined, undefined, { sessionManager: session } as never);
	assert.match(textOf(page), /npm run build/);
	assert.doesNotMatch(textOf(page), /## Release/);
});

test("malformed checkpoints cannot retarget a number, cite a retained turn or revive a lookup copy", async () => {
	const { tool } = setupRecall();
	const session = SessionManager.inMemory();
	const source = session.appendMessage({ role: "user", content: "Initial request.", timestamp: 1 });
	const copy = session.appendMessage({ role: "toolResult", toolName: "session_recall", toolCallId: "lookup", isError: false,
		content: [{ type: "text", text: "Old copy." }], timestamp: 2 });
	const kept = session.appendMessage({ role: "user", content: "Continue.", timestamp: 3 });
	session.appendCompaction("First [@1]", kept, 7500, { references: [
		{ ref: 1, entryId: source, offset: 0 }, { ref: 2, entryId: kept, offset: 0 },
		{ ref: 3, entryId: source, offset: -1 }, { ref: 4, entryId: copy, offset: 0 }, null,
	] }, true);
	const last = session.appendMessage({ role: "user", content: "Finish.", timestamp: 4 });
	session.appendCompaction("Second", last, 8000, { references: [{ ref: 1, entryId: kept, offset: 0 }] }, true);
	const open = (ref: number) => tool.execute("read", { ref }, undefined, undefined, { sessionManager: session } as never);
	assert.match(textOf(await open(1)), /Initial request/);
	await assert.rejects(open(2), /Unknown citation/);
	await assert.rejects(open(3), /Unknown citation/);
	await assert.rejects(open(4), /changed/);
});

test("recall uses original offsets when Unicode lowercasing expands text", async () => {
	const { tool } = setupRecall();
	const session = SessionManager.inMemory();
	const phrase = "DistinctiveBeginning" + "a".repeat(4100) + " exact end";
	const prefix = "İstanbul diagnostics and notes.\n".repeat(200);
	session.appendMessage({ role: "user", content: prefix + phrase + "\n" + "tail\n".repeat(1400), timestamp: 1 });
	const result = await tool.execute("recall", { query: '"' + phrase + '"' }, undefined, undefined, { sessionManager: session } as never);
	assert.ok(textOf(result).includes(phrase), "a fitting quoted phrase must retain its complete original text");
});

test("recall excerpt windows preserve source-relative context after Unicode expansion", async () => {
	const { tool } = setupRecall();
	const recall = async (prefix: string, query = "UNIQUE-HIT") => {
		const session = SessionManager.inMemory();
		const content = prefix.repeat(2000) + " UNIQUE-HIT " + "x".repeat(400) + " LATER " + "x".repeat(4500);
		session.appendMessage({ role: "user", content, timestamp: 1 });
		const result = await tool.execute("recall", { query }, undefined, undefined, { sessionManager: session } as never);
		const text = textOf(result);
		assert.match(text, /UNIQUE-HIT/);
		const range = text.match(/excerpt at chars (\d+)–(\d+) \/ \d+/);
		assert.ok(range, "expected a bounded excerpt");
		return [Number(range[1]), Number(range[2])];
	};
	const expected = await recall("I");
	assert.deepEqual(await recall("İ"), expected);
	// Both folded positions exceed the source window length. The earlier hit comes second in the query.
	assert.deepEqual(await recall("İ", "LATER UNIQUE-HIT"), expected);
});
