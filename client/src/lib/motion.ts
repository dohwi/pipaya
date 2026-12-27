/**
 * Shared motion for the client.
 *
 * The numbers live in CSS (`:root` in app.css: --motion-fast/normal/slow, --ease, --ease-exit) so that one
 * place tunes everything. The Svelte transitions below read those tokens, which keeps JS-driven and
 * CSS-driven motion identical; FALLBACK repeats the token values for a run without a stylesheet.
 * Rules carried over:
 *  - entrances decelerate over `normal`, exits accelerate away over `fast` and travel less;
 *  - dialogs lift into place and large floating surfaces (menus, pickers) only translate + fade: nothing scales,
 *    because a scaling panel moves every edge and its text (that read as a wobble);
 *  - travel is a hint, not a distance: dialogs move in 4px (out 2px), surfaces and tab panes at most 4px, a
 *    smaller requested distance keeping its own size and sign;
 *  - bottom sheets slide on phones;
 *  - colour tokens never transition for theme changes (see `.theme-switching`), only opacity/geometry do;
 *  - `prefers-reduced-motion` collapses every duration to 0.
 */

/** A transition frame: a fade plus a vertical offset. Geometry only — no transition here scales anything. */
export type Frame = { opacity: number; y: number };

type Token = "fast" | "normal" | "slow";
/** app.css `:root`: --motion-fast 100ms, --motion-normal 140ms, --motion-slow 220ms. */
const FALLBACK: Record<Token, number> = { fast: 100, normal: 140, slow: 220 };

/**
 * Dialogs rise into place from a little below: the eye follows the panel's lower edge, so a short lift reads as "arriving".
 * They do not scale — a large panel scaling moves every edge and its text, which is what made the entrance look like a wobble.
 * The way out only drops half as far (exits travel less than entrances).
 */
const DIALOG_SHIFT = { in: 4, out: 2 };
/** The most any of these movements travels, whatever a caller asks for: a few pixels read as motion, more reads as a slide. */
const MAX_TRAVEL = DIALOG_SHIFT.in;
const EXIT_SHIFT_RATIO = 0.45;
/** Phone sheets leave a little slower than `fast`: they cover most of the screen. */
const SHEET_OUT_FACTOR = 1.35;

let reducedOverride = false;

/** Set the in-app reduced-motion override (`true` forces reduced motion regardless of OS preference). */
export function setReducedMotionOverride(on: boolean) {
	reducedOverride = on;
}

export function reduced(): boolean {
	if (reducedOverride) return true;
	return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function isPhone(): boolean {
	return typeof matchMedia === "function" && matchMedia("(max-width: 640px)").matches;
}

/** A duration token in ms; 0 when the user asks for reduced motion. */
export function ms(token: Token): number {
	if (reduced()) return 0;
	if (typeof document === "undefined" || typeof getComputedStyle !== "function" || !document.documentElement) return FALLBACK[token];
	const hit = cached[token];
	if (hit !== undefined) return hit;
	const v = cssMs(getComputedStyle(document.documentElement).getPropertyValue(`--motion-${token}`));
	const out = Number.isFinite(v) && v >= 0 ? v : FALLBACK[token];
	cached[token] = out;
	return out;
}
/** Token values already read: a custom-property read forces a style recalculation, and ms() runs inside every transition. */
const cached: Partial<Record<Token, number>> = {};

/** A CSS <time> in ms. The production CSS minifier rewrites `360ms` to `.36s`, so the unit has to be read. */
export function cssMs(value: string): number {
	const m = /^\s*(-?[\d.]+(?:e-?\d+)?)\s*(ms|s)?\s*$/i.exec(value);
	if (!m) return NaN;
	return m[2]?.toLowerCase() === "s" ? parseFloat(m[1]) * 1000 : parseFloat(m[1]);
}

/** CSS cubic-bezier() as a function of time → progress. */
export function bezier(x1: number, y1: number, x2: number, y2: number): (t: number) => number {
	if (x1 === y1 && x2 === y2) return (t) => t;
	const cx = 3 * x1, bx = 3 * (x2 - x1) - cx, ax = 1 - cx - bx;
	const cy = 3 * y1, by = 3 * (y2 - y1) - cy, ay = 1 - cy - by;
	const X = (t: number) => ((ax * t + bx) * t + cx) * t;
	const Y = (t: number) => ((ay * t + by) * t + cy) * t;
	const dX = (t: number) => (3 * ax * t + 2 * bx) * t + cx;
	return (x) => {
		if (x <= 0) return 0;
		if (x >= 1) return 1;
		let t = x;
		for (let i = 0; i < 8; i++) {
			const e = X(t) - x;
			if (Math.abs(e) < 1e-6) return Y(t);
			const d = dX(t);
			if (Math.abs(d) < 1e-6) break;
			t -= e / d;
		}
		let lo = 0, hi = 1;
		t = x;
		for (let i = 0; i < 40; i++) {
			const e = X(t) - x;
			if (Math.abs(e) < 1e-6) break;
			if (e > 0) hi = t; else lo = t;
			t = (lo + hi) / 2;
		}
		return Y(t);
	};
}

/** Same curves as --ease / --ease-exit in app.css. */
export const easeEnter = bezier(0.22, 1, 0.36, 1);
export const easeExit = bezier(0.3, 0, 0.8, 0.15);

/** Frame for progress `u` (0 = at rest, 1 = fully away). Dialogs rise and drop; surfaces only drop. */
export function dialogFrame(u: number, dir: "in" | "out"): Frame {
	return { opacity: 1 - u, y: u * DIALOG_SHIFT[dir] };
}

/**
 * A requested offset brought inside ±MAX_TRAVEL, keeping its sign and a smaller value as it was: callers ask for `18` to say
 * "from the right", not for 18px of slide.
 */
function capTravel(y: number): number {
	return Math.max(-MAX_TRAVEL, Math.min(MAX_TRAVEL, y));
}

export function surfaceFrame(u: number, y: number, dir: "in" | "out"): Frame {
	return { opacity: 1 - u, y: u * capTravel(y) * (dir === "out" ? EXIT_SHIFT_RATIO : 1) };
}

/** No scale: geometry here is a fade and a translateY. */
const css = (f: Frame, base = 1) => {
	const parts = [`opacity:${(f.opacity * base).toFixed(3)}`];
	if (f.y) parts.push(`transform:translateY(${f.y.toFixed(2)}px)`);
	return parts.join(";");
};

const targetOpacity = (node: Element) => {
	const v = typeof getComputedStyle === "function" ? +getComputedStyle(node).opacity : 1;
	return Number.isFinite(v) ? v : 1;
};

/* ---------- fades (scrims, banners, floating buttons) ---------- */
export function fadeIn(node: Element) {
	const o = targetOpacity(node);
	return { duration: ms("normal"), easing: easeEnter, css: (t: number) => `opacity:${(t * o).toFixed(3)}` };
}
export function fadeOut(node: Element) {
	const o = targetOpacity(node);
	return { duration: ms("fast"), easing: easeExit, css: (t: number) => `opacity:${(t * o).toFixed(3)}` };
}

/**
 * A slow cross-fade for state that comes and goes on a live diagram (the graph view's glow and sparks on a line that starts
 * or stops carrying work): both ways over `slow`, so the change reads as the line warming up or cooling down, not a switch.
 */
export function glowFade(node: Element, { delay = 0 }: { delay?: number } = {}) {
	const o = targetOpacity(node);
	return { duration: ms("slow"), delay: reduced() ? 0 : delay, easing: easeEnter, css: (t: number) => `opacity:${(t * o).toFixed(3)}` };
}
/* ---------- surfaces: menus, pickers, toasts. Translate + fade only, no scale, at most ±4px of travel. ---------- */
export function surfaceIn(node: Element, { y = MAX_TRAVEL }: { y?: number } = {}) {
	const o = targetOpacity(node);
	return { duration: ms("normal"), easing: easeEnter, css: (_: number, u: number) => css(surfaceFrame(u, y, "in"), o) };
}
export function surfaceOut(node: Element, { y = MAX_TRAVEL }: { y?: number } = {}) {
	const o = targetOpacity(node);
	return { duration: ms("fast"), easing: easeExit, css: (_: number, u: number) => css(surfaceFrame(u, y, "out"), o) };
}

/**
 * A surface swiped away: carries on sideways from where the finger let go (`from`, px) to past its own width, fading out.
 * Same duration and exit curve as `surfaceOut`, so a swipe and a timeout leave at the same pace.
 */
export function swipeOut(node: Element, { from = 0, dir = 1 }: { from?: number; dir?: -1 | 1 } = {}) {
	const o = targetOpacity(node);
	const to = dir * ((node as HTMLElement).offsetWidth || 320);
	return {
		duration: ms("fast"),
		easing: easeExit,
		css: (t: number, u: number) => `opacity:${(t * o).toFixed(3)};transform:translateX(${(from + (to - from) * u).toFixed(2)}px)`,
	};
}

/* ---------- panes: the content under a tab strip. Slides a little from the side the new tab is on, ±4px at most. ---------- */
export function paneIn(_node: Element, { x = 0 }: { x?: number } = {}) {
	return { duration: ms("normal"), easing: easeEnter, css: (t: number, u: number) => `opacity:${t.toFixed(3)};transform:translateX(${(u * capTravel(x)).toFixed(2)}px)` };
}

/* ---------- collapse: accordion-like open/close of a block ---------- */
import { slide } from "svelte/transition";
/**
 * `slide` clips with `overflow: hidden`, which makes the block a formatting context: the first row's top margin stops
 * collapsing with the header's, so the rows sat 4px lower while sliding and jumped up when it ended (the sidebar's
 * folders twitched on every open). `overflow: clip` clips the same way without a formatting context, so the margins
 * collapse during the slide just as after it. A webview without `clip` keeps `hidden` (the old behaviour).
 */
export function clipSlide(node: Element, opts: { duration: number; easing: (t: number) => number }) {
	const base = slide(node, opts);
	const css = base.css;
	return css ? { ...base, css: (t: number, u: number) => css(t, u).replace("overflow: hidden;", "overflow: hidden; overflow: clip;") } : base;
}
export const collapseIn = (node: Element) => clipSlide(node, { duration: ms("normal"), easing: easeEnter });
export const collapseOut = (node: Element) => clipSlide(node, { duration: ms("fast"), easing: easeExit });

/** A folder moves the rows below it in both directions. Ease both ends, including a reversal,
 * and fade the contents with the available space instead of slicing through fully opaque text.
 * While the height changes, the sidebar paints the selection on the row itself (inside the clip). */
export function folderFold(node: HTMLElement) {
	const fold = clipSlide(node, { duration: ms("normal"), easing: (t) => t * t * (3 - 2 * t) });
	node.classList.add("folding");
	// A completed outro removes the node. A reversed outro finishes as an intro on the same node.
	node.addEventListener("introend", () => node.classList.remove("folding"), { once: true });
	return { ...fold, css: (t: number, u: number) => `${fold.css!(t, u)};opacity:${t * t}` };
}

/* ---------- modals: centred dialog on desktop, bottom sheet on phones ---------- */
function sheet(node: Element, dir: "in" | "out") {
	// A sheet pulled down by hand (lib/sheet.ts leaves its offset in --pull) leaves from where the finger let go.
	const from = dir === "out" ? Math.min((node as HTMLElement).offsetHeight, parseFloat((node as HTMLElement).style.getPropertyValue("--pull")) || 0) : 0;
	return {
		duration: dir === "in" ? ms("normal") : Math.round(ms("fast") * SHEET_OUT_FACTOR),
		easing: dir === "in" ? easeEnter : easeExit,
		// The distance is a percentage of the sheet's height *now*, not the height at the start: a sheet that opens on a short
		// loading state and fills a frame later (context, skills) would otherwise start 145px off-screen and jump into view.
		css: (_: number, u: number) => `transform:translateY(calc(${from.toFixed(2)}px + ${u.toFixed(4)} * (100% - ${from.toFixed(2)}px)))`,
	};
}

/** Native <dialog>: its ::backdrop is not part of the element, so flag the exit and let CSS fade it. */
function flagClosing(node: Element) {
	if (typeof HTMLDialogElement !== "undefined" && node instanceof HTMLDialogElement) node.dataset.closing = "";
}

const asSheet = (node: Element) => isPhone() && Boolean(node.classList?.contains("sheet"));

export function modalIn(node: Element) {
	if (asSheet(node)) return sheet(node, "in");
	return { duration: ms("normal"), easing: easeEnter, css: (_: number, u: number) => css(dialogFrame(u, "in")) };
}
/**
 * A dialog opened as a quick look (the graph view's chat): it is there almost at once, over `fast`, with half the lift
 * (2px), so clicking card after card feels immediate. Phones keep the sheet.
 */
export function modalQuickIn(node: Element) {
	if (asSheet(node)) return sheet(node, "in");
	return { duration: ms("fast"), easing: easeEnter, css: (_: number, u: number) => css({ opacity: 1 - u, y: u * DIALOG_SHIFT.in / 2 }) };
}
export function modalOut(node: Element) {
	flagClosing(node);
	if (asSheet(node)) return sheet(node, "out");
	return { duration: ms("fast"), easing: easeExit, css: (_: number, u: number) => css(dialogFrame(u, "out")) };
}

/**
 * Same exit for a dialog that stays mounted (extension panel): flag it, wait for the CSS exit, then close.
 * Returns a cancel function; opening again before it finishes keeps the dialog open.
 */
export function closeAnimated(dialog: HTMLDialogElement): () => void {
	const wait = ms("fast");
	if (wait === 0 || !dialog.open) {
		dialog.close();
		return () => {};
	}
	dialog.dataset.closing = "";
	const timer = setTimeout(() => {
		if (!("closing" in dialog.dataset)) return;
		delete dialog.dataset.closing;
		dialog.close();
	}, wait + 20);
	return () => {
		clearTimeout(timer);
		delete dialog.dataset.closing;
	};
}

/* ---------- lists: rows added, removed or reordered in a keyed {#each} ---------- */
import { flip } from "svelte/animate";
/**
 * `animate:reflow` on the direct child of a keyed {#each}: the rows that stay slide to their new place instead of
 * jumping when one is added or removed. Pair with `in:rowIn out:rowOut` on the same element.
 */
export function reflow(node: Element, rects: { from: DOMRect; to: DOMRect }) {
	return flip(node, rects, { duration: ms("normal"), easing: easeEnter });
}
/** A row joining a list: opens its height and fades in. */
export const rowIn = (node: Element) => {
	const s = slide(node, { duration: ms("normal"), easing: easeEnter });
	return { ...s, css: (t: number, u: number) => `${s.css!(t, u)};opacity:${t.toFixed(3)}` };
};
/** A row leaving a list: fades while its height closes. */
export const rowOut = (node: Element) => {
	const s = slide(node, { duration: ms("fast"), easing: easeExit });
	return { ...s, css: (t: number, u: number) => `${s.css!(t, u)};opacity:${t.toFixed(3)}` };
};
/** Chips fade through the same 2px path; neighbouring chips reflow without scaling their labels. */
const chipCss = (t: number) => css({ opacity: t, y: 2 * (1 - t) });
export const chipOut = (_node: Element) => ({ duration: ms("fast"), easing: easeExit, css: chipCss });
export const chipIn = (_node: Element) => ({ duration: ms("normal"), easing: easeEnter, css: chipCss });
