import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { edgeFade, verticalFade } from "../src/lib/edge-fade";

// A minimal DOM: the actions only touch these members of the node and its host.
type Attrs = Map<string, string>;
function el(): any {
	const attrs: Attrs = new Map();
	const classes = new Set<string>();
	const listeners = new Map<string, () => void>();
	return {
		attrs,
		classes,
		classList: {
			add: (c: string) => void classes.add(c),
			remove: (c: string) => void classes.delete(c),
			contains: (c: string) => classes.has(c),
		},
		listeners,
		scrollWidth: 0,
		clientWidth: 0,
		scrollLeft: 0,
		scrollHeight: 0,
		clientHeight: 0,
		scrollTop: 0,
		parentElement: null,
		ownerDocument: null,
		closest: () => null,
		toggleAttribute(n: string, on: boolean) {
			if (on) attrs.set(n, "");
			else attrs.delete(n);
		},
		removeAttribute: (n: string) => void attrs.delete(n),
		addEventListener: (t: string, f: () => void) => void listeners.set(t, f),
		removeEventListener: (t: string) => void listeners.delete(t),
	};
}

const g = globalThis as any;
let frames: (() => void)[] = [];
let cancelled = 0;
let observers: { disconnected: boolean; cb: () => void; opts?: unknown }[] = [];
const saved = { raf: g.requestAnimationFrame, caf: g.cancelAnimationFrame, ro: g.ResizeObserver, mo: g.MutationObserver };

beforeEach(() => {
	frames = [];
	cancelled = 0;
	observers = [];
	g.requestAnimationFrame = (f: () => void) => frames.push(f);
	g.cancelAnimationFrame = () => void cancelled++;
	class Obs {
		o: { disconnected: boolean; cb: () => void; opts?: unknown };
		constructor(public cb: () => void) {
			this.o = { disconnected: false, cb };
			observers.push(this.o);
		}
		observe(_target: unknown, opts?: unknown) {
			this.o.opts = opts;
		}
		disconnect() {
			this.o.disconnected = true;
		}
	}
	g.ResizeObserver = Obs;
	g.MutationObserver = Obs;
});
afterEach(() => {
	g.requestAnimationFrame = saved.raf;
	g.cancelAnimationFrame = saved.caf;
	g.ResizeObserver = saved.ro;
	g.MutationObserver = saved.mo;
});

function setupHorizontal(h: { scrollWidth: number; clientWidth: number; scrollLeft: number; ownerDocument?: any }) {
	const node = el();
	Object.assign(node, h);
	const act = edgeFade(node);
	return { node, act };
}
const hState = (node: any) => [node.attrs.has("data-fade-start"), node.attrs.has("data-fade-end")];

function setup(h: { scrollHeight: number; clientHeight: number; scrollTop: number }) {
	const host = el();
	const node = el();
	Object.assign(node, h, { closest: () => host });
	const act = verticalFade(node);
	return { host, node, act };
}
const state = (host: any) => [host.attrs.has("data-fade-top"), host.attrs.has("data-fade-bottom")];

describe("edgeFade", () => {
	test("no overflow: adds edge-fade class and sets no fades", () => {
		const { node } = setupHorizontal({ scrollWidth: 216, clientWidth: 216, scrollLeft: 0 });
		expect(node.classes.has("edge-fade")).toBe(true);
		expect(hState(node)).toEqual([false, false]);
	});
	test("overflow of 1px or less counts as none", () => {
		const { node } = setupHorizontal({ scrollWidth: 217, clientWidth: 216, scrollLeft: 0 });
		expect(hState(node)).toEqual([false, false]);
	});
	test("overflow at start: only end fade", () => {
		const { node } = setupHorizontal({ scrollWidth: 500, clientWidth: 216, scrollLeft: 0 });
		expect(hState(node)).toEqual([false, true]);
	});
	test("middle: both fades, coalesced into one rAF on scroll", () => {
		const { node } = setupHorizontal({ scrollWidth: 500, clientWidth: 216, scrollLeft: 0 });
		node.scrollLeft = 100;
		node.listeners.get("scroll")!();
		node.listeners.get("scroll")!();
		expect(frames.length).toBe(1);
		frames[0]!();
		expect(hState(node)).toEqual([true, true]);
	});
	test("end (scrollLeft = max): only start fade", () => {
		const { node } = setupHorizontal({ scrollWidth: 500, clientWidth: 216, scrollLeft: 284 });
		expect(hState(node)).toEqual([true, false]);
	});
	test("clientWidth 0 (hidden): clears fades", () => {
		const { node } = setupHorizontal({ scrollWidth: 500, clientWidth: 216, scrollLeft: 100 });
		expect(hState(node)).toEqual([true, true]);
		node.clientWidth = 0;
		node.listeners.get("scroll")!();
		frames[0]!();
		expect(hState(node)).toEqual([false, false]);
	});
	test("clears stale end fade when a child transition or animation finishes or cancels", () => {
		for (const ev of ["transitionend", "transitioncancel", "animationend", "animationcancel"]) {
			frames = [];
			const { node } = setupHorizontal({ scrollWidth: 380, clientWidth: 216, scrollLeft: 0 });
			expect(hState(node)).toEqual([false, true]);
			// indicator finished sliding inside the strip: scrollWidth settles without changing clientWidth
			node.scrollWidth = 216;
			node.listeners.get(ev)!();
			expect(frames.length).toBe(1);
			frames[0]!();
			expect(hState(node)).toEqual([false, false]);
		}
	});
	test("MutationObserver watches characterData and style/class attributes so renames and snapped indicators resync", () => {
		const { node } = setupHorizontal({ scrollWidth: 380, clientWidth: 216, scrollLeft: 0 });
		const mo = observers[1]!;
		expect(mo.opts).toEqual({
			childList: true,
			subtree: true,
			characterData: true,
			attributes: true,
			attributeFilter: ["class", "style", "hidden", "open"],
		});
		node.scrollWidth = 216;
		mo.cb();
		frames[0]!();
		expect(hState(node)).toEqual([false, false]);
	});
	test("re-syncs when document fonts become ready, ignores resolution after destroy, and swallows rejections", async () => {
		let resolveFonts!: () => void;
		const ready = new Promise<void>((r) => {
			resolveFonts = r;
		});
		const { node } = setupHorizontal({ scrollWidth: 216, clientWidth: 216, scrollLeft: 0, ownerDocument: { fonts: { ready } } });
		node.scrollWidth = 300;
		resolveFonts();
		await ready;
		expect(frames.length).toBe(1);
		frames[0]!();
		expect(hState(node)).toEqual([false, true]);

		// Destroy before fonts.ready resolves: no frame scheduled.
		frames = [];
		let resolveLate!: () => void;
		const late = new Promise<void>((r) => {
			resolveLate = r;
		});
		const { act } = setupHorizontal({ scrollWidth: 216, clientWidth: 216, scrollLeft: 0, ownerDocument: { fonts: { ready: late } } });
		act.destroy();
		resolveLate();
		await late;
		expect(frames.length).toBe(0);

		// Rejected fonts.ready does not cause an unhandled rejection or schedule a frame.
		frames = [];
		const failing = Promise.reject(new Error("fonts failed"));
		setupHorizontal({ scrollWidth: 216, clientWidth: 216, scrollLeft: 0, ownerDocument: { fonts: { ready: failing } } });
		await failing.catch(() => {});
		expect(frames.length).toBe(0);
	});
	test("works without ResizeObserver or MutationObserver", () => {
		g.ResizeObserver = undefined;
		g.MutationObserver = undefined;
		const { node } = setupHorizontal({ scrollWidth: 500, clientWidth: 216, scrollLeft: 0 });
		expect(hState(node)).toEqual([false, true]);
	});
	test("destroy: cancels rAF, removes all listeners, disconnects observers, clears attrs and class", () => {
		const { node, act } = setupHorizontal({ scrollWidth: 500, clientWidth: 216, scrollLeft: 100 });
		node.listeners.get("scroll")!();
		act.destroy();
		expect(cancelled).toBe(1);
		expect(node.listeners.size).toBe(0);
		expect(observers.every((o) => o.disconnected)).toBe(true);
		expect(observers.length).toBe(2);
		expect(hState(node)).toEqual([false, false]);
		expect(node.classes.has("edge-fade")).toBe(false);
	});
});

describe("verticalFade", () => {
	test("no overflow: no fades", () => {
		const { host } = setup({ scrollHeight: 100, clientHeight: 100, scrollTop: 0 });
		expect(state(host)).toEqual([false, false]);
	});
	test("overflow of 1px or less counts as none", () => {
		const { host } = setup({ scrollHeight: 101, clientHeight: 100, scrollTop: 0 });
		expect(state(host)).toEqual([false, false]);
	});
	test("overflow at top: only bottom fade", () => {
		const { host } = setup({ scrollHeight: 300, clientHeight: 100, scrollTop: 0 });
		expect(state(host)).toEqual([false, true]);
	});
	test("middle: both fades, updated on scroll", () => {
		const { host, node } = setup({ scrollHeight: 300, clientHeight: 100, scrollTop: 0 });
		node.scrollTop = 100;
		node.listeners.get("scroll")!();
		expect(frames.length).toBe(1);
		node.listeners.get("scroll")!(); // coalesced
		expect(frames.length).toBe(1);
		frames[0]!();
		expect(state(host)).toEqual([true, true]);
	});
	test("bottom (scrollTop = max): only top fade", () => {
		const { host } = setup({ scrollHeight: 300, clientHeight: 100, scrollTop: 200 });
		expect(state(host)).toEqual([true, false]);
	});
	test("clientHeight 0 (hidden): clears fades", () => {
		const { host, node } = setup({ scrollHeight: 300, clientHeight: 100, scrollTop: 100 });
		expect(state(host)).toEqual([true, true]);
		node.clientHeight = 0;
		node.listeners.get("scroll")!();
		frames[0]!();
		expect(state(host)).toEqual([false, false]);
	});
	test("falls back to parentElement when there is no .vfade ancestor", () => {
		const parent = el();
		const node = el();
		Object.assign(node, { scrollHeight: 300, clientHeight: 100, scrollTop: 0, parentElement: parent });
		verticalFade(node);
		expect(parent.attrs.has("data-fade-bottom")).toBe(true);
	});
	test("no host at all does not throw", () => {
		const node = el();
		Object.assign(node, { scrollHeight: 300, clientHeight: 100 });
		expect(() => verticalFade(node).destroy()).not.toThrow();
	});
	test("works without ResizeObserver", () => {
		g.ResizeObserver = undefined;
		const { host } = setup({ scrollHeight: 300, clientHeight: 100, scrollTop: 0 });
		expect(state(host)).toEqual([false, true]);
	});
	test("transitionend clears stale bottom fade after a child collapses", () => {
		const { host, node } = setup({ scrollHeight: 300, clientHeight: 100, scrollTop: 0 });
		expect(state(host)).toEqual([false, true]);
		node.scrollHeight = 100;
		node.listeners.get("transitionend")!();
		frames[0]!();
		expect(state(host)).toEqual([false, false]);
	});
	test("destroy: cancels rAF, removes listener, disconnects, clears host", () => {
		const { host, node, act } = setup({ scrollHeight: 300, clientHeight: 100, scrollTop: 100 });
		node.listeners.get("scroll")!(); // a frame is pending
		act.destroy();
		expect(cancelled).toBe(1);
		expect(node.listeners.size).toBe(0);
		expect(observers.every((o) => o.disconnected)).toBe(true);
		expect(observers.length).toBe(2);
		expect(state(host)).toEqual([false, false]);
	});
});
