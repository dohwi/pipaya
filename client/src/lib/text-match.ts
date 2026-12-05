/**
 * Shared ranking for the composer's suggestion menus (`/commands`, skills, `@mentions`, argument values): what is typed
 * may sit anywhere in a name, not only at its start. Lower is better; `NO_MATCH` means "leave it out".
 *
 * 0 exact · 1 prefix · 2 starts a word inside (`lead` → `team-lead`, `rel` → `skill:release`) · 3 anywhere inside.
 * No subsequence ("fuzzy") matching: inline `/token`s open the menu only on a match, and `fix /etc` must not.
 */
export const NO_MATCH = 9;

const WORD_START = /[\s\-_:./@]/;

export function matchRank(text: string, query: string): number {
	const q = query.trim().toLowerCase();
	if (!q) return NO_MATCH;
	const hay = text.toLowerCase();
	if (hay === q) return 0;
	if (hay.startsWith(q)) return 1;
	let at = hay.indexOf(q, 1);
	if (at < 0) return NO_MATCH;
	for (; at >= 0; at = hay.indexOf(q, at + 1)) if (WORD_START.test(hay[at - 1]!) || isCaseBoundary(text, at)) return 2;
	return 3;
}

/** `fooBar` → `B` starts a word (camelCase). */
function isCaseBoundary(text: string, at: number): boolean {
	const prev = text[at - 1]!;
	const cur = text[at]!;
	return /[a-z0-9]/.test(prev) && /[A-Z]/.test(cur);
}

/** The best rank among several texts (a name and its aliases), `NO_MATCH` when none matches. */
export function bestRank(texts: readonly string[], query: string): number {
	let best = NO_MATCH;
	for (const t of texts) best = Math.min(best, matchRank(t, query));
	return best;
}

/** `items` that match, best rank first; ties keep the given order. An empty query keeps every item as is. */
export function rankBy<T>(items: readonly T[], query: string, rank: (item: T, q: string) => number): T[] {
	const q = query.trim().toLowerCase();
	if (!q) return [...items];
	return items
		.map((item, i) => ({ item, i, s: rank(item, q) }))
		.filter((x) => x.s < NO_MATCH)
		.sort((a, b) => a.s - b.s || a.i - b.i)
		.map((x) => x.item);
}
