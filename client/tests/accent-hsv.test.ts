import { describe, expect, test } from "bun:test";
import { hexToHsv, hsvToHex } from "../src/lib/accent-hsv";

describe("hexToHsv", () => {
	test("primaries and secondaries land on the hue circle", () => {
		expect(hexToHsv("#ff0000")).toEqual({ h: 0, s: 100, v: 100 });
		expect(hexToHsv("#ffff00")).toEqual({ h: 60, s: 100, v: 100 });
		expect(hexToHsv("#00ff00")).toEqual({ h: 120, s: 100, v: 100 });
		expect(hexToHsv("#00ffff")).toEqual({ h: 180, s: 100, v: 100 });
		expect(hexToHsv("#0000ff")).toEqual({ h: 240, s: 100, v: 100 });
		expect(hexToHsv("#ff00ff")).toEqual({ h: 300, s: 100, v: 100 });
	});

	test("a channel between the largest and the smallest shifts the hue across a sextant", () => {
		expect(hexToHsv("#804000")).toEqual({ h: 30, s: 100, v: (128 / 255) * 100 });
		expect(hexToHsv("#404080")).toEqual({ h: 240, s: 50, v: (128 / 255) * 100 });
	});

	test("black, white and greys keep the fallback hue", () => {
		expect(hexToHsv("#000000")).toEqual({ h: 0, s: 0, v: 0 });
		expect(hexToHsv("#ffffff")).toEqual({ h: 0, s: 0, v: 100 });
		expect(hexToHsv("#808080", 200)).toEqual({ h: 200, s: 0, v: (128 / 255) * 100 });
		expect(hexToHsv("#000000", 360)).toEqual({ h: 0, s: 0, v: 0 });
		expect(hexToHsv("#ffffff", -30)).toEqual({ h: 330, s: 0, v: 100 });
	});

	test("upper-case hex is read like lower-case", () => {
		expect(hexToHsv("#DE4379")).toEqual(hexToHsv("#de4379"));
	});
});

describe("hsvToHex", () => {
	test("boundaries wrap the hue and clip saturation and value", () => {
		expect(hsvToHex({ h: 0, s: 100, v: 100 })).toBe("#ff0000");
		expect(hsvToHex({ h: 360, s: 100, v: 100 })).toBe("#ff0000");
		expect(hsvToHex({ h: -30, s: 100, v: 100 })).toBe("#ff0080");
		expect(hsvToHex({ h: 390, s: 100, v: 100 })).toBe(hsvToHex({ h: 30, s: 100, v: 100 }));
		expect(hsvToHex({ h: 120, s: 0, v: 0 })).toBe("#000000");
		expect(hsvToHex({ h: 120, s: 100, v: 0 })).toBe("#000000");
		expect(hsvToHex({ h: 120, s: 0, v: 100 })).toBe("#ffffff");
		expect(hsvToHex({ h: 120, s: -10, v: 100 })).toBe("#ffffff");
		expect(hsvToHex({ h: 120, s: 200, v: 200 })).toBe("#00ff00");
	});

	test("the result is always a lowercase #rrggbb", () => {
		for (const h of [0, 10, 100, 200, 300, 350, 359.9]) for (const s of [0, 33, 67, 100]) for (const v of [0, 40, 75, 100]) {
			expect(hsvToHex({ h, s, v })).toMatch(/^#[0-9a-f]{6}$/);
		}
	});
});

describe("roundtrip", () => {
	const hex = (r: number, g: number, b: number) => `#${[r, g, b].map((n) => n.toString(16).padStart(2, "0")).join("")}`;

	test("a sampled grid of colours comes back digit for digit", () => {
		for (let r = 0; r <= 255; r += 15) for (let g = 0; g <= 255; g += 15) for (let b = 0; b <= 255; b += 15) {
			expect(hsvToHex(hexToHsv(hex(r, g, b)))).toBe(hex(r, g, b));
		}
	});

	test("channel boundaries come back too", () => {
		const edge = [0, 1, 2, 127, 128, 253, 254, 255];
		for (const r of edge) for (const g of edge) for (const b of edge) {
			expect(hsvToHex(hexToHsv(hex(r, g, b)))).toBe(hex(r, g, b));
		}
	});

	test("a grey keeps the hue it came with instead of collapsing to red", () => {
		const grey = { h: 210, s: 0, v: (128 / 255) * 100 };
		expect(hexToHsv(hsvToHex(grey), grey.h)).toEqual(grey);
	});
});
