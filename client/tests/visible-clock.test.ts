import { expect, test } from "bun:test";
import { visibleClock } from "../src/lib/visible-clock";

test("split panes share a timer, suspend while hidden and catch up on return", () => {
	const saved = ["document", "setInterval", "clearInterval"].map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
	const page = Object.assign(new EventTarget(), { hidden: false });
	const timers = new Set<() => void>();
	Object.defineProperties(globalThis, {
		document: { configurable: true, value: page },
		setInterval: { configurable: true, value: (fn: () => void) => { timers.add(fn); return fn; } },
		clearInterval: { configurable: true, value: (fn: () => void) => timers.delete(fn) },
	});
	try {
		const subscribe = visibleClock(1000);
		let a = 0, b = 0;
		const stopA = subscribe(() => a++), stopB = subscribe(() => b++);
		expect(timers.size).toBe(1);
		for (const tick of timers) tick();
		expect([a, b]).toEqual([2, 2]);
		page.hidden = true;
		page.dispatchEvent(new Event("visibilitychange"));
		expect(timers.size).toBe(0);
		stopA();
		page.hidden = false;
		page.dispatchEvent(new Event("visibilitychange"));
		expect([a, b]).toEqual([2, 3]);
		stopB();
		page.dispatchEvent(new Event("visibilitychange"));
		expect(timers.size).toBe(0);
	} finally {
		for (const [key, descriptor] of saved) descriptor ? Object.defineProperty(globalThis, key, descriptor) : Reflect.deleteProperty(globalThis, key);
	}
});
