import { limitMarkOf, type LimitMark } from "./brand";
import { limitTone, type LimitTone } from "./account-limits";
import type { LimitTile } from "./limit-strip";

/**
 * What a limit-strip tile draws: the maker's mark over one column of mini bars per model pool, the 5-hour bar on top
 * and the weekly one under it. Pure helpers; LimitMeter draws them and LimitPopover lists the same accounts.
 */

/** A tile's mark: from the agent id or the provider an extension named, then the tile's name. */
export const tileMark = (tile: Pick<LimitTile, "label" | "accounts">): LimitMark | null =>
	limitMarkOf(tile.accounts[0]?.agent, tile.label.split(" · ").at(-1), tile.label);

/** A pool's bar colour: its own maker when its name says one (a tool that meters model families apart), else the tile's. */
export const poolColor = (tile: LimitMark | null, pool: string | undefined): string =>
	(pool ? limitMarkOf(pool)?.bar : undefined) ?? tile?.bar ?? "var(--accent)";

export interface MeterBar {
	/** Remaining share 0-100 (the mean over the tile's accounts that report it), null when none does. */
	remaining: number | null;
	tone: LimitTone | "none";
}
export interface MeterColumn {
	/** The pool it stands for, as the CLI named it; empty for a tile without pools. */
	pool: string;
	/** Two bars (5-hour over weekly) when both are known, else one. */
	bars: MeterBar[];
	color: string;
}

type Window = LimitTile["accounts"][number]["windows"][number];
const SHORT = 300;
const WEEK = 10_080;
/** At most this many pools side by side: a third would not fit the tile. */
const MAX_POOLS = 2;
const left = (w: Window | undefined): number | null =>
	w && Number.isFinite(w.usedPercent) && w.usedPercent >= 0 && w.usedPercent <= 100 ? 100 - w.usedPercent : null;
const isShort = (w: Window) => w.windowMinutes === SHORT || w.label === "5-hour";
/** The plain weekly window, not a per-model one ("Weekly · Opus"), which shows only in the popover. */
const isWeek = (w: Window) => (w.windowMinutes === WEEK || w.label === "Weekly") && !w.label.includes(" · ");
const mean = (xs: (number | null)[]): number | null => {
	const known = xs.filter((x): x is number => x !== null);
	return known.length ? Math.round(known.reduce((a, b) => a + b, 0) / known.length) : null;
};
const bar = (remaining: number | null): MeterBar => ({ remaining, tone: remaining === null ? "none" : limitTone(remaining) });

/**
 * The tile's columns. Windows without a pool are the account's main ones: one column from them. A CLI whose windows all
 * belong to pools (it meters model families apart) gets one column per pool, the first two in the order it gave them.
 */
export function meterColumns(tile: LimitTile, mark: LimitMark | null = tileMark(tile)): MeterColumn[] {
	const ok = tile.accounts.filter((a) => a.status === "ok");
	const column = (keep: (w: Window) => boolean, pool: string): MeterColumn | null => {
		const per = ok.map((a) => a.windows.filter(keep));
		if (!per.some((ws) => ws.length)) return null;
		const color = poolColor(mark, pool);
		const short = mean(per.map((ws) => left(ws.find(isShort))));
		const week = mean(per.map((ws) => left(ws.find(isWeek))));
		if (short !== null && week !== null) return { pool, bars: [bar(short), bar(week)], color };
		if (short !== null || week !== null) return { pool, bars: [bar(short ?? week)], color };
		// neither a 5-hour nor a weekly window (a monthly allowance): the tightest window it has
		const tight = mean(per.map((ws) => ws.reduce<number | null>((m, w) => { const l = left(w); return l === null ? m : m === null ? l : Math.min(m, l); }, null)));
		return { pool, bars: [bar(tight)], color };
	};
	const empty: MeterColumn = { pool: "", bars: [bar(null)], color: poolColor(mark, undefined) };
	const main = column((w) => !w.group, "");
	if (main) return [main];
	const pools = [...new Set(ok.flatMap((a) => a.windows.map((w) => w.group).filter((g): g is string => !!g)))].slice(0, MAX_POOLS);
	const cols = pools.map((p) => column((w) => w.group === p, p)).filter((c): c is MeterColumn => c !== null);
	return cols.length ? cols : [empty];
}

/** The newest reading time over the tile's accounts (what "N분 전 업데이트" counts from), null when none says. */
export const lastChecked = (tile: LimitTile): number | null =>
	tile.accounts.reduce<number | null>((m, a) => (typeof a.checkedAt === "number" && a.checkedAt > 0 && (m === null || a.checkedAt > m) ? a.checkedAt : m), null);
