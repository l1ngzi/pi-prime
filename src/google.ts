import { getApiProvider, InMemoryCredentialStore, registerApiProvider, type AnyModel, type Api, type Model } from "@earendil-works/pi-ai/compat";
import { ModelRuntime, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { GOOGLE_INTERACTIONS_API, stream, streamSimple, type GoogleInteractionsOptions } from "./google-interactions-api.ts";

export function toInteractionsModel(model: Model<Api>): Model<Api>;
export function toInteractionsModel(model: AnyModel): AnyModel;
export function toInteractionsModel(model: AnyModel): AnyModel {
	return (model.type === undefined || model.type === "chat") && model.api === "google-generative-ai"
		? { ...model, api: GOOGLE_INTERACTIONS_API } : model;
}

export default async function google(pi: ExtensionAPI): Promise<void> {
	const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
	const provider = runtime.getProvider("google");
	if (!provider) throw new Error("Built-in Google provider is unavailable.");
	if (!getApiProvider(GOOGLE_INTERACTIONS_API)) registerApiProvider({ api: GOOGLE_INTERACTIONS_API, stream, streamSimple });
	pi.registerProvider({
		...provider,
		getModels: () => provider.getModels().map(model => toInteractionsModel(model)),
		getAllModels: () => (provider.getAllModels?.() ?? provider.getModels()).map(toInteractionsModel),
		stream(model, context, options) {
			return model.api === GOOGLE_INTERACTIONS_API ? stream(model, context, options as GoogleInteractionsOptions) : provider.stream(model, context, options);
		},
		streamSimple(model, context, options) {
			return model.api === GOOGLE_INTERACTIONS_API ? streamSimple(model, context, options) : provider.streamSimple(model, context, options);
		},
	});
}
