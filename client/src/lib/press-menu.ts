/**
 * Context menus on things that are not text: a right click (or the keyboard's menu key) with a mouse, a long press on
 * touch. A hold buzzes, and the menu opens when the finger lifts. Rows that can also be dragged time their own hold in
 * `dnd` / `block-drag` (moving on from the hold lifts the row instead); everything else uses the `pressMenu` action here.
 */
import { isEditable } from "./no-context-menu";

export interface Point {
	x: number;
	y: number;
	/** Opened from the keyboard (menu key / Shift+F10): focus goes into the menu */
	key?: boolean;
	/** A hold uses the same larger targets as tapping a menu button. */
	touch?: boolean;
}
/** Opens a menu at `pt`; may return how to close it again. */
export type MenuOpener = (pt: Point) => (() => void) | void;

export const HOLD_MS = 380;
export const HOLD_SLOP = 10;

let touchedAt = 0;
if (typeof window !== "undefined")
	window.addEventListener("pointerdown", (e) => { touchedAt = e.pointerType === "touch" ? Date.now() : 0; }, { capture: true, passive: true });
/** A finger was down a moment ago: the `contextmenu` that follows is the long press, which the hold already handled. */
export const recentTouch = () => Date.now() - touchedAt < 1200;

/** Chromium supplies coordinates and button -1 for Shift+F10. Other engines can send (0,0). */
export function contextPoint(e: MouseEvent, node: Element): Point {
	const touch = (e as PointerEvent).pointerType === "touch";
	if (!touch && (e.button === -1 || (e.clientX === 0 && e.clientY === 0))) {
		const r = node.getBoundingClientRect();
		return { x: r.left + 12, y: r.bottom, key: true };
	}
	return { x: e.clientX, y: e.clientY, touch };
}

/**
 * A `contextmenu` event on `node`: open the menu where the pointer is (below the element for the keyboard's menu key).
 * Text fields keep the browser's own menu (cut / copy / paste); a touch long press only loses the native one.
 */
export function contextAt(e: MouseEvent, node: Element, open: MenuOpener | undefined): void {
	if (!open || isEditable(e.target)) return;
	e.preventDefault();
	const point = contextPoint(e, node);
	if (point.touch || (!point.key && recentTouch())) return;
	open(point);
}

/** A short buzz, as the system does when a long press takes. */
export const buzz = () => navigator.vibrate?.(12);

/** Turns the click that ends a long press into nothing (it is not a tap on the element). */
export function swallowClick() {
	const win = window;
	const clear = () => {
		win.removeEventListener("click", stop, true);
		win.removeEventListener("pointerdown", clear, true);
		win.removeEventListener("keydown", clear, true);
		clearTimeout(timer);
	};
	function stop(ev: Event) {
		clear();
		ev.stopPropagation();
		ev.preventDefault();
	}
	// A drop may produce no click. Never swallow a fresh gesture during the fallback timeout.
	const timer = setTimeout(clear, 120);
	win.addEventListener("click", stop, true);
	win.addEventListener("pointerdown", clear, true);
	win.addEventListener("keydown", clear, true);
}

/** `use:pressMenu={open}`: right click and long press open a menu for an element that is not dragged. */
export function pressMenu(node: HTMLElement, initial: MenuOpener | undefined) {
	let open = initial;
	node.style.setProperty("-webkit-touch-callout", "none");
	const menu = delegatePressMenu(node, () => open, () => node);
	return { ...menu, update(next: MenuOpener | undefined) { open = next; } };
}

/** Only claim gestures on matching descendants, even inside a streaming Markdown fragment. */
export function delegatePressMenu(node: HTMLElement, resolve: (target: Element) => MenuOpener | undefined,
	anchor = (target: Element) => target) {
	let st: { pid: number; x: number; y: number; timer: number; held: boolean; target: Element } | null = null;
	const down = (e: PointerEvent) => {
		if (e.pointerType !== "touch" || !e.isPrimary || st || !(e.target instanceof Element) || !resolve(e.target)) return;
		st = { pid: e.pointerId, x: e.clientX, y: e.clientY, timer: 0, held: false, target: anchor(e.target) };
		st.timer = window.setTimeout(() => {
			if (!st || !resolve(st.target)) return;
			st.held = true;
			buzz();
		}, HOLD_MS);
		window.addEventListener("pointermove", move);
		window.addEventListener("pointerup", up);
		window.addEventListener("pointercancel", end);
	};
	const move = (e: PointerEvent) => {
		if (st && e.pointerId === st.pid && !st.held && Math.hypot(e.clientX - st.x, e.clientY - st.y) > HOLD_SLOP) end();
	};
	const up = (e: PointerEvent) => {
		if (!st || e.pointerId !== st.pid) return;
		const at = st.held ? { x: st.x, y: st.y, touch: true } : null;
		const open = at && node.contains(st.target) ? resolve(st.target) : undefined;
		if (at) swallowClick();
		end();
		// a hold opens its menu once the finger lifts, so it is not under it
		if (at) open?.(at);
	};
	function end() {
		if (st) clearTimeout(st.timer);
		st = null;
		window.removeEventListener("pointermove", move);
		window.removeEventListener("pointerup", up);
		window.removeEventListener("pointercancel", end);
	}
	const ctx = (e: MouseEvent) => {
		if (e.target instanceof Element) contextAt(e, anchor(e.target), resolve(e.target));
	};
	node.addEventListener("pointerdown", down);
	node.addEventListener("contextmenu", ctx);
	return {
		destroy() {
			end();
			node.removeEventListener("pointerdown", down);
			node.removeEventListener("contextmenu", ctx);
		},
	};
}
