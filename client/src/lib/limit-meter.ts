import { limitMarkOf, type LimitMark } from "./brand";
import { limitTone, orderWindows, type LimitTone } from "./account-limits";
import { t } from "./i18n";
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

/**
 * When a window fills up again, as the old strip said it: "2일 4시간 후", "3시간 20분 후", "12분 후". Null for a missing or
 * past time (the strip's popover reads these; the settings rows keep the shorter `resetLabel`).
 */
export function resetIn(ts: number | null | undefined, now: number = Date.now()): string | null {
	if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= now) return null;
	const minutes = Math.ceil((ts - now) / 60_000);
	const d = Math.floor(minutes / 1440);
	const h = Math.floor((minutes % 1440) / 60);
	const m = minutes % 60;
	if (d > 0) return h ? t("{d}일 {h}시간 후", { d, h }) : t("{d}일 후", { d });
	if (h > 0) return m ? t("{h}시간 {m}분 후", { h, m }) : t("{h}시간 후", { h });
	return t("{n}분 후", { n: m });
}

/** A usage dashboard's bands for an account's own percentages: >=60 high, >=30 med, >=10 warn, else low. */
export type AccountTone = "high" | "med" | "warn" | "low";
export const accountTone = (remaining: number): AccountTone => (remaining >= 60 ? "high" : remaining >= 30 ? "med" : remaining >= 10 ? "warn" : "low");

export interface SummaryRow {
	/** The pool it belongs to (a heading above its rows), empty for the main windows. */
	pool: string;
	label: string;
	remaining: number | null;
	tone: LimitTone | "none";
	color: string;
	/** The soonest time one of the accounts gets this window back. */
	resetsAt: number | null;
}
export interface AccountLine {
	label: string;
	remaining: number;
	tone: AccountTone;
	/** "2시간 4분 후 초기화", "초기화됨 · 갱신 대기", "사용 전 · 첫 사용 시 시작", or empty. */
	reset: string;
}
export interface AccountEntry {
	key: string;
	name: string;
	/** Why it has no numbers (signed out, failed), empty when it has some. */
	status: LimitTile["accounts"][number]["status"];
	lines: AccountLine[];
	/** A window it shows is used up (0% left), so the account cannot take work until that window resets. */
	exhausted: boolean;
}

const windowName = (w: Window): string =>
	w.label === "5-hour" ? t("{n}시간", { n: 5 }) : w.label === "Weekly" ? t("주간") : w.label.startsWith("Weekly · ") ? `${t("주간")} · ${w.label.slice(9)}` : w.label;
/** An account's main windows (5-hour and plain weekly) when it has any, else every window it reported. */
const mainOf = (ws: Window[]): Window[] => {
	const main = ws.filter((w) => isShort(w) || isWeek(w));
	return main.length ? main : ws;
};

/**
 * The popover's bars, like the old strip's: one account shows every window it has; several show the mean of their main
 * windows (5-hour, weekly; else whatever they report), per pool when the CLI meters model families apart.
 */
export function summaryRows(tile: LimitTile, mark: LimitMark | null = tileMark(tile), now: number = Date.now()): SummaryRow[] {
	const ok = tile.accounts.filter((a) => a.status === "ok");
	const single = tile.accounts.length === 1;
	const all = ok.flatMap((a) => a.windows);
	const pools = [...new Set(all.map((w) => w.group ?? ""))];
	const shownPools = pools.includes("") && !single ? [""] : pools.slice(0, single ? pools.length : MAX_POOLS);
	const rows: SummaryRow[] = [];
	for (const pool of shownPools) {
		const per = ok.map((a) => orderWindows(a.windows.filter((w) => (w.group ?? "") === pool)));
		const kinds = single ? per.flat() : mainOf(per.flat());
		const labels = [...new Set(kinds.map((w) => w.label))];
		for (const label of labels) {
			const ws = per.map((list) => list.find((w) => w.label === label));
			const remaining = mean(ws.map(left));
			const resets = ws.map((w) => w?.resetsAt).filter((x): x is number => typeof x === "number" && Number.isFinite(x) && x > now);
			rows.push({
				pool: shownPools.length > 1 || (pool && !single) ? pool : "",
				label: windowName(ws.find(Boolean)!),
				remaining,
				tone: remaining === null ? "none" : limitTone(remaining),
				color: poolColor(mark, pool || undefined),
				resetsAt: resets.length ? Math.min(...resets) : null,
			});
		}
	}
	return rows;
}

/**
 * One entry per account for the popover's "계정별" list: its main windows as text. Usable accounts first (lowest
 * first), then the used-up ones (any shown window at 0%), then the broken ones.
 */
export function accountEntries(tile: LimitTile, now: number = Date.now()): AccountEntry[] {
	const pooled = new Set(tile.accounts.flatMap((a) => a.windows.map((w) => w.group ?? ""))).size > 1;
	const entries = tile.accounts.map((a) => {
		const ws = a.status === "ok" ? orderWindows(a.windows).filter((w) => left(w) !== null) : [];
		const byPool = [...new Set(ws.map((w) => w.group ?? ""))].flatMap((p) => mainOf(ws.filter((w) => (w.group ?? "") === p)));
		const lines = byPool.map((w): AccountLine => {
			const remaining = Math.round(left(w)!);
			const at = typeof w.resetsAt === "number" && Number.isFinite(w.resetsAt) && w.resetsAt > 0 ? w.resetsAt : null;
			const when = resetIn(at, now);
			// no reset time: an untouched window has not started its clock; a past one waits for the next reading
			const reset = when ? t("{when} 초기화", { when }) : at !== null ? t("초기화됨 · 갱신 대기") : remaining >= 100 ? t("사용 전 · 첫 사용 시 시작") : "";
			return { label: pooled && w.group ? `${w.group} ${windowName(w)}` : windowName(w), remaining, tone: accountTone(remaining), reset };
		});
		return { key: a.key, name: a.name, status: a.status, lines, exhausted: lines.some((l) => l.remaining <= 0) };
	});
	const low = (e: AccountEntry) => (e.lines.length ? Math.min(...e.lines.map((l) => l.remaining)) : Infinity);
	const rank = (e: AccountEntry) => (!e.lines.length ? 2 : e.exhausted ? 1 : 0);
	return entries.sort((x, y) => rank(x) - rank(y) || low(x) - low(y) || x.name.localeCompare(y.name));
}
