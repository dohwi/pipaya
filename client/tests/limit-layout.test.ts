import { expect, test } from "bun:test";
import { limitGroups } from "../src/lib/limit-layout";
import { limitTiles, type LimitAccount } from "../src/lib/limit-strip";

function account(tile: string, name: string, pools: string[]): LimitAccount {
	return {
		key: name, name, tile, source: "acp", agent: tile, profileId: name, status: pools.length ? "ok" : "unavailable",
		windows: pools.map((group) => ({ label: "Weekly", group, usedPercent: 25, windowMinutes: 10080 })),
	};
}

test("each account appears once with all its readings, including accounts without data", () => {
	const tiles = limitTiles([account("alpha", "idle", []), account("beta", "other", ["B"]), account("alpha", "main", ["A", "B"])]);
	const groups = limitGroups(tiles, new Set(), Date.now());
	expect(groups.map((g) => g.accounts.map((a) => a.key))).toEqual([["main", "idle"], ["other"]]);
	expect(groups[0]!.accounts[0]!.rows.map((r) => r.pool)).toEqual(["A", "B"]);
	expect(groups[0]!.accounts[1]!.rows).toEqual([]);
	expect(limitGroups([{ ...tiles[0]!, accounts: [] }], new Set(), Date.now())).toEqual([]);
});

test("multiple windows stay on the same account in period order", () => {
	const a = account("alpha", "main", ["A"]);
	a.windows.push({ label: "5-hour", group: "A", usedPercent: 10, windowMinutes: 300, resetsAt: 5000 });
	const rows = limitGroups(limitTiles([a]), new Set(), 1000)[0]!.accounts[0]!.rows;
	expect(rows.map((r) => [r.remaining, r.resetsAt])).toEqual([[90, 5000], [75, null]]);
});
