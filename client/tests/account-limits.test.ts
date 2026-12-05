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
