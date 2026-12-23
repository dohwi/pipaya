import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";

class FakeContext {
	static made: FakeContext[] = [];
	state = "suspended";
	resumes = 0;
	currentTime = 0;
	destination = {};
	oscillators = 0;
	constructor() { FakeContext.made.push(this); }
	async resume() { this.resumes++; this.state = "running"; }
	async close() { this.state = "closed"; }
	private node() {
		const param = () => ({ value: 0, setValueAtTime() {}, exponentialRampToValueAtTime() {} });
		return { context: this, threshold: param(), knee: param(), ratio: param(), attack: param(), release: param(), frequency: param(), gain: param(), connect: (n: unknown) => n, start() {}, stop() {} };
	}
	createDynamicsCompressor() { return this.node(); }
	createGain() { return this.node(); }
	createOscillator() { this.oscillators++; return this.node(); }
}

const KEYS = ["window", "document", "matchMedia"] as const;
const saved = new Map<string, PropertyDescriptor | undefined>();
let win: Window;
let coarse = true;
let visibility = "visible";
let copy = 0;

beforeEach(() => {
	win = new Window();
	coarse = true;
	visibility = "visible";
	FakeContext.made = [];
	Object.assign(win, { AudioContext: FakeContext });
	Object.defineProperty(win.document, "visibilityState", { configurable: true, get: () => visibility });
	const values = { window: win, document: win.document, matchMedia: () => ({ matches: coarse }) };
	for (const k of KEYS) {
		saved.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
		Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: values[k] });
	}
});
afterEach(() => {
	for (const k of KEYS) {
		const d = saved.get(k);
		if (d) Object.defineProperty(globalThis, k, d);
		else Reflect.deleteProperty(globalThis, k);
	}
});

// the output is module state, so every test takes its own copy
const load = async () => (await import(`../src/lib/sound.ts?copy=${++copy}`)) as typeof import("../src/lib/sound");
const tap = () => win.dispatchEvent(new win.Event("pointerdown"));
const show = (state: string) => { visibility = state; win.document.dispatchEvent(new win.Event("visibilitychange")); };

test("a phone replaces the output on return, not on leaving, and cues use the new one", async () => {
	const sound = await load();
	sound.armSound(() => true);
	tap();
	const first = FakeContext.made[0]!;
	show("hidden");
	expect(first.state).toBe("running");
	sound.play("done");
	expect(first.oscillators).toBe(2);
	show("visible");
	expect(first.state).toBe("closed");
	expect(FakeContext.made.length).toBe(2);
	sound.play("recStart");
	expect(FakeContext.made[1]!.oscillators).toBe(2);
});

test("a desktop keeps its output and needs no settle time", async () => {
	coarse = false;
	const sound = await load();
	sound.armSound(() => true);
	tap();
	show("hidden");
	show("visible");
	expect(FakeContext.made.length).toBe(1);
	expect(FakeContext.made[0]!.state).toBe("running");
	expect(sound.routeSettleMs()).toBe(0);
});

test("an interrupted output is resumed on the next tap", async () => {
	const sound = await load();
	sound.armSound(() => true);
	tap();
	const c = FakeContext.made[0]!;
	c.state = "interrupted";
	tap();
	expect(c.resumes).toBe(2);
	expect(c.state).toBe("running");
});

test("with sound off nothing is opened; turning it on still previews", async () => {
	const sound = await load();
	sound.armSound(() => false);
	tap();
	show("hidden");
	show("visible");
	expect(FakeContext.made.length).toBe(0);
	await sound.preview("done");
	expect(FakeContext.made[0]!.oscillators).toBe(2);
});
