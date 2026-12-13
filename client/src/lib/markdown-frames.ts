/** A paragraph stream usually changes only a few words. A single long list/table or reference
 * definition can force a full block parse and DOM merge. Pace only that growing, unsettled part.
 * An incoming chunk updates the pending frame rather than restarting a debounce timer. */
export function markdownFrames(paint: (text: string) => void) {
	let pending: number | undefined;
	let latest = "";
	let lastAt = -Infinity;
	let interval = 0;
	function draw(now: number) {
		// Allow a little jitter in the browser's 60 Hz clock.
		if (now - lastAt < interval - 1) {
			pending = requestAnimationFrame(draw);
			return;
		}
		pending = undefined;
		lastAt = now;
		paint(latest);
	}
	return {
		push(text: string, tailChars: number) {
			latest = text;
			interval = tailChars >= 12_000 ? 50 : tailChars >= 4_000 ? 1000 / 30 : 0;
			pending ??= requestAnimationFrame(draw);
		},
		cancel() {
			if (pending !== undefined) cancelAnimationFrame(pending);
			pending = undefined;
			latest = "";
			lastAt = -Infinity;
		},
	};
}
