import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clampThinkingLevel, getSupportedThinkingLevels, type Api, type Model, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
	CustomEditor, DynamicBorder, getAgentDir, SettingsManager,
	type ExtensionAPI, type ExtensionContext, type KeybindingsManager, type Theme,
} from "@earendil-works/pi-coding-agent";
import { fuzzyFilter, Input, Key, matchesKey, truncateToWidth, visibleWidth, type Component, type TUI } from "@earendil-works/pi-tui";
import { isRecord } from "./utils.ts";

interface Preferences {
	favorites: string[];
	order: string[];
	thinking?: Record<string, ModelThinkingLevel>;
}

interface SelectedModelChoice {
	model: Model<Api>;
	thinking?: ModelThinkingLevel;
	saveDefault: boolean;
}

type Item = { key: string; model: Model<Api> } | { key: string; provider: string };

const modelKey = (model: Model<Api>) => `${model.provider}/${model.id}`;
const modelDisplay = (model: Model<Api>) =>
	model.label ? `${model.id} [${model.provider}] · ${model.label}` : `${model.id} [${model.provider}]`;
// Matches Pi 1.9.0's model-search.ts: half a word-boundary match per rank step so lower rank wins among near-equal matches.
const RANK_SEARCH_PENALTY = 5;

function errorMessage(cause: unknown): string {
	return cause instanceof Error ? cause.message : String(cause);
}

function readPreferences(): Preferences {
	const path = join(getAgentDir(), "pi-prime-models.json");
	if (!existsSync(path)) return { favorites: [], order: [] };
	const raw = readFileSync(path, "utf8");
	let data: unknown;
	try {
		data = JSON.parse(raw);
	} catch (cause) {
		throw new Error(`Invalid JSON in ${path}: ${errorMessage(cause)}`);
	}
	if (!isRecord(data)) throw new Error(`Invalid preferences: ${path}`);
	const strings = (value: unknown): string[] => {
		if (value === undefined) return [];
		if (!Array.isArray(value) || value.some(item => typeof item !== "string")) {
			throw new Error(`Invalid preferences: ${path}`);
		}
		return [...new Set(value)] as string[];
	};
	const thinking = data.thinking;
	if (thinking !== undefined && (!isRecord(thinking) || Object.values(thinking).some(level => typeof level !== "string"))) {
		throw new Error(`Invalid preferences: ${path}`);
	}
	return {
		favorites: strings(data.favorites),
		order: strings(data.order),
		...(thinking ? { thinking: thinking as Record<string, ModelThinkingLevel> } : {}),
	};
}

function savePreferences(data: Preferences): void {
	const path = join(getAgentDir(), "pi-prime-models.json");
	const temp = `${path}.${process.pid}.tmp`;
	try {
		writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
		renameSync(temp, path);
	} finally {
		rmSync(temp, { force: true });
	}
}

function findPropertyDescriptor(target: object | null, key: PropertyKey): PropertyDescriptor | undefined {
	for (let current = target; current; current = Object.getPrototypeOf(current)) {
		const desc = Object.getOwnPropertyDescriptor(current, key);
		if (desc) return desc;
	}
	return undefined;
}

/** Strategy 1: wrap a plain writable data property on `editor.onSubmit` without altering prototype accessors. */
function interceptWritableDataOnSubmit<T extends { onSubmit?: (text: string) => void }>(
	editor: T,
	initialOwnDesc: PropertyDescriptor | undefined,
	intercept: (text: string) => boolean,
	run: () => void,
): boolean {
	if (!initialOwnDesc || initialOwnDesc.get || initialOwnDesc.set || initialOwnDesc.writable !== true) {
		return false;
	}
	const onSubmit = editor.onSubmit;
	let active = true;
	const wrappedSubmit = (text: string) => {
		if (active && intercept(text)) return;
		onSubmit?.call(editor, text);
	};
	editor.onSubmit = wrappedSubmit;
	try {
		run();
	} finally {
		active = false;
		const afterDesc = Object.getOwnPropertyDescriptor(editor, "onSubmit");
		if (afterDesc && !afterDesc.get && !afterDesc.set && afterDesc.value === wrappedSubmit && afterDesc.writable) {
			editor.onSubmit = onSubmit;
		}
	}
	return true;
}

/** Strategy 2: temporarily shadow `editor.onSubmit` via a configurable accessor that preserves setter forwarding. */
function interceptShadowableOnSubmit<T extends { onSubmit?: (text: string) => void }>(
	editor: T,
	initialOwnDesc: PropertyDescriptor | undefined,
	intercept: (text: string) => boolean,
	run: () => void,
): boolean {
	const canShadow = initialOwnDesc ? initialOwnDesc.configurable === true : Object.isExtensible(editor);
	if (!canShadow) return false;

	let active = true;
	let installed = false;
	let savedOwnDesc = initialOwnDesc;
	let activeSet: ((value: ((text: string) => void) | undefined) => void) | undefined;
	let cachedTarget: ((text: string) => void) | undefined;
	let cachedWrapper: ((text: string) => void) | undefined;

	const makeWrapper = (target: ((text: string) => void) | undefined) => (text: string) => {
		if (active && intercept(text)) return;
		target?.call(editor, text);
	};

	const syncWrapper = (target: ((text: string) => void) | undefined) => {
		if (!cachedWrapper || cachedTarget !== target) {
			cachedTarget = target;
			cachedWrapper = makeWrapper(target);
		}
	};

	const tempGet = () => cachedWrapper;

	const uninstall = (): boolean => {
		if (!installed) return false;
		installed = false;
		const current = Object.getOwnPropertyDescriptor(editor, "onSubmit");
		if (!current || current.get !== tempGet || current.set !== activeSet || !current.configurable) {
			return false;
		}
		if (savedOwnDesc) {
			Object.defineProperty(editor, "onSubmit", {
				...savedOwnDesc,
				enumerable: current.enumerable,
			});
		} else {
			delete editor.onSubmit;
		}
		return true;
	};

	const install = () => {
		const own = Object.getOwnPropertyDescriptor(editor, "onSubmit");
		const canDefine = own ? own.configurable === true : Object.isExtensible(editor);
		if (!canDefine) return;
		savedOwnDesc = own;
		syncWrapper(editor.onSubmit);
		const effective = own ?? findPropertyDescriptor(Object.getPrototypeOf(editor), "onSubmit");
		const allowSet = effective
			? Boolean(effective.set || (!effective.get && effective.writable))
			: Object.isExtensible(editor);
		activeSet = allowSet ? tempSet : undefined;
		Object.defineProperty(editor, "onSubmit", {
			configurable: true,
			enumerable: own ? own.enumerable : true,
			get: tempGet,
			set: activeSet,
		});
		installed = true;
	};

	function tempSet(value: ((text: string) => void) | undefined) {
		const wasInstalled = uninstall();
		try {
			if (wasInstalled) {
				const effective = findPropertyDescriptor(editor, "onSubmit");
				const hasGetter = Boolean(effective && typeof effective.get === "function");
				if (!hasGetter || editor.onSubmit !== value) {
					editor.onSubmit = value;
				}
				savedOwnDesc = Object.getOwnPropertyDescriptor(editor, "onSubmit");
				syncWrapper(editor.onSubmit);
			} else {
				// If handleInput locked configurable: false while our temporary accessor remained
				// attached, forward directly to the saved/prototype setter without recursing.
				const fallback = savedOwnDesc ?? findPropertyDescriptor(Object.getPrototypeOf(editor), "onSubmit");
				const hasGetter = Boolean(fallback && typeof fallback.get === "function");
				if (!hasGetter || fallback!.get!.call(editor) !== value) {
					fallback?.set?.call(editor, value);
				}
				syncWrapper(hasGetter ? fallback!.get!.call(editor) : value);
			}
		} finally {
			if (wasInstalled && active) install();
		}
	}

	install();
	try {
		run();
	} finally {
		active = false;
		uninstall();
	}
	return true;
}

/** Strategy 3: non-configurable accessor / non-extensible editor — wrap `submitValue` on the real `this` receiver. */
function interceptSubmitValue<T extends { onSubmit?: (text: string) => void }>(
	editor: T,
	intercept: (text: string) => boolean,
	run: () => void,
): boolean {
	const submitValueEditor = editor as {
		submitValue?: () => void;
		getExpandedText?: () => string;
		setText?: (text: string) => void;
	};
	if (typeof submitValueEditor.submitValue !== "function" || typeof submitValueEditor.getExpandedText !== "function") {
		return false;
	}
	const prevDesc = Object.getOwnPropertyDescriptor(submitValueEditor, "submitValue");
	const canWrap = prevDesc ? prevDesc.configurable === true : Object.isExtensible(submitValueEditor);
	if (!canWrap) return false;

	let active = true;
	const originalSubmitValue = submitValueEditor.submitValue;
	const wrappedSubmitValue = function (this: typeof submitValueEditor) {
		const text = this.getExpandedText?.().trim() ?? "";
		if (active && intercept(text)) {
			this.setText?.("");
			return;
		}
		return originalSubmitValue.call(this);
	};
	Object.defineProperty(submitValueEditor, "submitValue", {
		configurable: true,
		enumerable: prevDesc ? prevDesc.enumerable : false,
		writable: true,
		value: wrappedSubmitValue,
	});
	try {
		run();
	} finally {
		active = false;
		const after = Object.getOwnPropertyDescriptor(submitValueEditor, "submitValue");
		if (after && !after.get && !after.set && after.value === wrappedSubmitValue && after.configurable) {
			if (prevDesc) Object.defineProperty(submitValueEditor, "submitValue", prevDesc);
			else delete submitValueEditor.submitValue;
		}
	}
	return true;
}

/**
 * Temporarily intercept `editor.onSubmit` without invoking accessor setters installed by
 * other extensions, preserving descriptor flags, live setter forwarding, and receiver identity.
 */
function runWithSubmitInterceptor<T extends { onSubmit?: (text: string) => void }>(
	editor: T,
	intercept: (text: string) => boolean,
	run: () => void,
): void {
	const initialOwnDesc = Object.getOwnPropertyDescriptor(editor, "onSubmit");
	if (interceptWritableDataOnSubmit(editor, initialOwnDesc, intercept, run)) return;
	if (interceptShadowableOnSubmit(editor, initialOwnDesc, intercept, run)) return;
	if (interceptSubmitValue(editor, intercept, run)) return;
	run();
}

function createModelPickerComponent(
	ctx: ExtensionContext,
	initialPreferences: Preferences,
	initialError: string,
	refresh: AbortController,
	tui: TUI,
	theme: Theme,
	kb: KeybindingsManager,
	done: (value: SelectedModelChoice | undefined) => void,
): Component & { focused: boolean; dispose(): void } {
	let preferences = initialPreferences;
	const registry = ctx.modelRegistry;
	const getModels = () => ctx.scopedModels.length
		? ctx.scopedModels.map(({ model }) => registry.find?.(model.provider, model.id) ?? model)
		: registry.getAvailable();
	let models = getModels();

	const input = new Input();
	const border = new DynamicBorder(text => theme.fg("border", text));
	let provider: string | undefined;
	let rootQuery = "";
	let items: Item[] = [];
	let index = 0;
	let start = 0;
	let rows = new Map<number, Item>();
	let error = initialError;
	let editingThinking = false;
	let focused = false;
	let drag: { source: Item; target: Item; start: number } | undefined;

	const isFavorite = (item: Item) => "model" in item && preferences.favorites.includes(item.key);
	const thinking = (model: Model<Api>) =>
		clampThinkingLevel(model, preferences.thinking?.[modelKey(model)] ?? ctx.thinkingLevel ?? "off");

	function ordered(): Model<Api>[] {
		const ranks = new Map(preferences.order.map((key, i) => [key, i]));
		return [...models].sort((a, b) =>
			(ranks.get(modelKey(a)) ?? Infinity) - (ranks.get(modelKey(b)) ?? Infinity)
			|| a.provider.localeCompare(b.provider)
			|| (a.rank ?? 0) - (b.rank ?? 0)
			|| a.id.localeCompare(b.id));
	}

	function filter(keep?: string): void {
		const query = input.getValue().trim();
		const available = ordered().filter(model =>
			provider ? model.provider === provider : Boolean(query) || preferences.favorites.includes(modelKey(model)));
		let matches = fuzzyFilter(
			available,
			query,
			model => `${modelKey(model)} ${model.name}${model.label ? ` ${model.label}` : ""}`,
			model => (model.rank ?? 0) * RANK_SEARCH_PENALTY,
		);
		if (provider && query) {
			const matching = new Set(matches);
			matches = available.filter(model => matching.has(model));
		}
		items = matches.map(model => ({ key: modelKey(model), model }));
		if (!provider) {
			const providers = [...new Set(models.map(model => model.provider))].sort();
			items.push(...fuzzyFilter(providers, query, name => name).map(name => ({ key: `provider:${name}`, provider: name })));
		}
		index = keep ? Math.max(0, items.findIndex(item => item.key === keep)) : 0;
	}

	function change(update: (data: Preferences) => void, keep: string): boolean {
		try {
			const next = readPreferences();
			update(next);
			savePreferences(next);
			preferences = next;
			error = "";
		} catch (cause) {
			error = `Could not save: ${errorMessage(cause)}`;
			return false;
		}
		filter(keep);
		return true;
	}

	function move(source: Item, target: Item): void {
		if (!("model" in source) || !("model" in target) || source.key === target.key) return;
		const keys = ordered().map(modelKey);
		const from = keys.indexOf(source.key);
		const to = keys.indexOf(target.key);
		keys.splice(from, 1);
		keys.splice(to, 0, source.key);
		change(data => {
			data.order = [...keys, ...data.order.filter(key => !keys.includes(key))];
		}, source.key);
	}

	const finish = (value: SelectedModelChoice | undefined) => {
		refresh.abort();
		done(value);
	};

	function activate(saveDefault = false): void {
		const item = items[index];
		if (!item || (saveDefault && !("model" in item))) return;
		if ("model" in item) {
			const level = isFavorite(item) ? thinking(item.model) : undefined;
			if (level !== undefined && preferences.thinking?.[item.key] !== level) {
				if (!change(data => { data.thinking = { ...data.thinking, [item.key]: level }; }, item.key)) {
					return;
				}
			}
			finish({ model: item.model, thinking: level, saveDefault });
			return;
		}
		rootQuery = input.getValue();
		provider = item.provider;
		input.setValue("");
		filter();
	}

	function stopEditingThinking(): void {
		editingThinking = false;
		input.focused = focused;
	}

	function back(): void {
		if (editingThinking) {
			stopEditingThinking();
			return;
		}
		if (!provider) {
			finish(undefined);
			return;
		}
		const key = `provider:${provider}`;
		provider = undefined;
		input.setValue(rootQuery);
		filter(key);
	}

	filter();

	async function refreshModels(): Promise<void> {
		if (!registry.refresh) return;
		try {
			await registry.refresh({ signal: refresh.signal });
		} catch {
			// The cached list stays usable offline.
			return;
		}
		if (refresh.signal.aborted) return;
		const keep = items[index]?.key;
		models = getModels();
		filter(keep);
		drag = undefined;
		if (editingThinking && keep !== items[index]?.key) {
			stopEditingThinking();
		}
		tui.requestRender();
	}
	void refreshModels();

	return {
		dispose() {
			refresh.abort();
		},
		get focused() {
			return focused;
		},
		set focused(value) {
			focused = value;
			input.focused = value && !editingThinking;
		},
		invalidate() {
			input.invalidate();
			border.invalidate();
		},
		render(width) {
			const lines = [...border.render(width), ""];
			if (provider) lines.push(theme.fg("muted", provider));
			lines.push(...input.render(width), "");
			const maxVisible = Math.max(1, Math.min(10, tui.terminal.rows - 12));
			start = drag?.start ?? Math.max(0, Math.min(index - Math.floor(maxVisible / 2), items.length - maxVisible));
			rows = new Map();
			let section = "";
			const modelSection = input.getValue().trim() ? "Models" : "Favorites";
			const labelWidth = Math.min(
				Math.max(0, width - 11),
				Math.max(0, ...items.map(item => "model" in item ? visibleWidth(modelDisplay(item.model)) + 2 : 0)),
			);
			for (let i = start; i < Math.min(start + maxVisible, items.length); i++) {
				const item = items[i]!;
				if (!provider) {
					const next = "provider" in item ? "Providers" : modelSection;
					if (section !== next) {
						lines.push(theme.fg("muted", next));
						section = next;
					}
				}
				const cursor = i === index ? "→ " : "  ";
				const current = ctx.model && ("model" in item ? modelKey(ctx.model) === item.key : ctx.model.provider === item.provider);
				const label = "model" in item ? modelDisplay(item.model) : item.provider;
				let text = cursor + label;
				let suffix = "";
				if ("model" in item && isFavorite(item)) {
					text = truncateToWidth(text, labelWidth);
					const activeThinkingEdit = i === index && editingThinking;
					const levelText = activeThinkingEdit ? `[${thinking(item.model)}]` : thinking(item.model);
					const pad = " ".repeat(Math.max(1, labelWidth - visibleWidth(text) + 2));
					suffix = pad + theme.fg(activeThinkingEdit ? "accent" : "muted", levelText);
				}
				rows.set(lines.length, item);
				const color = current ? "success" : i === index || drag?.target.key === item.key ? "accent" : "text";
				lines.push(theme.fg(color, text) + suffix);
			}
			if (!items.length) lines.push(theme.fg("muted", "  No matching models"));
			if (items.length > maxVisible) lines.push(theme.fg("muted", `  (${index + 1}/${items.length})`));
			if (error) lines.push(theme.fg("error", error));
			const saveKeys = kb.getKeys("app.models.save").join("/").replace(/\b\w/g, letter => letter.toUpperCase());
			const saveHint = saveKeys && items[index] && "model" in items[index] ? ` · ${saveKeys} default` : "";
			const footerHint = editingThinking
				? `↑↓ thinking · ← model · Enter select${saveHint} · Esc back`
				: `Enter select${saveHint} · Esc ${provider ? "back" : "cancel"} · Ctrl+D favorite${items[index] && isFavorite(items[index]) ? " · → thinking" : ""}`;
			lines.push("", theme.fg("dim", footerHint), ...border.render(width));
			return lines.map(line => truncateToWidth(line, width));
		},
		handleInput(data) {
			if (drag) {
				if (kb.matches(data, "tui.select.cancel")) drag = undefined;
				else return;
			}
			if (kb.matches(data, "tui.select.cancel")) {
				back();
			} else if (kb.matches(data, "tui.select.confirm")) {
				activate();
			} else if (kb.matches(data, "app.models.save")) {
				activate(true);
			} else if (kb.matches(data, "tui.input.tab")) {
				stopEditingThinking();
				index = 0;
			} else if (matchesKey(data, Key.right) && items[index] && isFavorite(items[index])) {
				editingThinking = true;
				input.focused = false;
			} else if (editingThinking && matchesKey(data, Key.left)) {
				stopEditingThinking();
			} else if (editingThinking) {
				const item = items[index];
				if (item && "model" in item && (kb.matches(data, "tui.select.up") || kb.matches(data, "tui.select.down"))) {
					const levels = getSupportedThinkingLevels(item.model);
					const delta = kb.matches(data, "tui.select.up") ? 1 : -1;
					const next = Math.max(0, Math.min(levels.length - 1, levels.indexOf(thinking(item.model)) + delta));
					if (levels[next] && levels[next] !== thinking(item.model)) {
						change(prefs => { prefs.thinking = { ...prefs.thinking, [item.key]: levels[next]! }; }, item.key);
					}
				}
			} else if (matchesKey(data, Key.ctrl("d"))) {
				const item = items[index];
				if (item && "model" in item) {
					change(prefs => {
						if (prefs.favorites.includes(item.key)) {
							prefs.favorites = prefs.favorites.filter(key => key !== item.key);
						} else {
							prefs.favorites.push(item.key);
							prefs.thinking = { ...prefs.thinking, [item.key]: thinking(item.model) };
						}
					}, item.key);
				}
			} else if (matchesKey(data, Key.alt("up")) || matchesKey(data, Key.alt("down"))) {
				const target = index + (matchesKey(data, Key.alt("up")) ? -1 : 1);
				if (items[index] && items[target]) move(items[index], items[target]);
			} else if (kb.matches(data, "tui.select.up") || kb.matches(data, "tui.select.down")) {
				if (items.length) {
					const delta = kb.matches(data, "tui.select.up") ? -1 : 1;
					index = (index + delta + items.length) % items.length;
				}
			} else {
				const query = input.getValue();
				input.handleInput(data);
				if (input.getValue() !== query) filter();
			}
			tui.requestRender();
		},
		handleMouse(event) {
			if (drag) {
				if (event.type === "drag") {
					const target = rows.get(event.y);
					if (target && "model" in target) drag.target = target;
					return { handled: true, render: true };
				}
				if (event.type === "release") {
					const { source, target } = drag;
					drag = undefined;
					move(source, target);
					return { handled: true, render: true };
				}
				return { handled: true };
			}
			if (event.type === "wheel") {
				stopEditingThinking();
				index = Math.max(0, Math.min(items.length - 1, index + (event.wheelDelta ?? 0)));
				return { handled: true, render: true };
			}
			const item = rows.get(event.y);
			if (!item || event.button !== "left") return undefined;
			if (event.type === "press") {
				stopEditingThinking();
				index = items.indexOf(item);
				if ("model" in item) {
					drag = { source: item, target: item, start };
					return { capture: true, focus: true };
				}
				return { handled: true, focus: true };
			}
			if (event.type === "click") return { handled: true };
			return undefined;
		},
	};
}

async function applySelectedModel(pi: ExtensionAPI, ctx: ExtensionContext, selected: SelectedModelChoice): Promise<void> {
	if (!(await pi.setModel(selected.model))) {
		ctx.ui.notify(`No authentication configured for ${selected.model.provider}.`, "error");
		return;
	}
	if (selected.thinking !== undefined) {
		pi.setThinkingLevel(selected.thinking);
	}
	if (!selected.saveDefault) return;
	const settings = SettingsManager.create(ctx.cwd, getAgentDir(), { projectTrusted: false });
	settings.setDefaultModelAndProvider(selected.model.provider, selected.model.id);
	if (selected.thinking !== undefined) {
		settings.setDefaultThinkingLevel(selected.thinking);
	}
	await settings.flush();
	const [failure] = settings.drainErrors();
	if (failure) throw new Error(`Could not save default model: ${failure.error.message}`);
	ctx.ui.notify(`Default model: ${modelKey(selected.model)}`, "info");
}

export default function modelSelector(pi: ExtensionAPI): void {
	let open = false;
	let restoreEditor: (() => void) | undefined;

	async function show(ctx: ExtensionContext): Promise<void> {
		if (open) return;
		open = true;
		const refresh = new AbortController();
		try {
			let preferences: Preferences = { favorites: [], order: [] };
			let initialError = "";
			try {
				preferences = readPreferences();
			} catch (cause) {
				initialError = `Preferences not loaded: ${errorMessage(cause)}`;
				ctx.ui.notify(`Model selector: ${initialError}`, "warning");
			}
			const selected = await ctx.ui.custom<SelectedModelChoice | undefined>((tui, theme, kb, done) =>
				createModelPickerComponent(ctx, preferences, initialError, refresh, tui, theme, kb, done));
			if (selected) {
				await applySelectedModel(pi, ctx, selected);
			}
		} catch (error) {
			ctx.ui.notify(`Model selector: ${errorMessage(error)}`, "error");
		} finally {
			refresh.abort();
			open = false;
		}
	}

	pi.on("session_start", (_event, ctx) => {
		restoreEditor?.();
		if (ctx.mode !== "tui") return;
		const previousFactory = ctx.ui.getEditorComponent();
		const factory: NonNullable<typeof previousFactory> = (tui, theme, kb) => {
			const editor = previousFactory
				? previousFactory(tui, theme, kb)
				: new CustomEditor(tui, theme, kb, { embedWorkingStatus: true });
			const handleInput = editor.handleInput;
			editor.handleInput = (data: string) => {
				if (kb.matches(data, "app.model.select")) {
					void show(ctx);
					return;
				}
				// Inspect the final command after autocomplete. Pi replaces onSubmit between prompts,
				// so wrap it only for the duration of this input event.
				runWithSubmitInterceptor(
					editor,
					text => {
						if (text.trim() !== "/model") return false;
						void show(ctx);
						return true;
					},
					() => handleInput.call(editor, data),
				);
			};
			return editor;
		};
		ctx.ui.setEditorComponent(factory);
		restoreEditor = () => {
			if (ctx.ui.getEditorComponent() === factory) {
				ctx.ui.setEditorComponent(previousFactory);
			}
		};
	});

	pi.on("session_shutdown", () => {
		restoreEditor?.();
		restoreEditor = undefined;
	});
}
