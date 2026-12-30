import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { swallowClick } from "../src/lib/press-menu";
import type { SourceOpts } from "../src/lib/dnd.svelte";

// the module's one rune is the drag's own state, which these presses never reach: a plain value stands in for it
(globalThis as unknown as { $state: <T>(v: T) => T }).$state = (v) => v;
const { dragSource } = await import("../src/lib/dnd.svelte");
afterAll(() => { delete (globalThis as Record<string, unknown>).$state; });

/** A tab (including an agent CLI session) has the same context menu gestures as other conversations. */
const g = globalThis as unknown as Record<string, unknown>;
let saved: Record<string, unknown> = {};
let win: Window;

beforeEach(() => {
	win = new Window({ url: "http://localhost/" });
	saved = {};
	for (const k of ["window", "document", "HTMLElement", "Element", "Event", "requestAnimationFrame", "cancelAnimationFrame", "navigator", "getComputedStyle"]) saved[k] = g[k];
	g.window = win;
	g.document = win.document;
	g.HTMLElement = win.HTMLElement;
	g.Element = win.Element;
	g.getComputedStyle = win.getComputedStyle.bind(win);
	g.Event = win.Event;
	g.requestAnimationFrame = () => 0;
	g.cancelAnimationFrame = () => {};
	(win.document as unknown as { elementFromPoint: () => Element | null }).elementFromPoint = () => null;
});

afterEach(() => {
	for (const [k, v] of Object.entries(saved)) {
		if (v === undefined) delete g[k];
		else g[k] = v;
	}
	win.close();
});

function ptr(type: string, opts: { x?: number; pointerType?: string; button?: number } = {}) {
	const ev = new win.Event(type, { bubbles: true, cancelable: true }) as unknown as Record<string, unknown>;
	ev.clientX = opts.x ?? 50;
	ev.clientY = 20;
	ev.pointerType = opts.pointerType ?? "mouse";
	ev.pointerId = 1;
	ev.isPrimary = true;
	ev.button = opts.button ?? 0;
	ev.buttons = type === "pointerup" ? 0 : 1;
	return ev as unknown as Event;
}

function tab(opts: Partial<SourceOpts>) {
	const doc = win.document as unknown as Document;
	doc.body.innerHTML = `<div id="tab"></div>`;
	const node = doc.getElementById("tab") as HTMLElement;
	node.getBoundingClientRect = () => ({ left: 0, top: 0, right: 120, bottom: 40, width: 120, height: 40, x: 0, y: 0, toJSON: () => ({}) });
	const calls: string[] = [];
	const action = dragSource(node, { id: "s1", menu: () => void calls.push("menu"), ...opts });
	return { node, calls, action };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("tab context menu", () => {
	test("a drop suppresses only its own click, never a new press in the same frame", () => {
		const { node } = tab({});
		swallowClick();
		expect(node.dispatchEvent(ptr("click"))).toBe(false);
		for (const event of ["pointerdown", "keydown"]) {
			swallowClick();
			node.dispatchEvent(ptr(event));
			expect(node.dispatchEvent(ptr("click"))).toBe(true);
		}
	});

	test("only a live drag takes Escape before the window's stop shortcut", () => {
		const { node, action } = tab({});
		let stops = 0;
		win.addEventListener("keydown", () => stops++);
		const esc = () => node.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }) as unknown as Event);
		node.dispatchEvent(ptr("pointerdown"));
		win.dispatchEvent(ptr("pointermove", { x: 80 }));
		expect(esc()).toBe(false);
		expect(stops).toBe(0);
		expect(esc()).toBe(true);
		expect(stops).toBe(1);
		action.destroy();
	});

	test("a right click still opens the menu", () => {
		const { node, calls } = tab({});
		const ev = new win.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 30, clientY: 20 });
		node.dispatchEvent(ev);
		expect(calls).toEqual(["menu"]);
	});

	test("menu keys anchor to the row even when the browser supplies pointer coordinates", () => {
		const opened: unknown[] = [];
		const { node } = tab({ menu: (pt) => { opened.push(pt); } });
		for (const init of [{ button: -1, clientX: 60, clientY: 20 }, { clientX: 0, clientY: 0 }]) {
			node.dispatchEvent(new win.MouseEvent("contextmenu", { bubbles: true, ...init }));
		}
		expect(opened).toEqual([{ x: 12, y: 40, key: true }, { x: 12, y: 40, key: true }]);
	});

	test("the native touch contextmenu does not race the hold or look like a keyboard open", () => {
		const { node, calls } = tab({});
		const ev = new win.PointerEvent("contextmenu", { bubbles: true, cancelable: true, button: -1, pointerType: "touch" });
		node.dispatchEvent(ev);
		expect(ev.defaultPrevented).toBe(true);
		expect(calls).toEqual([]);
	});

	test("without hold, a mouse press held still stays a click and a touch hold opens the menu", async () => {
		const { node, calls } = tab({});
		node.dispatchEvent(ptr("pointerdown"));
		await wait(560);
		win.dispatchEvent(ptr("pointerup") as never);
		expect(calls).toEqual([]);
		node.dispatchEvent(ptr("pointerdown", { pointerType: "touch" }));
		await wait(420);
		win.dispatchEvent(ptr("pointerup", { pointerType: "touch" }) as never);
		expect(calls).toEqual(["menu"]);
	});
});
