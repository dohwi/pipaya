/**
 * Geometry helpers for hover-opened floating menus (`RowMenu`): tells whether the pointer is inside
 * the trigger or menu, within the short crossing corridor between them, or clearly outside (so a
 * missed `pointerleave` closes immediately instead of stranding the menu and its active button tint).
 */

export interface BoxRect {
	left: number;
	right: number;
	top: number;
	bottom: number;
}

export interface Point2D {
	x: number;
	y: number;
}

export const pointInRect = (pt: Point2D, r: BoxRect): boolean =>
	r.right > r.left && r.bottom > r.top && pt.x >= r.left && pt.x <= r.right && pt.y >= r.top && pt.y <= r.bottom;

/**
 * Classifies where a mouse pointer sits relative to a hover menu and its anchor button:
 * - `"inside"`: directly over the menu or its anchor button (keep open, cancel any leave timer).
 * - `"corridor"`: within `margin` px of the union box of anchor + menu (grace period while crossing the gap).
 * - `"outside"`: clearly away from both (close immediately).
 */
export function hoverMenuZone(pt: Point2D, anchor: BoxRect | null, menu: BoxRect | null, margin = 24): "inside" | "corridor" | "outside" {
	if ((anchor && pointInRect(pt, anchor)) || (menu && pointInRect(pt, menu))) return "inside";
	const rects = [anchor, menu].filter((r): r is BoxRect => !!r && r.right > r.left && r.bottom > r.top);
	if (!rects.length) return "outside";
	const left = Math.min(...rects.map((r) => r.left)) - margin;
	const right = Math.max(...rects.map((r) => r.right)) + margin;
	const top = Math.min(...rects.map((r) => r.top)) - margin;
	const bottom = Math.max(...rects.map((r) => r.bottom)) + margin;
	return pt.x >= left && pt.x <= right && pt.y >= top && pt.y <= bottom ? "corridor" : "outside";
}

/** True when a tracked anchor shifted further than `tol` px from where the menu was placed. */
export const anchorShifted = (from: { top: number; left: number }, now: { top: number; left: number }, tol = 2): boolean =>
	Math.abs(now.top - from.top) > tol || Math.abs(now.left - from.left) > tol;

/** Convert client coordinates to layout pixels once. A context menu meets the pointer;
 * a button menu leaves room to cross from its trigger. Both stay inside the viewport. */
export function menuPosition(rect: Pick<BoxRect, "left" | "right" | "top">, viewport: { width: number; height: number }, zoom: number, height: number, context: boolean) {
	const maxX = viewport.width / zoom - 8;
	const maxY = viewport.height / zoom - 8;
	const width = Math.max(0, Math.min(196, maxX - 8));
	const gap = context ? 0 : 6;
	const right = (rect.right + gap) / zoom;
	const left = right + width <= maxX ? right : (rect.left - gap) / zoom - width;
	const top = (rect.top - (context ? 0 : 4)) / zoom;
	return { width, left: Math.max(8, Math.min(left, maxX - width)), top: Math.max(8, Math.min(top, maxY - height)) };
}

/** Place a submenu beside its parent row menu, in layout px. Its side is chosen once (right, else left),
 * its first row lines up with `rowTop`, and it gives up when neither side fits inside the viewport frame. */
export function submenuPosition(
	parent: { left: number; width: number },
	rowTop: number,
	viewport: { width: number; height: number },
	zoom: number,
	height: number,
): { left: number; top: number; width: number } | null {
	const maxX = viewport.width / zoom - 8;
	const maxY = viewport.height / zoom - 8;
	const width = parent.width;
	const right = parent.left + width + 4;
	const left = parent.left - 4 - width;
	const fitsRight = right + width <= maxX;
	if (!fitsRight && left < 8) return null;
	const top = Math.max(8, Math.min(rowTop - 5, maxY - height));
	return { left: fitsRight ? right : left, top, width };
}

/** A menu with more entries than this folds its lesser-used ones behind "more". */
export const MENU_FOLD_OVER = 6;

/**
 * What a menu lists now. Entries marked `extra` stay in line while the menu is short; a longer one swaps them for `more`,
 * after ordinary actions but before the footer. `expanded` lists them alone, under `back`.
 */
export function foldMenu<T extends { extra?: boolean; footer?: boolean }>(items: T[], expanded: boolean, more: T, back: T): T[] {
	const extras = items.filter((it) => it.extra);
	// one entry behind "more" would save no row
	if (items.length <= MENU_FOLD_OVER || extras.length < 2) return items;
	if (expanded) return [back, ...extras];
	const front = items.filter((it) => !it.extra);
	const footer = front.findIndex((it) => it.footer);
	front.splice(footer < 0 ? front.length : footer, 0, more);
	return front;
}
