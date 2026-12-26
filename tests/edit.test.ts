import assert from "node:assert/strict";
import fs, { link, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { Check } from "typebox/value";
import { createWriteToolDefinition, type ExtensionAPI, type ExtensionToolContext, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { beginFileRead, mutateFile } from "../src/file-contract.ts";
import edit, { type Edit } from "../src/edit.ts";
import { editSession } from "../src/edit-history.ts";
import read from "../src/read.ts";
import write from "../src/write.ts";

let tool!: ToolDefinition;
await edit({ registerTool: definition => { tool = definition as ToolDefinition; } } as ExtensionAPI);

async function fixture(t: { after(fn: () => Promise<void>): void }, content: string) {
	const cwd = await mkdtemp(join(tmpdir(), "better-edit-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const path = join(cwd, "sample.txt");
	await writeFile(path, content);
	const ctx = { cwd } as ExtensionToolContext;
	return {
		path, ctx,
		run: (edits: Edit[], signal?: AbortSignal) => tool.execute("edit-test", { path: "sample.txt", edits }, signal, undefined, ctx),
		read: () => readFile(path, "utf8"),
	};
}

async function observedFile(t: { after(fn: () => Promise<void>): void }, content: string) {
	const f = await fixture(t, content);
	const hooks = new Map<string, (event?: unknown) => void>();
	const tools = new Map<string, ToolDefinition>();
	const api = {
		getSettings: () => ({}),
		registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
		on(name: string, handler: (event?: unknown) => void) {
			const prior = hooks.get(name);
			hooks.set(name, event => { prior?.(event); handler(event); });
		},
	} as unknown as ExtensionAPI;
	const history = editSession(api);
	read(api, history);
	edit(api, history);
	let seq = 0;
	const run = async (name: string, args: object) => {
		const toolCallId = String(++seq);
		const input = { path: "sample.txt", ...args };
		hooks.get("tool_execution_start")!({ toolName: name, toolCallId, args: input });
		let result;
		try {
			result = await tools.get(name)!.execute(toolCallId, input, undefined, undefined, f.ctx);
			return result;
		} finally {
			hooks.get("tool_execution_end")!({ toolName: name, toolCallId, parentToolCallId: "script", result, isError: !result });
		}
	};
	return {
		...f, hooks, run,
		prepare: (args: object) => tools.get("edit")!.prepareArguments!({ path: "sample.txt", ...args }) as { edits: Edit[] },
		see: (offset?: number, limit?: number, forEdit?: boolean) => run("read", { offset, limit, forEdit }),
		change: (...edits: Edit[]) => run("edit", { edits }),
	};
}

async function retryId(failure: Promise<unknown>, index: number): Promise<string> {
	let id = "";
	await assert.rejects(failure, (error: Error) => {
		const match = /Retry edits\[(\d+)\].*?"id":"([a-f0-9]+)"/.exec(error.message);
		assert.ok(match, error.message);
		assert.equal(Number(match[1]), index);
		id = match[2];
		assert.match(error.message, /made no changes/);
		return true;
	});
	return id;
}

test("a retry patches only the failed replacement and presents the entire batch to Pi", async t => {
	const file = "\uFEFFhead\r\n[red]\r\nn = 1\n[blue]\r\nn = 1\ntail";
	const f = await observedFile(t, file);
	const first = { oldText: "head", newText: "start" };
	const repeat = { oldText: "n = 1", newText: "n = 7" };
	const last = { oldText: "tail", newText: "end" };
	const id = await retryId(f.change(first, repeat, last), 1);
	assert.equal(await f.read(), file);
	first.newText = "changed after failure";
	const retry = { id, atLine: 5 };
	const prepared = f.prepare({ retry });
	assert.deepEqual(prepared.edits, [{ ...first, newText: "start" }, { ...repeat, atLine: 5 }, last]);
	assert.ok(Check(tool.parameters, prepared));
	prepared.edits[0].newText = "tampered";
	await assert.rejects(f.run("edit", prepared), /retry/i);
	assert.equal(await f.read(), file);
	await f.run("edit", f.prepare({ retry }));
	assert.equal(await f.read(), "\uFEFFstart\r\n[red]\r\nn = 1\n[blue]\r\nn = 7\nend");
	assert.throws(() => f.prepare({ retry }), /already used/);
});

test("retries recheck every match and roll forward to a fresh id on another failure", async t => {
	const f = await observedFile(t, "one\ntwo\nthree");
	const first = await retryId(f.change({ oldText: "missing", newText: "1" }, { oldText: "two", newText: "2" }, { oldText: "wrong", newText: "3" }), 0);
	const second = await retryId(f.run("edit", f.prepare({ retry: { id: first, oldText: "one" } })), 2);
	assert.notEqual(first, second);
	assert.equal(await f.read(), "one\ntwo\nthree");
	assert.throws(() => f.prepare({ retry: { id: first } }), /already used/);
	await f.run("edit", f.prepare({ retry: { id: second, oldText: "three", newText: "III" } }));
	assert.equal(await f.read(), "1\n2\nIII");
});

test("retry cannot silently extend a complete replacement to a later closing match", async t => {
	const f = await observedFile(t, "top\nA\nbody\nend\nB\nbody\nend");
	await f.see();
	const id = await retryId(f.change({ oldText: "top", newText: "new" }, { oldText: "A", through: "end", newText: "done" }), 1);
	const retry = { id, oldText: "A\nbody\nend" };
	assert.throws(() => f.prepare({ retry }), /through/);
	assert.throws(() => f.prepare({ retry: { ...retry, through: "end", atLine: 2 } }), /atLine/);
	const prepared = f.prepare({ retry: { ...retry, atLine: 2 } });
	assert.deepEqual(prepared.edits[1], { oldText: retry.oldText, newText: "done", atLine: 2 });
	await f.run("edit", prepared);
	assert.equal(await f.read(), "new\ndone\nB\nbody\nend");
});

test("read coverage and retries follow the same file through a directory alias", async t => {
	const f = await observedFile(t, "one\ntwo\nthree");
	const alias = join(f.ctx.cwd, "alias");
	await symlink(f.ctx.cwd, alias, "junction");
	const path = join(alias, "sample.txt");
	await f.run("read", { path });
	const id = await retryId(f.change({ oldText: "one", newText: "ONE" }, { oldText: "two", atLine: 3, newText: "TWO" }), 1);
	const ready = f.prepare({ retry: { id, through: "three" }, path });
	assert.deepEqual(ready.edits[1], { oldText: "two", through: "three", newText: "TWO" });
	await f.run("edit", ready);
	assert.equal(await f.read(), "ONE\nTWO");
});

test("retry ids cannot cross files, file changes, history resets or concurrent calls", async t => {
	const file = "one\ntwo\nthree";
	const f = await observedFile(t, file);
	const start = () => retryId(f.change({ oldText: "one", newText: "ONE" }, { oldText: "text", newText: "TWO" }), 1);
	const other = join(f.ctx.cwd, "second.txt");
	await writeFile(other, file);
	const retry = { id: await start(), oldText: "two" };
	const ready = f.prepare({ retry });
	await assert.rejects(f.run("edit", { ...ready, path: other }), /different path/);
	assert.equal(await readFile(other, "utf8"), file);
	await writeFile(f.path, file.replace("three", "other"));
	await assert.rejects(f.run("edit", ready), /file changed/);
	await writeFile(f.path, file);
	await assert.rejects(f.run("edit", ready), /already used/);
	for (const event of ["session_tree", "session_compact", "session_start", "session_shutdown"]) {
		const pending = f.prepare({ retry: { ...retry, id: await start() } });
		f.hooks.get(event)!();
		await assert.rejects(f.run("edit", pending), /expired/);
	}
	const fresh = f.prepare({ retry: { ...retry, id: await start() } });
	const attempts = await Promise.allSettled([f.run("edit", fresh), f.run("edit", fresh)]);
	assert.equal(attempts.filter(result => result.status === "fulfilled").length, 1);
	assert.equal(await f.read(), "ONE\nTWO\nthree");
});

test("retry never relaxes read coverage and invalid or mixed calls cannot write a subset", async t => {
	const file = "before\nopen\nbody\nclose\nafter";
	const f = await observedFile(t, file);
	const edit = { oldText: "before", newText: "changed" };
	const id = await retryId(f.change(edit, { oldText: "open", through: "close", newText: "short" }), 1);
	const retry = { id };
	for (const args of [{ retry, edits: [edit] }, { retry: { id, atLine: 0 } }, { retry: { id, index: 0 } }, { retry: "unknown" }]) {
		assert.throws(() => f.prepare(args), /retry/i);
	}
	await assert.rejects(f.run("edit", { edits: [{ ...edit, retry }] }), /retry/);
	await assert.rejects(f.run("edit", { retry: { id, index: 0 } }), /retry/);
	assert.throws(() => f.prepare({ retry, through: "body" }), /retry/);
	const again = await retryId(f.run("edit", f.prepare({ retry })), 1);
	assert.equal(await f.read(), file);
	await f.see(2, 3);
	await f.run("edit", f.prepare({ retry: { id: again } }));
	assert.equal(await f.read(), "changed\nshort\nafter");
});

test("single edits, oversized batches and evicted drafts don't retain retry state", async t => {
	const f = await observedFile(t, "a\nb\n");
	const a = { oldText: "a", newText: "A" }, bad = { oldText: "missing", newText: "B" };
	for (const batch of [[bad], [{ ...a, newText: "x".repeat(300_000) }, bad]]) {
		await assert.rejects(f.change(...batch), (error: Error) => {
			assert.doesNotMatch(error.message, /"id":/);
			return true;
		});
	}
	const id = await retryId(f.change(a, bad), 1);
	for (let i = 0; i < 8; i++) await retryId(f.change(a, bad), 1);
	assert.throws(() => f.prepare({ retry: { id, oldText: "b" } }), /expired/);
	assert.equal(await f.read(), "a\nb\n");
});

test("a misplaced through never degrades to replacing just the opening", async t => {
	const file = "start\nbody\nend\n";
	const f = await observedFile(t, file);
	const item = { oldText: "start", newText: "short" };
	for (const args of [{ ...item, through: "end" }, { edits: [item], through: "end" }]) {
		await assert.rejects(f.run("edit", f.prepare(args)), /through inside.*made no changes/);
		assert.equal(await f.read(), file);
	}
});

test("through joins overlapping reads without showing markers or changing any other bytes", async t => {
	const initial = "\uFEFF首😀\r\nstart()\r\none\nmiddle\r\ntwo\nfinish()\r\ntail";
	const f = await observedFile(t, initial);
	const change = { oldText: "start()", through: "finish()", newText: "shorter\nblock" };
	await assert.rejects(f.change(change), /not fully read.*offset=2, limit=5/);
	await f.see(2, 2);
	await f.see(5, 2);
	await assert.rejects(f.change(change), /not fully read/);
	await f.see(3, 3, true);
	await f.change({ oldText: "tail", newText: "after" }, change);
	assert.equal(await f.read(), "\uFEFF首😀\r\nshorter\r\nblock\r\nafter");
});

test("through rejects a changed interior, a different file, and observations from a prior branch", async t => {
	const body = "unrelated\nstart\nbefore\nend\n";
	const f = await observedFile(t, body);
	const change = { oldText: "start", through: "end", newText: "ok" };
	const other = join(f.ctx.cwd, "second.txt");
	await writeFile(other, body);
	for (const event of ["session_tree", "session_start", "session_shutdown", "session_compact"]) {
		await f.see();
		f.hooks.get(event)!();
		await assert.rejects(f.change(change), /not fully read/);
	}
	await f.see();
	await assert.rejects(f.run("edit", { path: other, edits: [change] }), /not fully read/);
	const external = body.replace("before", "AFTER!");
	await writeFile(f.path, external);
	await assert.rejects(f.change({ oldText: "unrelated", newText: "prefix" }, change), /changed.*made no changes/);
	assert.equal(await f.read(), external);
	await f.see();
	await f.change(change);
	assert.equal(await f.read(), "unrelated\nok\n");
});

test("a queued span cannot use read coverage from before a session reset", async t => {
	const body = "start\nbody\nend\n";
	const f = await observedFile(t, body);
	await f.see();
	let release!: () => void;
	const held = new Promise<void>(resolve => { release = resolve; });
	const lock = mutateFile(f.path, () => held);
	const queued = f.change({ oldText: "start", through: "end", newText: "short" });
	const batch = f.change({ oldText: "start", newText: "first" }, { oldText: "missing", newText: "last" });
	f.hooks.get("session_compact")!();
	release();
	await Promise.all([lock, assert.rejects(queued, /expired.*made no changes/), assert.rejects(batch, (error: Error) => {
		assert.match(error.message, /No exact match/);
		assert.doesNotMatch(error.message, /"id":/);
		return true;
	})]);
	assert.equal(await f.read(), body);
});

test("through needs two exact non-overlapping boundaries and cannot expand over a second edit", async t => {
	const body = "first A\ninner B\nend C\nend D\ntrailing";
	const f = await observedFile(t, body);
	await f.see();
	const change = { oldText: "first", newText: "OK" };
	await assert.rejects(f.change({ ...change, through: "end" }), /through is not unique/);
	await assert.rejects(f.change({ ...change, through: "absent" }), /No exact match/);
	await assert.rejects(f.change({ ...change, through: "" }), /empty/);
	await assert.rejects(f.change({ ...change, through: "st A" }), /non-overlapping/);
	await assert.rejects(f.change({ ...change, oldText: "end", through: "trailing" }), /not unique/);
	await assert.rejects(f.change({ ...change, through: "end C" }, { oldText: "inner", newText: "" }), /overlap/);
	assert.equal(await f.read(), body);
	await f.change({ ...change, through: "end C\n" });
	assert.equal(await f.read(), "OKend D\ntrailing");
});

test("through cannot claim the invisible tail past a truncated read or an omitted long line", async t => {
	const body = "START\n" + "filler\n".repeat(2200) + "END\n";
	const f = await observedFile(t, body);
	const change = { oldText: "START", through: "END", newText: "abc" };
	await f.see();
	await assert.rejects(f.change(change), /not fully read/);
	await f.see(2001);
	await f.change(change);
	assert.equal(await f.read(), "abc\n");
	const long = await observedFile(t, "START" + "a".repeat(55_000) + "END");
	await long.see();
	await assert.rejects(long.change(change), /not fully read/);
});

test("through tracks byte offsets past a stream chunk, preserves mixed EOLs and checks each edit separately", async t => {
	const prefix = "\uFEFF" + "🌏".repeat(20_000) + "\r\n";
	const body = "a(中文)\r\nb=1\nc()\r\n⚠️ head\nsafe\nend\n";
	const f = await observedFile(t, prefix + body);
	const a = { oldText: "a(", through: "c()", newText: "一\n二\n三" };
	const b = { oldText: "head", through: "end\n", newText: "ok\n" };
	await f.see(2, 3);
	await assert.rejects(f.change(b, a), /offset=5, limit=3/);
	assert.equal(await f.read(), prefix + body);
	await f.see(5, 3);
	await f.change(b, a);
	assert.equal(await f.read(), prefix + "一\r\n二\n三\r\n⚠️ ok\n");
});

test("through accepts a BOM opening, rejects malformed input and leaves ordinary one-line edits unchanged", async t => {
	const f = await observedFile(t, "\uFEFFfirst\nmiddle\nlast\n");
	const change = { oldText: "\uFEFFfirst", through: "last", newText: "short" };
	await f.see();
	await assert.rejects(f.change({ ...change, atLine: 1 }), /without atLine/);
	await assert.rejects(f.change({ ...change, through: "last\0" }), /NUL/);
	await assert.rejects(f.change({ ...change, through: "\uD800" }), /surrogate/);
	await f.change(change);
	await f.change({ oldText: "short", newText: "done" });
	assert.equal(await f.read(), "\uFEFFdone\n");
});

test("exact edits distinguish full-width characters and preserve mixed line endings and the BOM", async t => {
	const f = await fixture(t, '\uFEFFＡ A it’s  \r\nold\r\nline\nlast\n');
	const result = await f.run([{ oldText: "Ａ", newText: "Ｂ" }, { oldText: "old\nline", newText: "new\nlines" }]);
	assert.equal(await f.read(), '\uFEFFＢ A it’s  \r\nnew\r\nlines\nlast\n');
	assert.equal((result.details as { firstChangedLine: number }).firstChangedLine, 1);
	assert.equal((result.details as { path: string }).path, "sample.txt");
	assert.match((result.content[0] as { text: string }).text, / in sample\.txt\./);
	assert.match((result.details as { patch: string }).patch, /Ｂ A it’s/);
	assert.doesNotMatch(JSON.stringify(tool.parameters), /allowFuzzy/);
});

test("ordinary multiline edits preserve each line ending when the break count is unchanged", async t => {
	const original = "\uFEFFprefix\r\nhead\r\nkeep\nend\r\nfirst\nmiddle\r\nlast";
	const f = await fixture(t, original);
	await f.run([
		{ oldText: "head\nkeep\nend", newText: "HEAD\nkeep\nend" },
		{ oldText: "first\nmiddle\nlast", newText: "first\nMIDDLE\nlast" },
	]);
	assert.equal(await f.read(), original.replace("head", "HEAD").replace("middle", "MIDDLE"));
});

test("ordinary edits adding or removing lines use the local ending for the replacement", async t => {
	const f = await fixture(t, "a\r\nb\nc\nd\ne\r\nf\r\n");
	await f.run([
		{ oldText: "a\nb\nc", newText: "a\nc" },
		{ oldText: "d\ne\nf", newText: "d\ne\nextra\nf" },
	]);
	assert.equal(await f.read(), "a\r\nc\nd\ne\nextra\nf\r\n");
});

test("adding lines uses the local bare CR even when a later line ends in LF", async t => {
	const f = await fixture(t, "a\rb\rc\nd");
	await f.run([{ oldText: "b", newText: "b\nextra" }]);
	assert.equal(await f.read(), "a\rb\rextra\rc\nd");
});

test("removing text between a bare CR and an LF keeps two line breaks", async t => {
	const f = await fixture(t, "a\rb\nc");
	await f.run([{ oldText: "a\nb\nc", newText: "a\n\nc" }]);
	assert.equal((await f.read()).replace(/\r\n?/g, "\n"), "a\n\nc");
});

test("an unchanged replacement spanning mixed line endings keeps its original bytes", async t => {
	const f = await fixture(t, "one\r\ntwo\nthree");
	const result = await f.run([{ oldText: "one\ntwo\nthree", newText: "one\ntwo\nthree" }]);
	assert.equal((result.details as { changed: boolean }).changed, false);
	assert.equal(await f.read(), "one\r\ntwo\nthree");
});

test("atLine edits the requested duplicate and never follows stale text to another line", async t => {
	const config = (login: number) => `[download]\ntimeout = 30\n[login]\ntimeout = ${login}\n`;
	const f = await fixture(t, config(30));
	const edit = { oldText: "timeout = 30", newText: "timeout = 60" };
	await assert.rejects(f.run([edit]), /matches at lines 2, 4/);
	const target = { ...edit, atLine: 4 };
	await f.run([target]);
	assert.equal(await f.read(), config(60));

	// Another writer changed the requested line. Even a shared prefix is stale.
	for (const current of [45, 300]) {
		await writeFile(f.path, config(current));
		await assert.rejects(f.run([target]), (error: Error) => {
			assert.match(error.message, /edits\[0\].*line 4.*This call made no changes/s);
			assert.ok(error.message.includes("timeout = " + current));
			return true;
		});
		assert.equal(await f.read(), config(current));
	}
});

async function duplicateBlocks(f: Awaited<ReturnType<typeof fixture>>, oldText: string) {
	const before = await f.read();
	let message = "";
	await assert.rejects(f.run([{ oldText, newText: "replacement" }]), (error: Error) => {
		message = error.message;
		assert.match(message, /not unique.*This call made no changes/s);
		return true;
	});
	assert.equal(await f.read(), before);
	return message.split("\n").filter(line => line.startsWith('{"atLine":')).map(line =>
		JSON.parse(line) as { atLine: number; oldText: string });
}

test("duplicate edit suggests the shortest distinguishing blocks and rejects a reordered section on retry", async t => {
	const before = "[download]\ntimeout = 30\n[login]\ntimeout = 30\n";
	const f = await fixture(t, before);
	const blocks = await duplicateBlocks(f, "timeout = 30");
	assert.deepEqual(blocks, [
		{ atLine: 1, oldText: "[download]\ntimeout = 30" },
		{ atLine: 3, oldText: "[login]\ntimeout = 30" },
	]);
	const login = blocks[1];
	const retry = { ...login, newText: login.oldText.replace("30", "60") };
	const swapped = "[login]\ntimeout = 30\n[download]\ntimeout = 30\n";
	await writeFile(f.path, swapped);
	await assert.rejects(f.run([retry]), /line 3.*download.*This call made no changes/s);
	assert.equal(await f.read(), swapped);
	await writeFile(f.path, before.replace("30", "45"));
	await f.run([retry]);
	assert.equal(await f.read(), "[download]\ntimeout = 45\n[login]\ntimeout = 60\n");
});

test("duplicate edit uses whole lines for substrings and checks matches beyond the first five", async t => {
	const f = await fixture(t, "a\nx = 1\nb\nx = 2\nc\nx = 3\nd\nx = 4\ne\nx = 5\nf\nx = 1");
	assert.deepEqual(await duplicateBlocks(f, "x = "), [
		{ atLine: 1, oldText: "a\nx = 1" },
		{ atLine: 4, oldText: "x = 2" },
		{ atLine: 6, oldText: "x = 3" },
		{ atLine: 8, oldText: "x = 4" },
		{ atLine: 10, oldText: "x = 5" },
	]);
});

test("duplicate edit can distinguish a block by its suffix, both sides or a label two lines up", async t => {
	const f = await fixture(t, "A\nvalue\nsame\nB\nvalue\nsame\nA\nvalue\nother\n");
	assert.deepEqual(await duplicateBlocks(f, "value"), [
		{ atLine: 1, oldText: "A\nvalue\nsame" },
		{ atLine: 4, oldText: "B\nvalue" },
		{ atLine: 8, oldText: "value\nother" },
	]);
	const shared = "\n// shared\nvalue\nsame\nend\n";
	await writeFile(f.path, "first" + shared + "second" + shared);
	assert.deepEqual(await duplicateBlocks(f, "value"), [
		{ atLine: 1, oldText: "first\n// shared\nvalue" },
		{ atLine: 6, oldText: "second\n// shared\nvalue" },
	]);
});

test("multiline retry blocks round-trip the BOM, mixed line endings and a matched blank line", async t => {
	const first = "\uFEFF[first]\r\n\tmode = \"slow\"\n\r\n";
	const second = "[second]\n\tmode = \"slow\"\r\n\n";
	const f = await fixture(t, first + second);
	const blocks = await duplicateBlocks(f, 'mode = "slow"\n\n');
	assert.deepEqual(blocks, [{ atLine: 1, oldText: first }, { atLine: 4, oldText: second }]);
	await f.run(blocks.map(block => ({ ...block, newText: block.oldText.replace("slow", "fast") })));
	assert.equal(await f.read(), (first + second).replaceAll("slow", "fast"));
});

test("duplicate edit shows a repeated line once and counts overlapping occurrences", async t => {
	const f = await fixture(t, "prefix aaaaaaaaa suffix");
	await assert.rejects(f.run([{ oldText: "aaa", newText: "b" }]), /lines 1, 1, 1, 1, 1, \.\.\.; 7 total/);
	assert.deepEqual(await duplicateBlocks(f, "aaa"), [{ atLine: 1, oldText: "prefix aaaaaaaaa suffix" }]);
});

test("duplicate edit omits ambiguous, truncated and unbounded candidates", async t => {
	const f = await fixture(t, "");
	for (const original of [
		"before\nlabel\nneedle\ntail\nafter\n".repeat(2),
		"needle\nneedle\n",
		"needle\rneedle\r",
		"needle " + "字".repeat(150) + "\nneedle " + '"'.repeat(200),
		"needle A\nneedle B\n" + "\n".repeat(25_000) + "needle A",
		"needle A\nneedle B\n" + "needle\n".repeat(1_000),
	]) {
		await writeFile(f.path, original);
		assert.deepEqual(await duplicateBlocks(f, "needle"), []);
	}
});

test("atLine uses original read coordinates across a mixed batch and preserves BOM and line endings", async t => {
	const f = await fixture(t, "\uFEFFstart\r\nsame\nblock\nsame\r\nblock\r\nend");
	await f.run([
		{ atLine: 1, oldText: "\uFEFFstart", newText: "start\nextra" },
		{ atLine: 4, oldText: "same\nblock", newText: "new\nblock" },
		{ oldText: "end", newText: "END" },
		{ atLine: 2, oldText: "same", newText: "first" },
	]);
	assert.equal(await f.read(), "\uFEFFstart\r\nextra\r\nfirst\nblock\nnew\r\nblock\r\nEND");
});

test("a bad atLine rejects the entire batch, including valid earlier edits", async t => {
	const original = "\uFEFFfirst\r\nsecond\nthird\n";
	const f = await fixture(t, original);
	const first = { oldText: "first", newText: "changed" };
	for (const [edit, reason] of [
		[{ atLine: 2, oldText: "third" }, /line 2.*second/],
		[{ atLine: 2, oldText: "second\nold" }, /line 3.*third/],
		[{ atLine: 3, oldText: "third\nmissing" }, /ends before line 4/],
		[{ atLine: 4, oldText: "third" }, /line 4.*3 lines/i],
		[{ atLine: 2, oldText: "\uFEFFsecond" }, /BOM/],
		[{ atLine: 1, oldText: "first\nsecond" }, /overlap/],
	] as const) {
		await assert.rejects(f.run([first, { ...edit, newText: "wrong" }]), reason);
		assert.equal(await f.read(), original);
	}
});

test("atLine follows read's LF boundaries and bounds the reported line on a miss", async t => {
	const original = "one\rtwo\r\n\tthree\r\n" + "x".repeat(50_000) + "\nlast";
	const f = await fixture(t, original);
	await assert.rejects(f.run([{ atLine: 3, oldText: "x", newText: "y" }]), (err: Error) => {
		assert.match(err.message, /line 3.*…/);
		assert.ok(err.message.length < 600);
		return true;
	});
	await assert.rejects(f.run([{ atLine: 2, oldText: "three", newText: "changed" }]), /line 2.*\\tthree/);
	await f.run([{ atLine: 2, oldText: "\tthree\n", newText: "\tupdated\n" }]);
	assert.equal(await f.read(), original.replace("three", "updated"));
});

test("atLine is optional and validated by both the schema and direct execution", async t => {
	const f = await fixture(t, "line");
	const edit = { oldText: "line", newText: "wrong" };
	const valid = (e: Edit) => Check(tool.parameters, { path: f.path, edits: [e] });
	assert.ok(valid(edit) && valid({ ...edit, atLine: 1 }));
	for (const atLine of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, null, "1"]) {
		const invalid = { ...edit, atLine } as Edit;
		assert.equal(valid(invalid), false);
		await assert.rejects(f.run([invalid]), /atLine/);
	}
	await assert.rejects(tool.execute("edit", { path: f.path, atLine: 2, edits: [edit] }, undefined, undefined, f.ctx), /atLine/);
	assert.equal(await f.read(), "line");
});

test("leading @ is literal for read, forEdit, edit and write, including missing paths", async t => {
	const { ctx } = await fixture(t, "plain");
	const tools = new Map<string, ToolDefinition>();
	const api = { getSettings: () => ({}), registerTool(definition: ToolDefinition) { tools.set(definition.name, definition); } } as ExtensionAPI;
	read(api);
	write(api);
	edit(api);
	const run = (name: string, path: string, args = {}) =>
		tools.get(name)!.execute(name, { path, ...args }, undefined, undefined, ctx);

	await assert.rejects(run("read", "@sample.txt"), /ENOENT/);
	await assert.rejects(run("edit", "@sample.txt", { edits: [{ oldText: "plain", newText: "oops" }] }), /ENOENT/);
	await run("write", "@sample.txt", { content: "new" });
	assert.equal(await readFile(join(ctx.cwd, "sample.txt"), "utf8"), "plain");
	assert.equal(await readFile(join(ctx.cwd, "@sample.txt"), "utf8"), "new");

	const path = "@types/global.d.ts";
	await mkdir(join(ctx.cwd, "types"));
	await mkdir(join(ctx.cwd, "@types"));
	await writeFile(join(ctx.cwd, "types/global.d.ts"), "plain");
	await writeFile(join(ctx.cwd, path), "literal");
	assert.equal((await run("read", path)).structuredContent, "literal");
	const block = (await run("read", path, { forEdit: true })).structuredContent;
	assert.deepEqual(block, { atLine: 1, oldText: "literal" });
	await run("edit", path, { edits: [{ atLine: 1, oldText: "literal", newText: "edited" }] });
	assert.equal(await readFile(join(ctx.cwd, path), "utf8"), "edited");
	await run("write", path, { content: "replaced" });
	assert.equal(await readFile(join(ctx.cwd, path), "utf8"), "replaced");
	assert.equal(await readFile(join(ctx.cwd, "types/global.d.ts"), "utf8"), "plain");
});

test("forEdit, edit and write use the same file for mixed-case file URLs", async t => {
	const { ctx } = await fixture(t, "");
	const file = join(ctx.cwd, "Case #1 %.txt");
	await writeFile(file, "before");
	const path = pathToFileURL(file).href.replace(/^file:/, "FiLe:");
	const tools = new Map<string, ToolDefinition>();
	const api = { getSettings: () => ({}), registerTool(definition: ToolDefinition) { tools.set(definition.name, definition); } } as ExtensionAPI;
	read(api);
	edit(api);
	write(api);
	const run = (name: string, args: object) => tools.get(name)!.execute(name, { path, ...args }, undefined, undefined, ctx);
	const block = (await run("read", { forEdit: true })).structuredContent;
	assert.deepEqual(block, { atLine: 1, oldText: "before" });
	await run("edit", { edits: [{ ...block, newText: "edited" }] });
	assert.equal(await readFile(file, "utf8"), "edited");
	await run("write", { content: "replaced" });
	assert.equal(await readFile(file, "utf8"), "replaced");
});

test("read, edit and write distinguish literal Unicode spaces from ASCII filenames", async t => {
	const { ctx } = await fixture(t, "");
	const tools = new Map<string, ToolDefinition>();
	const api = { getSettings: () => ({}), registerTool(definition: ToolDefinition) { tools.set(definition.name, definition); } } as ExtensionAPI;
	read(api);
	write(api);
	const run = (name: string, path: string, args = {}) =>
		tools.get(name)!.execute(name, { path, ...args }, undefined, undefined, ctx);
	const ascii = join(ctx.cwd, "报告 备份.txt");
	await writeFile(ascii, "ASCII");
	for (const space of ["\u3000", "\u00a0", "\u202f"]) {
		const path = "报告" + space + "备份.txt";
		const literal = join(ctx.cwd, path);
		await writeFile(literal, "literal");
		assert.equal((await run("read", path)).structuredContent, "literal");
		await tool.execute("edit", { path, edits: [{ oldText: "literal", newText: "edited" }] }, undefined, undefined, ctx);
		assert.equal(await readFile(literal, "utf8"), "edited");
		await run("write", path, { content: "replaced" });
		assert.equal(await readFile(literal, "utf8"), "replaced");
		assert.equal(await readFile(ascii, "utf8"), "ASCII");
	}

	// A pasted alias can still be read, but must never redirect an edit or a new file.
	const missing = "报告\u2009备份.txt";
	assert.equal((await run("read", missing)).structuredContent, "ASCII");
	await assert.rejects(run("read", missing, { forEdit: true }), /ENOENT/);
	await assert.rejects(tool.execute("edit", { path: missing, edits: [{ oldText: "ASCII", newText: "oops" }] }, undefined, undefined, ctx), /ENOENT/);
	await run("write", missing, { content: "new" });
	assert.equal(await readFile(join(ctx.cwd, missing), "utf8"), "new");
	assert.equal(await readFile(ascii, "utf8"), "ASCII");
});

async function readBlock(f: Awaited<ReturnType<typeof fixture>>, offset: number, limit: number) {
	let reader!: ToolDefinition;
	read({ getSettings: () => ({}), registerTool: definition => { reader = definition as ToolDefinition; } } as ExtensionAPI);
	const result = await reader.execute("read", { path: f.path, offset, limit, forEdit: true }, undefined, undefined, f.ctx);
	return result.structuredContent as Pick<Edit, "atLine" | "oldText">;
}

test("forEdit passes a clean window to edit at both EOF and the middle of the file", async t => {
	for (const eol of ["\n", "\r\n"]) {
		for (const tail of ["", "next\n"]) {
			const f = await fixture(t, "version=1" + eol + tail);
			const block = await readBlock(f, 1, 1);
			assert.deepEqual(block, { atLine: 1, oldText: "version=1" });
			await f.run([{ ...block, newText: "version=2" }]);
			assert.equal(await f.read(), "version=2" + eol + tail);
		}
	}
});

test("forEdit protects a repeated block against a change between read and edit", async t => {
	const config = (login: number) => `[download]\r\ntimeout = 30\r\n[login]\r\ntimeout = ${login}\r\nretries = 3\r\n`;
	const f = await fixture(t, config(30));
	const block = await readBlock(f, 4, 1);
	assert.deepEqual(block, { atLine: 4, oldText: "timeout = 30" });
	const replacement = { ...block, newText: block.oldText.replace("30", "60") };
	await f.run([replacement]);
	assert.equal(await f.read(), config(60));
	await writeFile(f.path, config(45));
	await assert.rejects(f.run([replacement]), /line 4.*timeout = 45/);
	assert.equal(await f.read(), config(45));
});

test("forEdit round-trips literal interior U+FEFF, blank lines and a footer-like source line", async t => {
	const before = "\uFEFFone\r\n\uFEFFlegacyApi()\r\n\n[More lines in file. Use offset=5 to continue.]\n\r\nlast";
	const f = await fixture(t, before);
	const block = await readBlock(f, 2, 4);
	await f.run([{ ...block, newText: block.oldText.replace("legacyApi", "modernApi") }]);
	assert.equal(await f.read(), before.replace("legacyApi", "modernApi"));
});

test("forEdit replaceAll preserves each line ending in a mixed 120-line range", async t => {
	const lines = Array.from({ length: 240 }, (_, i) => `legacyApi(${i})${i % 2 ? "\r\n" : "\n"}`);
	const f = await fixture(t, lines.join(""));
	const block = await readBlock(f, 80, 120);
	await f.run([{ ...block, newText: block.oldText.replaceAll("legacyApi", "modernApi") }]);
	const expected = lines.map((s, i) => i >= 79 && i < 199 ? s.replace("legacyApi", "modernApi") : s);
	assert.equal(await f.read(), expected.join(""));
});

test("edits copied from read can include the BOM on a first line or a whole file", async t => {
	let reader!: ToolDefinition;
	read({ getSettings: () => ({}), registerTool: definition => { reader = definition as ToolDefinition; } } as ExtensionAPI);
	const before = "\uFEFFfirst\r\nfirst";
	for (const wholeFile of [false, true]) for (const prefix of ["", "\uFEFF"]) {
		const f = await fixture(t, before);
		const result = await reader.execute("read", { path: f.path }, undefined, undefined, f.ctx);
		const text = result.structuredContent as string;
		assert.equal(text, before);
		const oldText = wholeFile ? text : text.split("\r\n")[0];
		await f.run([{ oldText, newText: prefix + (wholeFile ? "new\nlast" : "new") }]);
		assert.equal(await f.read(), wholeFile ? "\uFEFFnew\r\nlast" : "\uFEFFnew\r\nfirst");
	}
});

test("an interior U+FEFF stays literal in a file without a BOM", async t => {
	const f = await fixture(t, "first\n\uFEFFsecond");
	await f.run([{ oldText: "\uFEFFsecond", newText: "\uFEFFupdated" }]);
	assert.equal(await f.read(), "first\n\uFEFFupdated");
});

test("a BOM-prefixed excerpt must be unique across the header and concatenated records", async t => {
	for (const nl of ["\n", "\r\n"]) {
		const before = ["\uFEFF2,A", "1,B", "\uFEFF2,C", ""].join(nl);
		const f = await fixture(t, before);
		await assert.rejects(f.run([
			{ oldText: "1,B", newText: "1,D" },
			{ oldText: "\uFEFF2,", newText: "3," },
		]), /edits\[1\].*not unique.*atLine/);
		assert.equal(await f.read(), before);
		await f.run([
			{ atLine: 1, oldText: "\uFEFF2,A", newText: "3,A" },
			{ atLine: 3, oldText: "\uFEFF2,C", newText: "4,C" },
		]);
		assert.equal(await f.read(), ["\uFEFF3,A", "1,B", "4,C", ""].join(nl));
	}
});

test("a unique interior U+FEFF matches literally even when the file has a BOM", async t => {
	const f = await fixture(t, "\uFEFFfirst\r\nsecond\r\n\uFEFFsecond\r\nlast");
	await f.run([{ oldText: "\uFEFFsecond", newText: "\uFEFFupdated" }]);
	assert.equal(await f.read(), "\uFEFFfirst\r\nsecond\r\n\uFEFFupdated\r\nlast");
	await f.run([{ oldText: "\uFEFFupdated\nlast", newText: "updated\nlast" }]);
	assert.equal(await f.read(), "\uFEFFfirst\r\nsecond\r\nupdated\r\nlast");
});

test("through cannot extend a repeated BOM-prefixed opening back to the file header", async t => {
	const before = "\uFEFFid,name\n3,A\n\uFEFFid,name\n2,C\n9,last\n";
	const f = await observedFile(t, before);
	await f.see();
	const span = { oldText: "\uFEFFid,name", through: "2,C\n", newText: "2,D\n" };
	await assert.rejects(f.change(span), /not unique/);
	assert.equal(await f.read(), before);
	await f.change({ ...span, oldText: "\uFEFFid,name\n2,", through: "C\n" });
	assert.equal(await f.read(), "\uFEFFid,name\n3,A\n2,D\n9,last\n");
});

test("edits reject lossy encodings and binary files without changing any bytes", async t => {
	const f = await fixture(t, "");
	for (const before of [
		Buffer.concat([Buffer.from("d6d0cec4", "hex"), Buffer.from(" ASCII\r\n")]),
		Buffer.from("\uFEFFASCII 中文", "utf16le"),
		Buffer.from("ASCII\0binary"),
	]) {
		await writeFile(f.path, before);
		await assert.rejects(f.run([{ oldText: "ASCII", newText: "CHANGED" }]), /(?:UTF-8|NUL).*This call made no changes/s);
		assert.deepEqual(await readFile(f.path), before);
	}
	await writeFile(f.path, "\uFEFFASCII 中文😀 �\r\n");
	await f.run([{ oldText: "ASCII", newText: "CHANGED" }]);
	assert.equal(await f.read(), "\uFEFFCHANGED 中文😀 �\r\n");
});

test("invalid edits fail before any write, including overlapping exact occurrences and partial normalization", async t => {
	for (const [before, edits, error] of [
		["😀", [{ oldText: "\ud83d", newText: "x" }], /unpaired/],
		["😀", [{ oldText: "😀", newText: "\ude00" }], /unpaired/],
		["abc", [{ oldText: "a", newText: "A" }, { oldText: "b", newText: "B\0" }], /NUL/],
		["aaaa", [{ oldText: "aaa", newText: "x" }], /not unique/],
		["Ａ Ａ", [{ oldText: "A", newText: "x" }], /No exact match/],
		["ﬃ", [{ oldText: "fi", newText: "x" }], /No exact match/],
		["abc", [{ oldText: "abc", newText: "x" }, { oldText: "bc", newText: "y" }], /overlap/],
		["abc", [{ oldText: "a", newText: "x" }, { oldText: "missing", newText: "y" }], /No exact match/],
		["abc", [{ oldText: "", newText: "x" }], /empty/],
		["\uFEFF", [{ oldText: "\uFEFF", newText: "x" }], /empty file.*Use write instead/],
		["\uFEFFfirst\nsecond", [{ oldText: "\uFEFFsecond", newText: "x" }], /No exact match/],
		["\uFEFFfirst\n\uFEFFsecond\n\uFEFFsecond", [{ oldText: "\uFEFFsecond", newText: "x" }], /not unique/],
		["\uFEFFfirst", [{ oldText: "\uFEFF", newText: "x" }], /empty/],
	] as const) {
		const f = await fixture(t, before);
		await assert.rejects(f.run([...edits]), (failure: Error) => {
			assert.match(failure.message, error);
			assert.match(failure.message, /This call made no changes/);
			return true;
		});
		assert.equal(await f.read(), before);
	}
});

test("edit reports a completed write even if cancellation arrives at the write boundary", async t => {
	const f = await fixture(t, "before\n");
	const signal = new AbortController();
	const original = fs.writeFile;
	const write = t.mock.method(fs, "writeFile", async (...args: Parameters<typeof original>) => {
		await original(...args);
		signal.abort();
	});
	syncBuiltinESMExports();
	try {
		const result = await f.run([{ oldText: "before", newText: "after" }], signal.signal);
		assert.match((result.content[0] as { text: string }).text, /Successfully replaced/);
		assert.equal(await f.read(), "after\n");
		const noop = await f.run([{ oldText: "after", newText: "after" }]);
		assert.match((noop.content[0] as { text: string }).text, /No write needed/);
		assert.equal(write.mock.callCount(), 1);
	} finally {
		write.mock.restore();
		syncBuiltinESMExports();
	}
});

test("same-file calls share the built-in write queue and observe cancellation before writing", async t => {
	const f = await fixture(t, "a b c");
	await Promise.all([
		f.run([{ oldText: "a", newText: "A" }]),
		f.run([{ oldText: "b", newText: "B" }]),
	]);
	assert.equal(await f.read(), "A B c");
	// Invocation order is preserved in both directions with the built-in write.
	const writer = createWriteToolDefinition(f.ctx.cwd);
	await Promise.all([
		f.run([{ oldText: "A", newText: "edited" }]),
		writer.execute("write-test", { path: f.path, content: "A fresh" }, undefined, undefined, f.ctx),
	]);
	assert.equal(await f.read(), "A fresh");
	await Promise.all([
		writer.execute("write-test", { path: f.path, content: "fresh c" }, undefined, undefined, f.ctx),
		f.run([{ oldText: "fresh", newText: "updated" }]),
	]);
	assert.equal(await f.read(), "updated c");
	await assert.rejects(f.run([{ oldText: "updated", newText: "lost" }], AbortSignal.abort()), /aborted/);
	assert.equal(await f.read(), "updated c");
});

test("concurrent edits across hardlinks serialize via file identity", async t => {
	const initial = Array.from({ length: 16 }, (_, i) => `slot-${i}=old`).join("\n") + "\n";
	const f = await fixture(t, initial);
	const hardlink = join(f.ctx.cwd, "alias.txt");
	await link(f.path, hardlink);
	await Promise.all(
		Array.from({ length: 16 }, (_, i) =>
			tool.execute(
				`hardlink-${i}`,
				{ path: i % 2 === 0 ? f.path : hardlink, edits: [{ oldText: `slot-${i}=old`, newText: `slot-${i}=new` }] },
				undefined,
				undefined,
				f.ctx,
			),
		),
	);
	const expected = Array.from({ length: 16 }, (_, i) => `slot-${i}=new`).join("\n") + "\n";
	assert.equal(await f.read(), expected);
	assert.equal(await readFile(hardlink, "utf8"), expected);

	// Strict FIFO ordering across mixed hardlink aliases (A1 -> A2 -> B3, never A1 -> B3 -> A2).
	const order: string[] = [];
	let releaseA1!: () => void;
	const holdA1 = new Promise<void>(resolve => { releaseA1 = resolve; });
	const p1 = mutateFile(f.path, async () => { order.push("A1"); await holdA1; });
	const p2 = mutateFile(f.path, async () => { order.push("A2"); });
	const p3 = mutateFile(hardlink, async () => { order.push("B3"); });
	await new Promise(resolve => setTimeout(resolve, 25));
	releaseA1();
	await Promise.all([p1, p2, p3]);
	assert.deepEqual(order, ["A1", "A2", "B3"]);

	// First creation through a directory link/junction serializes with the real directory path.
	const realDir = join(f.ctx.cwd, "real-dir");
	const linkDir = join(f.ctx.cwd, "link-dir");
	await mkdir(realDir);
	await symlink(realDir, linkDir, process.platform === "win32" ? "junction" : "dir");
	const createOrder: string[] = [];
	let releaseFirst!: () => void;
	const holdFirst = new Promise<void>(resolve => { releaseFirst = resolve; });
	const c1 = mutateFile(join(linkDir, "fresh.txt"), async () => {
		createOrder.push("start-link");
		await holdFirst;
		createOrder.push("end-link");
	});
	const c2 = mutateFile(join(realDir, "fresh.txt"), async () => {
		createOrder.push("real");
	});
	await new Promise(resolve => setTimeout(resolve, 25));
	releaseFirst();
	await Promise.all([c1, c2]);
	assert.deepEqual(createOrder, ["start-link", "end-link", "real"]);
});

test("a read through the real directory waits while an alias writer creates parent directories", async t => {
	const { ctx } = await fixture(t, "");
	const alias = join(ctx.cwd, "alias");
	const real = join(ctx.cwd, "real");
	await mkdir(real);
	await symlink(real, alias, process.platform === "win32" ? "junction" : "dir");
	const path = join(alias, "nested", "new.txt");
	let markStarted!: () => void;
	const started = new Promise<void>(resolve => { markStarted = resolve; });
	let releaseWriter!: () => void;
	const finish = new Promise<void>(resolve => { releaseWriter = resolve; });
	const writer = mutateFile(path, async () => {
		await mkdir(join(alias, "nested"));
		markStarted();
		await finish;
		await writeFile(path, "complete");
	});
	await Promise.race([started, writer]);
	const reader = beginFileRead(join(real, "nested", "new.txt"));
	try {
		assert.ok(reader.ready, "reader must wait for the active writer");
		releaseWriter();
		await reader.ready;
		assert.equal(await readFile(reader.path, "utf8"), "complete");
	} finally {
		reader.release();
		releaseWriter();
		await writer;
	}
});

test("a partial write failure reports uncertain file state instead of promising no changes", async t => {
	const f = await fixture(t, "before\n");
	const original = fs.writeFile;
	const write = t.mock.method(fs, "writeFile", async (...args: Parameters<typeof original>) => {
		await original(args[0], "partial\n", args[2]);
		throw new Error("simulated disk failure");
	});
	syncBuiltinESMExports();
	try {
		await assert.rejects(f.run([{ oldText: "before", newText: "after" }]), (failure: Error) => {
			assert.match(failure.message, /Read the file to check its current contents/);
			assert.doesNotMatch(failure.message, /made no changes/);
			return true;
		});
		assert.equal(await f.read(), "partial\n");
	} finally {
		write.mock.restore();
		syncBuiltinESMExports();
	}
});

test("edit detects an external atomic save between read and write without clobbering the new file", async t => {
	const f = await fixture(t, "before\n");
	const originalOpen = fs.open;
	let openCalls = 0;
	const openMock = t.mock.method(fs, "open", async (...args: Parameters<typeof originalOpen>) => {
		openCalls++;
		if (openCalls === 2) {
			// Simulate an external editor atomically replacing the file after edit read it and before write open.
			const swap = join(f.ctx.cwd, "atomic-swap.tmp");
			await writeFile(swap, "external atomic save\n");
			await rename(swap, f.path);
		}
		return originalOpen(...args);
	});
	syncBuiltinESMExports();
	try {
		await assert.rejects(
			f.run([{ oldText: "before", newText: "stale edit" }]),
			/changed on disk while preparing the edit[\s\S]*This call made no changes\./,
		);
		assert.equal(await f.read(), "external atomic save\n");
	} finally {
		openMock.mock.restore();
		syncBuiltinESMExports();
	}
});

test("edit failure diagnostics pinpoint exact duplicate lines and closest read windows without fuzzy writes", async t => {
	let reader!: ToolDefinition;
	read({ getSettings: () => ({}), registerTool: definition => { reader = definition as ToolDefinition; } } as ExtensionAPI);
	const sample = [
		"\uFEFF// header 😀",
		"import { fs } from \"node:fs\";",
		"",
		"const TERMINAL_STATUSES = new Set([\"completed\", \"failed\", \"budget_exceeded\"]);",
		"",
		"function terminalNextStep(name: string, args: string, direct: ReadonlySet<string>, purpose = \"\"): string {",
		"\treturn `${name}:${args}:${direct.size}:${purpose}`;",
		"}",
		"",
		"export function activeWaiter(job: { waiters: { ctx?: string }[] }) {",
		"\tfor (let i = job.waiters.length - 1; i >= 0; i--) {",
		"\t\tif (job.waiters[i]!.ctx) return job.waiters[i];",
		"\t}",
		"\treturn job.waiters.at(-1);",
		"}",
		"",
		"use std::fs;",
		"use std::path::{Path, PathBuf};",
		"",
		"const dup = \"alpha\"; const dup2 = \"alpha\";",
		"const x1 = \"needle\";",
		"const x2 = \"needle\";",
		"const x3 = \"needle\";",
		"const x4 = \"needle\";",
		"const x5 = \"needle\";",
		"const x6 = \"needle\";",
		"const x7 = \"needle\";",
	].join("\r\n") + "\r\n";
	const f = await fixture(t, sample);

	// Helper: parse suggested offset/limit and verify read returns the real text on disk.
	async function assertSuggestedReadContains(errMsg: string, expectedSnippet: string) {
		const m = /use read with offset=(\d+), limit=(\d+)/.exec(errMsg);
		assert.ok(m, `expected read window hint in: ${errMsg}`);
		const res = await reader.execute("read", { path: f.path, offset: Number(m[1]), limit: Number(m[2]) }, undefined, undefined, f.ctx);
		const text = (res.content[0] as { text: string }).text;
		assert.ok(text.includes(expectedSnippet), `read window did not include ${JSON.stringify(expectedSnippet)}:\n${text}`);
	}

	// Tier 1: whitespace/indentation mismatch.
	await assert.rejects(
		f.run([{ oldText: "    return `${name}:${args}:${direct.size}:${purpose}`;", newText: "x" }]),
		(err: Error) => {
			assert.match(err.message, /Closest match at line 7 \(whitespace differs; use read with offset=4, limit=7\)\./);
			assert.match(err.message, /This call made no changes/);
			return true;
		},
	);

	// Tier 2: missing enum member on single line, missing default param, wrong body, and deleted middle line (cargo fix).
	for (const [wrongOld, expectedSnippet, expectedLineRe] of [
		[
			"const TERMINAL_STATUSES = new Set([\"completed\", \"failed\"]);",
			"budget_exceeded",
			/line 4/,
		],
		[
			"function terminalNextStep(name: string, args: string, direct: ReadonlySet<string>): string {",
			"purpose = \"\"",
			/line 6/,
		],
		[
			"export function activeWaiter(job: { waiters: { ctx?: string }[] }) {\n\tfor (let i = job.waiters.length - 1; i >= 0; i--) {\n\t\tif (!job.waiters[i].signal?.aborted) return job.waiters[i];\n\t}\n\treturn undefined;\n}",
			"job.waiters[i]!.ctx",
			/lines 10-15/,
		],
		[
			"use std::fs;\nuse std::io::Read;\nuse std::path::{Path, PathBuf};",
			"use std::path::{Path, PathBuf};",
			/lines 17-18/,
		],
	] as const) {
		let captured!: Error;
		await assert.rejects(f.run([{ oldText: wrongOld, newText: "x" }]), (err: Error) => { captured = err; return true; });
		assert.match(captured.message, /No exact match/);
		assert.match(captured.message, expectedLineRe);
		await assertSuggestedReadContains(captured.message, expectedSnippet);
	}

	// Prior valid edit that would change line counts must NOT shift line numbers reported for a failing second edit.
	await assert.rejects(
		f.run([
			{ oldText: "import { fs } from \"node:fs\";", newText: "a\nb\nc\nd\ne" },
			{ oldText: "const TERMINAL_STATUSES = new Set([\"completed\", \"failed\"]);", newText: "x" },
		]),
		(err: Error) => {
			assert.match(err.message, /edits\[1\]\.oldText.*line 4/);
			assert.match(err.message, /This call made no changes/);
			return true;
		},
	);

	// BOM-anchored miss when exact text exists on a later line reports BOM anchor reason cleanly.
	await assert.rejects(
		f.run([{ oldText: "\uFEFFuse std::fs;", newText: "x" }]),
		/Closest match at line 17 \(BOM anchors match to line 1/,
	);

	// Unrelated missing text omits any line guess.
	await assert.rejects(
		f.run([{ oldText: "completelyUnrelatedSymbolXYZ_99999()", newText: "x" }]),
		(err: Error) => {
			assert.match(err.message, /No exact match/);
			assert.doesNotMatch(err.message, /Closest match/);
			return true;
		},
	);

	// Duplicate matches report exact 1-based line numbers (same-line duplicates and >5 overflow count).
	await assert.rejects(f.run([{ oldText: "\"alpha\"", newText: "\"beta\"" }]), /matches at lines 20, 20/);
	await assert.rejects(f.run([{ oldText: "\"needle\"", newText: "\"pin\"" }]), /matches at lines 21, 22, 23, 24, 25, \.\.\.; 7 total/);

	// File contents untouched throughout.
	assert.equal(await f.read(), sample);

	// Bounded work on 25,000-line file with repeated declarations completes quickly.
	const huge = Array.from({ length: 24_999 }, (_, i) => `export const item_${i} = ${i};`).join("\n") + "\nexport function uniqueTargetFn(alpha: number, beta: number) { return alpha + beta; }\n";
	const big = await fixture(t, huge);
	const started = performance.now();
	await assert.rejects(
		big.run([{ oldText: "export function uniqueTargetFn(alpha: number) { return alpha; }", newText: "x" }]),
		/line 25000/,
	);
	assert.ok(performance.now() - started < 500, "closest-match locator should stay tightly bounded on 25k-line files");

	// R1-001/R1-005/R2-001: Single-line file with 20,000 duplicate tokens stays O(N) without quadratic overlap/newline scans.
	const oneLineCsv = Array.from({ length: 20_000 }, () => "item=val").join(",");
	const single = await fixture(t, oneLineCsv);
	const dupStart = performance.now();
	await assert.rejects(single.run([{ oldText: "item=val", newText: "item=new" }]), /matches at lines 1, 1, 1, 1, 1, \.\.\.; 1000\+ total/);
	assert.ok(performance.now() - dupStart < 250, "duplicateLineHint should be bounded on single-line files");

	// R2-002: Giant single-line file (>4KB line) skips expensive Tier 2 tokenization instead of blocking the event loop.
	const megaLine = Array.from({ length: 5_000 }, (_, i) => `key_${i}=value_${i}`).join(",");
	const mega = await fixture(t, megaLine);
	const megaStart = performance.now();
	await assert.rejects(mega.run([{ oldText: "key_0=value_0\nkey_1=value_1\nkey_2=missing", newText: "x" }]), /No exact match/);
	assert.ok(performance.now() - megaStart < 250, "Tier 2 must stay fast on oversized single-line files");

	// R2-006: CR-only files omit line-number hints so hints never conflict with LF-based read offsets.
	const crOnly = await fixture(t, "first\r  second()\rthird");
	await assert.rejects(crOnly.run([{ oldText: "\tsecond()", newText: "x" }]), (err: Error) => {
		assert.match(err.message, /No exact match/);
		assert.doesNotMatch(err.message, /Closest match/);
		return true;
	});

	// R1-008/R1-022: Trailing LF on oldText never reports an end line past EOF.
	const eofFixture = await fixture(t, "line1\n  finalLine()\n");
	await assert.rejects(
		eofFixture.run([{ oldText: "\tfinalLine()\n", newText: "\tnext()\n" }]),
		/Closest match at line 2 \(whitespace differs; use read with offset=1, limit=2\)\./,
	);

	// R1-007: Duplicate tokens inside oldText never push similarity above 1 to outrank a real near-match.
	const simFixture = await fixture(t, [
		"const foo = 1;",
		"const targetRecord = mergeValues(alpha, beta, gamma);",
	].join("\n"));
	await assert.rejects(
		simFixture.run([{ oldText: "const targetRecord = mergeValues(alpha, beta, foo, foo, foo, foo);", newText: "x" }]),
		/Closest match around line 2/,
	);
});
