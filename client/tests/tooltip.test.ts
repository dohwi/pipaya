import { describe, expect, test } from "bun:test";
import { tipParts, tipPosition } from "../src/lib/tooltip";

describe("tooltip content", () => {
	test("shows the platform binding separately without inferring keys from a description", () => {
		for (const key of ["Ctrl+Shift+P", "Alt+7", "⌘⇧,", "Enter", "F12", "Ctrl+B+B"]) {
			expect(tipParts(`대화 찾기 (${key})`)).toEqual({ label: "대화 찾기", key });
		}
		expect(tipParts("Arrange · Ctrl+B+Space")).toEqual({ label: "Arrange", key: "Ctrl+B+Space" });
		for (const label of ["Models (auto)", "Agent (3)", "folder/name · idle", "가격 (기본)", "first\nsecond", "<em>hi</em>"]) {
			expect(tipParts(label)).toEqual({ label });
		}
	});
});

describe("tooltip geometry", () => {
	const box = { width: 140, height: 28 };
	test("mouse follows the dwell point on a wide row, flipping below the cursor near the top", () => {
		const row = { left: 0, right: 800, top: 60, bottom: 104 };
		expect(tipPosition(row, box, 800, 600, 1, { x: 610, y: 84 })).toEqual({ left: 540, top: 44, up: true });
		expect(tipPosition(row, box, 800, 600, 2, { x: 798, y: 10 })).toEqual({ left: 322, top: 29, up: false });
	});
	test("centres above the trigger unless it needs to flip below", () => {
		expect(tipPosition({ left: 150, right: 190, top: 100, bottom: 140 }, box, 320, 300, 1)).toEqual({ left: 100, top: 66, up: true });
		expect(tipPosition({ left: 0, right: 40, top: 2, bottom: 42 }, box, 320, 300, 1)).toEqual({ left: 8, top: 48, up: false });
	});
	test("clamps inside either edge with CSS zoom applied exactly once", () => {
		for (const zoom of [0.5, 1, 1.25, 2]) {
			const rect = { width: 140 * zoom, height: 28 * zoom };
			const right = tipPosition({ left: 280, right: 320, top: 200, bottom: 240 }, rect, 320, 240, zoom);
			expect(right.left).toBe(320 / zoom - 148);
			expect(right.top).toBe(200 / zoom - 34);
			expect(tipPosition({ left: 0, right: 24, top: 0, bottom: 40 }, rect, 320, 240, zoom).left).toBe(8);
		}
	});
});
