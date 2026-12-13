import { describe, expect, test } from "bun:test";
import { encodeAnnotatedImage, hasInk, hitHandle, hitMark, markHandles, reshapeMark, imagePoint, markBounds, moveMark, paintAnnotations, type Annotation } from "../src/lib/image-annotations";

const from = { x: 6, y: 8 };
const ink = { color: "red", width: 4 };

describe("image annotations", () => {
	test("maps a scaled, offset viewport to source pixels and clamps captured pointers", () => {
		const rect = { left: 12, top: 100, width: 250, height: 125 };
		const image = { width: 1500, height: 750 };
		expect(imagePoint({ x: 137, y: 125 }, rect, image)).toEqual({ x: 750, y: 150 });
		expect(imagePoint({ x: -80, y: 800 }, rect, image)).toEqual({ x: 0, y: 750 });
		expect(imagePoint({ x: 14, y: 102 }, { ...rect, width: 4, height: 4 }, { width: 1, height: 1 })).toEqual({ x: 0.5, y: 0.5 });
	});

	test("ignores empty text, zero-area boxes and zero-length arrows, but keeps pen taps", () => {
		expect(hasInk({ ...ink, kind: "text", at: from, text: "  " })).toBe(false);
		expect(hasInk({ ...ink, kind: "box", from, to: { x: from.x, y: 20 } })).toBe(false);
		expect(hasInk({ ...ink, kind: "arrow", from, to: from })).toBe(false);
		expect(hasInk({ ...ink, kind: "pen", points: [from] })).toBe(true);
	});

	test("redraws the source first at backing resolution, then paints all four tools", () => {
		const calls: unknown[][] = [];
		const methods = ["clearRect", "drawImage", "strokeRect", "beginPath", "moveTo", "lineTo", "stroke", "arc", "fill", "fillText"];
		const canvas = { width: 1568, height: 900 };
		const ctx = {
			canvas,
			measureText: () => ({ width: 60 }),
			...Object.fromEntries(methods.map((name) => [name, (...args: unknown[]) => calls.push([name, ...args])])),
		} as unknown as CanvasRenderingContext2D;
		const source = {} as HTMLImageElement;
		const marks: Annotation[] = [
			{ ...ink, kind: "box", from, to: { x: 2, y: 3 } },
			{ ...ink, kind: "arrow", from, to: { x: 20, y: 8 } },
			{ ...ink, kind: "pen", points: [from] },
			{ ...ink, kind: "text", at: { x: 1567, y: 899 }, text: "Hello", width: 20 },
		];
		paintAnnotations(ctx, source, marks);
		expect(calls.slice(0, 3)).toEqual([["clearRect", 0, 0, 1568, 900], ["drawImage", source, 0, 0, 1568, 900], ["strokeRect", 6, 8, -4, -5]]);
		expect(calls).toContainEqual(["lineTo", 20, 8]);
		expect(calls).toContainEqual(["arc", 6, 8, 2, 0, Math.PI * 2]);
		expect(calls).toContainEqual(["fillText", "Hello", 1508, 880, 1568]);
	});

	test("exports an internally consistent attachment and rejects a failed canvas encoding", () => {
		const canvas = { toDataURL: (mime: string) => `data:${mime};base64,YQ==` } as HTMLCanvasElement;
		expect(encodeAnnotatedImage(canvas, "image/png")).toEqual({ mimeType: "image/png", preview: "data:image/png;base64,YQ==", data: "YQ==" });
		expect(encodeAnnotatedImage(canvas, "image/jpeg").mimeType).toBe("image/jpeg");
		expect(encodeAnnotatedImage(canvas, "image/webp").mimeType).toBe("image/png");
		expect(() => encodeAnnotatedImage({ toDataURL: () => "data:," } as HTMLCanvasElement, "image/png")).toThrow();
	});

	const image = { width: 200, height: 100 };
	const measure = (text: string, size: number) => text.length * size / 2;

	test("hits the topmost mark on its ink, a box also inside, and nothing on empty image", () => {
		const marks: Annotation[] = [
			{ ...ink, kind: "box", from: { x: 10, y: 10 }, to: { x: 110, y: 90 } },
			{ ...ink, kind: "arrow", from: { x: 20, y: 50 }, to: { x: 100, y: 50 } },
			{ ...ink, kind: "pen", points: [{ x: 150, y: 10 }] },
			{ ...ink, kind: "text", at: { x: 195, y: 95 }, text: "ab", width: 20 },
			{ ...ink, kind: "text", at: from, text: "  " },
		];
		expect(hitMark(marks, { x: 60, y: 53 }, 2, image, measure)).toBe(1);
		expect(hitMark(marks, { x: 60, y: 30 }, 2, image, measure)).toBe(0);
		expect(hitMark(marks, { x: 111, y: 30 }, 0, image, measure)).toBe(0);
		expect(hitMark(marks, { x: 153, y: 12 }, 2, image, measure)).toBe(2);
		// The text is pulled back inside the image (180..200, 80..100), so that is where it is hit.
		expect(hitMark(marks, { x: 185, y: 85 }, 0, image, measure)).toBe(3);
		expect(hitMark(marks, { x: 7, y: 9 }, 0, image, measure)).toBeUndefined();
		expect(hitMark(marks, { x: 170, y: 60 }, 4, image, measure)).toBeUndefined();
		expect(hitMark([], from, 4, image, measure)).toBeUndefined();
	});

	test("moves every kind of mark and keeps its ink on the image", () => {
		const box: Annotation = { ...ink, kind: "box", from: { x: 10, y: 10 }, to: { x: 30, y: 20 } };
		expect(moveMark(box, 5, 5, image, measure)).toEqual({ ...box, from: { x: 15, y: 15 }, to: { x: 35, y: 25 } });
		expect(moveMark(box, -50, 500, image, measure)).toEqual({ ...box, from: { x: 2, y: 88 }, to: { x: 22, y: 98 } });
		const pen: Annotation = { ...ink, kind: "pen", points: [{ x: 50, y: 50 }, { x: 60, y: 40 }] };
		expect(moveMark(pen, 10, 0, image, measure)).toEqual({ ...pen, points: [{ x: 60, y: 50 }, { x: 70, y: 40 }] });
		const text: Annotation = { ...ink, kind: "text", at: { x: 195, y: 0 }, text: "ab", width: 20 };
		// Starts from where it is painted (x 180), not from its stored, out-of-bounds anchor.
		expect(moveMark(text, -30, 10, image, measure)).toEqual({ ...text, at: { x: 150, y: 10 } });
		expect(moveMark(box, 0, 0, image, measure)).toBe(box);
		const wide: Annotation = { ...ink, kind: "arrow", from: { x: 0, y: 50 }, to: { x: 200, y: 50 } };
		expect(moveMark(wide, 40, 10, image, measure)).toEqual({ ...wide, from: { x: 0, y: 60 }, to: { x: 200, y: 60 } });
		expect(markBounds(box, image, measure)).toEqual({ x: 8, y: 8, width: 24, height: 14 });
	});

	test("outlines the selection without changing the marks", () => {
		const calls: unknown[][] = [];
		const ctx = new Proxy({ canvas: { width: 200, height: 100 } } as Record<string, unknown>, {
			get: (target, key) => key in target ? target[key as string] : (...args: unknown[]) => calls.push([key, ...args]),
			set: (target, key, value) => { target[key as string] = value; return true; },
		}) as unknown as CanvasRenderingContext2D;
		paintAnnotations(ctx, {} as HTMLImageElement, [], undefined, { rect: { x: 10, y: 10, width: 20, height: 10 }, scale: 2 });
		expect(calls.filter(([name]) => name === "strokeRect")).toEqual([["strokeRect", 2, 2, 36, 26], ["strokeRect", 2, 2, 36, 26]]);
		expect(calls.map(([name]) => name)).toEqual(["clearRect", "drawImage", "save", "setLineDash", "strokeRect", "strokeRect", "restore"]);
	});

	test("reshapes a box by any corner and an arrow by either end, keeping the opposite one put", () => {
		const box: Annotation = { ...ink, kind: "box", from: { x: 10, y: 10 }, to: { x: 50, y: 40 } };
		expect(markHandles(box)).toEqual([{ x: 10, y: 10 }, { x: 50, y: 10 }, { x: 50, y: 40 }, { x: 10, y: 40 }]);
		expect(reshapeMark(box, 0, { x: 0, y: 5 })).toMatchObject({ from: { x: 0, y: 5 }, to: { x: 50, y: 40 } });
		expect(reshapeMark(box, 1, { x: 70, y: 0 })).toMatchObject({ from: { x: 10, y: 0 }, to: { x: 70, y: 40 } });
		expect(reshapeMark(box, 2, { x: 60, y: 60 })).toMatchObject({ from: { x: 10, y: 10 }, to: { x: 60, y: 60 } });
		expect(reshapeMark(box, 3, { x: 0, y: 90 })).toMatchObject({ from: { x: 0, y: 10 }, to: { x: 50, y: 90 } });
		// dragged across the opposite corner: a flipped box still paints and hits
		expect(hasInk(reshapeMark(box, 2, { x: 0, y: 0 }))).toBe(true);
		expect(reshapeMark(box, 9, { x: 0, y: 0 })).toBe(box);
		const arrow: Annotation = { ...ink, kind: "arrow", from: { x: 0, y: 0 }, to: { x: 30, y: 0 } };
		expect(reshapeMark(arrow, 1, { x: 30, y: 30 })).toMatchObject({ from: { x: 0, y: 0 }, to: { x: 30, y: 30 } });
		expect(reshapeMark(arrow, 0, { x: 5, y: 5 })).toMatchObject({ from: { x: 5, y: 5 }, to: { x: 30, y: 0 } });
	});

	test("a line is an arrow without its head: hit on its ink, two end handles, one plain stroke", () => {
		const line: Annotation = { ...ink, kind: "line", from: { x: 20, y: 50 }, to: { x: 100, y: 50 } };
		expect(hasInk({ ...line, to: line.from })).toBe(false);
		expect(hitMark([line], { x: 60, y: 53 }, 2, image, measure)).toBe(0);
		expect(hitMark([line], { x: 60, y: 60 }, 2, image, measure)).toBeUndefined();
		expect(markHandles(line)).toEqual([line.from, line.to]);
		expect(reshapeMark(line, 1, { x: 90, y: 10 })).toMatchObject({ from: line.from, to: { x: 90, y: 10 } });
		expect(moveMark(line, 10, -10, image, measure)).toMatchObject({ from: { x: 30, y: 40 }, to: { x: 110, y: 40 } });
		const calls: unknown[][] = [];
		const ctx = new Proxy({ canvas: { width: 200, height: 100 } } as Record<string, unknown>, {
			get: (target, key) => key in target ? target[key as string] : (...args: unknown[]) => calls.push([key, ...args]),
			set: (target, key, value) => { target[key as string] = value; return true; },
		}) as unknown as CanvasRenderingContext2D;
		paintAnnotations(ctx, {} as HTMLImageElement, [line]);
		expect(calls.slice(2)).toEqual([["beginPath"], ["moveTo", 20, 50], ["lineTo", 100, 50], ["stroke"]]);
	});

	test("finds the nearest handle within reach, and none on pens or text", () => {
		const box: Annotation = { ...ink, kind: "box", from: { x: 0, y: 0 }, to: { x: 10, y: 10 } };
		expect(hitHandle(box, { x: 9, y: 1 }, 3)).toBe(1);
		expect(hitHandle(box, { x: 5, y: 5 }, 3)).toBeUndefined();
		// two corners in reach of a tiny box: the closer wins
		const tiny: Annotation = { ...ink, kind: "box", from: { x: 0, y: 0 }, to: { x: 2, y: 2 } };
		expect(hitHandle(tiny, { x: 1.8, y: 1.9 }, 5)).toBe(2);
		expect(hitHandle(tiny, { x: 0, y: 0 }, 0)).toBe(0);
		expect(markHandles({ ...ink, kind: "pen", points: [{ x: 0, y: 0 }] })).toEqual([]);
		expect(hitHandle({ ...ink, kind: "text", at: { x: 0, y: 0 }, text: "a" }, { x: 0, y: 0 }, 5)).toBeUndefined();
	});
});
