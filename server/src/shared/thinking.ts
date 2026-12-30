/**
 * Every reasoning strength a model can be asked for, weakest first.
 * Shared between `server/src/store.ts` and `client/src/lib/types.ts`.
 */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

const labels: Record<ThinkingLevel, string> = {
  off: "Off", minimal: "Minimal", low: "Low", medium: "Medium", high: "High", xhigh: "XHigh", max: "Max",
};

/** Display only. Keep the original ID in requests, selections and data-level. */
export function thinkingLabel(level: string | null | undefined): string {
  return level && Object.hasOwn(labels, level) ? labels[level as ThinkingLevel] : level ?? "";
}
