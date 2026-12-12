import assert from "node:assert/strict";
import fs, { link, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Check } from "typebox/value";
import { createWriteToolDefinition, type ExtensionAPI, type ExtensionToolContext, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { mutateFile } from "../src/file-contract.ts";
import edit, { type Edit } from "../src/edit.ts";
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
		run: (edits: Edit[], signal?: AbortSignal) => tool.execute("edit-test", { path: "@sample.txt", edits }, signal, undefined, ctx),
		read: () => readFile(path, "utf8"),
	};
}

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
		assert.equal((await run("read", "@" + path)).structuredContent, "literal");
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
		["\uFEFFfirst\nsecond\n\uFEFFsecond", [{ oldText: "\uFEFFsecond", newText: "x" }], /No exact match/],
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
