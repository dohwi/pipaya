import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { TAB_MIN_CAP_COMPACT, TAB_MIN_CAP_DESKTOP, TAB_UNBOUNDED, computeCapAround, computeTabCap, tabFit } from "../src/lib/tab-sizing";

const D = TAB_MIN_CAP_DESKTOP;

describe("computeTabCap", () => {
	test("no items, bad availableWidth: null", () => {
		expect(computeTabCap(800, 0, [], D)).toBeNull();
		expect(computeTabCap(0, 0, [100], D)).toBeNull();
		expect(computeTabCap(-5, 0, [100], D)).toBeNull();
		expect(computeTabCap(NaN, 0, [100], D)).toBeNull();
		expect(computeTabCap(Infinity, 0, [100], D)).toBeNull();
	});
	test("everything fits: null", () => {
		expect(computeTabCap(800, 20, [200, 200, 200], D)).toBeNull();
	});
	test("negative / NaN fixed and widths count as 0", () => {
		expect(computeTabCap(100, -50, [50, NaN, -3], D)).toBeNull();
		expect(computeTabCap(100, NaN, [50], D)).toBeNull();
	});
	test("invalid minCap falls back to the desktop floor", () => {
		expect(computeTabCap(10, 0, [500], NaN)).toBe(D);
		expect(computeTabCap(10, 0, [500], -1)).toBe(D);
	});
	test("single ultra-long tab takes the whole budget", () => {
		expect(computeTabCap(500, 20, [2000], D)).toBe(479);
	});
	test("mixed short and long: short stays untouched", () => {
		// budget 599: 100 stays, the two long share 499 -> 249
		expect(computeTabCap(600, 0, [100, 1000, 1000], D)).toBe(249);
	});
	test("multi-tier water-filling", () => {
		// budget 999: 100 stays, 200 stays (<= 349.5), 700s share 699 -> 349
		expect(computeTabCap(1000, 0, [700, 100, 700, 200], D)).toBe(349);
		// budget 999: 150 stays (<=333), 300 doesn't fit under (849/2=424 ok stays) -> then 900 gets 549
		expect(computeTabCap(1000, 0, [900, 150, 300], D)).toBe(549);
	});
	test("floor clamps, desktop and compact", () => {
		expect(computeTabCap(300, 0, [400, 400, 400], D)).toBe(D);
		expect(computeTabCap(300, 0, [400, 400, 400], TAB_MIN_CAP_COMPACT)).toBe(TAB_MIN_CAP_COMPACT);
		expect(computeTabCap(50, 100, [400], D)).toBe(D); // budget <= 0
	});
	test("safetyPx boundary", () => {
		expect(computeTabCap(300, 0, [150, 150], D, 0)).toBeNull();
		expect(computeTabCap(300, 0, [150, 150], D, 1)).toBe(149);
		expect(computeTabCap(300, 0, [150, 150], D)).toBe(149);
	});
});

/* ---- tabFit with DOM mocks ---- */
const g = globalThis as any;
const saved = { raf: g.requestAnimationFrame, caf: g.cancelAnimationFrame, ro: g.ResizeObserver, mo: g.MutationObserver };
let frames: (() => void)[] = [];
let cancelled = 0;
let observers: any[] = [];

beforeEach(() => {
	frames = [];
	cancelled = 0;
	observers = [];
	g.requestAnimationFrame = (f: () => void) => frames.push(f);
	g.cancelAnimationFrame = () => void cancelled++;
	class Obs {
		disconnected = false;
		constructor(public cb: (...a: any[]) => void) {
			observers.push(this);
		}
		targets: any[] = [];
		observe(t: any) {
			this.targets.push(t);
		}
		disconnect() {
			this.disconnected = true;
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

type Mock = any;
/** An element with a class list, a rect (left/width) and optional children. */
function node(classes: string, left: number, width: number, extra: Mock = {}): Mock {
	const cls = new Set(classes.split(" ").filter(Boolean));
	const n: Mock = {
		classList: { contains: (c: string) => cls.has(c) },
		rect: { left, width },
		children: [] as Mock[],
		inner: [] as Mock[],
		renaming: false,
		scale: 1, // viewport px per layout px: the CSS root zoom multiplies rects, never clientWidth
		style: { display: "block", paddingLeft: "0px", paddingRight: "0px" },
		getBoundingClientRect() {
			const s = this.scale;
			return { left: this.rect.left * s, width: this.rect.width * s, right: (this.rect.left + this.rect.width) * s };
		},
		querySelector(sel: string) {
			return sel === ".inline-rename" && this.renaming ? {} : null;
		},
		querySelectorAll(sel: string) {
			return sel === ".gitem" ? this.inner : [];
		},
		firstElementChild: null,
		...extra,
	};
	return n;
}

interface Setup {
	strip: Mock;
	bar: Mock;
	props: Map<string, string>;
	events: string[];
	media: { listeners: Map<string, () => void>; matches: boolean };
}
/** bar 1000px: padding 0, tabs strip with padding 8/4, "+" 30px, count slot padding 8 + 28px button (stretched wide).
 *  `zoom` is the CSS root zoom of ui-scale.ts: every mock rect is then a viewport rect (scaled), clientWidth and
 *  scrollLeft stay layout px. */
function setup(o: { tabs?: number[]; barWidth?: number; mobile?: boolean; compact?: boolean; paused?: boolean; fonts?: Promise<unknown>; zoom?: number } = {}) {
	const widths = o.tabs ?? [300, 300, 300];
	const zoom = o.zoom ?? 1;
	const props = new Map<string, string>();
	const events: string[] = [];
	const slide = node("slide-ind", 0, 9000);
	let x = 8;
	const kids = widths.map((w) => {
		const t = node("tab", x, w);
		x += w + 4;
		return t;
	});
	const tail = node("tail", x, 4);
	const strip = node("tabs", 0, 600, {
		scrollLeft: 0,
		children: [slide, ...kids, tail],
		style: { paddingLeft: "8px", paddingRight: "0px", display: "flex" },
		setProperty: undefined,
		dispatchEvent: (e: Event) => void events.push(e.type),
	});
	strip.style = {
		paddingLeft: "8px",
		paddingRight: "0px",
		setProperty: (k: string, v: string) => void props.set(k, v),
		removeProperty: (k: string) => void props.delete(k),
	};
	const add = node("ctlslot add", 0, 30);
	const countBtn = node("", 0, 28);
	const count = node("ctlslot count", 0, 500, { firstElementChild: countBtn });
	count.style = { display: "flex", paddingLeft: "8px", paddingRight: "0px" };
	if (o.mobile) {
		add.style = { display: "none" };
		count.style = { display: "none", paddingLeft: "8px", paddingRight: "0px" };
	}
	const bar = node("bar", 0, o.barWidth ?? 1000, { clientWidth: o.barWidth ?? 1000, children: [strip, add, count], style: { paddingLeft: "0px", paddingRight: "0px" } });
	strip.parentElement = bar;
	const media = { listeners: new Map<string, () => void>(), matches: !!o.compact };
	const view = {
		getComputedStyle: (e: Mock) => e.style,
		matchMedia: () => ({
			get matches() {
				return media.matches;
			},
			addEventListener: (t: string, f: () => void) => void media.listeners.set(t, f),
			removeEventListener: (t: string) => void media.listeners.delete(t),
		}),
	};
	strip.ownerDocument = {
		defaultView: view,
		documentElement: { style: { getPropertyValue: (k: string) => (k === "--ui-zoom" ? String(zoom) : "") } },
		fonts: { ready: o.fonts ?? Promise.resolve() },
	};
	/** a real rect under a zoomed root is in viewport px: scale everything the bar holds */
	const scale = (n: Mock): void => {
		n.scale = zoom;
		for (const c of n.children) scale(c);
		for (const c of n.inner) scale(c);
		if (n.firstElementChild) scale(n.firstElementChild);
	};
	scale(bar);
	const act = tabFit(strip, { paused: o.paused });
	return { strip, bar, props, events, media, act, kids, view } as Setup & { act: ReturnType<typeof tabFit>; kids: Mock[]; view: Mock };
}

describe("computeCapAround", () => {
	test("the open tab keeps up to openMin, the others share the rest", () => {
		// 901 for five 300s: 180 each. The open one takes 240 first: 661 / 4 = 165
		expect(computeCapAround(934, 32, [300, 300, 300, 300, 300], 1, 240, D)).toBe(165);
		// a short open tab takes no more than its own width
		expect(computeCapAround(934, 32, [300, 150, 300, 300, 300], 1, 240, D)).toBe(computeTabCap(934, 32, [300, 150, 300, 300, 300], D));
	});
	test("no open tab, no openMin, or everything fits: the plain cap", () => {
		expect(computeCapAround(934, 32, [300, 300, 300, 300, 300], -1, 240, D)).toBe(180);
		expect(computeCapAround(934, 32, [300, 300, 300, 300, 300], 1, 0, D)).toBe(180);
		expect(computeCapAround(934, 32, [100, 100], 1, 240, D)).toBeNull();
	});
	test("short tabs beside a long open one keep the shared cap", () => {
		expect(computeCapAround(400, 0, [130, 500, 130], 1, 240, D)).toBe(D);
	});
});

describe("tabFit", () => {
	test("everything fits: --tab-max is an unbounded px length, never none", () => {
		const s = setup({ tabs: [100, 100] });
		expect(s.props.get("--tab-max")).toBe(`${TAB_UNBOUNDED}px`);
	});
	test("overflow: caps tabs; available = bar - add - count padding/button", () => {
		// available 1000 - 30 - (8+28) = 934; fixed = 8 + 3*4 gaps... natural = (8+900+12+4) = 924 -> fits
		expect(setup().props.get("--tab-max")).toBe(`${TAB_UNBOUNDED}px`);
		// five 300s: natural = 8+1500+20+4 = 1532, fixed 32, budget 934-32-1 = 901 -> 180
		const s = setup({ tabs: [300, 300, 300, 300, 300] });
		expect(s.props.get("--tab-max")).toBe("180px");
	});
	test("hidden mobile slots do not count", () => {
		// five 300s: budget 1000 - 32 - 1 = 967 -> 193
		const s = setup({ tabs: [300, 300, 300, 300, 300], mobile: true });
		expect(s.props.get("--tab-max")).toBe("193px");
	});
	test("slide indicator is ignored when measuring the flow", () => {
		// the mock indicator is 9000 wide: counted, the fixed width would explode and the cap hit the floor
		const s = setup({ tabs: [300, 300, 300, 300, 300] });
		expect(s.props.get("--tab-max")).not.toBe(`${D}px`);
	});
	test("compact floor", () => {
		const d = setup({ tabs: [400, 400, 400, 400], barWidth: 300 });
		expect(d.props.get("--tab-max")).toBe(`${D}px`);
		const c = setup({ tabs: [400, 400, 400, 400], barWidth: 300, compact: true });
		expect(c.props.get("--tab-max")).toBe(`${TAB_MIN_CAP_COMPACT}px`);
	});
	test("a tab being renamed is not shrunk (counts as fixed)", () => {
		const a = setup({ tabs: [300, 300, 300, 300, 300] });
		expect(a.props.get("--tab-max")).toBe("180px");
		const s = setup({ tabs: [300, 300, 300, 300, 300] });
		s.kids[0].renaming = true;
		s.act.update({ paused: true });
		s.act.update({ paused: false });
		// fixed 332, budget 934-332-1 = 601 over four tabs -> 150
		expect(s.props.get("--tab-max")).toBe("150px");
	});
	test("group items (.gitem in .gbox) are shrinkable", () => {
		const s = setup({ tabs: [] });
		const item = node("gitem", 20, 700);
		const item2 = node("gitem", 720, 700);
		const box = node("gbox", 8, 1420, { inner: [item, item2] });
		s.strip.children.splice(1, 0, box);
		s.act.update({ paused: true });
		s.act.update({ paused: false });
		// natural 1428 - items 1400 = fixed 28; budget 934 - 28 - 1 = 905 -> 452 each
		expect(s.props.get("--tab-max")).toBe("452px");
	});
	test("mutations schedule one frame; running it measures", () => {
		const s = setup({ tabs: [300, 300, 300, 300, 300] });
		const mo = observers[1];
		const rec = [{ type: "attributes", target: { nodeType: 1, closest: () => null } }];
		mo.cb(rec);
		mo.cb(rec);
		expect(frames.length).toBe(1);
		s.bar.clientWidth = 2000;
		frames[0]!();
		expect(s.props.get("--tab-max")).toBe(`${TAB_UNBOUNDED}px`);
		mo.cb(rec);
		expect(frames.length).toBe(2); // the slot is free again
	});
	test("a direct measure cancels the queued frame", () => {
		const s = setup({ tabs: [300] });
		observers[1].cb([{ type: "attributes", target: { nodeType: 1, closest: () => null } }]);
		observers[0].cb();
		expect(cancelled).toBe(1);
		s.act.destroy();
		expect(cancelled).toBe(1);
	});
	test("scrolled strip: origin accounts for scrollLeft", () => {
		const s = setup({ tabs: [300, 300, 300, 300, 300] });
		s.strip.scrollLeft = 100;
		for (const c of s.strip.children) c.rect.left -= 100;
		s.act.update({ paused: true });
		s.act.update({ paused: false });
		expect(s.props.get("--tab-max")).toBe("180px");
		expect(s.strip.scrollLeft).toBe(100);
	});
	test("fonts.ready after destroy is a no-op", async () => {
		let done!: () => void;
		const s = setup({ tabs: [300, 300, 300, 300, 300], fonts: new Promise<void>((r) => (done = r)) });
		s.act.destroy();
		done();
		await Promise.resolve();
		await Promise.resolve();
		expect(s.props.has("--tab-max")).toBe(false);
	});
	test("ResizeObserver watches the count button, not the stretching slot", () => {
		const s = setup();
		const seen: any[] = observers[0].targets;
		const count = s.bar.children[2];
		expect(seen).toContain(s.bar);
		expect(seen).toContain(s.bar.children[1]);
		expect(seen).toContain(count.firstElementChild);
		expect(seen).not.toContain(count);
	});
	test("paused (drag) skips measuring; resume re-measures", () => {
		const s = setup({ tabs: [300, 300, 300, 300, 300], paused: true });
		expect(s.props.has("--tab-max")).toBe(false);
		s.act.update({ paused: false });
		expect(s.props.get("--tab-max")).toBe("180px");
		// pausing again does not clear it
		s.act.update({ paused: true });
		expect(s.props.get("--tab-max")).toBe("180px");
	});
	test("scroll event only when the value changes", () => {
		const s = setup({ tabs: [300, 300, 300, 300, 300] });
		expect(s.events).toEqual(["scroll"]);
		s.act.update({ paused: true });
		s.act.update({ paused: false }); // same value
		expect(s.events).toEqual(["scroll"]);
		s.bar.clientWidth = 2000;
		s.act.update({ paused: true });
		s.act.update({ paused: false });
		expect(s.events).toEqual(["scroll", "scroll"]);
	});
	test("scrollLeft is restored when the value is unchanged", () => {
		const s = setup({ tabs: [300, 300, 300, 300, 300] });
		s.strip.scrollLeft = 120;
		// a measurement that moves scrollLeft (the browser clamps it while the tabs briefly widen)
		const orig = s.strip.style.setProperty;
		s.strip.style.setProperty = (k: string, v: string) => {
			if (v === `${TAB_UNBOUNDED}px`) s.strip.scrollLeft = 0;
			orig(k, v);
		};
		s.act.update({ paused: true });
		s.act.update({ paused: false });
		expect(s.strip.scrollLeft).toBe(120);
	});
	test("media change switches the floor", () => {
		const s = setup({ tabs: [400, 400, 400, 400], barWidth: 300 });
		expect(s.props.get("--tab-max")).toBe(`${D}px`);
		s.media.matches = true;
		s.media.listeners.get("change")!();
		expect(s.props.get("--tab-max")).toBe(`${TAB_MIN_CAP_COMPACT}px`);
	});
	test("ResizeObserver measures directly without toggling --tab-max to unbounded", () => {
		const s = setup({ tabs: [300, 300, 300, 300, 300] });
		const written: string[] = [];
		const orig = s.strip.style.setProperty;
		s.strip.style.setProperty = (k: string, v: string) => {
			written.push(v);
			orig(k, v);
		};
		s.bar.clientWidth = 850;
		const ro = observers[0];
		ro.cb();
		expect(written).toEqual(["150px"]);
		s.bar.clientWidth = 2000;
		ro.cb();
		expect(s.props.get("--tab-max")).toBe(`${TAB_UNBOUNDED}px`);
		expect(written).toEqual(["150px", `${TAB_UNBOUNDED}px`]);
	});
	test("destroy: cancels rAF, disconnects, removes listener and property", () => {
		const s = setup({ tabs: [300, 300, 300, 300, 300] });
		const mo = observers[1];
		mo.cb([{ type: "childList", target: { nodeType: 1, closest: () => null }, addedNodes: [{ nodeType: 1, closest: () => null }], removedNodes: [] }]);
		expect(frames.length).toBe(1);
		s.act.destroy();
		expect(cancelled).toBe(1);
		expect(observers.every((o) => o.disconnected)).toBe(true);
		expect(s.media.listeners.has("change")).toBe(false);
		expect(s.props.has("--tab-max")).toBe(false);
	});
	test("mutations on the sliding indicator alone are ignored", () => {
		setup({ tabs: [300] });
		const mo = observers[1];
		mo.cb([{ type: "attributes", target: { nodeType: 1, closest: (s: string) => (s === ".slide-ind" ? {} : null) } }]);
		expect(frames.length).toBe(0);
	});
});

describe("tabFit at a CSS root zoom", () => {
	const many = [300, 300, 300, 300, 300];
	test("80%: the slots use layout px, so the cap matches 100%", () => {
		expect(setup({ tabs: many, zoom: 0.8 }).props.get("--tab-max")).toBe("180px");
	});
	test("150%: the same cap as at 100%, and a roomy bar still stays unbounded", () => {
		expect(setup({ tabs: many, zoom: 1.5 }).props.get("--tab-max")).toBe("180px");
		expect(setup({ tabs: many, zoom: 1.5, barWidth: 2000 }).props.get("--tab-max")).toBe(`${TAB_UNBOUNDED}px`);
	});
	test("scrolled strip: origin divides zoom and still accounts for scrollLeft", () => {
		// 1200s make the cap sensitive to a fixed width that is read in the wrong px
		const s = setup({ tabs: [1200, 1200], zoom: 1.5 });
		const shift = 11 - 100; // the bar's left padding, then scrolled 100 layout px
		s.strip.rect.left = 11;
		for (const c of s.strip.children) c.rect.left += shift;
		s.strip.scrollLeft = 100;
		s.act.update({ paused: true });
		s.act.update({ paused: false });
		// natural 2420 - the 2400 of two tabs = 20 fixed; budget 934 - 20 - 1 = 913 -> 456
		expect(s.props.get("--tab-max")).toBe("456px");
		expect(s.strip.scrollLeft).toBe(100);
	});
	test("a resize re-measures from the cached natural geometry (one root read, no unbounded flash)", () => {
		const s = setup({ tabs: many, zoom: 1.2 });
		const written: string[] = [];
		const orig = s.strip.style.setProperty;
		s.strip.style.setProperty = (k: string, v: string) => {
			written.push(v);
			orig(k, v);
		};
		s.bar.clientWidth = 850;
		observers[0].cb();
		expect(written).toEqual(["150px"]);
		s.bar.clientWidth = 2000;
		observers[0].cb();
		expect(written).toEqual(["150px", `${TAB_UNBOUNDED}px`]);
	});
});
