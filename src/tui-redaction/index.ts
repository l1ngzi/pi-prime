import { stripVTControlCharacters } from "node:util";
import type { AgentToolResult, ExtensionAPI, KeybindingHints, Theme, ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import { Container, getCapabilities, Text, type Component } from "@earendil-works/pi-tui";
import { COLLAPSED_ARGS_CHARS, FALLBACK_PREVIEW_LINES, collectSensitiveEnvValues, isSensitiveKeyName } from "./patterns.ts";
import { redactArgs, redactSecrets, redactToolResult } from "./scanner.ts";

export { collectSensitiveEnvValues, isSensitiveKeyName, redactSecrets, redactToolResult };

function sanitizeDisplayText(text: string): string {
	return stripVTControlCharacters(text)
		.replace(/\r\n/g, "\n")
		.replace(/\r/g, "")
		.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
}

function renderFallbackCall(name: string, args: unknown, theme: Theme, expanded: boolean): Component {
	const header = theme.fg("toolTitle", theme.bold(name));
	if (args == null) return new Text(header, 0, 0);
	const entries =
		typeof args === "object" && !Array.isArray(args)
			? Object.entries(args as Record<string, unknown>)
			: [["args", args] as const];
	if (entries.length === 0) return new Text(header, 0, 0);
	if (expanded) {
		const lines = entries.map(([key, value]) => {
			let text: string;
			if (typeof value === "string") {
				text = value;
			} else {
				try {
					text = JSON.stringify(value, null, 2) ?? String(value);
				} catch {
					text = String(value);
				}
			}
			const clean = sanitizeDisplayText(text).replace(/\t/g, "   ");
			return `  ${key}: ${clean.split("\n").join("\n    ")}`;
		});
		return new Text(`${header}\n${theme.fg("muted", lines.join("\n"))}`, 0, 0);
	}
	const pairs = entries
		.map(([key, value]) => {
			let encoded: string;
			try {
				encoded = JSON.stringify(value) ?? String(value);
			} catch {
				encoded = String(value);
			}
			return `${key}=${sanitizeDisplayText(encoded)}`;
		})
		.join(" ");
	const preview = pairs.length > COLLAPSED_ARGS_CHARS ? `${pairs.slice(0, COLLAPSED_ARGS_CHARS - 3)}...` : pairs;
	return new Text(`${header} ${theme.fg("muted", preview)}`, 0, 0);
}

function renderFallbackResult(
	result: AgentToolResult<unknown>,
	options: ToolRenderResultOptions,
	theme: Theme,
	context: Pick<KeybindingHints, "keyHint"> & { isError: boolean; showImages?: boolean },
): Component {
	const rawText = result.content
		.filter((c): c is { type: "text"; text: string } => c.type === "text")
		.map(c => c.text)
		.join("\n");
	const output = sanitizeDisplayText(rawText);
	const images = result.content.filter((c): c is { type: "image"; mimeType: string; data: string } => c.type === "image");
	const canShowImages = (context.showImages ?? true) && Boolean(getCapabilities().images);
	const imagePlaceholders =
		images.length > 0 && !canShowImages ? images.map(img => `[image: ${img.mimeType}]`) : [];
	const combinedOutput = [output, ...imagePlaceholders].filter(Boolean).join("\n");
	if (!combinedOutput) {
		return new Container();
	}
	const lines = combinedOutput.split("\n");
	const displayLines = options.expanded ? lines : lines.slice(0, FALLBACK_PREVIEW_LINES);
	const remaining = lines.length - displayLines.length;
	const color = context.isError ? "error" : "toolOutput";
	let text = displayLines.map(line => theme.fg(color, line)).join("\n");
	if (remaining > 0) {
		text += `${theme.fg("muted", `\n... (${remaining} more lines,`)} ${context.keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
	}
	return new Text(text, 0, 0);
}

// Track wrapped -> inner component so stateful downstream renderers receive their own `lastComponent`
// while any throw inside `component.render(width)` still falls back to redacted output.
const innerComponents = new WeakMap<Component, Component>();

function guardComponent(inner: Component, fallback: () => Component): Component {
	let failed = false;
	let fallbackComp: Component | undefined;
	const proxy: Component = {
		render(width: number) {
			if (!failed) {
				try {
					return inner.render(width);
				} catch {
					failed = true;
				}
			}
			fallbackComp ??= fallback();
			return fallbackComp.render(width);
		},
		invalidate() {
			if (failed) {
				fallbackComp?.invalidate?.();
			} else {
				try {
					inner.invalidate?.();
				} catch {
					failed = true;
				}
			}
		},
		...(inner.handleInput
			? {
					handleInput(data) {
						if (!failed) {
							try {
								inner.handleInput?.(data);
							} catch {
								failed = true;
							}
						}
					},
				}
			: {}),
		...(inner.handleMouse
			? {
					handleMouse(event) {
						if (!failed) {
							try {
								return inner.handleMouse?.(event);
							} catch {
								failed = true;
							}
						}
						return undefined;
					},
				}
			: {}),
	};
	innerComponents.set(proxy, inner);
	return proxy;
}

function unwrapLastComponent(component: Component | undefined): Component | undefined {
	return component ? (innerComponents.get(component) ?? component) : undefined;
}

export default function tuiRedaction(pi: ExtensionAPI): void {
	if (process.env.PI_PRIME_REDACT_TUI === "0") return;
	pi.registerToolRenderer((name, next) => {
		const renderers = next();
		const innerCall = renderers?.renderCall;
		const innerResult = renderers?.renderResult;
		return {
			...renderers,
			renderCall(args, theme, context) {
				const expanded = Boolean(context?.expanded);
				let safeArgs: unknown;
				try {
					safeArgs = redactArgs(args);
				} catch {
					return new Text(theme.fg("toolTitle", theme.bold(name)), 0, 0);
				}
				const safeContext =
					context && typeof context === "object"
						? { ...context, args: safeArgs, lastComponent: unwrapLastComponent(context.lastComponent) }
						: context;
				const fallback = () => renderFallbackCall(name, safeArgs, theme, expanded);
				if (innerCall) {
					try {
						return guardComponent(innerCall(safeArgs, theme, safeContext as never), fallback);
					} catch {
						return fallback();
					}
				}
				return fallback();
			},
			renderResult(result, options, theme, context) {
				let redacted: AgentToolResult<unknown>;
				let safeArgs: unknown;
				try {
					redacted = redactToolResult(result);
					safeArgs = redactArgs(context?.args);
				} catch {
					return new Text(theme.fg("muted", "[Tool output hidden]"), 0, 0);
				}
				const safeContext =
					context && typeof context === "object"
						? { ...context, args: safeArgs, lastComponent: unwrapLastComponent(context.lastComponent) }
						: context;
				const fallback = () => renderFallbackResult(redacted, options, theme, safeContext);
				if (innerResult) {
					try {
						return guardComponent(innerResult(redacted, options, theme, safeContext as never), fallback);
					} catch {
						// Never let a downstream renderer crash fall back to Pi's unredacted raw result.
						return fallback();
					}
				}
				return fallback();
			},
		};
	});
}
