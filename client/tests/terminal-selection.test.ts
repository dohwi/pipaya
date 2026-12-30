import type { IBuffer } from "@xterm/xterm";
import { expect, test } from "bun:test";
import { cellAt, extend, needsPasteReview, wordAt } from "../src/lib/terminal-selection";

function buffer(rows: string[], wraps: number[] = []) {
	// A dot below a wide character stands for its zero-width continuation cell.
	const lines = rows.map((row, y) => ({
		isWrapped: wraps.includes(y),
		getCell: (x: number) => ({
			getChars: () => row[x] === "·" ? "" : row[x] ?? "",
			getWidth: () => row[x] === "·" ? 0 : row[x + 1] === "·" ? 2 : 1,
		}),
	}));
	return { getLine: (y: number) => lines[y] } as IBuffer;
}

const span = (x: number, y: number, right: number, bottom = y) => ({ start: { x, y }, end: { x: right, y: bottom } });

test("either half of a wide character includes the entire glyph", () => {
	const b = buffer([" 한·글·"]);
	for (const x of [3, 4]) {
		expect(cellAt(b, 5, { x, y: 0 })).toEqual(span(3, 0, 5));
		expect(wordAt(b, 5, { x, y: 0 })).toEqual(span(1, 0, 5));
	}
});

test("a path crosses soft wraps but not hard breaks or whitespace", () => {
	const b = buffer(["01234567", "$ ./src/", "main.ts ", "other"], [2]);
	for (const y of [1, 2]) expect(wordAt(b, 8, { x: 4, y })).toEqual(span(2, 1, 7, 2));
});

test("a near miss finds text on this row only", () => {
	const b = buffer(["  ok  next", "", "   "]);
	expect(wordAt(b, 16, { x: 0, y: 0 })).toEqual(span(2, 0, 4));
	expect(wordAt(b, 16, { x: 15, y: 0 })).toEqual(span(6, 0, 10));
	for (const y of [1, 2]) expect(wordAt(b, 16, { x: 2, y })).toBeNull();
});

test("dragging either way keeps the initial word, including when crossing rows", () => {
	const word = span(4, 2, 8);
	expect(extend(word, span(5, 2, 6))).toEqual(word);
	expect(extend(word, span(9, 1, 11))).toEqual(span(9, 1, 8, 2));
	expect(extend(word, span(0, 3, 2))).toEqual(span(4, 2, 2, 3));
});

test("pasting shell input with control characters requires confirmation", () => {
	for (const value of ["ls\n", "ls\r", "a\tb", "\x1b[201~", "\x03", "\x7f"]) expect(needsPasteReview(value)).toBe(true);
	expect(needsPasteReview("파일 경로/src/main.ts")).toBe(false);
});
