import { expect, test } from "bun:test";
import { remainingLimits, type AccountLimits } from "../src/lib/account-limits";

const row: AccountLimits = { agent: "agy", profileId: "demo", status: "ok", windows: [] };
test("remaining quota distinguishes separate pools, rounds decimals and retains both extremes", () => {
	const windows = [0, 100, 25.222, -1, NaN].map(usedPercent => ({ group: "Gemini", label: "Daily", windowMinutes: null, usedPercent }));
	const limits = remainingLimits({ ...row, windows });
	expect(limits.map(i => [i.label, i.remaining, i.percent])).toEqual([["Gemini · Daily", 100, "100%"], ["Gemini · Daily", 0, "0%"], ["Gemini · Daily", 74.8, "74.8%"]]);
});
test("missing or failed readings are not zero remaining", () => {
	expect(remainingLimits(undefined)).toEqual([]);
	for (const status of ["ok", "auth", "unavailable", "error"] as const) expect(remainingLimits({ ...row, status })).toEqual([]);
});
import { limitPools, limitTone, resetLabel } from "../src/lib/account-limits";

test("tones follow the 30/10 remaining bands; 0 is danger, not missing", () => {
	expect([100, 31, 30, 11, 10, 0].map(limitTone)).toEqual(["ok", "ok", "warn", "warn", "danger", "danger"]);
});
test("known windows are translated, pools kept apart in order, reset times kept only when valid", () => {
	const limits = remainingLimits({ ...row, windows: [
		{ group: "Gemini", label: "5-hour", usedPercent: 0, windowMinutes: 300, resetsAt: 5_000 },
		{ group: "Claude", label: "Weekly", usedPercent: 75, windowMinutes: 10_080, resetsAt: 0 },
		{ group: "Gemini", label: "Weekly", usedPercent: 95, windowMinutes: 10_080, resetsAt: null },
		{ label: "Weekly · Opus", usedPercent: 10, windowMinutes: 10_080 },
	] });
	expect(limits.map(l => [l.window, l.tone, l.resetsAt])).toEqual([["5 h", "ok", 5_000], ["Weekly", "danger", null], ["Weekly", "warn", null], ["Weekly · Opus", "ok", null]]);
	expect(limitPools(limits).map(p => [p.group, p.items.length])).toEqual([["Gemini", 2], ["Claude", 1], [undefined, 1]]);
});
test("reset label counts down close times, names far ones, and is null once past", () => {
	const now = Date.UTC(2026, 11, 6, 3, 0);
	expect(resetLabel(null, now)).toBeNull();
	expect(resetLabel(now, now)).toBeNull();
	expect(resetLabel(now - 1, now)).toBeNull();
	expect(resetLabel(now + 30_000, now)).toBe("in 1 min");
	expect(resetLabel(now + 37 * 60_000, now)).toBe("in 37 min");
	expect(resetLabel(now + 3 * 3600_000 + 5 * 60_000, now)).toBe("in 3 h");
	expect(resetLabel(now + 3 * 86_400_000, now, "en-US")).toMatch(/^[A-Z][a-z]{2} \d{1,2}:\d{2}\s?[AP]M$/);
	expect(resetLabel(now + 10 * 86_400_000, now, "en-US")).toBe("Dec 16");
});
import { windowSummary } from "../src/lib/account-limits";

test("header summary keeps one entry per window, the tightest pool's, in first-seen order", () => {
	const limits = remainingLimits({ ...row, windows: [
		{ group: "Claude", label: "5-hour", usedPercent: 20, windowMinutes: 300 },
		{ group: "Claude", label: "Weekly", usedPercent: 50, windowMinutes: 10080 },
		{ group: "Gemini", label: "5-hour", usedPercent: 90, windowMinutes: 300 },
		{ group: "Gemini", label: "Weekly", usedPercent: 0, windowMinutes: 10080 },
	] });
	expect(windowSummary(limits).map(w => [w.window, w.percent, w.group])).toEqual([["5 h", "10%", "Gemini"], ["Weekly", "50%", "Claude"]]);
	const models = remainingLimits({ ...row, windows: [
		{ label: "Weekly", usedPercent: 40, windowMinutes: 10080 },
		{ label: "Weekly · Opus", usedPercent: 80, windowMinutes: 10080 },
	] });
	expect(windowSummary(models).map(w => [w.window, w.label, w.percent])).toEqual([["Weekly", "Weekly · Opus", "20%"]]);
	expect(windowSummary([])).toEqual([]);
	const one = remainingLimits({ ...row, windows: [{ label: "Weekly", usedPercent: 100, windowMinutes: 10080 }] });
	expect(windowSummary(one).map(w => w.percent)).toEqual(["0%"]);
});

test("5-hour reads above weekly within each pool, pools keep their order", () => {
	const limits = remainingLimits({ ...row, windows: [
		{ label: "Weekly", group: "Gemini", usedPercent: 1, windowMinutes: 10080 },
		{ label: "5-hour", group: "Gemini", usedPercent: 0, windowMinutes: 300 },
		{ label: "Weekly · Opus", group: "Claude", usedPercent: 3, windowMinutes: 10080 },
		{ label: "Monthly", group: "Claude", usedPercent: 4, windowMinutes: null },
		{ label: "Weekly", group: "Claude", usedPercent: 5, windowMinutes: 10080 },
		{ label: "5-hour", group: "Claude", usedPercent: 6, windowMinutes: 300 },
	] });
	expect(limits.map(l => `${l.group}:${l.remaining}`)).toEqual(["Gemini:100", "Gemini:99", "Claude:94", "Claude:97", "Claude:95", "Claude:96"]);
	expect(windowSummary(limits).map(l => l.window)).toEqual(["5 h", "Weekly", "Monthly"]);
});
import { windowName } from "../src/lib/account-limits";

test("window names by length are translated; a tool's own name is kept", () => {
	expect(["5-hour", "Weekly", "Weekly · Opus", "1-day", "30-day", "Monthly", "3-day", "2-hour", "90-minute", "Limit", "GPT Image", "", "1-days"].map(windowName))
		.toEqual(["5 h", "Weekly", "Weekly · Opus", "Daily", "Monthly", "Monthly", "3 days", "2 h", "90 min", "Limit", "GPT Image", "", "1-days"]);
	// kind · scope: the kind translated, the scope kept; an unknown kind keeps the whole name
	expect(["Monthly · API", "1-day · Flash", "5-hour · Pro", "Credits · API", " · API", "Weekly · "].map(windowName))
		.toEqual(["Monthly · API", "Daily · Flash", "5 h · Pro", "Credits · API", " · API", "Weekly · "]);
});

test("amountText: spent over the allowance, cents only when there are some, plain digits for an unknown or missing code", async () => {
	const { amountText } = await import("../src/lib/account-limits");
	expect(amountText({ used: 18.75, limit: 150, currency: "USD" })).toBe("$18.75 / $150");
	expect(amountText({ used: 0, limit: 1500, currency: "USD" })).toBe("$0 / $1,500");
	expect(amountText({ used: 1.5, limit: 10, currency: "EUR" })).toBe("€1.50 / €10");
	expect(amountText({ used: 1.5, limit: 10 })).toBe("1.50 / 10");
	expect(amountText({ used: 1.5, limit: 10, currency: "ZZZ" })).toMatch(/1\.50.*\/.*10/);
});
