import { isAbsolute, relative } from "node:path";
import { createEditToolDefinition, generateDiffString, generateUnifiedPatch, type EditToolDetails, type EditToolInput, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { decodeUtf8Text, mutateFile, openRegularForRead, resolveFilePath, validateWritePath, validateWriteText, writeTextFile, type FileIdentity, type FileMutationOutcome } from "./file-contract.ts";

export type Edit = EditToolInput["edits"][number];
const toLF = (text: string) => text.replace(/\r\n?/g, "\n");

const MAX_LOCATE_BYTES = 2_000_000;
const MAX_LOCATE_FILE_LINES = 25_000;
const MAX_LOCATE_NEEDLE_LINES = 500;
const MAX_TIER1_COMPARISONS = 50_000;
const MAX_TIER2_CANDIDATES = 64;
const MAX_TIER2_COMPARISONS = 5_000;
const MAX_DUPLICATE_LINES = 5;
const MAX_DUPLICATE_COUNT = 1_000;
const MAX_TIER2_LINE_CHARS = 4_000;
const MAX_TIER2_SCAN_CHARS = 1_000_000;

const normWS = (line: string) => line.trim().replace(/\s+/g, " ");
const extractTokens = (line: string): string[] => line.match(/[A-Za-z0-9_$]{2,}|[\u4e00-\u9fff]+/g) ?? [];
const isNonTrivialLine = (norm: string) => norm.length >= 4 && /[A-Za-z0-9_$\u4e00-\u9fff]/.test(norm);

function formatLineRange(start: number, end: number): string {
	return start === end ? `line ${start}` : `lines ${start}-${end}`;
}

function readWindowHint(start: number, end: number, totalLines: number): string {
	const offset = Math.max(1, start - 3);
	const limit = Math.min(totalLines - offset + 1, (end - start + 1) + 6);
	return `use read with offset=${offset}, limit=${limit}`;
}

function duplicateLineHint(normalized: string, needle: string, firstStart: number): string {
	const lines: number[] = [];
	let total = 0;
	let capped = false;
	let line = 1;
	let nextNl = normalized.indexOf("\n", 0);
	const stepAfterLines = Math.max(1, needle.length);
	for (let pos = firstStart; pos >= 0; ) {
		total++;
		if (lines.length < MAX_DUPLICATE_LINES) {
			while (nextNl >= 0 && nextNl < pos) {
				line++;
				nextNl = normalized.indexOf("\n", nextNl + 1);
			}
			lines.push(line);
			pos = normalized.indexOf(needle, pos + 1);
		} else {
			if (total >= MAX_DUPLICATE_COUNT) {
				capped = normalized.indexOf(needle, pos + stepAfterLines) >= 0;
				break;
			}
			pos = normalized.indexOf(needle, pos + stepAfterLines);
		}
	}
	const list = lines.join(", ");
	if (capped) return ` (matches at lines ${list}, ...; ${MAX_DUPLICATE_COUNT}+ total)`;
	return total > MAX_DUPLICATE_LINES
		? ` (matches at lines ${list}, ...; ${total} total)`
		: ` (matches at lines ${list})`;
}

function lineSimilarity(aNorm: string, aSet: ReadonlySet<string>, bNorm: string, bSet: ReadonlySet<string>): number {
	if (aNorm === bNorm) return 1;
	if (!aNorm || !bNorm) return 0;
	if (aSet.size && bSet.size) {
		let overlap = 0;
		for (const tok of aSet) if (bSet.has(tok)) overlap++;
		return (2 * overlap) / (aSet.size + bSet.size);
	}
	const shorter = aNorm.length <= bNorm.length ? aNorm : bNorm;
	const longer = aNorm.length <= bNorm.length ? bNorm : aNorm;
	return longer.includes(shorter) ? shorter.length / longer.length : 0;
}

function locateClosestMatch(normalized: string, needle: string, anchored = false): string {
	if (normalized.length > MAX_LOCATE_BYTES) return "";
	const fileLines = normalized.split("\n");
	const totalFileLines = normalized.endsWith("\n") ? fileLines.length - 1 : fileLines.length;
	const trimmedNeedle = needle.endsWith("\n") ? needle.slice(0, -1) : needle;
	const needleLines = trimmedNeedle.split("\n");
	if (!totalFileLines || totalFileLines > MAX_LOCATE_FILE_LINES || !needleLines.length || needleLines.length > MAX_LOCATE_NEEDLE_LINES) return "";

	const needleNorm = needleLines.map(normWS);
	const firstNonEmpty = needleNorm.findIndex(line => line.length > 0);
	if (firstNonEmpty < 0) return "";
	const fileNorm = fileLines.slice(0, totalFileLines).map(normWS);

	// Tier 1: exact whitespace-normalized line sequence (strictly bounded comparisons).
	if (needleLines.length <= totalFileLines) {
		const exactRanges: [number, number][] = [];
		const anchor = needleNorm[firstNonEmpty]!;
		let comparisons = 0;
		for (let r = 0; r <= totalFileLines - needleLines.length && comparisons < MAX_TIER1_COMPARISONS; r++) {
			comparisons++;
			if (fileNorm[r + firstNonEmpty] !== anchor) continue;
			let ok = true;
			for (let j = 0; j < needleLines.length; j++) {
				comparisons++;
				if (fileNorm[r + j] !== needleNorm[j]) { ok = false; break; }
			}
			if (ok) {
				exactRanges.push([r + 1, r + needleLines.length]);
				if (exactRanges.length >= 3) break;
			}
		}
		if (exactRanges.length === 1) {
			const [s, e] = exactRanges[0]!;
			const exactAtRange = fileLines.slice(s - 1, e).join("\n") === trimmedNeedle;
			const reason = anchored && exactAtRange ? "BOM anchors match to line 1" : "whitespace differs";
			return ` Closest match at ${formatLineRange(s, e)} (${reason}; ${readWindowHint(s, e, totalFileLines)}).`;
		}
		if (exactRanges.length > 1) {
			const reason = anchored ? "BOM anchors match to line 1" : "whitespace differs";
			return ` Closest matches at ${exactRanges.map(([s, e]) => formatLineRange(s, e)).join(", ")} (${reason}).`;
		}
	}

	// Tier 2: bounded distinctive-anchor alignment (tolerant of small line insertions/deletions).
	const nonEmptyIndices: number[] = [];
	const nonTrivialIndices: number[] = [];
	for (let i = 0; i < needleNorm.length; i++) {
		if (!needleNorm[i]) continue;
		nonEmptyIndices.push(i);
		if (isNonTrivialLine(needleNorm[i]!)) nonTrivialIndices.push(i);
	}
	if (!nonTrivialIndices.length) return "";

	const anchorSet = new Set<number>([nonTrivialIndices[0]!, nonTrivialIndices.at(-1)!]);
	for (const idx of [...nonTrivialIndices].sort((a, b) => needleNorm[b]!.length - needleNorm[a]!.length)) {
		anchorSet.add(idx);
		if (anchorSet.size >= 4) break;
	}
	const needleTokenSets = needleNorm.map(line => new Set(extractTokens(line)));
	const anchors = [...anchorSet].map(idx => {
		const text = needleNorm[idx]!;
		const tokSet = needleTokenSets[idx]!;
		const longestTok = [...tokSet].sort((a, b) => b.length - a.length)[0] ?? "";
		return { idx, text, tokSet, longestTok };
	});

	const strongCandidates = new Set<number>();
	const weakCandidates = new Set<number>();
	const maxStart = Math.max(0, totalFileLines - 1);
	let scannedChars = 0;
	for (let r = 0; r < totalFileLines && strongCandidates.size < MAX_TIER2_CANDIDATES; r++) {
		const line = fileNorm[r]!;
		if (!line || line.length > MAX_TIER2_LINE_CHARS) continue;
		scannedChars += line.length;
		if (scannedChars > MAX_TIER2_SCAN_CHARS) break;
		let lineTokSet: Set<string> | undefined;
		for (const anchor of anchors) {
			let strong = line === anchor.text;
			if (!strong && anchor.longestTok.length >= 6 && line.includes(anchor.longestTok)) {
				lineTokSet ??= new Set(extractTokens(line));
				strong = lineSimilarity(anchor.text, anchor.tokSet, line, lineTokSet) >= 0.35;
			}
			if (strong) {
				strongCandidates.add(Math.max(0, Math.min(maxStart, r - anchor.idx)));
				if (strongCandidates.size >= MAX_TIER2_CANDIDATES) break;
				continue;
			}
			if (weakCandidates.size < MAX_TIER2_CANDIDATES && anchor.tokSet.size >= 2) {
				lineTokSet ??= new Set(extractTokens(line));
				if (lineSimilarity(anchor.text, anchor.tokSet, line, lineTokSet) >= 0.5) {
					weakCandidates.add(Math.max(0, Math.min(maxStart, r - anchor.idx)));
				}
			}
		}
	}
	const candidateStarts = new Set<number>(strongCandidates);
	for (const c of weakCandidates) {
		if (candidateStarts.size >= MAX_TIER2_CANDIDATES) break;
		candidateStarts.add(c);
	}
	if (!candidateStarts.size) return "";

	const fileTokCache = new Map<number, Set<string>>();
	const tokSetAt = (idx: number) => {
		let cached = fileTokCache.get(idx);
		if (!cached) {
			const line = fileNorm[idx]!;
			cached = line.length <= MAX_TIER2_LINE_CHARS ? new Set(extractTokens(line)) : new Set();
			fileTokCache.set(idx, cached);
		}
		return cached;
	};

	const scored: { start: number; end: number; score: number }[] = [];
	let comparisons = 0;
	const slack = Math.min(2, Math.max(1, Math.floor(needleLines.length / 2)));
	for (const candStart of candidateStarts) {
		if (comparisons >= MAX_TIER2_COMPARISONS) break;
		let sum = 0;
		let bestNonTrivial = 0;
		let minMatched = Infinity;
		let maxMatched = -1;
		for (const j of nonEmptyIndices) {
			if (comparisons >= MAX_TIER2_COMPARISONS) break;
			const target = candStart + j;
			const lo = Math.max(0, target - slack);
			const hi = Math.min(totalFileLines - 1, target + slack);
			let best = 0;
			let bestRow = target;
			for (let d = 0; d <= slack; d++) {
				for (const r of d === 0 ? [target] : [target - d, target + d]) {
					if (r < lo || r > hi) continue;
					comparisons++;
					const sim = lineSimilarity(needleNorm[j]!, needleTokenSets[j]!, fileNorm[r]!, tokSetAt(r));
					if (sim > best) { best = sim; bestRow = r; }
					if (best === 1) break;
				}
				if (best === 1) break;
			}
			sum += best;
			if (best >= 0.45) {
				if (bestRow < minMatched) minMatched = bestRow;
				if (bestRow > maxMatched) maxMatched = bestRow;
			}
			if (isNonTrivialLine(needleNorm[j]!) && best > bestNonTrivial) bestNonTrivial = best;
		}
		const score = sum / nonEmptyIndices.length;
		if (score >= 0.45 && bestNonTrivial >= 0.55 && maxMatched >= minMatched) {
			scored.push({ start: minMatched + 1, end: maxMatched + 1, score });
		}
	}
	if (!scored.length) return "";
	scored.sort((a, b) => b.score - a.score || a.start - b.start);
	const topScore = scored[0]!.score;
	const winners: { start: number; end: number }[] = [];
	for (const item of scored) {
		if (item.score < topScore - 0.05) break;
		if (winners.some(w => Math.abs(w.start - item.start) <= Math.max(2, needleLines.length))) continue;
		winners.push({ start: item.start, end: item.end });
		if (winners.length >= 3) break;
	}
	if (winners.length === 1) {
		const { start, end } = winners[0]!;
		return ` Closest match around ${formatLineRange(start, end)} (${readWindowHint(start, end, totalFileLines)}).`;
	}
	return ` Closest matches around ${winners.map(w => formatLineRange(w.start, w.end)).join(", ")}.`;
}

function replaceExact(original: string, edits: Edit[], path: string, hasBom: boolean): string {
	const hasBareCR = /\r(?!\n)/.test(original);
	const normalized = toLF(original);
	if (!edits.length) throw new Error("Supply at least one replacement.");
	const matches = edits.map(({ oldText, newText }, i) => {
		const anchored = hasBom && oldText.startsWith("\uFEFF");
		if (anchored) {
			oldText = oldText.slice(1);
			newText = newText.replace(/^\uFEFF/, "");
		}
		const needle = toLF(oldText);
		if (!needle) throw new Error(`edits[${i}].oldText is empty.`);
		const start = anchored ? 0 : normalized.indexOf(needle);
		if (start < 0 || (anchored && !normalized.startsWith(needle))) {
			const hint = hasBareCR ? "" : locateClosestMatch(normalized, needle, anchored);
			throw new Error(`No exact match for edits[${i}].oldText in ${path}.${hint} Read the file again and copy the current text including whitespace.`);
		}
		if (!anchored && normalized.indexOf(needle, start + 1) >= 0) {
			const hint = hasBareCR ? "" : duplicateLineHint(normalized, needle, start);
			throw new Error(`edits[${i}].oldText is not unique in ${path}${hint}. Include more surrounding context.`);
		}
		return { start, end: start + needle.length, newText: toLF(newText) };
	}).sort((a, b) => a.start - b.start);

	// Only CRLF changes offsets. Follow the sorted edits once, preserving the original bytes between them.
	let extra = 0, nextCRLF = original.indexOf("\r\n");
	const rawOffset = (offset: number) => {
		while (nextCRLF >= 0 && nextCRLF - extra < offset) {
			extra++;
			nextCRLF = original.indexOf("\r\n", nextCRLF + 2);
		}
		return offset + extra;
	};
	const parts: string[] = [];
	const append = (part: string) => {
		if (!part) return;
		if (parts.at(-1)?.endsWith("\r") && part.startsWith("\n")) parts.push("\n");
		parts.push(part);
	};
	let cursor = 0, previousEnd = 0;
	for (const { start, end, newText } of matches) {
		if (start < previousEnd) throw new Error(`The replacements overlap in ${path}. Merge them into one edit.`);
		const from = rawOffset(start);
		append(original.slice(cursor, from));
		cursor = rawOffset(end);
		previousEnd = end;
		if (normalized.slice(start, end) === newText) {
			append(original.slice(from, cursor));
			continue;
		}
		let lf = original.indexOf("\n", from);
		if (lf < 0) lf = original.lastIndexOf("\n", from);
		let ending = "\n";
		if (lf < 0 && original.includes("\r")) {
			ending = "\r";
		} else if (original[lf - 1] === "\r") {
			ending = "\r\n";
		}
		append(newText.replaceAll("\n", ending));
	}
	append(original.slice(cursor));
	return parts.join("");
}

export default function edit(pi: ExtensionAPI): void {
	const builtin = createEditToolDefinition(process.cwd());
	pi.registerTool<typeof builtin.parameters, EditToolDetails & FileMutationOutcome>({
		...builtin,
		// Pi's speculative preview accepts fuzzy matches. Show the diff of the actual edit on completion.
		renderCall(args, theme, ctx) { return builtin.renderCall!(args, theme, { ...ctx, argsComplete: false }); },
		async execute(_id, { path, edits }, signal, _onUpdate, ctx) {
			const absolute = resolveFilePath(path, ctx.cwd);
			validateWritePath(absolute);
			for (const { oldText, newText } of edits) {
				validateWriteText(oldText);
				validateWriteText(newText);
			}
			const local = relative(ctx.cwd, absolute);
			if (isAbsolute(local) || local === ".." || local.startsWith("../") || local.startsWith("..\\")) path = absolute;
			else path = path.replace(/^@/, "");
			return mutateFile(absolute, async () => {
				signal?.throwIfAborted();
				const { handle } = await openRegularForRead(absolute, "edit");
				let readStats!: FileIdentity;
				let bytes!: Buffer;
				try {
					const st = await handle.stat({ bigint: true });
					readStats = { dev: st.dev, ino: st.ino, size: st.size, mtimeNs: st.mtimeNs };
					bytes = await handle.readFile();
				} finally {
					await handle.close();
				}
				let before: string, after: string;
				const bom = bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) ? "\uFEFF" : "";
				try {
					before = decodeUtf8Text(bytes, path).slice(bom.length);
					after = replaceExact(before, edits, path, !!bom);
				} catch (error) {
					throw new Error(`${(error as Error).message} This call made no changes.`, { cause: error });
				}
				if (after === before) return { content: [{ type: "text", text: `No write needed for ${path}.` }], details: { path, changed: false, diff: "", patch: "" } };
				const oldLF = toLF(before), newLF = toLF(after);
				const details = { ...generateDiffString(oldLF, newLF), patch: generateUnifiedPatch(path, oldLF, newLF), path, changed: true };
				signal?.throwIfAborted();
				await writeTextFile(absolute, bom + after, { signal, expectedIdentity: readStats });
				return { content: [{ type: "text", text: `Successfully replaced ${edits.length} block(s) in ${path}.` }], details };
			});
		},
	});
}
