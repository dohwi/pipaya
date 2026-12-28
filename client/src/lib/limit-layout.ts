import { lastChecked, summaryRows, tileMark, usedUp } from "./limit-meter";
import { accountTiles, planLabel, type LimitTile } from "./limit-strip";

/** One list per provider, keeping every pool and window with its account. */
export function limitGroups(tiles: readonly LimitTile[], active: ReadonlySet<string>, now: number) {
	return tiles.filter((tile) => tile.accounts.length).map((tile) => {
		const mark = tileMark(tile);
		return {
			tile,
			mark,
			accounts: accountTiles(tile, active).map((one) => {
				const a = one.accounts[0]!;
				return { key: a.key, name: a.name, plan: planLabel(a.plan), status: a.status, off: usedUp(a), checked: lastChecked(one), rows: summaryRows(one, mark, now) };
			}),
		};
	});
}
