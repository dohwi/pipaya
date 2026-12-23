import { expect, test } from "bun:test";
import { gridStep } from "../src/lib/grid-nav";

// 0 1 2 / 3        (a day ends)
// 4 5 6
const cells = [[0, 0], [1, 0], [2, 0], [0, 1], [0, 2], [1, 2], [2, 2]].map(([left, top]) => ({ left: left! * 100, top: top! * 100 }));

test("arrows walk the grid by row and column", () => {
	expect(gridStep("ArrowRight", 2, cells)).toBe(3);
	expect(gridStep("ArrowLeft", 3, cells)).toBe(2);
	expect(gridStep("ArrowDown", 2, cells)).toBe(3); // a short row: its nearest cell
	expect(gridStep("ArrowDown", 3, cells)).toBe(4);
	expect(gridStep("ArrowUp", 6, cells)).toBe(3);
	expect(gridStep("ArrowUp", 3, cells)).toBe(0);
	expect(gridStep("End", 0, cells)).toBe(6);
	expect(gridStep("Home", 5, cells)).toBe(0);
});

test("edges and other keys do nothing", () => {
	expect(gridStep("ArrowUp", 1, cells)).toBeNull();
	expect(gridStep("ArrowDown", 5, cells)).toBeNull();
	expect(gridStep("ArrowLeft", 0, cells)).toBeNull();
	expect(gridStep("ArrowRight", 6, cells)).toBeNull();
	expect(gridStep("Enter", 0, cells)).toBeNull();
	expect(gridStep("ArrowDown", -1, cells)).toBeNull();
});
