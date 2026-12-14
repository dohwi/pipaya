/** Session totals already include summaries and rolled-up delegate results. Never add batch entries again. */
export function nonCacheTokens(u: { input: number; output: number; totalTokens: number; cacheRead: number; cacheWrite: number }): number {
	const billable = u.input + u.output;
	return billable > 0 ? billable : Math.max(0, u.totalTokens - u.cacheRead - u.cacheWrite);
}
