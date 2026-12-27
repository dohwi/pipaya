import { THINKING_LEVELS, type ModelInfo, type ThinkingLevel } from "./types";

type ThinkingModel = Pick<ModelInfo, "reasoning" | "thinkingLevels">;
type StartingThinkingModel = ThinkingModel & Pick<ModelInfo, "defaultThinkingLevel">;

/** Ordered thinking levels accepted by `model`, or all levels when the model has no restricted list. */
export function availableThinkingLevels(model: Pick<ModelInfo, "thinkingLevels"> | undefined): ThinkingLevel[] {
  return model?.thinkingLevels?.length ? THINKING_LEVELS.filter((l) => model.thinkingLevels.includes(l)) : [...THINKING_LEVELS];
}

/**
 * Clamp `level` to the strengths `model` actually accepts, picking the nearest higher supported level (or the highest
 * available one) when `level` is unsupported. Models without reasoning or a restricted list pass through unchanged.
 */
export function clampThinkingLevel(level: ThinkingLevel, model: ThinkingModel | undefined): ThinkingLevel {
  if (!model?.reasoning || !model.thinkingLevels?.length) return level;
  const supported = availableThinkingLevels(model);
  if (!supported.length || supported.includes(level)) return level;
  const i = THINKING_LEVELS.indexOf(level);
  return supported.find((l) => THINKING_LEVELS.indexOf(l) >= i) ?? supported[supported.length - 1]!;
}

/** Step through the model's advertised levels, wrapping in either direction and skipping gaps. */
export function stepThinkingLevel(level: ThinkingLevel, model: Pick<ModelInfo, "thinkingLevels"> | undefined, dir: 1 | -1): ThinkingLevel | undefined {
  if (!model?.thinkingLevels?.length) return undefined;
  const own = availableThinkingLevels(model);
  if (own.length < 2) return undefined;
  const at = THINKING_LEVELS.indexOf(level);
  if (dir === 1) return own.find((l) => THINKING_LEVELS.indexOf(l) > at) ?? own[0];
  return own.filter((l) => THINKING_LEVELS.indexOf(l) < at).at(-1) ?? own.at(-1);
}

/** Starting thinking level when switching to `model` (its own default, else `fallback`), clamped to what it supports. */
export function startingThinkingLevel(model: StartingThinkingModel | undefined, fallback: ThinkingLevel = "medium"): ThinkingLevel | undefined {
  if (!model?.reasoning) return undefined;
  return clampThinkingLevel(model.defaultThinkingLevel ?? fallback, model);
}

/** Serialise async tasks in arrival order without letting a failed task block later ones. */
export function createSerialQueue(): <T>(task: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(task: () => Promise<T>): Promise<T> => {
    const run = tail.then(task, task);
    tail = run.catch(() => {});
    return run;
  };
}
