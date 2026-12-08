import { expect, test } from "bun:test";
import { accountEntries, accountTone, lastChecked, meterColumns, poolColor, resetIn, summaryRows, tileMark } from "../src/lib/limit-meter";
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

test("a tile with only other windows (monthly) shows the tightest one", () => {
	expect(rem(tile("Alpha", [acct("alpha", "a", [{ label: "Monthly", usedPercent: 35, windowMinutes: 43200 }, { label: "API monthly", usedPercent: 80, windowMinutes: null }])]))).toEqual([[20]]);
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

test("account lines: usable lowest first, used-up next, broken last, dashboard bands and reset text", () => {
	const now = 1_000_000;
	const list = accountEntries(tile("Alpha", [
		acct("alpha", "full", [w5(0), wk(10, undefined)]),
		acct("alpha", "broken", [], { status: "error" }),
		acct("alpha", "low", [{ ...w5(100), resetsAt: now + 125 * 60_000 }, { ...wk(40), resetsAt: now - 1 }]),
	]), now);
	expect(list.map((e) => e.name)).toEqual(["full", "low", "broken"]);
	expect(list.map((e) => e.exhausted)).toEqual([false, true, false]);
	expect(list[1]!.lines).toEqual([
		{ label: "5 h", remaining: 0, tone: "low", reset: "resets in 2 h 5 min" },
		{ label: "Weekly", remaining: 60, tone: "high", reset: "reset · waiting for the next reading" },
	]);
	expect(list[0]!.lines[0]!.reset).toBe("unused · starts on first use");
	expect(list[2]!.lines).toEqual([]);
	expect([59, 30, 29, 10, 9].map(accountTone)).toEqual(["med", "med", "warn", "warn", "low"]);
});

test("used up: any shown window at 0% (5-hour or weekly) marks the account, sorted under the usable ones", () => {
	const list = accountEntries(tile("Alpha", [
		acct("alpha", "weekly-out", [w5(0), wk(100)]),
		acct("alpha", "five-out", [w5(100), wk(30)]),
		acct("alpha", "ok-low", [w5(98), wk(95)]),
		acct("alpha", "fine", [w5(20), wk(30)]),
	]), 0);
	expect(list.map((e) => [e.name, e.exhausted])).toEqual([["ok-low", false], ["fine", false], ["five-out", true], ["weekly-out", true]]);
});

test("resetIn counts down in days, hours and minutes, and says nothing for a past or missing time", () => {
	const now = 0;
	expect(resetIn(null, now)).toBeNull();
	expect(resetIn(now, now)).toBeNull();
	expect(resetIn(12 * 60_000, now)).toBe("in 12 min");
	expect(resetIn(3 * 3_600_000, now)).toBe("in 3 h");
	expect(resetIn((2 * 1440 + 4 * 60 + 1) * 60_000, now)).toBe("in 2 d 4 h");
});
