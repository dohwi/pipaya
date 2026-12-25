import { isTouch } from "./format";

/**
 * Focus a field as soon as it appears, but only where there is a hardware keyboard. On a touch screen focusing opens the
 * on-screen keyboard, which covers half of the sheet that just opened; there the user taps the field when they want it.
 * Use as `use:focusOnDesktop`, or `use:focusOnDesktop={false}` to skip it.
 */
export function focusOnDesktop(node: HTMLElement, enabled: boolean = true) {
	if (enabled && !isTouch()) queueMicrotask(() => node.focus({ preventScroll: true }));
}

const EDITABLE = 'textarea, select, input, label, iframe, [contenteditable="true"]';

/** Less than this is a browser bar sliding in, not a keyboard. */
const KEYBOARD_MIN = 120;
/** The visible height without a keyboard, by window width (a rotation changes the width). */
const tallest = new Map<number, number>();
let wasUp = false;

const inField = () => !!document.activeElement?.matches('textarea, input, [contenteditable="true"]');

/** Compare the visible height with the one before the keyboard. Android shrinks the window, iOS only the visual viewport. */
function measure(): boolean {
	const vv = window.visualViewport;
	const width = window.innerWidth;
	// In layout px: a pinch zoom or a page scale below 100% changes both sides of the visual viewport alike.
	const height = vv?.width ? vv.height * (width / vv.width) : window.innerHeight;
	const full = Math.max(window.innerHeight, height);
	const field = inField();
	const known = tallest.get(width);
	if (!field) tallest.set(width, full); // no keyboard without a field: also forgets the height before a split screen
	else if (known === undefined && wasUp) tallest.set(width, Math.max(full, height + KEYBOARD_MIN)); // rotated while typing
	else tallest.set(width, Math.max(known ?? 0, full));
	wasUp = field && tallest.get(width)! - height >= KEYBOARD_MIN;
	return wasUp;
}
if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
	measure();
	window.addEventListener("resize", measure);
	window.visualViewport?.addEventListener("resize", measure);
}

/**
 * The on-screen keyboard is up for a focused text field. Focus alone does not tell: Android's Back hides the keyboard and
 * leaves the field focused, and keeping or restoring that focus would bring the keyboard back.
 */
export function typingOnTouch(): boolean {
	return isTouch() && measure();
}

/**
 * Pressing a control inside `node` leaves the on-screen keyboard as it is: the focused text field keeps its focus, so only
 * the user closes the keyboard. A closed keyboard stays closed, a field inside `node` still takes the focus, and with a
 * mouse nothing changes. `onpress` runs as the finger goes down, before the control acts (commit an IME composition).
 */
export function keepKeyboard(node: HTMLElement, onpress?: () => void) {
	const holds = (e: Event) => typingOnTouch() && e.target instanceof Element && !e.target.closest(EDITABLE);
	const down = (e: PointerEvent) => { if (holds(e)) onpress?.(); };
	// Focus moves on mousedown (a touch sends one after the tap); cancelling it does not cancel the click.
	const mouse = (e: MouseEvent) => { if (holds(e)) e.preventDefault(); };
	// A disabled control sends no mousedown, yet the tap still moves the focus. It has no click to lose, so end the tap here.
	const touch = (e: TouchEvent) => { if (e.cancelable && (e.target as Element).closest?.(":disabled") && holds(e)) e.preventDefault(); };
	node.addEventListener("pointerdown", down, true);
	node.addEventListener("touchend", touch, { passive: false });
	node.addEventListener("mousedown", mouse);
	return {
		destroy() {
			node.removeEventListener("pointerdown", down, true);
			node.removeEventListener("touchend", touch);
			node.removeEventListener("mousedown", mouse);
		},
	};
}
