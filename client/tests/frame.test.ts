import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { schedule, scheduleWrite, unschedule, unscheduleWrite } from "../src/lib/frame";

const g = globalThis as unknown as {
	requestAnimationFrame?: (cb: FrameRequestCallback) => number;
	cancelAnimationFrame?: (id: number) => void;
};

let prevRaf: typeof g.requestAnimationFrame;
let prevCaf: typeof g.cancelAnimationFrame;
let frames: FrameRequestCallback[] = [];
let cancelled = 0;

beforeEach(() => {
	prevRaf = g.requestAnimationFrame;
	prevCaf = g.cancelAnimationFrame;
	frames = [];
	cancelled = 0;
	g.requestAnimationFrame = (cb) => frames.push(cb);
	g.cancelAnimationFrame = () => {
		cancelled++;
	};
});

afterEach(() => {
	g.requestAnimationFrame = prevRaf;
	g.cancelAnimationFrame = prevCaf;
});

describe("frame batching", () => {
	test("runs all scheduled reads before any scheduled writes or write-only jobs", () => {
		const order: string[] = [];
		const kWrite = {};
		const kRead1 = {};
		const kRead2 = {};
		// Register write-only job FIRST (like a pointermove arriving before ResizeObserver)
		scheduleWrite(kWrite, () => order.push("write-only"));
		schedule(kRead1, () => {
			order.push("read-1");
			return () => order.push("write-1");
		});
		schedule(kRead2, () => {
			order.push("read-2");
			return () => order.push("write-2");
		});
		expect(frames.length).toBe(1);
		frames[0]!(16);
		expect(order).toEqual(["read-1", "read-2", "write-1", "write-2", "write-only"]);
	});

	test("unscheduleWrite cancels the pending frame when no other jobs remain", () => {
		const k = {};
		scheduleWrite(k, () => {});
		expect(frames.length).toBe(1);
		unscheduleWrite(k);
		expect(cancelled).toBe(1);
	});

	test("unschedule keeps the pending frame alive while a write-only job remains", () => {
		const kr = {};
		const kw = {};
		let ran = false;
		schedule(kr, () => {});
		scheduleWrite(kw, () => {
			ran = true;
		});
		unschedule(kr);
		expect(cancelled).toBe(0);
		frames[0]!(16);
		expect(ran).toBe(true);
	});
});
