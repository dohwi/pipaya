import type { Api, Model, Provider } from "@earendil-works/pi-ai";

// Pi 1.11 dropped these ids from both catalogs. Keep Pi 1.10's request limits, effort and pricing for
// saved references, including defaults that the picker resolves from the list of available models.
const previous = [
	["gpt-5", "GPT-5", 1.25, 10, 0.125],
	["gpt-5-mini", "GPT-5 Mini", 0.25, 2, 0.025],
	["gpt-5-nano", "GPT-5 Nano", 0.05, 0.4, 0.005],
	["gpt-5-pro", "GPT-5 Pro", 15, 120, 0],
	["o3", "o3", 2, 8, 0.5],
	["o3-pro", "o3-pro", 20, 80, 0],
] as const;

/** Append missing entries only to Pi's own providers. Never patch a user connection with the same id. */
export function withLegacyResponses(provider: Provider): Provider {
	const id = provider.id;
	if (id !== "openai" && id !== "azure") return provider;
	const current = provider.getModels();
	const missing = previous.filter(([key]) => !current.some(m => m.id === key)).map(row => legacyModel(id, row));
	if (!missing.length) return provider;
	const models = [...current, ...missing];
	const all = [...(provider.getAllModels?.() ?? current), ...missing];
	return { ...provider, getModels: () => models, getAllModels: () => all };
}

function legacyModel(provider: "openai" | "azure", row: typeof previous[number]): Model<Api> {
	const [id, name, input, output, cacheRead] = row;
	const azure = provider === "azure", gpt = id.startsWith("gpt-"), pro = id === "gpt-5-pro";
	const resize = { maxWidth: 2000, maxHeight: 2000, maxBytes: 4_718_592, jpegQuality: 80 };
	return {
		type: "chat", provider, id, name, reasoning: true, input: ["text", "image"],
		api: azure ? "azure-openai-responses" : "openai-responses", baseUrl: azure ? "" : "https://api.openai.com/v1",
		contextWindow: gpt ? 400_000 : 200_000, maxTokens: gpt ? 128_000 : 100_000,
		cost: { input, output, cacheRead, cacheWrite: 0 },
		inputLimits: azure ? { images: { resize } } : { maxRequestBytes: 536_870_912, images: { maxPerRequest: 1500, resize } },
		compat: { ...(!azure && { supportsStrictMode: true }), ...(gpt && { supportsOpenAIGrammarTools: true }) },
		thinkingLevelMap: azure ? (gpt ? { off: null } : undefined) : {
			off: null, minimal: gpt && !pro ? "minimal" : null, low: pro ? null : "low", medium: pro ? null : "medium", high: "high", xhigh: null, max: null,
		},
	};
}
