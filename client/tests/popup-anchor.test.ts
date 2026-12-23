import { describe, expect, test } from "bun:test";
import { placePopup, popupEdge } from "../src/lib/composer/popup-anchor";

/** A one-line box (40px tall) low on the screen, with room above. */
const oneLine = { boxTop: 600, boxBottom: 640, anchorTop: 612, anchorBottom: 636, clipTop: 0, clipBottom: 800, want: 300 };

/** A tall box: its top is far above the caret, which is the last line of the input. */
const tall = { boxTop: 200, boxBottom: 640, anchorTop: 600, anchorBottom: 624, clipTop: 0, clipBottom: 800, want: 300 };

describe("popupEdge", () => {
	test("a one-line input hangs from the box", () => {
		expect(popupEdge(600, 612)).toBe(600);
		expect(popupEdge(600, 656)).toBe(600); // exactly one line's reach
	});
	test("a grown input hangs from the anchor", () => {
		expect(popupEdge(200, 600)).toBe(600);
		expect(popupEdge(600, 657)).toBe(657);
	});
});

describe("placePopup", () => {
	test("a one-line input keeps the old place", () => {
		const spot = placePopup(oneLine);
		expect(spot.side).toBe("above");
		expect(spot.top).toBeUndefined();
		// the padding box is 38px, so 100% + 9px is 47px: over the 1px border, 8px clear of the box
		expect(spot.bottom).toBe(47);
		expect(spot.maxHeight).toBe(584); // 600 - 8 - 8
	});

	test("a tall input anchors to the caret line and covers the input above it", () => {
		const spot = placePopup(tall);
		expect(spot.side).toBe("above");
		expect(spot.bottom).toBe(47); // 640 - 600 + 7
		expect(spot.maxHeight).toBe(584); // 600 - 8 - 8
	});

	test("a bar anchor on a tall input opens over the toolbar", () => {
		const spot = placePopup({ ...tall, anchorTop: 590, anchorBottom: 634 });
		expect(spot.side).toBe("above");
		expect(spot.bottom).toBe(57);
		expect(spot.maxHeight).toBe(574);
	});

	test("little room above opens it below the anchor instead", () => {
		const spot = placePopup({ ...tall, boxTop: 80, anchorTop: 150, anchorBottom: 174 });
		expect(spot.side).toBe("below");
		expect(spot.bottom).toBeUndefined();
		expect(spot.top).toBe(101); // 174 + 8 - 80 - 1
		expect(spot.maxHeight).toBe(610); // 800 - 8 - (174 + 8)
	});

	test("a one-line input too low to show its menu stays above", () => {
		const spot = placePopup({ ...oneLine, boxTop: 760, boxBottom: 800, anchorTop: 772, anchorBottom: 796 });
		expect(spot.side).toBe("above");
		expect(spot.maxHeight).toBe(744); // 760 - 8 - 8
	});

	test("maxHeight never drops below 96", () => {
		const spot = placePopup({ boxTop: 260, boxBottom: 400, anchorTop: 300, anchorBottom: 324, clipTop: 244, clipBottom: 380, want: 300 });
		expect(spot.side).toBe("above");
		expect(spot.maxHeight).toBe(96);
	});

	test("an unmeasured want asks for a menu's worth", () => {
		const spot = placePopup({ ...tall, boxTop: 136, anchorTop: 160, anchorBottom: 184, want: 0 });
		expect(spot.side).toBe("below");
		expect(placePopup({ ...tall, boxTop: 136, anchorTop: 160, anchorBottom: 184, want: 100 }).side).toBe("above");
	});
});
