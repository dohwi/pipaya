import { describe, expect, test } from "bun:test";
import { parseSeasonal, snowField } from "../src/lib/seasonal";

describe("parseSeasonal", () => {
	test("only a stored false turns it off", () => {
		expect(parseSeasonal(false)).toBe(false);
		for (const raw of [true, undefined, null, 0, "", "false"]) expect(parseSeasonal(raw)).toBe(true);
	});
});

describe("snowField", () => {
	test("is stable for a seed and stays in range", () => {
		const a = snowField(90, 1225);
		expect(a).toEqual(snowField(90, 1225));
		expect(a).toHaveLength(90);
		for (const f of a) {
			expect(f.x).toBeGreaterThanOrEqual(0);
			expect(f.x).toBeLessThanOrEqual(100);
			expect(f.depth).toBeGreaterThanOrEqual(0);
			expect(f.depth).toBeLessThanOrEqual(1);
			expect(f.size).toBeGreaterThanOrEqual(1.5);
			expect(f.size).toBeLessThanOrEqual(7);
			expect(f.duration).toBeGreaterThan(0);
			expect(f.delay).toBeLessThanOrEqual(0);
			expect(-f.delay).toBeLessThanOrEqual(f.duration);
		}
	});
	test("near flakes are bigger and faster than far ones", () => {
		const a = snowField(200, 7).sort((p, q) => p.depth - q.depth);
		const far = a.slice(0, 20), near = a.slice(-20);
		const avg = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length;
		expect(avg(near.map((f) => f.size))).toBeGreaterThan(avg(far.map((f) => f.size)));
		expect(avg(near.map((f) => f.duration))).toBeLessThan(avg(far.map((f) => f.duration)));
	});
	test("odd counts give no flakes or a whole number", () => {
		expect(snowField(0)).toEqual([]);
		expect(snowField(-3)).toEqual([]);
		expect(snowField(Number.NaN)).toEqual([]);
		expect(snowField(2.7)).toHaveLength(2);
		expect(snowField(3, 0)).toHaveLength(3);
	});
});
