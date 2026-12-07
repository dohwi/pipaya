/**
 * Swipe-to-dismiss for a toast card: pure decisions, so the gesture rules are testable without a DOM.
 * A card follows the pointer sideways; let go far enough (or flick fast enough) and it leaves that way, else it springs back.
 */

/** Movement before a press counts as a swipe (below this a tap is still a tap). */
export const SWIPE_SLOP_PX = 8;
/** Fraction of the card's width that dismisses on release. */
export const SWIPE_DISMISS_RATIO = 0.3;
/** Cap for that distance on wide cards, so a 720px card does not need a 216px drag. */
export const SWIPE_DISMISS_MAX_PX = 96;
/** A flick: at least this fast (px/ms) and past the slop, in the direction it is moving. */
export const SWIPE_FLICK_VEL = 0.5;

/** Once the pointer moved, is this a sideways swipe (`x`), a vertical scroll to leave alone (`y`), or undecided (`null`)? */
export function swipeAxis(dx: number, dy: number): "x" | "y" | null {
	const ax = Math.abs(dx);
	const ay = Math.abs(dy);
	if (ax < SWIPE_SLOP_PX && ay < SWIPE_SLOP_PX) return null;
	return ax > ay ? "x" : "y";
}

/** Opacity of the card while dragged `dx` px: fades toward 0.4 at the dismiss distance so the user sees it is about to go. */
export function swipeOpacity(dx: number, width: number): number {
	const limit = dismissDistance(width);
	return 1 - Math.min(1, Math.abs(dx) / limit) * 0.6;
}

export function dismissDistance(width: number): number {
	return Math.max(SWIPE_SLOP_PX * 4, Math.min(SWIPE_DISMISS_MAX_PX, (width > 0 ? width : 320) * SWIPE_DISMISS_RATIO));
}

/** On release: `-1`/`1` = dismiss toward that side, `0` = spring back. `vx` is px/ms, positive to the right. */
export function swipeRelease(dx: number, vx: number, width: number): -1 | 0 | 1 {
	if (Math.abs(dx) >= dismissDistance(width)) return dx < 0 ? -1 : 1;
	if (Math.abs(dx) > SWIPE_SLOP_PX && Math.abs(vx) >= SWIPE_FLICK_VEL && Math.sign(vx) === Math.sign(dx)) return dx < 0 ? -1 : 1;
	return 0;
}
