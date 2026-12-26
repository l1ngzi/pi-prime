import { AsyncLocalStorage } from "node:async_hooks";
import { constants, realpathSync, statSync, type BigIntStats, type Stats } from "node:fs";
import { open, writeFile, type FileHandle } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";

// Pi recognizes only lowercase file://. Keep read, mutations and review checks on the same path.
export function normalizeFileUrlScheme(input: string): string {
	return input.replace(/^file:\/\//i, "file://");
}

/** Paths accepted by Pi file tools, including literal @ names and Windows shell drive paths. */
export function resolveFilePath(input: string, cwd: string): string {
	// Unicode spaces are valid filename characters. Only reads may try a pasted alias.
	let path = normalizeFileUrlScheme(input);
	if (process.platform === "win32" && !path.includes("\\")) {
		path = path.replace(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/|$)/i, "$1:/");
	}
	if (path === "~") return homedir();
	if (path.startsWith("~/") || (process.platform === "win32" && path.startsWith("~\\"))) path = join(homedir(), path.slice(2));
	return resolve(cwd, path.startsWith("file://") ? fileURLToPath(path) : path);
}

const mutations = new Map<string, Promise<void>>();
const readers = new Map<string, Set<Promise<void>>>();
const foldCase = process.platform === "win32" || process.platform === "darwin";

function normalizeKeySegment(text: string): string {
	const slashes = process.platform === "win32" ? text.replaceAll("\\", "/") : text;
	return foldCase ? slashes.toUpperCase() : slashes;
}

function statSyncOrMissing(path: string): BigIntStats | undefined {
	try {
		return statSync(path, { bigint: true });
	} catch (error) {
		const code = (error as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT" || code === "ENOTDIR") return undefined;
		throw error;
	}
}

function resolveLockKeysSync(path: string): string[] {
	const keys = new Set<string>([`path:${normalizeKeySegment(path)}`]);
	// Anchor on the nearest existing ancestor's (dev, ino) plus normalized relative segments so
	// directory symlinks (link/new.txt vs real/new.txt), Windows/macOS case aliases, and
	// first-creation -> immediate-edit transitions share one lock key.
	let probe = dirname(path);
	const tail = [basename(path)];
	while (true) {
		const anc = statSyncOrMissing(probe);
		if (anc?.isDirectory()) {
			tail.reverse();
			// mkdir changes the nearest ancestor's inode, but aliases still resolve to the same destination.
			keys.add(`path:${normalizeKeySegment(join(realpathSync.native(probe), ...tail))}`);
			if (anc.ino !== 0n) keys.add(`create:${anc.dev}:${anc.ino}:${normalizeKeySegment(tail.join("/"))}`);
			break;
		}
		const parent = dirname(probe);
		if (parent === probe) break;
		tail.push(basename(probe));
		probe = parent;
	}
	const info = statSyncOrMissing(path);
	if (info && info.ino !== 0n) {
		keys.add(`ino:${info.dev}:${info.ino}`);
	}
	return [...keys];
}

// Reserve a shared slot before waiting. Concurrent readers never wait for
// one another, and a writer fences off later readers on every alias.
export function beginFileRead(path: string) {
	const keys = resolveLockKeysSync(path);
	const previous = new Set<Promise<void>>();
	let finish!: () => void;
	const done = new Promise<void>(resolve => { finish = resolve; });
	for (const key of keys) {
		const writer = mutations.get(key);
		if (writer) previous.add(writer);
		let group = readers.get(key);
		if (!group) readers.set(key, group = new Set());
		group.add(done);
	}
	return {
		path,
		ready: previous.size ? Promise.all(previous) : undefined,
		release() {
			for (const key of keys) {
				const group = readers.get(key);
				if (group?.delete(done) && !group.size) readers.delete(key);
			}
			finish();
		},
	};
}

export function mutateFile<T>(path: string, operation: () => Promise<T>): Promise<T> {
	// Resolve all lock keys synchronously at invocation time and register on both `mutations`
	// and Pi's `withFileMutationQueue`. Every wait edge goes strictly backward in call order,
	// guaranteeing deadlock freedom and strict FIFO ordering across paths, symlinks, and hardlinks.
	let keys: string[];
	try {
		keys = resolveLockKeysSync(path);
	} catch (error) {
		return Promise.reject(error);
	}
	const predecessors = new Set<Promise<void>>();
	for (const key of keys) {
		const prev = mutations.get(key);
		if (prev) predecessors.add(prev);
		for (const reader of readers.get(key) ?? []) predecessors.add(reader);
	}
	const result = withFileMutationQueue(path, async () => {
		if (predecessors.size) await Promise.all(predecessors);
		return operation();
	});
	const settled = result.then(() => {}, () => {});
	for (const key of keys) mutations.set(key, settled);
	void settled.then(() => {
		for (const key of keys) {
			if (mutations.get(key) === settled) mutations.delete(key);
		}
	});
	return result;
}

export type FileMutationOutcome = { path: string; changed: boolean };

export function validateWriteText(text: string): void {
	if (text.includes("\0")) throw new Error("Supply text without NUL bytes. This call made no changes.");
	if (/[\uD800-\uDFFF]/u.test(text)) throw new Error("Supply well-formed text with no unpaired UTF-16 surrogates. This call made no changes.");
}

const WINDOWS_RESERVED_DEVICE = /^(?:(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)|(?:conin\$|conout\$)$)/i;
const WINDOWS_PIPE_SHARE = /^(?:pipe|mailslot|ipc\$)$/i;
const SPECIAL_FILE_MESSAGE = (path: string, action: "read" | "edit" | "write") =>
	`${path} is a special file (FIFO, socket, or device) and cannot be ${action === "read" ? "read" : action === "edit" ? "edited" : "written"} directly. Use exec_command if intentional.`;

function isSpecialFile(stats: Stats | BigIntStats): boolean {
	return stats.isFIFO() || stats.isSocket() || stats.isCharacterDevice() || stats.isBlockDevice();
}

export function assertRegularStats(stats: Stats | BigIntStats, path: string, action: "read" | "edit" | "write"): void {
	if (isSpecialFile(stats)) {
		throw new Error(SPECIAL_FILE_MESSAGE(path, action));
	}
}

type ParsedWindowsPath =
	| { device: true }
	| { device: false; fileParts: string[]; hostParts: string[] };

function parseUncParts(tail: string): ParsedWindowsPath {
	const parts = tail.split("\\").filter(Boolean);
	const [server, share, ...rest] = parts;
	if (!server || server === "." || server === "?" || (share && WINDOWS_PIPE_SHARE.test(share))) {
		return { device: true };
	}
	return { device: false, hostParts: share ? [server, share] : [server], fileParts: rest };
}

function parseLocalParts(tail: string): ParsedWindowsPath {
	const parts = tail.split("\\").filter(Boolean);
	const fileParts = parts.length > 0 && /^[a-z]:$/i.test(parts[0]!) ? parts.slice(1) : parts;
	return { device: false, hostParts: [], fileParts };
}

/** Parse Win32 device namespaces, standard/extended UNC roots, and file path components separately. */
function parseWindowsPath(path: string): ParsedWindowsPath {
	const slash = path.replaceAll("/", "\\");
	// Win32 device namespaces: \\.\..., \\?\pipe\..., \\?\mailslot\..., \\?\GLOBALROOT\..., \\?\Device\...
	if (/^\\\\\.(?:\\|$)/i.test(slash) || /^\\\\\?\\(?:pipe|mailslot|globalroot|device)(?:\\|$)/i.test(slash)) {
		return { device: true };
	}
	if (/^\\\\\?\\UNC\\/i.test(slash)) return parseUncParts(slash.slice(8));
	if (/^\\\\\?\\/i.test(slash)) return parseLocalParts(slash.slice(4));
	if (/^\\\\[^\\]/.test(slash)) return parseUncParts(slash.slice(2));
	return parseLocalParts(slash);
}

/** Reject Windows device namespaces, UNC named pipes, and reserved DOS device names before opening any file. */
export function validateDevicePath(path: string, windows = process.platform === "win32"): void {
	if (!windows) return;
	const parsed = parseWindowsPath(path);
	if (parsed.device || parsed.fileParts.some(part => WINDOWS_RESERVED_DEVICE.test(part))) {
		throw new Error(`Unsupported Windows device path ${JSON.stringify(path)}.`);
	}
}

/** Both callers validate the path before joining the queue. Check type and identity on the same fd. */
export async function openRegularForRead(path: string, action: "read" | "edit") {
	const flags = process.platform === "win32"
		? constants.O_RDONLY
		: constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOCTTY ?? 0);
	const handle = await open(path, flags);
	try {
		const stats = await handle.stat({ bigint: true });
		assertRegularStats(stats, path, action);
		if (stats.isDirectory()) {
			const error = Object.assign(new Error(`EISDIR: illegal operation on a directory, read '${path}'`), { code: "EISDIR" });
			throw error;
		}
		// The same handle identifies a file across drive spellings and directory links.
		const fileKey = stats.ino === 0n ? path : `ino:${stats.dev}:${stats.ino}`;
		return { handle, stats, fileKey };
	} catch (error) {
		await handle.close().catch(() => {});
		throw error;
	}
}

// Observe only the current nested tool call. Hash the bytes we wrote, never a
// later read that might already include someone else's changes.
export const onFileWritten = new AsyncLocalStorage<(path: string, text: string) => void>();

export async function writeTextFile(
	path: string,
	content: string,
	options?: { signal?: AbortSignal; expectedIdentity?: BigIntStats },
): Promise<void> {
	const signal = options?.signal;
	const expected = options?.expectedIdentity;
	signal?.throwIfAborted();
	if (process.platform === "win32" && !expected) {
		try {
			await writeFile(path, content, "utf8");
			onFileWritten.getStore()?.(path, content);
			return;
		} catch (error) {
			const hint = (error as NodeJS.ErrnoException)?.code === "EISDIR" ? "" : " Read the file to check its current contents before retrying.";
			throw new Error(`Could not finish writing ${path}: ${error instanceof Error ? error.message : String(error)}.${hint}`, { cause: error });
		}
	}
	let handle: FileHandle | undefined;
	let mutated = false;
	try {
		let flags = constants.O_WRONLY;
		if (process.platform !== "win32") {
			if (!expected) flags |= constants.O_CREAT;
			flags |= (constants.O_NONBLOCK ?? 0) | (constants.O_NOCTTY ?? 0);
		}
		try {
			handle = await open(path, flags, 0o666);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException)?.code;
			if (process.platform !== "win32" && code === "ENXIO") {
				throw new Error(`${SPECIAL_FILE_MESSAGE(path, "write")} This call made no changes.`, { cause: error });
			}
			if (expected && code === "ENOENT") {
				throw new Error(`${path} changed on disk while preparing the edit (file no longer exists). Read the file again and retry. This call made no changes.`, { cause: error });
			}
			throw error;
		}
		const stats = await handle.stat({ bigint: true });
		if (isSpecialFile(stats)) {
			throw new Error(`${SPECIAL_FILE_MESSAGE(path, "write")} This call made no changes.`);
		}
		if (expected) {
			const inodeChanged = expected.ino !== 0n && stats.ino !== 0n && (stats.dev !== expected.dev || stats.ino !== expected.ino);
			if (inodeChanged || stats.size !== expected.size || stats.mtimeNs !== expected.mtimeNs) {
				throw new Error(`${path} changed on disk while preparing the edit. Read the file again and retry. This call made no changes.`);
			}
		}
		signal?.throwIfAborted();
		mutated = true;
		await handle.truncate(0);
		await writeFile(handle, content, "utf8");
		const toClose = handle;
		handle = undefined;
		await toClose.close();
		onFileWritten.getStore()?.(path, content);
	} catch (error) {
		if (handle) await handle.close().catch(() => {});
		if (!mutated && signal?.aborted && error === signal.reason) throw error;
		if (!mutated && error instanceof Error && (error.name === "AbortError" || error.message.includes("This call made no changes."))) throw error;
		const code = (error as NodeJS.ErrnoException)?.code;
		const hint = code === "EISDIR" ? "" : " Read the file to check its current contents before retrying.";
		throw new Error(`Could not finish writing ${path}: ${error instanceof Error ? error.message : String(error)}.${hint}`, { cause: error });
	}
}

/** Decode text losslessly, preserving a UTF-8 BOM for the caller. */
export function decodeUtf8Text(bytes: Uint8Array, path: string): string {
	let text: string;
	try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
	catch {
		throw new Error(hasUtf16Bom(bytes)
			? `${path} is UTF-16 text; edit requires UTF-8. Use exec_command with UTF-16 encoding to edit it.`
			: `${path} is not valid UTF-8 text. Use exec_command with an explicit source encoding to inspect or convert it.`);
	}
	if (text.includes("\0")) throw new Error(`${path} contains NUL bytes (binary data or a non-UTF-8 encoding). Use exec_command with an explicit encoding or a binary reader.`);
	return text;
}

/** Reject names Win32 tools cannot reliably address, before creating parent directories. */
export function validateWritePath(path: string, windows = process.platform === "win32"): void {
	if (!windows) return;
	const parsed = parseWindowsPath(path);
	const isInvalidWinSegment = (part: string) => /[\x00-\x1f<>:"|?*]/.test(part) || /[. ]$/.test(part);
	const badWinName = (detail: string) =>
		new Error(`Unsupported Windows file name ${detail}in ${path}. Use a name without reserved device names, forbidden characters, or trailing dots/spaces. This call made no changes.`);
	if (parsed.device) throw badWinName("");
	for (const part of parsed.hostParts) {
		if (isInvalidWinSegment(part)) throw badWinName(`${JSON.stringify(part)} `);
	}
	for (const part of parsed.fileParts) {
		if (isInvalidWinSegment(part) || WINDOWS_RESERVED_DEVICE.test(part)) throw badWinName(`${JSON.stringify(part)} `);
	}
}

export function hasUtf16Bom(bytes: Uint8Array): boolean {
	return (bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff);
}
