/** Touch :active may arrive only after release. Mark the nearest control in capture phase,
 * without intercepting a click, scroll, drag or long press. */
const PRESS_ATTR = "data-touch-press";
/** The controls that answer a press: native buttons, disclosure summaries, and ARIA widgets built from other elements. */
const TARGET = "button, summary, input[type=checkbox], [role=button], [role=tab], [role=option], [role=menuitem]";
/** A finger that travels farther than this is scrolling or dragging the row under it, not pressing it. */
export const DRAG_SLOP = 10;

/** The control a press belongs to: the nearest matching ancestor of `el`, when pressing it would do anything at all. */
export function pressTarget(el: Element | null | undefined): HTMLElement | null {
	const hit = el?.closest?.<HTMLElement>(TARGET);
	if (!hit) return null;
	// disabled, aria-disabled and inert all mean the same to a finger: nothing happens
	if (hit.matches(":disabled") || hit.closest('[inert], [aria-disabled="true"]')) return null;
	return hit;
}

/**
 * Install the delegation on `win` (tests pass their own window). Primary touch presses mark their control; the mark comes
 * off on lift, cancel, a drag past `slop`, window blur or a hidden page. Returns the uninstaller.
 */
export function installTouchPress(win: Window = window, slop: number = DRAG_SLOP): () => void {
	const doc = win.document;
	let held: HTMLElement | null = null;
	let pid = -1;
	let x = 0;
	let y = 0;

	const clear = () => {
		held?.removeAttribute(PRESS_ATTR);
		held = null;
		pid = -1;
	};

	const onDown = (e: PointerEvent) => {
		if (e.pointerType !== "touch" || !e.isPrimary) return;
		// A new primary touch also recovers from a missed release in a WebView.
		clear();
		const el = pressTarget(e.target as Element | null);
		if (!el) return;
		held = el;
		pid = e.pointerId;
		x = e.clientX;
		y = e.clientY;
		el.setAttribute(PRESS_ATTR, "");
	};

	const onMove = (e: PointerEvent) => {
		if (!held || e.pointerId !== pid) return;
		if (Math.hypot(e.clientX - x, e.clientY - y) <= slop) return;
		// scrolled away: the press is over, even if the finger comes back to the control before it lifts
		clear();
	};

	const onEnd = (e: PointerEvent) => {
		if (held && e.pointerId === pid) clear();
	};

	const onVisibility = () => {
		if (doc.hidden) clear();
	};

	win.addEventListener("pointerdown", onDown, { capture: true, passive: true });
	win.addEventListener("pointermove", onMove, { capture: true, passive: true });
	win.addEventListener("pointerup", onEnd, { capture: true, passive: true });
	win.addEventListener("pointercancel", onEnd, { capture: true, passive: true });
	win.addEventListener("blur", clear);
	doc.addEventListener("visibilitychange", onVisibility);
	return () => {
		clear();
		win.removeEventListener("pointerdown", onDown, { capture: true });
		win.removeEventListener("pointermove", onMove, { capture: true });
		win.removeEventListener("pointerup", onEnd, { capture: true });
		win.removeEventListener("pointercancel", onEnd, { capture: true });
		win.removeEventListener("blur", clear);
		doc.removeEventListener("visibilitychange", onVisibility);
	};
}
