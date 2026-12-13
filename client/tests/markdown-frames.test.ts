import { afterEach, beforeEach, expect, test } from "bun:test";
import { markdownFrames } from "../src/lib/markdown-frames";

const raf = globalThis.requestAnimationFrame;
const cancel = globalThis.cancelAnimationFrame;
const pending = new Map<number, FrameRequestCallback>();
let id = 0;
beforeEach(() => {
	globalThis.requestAnimationFrame = cb => { pending.set(++id, cb); return id; };
	globalThis.cancelAnimationFrame = key => { pending.delete(key); };
});
afterEach(() => {
	pending.clear();
	globalThis.requestAnimationFrame = raf;
	globalThis.cancelAnimationFrame = cancel;
});
const frame = (at: number) => {
	const jobs = [...pending.values()];
	pending.clear();
	for (const fn of jobs) fn(at);
};

test("only the last chunk of each frame is parsed; a large settled head doesn't slow a small tail", () => {
	const seen: string[] = [];
	const stream = markdownFrames(s => seen.push(s));
	const long = "many paragraphs\n\n".repeat(2000);
	stream.push(long, 0);
	stream.push(long + "1", 1);
	expect(pending.size).toBe(1);
	frame(0);
	stream.push(long + "12", 2);
	frame(16);
	expect(seen).toEqual([long + "1", long + "12"]);
	expect(pending.size).toBe(0);
});

test("a large block makes progress during a burst and also delivers a trailing frame", () => {
	const seen: string[] = [];
	const stream = markdownFrames(s => seen.push(s));
	for (let i = 0; i <= 7; i++) {
		stream.push(String(i), 16_384);
		frame(i * 1000 / 60);
	}
	expect(seen).toEqual(["0", "3", "6"]);
	frame(150);
	expect(seen.at(-1)).toBe("7");
	stream.push("late", 16_384);
	stream.cancel();
	frame(300);
	expect(seen).not.toContain("late");
});
