/** Which edge fades a sideways scroller needs. Both are off when nothing is hidden (`clientWidth === 0` or `max <= 1`). */
export function hFadeEdges(scrollLeft: number, scrollWidth: number, clientWidth: number): { start: boolean; end: boolean } {
	const max = scrollWidth - clientWidth;
	if (clientWidth === 0 || max <= 1) return { start: false, end: false };
	return { start: scrollLeft > 1, end: max - scrollLeft > 1 };
}

/** Whether a wheel event should be turned into sideways scrolling (vertical-dominant wheel over an overflowing scroller). */
export function wheelToHorizontal(e: { ctrlKey: boolean; deltaX: number; deltaY: number }, scrollWidth: number, clientWidth: number): boolean {
	if (e.ctrlKey || scrollWidth <= clientWidth) return false;
	return Math.abs(e.deltaY) > Math.abs(e.deltaX);
}
