import { describe, expect, test } from "bun:test";
import { averageSpeed, learnTokens, measuredSpeed, SpeedMeter, textUnits, tokensPerUnit } from "../src/lib/output-speed";
import type { AssistantItem } from "../src/lib/types";

const text = (s: string) => ({ type: "text" as const, text: s });
const thinking = (s: string) => ({ type: "thinking" as const, text: s, done: true });
const usage = (output: number, reasoning?: number) => ({ input: 1, output, totalTokens: output + 1, reasoning });
const reply = (model: string, blocks: AssistantItem["blocks"], u: AssistantItem["usage"], stopReason: AssistantItem["stopReason"] = "stop") => ({ provider: "p", model, blocks, usage: u, stopReason });

describe("measured speed", () => {
	test("leaves the wait for the first token out", () => {
		expect(measuredSpeed({ blocks: [text("x")], usage: usage(200), outputMs: 4000, visibleMs: 4000 })).toBe(50);
	});
	test("with thinking, times what follows it", () => {
		expect(measuredSpeed({ blocks: [thinking("t"), text("x")], usage: usage(1000, 900), outputMs: 3000, visibleMs: 2000 })).toBe(50);
	});
	test("thinking then a one-piece tool call: the whole output", () => {
		expect(measuredSpeed({ blocks: [thinking("t")], usage: usage(300, 250), outputMs: 3000, visibleMs: 0 })).toBe(100);
	});
	test("no figure when it would be a guess", () => {
		expect(measuredSpeed({ blocks: [text("x")], usage: usage(500, 480), outputMs: 100, visibleMs: 100 })).toBeNull(); // hidden thinking
		expect(measuredSpeed({ blocks: [text("x")], usage: usage(500), outputMs: 10, visibleMs: 10 })).toBeNull(); // one piece
		expect(measuredSpeed({ blocks: [text("x")], usage: usage(5), outputMs: 900, visibleMs: 900 })).toBeNull(); // too short
		expect(measuredSpeed({ blocks: [text("x")], usage: usage(500) })).toBeNull(); // older server
		expect(measuredSpeed({ blocks: [], usage: undefined })).toBeNull();
	});
});

describe("average speed", () => {
	test("weighs replies by their time and skips the ones without a figure", () => {
		const fast = { blocks: [text("x")], usage: usage(100), outputMs: 1000, visibleMs: 1000 };
		const slow = { blocks: [text("x")], usage: usage(200), outputMs: 9000, visibleMs: 9000 };
		const short = { blocks: [text("x")], usage: usage(5), outputMs: 900, visibleMs: 900 };
		expect(averageSpeed([fast, short, slow])).toEqual({ rate: 30, count: 2 });
	});
	test("nothing measurable", () => {
		expect(averageSpeed([])).toBeNull();
		expect(averageSpeed([{ blocks: [], usage: undefined }])).toBeNull();
	});
});

describe("live speed", () => {
	test("Hangul counts double", () => expect(textUnits("ab한글")).toBe(6));

	test("learns each kind apart and ignores failed replies", () => {
		learnTokens(reply("m1", [thinking("a".repeat(100)), text("b".repeat(100))], usage(60, 50)));
		learnTokens(reply("m1", [text("b".repeat(100))], usage(9000), "aborted"));
		expect(tokensPerUnit({ provider: "p", model: "m1" }, "thinking")).toBeCloseTo(0.5);
		expect(tokensPerUnit({ provider: "p", model: "m1" }, "visible")).toBeCloseTo(0.1);
	});

	test("follows the stream through thinking into the answer, without the pause between", () => {
		const m = { provider: "p", model: "m2" };
		learnTokens(reply("m2", [thinking("a".repeat(100)), text("b".repeat(100))], usage(100, 50)));
		const meter = new SpeedMeter();
		expect(meter.rate(m)).toBeNull();
		for (let i = 0; i <= 10; i++) meter.add(1000 + i * 100, "thinking", "a".repeat(10)); // 100 units/s x 0.5
		expect(meter.rate(m)).toBeCloseTo(50);
		for (let i = 0; i <= 40; i++) meter.add(9000 + i * 100, "visible", "b".repeat(20)); // 200 units/s x 0.5
		expect(meter.rate(m)).toBeCloseTo(100); // the thinking has left the window
		meter.reset();
		expect(meter.rate(m)).toBeNull();
	});
});
