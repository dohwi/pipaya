/**
 * Which company made a model, guessed from its id or name, for the logo beside it. Shared by the server (agent CLI models,
 * whose ids carry the maker: `agy-1/claude-opus-5-5`) and `client/src/lib/brand.ts` (every other model).
 *
 * Ids follow OpenRouter's `maker/model` shape (`z-ai/glm-4.6`, `moonshotai/kimi-k2`, `meta-llama/...`), so the maker prefix
 * is enough for most. Order matters: the first match wins. Each id is a mark the apps bundle (`BRAND_MARKS`).
 */
export const MODEL_MAKERS = [
	[/claude|anthropic|opus|sonnet|haiku/i, "claude"],
	[/gpt|^o\d|\bo\d-|codex|openai|chatgpt/i, "openai"],
	[/gemini|gemma|google/i, "gemini"],
	[/grok|x-?ai/i, "grok"],
	[/deepseek/i, "deepseek"],
	[/qwen|qwq|alibaba/i, "qwen"],
	[/mistral|mixtral|codestral|devstral|magistral|ministral|pixtral/i, "mistral"],
	[/llama|\bmeta\b/i, "meta"],
	[/glm|z-ai|zhipu|\bz\.ai\b/i, "zai"],
	[/kimi|moonshot/i, "moonshot"],
	[/minimax|\babab/i, "minimax"],
	[/nvidia|nemotron/i, "nvidia"],
	[/perplexity|\bsonar/i, "perplexity"],
	[/cohere|\bcommand\b|command-[ar]/i, "cohere"],
	[/microsoft|\bphi-?\d|\bwizardlm/i, "microsoft"],
	[/amazon|\bnova\b|nova-|bedrock/i, "amazon"],
	[/hunyuan|tencent/i, "tencent"],
	[/bytedance|doubao|\bseed\b|seed-/i, "bytedance"],
	[/xiaomi|\bmimo/i, "xiaomi"],
	[/stepfun|\bstep-/i, "stepfun"],
] as const satisfies readonly (readonly [RegExp, string])[];

export type ModelMaker = (typeof MODEL_MAKERS)[number][1];

/** The first of `texts` that names a maker decides; null when none does. */
export function modelMakerOf(...texts: (string | null | undefined)[]): ModelMaker | null {
	for (const text of texts) {
		if (!text) continue;
		for (const [re, maker] of MODEL_MAKERS) if (re.test(text)) return maker;
	}
	return null;
}
