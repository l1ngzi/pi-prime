import { contentText, type ToolResultMessage } from "@earendil-works/pi-ai";

// Nested records contain call provenance, not the nested tools' full results.
// Share this representation between compaction and exact history retrieval.
export function toolResultText(message: ToolResultMessage): string {
	const nested = message.nestedCalls;
	const lines = [`[${message.toolName}${message.isError ? "; error" : ""}]`];
	if (nested) {
		lines.push(nested.complete ? "[nested calls]" : "[nested calls; partial record]");
		nested.calls.forEach(call => {
			const args = call.arguments === undefined ? "arguments omitted" : JSON.stringify(call.arguments);
			const error = call.error ? ` ${call.error}` : "";
			lines.push(`${call.name}(${args}) [${call.status}]${error}`);
		});
	}
	lines.push(contentText(message.content, "\n"));
	return lines.filter(Boolean).join("\n");
}
