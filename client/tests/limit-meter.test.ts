import { expect, test } from "bun:test";
import { lastChecked, meterColumns, poolColor, tileMark } from "../src/lib/limit-meter";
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
