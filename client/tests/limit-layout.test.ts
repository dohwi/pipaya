import { expect, test } from "bun:test";
import { fullWidthGroups, poolBlocks } from "../src/lib/limit-layout";
import type { SummaryRow } from "../src/lib/limit-meter";

const row = (pool = ""): SummaryRow => ({ pool, label: "Weekly", remaining: 50, tone: "none", color: "", resetsAt: null, stale: false, amount: null });
const group = (n: number, rows = [row(), row()]) => ({ accounts: Array.from({ length: n }, () => ({ blocks: poolBlocks(rows) })) });
const pools = [row("A"), row("A"), row("B"), row("B")];

test("split only named pools, preserving window order and the empty status", () => {
	expect(poolBlocks([])).toEqual([]);
	expect(poolBlocks(pools)).toEqual([pools.slice(0, 2), pools.slice(2)]);
	expect(poolBlocks([row(), ...pools])).toEqual([[row(), ...pools]]);
});

test("single provider, uneven stacks and three providers with a two-pool account", () => {
	expect(fullWidthGroups([])).toEqual([]);
	for (let n = 1; n <= 9; n++) expect(fullWidthGroups([group(n, pools)])).toEqual([true]);
	expect(fullWidthGroups([group(1, pools), group(1)])).toEqual([true, true]);
	expect(fullWidthGroups([group(1, pools), group(2)])).toEqual([false, false]);
	expect(fullWidthGroups([group(1, pools), group(1), group(1, [row()])])).toEqual([true, false, false]);
	expect(fullWidthGroups([group(1), group(6)])).toEqual([true, true]);
});

test("match exhaustive packing for one to five providers with one to five accounts each", () => {
	// Two standard windows give a 106px card, with 8px between cards and 52px of section overhead.
	const cost = (n: number) => 52 + n * 106 + (n - 1) * 8;
	function best([a, b, ...rest]: number[]): number {
		if (!a) return 0;
		const alone = cost(Math.ceil(a / 2));
		if (!b) return alone;
		return Math.min(alone + best([b, ...rest]), cost(Math.max(a, b)) + best(rest));
	}
	function check(counts: number[]) {
		const full = fullWidthGroups(counts.map((n) => group(n)));
		let total = 0;
		for (let i = 0; i < counts.length; i++) {
			if (full[i]) total += cost(Math.ceil(counts[i]! / 2));
			else {
				expect(full[i + 1]).toBe(false);
				total += cost(Math.max(counts[i]!, counts[i + 1]!));
				i++;
			}
		}
		expect(total).toBe(best(counts));
		if (counts.length < 5) for (let n = 1; n <= 5; n++) check([...counts, n]);
	}
	check([]);
});
