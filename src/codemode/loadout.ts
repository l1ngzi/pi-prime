import { createCodemodeExtension, type ExtensionAPI, type ToolDefinition, type ToolInfo, type ToolLoadout } from "@earendil-works/pi-coding-agent";
import { scriptDescription } from "./options.ts";

function toolDeclarationSignature(
	description: string,
	parameters: unknown,
	outputSchema: unknown,
	promptGuidelines: readonly string[] | undefined,
): string {
	const encode = (value: unknown) => {
		try {
			return JSON.stringify(value) ?? "";
		} catch {
			return "";
		}
	};
	return `${description}\0${encode(parameters)}\0${encode(outputSchema ?? null)}\0${encode(promptGuidelines ?? [])}`;
}

export function recordWrittenSectionTools(
	pi: ExtensionAPI,
	mode: "on" | "only" | undefined,
	sectionWrittenTools: Map<string, string>,
	writtenSection: unknown,
): void {
	sectionWrittenTools.clear();
	const active = new Set(pi.getActiveTools());
	if (typeof writtenSection !== "string" || !active.has("codemode") || mode !== "only") return;
	for (const info of pi.getAllTools()) {
		if (info.exposure === "direct" && active.has(info.name)) {
			sectionWrittenTools.set(
				info.name,
				toolDeclarationSignature(info.description, info.parameters, info.outputSchema, info.promptGuidelines),
			);
		}
	}
}

function renderHiddenDirectSection(pi: ExtensionAPI, loadout: ToolLoadout, hidden: readonly string[]): string | undefined {
	if (!hidden.length) return undefined;
	const hiddenSet = new Set(hidden);
	const registered = new Map(pi.getAllTools().map(item => [item.name, item]));
	const tools: ToolInfo[] = loadout.declared
		.filter(item => hiddenSet.has(item.name))
		.map(item => {
			const existing = registered.get(item.name);
			return {
				...existing,
				name: item.name,
				description: item.description,
				parameters: item.parameters,
				outputSchema: item.outputSchema,
				promptGuidelines: [...loadout.getPromptGuidelines(item.name)],
				exposure: loadout.getExposure(item.name),
				namespace: loadout.getNamespace(item.name),
				sourceInfo: existing?.sourceInfo ?? {
					path: `builtin:${item.name}`,
					source: "builtin",
					scope: "temporary",
					origin: "top-level",
				},
			};
		});
	if (!tools.length) return undefined;
	let onBeforeStart: ((event: { systemPromptOptions: { sections: Record<string, string> } }) => void) | undefined;
	createCodemodeExtension({ mode: "only", inlineBudget: 0 })({
		...pi,
		getSettings: () => ({} as ReturnType<ExtensionAPI["getSettings"]>),
		getAllTools: () => tools,
		// The main section already lists connecting namespaces. Only render missing direct tools here.
		getPendingNamespaces: () => [],
		getActiveTools: () => ["codemode", ...tools.map(item => item.name)],
		registerTool: () => {},
		on: ((event: string, handler: unknown) => {
			if (event === "before_agent_start") onBeforeStart = handler as typeof onBeforeStart;
			return () => {};
		}) as ExtensionAPI["on"],
	});
	const sections: Record<string, string> = {};
	onBeforeStart?.({ systemPromptOptions: { sections } });
	return sections.codemode;
}

export function prepareCodemodeLoadout(
	pi: ExtensionAPI,
	tool: ToolDefinition,
	loadout: ToolLoadout,
	mode: "on" | "only" | undefined,
	sectionWrittenTools: ReadonlyMap<string, string>,
) {
	const prepared = tool.prepareLoadout?.(loadout);
	const description = prepared?.descriptions?.[tool.name] ?? tool.description;
	const docs = scriptDescription(description);
	const hidden = prepared?.hiddenDeclarations ?? [];
	// before_agent_start writes direct tool declarations into sections.codemode when mode is "only".
	// If a mid-run model switch flips "on" -> "only", prepareLoadout runs before before_agent_start,
	// or hidden direct tools/schemas change mid-run, attach only missing or updated declarations here
	// so the model never loses hidden tool docs without duplicating them.
	const declaredByName = new Map(loadout.declared.map(item => [item.name, item]));
	const missingHidden = mode === "only"
		? hidden.filter(name => {
			const item = declaredByName.get(name);
			if (!item) return false;
			const sig = toolDeclarationSignature(item.description, item.parameters, item.outputSchema, loadout.getPromptGuidelines(name));
			return sectionWrittenTools.get(name) !== sig;
		})
		: [];
	const fallbackSection = missingHidden.length > 0 ? renderHiddenDirectSection(pi, loadout, missingHidden) : undefined;
	const missingSet = new Set(missingHidden);
	const hasWrittenHidden = hidden.some(name => !missingSet.has(name) && sectionWrittenTools.has(name));
	const callableNames = new Set(loadout.callable.map(item => item.name));
	const removedWritten = mode === "only"
		? [...sectionWrittenTools.keys()].filter(name => !callableNames.has(name))
		: [];
	const removedNote = removedWritten.length > 0 ? ` No longer callable this turn: ${removedWritten.join(", ")}.` : "";
	const discoverHint = "Discover other callable APIs with `api(...)` or `searchTools(query)`.";
	// A mid-run model switch rebuilds descriptions but reuses the system prompt rules,
	// so routing that depends on the tool surface lives here and the rule below fits both.
	let routing: string;
	if (mode === "only") {
		const targetSurface = fallbackSection && hasWrittenHidden
			? "the tools in the `codemode` section and listed below"
			: fallbackSection
				? "the tools listed below"
				: "the tools in the `codemode` section";
		routing = `Use codemode for routine calls to ${targetSurface}, batching independent calls in one script. ${discoverHint}${removedNote}`;
	} else {
		routing = "Call other tools directly for straightforward calls and independent parallel work. Use codemode for dependent chains, filtering, and aggregation.";
	}
	const fullDescription = fallbackSection ? `${routing}\n\n${docs}\n\n${fallbackSection}` : `${routing}\n\n${docs}`;
	return { ...prepared, descriptions: { ...prepared?.descriptions, [tool.name]: fullDescription } };
}
