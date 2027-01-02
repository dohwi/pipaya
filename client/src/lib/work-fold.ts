/** Slide a short manual fold as a unit. A long one paints its first rows immediately;
 * a bulk toggle has no known on-screen row, so let the viewport pick them. */
export function workFold(manual: boolean, count: number) {
	const slide = manual && count <= 32;
	return { slide, eager: slide ? Infinity : manual ? 16 : 0 };
}
