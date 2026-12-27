import { expect, test } from "bun:test";
import { pairedRows, pairedSelection } from "../src/lib/paired-devices";

const a = "1234567890abcdef", b = "abcdef1234567890";

test("paired choices use IDs, not names, and never select new devices automatically", () => {
	const rows = pairedRows([{ id: a, name: "pc" }, { id: b, name: "pc" }], [b]);
	expect(rows.map(r => r.checked)).toEqual([false, true]);
	expect(pairedRows([], [b])).toEqual([{ id: b, name: undefined, checked: true }]);
	expect(() => pairedRows([{ id: `${a},${b}`, name: "pc" }], [])).toThrow();
});

test("legacy allowlists fail closed rather than salvaging grants", () => {
	expect(pairedSelection("")).toEqual([]);
	expect(pairedSelection(`${a}, ${a},${b}`)).toEqual([a, b]);
	for (const value of [null, [a], `${a},`, `${a},*`, Array(65).fill(a).join(",")]) expect(pairedSelection(value)).toBeNull();
});
