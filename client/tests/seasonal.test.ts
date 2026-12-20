import { describe, expect, test } from "bun:test";
import { parseSeasonal } from "../src/lib/seasonal";

describe("parseSeasonal", () => {
	test("only a stored false turns it off", () => {
		expect(parseSeasonal(false)).toBe(false);
		for (const raw of [true, undefined, null, 0, "", "false"]) expect(parseSeasonal(raw)).toBe(true);
	});
});
