import assert from "node:assert/strict";
import type { EventEmitter } from "node:events";
import { Check } from "typebox/value";
import { link, mkdtemp, open, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { createReadToolDefinition, type ExtensionAPI, type ExtensionToolContext, type ReadToolInput, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { mutateFile, validateDevicePath } from "../src/file-contract.ts";
import read, { readForDisplay } from "../src/read.ts";

let tool!: ToolDefinition;
const api = { getSettings: () => ({}), registerTool: definition => { tool = definition as ToolDefinition; } } as ExtensionAPI;
await read(api);

test("read accepts a mixed-case file URL scheme and preserves the path", async t => {
	const directory = await mkdtemp(join(tmpdir(), "pi-prime-url-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const file = join(directory, "Case #1.txt");
	await writeFile(file, "hello");
	const path = pathToFileURL(file).href.replace(/^file:/, "FiLe:");
	const result = await execute({ path }, { cwd: directory } as ExtensionToolContext);
	assert.equal(result.structuredContent, "hello");
});

test("the registered read tool guides focused, broad, and independent reads", () => {
	const guidelines = tool.promptGuidelines ?? [];
	for (const guideline of createReadToolDefinition(process.cwd()).promptGuidelines ?? []) {
		assert.ok(guidelines.includes(guideline));
	}
	const scope = guidelines.find(guideline => guideline.startsWith("Scope each file read")) ?? "";
	assert.match(scope, /read a focused offset\/limit range/);
	assert.match(scope, /read without offset\/limit \(continuing from the reported offset if truncated\)/);
	assert.match(scope, /Batch independent reads across files in the same turn/);
});

async function execute(args: ReadToolInput & { forEdit?: boolean }, ctx: ExtensionToolContext, signal?: AbortSignal) {
	return tool.execute("read-test", args, signal, undefined, ctx);
}

test("parallel reads share one file version across aliases and queue behind mutations", { timeout: 10_000 }, async t => {
	const cwd = await mkdtemp(join(tmpdir(), "pi-prime-snapshot-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const ctx = { cwd } as ExtensionToolContext;
	const path = join(cwd, "data"), alias = join(cwd, "alias");
	await writeFile(path, "short");
	await link(path, alias);
	let releaseReaders!: () => void, releaseWriter!: () => void;
	const readers = new Promise<void>(resolve => { releaseReaders = resolve; });
	const writer = new Promise<void>(resolve => { releaseWriter = resolve; });
	t.after(() => { releaseReaders(); releaseWriter(); });
	let opened = 0, bothReady!: () => void, truncated!: () => void;
	const ready = new Promise<void>(resolve => { bothReady = resolve; });
	const empty = new Promise<void>(resolve => { truncated = resolve; });
	const first = [path, alias].map(path => readForDisplay(async () => {
		if (++opened === 2) bothReady();
		await readers;
		return true;
	}, () => execute({ path }, ctx)));
	await ready;
	const after = "z".repeat(32768);
	const write = mutateFile(alias, async () => {
		await writeFile(alias, "");
		truncated();
		await writer;
		await writeFile(alias, after);
	});
	await mutateFile(join(cwd, "independent"), async () => {});
	releaseReaders();
	assert.deepEqual((await Promise.all(first)).map(r => r.structuredContent), ["short", "short"]);
	await empty;
	const plain = execute({ path }, ctx);
	const block = execute({ path: alias, forEdit: true }, ctx);
	// Independent reads remain available during the destructive part of a write.
	await execute({ path: import.meta.filename, limit: 1 }, ctx);
	releaseWriter();
	await write;
	assert.equal((await plain).structuredContent, after);
	assert.deepEqual((await block).structuredContent, { atLine: 1, oldText: after });
});

test("literal reads wait for creation before checking existence or trying a pasted alias", { timeout: 5000 }, async t => {
	const cwd = await mkdtemp(join(tmpdir(), "pi-prime-create-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const ctx = { cwd } as ExtensionToolContext;
	const pasted = "report\u00a0backup.txt";
	await writeFile(join(cwd, "report backup.txt"), "old");
	assert.equal((await execute({ path: pasted }, ctx)).structuredContent, "old");
	await assert.rejects(execute({ path: pasted, forEdit: true }, ctx), /ENOENT/);
	await assert.rejects(execute({ path: "missing", forEdit: true }, ctx, AbortSignal.abort()), { name: "AbortError" });

	let release!: () => void;
	const pending = new Promise<void>(resolve => { release = resolve; });
	t.after(release);
	const writes = ["new.txt", pasted].map(name => {
		const path = join(cwd, name);
		return mutateFile(path, async () => { await pending; await writeFile(path, "new"); });
	});
	const controller = new AbortController();
	const cancelled = execute({ path: pasted, forEdit: true }, ctx, controller.signal);
	controller.abort();
	await assert.rejects(cancelled, { name: "AbortError" });
	const reads = Promise.all([
		execute({ path: "new.txt", forEdit: true }, ctx),
		execute({ path: pasted }, ctx),
	]);
	// Allow both probes to run while neither literal file exists.
	await Promise.race([reads, execute({ path: import.meta.filename, limit: 1 }, ctx)]);
	release();
	await Promise.all(writes);
	assert.deepEqual((await reads).map(r => r.structuredContent), [{ atLine: 1, oldText: "new" }, "new"]);

	// If the literal file is deleted while forEdit waits on its lease, forEdit must reject
	// with ENOENT rather than falling back to the plain-space alias.
	let releaseDelete!: () => void;
	const deleting = new Promise<void>(resolve => { releaseDelete = resolve; });
	t.after(releaseDelete);
	const removeWrite = mutateFile(join(cwd, pasted), async () => {
		await deleting;
		await unlink(join(cwd, pasted));
	});
	const queuedForEdit = execute({ path: pasted, forEdit: true }, ctx);
	releaseDelete();
	await removeWrite;
	await assert.rejects(queuedForEdit, /ENOENT/);
	assert.equal((await execute({ path: pasted }, ctx)).structuredContent, "old");
});

test("forEdit returns only the selected source bytes, including blank lines and literal footer text", async t => {
	const cwd = await mkdtemp(join(tmpdir(), "pi-prime-read-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const ctx = { cwd } as ExtensionToolContext;
	const path = join(cwd, "source.txt");
	const raw = "\tfirst 😀\r\n\n[1 more lines in file. Use offset=5 to continue.]";
	await writeFile(path, "head\n" + raw + "\r\n" + "界".repeat(100_000));
	const args = { path, offset: 2, limit: 3 };
	const result = await execute({ ...args, forEdit: true }, ctx);
	const expected = { atLine: 2, oldText: raw };
	assert.deepEqual(result.structuredContent, expected);
	assert.deepEqual(JSON.parse((result.content[0] as { text: string }).text), expected);
	assert.ok(Check(tool.outputSchema!, expected));
	assert.ok(Check(tool.outputSchema!, "ordinary text"));
	assert.ok(Check(tool.outputSchema!, { type: "image", data: "", mimeType: "image/png", note: "" }));
	assert.equal(Check(tool.parameters, { ...args, forEdit: "true" }), false);
	assert.deepEqual(await execute({ ...args, forEdit: false }, ctx), await execute(args, ctx));

	await writeFile(path, "\uFEFFone\r\ntwo\nthree\r\n");
	assert.deepEqual((await execute({ path, forEdit: true }, ctx)).structuredContent, { atLine: 1, oldText: "\uFEFFone\r\ntwo\nthree" });
	assert.deepEqual((await execute({ path, forEdit: true, offset: 3, limit: 8 }, ctx)).structuredContent, { atLine: 3, oldText: "three" });
	await writeFile(path, "first\n\r\nlast");
	assert.deepEqual((await execute({ path, offset: 2, limit: 1, forEdit: true }, ctx)).structuredContent, { atLine: 2, oldText: "\r\n" });
	assert.deepEqual((await execute({ path, limit: 2, forEdit: true }, ctx)).structuredContent, { atLine: 1, oldText: "first\n\r\n" });
});

test("forEdit rejects truncated, empty, non-text or lossy selections instead of returning edit arguments", async t => {
	const cwd = await mkdtemp(join(tmpdir(), "pi-prime-read-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const ctx = { cwd } as ExtensionToolContext;
	const path = join(cwd, "data");
	for (const [input, reason] of [
		["", /empty/i],
		["\uFEFF", /empty/i],
		["line\n".repeat(2001), /truncat|limit/i],
		["x".repeat(50 * 1024 + 1), /truncat|limit/i],
		["first\n" + "x".repeat(50 * 1024), /truncat|limit/i],
		[Buffer.from([0x61, 0xff]), /UTF-8/],
		[Buffer.from("\uFEFFabc", "utf16le"), /UTF-16/],
		["abc\0def", /NUL/],
		[Buffer.from("474946383961", "hex"), /image/i],
	] as const) {
		await writeFile(path, input);
		await assert.rejects(execute({ path, forEdit: true }, ctx), reason);
	}
	const exact = "x".repeat(50 * 1024);
	await writeFile(path, exact + "\nnext");
	assert.deepEqual((await execute({ path, limit: 1, forEdit: true }, ctx)).structuredContent, { atLine: 1, oldText: exact });
	await assert.rejects(execute({ path, offset: 3, forEdit: true }, ctx), /beyond end/);
});

test("read validates only visible text and preserves binary images", async t => {
	const cwd = await mkdtemp(join(tmpdir(), "pi-prime-visible-read-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	t.mock.method(api, "getSettings", () => ({ images: { autoResize: false } }));
	const run = (args: ReadToolInput) => execute(args, { cwd } as ExtensionToolContext);
	const path = join(cwd, "data");
	for (const bom of ["fffe", "feff"]) {
		await writeFile(path, Buffer.from(bom + "0061", "hex"));
		await assert.rejects(run({ path }), /UTF-16/);
	}
	await writeFile(path, Buffer.from([0x61, 10, 0xff, 10, 0, 10]));
	assert.doesNotMatch((await run({ path, limit: 1 })).structuredContent as string, /Encoding notice|�/);
	assert.match((await run({ path, offset: 2, limit: 1 })).structuredContent as string, /^�.*Encoding notice/s);
	await assert.rejects(run({ path, offset: 3, limit: 1 }), /NUL/);
	const png = "iVBORw0KGgoAAAANSUhEUgAAEAAAAAABCAAAAAB7SjSgAAAAGklEQVR4nO3BAQ0AAADCoPdPbQ8HFAAAAHBvEAEAAWmM9GMAAAAASUVORK5CYII=";
	await writeFile(path, Buffer.from(png, "base64"));
	assert.equal((await run({ path })).content.find(part => part.type === "image")?.data, png);
});

test("read pagination preserves notice-like source lines and supports early windows", async t => {
	const cwd = await mkdtemp(join(tmpdir(), "pi-prime-read-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const ctx = { cwd } as ExtensionToolContext;
	const fakeFooter = "[Showing lines 100-101 of 999. Use offset=102 to continue.]";
	await writeFile(join(cwd, "text.txt"), fakeFooter + "\n" + "正文\n".repeat(2400));
	const full = await execute({ path: "text.txt" }, ctx);
	const text = full.structuredContent as string;
	assert.equal(text.split("\n")[0], fakeFooter);
	assert.match(text, /\[Showing lines 1-2000 of 2401\. Use offset=2001 to continue\.\]$/);
	await writeFile(join(cwd, "large.txt"), fakeFooter + "\nsecond\n" + "界".repeat(100_000));
	const window = await execute({ path: "large.txt", limit: 2 }, ctx);
	assert.equal(window.structuredContent, fakeFooter + "\nsecond\n\n[More lines in file. Use offset=3 to continue.]");
	const exactPage = "a".repeat(50 * 1024);
	await writeFile(join(cwd, "exact.txt"), exactPage + "\nlast");
	assert.equal((await execute({ path: "exact.txt", limit: 1 }, ctx)).structuredContent, exactPage + "\n\n[1 more lines in file. Use offset=2 to continue.]");
	assert.equal((await execute({ path: "exact.txt", offset: 2, limit: 1 }, ctx)).structuredContent, "last");
});

test("long lines give a shell-independent paging hint", async t => {
	const cwd = await mkdtemp(join(tmpdir(), "pi-prime-read-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	await writeFile(join(cwd, "@长行.txt"), "first\n" + "😀中a".repeat(18_000) + "\nlast");
	const result = await execute({ path: "@长行.txt", offset: 2, limit: 1 }, { cwd } as ExtensionToolContext);
	assert.match(result.structuredContent as string, /Line 2.*limit.*exec_command.*range/);
	assert.doesNotMatch(result.structuredContent as string, /node -e|sed -n/);
});

test("cancelling during file open closes the handle without reading after abort", { timeout: 5000 }, async t => {
	const path = import.meta.filename;
	const file = await open(path);
	const proto = Object.getPrototypeOf(file);
	const { stat } = file;
	await file.close();

	const controller = new AbortController();
	let closed!: Promise<void>;
	t.mock.method(proto, "stat", function (this: typeof file & EventEmitter, ...args: unknown[]) {
		closed = new Promise(resolve => this.once("close", resolve));
		controller.abort();
		return Reflect.apply(stat, this, args);
	});
	const reads = t.mock.method(proto, "read");
	await assert.rejects(execute({ path }, { cwd: import.meta.dirname } as ExtensionToolContext, controller.signal), /aborted/i);
	await closed;
	assert.equal(reads.mock.callCount(), 0);
});

test("read aborts before stream creation without an uncaught AbortError", async t => {
	const path = import.meta.filename;
	const handle = await open(path);
	const { createReadStream } = handle;
	await handle.close();
	const controller = new AbortController();
	let closed!: Promise<void>;
	t.mock.method(Object.getPrototypeOf(handle), "createReadStream", function (this: typeof handle, ...args: Parameters<typeof createReadStream>) {
		controller.abort();
		const stream = createReadStream.apply(this, args);
		closed = new Promise(resolve => stream.once("close", resolve));
		return stream;
	});
	await assert.rejects(execute({ path }, { cwd: import.meta.dirname } as ExtensionToolContext, controller.signal), /Operation aborted/);
	await closed; // Pi rejects before the file stream closes.
});

test("ordinary text, line paging and images retain native read results", async t => {
	const directory = await mkdtemp(join(tmpdir(), "pi-prime-read-"));
	t.after(() => {
		assert.ok(directory.startsWith(join(tmpdir(), "pi-prime-read-")));
		return rm(directory, { recursive: true, force: true });
	});
	const ctx = { cwd: directory, model: { id: "text-only", input: ["text"] } } as ExtensionToolContext;
	const builtin = createReadToolDefinition(directory);
	await writeFile(join(directory, "text.txt"), "first\r\nsecond\r\nthird\n");
	await writeFile(join(directory, "image.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMQMgkDAAD4AJ3MaiF4AAAAAElFTkSuQmCC", "base64"));
	for (const args of [{ path: "text.txt" }, { path: "image.png" }]) {
		const result = await execute(args, ctx);
		assert.deepEqual(result, await builtin.execute("read-native", args, undefined, undefined, ctx));
		if (args.path === "image.png") assert.ok(result.content.some(part => part.type === "image"));
	}
	// A valid 4096-pixel-wide grayscale PNG exceeds Pi's default resizing threshold.
	const wide = "iVBORw0KGgoAAAANSUhEUgAAEAAAAAABCAAAAAB7SjSgAAAAGklEQVR4nO3BAQ0AAADCoPdPbQ8HFAAAAHBvEAEAAWmM9GMAAAAASUVORK5CYII=";
	await writeFile(join(directory, "wide.png"), Buffer.from(wide, "base64"));
	t.mock.method(api, "getSettings", () => ({ images: { autoResize: false } }));
	const image = await execute({ path: "wide.png" }, ctx);
	assert.equal(image.content.find(part => part.type === "image")?.data, wide);
	assert.deepEqual(image.details, { imageUnsupportedByModel: "text-only" });
	const aborted = AbortSignal.abort();
	await assert.rejects(execute({ path: "text.txt" }, ctx, aborted), /aborted/i);
	await assert.rejects(execute({ path: "missing.txt" }, ctx), /ENOENT/);
});

test("an undecodable PNG below the encoded byte limit reports a decode failure", async t => {
	const cwd = await mkdtemp(join(tmpdir(), "pi-prime-read-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const path = join(cwd, "truncated.png");
	// PNG signature and IHDR dimensions, without the rest of IHDR or any pixel data.
	await writeFile(path, Buffer.from("89504e470d0a1a0a0000000d494844520000000100000001", "hex"));
	for (const maxBytes of [undefined, 33, 32]) {
		const model = { input: ["image"], inputLimits: maxBytes === undefined ? undefined : { images: { resize: { maxBytes } } } };
		const result = await execute({ path }, { cwd, model } as ExtensionToolContext);
		const message = maxBytes === 32 ? "[Image omitted: could not be resized below the inline image size limit.]"
			: "[Image omitted: file could not be decoded or processed as a valid image.]";
		const text = `Read image file ${path} [image/png]\n${message}`;
		assert.deepEqual(result.content, [{ type: "text", text }]);
		assert.equal(result.structuredContent, text);
	}
	// Pi 1.11+ preserves leading @ and literal Unicode spaces without path rewriting.
	const pixel = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMQMgkDAAD4AJ3MaiF4AAAAAElFTkSuQmCC", "base64");
	for (const name of ["@icon.png", "会議\u3000メモ.png"]) {
		await writeFile(join(cwd, name), pixel);
		const img = await execute({ path: name }, { cwd, model: { input: ["image"] } } as ExtensionToolContext);
		assert.equal((img.content[0] as { text: string }).text, `Read image file ${name} [image/png]`);
	}
});

test("read reports lossy UTF-8 only in returned lines and keeps binary output concise", async t => {
	const directory = await mkdtemp(join(tmpdir(), "pi-prime-read-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const ctx = { cwd: directory } as ExtensionToolContext;
	for (const bytes of [Buffer.from("fffe6100", "hex"), Buffer.from("a\0b")]) {
		await writeFile(join(directory, "bad.txt"), bytes);
		await assert.rejects(execute({ path: "bad.txt", limit: 1 }, ctx), /UTF-16|NUL/);
	}
	await writeFile(join(directory, "bad.txt"), Buffer.from("\uFEFFtext", "utf16le"));
	await assert.rejects(execute({ path: "bad.txt" }, ctx), /is UTF-16 text/);
	await writeFile(join(directory, "good.txt"), "a".repeat(65535) + "😀\n中文\n");
	assert.equal((await execute({ path: "good.txt", offset: 2 }, ctx)).structuredContent, "中文\n");
	await writeFile(join(directory, "good.txt"), "valid replacement character: �\n");
	assert.equal((await execute({ path: "good.txt" }, ctx)).structuredContent, "valid replacement character: �\n");
	await writeFile(join(directory, "mixed.txt"), Buffer.concat([
		Buffer.from("first\nsecond\n" + "ascii\n".repeat(24000)), Buffer.from("d6d0cec4", "hex"), Buffer.from(" ASCII\nlast\n"),
	]));
	const first = (await execute({ path: "mixed.txt", limit: 2 }, ctx)).structuredContent as string;
	assert.match(first, /^first\nsecond\n/);
	assert.doesNotMatch(first, /Encoding notice|�/);
	const bad = (await execute({ path: "mixed.txt", offset: 24003, limit: 1 }, ctx)).structuredContent as string;
	assert.match(bad, /�.* ASCII/);
	assert.match(bad, /Encoding notice: Invalid UTF-8 bytes in these lines/);
	assert.equal((await execute({ path: "mixed.txt", offset: 24004 }, ctx)).structuredContent, "last\n");
	const truncated = (await execute({ path: "mixed.txt" }, ctx)).structuredContent as string;
	assert.doesNotMatch(truncated, /Encoding notice|�/);
	await writeFile(join(directory, "boundary.txt"), Buffer.concat([Buffer.alloc(65534, 65), Buffer.from("\n"), Buffer.from([0xe4, 0xb8])]));
	assert.match((await execute({ path: "boundary.txt", offset: 2 }, ctx)).structuredContent as string, /^�\n\n\[Encoding notice:/);
	await writeFile(join(directory, "binary-tail.txt"), "first\nsecond\n\0binary");
	assert.doesNotMatch((await execute({ path: "binary-tail.txt", limit: 2 }, ctx)).structuredContent as string, /binary|NUL/);
});

test("read distinguishes empty files, validates paging and counts a final newline consistently", async t => {
	const directory = await mkdtemp(join(tmpdir(), "pi-prime-read-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const ctx = { cwd: directory } as ExtensionToolContext;
	await writeFile(join(directory, "text.txt"), "first\r\nsecond\r\nthird\n");
	assert.equal((await execute({ path: "text.txt", offset: 2, limit: 1 }, ctx)).structuredContent, "second\n\n[1 more lines in file. Use offset=3 to continue.]");
	assert.equal((await execute({ path: "text.txt", offset: 3, limit: 1 }, ctx)).structuredContent, "third");
	await assert.rejects(execute({ path: "text.txt", offset: 4 }, ctx), /3 lines total/);
	await writeFile(join(directory, "many.txt"), "line\n".repeat(3000));
	assert.match((await execute({ path: "many.txt" }, ctx)).structuredContent as string, /\[Showing lines 1-2000 of 3000\./);
	await writeFile(join(directory, "many.txt"), "line\r\n".repeat(3000));
	assert.match((await execute({ path: "many.txt" }, ctx)).structuredContent as string, /line\r\nline\n\n\[Showing lines 1-2000 of 3000\./);
	for (const args of [{ offset: -5 }, { offset: 0 }, { offset: 1.5 }, { limit: 0 }, { limit: -1 }, { limit: 2.5 }]) {
		assert.equal(Check(tool.parameters, { path: "text.txt", ...args }), false);
		await assert.rejects(execute({ path: "text.txt", ...args }, ctx), /integer >= 1/);
	}
	await writeFile(join(directory, "empty.txt"), "");
	const empty = await execute({ path: "empty.txt" }, ctx);
	assert.equal(empty.structuredContent, "");
	assert.deepEqual(empty.content, [{ type: "text", text: "[Empty file: 0 bytes]" }]);
	await writeFile(join(directory, "dots.txt"), "...");
	assert.equal((await execute({ path: "dots.txt" }, ctx)).structuredContent, "...");
});

test("read rejects Windows device paths, UNC pipes and POSIX FIFOs without blocking while preserving UNC hosts and regular symlinks", async t => {
	for (const path of [
		"\\\\.\\pipe\\test",
		"\\\\?\\pipe\\test",
		"\\\\?\\mailslot\\box",
		"\\\\?\\GLOBALROOT\\Device\\Harddisk0",
		"\\\\?\\Device\\Harddisk0",
		"\\\\localhost\\pipe\\audit-placeholder",
		"\\\\?\\UNC\\localhost\\pipe\\audit-placeholder",
		"//localhost/pipe/audit-placeholder",
		"\\\\server\\mailslot\\box",
		"\\\\server\\IPC$\\pipe",
		"\\\\aux.example.test\\docs\\CON.txt",
		"C:\\CON",
		"C:\\dir\\CONIN$",
		"C:\\dir\\CONOUT$",
		"C:\\NUL.txt",
	]) {
		assert.throws(() => validateDevicePath(path, true), /Unsupported Windows device path/, path);
	}
	for (const path of [
		"C:\\normal\\file.txt",
		"C:\\dir\\CONIN$.log",
		"C:\\dir\\CONOUT$.log",
		"\\\\?\\C:\\long\\file.txt",
		"\\\\?\\UNC\\server\\share\\file.txt",
		"\\\\files.example.test\\public\\notes.txt",
		"\\\\aux.example.test\\docs\\notes.txt",
		"\\\\?\\UNC\\aux.example.test\\docs\\notes.txt",
	]) {
		validateDevicePath(path, true);
	}
	const directory = await mkdtemp(join(tmpdir(), "pi-prime-special-read-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const ctx = { cwd: directory } as ExtensionToolContext;
	await writeFile(join(directory, "target.txt"), "hello-link\n");
	if (process.platform === "win32") {
		await assert.rejects(execute({ path: "\\\\.\\pipe\\pi-prime-nonexistent" }, ctx), /Unsupported Windows device path/);
		await assert.rejects(execute({ path: "\\\\localhost\\pipe\\pi-prime-nonexistent" }, ctx), /Unsupported Windows device path/);
		await assert.rejects(execute({ path: "CON" }, ctx), /Unsupported Windows device path/);
		return;
	}
	await symlink(join(directory, "target.txt"), join(directory, "link.txt"));
	assert.equal((await execute({ path: "link.txt" }, ctx)).structuredContent, "hello-link\n");
	const fifo = join(directory, "blocked.fifo");
	execFileSync("mkfifo", [fifo]);
	// Execute FIFO read inside a bounded child process so any blocking regression fails promptly instead of hanging CI.
	const childExecArgv = process.execArgv.filter(arg => arg !== "--test" && !arg.startsWith("--test-"));
	const probe = spawnSync(process.execPath, [
		...childExecArgv,
		"--input-type=module",
		"-e",
		`
			import assert from "node:assert/strict";
			import read from ${JSON.stringify(new URL("../src/read.ts", import.meta.url).href)};
			let tool;
			read({ getSettings: () => ({}), registerTool: d => { tool = d; } });
			const started = performance.now();
			await assert.rejects(tool.execute("fifo-read", { path: ${JSON.stringify(fifo)} }, undefined, undefined, { cwd: ${JSON.stringify(directory)} }), /special file/);
			assert.ok(performance.now() - started < 1000, "reading an unwritten FIFO must reject immediately without blocking");
		`,
	], { encoding: "utf8", timeout: 12_000 });
	assert.equal(probe.signal, null, `reading an unwritten FIFO timed out or was killed: ${probe.stderr}`);
	assert.equal(probe.status, 0, `FIFO read child failed: stdout=${probe.stdout}\nstderr=${probe.stderr}`);
});

test("read walks PNG chunks past the 4100-byte sniff window so APNG with large metadata is not treated as static PNG", async t => {
	const directory = await mkdtemp(join(tmpdir(), "pi-prime-apng-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	t.mock.method(api, "getSettings", () => ({ images: { autoResize: false } }));
	const ctx = { cwd: directory, model: { id: "vision", input: ["text", "image"] } } as ExtensionToolContext;
	const basePng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMQMgkDAAD4AJ3MaiF4AAAAAElFTkSuQmCC", "base64");
	const pngChunk = (type: string, data: Buffer) => {
		const len = Buffer.alloc(4);
		len.writeUInt32BE(data.length, 0);
		return Buffer.concat([len, Buffer.from(type, "ascii"), data, Buffer.alloc(4)]);
	};
	const largeMeta = pngChunk("iTXt", Buffer.alloc(5120, 0x61));
	const actl = pngChunk("acTL", Buffer.from([0, 0, 0, 2, 0, 0, 0, 0]));
	const staticWithMeta = Buffer.concat([basePng.subarray(0, 33), largeMeta, basePng.subarray(33)]);
	const apngWithMeta = Buffer.concat([basePng.subarray(0, 33), largeMeta, actl, basePng.subarray(33)]);
	await writeFile(join(directory, "static-meta.png"), staticWithMeta);
	await writeFile(join(directory, "apng-meta.png"), apngWithMeta);

	const staticResult = await execute({ path: "static-meta.png" }, ctx);
	assert.equal(staticResult.content.find(part => part.type === "image")?.mimeType, "image/png");
	await assert.rejects(execute({ path: "apng-meta.png" }, ctx), /NUL/);

	// R2-019/R2-020: APNG with >1024 small tEXt chunks before acTL must still be recognized as animated (not static image/png).
	const tinyText = pngChunk("tEXt", Buffer.from("k\0v"));
	const manyTexts = Buffer.concat(Array.from({ length: 1030 }, () => tinyText));
	const apngManyChunks = Buffer.concat([basePng.subarray(0, 33), manyTexts, actl, basePng.subarray(33)]);
	await writeFile(join(directory, "apng-many-chunks.png"), apngManyChunks);
	await assert.rejects(execute({ path: "apng-many-chunks.png" }, ctx), /NUL/);
});

test("read displays line ranges and EOF on windowed model output while keeping structuredContent clean", async t => {
	const cwd = await mkdtemp(join(tmpdir(), "pi-prime-read-range-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const ctx = { cwd } as ExtensionToolContext;

	// Windowed reads on a CRLF file with BOM and no trailing newline.
	await writeFile(join(cwd, "win.txt"), "\uFEFFline1\r\nline2\r\nline3");
	const full = await execute({ path: "win.txt" }, ctx);
	assert.equal((full.content[0] as { text: string }).text, "\uFEFFline1\r\nline2\r\nline3");
	assert.equal(full.structuredContent, "\uFEFFline1\r\nline2\r\nline3");

	const sliceMid = await execute({ path: "win.txt", offset: 1, limit: 2 }, ctx);
	assert.equal(sliceMid.structuredContent, "\uFEFFline1\r\nline2\n\n[1 more lines in file. Use offset=3 to continue.]");
	assert.equal((sliceMid.content[0] as { text: string }).text, "\uFEFFline1\r\nline2\n\n[Showing lines 1-2 of 3 (1 more). Use offset=3 to continue.]");

	const sliceEof = await execute({ path: "win.txt", offset: 3, limit: 5 }, ctx);
	assert.equal(sliceEof.structuredContent, "line3");
	assert.equal((sliceEof.content[0] as { text: string }).text, "line3\n\n[Showing lines 3-3 of 3 (end of file).]");

	const offsetOnly = await execute({ path: "win.txt", offset: 2 }, ctx);
	assert.equal(offsetOnly.structuredContent, "line2\r\nline3");
	assert.equal((offsetOnly.content[0] as { text: string }).text, "line2\r\nline3\n\n[Showing lines 2-3 of 3 (end of file).]");

	// Large file early window does not scan to EOF, yet reports the shown range in display text.
	await writeFile(join(cwd, "huge.txt"), "one\ntwo\n" + "界".repeat(100_000));
	const hugeWin = await execute({ path: "huge.txt", offset: 1, limit: 2 }, ctx);
	assert.equal(hugeWin.structuredContent, "one\ntwo\n\n[More lines in file. Use offset=3 to continue.]");
	assert.equal((hugeWin.content[0] as { text: string }).text, "one\ntwo\n\n[Showing lines 1-2. More lines in file. Use offset=3 to continue.]");
});
