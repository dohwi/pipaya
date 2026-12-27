/** Severity for the context window; cache and speed use these bands to soften their own colours. */
export type Level = "" | "warn" | "danger";

/** Something that gets worse as it grows (context use %): amber from `warn`, red from `danger`. */
export function high(n: number | null, warn: number, danger: number): Level {
	if (n === null || !Number.isFinite(n)) return "";
	return n >= danger ? "danger" : n >= warn ? "warn" : "";
}

/** Something that gets worse as it shrinks (cache hits, speed). */
export function low(n: number | null, warn: number, danger: number): Level {
	if (n === null || !Number.isFinite(n)) return "";
	return n < danger ? "danger" : n < warn ? "warn" : "";
}

export const LIMITS = {
	/** % of the context window used */
	context: { hint: 20, warn: 80, danger: 95 },
	/** % of prompt tokens read from the cache; judged only once there are enough calls for it to mean something */
	cache: { warn: 60, danger: 30, minCalls: 3 },
	/** output tokens per second of the last answer */
	speed: { warn: 20, danger: 8 },
} as const;

/** The optional compression hint is useful before the window needs an alert. */
export const showCompactionHint = (pct: number | null) => pct !== null && Number.isFinite(pct) && pct >= LIMITS.context.hint;
export const contextLevel = (pct: number | null) => high(pct, LIMITS.context.warn, LIMITS.context.danger);
export const cacheLevel = (pct: number | null, calls: number) => (calls < LIMITS.cache.minCalls ? "" : low(pct, LIMITS.cache.warn, LIMITS.cache.danger));
export const speedLevel = (tps: number | null) => low(tps, LIMITS.speed.warn, LIMITS.speed.danger);
