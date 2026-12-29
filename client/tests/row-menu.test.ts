import { describe, expect, test } from "bun:test";
import { anchorShifted, foldMenu, hoverMenuZone, menuPosition, pointInRect, submenuPosition } from "../src/lib/row-menu";

const ANCHOR = { left: 246, right: 266, top: 160, bottom: 180 };
const MENU_RIGHT = { left: 272, right: 468, top: 156, bottom: 238 };
const MENU_LEFT = { left: 44, right: 240, top: 156, bottom: 238 };

describe("row-menu geometry", () => {
	test("pointInRect handles boundaries and empty rects", () => {
		expect(pointInRect({ x: 246, y: 160 }, ANCHOR)).toBe(true);
		expect(pointInRect({ x: 266, y: 180 }, ANCHOR)).toBe(true);
		expect(pointInRect({ x: 267, y: 170 }, ANCHOR)).toBe(false);
		expect(pointInRect({ x: 0, y: 0 }, { left: 0, right: 0, top: 0, bottom: 0 })).toBe(false);
	});

	test("hoverMenuZone distinguishes inside, gap corridor, and outside for right and flipped-left menus", () => {
		// inside anchor and menu
		expect(hoverMenuZone({ x: 256, y: 170 }, ANCHOR, MENU_RIGHT)).toBe("inside");
		expect(hoverMenuZone({ x: 320, y: 190 }, ANCHOR, MENU_RIGHT)).toBe("inside");
		// 6px gap between anchor and menu stays in corridor (grace period)
		expect(hoverMenuZone({ x: 269, y: 170 }, ANCHOR, MENU_RIGHT)).toBe("corridor");
		// slightly past edge stays in corridor
		expect(hoverMenuZone({ x: 480, y: 170 }, ANCHOR, MENU_RIGHT)).toBe("corridor");
		// moved into the main context pane -> outside (closes immediately)
		expect(hoverMenuZone({ x: 600, y: 300 }, ANCHOR, MENU_RIGHT)).toBe("outside");
		// flipped-left menu works symmetrically
		expect(hoverMenuZone({ x: 243, y: 170 }, ANCHOR, MENU_LEFT)).toBe("corridor");
		expect(hoverMenuZone({ x: 100, y: 190 }, ANCHOR, MENU_LEFT)).toBe("inside");
		expect(hoverMenuZone({ x: 500, y: 190 }, ANCHOR, MENU_LEFT)).toBe("outside");
		// missing/empty rects count as outside
		expect(hoverMenuZone({ x: 256, y: 170 }, null, null)).toBe("outside");
		expect(hoverMenuZone({ x: 0, y: 0 }, { left: 0, right: 0, top: 0, bottom: 0 }, null)).toBe("outside");
	});

	test("anchorShifted allows 2px jitter and flags real movement", () => {
		expect(anchorShifted({ top: 100, left: 246 }, { top: 102, left: 244 })).toBe(false);
		expect(anchorShifted({ top: 100, left: 246 }, { top: 103, left: 246 })).toBe(true);
		expect(anchorShifted({ top: 100, left: 246 }, { top: 100, left: 249 })).toBe(true);
	});
});

describe("placing a floating menu", () => {
	// client px; chosen so the layout px stay integral at 100%, 150% and 200%
	const BUTTON = { left: 150, right: 180, top: 154 };
	const VIEWPORT = { width: 800, height: 600 };

	test("converts client px to layout px at the current zoom", () => {
		// 100%: right of the button + 6px, top - 4px
		expect(menuPosition(BUTTON, VIEWPORT, 1, 100, false)).toEqual({ left: 186, top: 150, width: 196 });
		// 150%: same client geometry, layout px divided by 1.5
		expect(menuPosition(BUTTON, VIEWPORT, 1.5, 100, false)).toEqual({ left: 124, top: 100, width: 196 });
		// 200%
		expect(menuPosition(BUTTON, VIEWPORT, 2, 100, false)).toEqual({ left: 93, top: 75, width: 196 });
	});

	test("flips a button menu to the left when the right side is short", () => {
		const pos = menuPosition({ left: 300, right: 320, top: 100 }, { width: 500, height: 400 }, 1, 120, false);
		// would be 326 on the right (past 500 - 8), so it hangs off the button's left edge instead
		expect(pos).toEqual({ left: 98, top: 96, width: 196 });
	});

	test("clamps to the 8px frame in narrow and low viewports", () => {
		// width follows viewport - 16, and a menu taller than the viewport starts at the top frame
		expect(menuPosition({ left: 60, right: 80, top: 50 }, { width: 200, height: 120 }, 1, 200, false)).toEqual({ left: 8, top: 8, width: 184 });
		expect(menuPosition({ left: 60, right: 80, top: 50 }, { width: 150, height: 400 }, 1, 100, false).width).toBe(134);
	});

	test("context menus open at the pointer and flip away from the edge", () => {
		const point = { left: 200, right: 200, top: 100 };
		expect(menuPosition(point, { width: 1000, height: 800 }, 1, 100, true)).toEqual({ left: 200, top: 100, width: 196 });
		expect(menuPosition({ left: 980, right: 980, top: 790 }, { width: 1000, height: 800 }, 1, 100, true)).toEqual({ left: 784, top: 692, width: 196 });
	});
});

describe("placing a submenu beside its parent", () => {
	// layout px already: the frame shrinks with zoom, the parent and row do not
	const PARENT = { left: 100, width: 196 };
	const VIEWPORT = { width: 1000, height: 800 };

	test("opens 4px to the right with the first row aligned to the parent row", () => {
		expect(submenuPosition(PARENT, 200, VIEWPORT, 1, 100)).toEqual({ left: 300, top: 195, width: 196 });
	});

	test("flips to the parent's left when the right side is short", () => {
		// right would start at 704 and end at 900, past the 712px frame, so the panel mirrors to 304
		expect(submenuPosition({ left: 504, width: 196 }, 200, { width: 720, height: 600 }, 1, 100)).toEqual({ left: 304, top: 195, width: 196 });
	});

	test("gives up when neither side fits", () => {
		// right would end at 496, past the 492px frame, and left would start at -100
		expect(submenuPosition(PARENT, 200, { width: 500, height: 600 }, 1, 100)).toBeNull();
	});

	test("reads the viewport at the current zoom", () => {
		// at 200% the frame is only 492 layout px wide: the 96px parent still fits on the right
		expect(submenuPosition({ left: 50, width: 96 }, 105, VIEWPORT, 2, 100)).toEqual({ left: 150, top: 100, width: 96 });
		// the same parent and row no longer fit anywhere at 200% in a 1000px viewport, since left needs -100
		expect(submenuPosition(PARENT, 200, VIEWPORT, 2, 100)).toBeNull();
	});

	test("keeps a tight menu inside the 8px frame", () => {
		// 690 tall in the 792px tall frame: the first row would sit at 495, so the panel moves up to 102
		expect(submenuPosition(PARENT, 500, VIEWPORT, 1, 690)).toEqual({ left: 300, top: 102, width: 196 });
		// a first row near the top and a menu taller than the frame each fall back to the top margin
		expect(submenuPosition(PARENT, 10, VIEWPORT, 1, 100)?.top).toBe(8);
		expect(submenuPosition(PARENT, 500, VIEWPORT, 1, 900)?.top).toBe(8);
	});
});

describe("folding a long menu", () => {
	const more = { id: "more" }, back = { id: "back" };
	const list = (spec: string) => [...spec].map((id) => ({ id, extra: id === id.toUpperCase() }));
	const ids = (spec: string, expanded = false) => foldMenu<{ id: string; extra?: boolean }>(list(spec), expanded, more, back).map((x) => x.id);
	test("six entries stay in line, a seventh folds the extra ones", () => {
		expect(ids("aBCDEf")).toEqual([..."aBCDEf"]);
		expect(ids("aBCDEFg")).toEqual(["a", "g", "more"]);
	});
	test("more follows ordinary actions even when extras are interleaved", () => {
		expect(ids("AbcDeFg")).toEqual(["b", "c", "e", "g", "more"]);
	});
	test("expanded lists only the extra ones, in order, under back", () => {
		expect(ids("AbcDeFg", true)).toEqual(["back", "A", "D", "F"]);
	});
	test("nothing folds for one extra or none", () => {
		expect(ids("abcdefg")).toEqual([..."abcdefg"]);
		expect(ids("abcdeFg")).toEqual([..."abcdeFg"]);
		expect(ids("")).toEqual([]);
	});
});
