import Type, { type Static } from "typebox";
import type { ModelRegistry } from "./models.ts";
import { Thinking } from "./schemas.ts";

/**
 * A model together with the reasoning strength to run it at. The two are always chosen as a pair, so every setting
 * that picks a model (new-chat default, compaction summary) stores this one shape.
 * `thinkingLevel` is ignored by a model without reasoning; left out it means "that setting's own default".
 */
export const ModelChoice = Type.Object(
	{
		provider: Type.String({ minLength: 1 }),
		model: Type.String({ minLength: 1 }),
		thinkingLevel: Type.Optional(Thinking),
	},
	{ additionalProperties: false },
);
export type ModelChoiceValue = Static<typeof ModelChoice>;

type ModelId = { provider: string; model: string };
/** Full-form saves may retain a missing upstream model in its original slot, never assign it to another. */
export function selectableModel(reg: ModelRegistry, { provider, model }: ModelId, saved?: ModelId | null) {
	const unchanged = saved?.provider === provider && saved.model === model;
	return (unchanged || !reg.isUnavailable?.(provider, model)) && !!reg.models.getModel(provider, model);
}
