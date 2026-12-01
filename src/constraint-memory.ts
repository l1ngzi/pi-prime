import type { SessionEntry } from "@earendil-works/pi-coding-agent";

const MAX_FOOTER_CHARS = 2200;

export function savedConstraints(branch: SessionEntry[]): string[] {
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type !== "compaction") continue;
		const saved = (entry.details as { constraints?: unknown } | undefined)?.constraints;
		// Native fallbacks have no list. An explicit empty list retires all prior instructions.
		if (Array.isArray(saved) && saved.every(item => typeof item === "string")) return saved;
	}
	return [];
}

export function constraintFooter(saved: readonly string[]): string {
	if (!saved.length) return "";
	const start = "\n\n<user-constraints>\n";
	const end = "\n</user-constraints>";
	const lines = saved.map(text => `- ${text}`);
	const full = start + lines.join("\n") + end;
	if (full.length <= MAX_FOOTER_CHARS) return full;

	// Display whole instructions so a shortened line cannot lose a qualifier.
	const more = "Read the full list with session_recall({constraints:true}).";
	let visible = start;
	for (const line of lines) {
		if (visible.length + line.length + 1 + more.length + end.length <= MAX_FOOTER_CHARS) visible += line + "\n";
	}
	return visible + more + end;
}
