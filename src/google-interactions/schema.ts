import { clampThinkingLevel, type ModelThinkingLevel, type Tool } from "@earendil-works/pi-ai";
import { isRecord } from "../utils.ts";
import {
	geminiMajorVersion,
	type ChatModel, type GoogleInteractionsThinkingLevel, type WireFunctionTool,
} from "./types.ts";

const unsupportedStrictKeys = ["$ref", "$defs", "definitions", "allOf", "oneOf", "patternProperties", "dependentSchemas",
	"dependencies", "unevaluatedProperties", "propertyNames", "contains", "prefixItems", "not", "if", "then", "else"];
const nameMaps = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas", "dependencies"]);
const subschemas = new Set(["additionalProperties", "unevaluatedProperties", "propertyNames", "items", "prefixItems", "additionalItems",
	"unevaluatedItems", "contains", "allOf", "anyOf", "oneOf", "not", "if", "then", "else", "contentSchema"]);

function rewriteConstAsEnum(schema: unknown): unknown {
	if (Array.isArray(schema)) return schema.map(rewriteConstAsEnum);
	if (!isRecord(schema)) return schema;
	return Object.fromEntries(Object.entries(schema).map(([key, value]) => {
		if (key === "const" && schema.enum === undefined && (typeof value === "string" || typeof value === "number")) return ["enum", [value]];
		if (nameMaps.has(key) && isRecord(value)) {
			return [key, Object.fromEntries(Object.entries(value).map(([name, property]) => [name, rewriteConstAsEnum(property)]))];
		}
		return [key, subschemas.has(key) ? rewriteConstAsEnum(value) : value];
	}));
}

function allowsNull(schema: unknown): boolean {
	return isRecord(schema) && (schema.type === "null" || (Array.isArray(schema.type) && schema.type.includes("null"))
		|| schema.const === null || (Array.isArray(schema.enum) && schema.enum.includes(null))
		|| (Array.isArray(schema.anyOf) && schema.anyOf.some(allowsNull)));
}

class UnsupportedSchema extends Error {}

function makeStrict(schema: unknown): void {
	if (!isRecord(schema)) throw new UnsupportedSchema("boolean schemas are unsupported");
	const key = unsupportedStrictKeys.find(key => schema[key] !== undefined);
	if (key) throw new UnsupportedSchema(`${key} schemas are unsupported`);
	if (schema.type === undefined && schema.anyOf === undefined && schema.enum === undefined) throw new UnsupportedSchema("schemas without a type are unsupported");
	if (schema.anyOf !== undefined) {
		if (!Array.isArray(schema.anyOf) || !schema.anyOf.length) throw new UnsupportedSchema("anyOf must contain at least one schema");
		for (const variant of schema.anyOf) {
			if (isRecord(variant)) {
				const types = Array.isArray(variant.type) ? variant.type : [variant.type];
				if (types.includes("object") || types.includes("array") || variant.properties !== undefined || variant.items !== undefined) {
					throw new UnsupportedSchema("object and array unions are unsupported");
				}
			}
			makeStrict(variant);
		}
	}
	if (schema.items !== undefined) {
		if (Array.isArray(schema.items)) throw new UnsupportedSchema("tuple schemas are unsupported");
		makeStrict(schema.items);
	}
	if (schema.type !== "object") {
		if (schema.properties !== undefined) throw new UnsupportedSchema("properties require type object");
		return;
	}
	if (schema.additionalProperties !== undefined && schema.additionalProperties !== false) throw new UnsupportedSchema("schema-valued or true additionalProperties is unsupported");
	if (schema.properties !== undefined && !isRecord(schema.properties)) throw new UnsupportedSchema("object properties must be a schema map");
	if (schema.required !== undefined && (!Array.isArray(schema.required) || schema.required.some(key => typeof key !== "string"))) {
		throw new UnsupportedSchema("object required must be a string array");
	}
	const properties = schema.properties ?? {};
	const keys = Object.keys(properties), required = new Set(schema.required);
	if ([...required].some(key => !Object.hasOwn(properties, key))) throw new UnsupportedSchema("required contains an unknown property");
	for (const [name, property] of Object.entries(properties)) {
		makeStrict(property);
		if (!required.has(name) && !allowsNull(property)) properties[name] = { anyOf: [property, { type: "null" }] };
	}
	schema.required = keys;
	schema.additionalProperties = false;
}

export function toolParameters(tool: Tool, supported: boolean): { parameters: unknown; strict: boolean } {
	const sampling = tool.constrainedSampling;
	if (sampling && sampling.type === "json_schema") {
		try {
			if (!supported) throw new UnsupportedSchema("strict tools are unsupported");
			const schema = structuredClone(tool.parameters);
			if (!isRecord(schema) || schema.type !== "object") throw new UnsupportedSchema("root schema must have type object");
			makeStrict(schema);
			return { parameters: rewriteConstAsEnum(schema), strict: true };
		} catch (error) {
			if (!(error instanceof UnsupportedSchema)) throw error;
			if (sampling.strict === "require") throw new Error(`Tool "${tool.name}" requires JSON-schema constrained sampling, but ${error.message}.`);
		}
	}
	return { parameters: rewriteConstAsEnum(tool.parameters), strict: false };
}

function defaultThinkingLevelMap(modelId: string): Partial<Record<ModelThinkingLevel, GoogleInteractionsThinkingLevel | null>> | undefined {
	const major = geminiMajorVersion({ id: modelId } as ChatModel);
	if (major !== undefined && major >= 4) {
		const xhigh = /gemini(?:-live)?-4(?:\.\d+)?-(?:neon|hydrogen)(?:$|[^a-z0-9])/i.test(modelId) ? "xhigh" : null;
		return { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh, max: null };
	}
	if (major === 3) {
		if (/gemini(?:-live)?-3(?:\.0)?-pro(?:$|[^a-z0-9])/i.test(modelId)) {
			return { off: null, minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: null };
		}
		const noMinimal = /gemini(?:-live)?-3(?:\.\d+-pro|\.(?:[7-9]|\d{2,})-flash)(?:$|[^a-z0-9])/i.test(modelId);
		return { off: null, minimal: noMinimal ? null : "minimal", low: "low", medium: "medium", high: "high", xhigh: null, max: null };
	}
	if (/gemini-helium(?:$|[^a-z0-9])/i.test(modelId)) {
		return { off: null, minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: null };
	}
	if (/gemini-(?:pro|flash)-latest(?:$|[^a-z0-9])/i.test(modelId)) {
		return { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null };
	}
	if (/gemini-flash-lite-latest(?:$|[^a-z0-9])/i.test(modelId)) {
		return { off: null, minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: null, max: null };
	}
	if (/gemini-2\.5-/i.test(modelId)) {
		return { minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null };
	}
	return undefined;
}

export function withGoogleThinkingDefaults<T extends ChatModel>(model: T): T {
	const defaults = defaultThinkingLevelMap(model.id);
	if (!defaults) return model;
	const merged: NonNullable<ChatModel["thinkingLevelMap"]> = { ...defaults };
	for (const [key, value] of Object.entries(model.thinkingLevelMap ?? {})) {
		if (value !== undefined) merged[key as ModelThinkingLevel] = value;
	}
	return { ...model, thinkingLevelMap: merged };
}

export function thinkingLevel(model: ChatModel, requested: ModelThinkingLevel): GoogleInteractionsThinkingLevel | undefined {
	const effective = withGoogleThinkingDefaults(model);
	const level = clampThinkingLevel(effective, requested);
	if (level === "off") return undefined;
	const resolveWire = (candidate: ModelThinkingLevel): string => {
		const mapped = effective.thinkingLevelMap?.[candidate];
		return typeof mapped === "string" ? mapped.toLowerCase() : candidate;
	};
	let value = resolveWire(level);
	if (value === "max") {
		const rawXhigh = effective.thinkingLevelMap?.xhigh;
		const xhigh = typeof rawXhigh === "string" ? rawXhigh.toLowerCase() : undefined;
		value = xhigh && xhigh !== "max" ? xhigh : "high";
	}
	switch (value) {
		case "minimal": case "low": case "medium": case "high": case "xhigh": return value;
		default: throw new Error(`Unsupported Google thinking level mapping for ${model.provider}/${model.id}: ${level} -> ${value}`);
	}
}

export function budgetLevel(budget?: number): GoogleInteractionsThinkingLevel {
	// Legacy GoogleOptions budgets use 2,048 tokens for low and 8,192 for medium.
	if (budget === undefined || budget < 0) return "medium";
	if (budget <= 1024) return "minimal";
	if (budget <= 2048) return "low";
	return budget <= 8192 ? "medium" : "high";
}

export function toWireFunctionTool(tool: Tool, strictSupported: boolean): WireFunctionTool {
	return { type: "function", name: tool.name, description: tool.description, parameters: toolParameters(tool, strictSupported).parameters };
}
