import { statSync, type BigIntStats } from "node:fs";
import { writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";

/** Paths accepted by Pi file tools, including @paths and Windows shell drive paths. */
export function resolveFilePath(input: string, cwd: string): string {
	let path = input.replace(/^@/, "").replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ");
	if (process.platform === "win32" && !path.includes("\\")) {
		path = path.replace(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/|$)/i, "$1:/");
	}
	if (path === "~") return homedir();
	if (path.startsWith("~/") || (process.platform === "win32" && path.startsWith("~\\"))) path = join(homedir(), path.slice(2));
	return resolve(cwd, path.startsWith("file://") ? fileURLToPath(path) : path);
}

const mutations = new Map<string, Promise<void>>();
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
		if (anc && anc.ino !== 0n) {
			keys.add(`create:${anc.dev}:${anc.ino}:${normalizeKeySegment(tail.reverse().join("/"))}`);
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
	const predecessors: Promise<void>[] = [];
	for (const key of keys) {
		const prev = mutations.get(key);
		if (prev) predecessors.push(prev);
	}
	const result = withFileMutationQueue(path, async () => {
		if (predecessors.length) await Promise.all(predecessors);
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

export async function writeTextFile(path: string, content: string): Promise<void> {
	try {
		await writeFile(path, content, "utf8");
	} catch (error) {
		const hint = (error as NodeJS.ErrnoException)?.code === "EISDIR" ? "" : " Read the file to check its current contents before retrying.";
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
	const local = path.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "");
	for (const [index, part] of local.split(/[\\/]/).filter(Boolean).entries()) {
		if (index === 0 && /^[a-z]:$/i.test(part)) continue;
		if (/[\x00-\x1f<>:"|?*]/.test(part) || /[. ]$/.test(part)
			|| /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part)) {
			throw new Error(`Unsupported Windows file name ${JSON.stringify(part)} in ${path}. Use a name without reserved device names, forbidden characters, or trailing dots/spaces. This call made no changes.`);
		}
	}
}

export function hasUtf16Bom(bytes: Uint8Array): boolean {
	return (bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff);
}
