/**
 * Winter decorations for the empty chat screen. Pure (no DOM, no runes) so the edges can be unit-tested.
 */

/** The decorations switch is on unless the user turned it off (stored `false`). */
export function parseSeasonal(raw: unknown): boolean {
	return raw !== false;
}

export interface Flake {
	/** left edge, percent of the pane width */
	x: number;
	/** 0 = far (small, dim, slow, soft) … 1 = near (large, bright, fast) */
	depth: number;
	/** diameter in px */
	size: number;
	/** fall time in seconds */
	duration: number;
	/** negative start offset in seconds, so the pane opens with snow already falling */
	delay: number;
	/** sideways sway in px */
	drift: number;
	opacity: number;
	/** blur in px, far flakes only */
	blur: number;
}

const round = (n: number, step = 10) => Math.round(n * step) / step;

/** A fixed field of flakes: the same seed gives the same snow, so a re-render never reshuffles it. */
export function snowField(count: number, seed = 1): Flake[] {
	let s = seed >>> 0 || 1;
	// mulberry32
	const rnd = () => {
		s = (s + 0x6d2b79f5) >>> 0;
		let t = s;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	const n = Math.max(0, Math.floor(Number.isFinite(count) ? count : 0));
	return Array.from({ length: n }, () => {
		// most flakes far away, a few close to the eye
		const depth = round(rnd() ** 1.8, 100);
		const duration = round(22 - depth * 12 + rnd() * 4);
		return {
			x: round(rnd() * 100),
			depth,
			size: round(1.5 + depth * 5.5),
			duration,
			delay: -round(rnd() * duration),
			drift: Math.round((8 + depth * 28) * (rnd() < 0.5 ? -1 : 1)),
			opacity: round(0.3 + depth * 0.6, 100),
			blur: depth < 0.25 ? 0.6 : depth > 0.85 ? 1 : 0,
		};
	});
}
