import { headings, sectionEnd } from "./compact-references.ts";
import type { HistoryRow } from "./history-text.ts";

const SEARCH_CHARS = 4500;
const SEARCH_RESULTS = 5;
const SNIPPET_CHARS = 375;
const PRIMARY_CHARS = SEARCH_CHARS - (SEARCH_RESULTS - 1) * SNIPPET_CHARS;

export function boundary(text: string, index: number): number {
	return (text.codePointAt(index - 1) ?? 0) > 0xffff ? index - 1 : index;
}

// A partial number can still find an entry, but "build 11" inside "build 114"
// shouldn't count as evidence for the earlier build.
function findTerm(text: string, term: string, from = 0, edge = /\d/): number {
	let i = text.indexOf(term, from);
	if (i < 0) return i;
	const left = edge.test(term.charAt(0)), right = edge.test(term.charAt(term.length - 1));
	while (i >= 0 && ((left && edge.test(text.charAt(i - 1))) || (right && edge.test(text.charAt(i + term.length))))) {
		i = text.indexOf(term, i + term.length);
	}
	return i;
}

// Prefer what the caller quoted. Otherwise, the least repeated adjacent
// words are more useful for locating a passage than boilerplate like "npm test".
function anchors(text: string, quoted: Set<string>, pairs: string[]): string[] {
	const explicit = [...quoted].filter(term => findTerm(text, term) >= 0);
	if (explicit.length) return explicit;
	const best: string[] = [];
	let fewest = Infinity;
	for (const pair of pairs) {
		let count = 0;
		for (let i = findTerm(text, pair); i >= 0; i = findTerm(text, pair, i + pair.length)) {
			if (++count > fewest) break;
		}
		if (!count || count > fewest) continue;
		if (count < fewest) best.length = 0;
		best.push(pair);
		fewest = count;
	}
	return best;
}

// Unicode lowercasing can expand a character (for example, İ to i + combining dot).
// Match against the folded string, but slice and report offsets in the original.
function originalOffset(text: string, lower: string, offset: number): number {
	if (text.length === lower.length || !Number.isFinite(offset)) return offset;
	let source = 0, folded = 0;
	for (const char of text) {
		const next = folded + char.toLowerCase().length;
		if (offset < next) return source;
		source += char.length;
		folded = next;
	}
	return text.length;
}

function excerptStart(text: string, terms: string[], focus: string[], clues: Set<string>, length: number): number {
	if (text.length <= length) return 0;
	let best: { start: number; from: number; original: string; window: string; first: number } | undefined;
	let support = 0, matches = 0, score = 0;
	const stride = Math.max(1, Math.floor(length / 3));
	for (let start = 0; ; start = Math.min(start + stride, text.length - length)) {
		// A window edge is not a numeric boundary in the source.
		let from = start, to = start + length;
		if (/\d/.test(text.charAt(from - 1))) {
			while (from < to && /\d/.test(text[from])) from++;
		}
		if (/\d/.test(text.charAt(to))) {
			while (to > from && /\d/.test(text[to - 1])) to--;
		}
		const original = text.slice(from, to);
		const window = original.toLowerCase();
		let local = 0, hits = 0, density = 0, first = window.length;
		// The same label may appear both in the outline and on the line
		// containing the requested detail. Use the surrounding text to break ties.
		if (focus.some(term => findTerm(window, term) >= 0)) {
			for (const line of window.split("\n")) {
				if (!focus.some(term => findTerm(line, term) >= 0)) continue;
				local = Math.max(local, terms.filter(term => findTerm(line, term) >= 0).length);
			}
		}
		for (const term of clues) {
			let count = 0;
			const position = findTerm(window, term);
			if (position < 0) continue;
			first = Math.min(first, position);
			for (let at = position; at >= 0; at = findTerm(window, term, at + term.length)) count++;
			hits++;
			density += count / (count + 1.2);
		}
		if (local > support || (local === support && (hits > matches || (hits === matches && density > score)))) {
			best = { start, from, original, window, first };
			support = local;
			matches = hits;
			score = density;
		}
		if (start + length >= text.length) break;
	}
	if (best) {
		// Lowercasing preserves hit order. Map only the winning window's first hit.
		const hit = best.from + originalOffset(best.original, best.window, best.first);
		return Math.min(text.length - length, Math.max(best.start, hit - stride));
	}
	// A very long quoted phrase can straddle every window. Still show its start.
	const lower = text.toLowerCase();
	const earliest = Math.min(...terms.map(term => lower.indexOf(term)).filter(at => at >= 0));
	return Math.min(text.length - length, originalOffset(text, lower, earliest));
}

type Passage = { start: number; end: number; text: string; split?: boolean };

function omission(start: number, end: number): string {
	return `\n[… chars ${start}–${end} omitted …]\n`;
}

// Return complete matching blocks when a specification and its examples are
// far apart. The returned text and the gap markers count toward
// the same budget. Never join two excerpts as if they were contiguous.
function matchingBlocks(text: string, cuts: number[], required: string[], budget: number): Passage | undefined {
	const parts: string[] = [];
	let first = -1, last = 0, remaining = budget;
	for (let i = 1; i < cuts.length; i++) {
		const start = cuts[i - 1], end = cuts[i];
		const part = text.slice(start, end), lower = part.toLowerCase();
		if (!required.every(term => findTerm(lower, term) >= 0)) continue;
		if (first < 0) first = start;
		else if (start !== last) {
			const gap = omission(last, start);
			parts.push(gap);
			remaining -= gap.length;
		}
		remaining -= part.length;
		if (remaining < 0) return;
		parts.push(part);
		last = end;
	}
	if (parts.length < 2) return;
	if (last - first <= budget) return { start: first, end: last, text: text.slice(first, last) };
	return { start: first, end: last, text: parts.join(""), split: true };
}

// A heading and the detail it qualifies can be a page apart. Pin the
// heading, then spend the remaining space on clues missing from the title.
function withHeading(section: string, start: number, title: string, terms: string[], budget: number): Passage | undefined {
	if (section.length <= budget) return { start, end: start + section.length, text: section };
	const label = title.toLowerCase();
	const wanted = terms.filter(t => findTerm(label, t) < 0);
	const after = start + title.length;
	const room = budget - title.length - omission(after, start + section.length).length;
	if (!wanted.length || wanted.some(t => t.length > room)) return;
	const pos = excerptStart(section, wanted, [], new Set(wanted), Math.min(room, PRIMARY_CHARS));
	const at = boundary(section, Math.min(pos, section.length - room));
	if (at <= title.length) return;
	const end = boundary(section, at + room);
	const part = section.slice(at, end), lower = part.toLowerCase();
	if (wanted.some(t => findTerm(lower, t) < 0)) return;
	return { start, end: start + end, text: title + omission(after, start + at) + part, split: true };
}

function passage(text: string, terms: string[], quoted: Set<string>, budget: number, user: boolean): Passage {
	const slice = (from: number, to: number): Passage => {
		const end = boundary(text, to);
		let start = boundary(text, from);
		// If including a leading surrogate pair would overflow, skip it whole.
		if (end - start > budget) start += 2;
		return { start, end, text: text.slice(start, end) };
	};
	if (!terms.length || text.length <= budget) return slice(0, Math.min(text.length, budget));

	const lower = text.toLowerCase();
	const pairs = terms.slice(1).map((term, i) => terms[i] + " " + term);
	const focus = anchors(lower, quoted, pairs);
	const outline = user ? [...headings(text)] : [];
	const labels = focus.length ? focus : terms.filter(t => /\d/.test(t));
	const titles = outline.filter(h => labels.some(t => findTerm(h.title.toLowerCase(), t) >= 0));
	const chapter = titles.length === 1 ? titles[0] : undefined;
	const until = chapter ? sectionEnd(text, chapter.offset) ?? text.length : text.length;
	if (outline.length > 1) {
		const required = [...new Set([...terms.filter(t => findTerm(lower, t) >= 0), ...focus])];
		if (required.length) {
			let cuts = [0, ...outline.map(h => h.offset), text.length];
			// A request for a named chapter doesn't need cross-references to it.
			if (chapter && focus.length && required.every(t => findTerm(chapter.title.toLowerCase(), t) >= 0)) {
				cuts = cuts.filter(pos => pos >= chapter.offset && pos <= until);
			}
			const blocks = matchingBlocks(text, cuts, required, budget);
			if (blocks) return blocks;
		}
	}

	// Spare room extends a hit instead of moving the search grid.
	const width = Math.min(budget, Math.max(PRIMARY_CHARS, ...terms.map(t => t.length)));
	const clues = new Set([...terms, ...pairs]);
	let start = excerptStart(text, terms, focus, clues, width);
	let left = 0, right = text.length;
	// Don't give a heading credit for the preceding chapter's closing lines.
	if (chapter) {
		const section = text.slice(chapter.offset, until);
		const visible = text.slice(start, start + width).toLowerCase(), body = section.toLowerCase();
		const present = terms.filter(t => findTerm(body, t) >= 0);
		if (terms.every(t => present.includes(t) || findTerm(visible, t) < 0)) {
			const opening = section.slice(0, width).toLowerCase();
			if (present.some(t => findTerm(opening, t) < 0)) {
				const excerpt = withHeading(section, chapter.offset, chapter.title, present, budget);
				if (excerpt) return excerpt;
			}
			if (focus.length) {
				left = chapter.offset;
				right = until;
				if (start < left || start >= right) start = left + excerptStart(section, terms, focus, clues, width);
			}
		}
	}
	start = Math.max(left, Math.min(right - budget, start - Math.floor((budget - width) / 3)));
	return slice(start, Math.min(right, start + budget));
}

type SearchOptions = { query?: string; role?: string; offset: number; filtered: boolean };

export function searchPage(rows: HistoryRow[], { query, role, offset, filtered }: SearchOptions, heading: (row: HistoryRow) => string) {
	const words = new Set<string>(), quoted = new Set<string>();
	for (const match of (query ?? "").toLowerCase().matchAll(/"([^"]+)"|(\S+)/g)) {
		words.add(match[1] ?? match[2]);
		if (match[1]) quoted.add(match[1]);
		if (words.size >= 12) break;
	}
	const terms = [...words];
	if (!terms.length && !filtered) throw new Error("Provide query keywords, tool filters, or a cited or returned entryId.");
	const searched = role ? rows.filter((row) => row.role === role) : rows;
	const receipts = filtered || role === "toolResult";
	const candidates = searched.flatMap((row, index) => {
		const lower = terms.length ? row.text.toLowerCase() : "";
		const byId = terms.length === 1 && terms[0] === row.id;
		const hits = terms.map(term => findTerm(lower, term) >= 0);
		if (terms.length && !byId && !hits.includes(true) && !terms.some(term => lower.includes(term))) return [];
		const literal = receipts ? terms.filter(t => findTerm(lower, t, 0, /\w/) >= 0).length : 0;
		// Within the same display budget, a more recent receipt matters
		// more than a few characters saved by showing an earlier run.
		let size = row.text.length;
		if (receipts) size = size <= SNIPPET_CHARS ? SNIPPET_CHARS : Math.max(SEARCH_CHARS, size);
		return [{ ...row, index, byId, hits, literal, size }];
	});
	const weights = terms.map((_, i) => Math.log(1 + searched.length / (1 + candidates.filter(row => row.hits[i]).length)));
	const averageLength = searched.reduce((sum, row) => sum + row.text.length, 0) / Math.max(1, searched.length);
	// Give rare numbers, identifiers and quoted phrases their document
	// weight. Ordinary words compete on coverage so a stray rare word
	// can't displace a user's original wording.
	const coverage = terms.map((term, i) => quoted.has(term) || /\d/.test(term) ? weights[i] : 1);
	const ranked = !terms.length ? candidates : candidates.map((row) => ({
		...row,
		coverage: row.hits.reduce((sum, hit, i) => sum + (hit ? coverage[i] : 0), 0),
		score: row.hits.reduce((sum, hit, i) => sum + (hit ? weights[i] : 0), 0)
			* 2.2 / (1 + 1.2 * (0.25 + 0.75 * row.size / Math.max(1, averageLength))),
	})).sort((a, b) => Number(b.byId) - Number(a.byId)
		|| Number(a.derived) - Number(b.derived)
		|| b.coverage - a.coverage
		|| Number(b.role === "user") - Number(a.role === "user")
		|| b.literal - a.literal
		|| b.score - a.score || b.index - a.index);
	// Keep five ranked snippets. Include more short receipts when their
	// full text and headers fit the same budget.
	let remaining = SEARCH_CHARS;
	let endIndex = offset;
	if (filtered) {
		let budget = remaining;
		while (endIndex < ranked.length) {
			const row = ranked[endIndex];
			budget -= heading(row).length + row.text.length + 3;
			if (budget < 0) break;
			endIndex++;
		}
	}
	const selected = ranked.slice(offset, Math.max(offset + SEARCH_RESULTS, endIndex));
	const excerpts = selected.map((row, i) => {
		// Reserve an equal share for another brief matching the same
		// clues, a short snippet for other hits, and reuse spare space.
		const share = Math.floor(remaining / (selected.length - i));
		const reserved = selected.slice(i + 1).reduce((sum, item) => {
			const tied = row.role === "user" && item.role === "user" && row.hits.every((hit, j) => item.hits[j] === hit);
			return sum + Math.min(item.text.length, tied ? share : SNIPPET_CHARS);
		}, 0);
		const excerpt = passage(row.text, row.byId ? [] : terms, quoted, remaining - reserved, row.role === "user");
		remaining -= excerpt.text.length;
		return { row, excerpt };
	});
	return { matches: ranked.length, selected: excerpts };
}
