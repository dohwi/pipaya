import { describe, expect, test } from "bun:test";
import { dismissDistance, SWIPE_DISMISS_MAX_PX, SWIPE_SLOP_PX, swipeAxis, swipeOpacity, swipeRelease } from "../src/lib/toast-swipe";

describe("toast swipe", () => {
	test("a press that barely moves is still a tap; the first clear direction wins", () => {
		expect(swipeAxis(0, 0)).toBeNull();
		expect(swipeAxis(SWIPE_SLOP_PX - 1, -(SWIPE_SLOP_PX - 1))).toBeNull();
		expect(swipeAxis(12, 3)).toBe("x");
		expect(swipeAxis(-12, 3)).toBe("x");
		expect(swipeAxis(3, 12)).toBe("y");
		expect(swipeAxis(10, 10)).toBe("y"); // a diagonal goes to the page scroll
	});
	test("dismiss distance is 30% of the card, capped, with a floor for tiny or unmeasured cards", () => {
		expect(dismissDistance(200)).toBe(60);
		expect(dismissDistance(720)).toBe(SWIPE_DISMISS_MAX_PX);
		expect(dismissDistance(0)).toBe(SWIPE_DISMISS_MAX_PX); // unmeasured falls back to a 320px card
		expect(dismissDistance(40)).toBe(SWIPE_SLOP_PX * 4);
	});
	test("release: far enough either way dismisses that way, a flick dismisses early, else it springs back", () => {
		expect(swipeRelease(0, 0, 400)).toBe(0);
		expect(swipeRelease(95, 0, 400)).toBe(0);
		expect(swipeRelease(96, 0, 400)).toBe(1);
		expect(swipeRelease(-120, 0, 400)).toBe(-1);
		expect(swipeRelease(30, 0.8, 400)).toBe(1);
		expect(swipeRelease(-30, -0.8, 400)).toBe(-1);
		expect(swipeRelease(30, -0.8, 400)).toBe(0); // flicked back toward the start: keep it
		expect(swipeRelease(4, 2, 400)).toBe(0); // inside the slop a fast twitch is not a flick
	});
	test("opacity fades with distance and never drops below 0.4", () => {
		expect(swipeOpacity(0, 400)).toBe(1);
		expect(swipeOpacity(48, 400)).toBeCloseTo(0.7, 5);
		expect(swipeOpacity(-500, 400)).toBeCloseTo(0.4, 5);
	});
});
