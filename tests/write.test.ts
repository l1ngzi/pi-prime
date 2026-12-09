import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { constants } from "node:fs";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import write from "../src/write.ts";
import { validateWritePath, writeTextFile } from "../src/file-contract.ts";

let tool!: ToolDefinition;
await write({ registerTool: definition => { tool = definition as ToolDefinition; } } as ExtensionAPI);

test("write receipts distinguish queued creation and replacement and retain requested bytes", async t => {
	const cwd = await mkdtemp(join(tmpdir(), "pi-prime-write-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const ctx = { cwd } as ExtensionToolContext;
	const run = (path: string, content: string) => tool.execute("write-test", { path, content }, undefined, undefined, ctx);
	const [created, replaced] = await Promise.all([run("nested/file.txt", "中文\r\n"), run("nested/file.txt", "😀\n")]);
	assert.match(JSON.stringify(created.content), /Created.*UTF-8, CRLF/);
	assert.match(JSON.stringify(replaced.content), /Replaced.*UTF-8, LF/);
	assert.equal(await readFile(join(cwd, "nested/file.txt"), "utf8"), "😀\n");
	assert.doesNotMatch(JSON.stringify((await run("nested/file.txt", "again\n")).content), /CRLF/);
	for (const content of ["", "no newline"]) {
		const result = await run("nested/file.txt", content);
		assert.doesNotMatch(JSON.stringify(result.content), /\([^)]*LF[^)]*\)/);
		assert.equal(await readFile(join(cwd, "nested/file.txt"), "utf8"), content);
	}
	assert.match(JSON.stringify((await run("nested/file.txt", "one\r\ntwo\n")).content), /mixed LF\/CRLF/);
	if (process.platform === "win32") {
		for (const path of ["bad/CON", "bad/a<b>.txt", "bad/NUL.txt", "bad/trailing. "]) await assert.rejects(run(path, "x"), /Unsupported Windows file name/);
		assert.deepEqual(await readdir(cwd), ["nested"]);
	}
});

test("Windows path checks cover normal, extended, UNC hosts, pipes, device and alternate-stream names", () => {
	for (const path of [
		"C:\\file.txt",
		"C:\\dir\\CONIN$.log",
		"C:\\dir\\CONOUT$.log",
		"\\\\server\\share\\中文.txt",
		"\\\\?\\C:\\file.txt",
		"\\\\?\\UNC\\server\\share\\file.txt",
		"\\\\aux.example.test\\docs\\notes.txt",
		"\\\\?\\UNC\\aux.example.test\\docs\\notes.txt",
		"\\\\build.example.test\\docs\\notes.txt",
	]) validateWritePath(path, true);
	for (const path of [
		"C:\\CON",
		"C:\\CONIN$",
		"C:\\CONOUT$",
		"C:\\aux.txt",
		"C:\\file:stream",
		"C:\\a<b>",
		"C:\\trailing.",
		"C:\\LPT1",
		"\\\\.\\pipe\\test",
		"\\\\?\\pipe\\test",
		"\\\\?\\mailslot\\box",
		"\\\\?\\GLOBALROOT\\Device",
		"\\\\localhost\\pipe\\audit-placeholder",
		"\\\\?\\UNC\\localhost\\pipe\\audit-placeholder",
		"//localhost/pipe/audit-placeholder",
		"\\\\server\\mailslot\\box",
		"\\\\server\\IPC$\\pipe",
		"\\\\aux.example.test\\docs\\CON.txt",
	]) assert.throws(() => validateWritePath(path, true), /Unsupported Windows file name/, path);
	validateWritePath("/tmp/CON", false);
});

test("write rejects POSIX FIFOs without blocking", { skip: process.platform === "win32" }, async t => {
	const cwd = await mkdtemp(join(tmpdir(), "pi-prime-write-fifo-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const fifo = join(cwd, "blocked.fifo");
	execFileSync("mkfifo", [fifo]);
	// Run inside a bounded child process so any blocking regression fails cleanly instead of hanging CI.
	const childExecArgv = process.execArgv.filter(arg => arg !== "--test" && !arg.startsWith("--test-"));
	const probe = spawnSync(process.execPath, [
		...childExecArgv,
		"--input-type=module",
		"-e",
		`
			import assert from "node:assert/strict";
			import write from ${JSON.stringify(new URL("../src/write.ts", import.meta.url).href)};
			let tool;
			write({ registerTool: d => { tool = d; } });
			const started = performance.now();
			await assert.rejects(tool.execute("write-fifo", { path: ${JSON.stringify(fifo)}, content: "x" }, undefined, undefined, { cwd: ${JSON.stringify(cwd)} }), /special file/);
			assert.ok(performance.now() - started < 1000, "writing to an unread FIFO must reject immediately without blocking");
		`,
	], { encoding: "utf8", timeout: 12_000 });
	assert.equal(probe.signal, null, `writing to an unread FIFO timed out or was killed: ${probe.stderr}`);
	assert.equal(probe.status, 0, `FIFO write child failed: stdout=${probe.stdout}\nstderr=${probe.stderr}`);
});

test("POSIX writeTextFile validates open fd type before truncate, propagates close EIO, and scopes FIFO ENXIO to open", async t => {
	const cwd = await mkdtemp(join(tmpdir(), "pi-prime-write-posix-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
	Object.defineProperty(process, "platform", { ...originalPlatform, value: "linux" });
	t.after(() => { Object.defineProperty(process, "platform", originalPlatform); });

	// 1. Special file discovered via fstat on the opened handle (TOCTOU guard, R1-022): closes handle and skips truncate/writeFile.
	{
		let seenFlags: number | string | undefined;
		let truncated = false;
		let wrote = false;
		let closed = false;
		const openMock = t.mock.method(fs, "open", async (_path: unknown, flags?: number | string) => {
			seenFlags = flags;
			return {
				stat: async () => ({ isFIFO: () => true, isSocket: () => false, isCharacterDevice: () => false, isBlockDevice: () => false }),
				truncate: async () => { truncated = true; },
				close: async () => { closed = true; },
			} as unknown as Awaited<ReturnType<typeof fs.open>>;
		});
		const writeMock = t.mock.method(fs, "writeFile", async () => { wrote = true; });
		syncBuiltinESMExports();
		try {
			await assert.rejects(writeTextFile(join(cwd, "swapped-fifo"), "data"), /special file.*This call made no changes\./);
			assert.equal(typeof seenFlags, "number");
			assert.notEqual((seenFlags as number) & constants.O_WRONLY, 0);
			assert.notEqual((seenFlags as number) & constants.O_CREAT, 0);
			assert.equal((seenFlags as number) & constants.O_TRUNC, 0, "open must not pass O_TRUNC before fstat");
			if (constants.O_NONBLOCK !== undefined) assert.notEqual((seenFlags as number) & constants.O_NONBLOCK, 0);
			if (constants.O_NOCTTY !== undefined) assert.notEqual((seenFlags as number) & constants.O_NOCTTY, 0);
			assert.equal(truncated, false);
			assert.equal(wrote, false);
			assert.equal(closed, true);
		} finally {
			openMock.mock.restore();
			writeMock.mock.restore();
			syncBuiltinESMExports();
		}
	}

	// 1b. Existing file keeps its original bytes when fstat fails or when AbortSignal aborts during open/fstat (R2-009, R2-026).
	{
		const target = join(cwd, "preserve-before-truncate.txt");
		await fs.writeFile(target, "before");
		const origOpen = fs.open;
		const abortCtl = new AbortController();
		const openMock = t.mock.method(fs, "open", async (...args: Parameters<typeof origOpen>) => {
			const h = await origOpen(...args);
			const origStat = h.stat.bind(h);
			h.stat = (async (...sArgs: Parameters<typeof origStat>) => {
				const st = await origStat(...sArgs);
				abortCtl.abort(new Error("aborted-during-fstat"));
				return st;
			}) as typeof origStat;
			return h;
		});
		syncBuiltinESMExports();
		try {
			await assert.rejects(writeTextFile(target, "after", { signal: abortCtl.signal }), /aborted-during-fstat/);
			assert.equal(await readFile(target, "utf8"), "before", "abort before truncate must leave existing bytes untouched");
		} finally {
			openMock.mock.restore();
			syncBuiltinESMExports();
		}
	}

	// 2. ENXIO during open() maps to special-file no-changes error, whereas ENXIO during writeFile() after truncate does NOT claim no changes (R1-013).
	{
		const openMock = t.mock.method(fs, "open", async () => {
			throw Object.assign(new Error("ENXIO on open"), { code: "ENXIO" });
		});
		syncBuiltinESMExports();
		try {
			await assert.rejects(writeTextFile(join(cwd, "unread-fifo"), "data"), /special file.*This call made no changes\./);
		} finally {
			openMock.mock.restore();
			syncBuiltinESMExports();
		}

		const regularFile = join(cwd, "regular.txt");
		await fs.writeFile(regularFile, "original");
		const writeMock = t.mock.method(fs, "writeFile", async () => {
			throw Object.assign(new Error("injected write ENXIO"), { code: "ENXIO" });
		});
		syncBuiltinESMExports();
		try {
			await assert.rejects(writeTextFile(regularFile, "replacement"), (error: Error) => {
				assert.match(error.message, /Read the file to check its current contents before retrying/);
				assert.doesNotMatch(error.message, /This call made no changes/);
				return true;
			});
		} finally {
			writeMock.mock.restore();
			syncBuiltinESMExports();
		}
	}

	// 3. Delayed flush error on handle.close() propagates instead of silently reporting success (R1-005).
	{
		const realStats = await fs.stat(join(cwd, "regular.txt"));
		const openMock = t.mock.method(fs, "open", async () => ({
			stat: async () => realStats,
			truncate: async () => {},
			close: async () => { throw Object.assign(new Error("EIO: delayed flush failed"), { code: "EIO" }); },
		}) as unknown as Awaited<ReturnType<typeof fs.open>>);
		const writeMock = t.mock.method(fs, "writeFile", async () => {});
		syncBuiltinESMExports();
		try {
			await assert.rejects(writeTextFile(join(cwd, "delayed-eio.txt"), "new content"), /EIO.*Read the file to check its current contents before retrying/);
		} finally {
			openMock.mock.restore();
			writeMock.mock.restore();
			syncBuiltinESMExports();
		}
	}
});

test("write rejects NUL before creating directories or overwriting a file", async t => {
	const cwd = await mkdtemp(join(tmpdir(), "pi-prime-write-nul-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	await fs.writeFile(join(cwd, "existing.txt"), "original");
	for (const path of ["new/file.txt", "existing.txt"]) {
		await assert.rejects(tool.execute("write", { path, content: "a\0b" }, undefined, undefined, { cwd } as ExtensionToolContext), /NUL/);
	}
	assert.deepEqual(await readdir(cwd), ["existing.txt"]);
	assert.equal(await readFile(join(cwd, "existing.txt"), "utf8"), "original");
});

test("writing to a directory reports EISDIR without suggesting reading its contents", async t => {
	const cwd = await mkdtemp(join(tmpdir(), "pi-prime-write-dir-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	await assert.rejects(tool.execute("write", { path: ".", content: "x" }, undefined, undefined, { cwd } as ExtensionToolContext), (error: Error) => {
		assert.match(error.message, /EISDIR/);
		assert.doesNotMatch(error.message, /Read the file/);
		return true;
	});
});

test("first creation serializes case aliases on Windows", { skip: process.platform !== "win32" }, async t => {
	const cwd = await mkdtemp(join(tmpdir(), "pi-prime-write-alias-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const writeFile = fs.writeFile;
	let release!: () => void, entered!: () => void;
	const gate = new Promise<void>(resolve => { release = resolve; });
	const firstEntered = new Promise<void>(resolve => { entered = resolve; });
	const write = t.mock.method(fs, "writeFile", async (...args: Parameters<typeof writeFile>) => {
		if (args[1] === "first") { entered(); await gate; }
		await writeFile(...args);
	});
	syncBuiltinESMExports();
	const ctx = { cwd } as ExtensionToolContext;
	const first = tool.execute("first", { path: "New/Case.txt", content: "first" }, undefined, undefined, ctx);
	try {
		await firstEntered;
		const second = tool.execute("second", { path: "new/case.txt", content: "second" }, undefined, undefined, ctx);
		try {
			await new Promise(resolve => setTimeout(resolve, 40));
			assert.equal(write.mock.callCount(), 1);
		} finally { release(); await Promise.all([first, second]); }
		assert.equal(await readFile(join(cwd, "NEW/CASE.TXT"), "utf8"), "second");
	} finally { release(); write.mock.restore(); syncBuiltinESMExports(); }
});

test("write reports uncertain contents after a partial write and rejects malformed Unicode before changing the file", async t => {
	const cwd = await mkdtemp(join(tmpdir(), "pi-prime-write-fault-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const ctx = { cwd } as ExtensionToolContext;
	const run = (content: string) => tool.execute("write-test", { path: "file.txt", content }, undefined, undefined, ctx);
	await run("before");
	await assert.rejects(run("\ud800"), /made no changes/);
	assert.equal(await readFile(join(cwd, "file.txt"), "utf8"), "before");
	const writeFile = fs.writeFile;
	const write = t.mock.method(fs, "writeFile", async (...args: Parameters<typeof writeFile>) => {
		await writeFile(args[0], "partial", args[2]);
		throw new Error("simulated disk failure");
	});
	syncBuiltinESMExports();
	try {
		await assert.rejects(run("after"), /Read the file to check its current contents before retrying/);
		assert.equal(await readFile(join(cwd, "file.txt"), "utf8"), "partial");
	} finally { write.mock.restore(); syncBuiltinESMExports(); }
});
