import { expect, test } from "bun:test";
import { quotaLines, type PickerQuota } from "../src/lib/picker-quota";

const row: PickerQuota = { agent: "agy", profileId: "demo", status: "ok", windows: [] };
test("remaining quota distinguishes separate pools, rounds decimals and retains both extremes", () => {
	const windows = [0, 100, 25.222, -1, NaN].map(usedPercent => ({ group: "Gemini", label: "Daily", windowMinutes: null, usedPercent }));
	expect(quotaLines({ ...row, windows })).toEqual(["Gemini · Daily 100%", "Gemini · Daily 0%", "Gemini · Daily 74.8%"]);
});
test("missing or failed readings are not zero remaining", () => {
	expect(quotaLines(undefined)).toEqual([]);
	for (const status of ["ok", "auth", "unavailable", "error"] as const) expect(quotaLines({ ...row, status })).toEqual([]);
});
