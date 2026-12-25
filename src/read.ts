import { AsyncLocalStorage } from "node:async_hooks";
import { isUtf8 } from "node:buffer";
import type { FileHandle } from "node:fs/promises";
import { createReadToolDefinition, DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { EditHistory } from "./edit-history.ts";
import { abortable } from "./utils.ts";
import { beginFileRead, decodeUtf8Text, hasUtf16Bom, normalizeFileUrlScheme, openRegularForRead, resolveFilePath, validateDevicePath, validateWritePath } from "./file-contract.ts";

const resizeOmission = "[Image omitted: could not be resized below the inline image size limit.]";
const decodeOmission = "[Image omitted: file could not be decoded or processed as a valid image.]";
const IMAGE_SNIFF_BYTES = 4100;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

// Diagnostic reads go through Pi's hooks, but only the approved source may be
// opened for display. They never provide read coverage for an edit.
type DisplayGuard = (path: string, handle: FileHandle) => Promise<boolean>;
const preview = new AsyncLocalStorage<DisplayGuard>();
export function readForDisplay<T>(guard: DisplayGuard, read: () => T): T {
	return preview.run(guard, read);
}

function startsWithBytes(buffer: Buffer, bytes: readonly number[]): boolean {
	if (buffer.length < bytes.length) return false;
	return bytes.every((byte, index) => buffer[index] === byte);
}

function startsWithAscii(buffer: Buffer, offset: number, text: string): boolean {
	if (buffer.length < offset + text.length) return false;
	for (let index = 0; index < text.length; index++) {
		if (buffer[offset + index] !== text.charCodeAt(index)) return false;
	}
	return true;
}

const MAX_PNG_CHUNK_HOPS = 65_536;

async function isStaticPng(buffer: Buffer, handle: FileHandle, fileSize: number): Promise<boolean> {
	if (buffer.length < 16 || buffer.readUInt32BE(PNG_SIGNATURE.length) !== 13 || !startsWithAscii(buffer, 12, "IHDR")) return false;
	let offset = PNG_SIGNATURE.length;
	let hops = 0;
	const header = Buffer.alloc(8);
	while (hops++ < MAX_PNG_CHUNK_HOPS) {
		let chunkLength: number;
		let type: string;
		if (offset + 8 <= buffer.length) {
			chunkLength = buffer.readUInt32BE(offset);
			type = buffer.subarray(offset + 4, offset + 8).toString("latin1");
		} else {
			if (fileSize > 0 && offset + 8 > fileSize) return true;
			const { bytesRead } = await handle.read(header, 0, 8, offset);
			if (bytesRead < 8) return true;
			chunkLength = header.readUInt32BE(0);
			type = header.subarray(4, 8).toString("latin1");
		}
		if (type === "acTL") return false;
		if (type === "IDAT" || type === "IEND") return true;
		const next = offset + 8 + chunkLength + 4;
		if (next <= offset || (fileSize > 0 && next > fileSize)) return true;
		offset = next;
	}
	// Fail closed if we hit the scan cap before seeing IDAT/IEND/EOF so an unseen acTL cannot slip through.
	return false;
}

function isValidBmp(buffer: Buffer): boolean {
	if (buffer.length < 26) return false;
	const declaredSize = buffer.readUInt32LE(2);
	const pixelOffset = buffer.readUInt32LE(10);
	const dibSize = buffer.readUInt32LE(14);
	if (declaredSize !== 0 && declaredSize < 26) return false;
	if (pixelOffset < 14 + dibSize) return false;
	if (declaredSize !== 0 && pixelOffset >= declaredSize) return false;
	let planes: number;
	let bpp: number;
	if (dibSize === 12) {
		planes = buffer.readUInt16LE(22);
		bpp = buffer.readUInt16LE(24);
	} else if (dibSize >= 40 && dibSize <= 124) {
		if (buffer.length < 30) return false;
		planes = buffer.readUInt16LE(26);
		bpp = buffer.readUInt16LE(28);
	} else return false;
	return planes === 1 && [1, 4, 8, 16, 24, 32].includes(bpp);
}

async function detectImageMimeTypeFromHandle(buffer: Buffer, handle: FileHandle, fileSize: number): Promise<string | null> {
	if (startsWithBytes(buffer, [0xff, 0xd8, 0xff])) return buffer[3] === 0xf7 ? null : "image/jpeg";
	if (startsWithBytes(buffer, PNG_SIGNATURE)) return (await isStaticPng(buffer, handle, fileSize)) ? "image/png" : null;
	if (startsWithAscii(buffer, 0, "GIF87a") || startsWithAscii(buffer, 0, "GIF89a")) return "image/gif";
	if (startsWithAscii(buffer, 0, "RIFF") && startsWithAscii(buffer, 8, "WEBP")) return "image/webp";
	if (startsWithAscii(buffer, 0, "BM") && isValidBmp(buffer)) return "image/bmp";
	return null;
}

function assertPositiveInt(value: number | undefined, name: string): void {
	if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) {
		throw new Error(`${name} must be an integer >= 1 (got ${value}).`);
	}
}

async function readInputPath(input: string, cwd: string, forEdit: boolean, reserve: (path: string) => Promise<void>): Promise<string> {
	// Pi 1.11+ preserves leading @ and tries literal Unicode spaces before aliases.
	// Only normalize mixed-case file:// schemes here; forEdit enforces the exact path
	// atomically in operations.access without a separate stat TOCTOU window.
	input = normalizeFileUrlScheme(input);
	if (!forEdit) return input;
	const exact = resolveFilePath(input, cwd);
	validateWritePath(exact);
	await reserve(exact);
	return exact;
}

const editLimitError = () => new Error(`forEdit requires a complete selection within the ${DEFAULT_MAX_LINES}-line, ${DEFAULT_MAX_BYTES}-byte read limit. Use a smaller offset/limit window.`);

function editBlock(raw: Buffer, atLine: number, path: string) {
	const text = decodeUtf8Text(raw, path);
	if (!text || (atLine === 1 && text === "\uFEFF")) throw new Error("Cannot edit an empty file with oldText. Use write instead.");
	// Leave the last line ending on disk unless it represents a selected blank line.
	const body = text.replace(/\r?\n$/, "");
	const blankLastLine = !body || body.endsWith("\n") || (atLine === 1 && body === "\uFEFF");
	return { atLine, oldText: blankLastLine ? text : body };
}

export default function read(pi: ExtensionAPI, history?: () => EditHistory): void {
	const builtin = createReadToolDefinition(process.cwd());
	pi.registerTool({
		...builtin,
		description: `Read text or images (JPEG, PNG, GIF, WebP, BMP). Text pages are capped at ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024} KiB. Ordinary reads display invalid UTF-8 as � with a warning. To check the final newline, read to EOF without limit or forEdit.`,
		promptGuidelines: [
			...(builtin.promptGuidelines ?? []),
			"Scope each file read to what must be understood together. For a local question or change in a large file, read a focused offset/limit range covering the enclosing function or block. For overall flow or interactions across sections, read without offset/limit (continuing from the reported offset if truncated). Batch independent reads across files in the same turn.",
		],
		parameters: Type.Object({
			...builtin.parameters.properties,
			offset: Type.Optional(Type.Integer({ minimum: 1, description: "First line to read (1-indexed)." })),
			limit: Type.Optional(Type.Integer({ minimum: 1, description: "Maximum number of lines to read." })),
			forEdit: Type.Optional(Type.Boolean({ description: "Return { atLine, oldText } for edit on the same path. Rejects empty, truncated or invalid UTF-8 selections. oldText omits the last selected line's terminator unless that line is empty." })),
		}),
		outputSchema: Type.Union([
			builtin.outputSchema ?? Type.String(),
			Type.Object({ atLine: Type.Integer({ minimum: 1 }), oldText: Type.String({ minLength: 1 }) }),
		]),
		async execute(id, args, signal, onUpdate, ctx) {
			assertPositiveInt(args.offset, "offset");
			assertPositiveInt(args.limit, "limit");
			if (args.forEdit !== undefined && typeof args.forEdit !== "boolean") throw new Error("forEdit must be a boolean.");
			let bytes = 0, newlines = 0, last = -1, isTextFile = false;
			let imageBytes = 0;
			let hasUnscannedLines = false;
			const guard = preview.getStore();
			const seen = guard ? undefined : history?.();
			let sampleStart = 0;
			const line = args.offset ?? 1, endLine = line + (args.limit ?? Infinity);
			const totalLines = () => newlines + Number(bytes > 0 && last !== 10);
			// Keep a bounded raw sample of the requested range to check the text Pi actually returns.
			const sample: Buffer[] = [];
			let sampleBytes = 0;
			function scanText(path: string, chunk: Buffer) {
				if (bytes === 0 && hasUtf16Bom(chunk)) throw new Error(`${path} is UTF-16 text. Use exec_command with UTF-16 encoding to read it.`);
				bytes += chunk.length;
				for (let start = 0; start < chunk.length;) {
					const newline = chunk.indexOf(10, start), stop = newline < 0 ? chunk.length : newline + 1;
					if (newlines + 1 >= line && newlines + 1 < endLine) {
						if (!sampleBytes) sampleStart = bytes - chunk.length + start;
						if (args.forEdit && (newlines + 1 - line >= DEFAULT_MAX_LINES || sampleBytes + stop - start > DEFAULT_MAX_BYTES + 1)) {
							throw editLimitError();
						}
						if (sampleBytes < DEFAULT_MAX_BYTES + 1) {
							const part = chunk.subarray(start, Math.min(stop, start + DEFAULT_MAX_BYTES + 1 - sampleBytes));
							sample.push(part);
							sampleBytes += part.length;
						}
					}
					if (newline >= 0) newlines++;
					start = stop;
				}
				if (chunk.length) last = chunk[chunk.length - 1];
			}
			function checkOffset() {
				if (line > Math.max(1, totalLines())) throw new Error(`Offset ${line} is beyond end of file (${totalLines()} lines total).`);
			}
			// Pi calls access once, then detects the MIME type and reads the same file.
			let opened: Awaited<ReturnType<typeof openRegularForRead>> | undefined;
			let lease: ReturnType<typeof beginFileRead> | undefined;
			let exactForEdit: string | undefined;
			async function reserve(path: string) {
				signal?.throwIfAborted();
				if (lease?.path === path) return;
				validateDevicePath(path);
				// Pi may resolve a pasted alias. Never wait for a second path while holding the first.
				lease?.release();
				lease = beginFileRead(path);
				if (lease.ready) await abortable(lease.ready, signal);
				signal?.throwIfAborted();
			}
			const tool = createReadToolDefinition(ctx.cwd, { autoResizeImages: pi.getSettings().images?.autoResize, operations: {
				async access(path) {
					// Never let an external unlink between stat and open redirect forEdit to an alias.
					if (exactForEdit && path !== exactForEdit) {
						throw Object.assign(new Error(`ENOENT: no such file or directory, open '${exactForEdit}'`), { code: "ENOENT" });
					}
					await reserve(path);
					const file = await openRegularForRead(path, "read");
					// Pi can return on abort while the open is still in flight.
					if (signal?.aborted) return file.handle.close();
					opened = file;
					if (guard && !await guard(path, file.handle)) throw new Error("Diagnostic source changed before reading.");
				},
				async detectImageMimeType() {
					const { handle, stats } = opened!;
					const sniff = Buffer.alloc(IMAGE_SNIFF_BYTES);
					const { bytesRead } = await handle.read(sniff, 0, IMAGE_SNIFF_BYTES, 0);
					const mime = await detectImageMimeTypeFromHandle(sniff.subarray(0, bytesRead), handle, Number(stats.size));
					if (args.forEdit && mime) throw new Error("forEdit requires UTF-8 text. This file is an image.");
					isTextFile = !mime;
					return mime;
				},
				async readFile() {
					const buffer = await opened!.handle.readFile();
					imageBytes = buffer.length;
					return buffer;
				},
				async *createReadStream(path) {
					const { handle, stats } = opened!;
					const end = stats.isFile() && stats.size > 0 ? Number(stats.size) - 1 : undefined;
					// A stream signal can fire before the iterator listens for errors. Pi checks it between chunks.
					for await (const chunk of handle.createReadStream({ start: 0, end, autoClose: false })) {
						scanText(path, chunk);
						yield chunk;
						// An explicit window needs a continuation offset, not an exact
						// count of the rest of a large file.
						if (args.limit !== undefined && newlines >= endLine - 1 && end !== undefined && bytes <= end) {
							hasUnscannedLines = true;
							break;
						}
					}
					checkOffset();
				},
			} });
			let result: Awaited<ReturnType<typeof tool.execute>>;
			try {
				const path = await readInputPath(args.path, ctx.cwd, args.forEdit ?? false, reserve);
				if (args.forEdit) exactForEdit = path;
				result = await tool.execute(id, { ...args, path }, signal, onUpdate, ctx);
			} finally {
				lease?.release();
				await opened?.handle.close();
			}
			if (!isTextFile) {
				const maxBytes = ctx.model?.inputLimits?.images?.resize?.maxBytes ?? 4.5 * 1024 * 1024;
				if (Math.ceil(imageBytes / 3) * 4 >= maxBytes || result.content.some(part => part.type === "image")
					|| !result.content.some(part => part.type === "text" && part.text.includes(resizeOmission))) return result;
				return {
					...result,
					content: result.content.map(part => part.type === "text" ? { ...part, text: part.text.replace(resizeOmission, decodeOmission) } : part),
					structuredContent: typeof result.structuredContent === "string" ? result.structuredContent.replace(resizeOmission, decodeOmission) : result.structuredContent,
				};
			}
			const truncation = result.details?.truncation;
			const raw = Buffer.concat(sample);
			if (args.forEdit) {
				if (truncation?.truncated || truncation?.firstLineExceedsLimit) throw editLimitError();
				const block = editBlock(raw, line, args.path);
				const part = { type: "text" as const, text: JSON.stringify(block) };
				seen?.stage(id, opened!.fileKey, sampleStart, raw, part.text, block);
				return { ...result, content: [part], structuredContent: block };
			}
			if (!bytes) return { ...result, content: [{ type: "text", text: "[Empty file: 0 bytes]" }], structuredContent: "" };
			const shownLines = truncation?.firstLineExceedsLimit ? 1 : truncation?.outputLines ?? Math.min(args.limit ?? Infinity, totalLines() - line + 1);
			let end = 0;
			for (let count = 0; count < shownLines && end < raw.length; count++) {
				const newline = raw.indexOf(10, end);
				end = newline < 0 ? raw.length : newline + 1;
			}
			const visible = raw.subarray(0, end);
			if (visible.includes(0)) throw new Error("The requested text contains NUL bytes (binary data or a non-UTF-8 encoding). Use exec_command with an explicit encoding or a binary reader.");
			let structuredText = result.structuredContent as string;
			let displayText = structuredText;
			if (truncation?.firstLineExceedsLimit) {
				structuredText = `Line ${line} exceeds the ${truncation.maxBytes}-byte read limit. Use exec_command to select this line and print a bounded character or byte range.`;
				displayText = structuredText;
			} else if (truncation?.truncated) {
				const next = line + truncation.outputLines;
				const total = hasUnscannedLines ? "" : ` of ${totalLines()}`;
				const cap = truncation.truncatedBy === "bytes" ? ` (${truncation.maxBytes / 1024}KB limit)` : "";
				// Pi joins complete lines on LF, leaving the last CR of a CRLF window.
				const body = truncation.content.replace(/\r$/, "");
				structuredText = `${body}\n\n[Showing lines ${line}-${next - 1}${total}${cap}. Use offset=${next} to continue.]`;
				displayText = structuredText;
			} else if (args.limit !== undefined) {
				const next = endLine;
				const body = newlines >= next - 1
					? raw.subarray(0, raw.at(-2) === 13 ? -2 : -1).toString("utf8")
					: raw.toString("utf8");
				const lastShown = line + shownLines - 1;
				const actualRemaining = totalLines() + 1 - next;
				if (hasUnscannedLines) {
					structuredText = `${body}\n\n[More lines in file. Use offset=${next} to continue.]`;
					displayText = `${body}\n\n[Showing lines ${line}-${lastShown}. More lines in file. Use offset=${next} to continue.]`;
				} else if (actualRemaining > 0) {
					structuredText = `${body}\n\n[${actualRemaining} more lines in file. Use offset=${next} to continue.]`;
					displayText = `${body}\n\n[Showing lines ${line}-${lastShown} of ${totalLines()} (${actualRemaining} more). Use offset=${next} to continue.]`;
				} else {
					structuredText = body;
					displayText = `${body}\n\n[Showing lines ${line}-${lastShown} of ${totalLines()} (end of file).]`;
				}
			} else if (args.offset !== undefined) {
				const lastShown = line + shownLines - 1;
				displayText = `${structuredText}\n\n[Showing lines ${line}-${lastShown} of ${totalLines()} (end of file).]`;
			}
			const valid = isUtf8(visible);
			if (!truncation?.firstLineExceedsLimit && !valid) {
				const notice = "\n\n[Encoding notice: Invalid UTF-8 bytes in these lines are shown as \uFFFD. Use exec_command with the source encoding for exact text.]";
				structuredText += notice;
				displayText += notice;
			}
			const part = { type: "text" as const, text: displayText };
			if (!truncation?.firstLineExceedsLimit && valid) seen?.stage(id, opened!.fileKey, sampleStart, visible, part.text, structuredText);
			return { ...result, content: [part], structuredContent: structuredText };
		},
	});
}
