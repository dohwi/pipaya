import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import {
	attachInlineMediaZoom,
	clampZoomPan,
	isTrackpadPan,
	panBy,
	pinchStep,
	wheelZoomFactor,
	zoomAtPoint,
	type ZoomBounds,
} from "../src/lib/media-zoom";

const B: ZoomBounds = { contentW: 400, contentH: 200, viewW: 400, viewH: 200 };

describe("clampZoomPan", () => {
	test("clamps the scale to [1, 8]", () => {
		expect(clampZoomPan({ scale: 20, x: 0, y: 0 }).scale).toBe(8);
		expect(clampZoomPan({ scale: 0.2, x: 5, y: 5 })).toEqual({ scale: 1, x: 0, y: 0 });
		expect(clampZoomPan({ scale: -3, x: 5, y: 5 })).toEqual({ scale: 1, x: 0, y: 0 });
	});
	test("snaps near 1 to the centre", () => {
		expect(clampZoomPan({ scale: 1.001, x: 30, y: 9 })).toEqual({ scale: 1, x: 0, y: 0 });
		expect(clampZoomPan({ scale: 1.01, x: 3, y: 9 }).scale).toBe(1.01);
	});
	test("clamps the pan to ±(content*scale-view)/2", () => {
		expect(clampZoomPan({ scale: 2, x: 999, y: -999 }, B)).toEqual({ scale: 2, x: 200, y: -100 });
		expect(clampZoomPan({ scale: 2, x: 50, y: 20 }, B)).toEqual({ scale: 2, x: 50, y: 20 });
	});
	test("a content smaller than the view cannot move; bad bounds do not throw", () => {
		const small: ZoomBounds = { contentW: 100, contentH: 100, viewW: 400, viewH: 400 };
		expect(clampZoomPan({ scale: 2, x: 50, y: 50 }, small)).toEqual({ scale: 2, x: 0, y: 0 });
		for (const bad of [0, NaN, Infinity, -5]) {
			const r = clampZoomPan({ scale: 2, x: 10, y: 10 }, { contentW: bad, contentH: bad, viewW: bad, viewH: bad });
			expect(Number.isFinite(r.x) && Number.isFinite(r.y)).toBe(true);
		}
	});
	test("NaN / Infinity state falls back to a finite state", () => {
		expect(clampZoomPan({ scale: NaN, x: NaN, y: Infinity })).toEqual({ scale: 1, x: 0, y: 0 });
		const r = clampZoomPan({ scale: 2, x: NaN, y: Infinity });
		expect(r).toEqual({ scale: 2, x: 0, y: 0 });
		expect(clampZoomPan({ scale: Infinity, x: 0, y: 0 }).scale).toBe(1); // not a number: fit size
	});
});

describe("zoomAtPoint / panBy", () => {
	test("keeps the point under the cursor fixed", () => {
		const r = zoomAtPoint({ scale: 1, x: 0, y: 0 }, 2, 100, 50);
		expect(r).toEqual({ scale: 2, x: -100, y: -50 });
	});
	test("zooming out to 1 recentres; bad input is ignored", () => {
		expect(zoomAtPoint({ scale: 2, x: 40, y: 40 }, 1, 10, 10)).toEqual({ scale: 1, x: 0, y: 0 });
		expect(zoomAtPoint({ scale: 2, x: 4, y: 4 }, NaN, 0, 0).scale).toBe(2);
		expect(zoomAtPoint({ scale: 1, x: 0, y: 0 }, 99, NaN, NaN).scale).toBe(8);
	});
	test("panBy moves a zoomed picture within bounds and leaves fit size alone", () => {
		expect(panBy({ scale: 1, x: 0, y: 0 }, 50, 50, B)).toEqual({ scale: 1, x: 0, y: 0 });
		expect(panBy({ scale: 2, x: 190, y: 0 }, 50, 10, B)).toEqual({ scale: 2, x: 200, y: 10 });
		expect(panBy({ scale: 2, x: 0, y: 0 }, NaN, 0, B)).toEqual({ scale: 2, x: 0, y: 0 });
	});
});

describe("pinchStep", () => {
	test("zooms around the midpoint", () => {
		const m = { x: 100, y: 0 };
		const r = pinchStep({ scale: 1, x: 0, y: 0 }, m, m, 100, 200);
		expect(r.scale).toBe(2);
		expect(r.x).toBe(-100); // the point under the fingers did not move
	});
	test("a moving midpoint pans at the same time", () => {
		const r = pinchStep({ scale: 2, x: 0, y: 0 }, { x: 0, y: 0 }, { x: 30, y: -10 }, 100, 100);
		expect(r).toEqual({ scale: 2, x: 30, y: -10 });
	});
	test("dPrev <= 0 (or bad) only pans", () => {
		for (const d of [0, -1, NaN]) {
			const r = pinchStep({ scale: 2, x: 0, y: 0 }, { x: 0, y: 0 }, { x: 5, y: 5 }, d, 100);
			expect(r).toEqual({ scale: 2, x: 5, y: 5 });
		}
	});
	test("stays within [1, 8] and bounds", () => {
		const m = { x: 0, y: 0 };
		expect(pinchStep({ scale: 7, x: 0, y: 0 }, m, m, 10, 1000).scale).toBe(8);
		expect(pinchStep({ scale: 2, x: 0, y: 0 }, m, m, 1000, 1)).toEqual({ scale: 1, x: 0, y: 0 });
		expect(pinchStep({ scale: 2, x: 0, y: 0 }, m, { x: 900, y: 0 }, 100, 100, B).x).toBe(200);
	});
});

describe("wheel", () => {
	const notch = (e: { deltaY: number; ctrlKey?: boolean; metaKey?: boolean }) => wheelZoomFactor(e);
	test("a mouse Ctrl+wheel notch is gentle, a trackpad pinch is steeper per pixel, plain wheel is gentlest", () => {
		const mouse = notch({ deltaY: -100, ctrlKey: true });
		expect(mouse).toBeGreaterThan(1.2);
		expect(mouse).toBeLessThan(1.4); // not ~2.7x
		const pinch = notch({ deltaY: -10, ctrlKey: true });
		expect(pinch).toBeCloseTo(Math.exp(0.1), 5);
		const plain = notch({ deltaY: -100 });
		expect(plain).toBeCloseTo(Math.exp(0.22), 5);
		expect(notch({ deltaY: -100, metaKey: true })).toBeCloseTo(mouse, 5);
	});
	test("one event is capped, zero and NaN do nothing", () => {
		expect(notch({ deltaY: -100000, ctrlKey: true })).toBeCloseTo(Math.exp(0.336), 5);
		expect(notch({ deltaY: 0, ctrlKey: true })).toBe(1);
		expect(notch({ deltaY: NaN })).toBe(1);
		expect(notch({ deltaY: 100, ctrlKey: true })).toBeLessThan(1);
	});
	test("isTrackpadPan: small or horizontal plain scroll pans, notches and ctrl do not", () => {
		expect(isTrackpadPan({ deltaX: 0, deltaY: 10 })).toBe(true);
		expect(isTrackpadPan({ deltaX: 5, deltaY: 120 })).toBe(true);
		expect(isTrackpadPan({ deltaX: 0, deltaY: 100 })).toBe(false);
		expect(isTrackpadPan({ deltaX: 0, deltaY: 10, ctrlKey: true })).toBe(false);
	});
});

describe("attachInlineMediaZoom", () => {
	let win: Window;
	const g = globalThis as Record<string, unknown>;
	const saved: Record<string, unknown> = {};
	beforeEach(() => {
		win = new Window();
		for (const k of ["window", "document", "Event"]) saved[k] = g[k];
		g.window = win;
		g.document = win.document;
		g.Event = win.Event;
	});
	afterEach(() => {
		for (const k of Object.keys(saved)) g[k] = saved[k];
		win.close();
	});

	function setup() {
		const host = document.createElement("div");
		const target = document.createElement("img");
		const bar = document.createElement("div");
		bar.className = "wd-video-bar";
		const btn = document.createElement("button");
		bar.append(btn);
		host.append(target, bar);
		document.body.append(host);
		const size = (el: HTMLElement, w: number, h: number) => {
			Object.defineProperty(el, "offsetWidth", { value: w, configurable: true });
			Object.defineProperty(el, "offsetHeight", { value: h, configurable: true });
			Object.defineProperty(el, "clientWidth", { value: w, configurable: true });
			Object.defineProperty(el, "clientHeight", { value: h, configurable: true });
		};
		size(host, 400, 200);
		size(target, 400, 200);
		host.getBoundingClientRect = () => ({ left: 0, top: 0, right: 400, bottom: 200, width: 400, height: 200, x: 0, y: 0 }) as DOMRect;
		let clicks = 0;
		host.addEventListener("click", () => clicks++); // bubble phase: what a play/pause toggle or the Lightbox opener listens to
		const z = attachInlineMediaZoom({ host, target });
		const wheel = (init: WheelEventInit) => {
			const e = new win.WheelEvent("wheel", { bubbles: true, cancelable: true, clientX: 200, clientY: 100, ...init });
			// happy-dom's WheelEvent drops the modifier flags of its init
			for (const k of ["ctrlKey", "metaKey"] as const) Object.defineProperty(e, k, { value: !!init[k], configurable: true });
			(target as unknown as EventTarget).dispatchEvent(e as unknown as Event);
			return e;
		};
		const ptr = (type: string, init: PointerEventInit, el: EventTarget = target) => {
			const e = new win.PointerEvent(type, { bubbles: true, cancelable: true, pointerType: "touch", button: 0, ...init });
			el.dispatchEvent(e as unknown as Event);
			return e;
		};
		const click = (el: EventTarget = target) => el.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event);
		return { host, target, bar, btn, z, wheel, ptr, click, clicks: () => clicks };
	}
	const tick = () => new Promise((r) => setTimeout(r, 5));

	test("Ctrl+wheel zooms and is prevented; plain wheel at 1x is left to the page", () => {
		const s = setup();
		expect(s.wheel({ deltaY: 100 }).defaultPrevented).toBe(false);
		expect(s.z.state().scale).toBe(1);
		const e = s.wheel({ deltaY: -100, ctrlKey: true });
		expect(e.defaultPrevented).toBe(true);
		expect(s.z.state().scale).toBeGreaterThan(1.2);
		expect(s.z.state().scale).toBeLessThan(1.4);
		expect(s.target.style.transform).toContain("scale(");
		expect(s.host.style.touchAction).toBe("none");
		expect(s.wheel({ deltaY: -100, metaKey: true }).defaultPrevented).toBe(true);
		s.z.dispose();
	});

	test("plainWheel option zooms with a plain wheel", () => {
		const host = document.createElement("div");
		const target = document.createElement("video");
		host.append(target);
		document.body.append(host);
		const z = attachInlineMediaZoom({ host, target, plainWheel: () => true, bounds: () => ({ contentW: 400, contentH: 200, viewW: 400, viewH: 200 }) });
		const e = new win.WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -100 });
		target.dispatchEvent(e as unknown as Event);
		expect(e.defaultPrevented).toBe(true);
		expect(z.state().scale).toBeGreaterThan(1);
		z.dispose();
	});

	test("two-finger pinch zooms around the midpoint; the click afterwards is swallowed", async () => {
		const s = setup();
		s.ptr("pointerdown", { pointerId: 1, clientX: 150, clientY: 100 });
		s.ptr("pointerdown", { pointerId: 2, clientX: 250, clientY: 100 });
		s.ptr("pointermove", { pointerId: 1, clientX: 100, clientY: 100 });
		s.ptr("pointermove", { pointerId: 2, clientX: 300, clientY: 100 });
		expect(s.z.state().scale).toBeCloseTo(2, 5);
		s.ptr("pointerup", { pointerId: 1, clientX: 100, clientY: 100 });
		s.ptr("pointerup", { pointerId: 2, clientX: 300, clientY: 100 });
		s.click();
		expect(s.clicks()).toBe(0);
		await tick();
		s.click(); // a later, real tap goes through
		expect(s.clicks()).toBe(1);
		s.z.dispose();
	});

	test("one-finger pan when zoomed moves clamped and suppresses the click; a tap does not", async () => {
		const s = setup();
		s.z.zoomBy(2);
		expect(s.z.state().scale).toBe(2);
		s.ptr("pointerdown", { pointerId: 1, clientX: 200, clientY: 100 });
		s.ptr("pointermove", { pointerId: 1, clientX: 260, clientY: 110 });
		expect(s.z.state().x).toBe(60);
		expect(s.z.state().y).toBe(10);
		s.ptr("pointermove", { pointerId: 1, clientX: 900, clientY: 110 });
		expect(s.z.state().x).toBe(200); // (400*2-400)/2
		s.ptr("pointerup", { pointerId: 1, clientX: 900, clientY: 110 });
		s.click();
		expect(s.clicks()).toBe(0);
		await tick();
		// tap
		s.ptr("pointerdown", { pointerId: 3, clientX: 200, clientY: 100 });
		s.ptr("pointermove", { pointerId: 3, clientX: 201, clientY: 101 });
		s.ptr("pointerup", { pointerId: 3, clientX: 201, clientY: 101 });
		s.click();
		expect(s.clicks()).toBe(1);
		s.z.dispose();
	});

	test("at 1x one finger does not pan or suppress", () => {
		const s = setup();
		s.ptr("pointerdown", { pointerId: 1, clientX: 200, clientY: 100 });
		s.ptr("pointermove", { pointerId: 1, clientX: 300, clientY: 100 });
		s.ptr("pointerup", { pointerId: 1, clientX: 300, clientY: 100 });
		expect(s.z.state()).toEqual({ scale: 1, x: 0, y: 0 });
		s.click();
		expect(s.clicks()).toBe(1);
		s.z.dispose();
	});

	test("controls are ignored", () => {
		const s = setup();
		s.z.zoomBy(2);
		s.ptr("pointerdown", { pointerId: 1, clientX: 200, clientY: 100 }, s.btn);
		s.ptr("pointermove", { pointerId: 1, clientX: 300, clientY: 100 }, s.btn);
		s.ptr("pointerup", { pointerId: 1, clientX: 300, clientY: 100 }, s.btn);
		expect(s.z.state().x).toBe(0);
		s.click(s.btn);
		expect(s.clicks()).toBe(1);
		s.z.dispose();
	});

	test("pointercancel ends a pan without a stuck gesture", async () => {
		const s = setup();
		s.z.zoomBy(2);
		s.ptr("pointerdown", { pointerId: 1, clientX: 200, clientY: 100 });
		s.ptr("pointermove", { pointerId: 1, clientX: 250, clientY: 100 });
		s.ptr("pointercancel", { pointerId: 1, clientX: 250, clientY: 100 });
		expect(s.host.classList.contains("zoom-dragging")).toBe(false);
		s.ptr("pointermove", { pointerId: 1, clientX: 350, clientY: 100 });
		expect(s.z.state().x).toBe(50); // no longer following
		await tick();
		s.click();
		expect(s.clicks()).toBe(1);
		s.z.dispose();
	});

	test("dblclick resets a zoomed picture and is otherwise left alone", () => {
		const s = setup();
		let dbl = 0;
		s.host.addEventListener("dblclick", () => dbl++);
		const fire = () => s.target.dispatchEvent(new win.MouseEvent("dblclick", { bubbles: true, cancelable: true }) as unknown as Event);
		fire();
		expect(dbl).toBe(1); // 1x: untouched
		s.z.zoomBy(2);
		fire();
		expect(s.z.state().scale).toBe(1);
		expect(dbl).toBe(1);
		expect(s.target.style.transform).toBe("");
		s.z.dispose();
	});

	test("onChange reports and dispose removes every listener and style", () => {
		const host = document.createElement("div");
		const target = document.createElement("img");
		host.append(target);
		document.body.append(host);
		const seen: number[] = [];
		const z = attachInlineMediaZoom({ host, target, onChange: (st) => seen.push(st.scale), bounds: () => ({ contentW: 400, contentH: 200, viewW: 400, viewH: 200 }) });
		z.zoomBy(2);
		expect(seen).toEqual([2]);
		z.dispose();
		expect(target.style.transform).toBe("");
		expect(host.style.touchAction).toBe("");
		const e = new win.WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -100 });
		Object.defineProperty(e, "ctrlKey", { value: true });
		target.dispatchEvent(e as unknown as Event);
		expect(e.defaultPrevented).toBe(false);
		z.dispose(); // twice is fine
	});
});
