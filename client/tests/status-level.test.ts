import { describe, expect, test } from "bun:test";
import { cacheLevel, contextLevel, high, low, showCompactionHint, speedLevel } from "../src/lib/status-level";

describe("status line levels", () => {
	test("context: an early compaction hint is not a warning", () => {
		expect(showCompactionHint(null)).toBe(false);
		expect(showCompactionHint(19.9)).toBe(false);
		expect(showCompactionHint(20)).toBe(true);
		expect(contextLevel(20)).toBe("");
		expect(contextLevel(46)).toBe("");
	});
	test("context: amber from 80%, red from 95%", () => {
		expect(contextLevel(79.9)).toBe("");
		expect(contextLevel(80)).toBe("warn");
		expect(contextLevel(94.9)).toBe("warn");
		expect(contextLevel(95)).toBe("danger");
		expect(contextLevel(100)).toBe("danger");
	});
	test("no value, no colour", () => {
		expect(contextLevel(null)).toBe("");
		expect(high(NaN, 1, 2)).toBe("");
		expect(low(null, 1, 2)).toBe("");
		expect(speedLevel(null)).toBe("");
	});
	test("cache: low hit rates are bad, but only once there are a few calls", () => {
		expect(cacheLevel(96, 5)).toBe("");
		expect(cacheLevel(50, 5)).toBe("warn");
		expect(cacheLevel(10, 5)).toBe("danger");
		expect(cacheLevel(0, 1)).toBe(""); // the first call can never hit the cache
	});
	test("speed: slow is bad", () => {
		expect(speedLevel(108)).toBe("");
		expect(speedLevel(15)).toBe("warn");
		expect(speedLevel(5)).toBe("danger");
	});
});
