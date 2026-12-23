import type { SummaryRow } from "./limit-meter";

/** Only split named pools. The same blocks stack in a narrow card. */
export function poolBlocks(rows: SummaryRow[]): SummaryRow[][] {
	if (!rows.length) return [];
	if (rows.some((row) => !row.pool)) return [rows];
	const blocks: SummaryRow[][] = [];
	for (const row of rows) {
		const last = blocks.at(-1);
		if (last && last[0]?.pool === row.pool) last.push(row);
		else blocks.push([row]);
	}
	return blocks;
}

/** Estimate the height of a narrow account card from the lines it actually displays.
 * Only used to choose neighbouring groups; the browser sizes every row. */
function cardHeight(rows: readonly SummaryRow[]): number {
	// Border, padding, identity and gap; an empty account shows one status line.
	let height = 54;
	if (!rows.length) return height + 20;
	for (const [i, row] of rows.entries()) {
		const heading = row.pool && row.pool !== rows[i - 1]?.pool;
		height += heading ? (i ? 32 : 20) : i ? 4 : 0;
		height += row.amount ? 36 : 24;
	}
	return height;
}

/** Pack adjacent providers without changing reading order. At each position choose the
 * more compact remaining layout: one provider using both columns, or two side by side.
 * Prefer paired providers on a tie so short cards don't unnecessarily span the sheet. */
export function fullWidthGroups(groups: readonly { accounts: readonly { blocks: SummaryRow[][] }[] }[]): boolean[] {
	const heights = groups.map((g) => g.accounts.map((a) => cardHeight(a.blocks.flat())));
	const n = heights.length;
	const cost = Array<number>(n + 2).fill(0);
	const full = Array<boolean>(n).fill(false);
	const stack = heights.map((cards) => cards.reduce((sum, h) => sum + h + 8, -8));
	const overhead = 52; // provider heading, heading gap and section gap
	for (let i = n - 1; i >= 0; i--) {
		const cards = heights[i]!;
		let alone = overhead + cost[i + 1]!;
		for (let j = 0; j < cards.length; j += 2) {
			const blocks = groups[i]!.accounts[j]!.blocks;
			const split = j + 1 === cards.length && blocks.length === 2;
			alone += (j ? 8 : 0) + (split ? Math.max(...blocks.map(cardHeight)) : Math.max(cards[j]!, cards[j + 1] ?? 0));
		}
		// A tall model stack can become two short columns on its own. Count the
		// space beside it too if the other card is too short to align with it.
		const next = stack[i + 1];
		const gap = Math.abs(stack[i]! - (next ?? 0));
		const canSplit = (k: number) => heights[k]?.length === 1 && groups[k]!.accounts[0]!.blocks.length === 2;
		const penalty = gap > 52 && (canSplit(i) || canSplit(i + 1)) ? gap : 0;
		const pair = next === undefined ? Infinity : overhead + Math.max(stack[i]!, next) + cost[i + 2]! + penalty;
		full[i] = alone < pair;
		cost[i] = Math.min(alone, pair);
	}
	// The second member of a chosen pair doesn't start a new row.
	for (let i = 0; i < n; i++) {
		if (full[i]) continue;
		full[i + 1] = false;
		i++;
	}
	return full;
}
