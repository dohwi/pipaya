/**
 * The accent colour as the custom picker works with it: a hue kept while the colour is dragged towards grey, and
 * saturation/value in percent. Percentages stay unrounded so `hexToHsv` → `hsvToHex` gives the original hex back.
 */
export interface HSV { h: number; s: number; v: number }

const clamp = (n: number) => (Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : 0);
const wrap = (h: number) => (Number.isFinite(h) ? ((h % 360) + 360) % 360 : 0);

/** `#rrggbb` (already validated) as HSV. A grey has no hue of its own, so it keeps `fallbackHue`. */
export function hexToHsv(hex: string, fallbackHue = 0): HSV {
	const r = parseInt(hex.slice(1, 3), 16), g = parseInt(hex.slice(3, 5), 16), b = parseInt(hex.slice(5, 7), 16);
	const max = Math.max(r, g, b), span = max - Math.min(r, g, b);
	const v = (max / 255) * 100;
	if (span === 0) return { h: wrap(fallbackHue), s: 0, v };
	// how far the middle channel sits between the largest and the smallest, in sixths of 60°
	const sector = max === r ? (g - b) / span : max === g ? (b - r) / span + 2 : (r - g) / span + 4;
	return { h: wrap(sector * 60), s: (span / max) * 100, v };
}

/** `color` as a lowercase `#rrggbb`: the hue wraps into 0..360, the other two clip to 0..100. */
export function hsvToHex(color: HSV): `#${string}` {
	const h = wrap(color.h) / 60, s = clamp(color.s) / 100, v = clamp(color.v) / 100;
	const c = v * s, x = c * (1 - Math.abs((h % 2) - 1)), m = v - c;
	const [r, g, b]: [number, number, number] = h < 1 ? [c, x, 0] : h < 2 ? [x, c, 0] : h < 3 ? [0, c, x] : h < 4 ? [0, x, c] : h < 5 ? [x, 0, c] : [c, 0, x];
	const byte = (n: number) => Math.round(Math.min(255, Math.max(0, (n + m) * 255))).toString(16).padStart(2, "0");
	return `#${byte(r)}${byte(g)}${byte(b)}` as `#${string}`;
}
