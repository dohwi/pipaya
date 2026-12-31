import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { blockDrag, type DirSrc } from "../src/lib/block-drag";
import type { BlockDrop } from "../src/lib/drag-marks.svelte";

const g = globalThis as unknown as Record<string, unknown>;
let saved: Record<string, unknown> = {};
let win: Window;

beforeEach(() => {
	win = new Window({ url: "http://localhost/" });
	const keys = ["window", "document", "HTMLElement", "Element", "Event", "KeyboardEvent", "PointerEvent", "TouchEvent", "getComputedStyle"];
	saved = {};
	for (const k of keys) saved[k] = g[k];
	g.window = win;
	g.document = win.document;
	g.HTMLElement = win.HTMLElement;
	g.Element = win.Element;
	g.Event = win.Event;
	g.KeyboardEvent = win.KeyboardEvent;
	g.PointerEvent = win.PointerEvent;
	g.TouchEvent = win.TouchEvent;
	g.getComputedStyle = win.getComputedStyle.bind(win);
	// happy-dom lacks elementFromPoint; stub a safe default
	(win.document as unknown as { elementFromPoint: () => Element | null }).elementFromPoint = () => null;
});

afterEach(() => {
	for (const [k, v] of Object.entries(saved)) {
		if (v === undefined) delete g[k];
		else g[k] = v;
	}
	win.close();
});

function ptr(type: string, opts: { x?: number; y?: number; pointerType?: string; pointerId?: number; button?: number; buttons?: number } = {}) {
	const ev = new win.Event(type, { bubbles: true, cancelable: true }) as unknown as Record<string, unknown>;
	ev.clientX = opts.x ?? 50;
	ev.clientY = opts.y ?? 100;
	ev.pointerType = opts.pointerType ?? "mouse";
	ev.pointerId = opts.pointerId ?? 1;
	ev.isPrimary = true;
	ev.button = opts.button ?? 0;
	ev.buttons = opts.buttons ?? (type === "pointerup" ? 0 : 1);
	return ev as unknown as Event;
}

function setupDrag(opts: {
	resolve?: (o: DirSrc, x: number, y: number) => BlockDrop | null | undefined;
	onStart?: (o: DirSrc, node: HTMLElement) => void;
	onEnd?: (o: DirSrc, node: HTMLElement, drop: BlockDrop | null) => void;
	src?: Partial<DirSrc>;
} = {}) {
	const doc = win.document as unknown as Document;
	doc.body.innerHTML = `<div class="side"><div class="list"><div class="dir" id="drag-node"></div></div></div>`;
	const node = doc.getElementById("drag-node") as HTMLElement;
	let nodeTop = 100;
	node.getBoundingClientRect = () => ({ left: 10, top: nodeTop, right: 210, bottom: nodeTop + 32, width: 200, height: 32, x: 10, y: nodeTop, toJSON: () => ({}) });

	let currentDrop: BlockDrop | null = null;
	let currentDrag: string | null = null;
	const starts: number[] = [];
	const ends: Array<BlockDrop | null> = [];
	const moves: BlockDrop[] = [];

	const action = blockDrag({
		set: (drag, drop) => {
			currentDrag = drag;
			currentDrop = drop;
		},
		get: () => currentDrop,
		key: (kind, path) => `${kind}:${path}`,
		resolve: opts.resolve ?? (() => ({ id: "dir:/target", place: "after" })),
		onStart: (o, n) => {
			starts.push(1);
			opts.onStart?.(o, n);
		},
		onEnd: (o, n, drop) => {
			ends.push(drop);
			opts.onEnd?.(o, n, drop);
		},
		move: (_o, drop) => {
			moves.push(drop);
		},
	});

	const src: DirSrc = { kind: "dir", serverId: "s1", path: "/a", paths: ["/a"], ...opts.src };
	const handle = action(node, src);

	return {
		node,
		action,
		setNodeTop: (top: number) => { nodeTop = top; },
		handle,
		starts,
		ends,
		moves,
		getState: () => ({ currentDrag, currentDrop, dnd: doc.documentElement.classList.contains("dnd") }),
	};
}

describe("blockDrag lifecycle", () => {
	test("an inline branch drag never starts the surrounding project drag", () => {
		const h = setupDrag({ src: { kind: "project", path: "/repo" } });
		const branch = h.node.ownerDocument.createElement("button");
		h.node.append(branch);
		const inner = h.action(branch, { kind: "dir", serverId: "s1", path: "/checkout", paths: [], disabled: false });
		branch.dispatchEvent(ptr("pointerdown"));
		win.dispatchEvent(ptr("pointermove", { y: 114 }));
		expect(h.starts).toHaveLength(1);
		expect(h.getState().currentDrag).toBe("dir:/checkout");
		win.dispatchEvent(ptr("pointerup", { y: 114 }));
		expect(h.moves).toHaveLength(1);
		inner.destroy();
		h.handle.destroy();
	});

	test("normal drop calls onStart once, move once, and onEnd once with committed drop", () => {
		const h = setupDrag();
		h.node.dispatchEvent(ptr("pointerdown", { x: 50, y: 100 }));
		win.dispatchEvent(ptr("pointermove", { x: 50, y: 112 }));
		expect(h.starts).toHaveLength(1);
		expect(h.getState().dnd).toBe(true);
		expect(h.getState().currentDrop).toEqual({ id: "dir:/target", place: "after" });

		win.dispatchEvent(ptr("pointerup", { x: 50, y: 112 }));
		expect(h.moves).toEqual([{ id: "dir:/target", place: "after" }]);
		expect(h.ends).toEqual([{ id: "dir:/target", place: "after" }]);
		expect(h.getState()).toEqual({ currentDrag: null, currentDrop: null, dnd: false });
		h.handle.destroy();
	});

	test("Escape, pointercancel, released(buttons=0), and destroy mid-drag each call onEnd once with null", () => {
		// 1. Escape
		{
			const h = setupDrag();
			h.node.dispatchEvent(ptr("pointerdown", { x: 50, y: 100 }));
			win.dispatchEvent(ptr("pointermove", { x: 50, y: 112 }));
			const esc = () => h.node.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }) as unknown as Event);
			expect(esc()).toBe(false); // the drag, not the window's stop shortcut
			expect(esc()).toBe(true);
			expect(h.moves).toEqual([]);
			expect(h.ends).toEqual([null]);
			expect(h.getState().dnd).toBe(false);
			h.handle.destroy();
			expect(h.ends).toEqual([null]); // destroy after cleanup does not double-fire
		}

		// 2. pointercancel
		{
			const h = setupDrag();
			h.node.dispatchEvent(ptr("pointerdown", { x: 50, y: 100 }));
			win.dispatchEvent(ptr("pointermove", { x: 50, y: 112 }));
			win.dispatchEvent(ptr("pointercancel", { x: 50, y: 112 }));
			expect(h.moves).toEqual([]);
			expect(h.ends).toEqual([null]);
			h.handle.destroy();
		}

		// 3. pointermove with buttons === 0 (released outside window)
		{
			const h = setupDrag();
			h.node.dispatchEvent(ptr("pointerdown", { x: 50, y: 100 }));
			win.dispatchEvent(ptr("pointermove", { x: 50, y: 112, buttons: 1 }));
			win.dispatchEvent(ptr("pointermove", { x: 50, y: 120, buttons: 0 }));
			expect(h.moves).toEqual([]);
			expect(h.ends).toEqual([null]);
			h.handle.destroy();
		}

		// 4. destroy() while drag is active
		{
			const h = setupDrag();
			h.node.dispatchEvent(ptr("pointerdown", { x: 50, y: 100 }));
			win.dispatchEvent(ptr("pointermove", { x: 50, y: 112 }));
			h.handle.destroy();
			expect(h.moves).toEqual([]);
			expect(h.ends).toEqual([null]);
			expect(h.getState().dnd).toBe(false);
		}
	});

	test("plain click and touch-hold menu without movement never call onStart or onEnd", async () => {
		// Plain mouse click (below 5px threshold)
		{
			const h = setupDrag();
			h.node.dispatchEvent(ptr("pointerdown", { x: 50, y: 100 }));
			win.dispatchEvent(ptr("pointermove", { x: 52, y: 101 }));
			win.dispatchEvent(ptr("pointerup", { x: 52, y: 101 }));
			expect(h.starts).toEqual([]);
			expect(h.ends).toEqual([]);
			expect(h.moves).toEqual([]);
			h.handle.destroy();
		}

		// Touch long-press menu without drag movement
		{
			const menus: Array<{ x: number; y: number; touch?: boolean }> = [];
			const h = setupDrag({ src: { menu: (pt) => menus.push(pt) } });
			h.node.dispatchEvent(ptr("pointerdown", { x: 60, y: 120, pointerType: "touch" }));
			await new Promise((r) => setTimeout(r, 420));
			win.dispatchEvent(ptr("pointerup", { x: 60, y: 120, pointerType: "touch" }));
			expect(menus).toEqual([{ x: 60, y: 120, touch: true }]);
			expect(h.starts).toEqual([]);
			expect(h.ends).toEqual([]);
			h.handle.destroy();
		}
	});

	test("rearm dead-zone blocks accidental drop when onStart shifts row > 4px until pointer moves >= 8px", () => {
		let shiftNode: ((top: number) => void) | null = null;
		const h = setupDrag({
			resolve: () => ({ id: "dir:/neighbor", place: "over" }),
			onStart: () => shiftNode?.(40), // simulates scrollTop=0 unabsorbed collapse shifting row up by 60px
		});
		shiftNode = h.setNodeTop;

		// Horizontal nudge activates drag, layout shifts > 4px -> drop stays null
		h.node.dispatchEvent(ptr("pointerdown", { x: 50, y: 100 }));
		win.dispatchEvent(ptr("pointermove", { x: 57, y: 100 }));
		expect(h.starts).toHaveLength(1);
		expect(h.getState().currentDrop).toBeNull();

		// Small move (< 8px from activation point (57, 100)) still refuses to target
		win.dispatchEvent(ptr("pointermove", { x: 61, y: 102 }));
		expect(h.getState().currentDrop).toBeNull();

		// Releasing here commits nothing
		win.dispatchEvent(ptr("pointerup", { x: 61, y: 102 }));
		expect(h.moves).toEqual([]);
		expect(h.ends).toEqual([null]);

		// Second drag: moving >= 8px after activation rearms and commits normally
		h.setNodeTop(100);
		h.node.dispatchEvent(ptr("pointerdown", { x: 50, y: 100 }));
		win.dispatchEvent(ptr("pointermove", { x: 57, y: 100 }));
		expect(h.getState().currentDrop).toBeNull();
		win.dispatchEvent(ptr("pointermove", { x: 57, y: 110 }));
		expect(h.getState().currentDrop).toEqual({ id: "dir:/neighbor", place: "over" });
		win.dispatchEvent(ptr("pointerup", { x: 57, y: 110 }));
		expect(h.moves).toEqual([{ id: "dir:/neighbor", place: "over" }]);
		expect(h.ends).toEqual([null, { id: "dir:/neighbor", place: "over" }]);
		h.handle.destroy();
	});

	test("throwing inside onStart or onEnd still clears drag state and removes window listeners", () => {
		// onStart throws -> cleans up immediately, subsequent pointermove does nothing
		{
			let resolveCalls = 0;
			let startCalls = 0;
			const h = setupDrag({
				resolve: () => {
					resolveCalls++;
					return { id: "dir:/target", place: "after" };
				},
				onStart: () => {
					startCalls++;
					throw new Error("start boom");
				},
			});
			h.node.dispatchEvent(ptr("pointerdown", { x: 50, y: 100 }));
			win.dispatchEvent(ptr("pointermove", { x: 50, y: 112 }));
			expect(startCalls).toBe(1);
			expect(h.getState()).toEqual({ currentDrag: null, currentDrop: null, dnd: false });
			win.dispatchEvent(ptr("pointermove", { x: 50, y: 140 }));
			expect(resolveCalls).toBe(0);
			h.handle.destroy();
		}

		// onEnd throws -> state and listeners are already cleaned up before onEnd runs
		{
			let resolveCalls = 0;
			let endCalls = 0;
			const h = setupDrag({
				resolve: () => {
					resolveCalls++;
					return { id: "dir:/target", place: "after" };
				},
				onEnd: () => {
					endCalls++;
					throw new Error("end boom");
				},
			});
			h.node.dispatchEvent(ptr("pointerdown", { x: 50, y: 100 }));
			win.dispatchEvent(ptr("pointermove", { x: 50, y: 112 }));
			expect(resolveCalls).toBe(1);
			win.dispatchEvent(ptr("pointerup", { x: 50, y: 112 }));
			expect(endCalls).toBe(1);
			expect(h.getState()).toEqual({ currentDrag: null, currentDrop: null, dnd: false });
			win.dispatchEvent(ptr("pointermove", { x: 50, y: 140 }));
			expect(resolveCalls).toBe(1); // window listener was removed despite onEnd throwing
			h.handle.destroy();
		}
	});
});
