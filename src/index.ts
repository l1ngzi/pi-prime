import { getReadmePath, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import modelSelector from "./model-selector.ts";
import tps from "./tps.ts";
import openRouter from "./openrouter.ts";
import { providerCatalog } from "./provider-catalog.ts";
import google from "./google.ts";
import compact from "./compact.ts";
import tuiRedaction from "./tui-redaction.ts";
import primeTools from "./tools.ts";
import spawnAgent from "./review/index.ts";

const PROMPT_GUIDELINES = [
	"Deliver the intended result in the form the request, history, and project instructions call for, completing the implied work within scope. Distinguish what the task requires from what a proposed solution presupposes.",
	"Preserve user work and keep secrets out of commits and shared outputs. Push, publish, send, or make destructive changes only as authorized.",
	"Once the evidence warrants a step, take it and let the result test your assumptions. Where uncertainty could change the answer or next action, seek the observation or calculation that distinguishes plausible alternatives. If inquiry stalls or local gains fail to advance the objective, widen the frame and test a competing hypothesis.",
	"Verify the result in its intended setting against any prescribed form or governing specification. For code changes, trace behavior to its source, exercise the normal entry point, and carry intended contract changes through affected callers and tests. Report observed results and any uncertainty that affects use.",
];

export default async function piPrime(pi: ExtensionAPI): Promise<void> {
	pi.on("before_agent_start", ({ systemPromptOptions }) => {
		systemPromptOptions.promptGuidelines.push(...PROMPT_GUIDELINES);
		systemPromptOptions.sections.docs ??= `Pi documentation (read only when asked about the pi harness itself): ${getReadmePath()}`;
	});
	modelSelector(pi);
	tuiRedaction(pi);
	compact(pi);
	const catalog = providerCatalog();
	try {
		await openRouter(pi, catalog).catch(error => {
			console.warn("[pi-prime] OpenRouter transport enhancements could not initialize. Pi's provider remains available:", error);
		});
		await google(pi, catalog).catch(error => {
			console.warn("[pi-prime] Google Interactions API provider could not initialize. Pi's provider remains available:", error);
		});
	} finally {
		await catalog.then(runtime => runtime.dispose?.()).catch(() => {});
	}
	tps(pi);
	primeTools(pi);
	spawnAgent(pi);
}
