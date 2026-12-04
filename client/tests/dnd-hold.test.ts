import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { SourceOpts } from "../src/lib/dnd.svelte";

// the module's one rune is the drag's own state, which these presses never reach: a plain value stands in for it
(globalThis as unknown as { $state: <T>(v: T) => T }).$state = (v) => v;
const { dragSource } = await import("../src/lib/dnd.svelte");
afterAll(() => { delete (globalThis as Record<string, unknown>).$state; });

/** A tab's long press: held still and let go runs `hold` (the agent CLI's chat ↔ terminal switch) instead of the menu. */
const g = globalThis as unknown as Record<string, unknown>;
let saved: Record<string, unknown> = {};
let win: Window;

beforeEach(() => {
	win = new Window({ url: "http://localhost/" });
	saved = {};
	for (const k of ["window", "document", "HTMLElement", "Element", "Event", "requestAnimationFrame", "cancelAnimationFrame", "navigator"]) saved[k] = g[k];
	g.window = win;
	g.document = win.document;
	g.HTMLElement = win.HTMLElement;
	g.Element = win.Element;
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

describe("a long press with `hold`", () => {
	for (const pointerType of ["mouse", "touch"]) {
		test(`${pointerType}: held still and let go runs hold, not the menu, and marks the element meanwhile`, async () => {
			const { node, calls } = tab({ hold: () => calls.push("hold") });
			node.dispatchEvent(ptr("pointerdown", { pointerType }));
			await wait(560);
			expect(node.dataset.held).toBe("");
			win.dispatchEvent(ptr("pointerup", { pointerType }) as never);
			expect(calls).toEqual(["hold"]);
			expect(node.dataset.held).toBeUndefined();
		});
	}

	test("a quick click does nothing of the kind", async () => {
		const { node, calls } = tab({ hold: () => calls.push("hold") });
		node.dispatchEvent(ptr("pointerdown"));
		await wait(100);
		win.dispatchEvent(ptr("pointerup") as never);
		expect(calls).toEqual([]);
		expect(node.dataset.held).toBeUndefined();
	});

	test("moving on after the hold picks the tab up instead (no hold)", async () => {
		const { node, calls, action } = tab({ hold: () => calls.push("hold") });
		node.dispatchEvent(ptr("pointerdown"));
		await wait(560);
		win.dispatchEvent(ptr("pointermove", { x: 90 }) as never);
		expect(node.dataset.held).toBeUndefined();
		win.dispatchEvent(ptr("pointerup", { x: 90 }) as never);
		expect(calls).toEqual([]);
		action.destroy();
	});

	test("a right click still opens the menu", () => {
		const { node, calls } = tab({ hold: () => calls.push("hold") });
		const ev = new win.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 30, clientY: 20 });
		node.dispatchEvent(ev);
		expect(calls).toEqual(["menu"]);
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
