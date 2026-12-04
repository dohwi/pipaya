import { describe, expect, test } from "bun:test";
import { encodeAnnotatedImage, hasInk, imagePoint, paintAnnotations, type Annotation } from "../src/lib/image-annotations";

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
});
