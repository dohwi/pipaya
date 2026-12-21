import { expect, test } from "bun:test";
import { tileInitial, lastChecked, usedUp, meterColumns, poolColor, resetIn, summaryRows, tileMark } from "../src/lib/limit-meter";
import type { LimitAccount, LimitTile } from "../src/lib/limit-strip";

type Win = LimitAccount["windows"][number];
const w5 = (used: number, group?: string): Win => ({ label: "5-hour", usedPercent: used, windowMinutes: 300, ...(group ? { group } : {}) });
const wk = (used: number, group?: string): Win => ({ label: "Weekly", usedPercent: used, windowMinutes: 10080, ...(group ? { group } : {}) });
const acct = (agent: string, id: string, windows: Win[], extra: Partial<LimitAccount> = {}): LimitAccount => ({
	key: `acp-${agent}\0${id}`, name: id, tile: agent, source: "acp", agent, profileId: id, status: "ok", windows, ...extra,
});
const tile = (label: string, accounts: LimitAccount[]): LimitTile => ({ id: accounts[0]?.tile ?? label, label, remaining: null, tone: "none", window: "", accounts });
const rem = (t: LimitTile) => meterColumns(t).map((c) => c.bars.map((b) => b.remaining));

test("marks come from the agent id, then the provider an extension named; a mark-less tile has none", () => {
	const known = tileMark(tile("Alpha", [acct("codex", "a", [])]));
	expect(known?.mark.d.length).toBeGreaterThan(0);
	expect(tileMark(tile("Relay · Codex", [acct("Relay · Codex", "a", [])]))?.mark).toBe(known!.mark);
	expect(tileMark(tile("Relay", [acct("relay", "a", [])]))).toBeNull();
});

test("one column: 5-hour over weekly, the mean left over the tile's accounts", () => {
	expect(rem(tile("Alpha", [acct("alpha", "a", [w5(20), wk(60)]), acct("alpha", "b", [w5(40), wk(80)])]))).toEqual([[70, 30]]);
});

test("a lone window is one bar; per-model weekly windows stay out of the meter", () => {
	expect(rem(tile("Alpha", [acct("alpha", "a", [wk(25), { label: "Weekly · Opus", usedPercent: 99, windowMinutes: 10080 }])]))).toEqual([[75]]);
});

test("an account with no reading does not count as 0% or 100%", () => {
	expect(rem(tile("Alpha", [acct("alpha", "a", [w5(50), wk(50)]), acct("alpha", "b", [], { status: "auth" })]))).toEqual([[50, 50]]);
	expect(rem(tile("Alpha", [acct("alpha", "b", [], { status: "error" })]))).toEqual([[null]]);
});

test("a CLI that meters model families apart: one column per pool, each in its own maker's colour when named", () => {
	const both = tile("Alpha", [acct("alpha", "a", [w5(10, "Codex Models"), wk(30, "Codex Models"), w5(50, "Pool B"), wk(90, "Pool B"), wk(1, "Pool C")])]);
	const cols = meterColumns(both);
	expect(cols.map((c) => c.pool)).toEqual(["Codex Models", "Pool B"]);
	expect(cols.map((c) => c.bars.map((b) => b.remaining))).toEqual([[90, 70], [50, 10]]);
	expect(cols[0]!.color).toBe(poolColor(null, "codex"));
	expect(cols[1]!.color).toBe("var(--accent)");
	expect(rem(tile("Alpha", [acct("alpha", "a", [wk(30, "Pool B")])]))).toEqual([[70]]);
});

test("pool-less windows are the main ones, even when pooled ones exist too", () => {
	expect(rem(tile("Alpha", [acct("alpha", "a", [w5(40), wk(10, "Pool B")])]))).toEqual([[60]]);
});

test("a tile with only other windows (monthly) shows the first two, one bar each, in the order given", () => {
	const monthly = (used: number): Win => ({ label: "Monthly", usedPercent: used, windowMinutes: 43200 });
	const api = (used: number): Win => ({ label: "API monthly", usedPercent: used, windowMinutes: null });
	expect(rem(tile("Alpha", [acct("alpha", "a", [monthly(35), api(80)])]))).toEqual([[65, 20]]);
	// the mean per window name over the tile's accounts; an account without one of them does not count as 0%
	expect(rem(tile("Alpha", [acct("alpha", "a", [monthly(20), api(80)]), acct("alpha", "b", [monthly(40)])]))).toEqual([[70, 20]]);
	// a third window stays in the popover; a window without a reading takes no bar
	expect(rem(tile("Alpha", [acct("alpha", "a", [api(10), { label: "Daily", usedPercent: Number.NaN, windowMinutes: 1440 }, monthly(0), { label: "Extra", usedPercent: 50, windowMinutes: null }])]))).toEqual([[90, 100]]);
	expect(rem(tile("Alpha", [acct("alpha", "a", [monthly(30)])]))).toEqual([[70]]);
});

test("bars carry the app's low tones", () => {
	const [col] = meterColumns(tile("Alpha", [acct("alpha", "a", [w5(95), wk(75)])]));
	expect(col!.bars.map((b) => b.tone)).toEqual(["danger", "warn"]);
});

test("bars of a black mark or no mark take the accent, never an unreadable text colour", () => {
	expect(poolColor(null, undefined)).toBe("var(--accent)");
	expect(poolColor(tileMark(tile("Grok", [acct("grok", "a", [])])), undefined)).toBe("var(--accent)");
});

test("lastChecked is the newest reading, null without any", () => {
	expect(lastChecked(tile("Alpha", [acct("alpha", "a", [], { checkedAt: 5 }), acct("alpha", "b", [], { checkedAt: 9 })]))).toBe(9);
	expect(lastChecked(tile("Alpha", [acct("alpha", "a", [])]))).toBeNull();
});

test("popover bars: one account shows every window, several show the mean of their main ones with the soonest reset", () => {
	const now = 1_000_000;
	const one = tile("Alpha", [acct("alpha", "a", [w5(20), wk(60), { label: "Weekly · Opus", usedPercent: 50, windowMinutes: 10080 }])]);
	expect(summaryRows(one, null, now).map((r) => [r.label, r.remaining])).toEqual([["5 h", 80], ["Weekly", 40], ["Weekly · Opus", 50]]);
	const two = tile("Alpha", [
		acct("alpha", "a", [{ ...w5(20), resetsAt: now + 7_200_000 }, wk(60), { label: "Weekly · Opus", usedPercent: 50, windowMinutes: 10080 }]),
		acct("alpha", "b", [{ ...w5(40), resetsAt: now + 3_600_000 }, wk(80)]),
		acct("alpha", "c", [], { status: "auth" }),
	]);
	const rows = summaryRows(two, null, now);
	expect(rows.map((r) => [r.label, r.remaining])).toEqual([["5 h", 70], ["Weekly", 30]]);
	expect(rows[0]!.resetsAt).toBe(now + 3_600_000);
	expect(summaryRows(tile("Alpha", [acct("alpha", "c", [], { status: "auth" })]))).toEqual([]);
});

test("popover bars of one account: a past reset is stale (waiting for the next reading), a future one is not", () => {
	const now = 1_000_000;
	const rows = summaryRows(tile("Alpha", [acct("alpha", "a", [{ ...w5(0), resetsAt: now + 60_000 }, { ...wk(40), resetsAt: now - 1 }, { label: "Monthly", usedPercent: 0, windowMinutes: null }])]), null, now);
	expect(rows.map((r) => [r.label, r.remaining, r.resetsAt, r.stale])).toEqual([
		["5 h", 100, now + 60_000, false],
		["Weekly", 60, null, true],
		["Monthly", 100, null, false],
	]);
});

test("used up: a main window at 0% (5-hour or weekly, in any pool); a per-model or monthly one alone, or no reading, is not", () => {
	const one = (ws: Parameters<typeof acct>[2], extra = {}) => usedUp({ ...acct("alpha", "x", ws), ...extra });
	expect(one([w5(0), wk(100)])).toBe(true);
	expect(one([w5(100), wk(0)])).toBe(true);
	expect(one([w5(98), wk(99.6)])).toBe(true); // reads as 0%
	expect(one([w5(98), wk(95)])).toBe(false);
	expect(one([w5(10), wk(20), { label: "Weekly · Opus", usedPercent: 100, windowMinutes: 10080 }])).toBe(false);
	expect(one([{ label: "Monthly", usedPercent: 100, windowMinutes: null }])).toBe(true); // its only window is its main one
	expect(one([{ ...w5(10), group: "G" }, { ...wk(100), group: "C" }])).toBe(true);
	expect(one([w5(100)], { status: "error" })).toBe(false);
	expect(one([])).toBe(false);
	// a feature pool beside the account's own windows (Codex GPT Image) decides nothing, full or empty
	const image = (used: number) => ({ label: "1-day", group: "GPT Image", usedPercent: used, windowMinutes: 1440 });
	expect(one([wk(40), image(100)])).toBe(false);
	expect(one([wk(100), image(0)])).toBe(true);
});

test("a feature pool beside the main windows stays off the tile and gets its own heading in the popover", () => {
	const a = acct("codex", "x", [{ label: "Weekly", usedPercent: 100, windowMinutes: 10080 }, { label: "1-day", group: "GPT Image", usedPercent: 0, windowMinutes: 1440 }]);
	const t1 = tile("Codex", [a]);
	expect(rem(t1)).toEqual([[0]]);
	expect(summaryRows(t1).map((r) => [r.pool, r.label, r.remaining])).toEqual([["", "Weekly", 0], ["GPT Image", "Daily", 100]]);
});

test("resetIn counts down in days, hours and minutes, and says nothing for a past or missing time", () => {
	const now = 0;
	expect(resetIn(null, now)).toBeNull();
	expect(resetIn(now, now)).toBeNull();
	expect(resetIn(12 * 60_000, now)).toBe("in 12 min");
	expect(resetIn(3 * 3_600_000, now)).toBe("in 3 h");
	expect(resetIn((2 * 1440 + 4 * 60 + 1) * 60_000, now)).toBe("in 2 d 4 h");
});

test("budget rows carry the spend: one account's own, several summed in one currency, none when one lacks it or they differ", () => {
	const m = (used: number, amount?: Win["amount"]): Win => ({ label: "Monthly", usedPercent: used, windowMinutes: 43200, ...(amount ? { amount } : {}) });
	const amt = (t: LimitTile) => summaryRows(t, null, 0).map((r) => r.amount);
	expect(amt(tile("M", [acct("m", "a", [m(12.5, { used: 18.75, limit: 150, currency: "USD" }), w5(0)])]))).toEqual([null, { used: 18.75, limit: 150, currency: "USD" }]);
	expect(amt(tile("M", [acct("m", "a", [m(10, { used: 0.1, limit: 1, currency: "USD" })]), acct("m", "b", [m(20, { used: 0.2, limit: 1, currency: "USD" })])]))).toEqual([{ used: 0.3, limit: 2, currency: "USD" }]);
	expect(amt(tile("M", [acct("m", "a", [m(10, { used: 1, limit: 10, currency: "USD" })]), acct("m", "b", [m(20)])]))).toEqual([null]);
	expect(amt(tile("M", [acct("m", "a", [m(10, { used: 1, limit: 10, currency: "USD" })]), acct("m", "b", [m(20, { used: 1, limit: 10, currency: "EUR" })])]))).toEqual([null]);
	// an account without the window does not block the others' total
	expect(amt(tile("M", [acct("m", "a", [m(10, { used: 1, limit: 10 })]), acct("m", "b", [m(20, { used: 2, limit: 10 })]), acct("m", "c", [])]))).toEqual([{ used: 3, limit: 20 }]);
});

test("a missing logo uses the provider initial for every source", () => {
	expect(tileInitial("Service · Region · Alpha")).toBe("A");
	expect(tileInitial("🪐 home")).toBe("🪐");
	expect(tileInitial("계정")).toBe("계");
});
