import type { ToolInfo } from "@earendil-works/pi-coding-agent";

type SearchableTool = Pick<ToolInfo, "name" | "description" | "parameters" | "namespace">;

// Add these only to discovery metadata, preserving the model's declared tools.
const aliases: Readonly<Record<string, string>> = {
	session_recall: "会话 聊天 历史 记录 原文 压缩 回忆 对话 上下文",
};

// Property names every LLM tool provider accepts (mirrors Pi 1.9.0's isMcpInputSchemaDeclarable,
// while properly distinguishing schema-map keywords like $defs/definitions from schema nodes).
const DECLARABLE_PROPERTY_NAME = /^[a-zA-Z0-9_.-]{1,64}$/;
const SCHEMA_MAP_KEYWORDS = new Set(["$defs", "definitions", "patternProperties", "dependentSchemas", "dependencies"]);
const LITERAL_DATA_KEYWORDS = new Set(["const", "enum", "default", "examples", "example"]);

export function isDeclarableInputSchema(schema: unknown): boolean {
	const seen = new WeakSet<object>();
	const check = (node: unknown): boolean => {
		if (Array.isArray(node)) return node.every(check);
		if (typeof node !== "object" || node === null) return true;
		if (seen.has(node)) return true;
		seen.add(node);
		return Object.entries(node).every(([key, value]) => {
			if (key === "properties" && typeof value === "object" && value !== null && !Array.isArray(value)) {
				return Object.entries(value).every(([name, property]) =>
					DECLARABLE_PROPERTY_NAME.test(name) && check(property));
			}
			if (SCHEMA_MAP_KEYWORDS.has(key) && typeof value === "object" && value !== null && !Array.isArray(value)) {
				return Object.values(value).every(check);
			}
			return LITERAL_DATA_KEYWORDS.has(key) || key.startsWith("x-") || check(value);
		});
	};
	return check(schema);
}

export function isDiscoverable(tool: Pick<ToolInfo, "exposure">): boolean {
	return tool.exposure === "deferred" || tool.exposure === "codemode";
}

// Also injected into QuickJS; keep this parser independent of host-side helpers.
export function parseToolQuery(query: string, known: ReadonlySet<string>): { names: string[]; explicit: boolean } {
	const tokens = [...new Set(query.match(/[\p{L}\p{M}\p{N}_$-]+(?:[.:][\p{L}\p{M}\p{N}_$-]+)*/gu) ?? [])];
	// Known names can be separated by spaces. Commas also allow a list to report a misspelling.
	const names = tokens.filter(name => known.has(name) || !/^(?:and|or)$/i.test(name));
	const explicit = names.some(name => known.has(name))
		&& (names.every(name => known.has(name)) || (query.includes(",") && query.split(",").every(part => /^[\w.$:-]+$/u.test(part.trim()))));
	return { names: explicit ? names : tokens, explicit };
}

export function searchDescription(tool: Pick<SearchableTool, "name" | "description">): string {
	return [tool.description, aliases[tool.name]].filter(Boolean).join("\n");
}
