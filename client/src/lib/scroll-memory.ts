/**
 * Keeps a scroller where the user left it: restores `initial` once the content is long enough to hold it (lists that
 * fill in after the first paint), then reports every settled position through `save`. Stops restoring the moment the
 * user scrolls, or after a few seconds. `axis`: "x" for a sideways strip, "y" for a list.
 */
export interface ScrollMemoryOptions {
	axis: "x" | "y";
	initial: number;
	save: (pos: number) => void;
	/** Debounce for `save`, ms. */
	wait?: number;
}

const GESTURES = ["wheel", "touchstart", "pointerdown", "keydown"] as const;

export function scrollMemory(node: HTMLElement, opts: ScrollMemoryOptions) {
	let o = opts;
	let restoring = o.initial > 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	/** The last position read while the node was laid out, saved on teardown if the debounce had not fired yet. */
	let pending: number | null = null;
	const pos = () => Math.round(o.axis === "x" ? node.scrollLeft : node.scrollTop);
	const max = () => (o.axis === "x" ? node.scrollWidth - node.clientWidth : node.scrollHeight - node.clientHeight);
	const flush = () => {
		clearTimeout(timer);
		if (pending !== null) o.save(pending);
		pending = null;
	};
	const apply = () => {
		if (!restoring) return;
		const target = Math.min(o.initial, Math.max(0, max()));
		if (o.axis === "x") node.scrollLeft = target;
		else node.scrollTop = target;
		// done once the whole remembered offset fits; until then a later resize may make room for it
		if (target >= o.initial) done();
	};
	const onScroll = () => {
		// a restore that only fits part of the offset so far must not overwrite the remembered one
		if (restoring) return;
		pending = pos();
		clearTimeout(timer);
		timer = setTimeout(flush, o.wait ?? 200);
	};
	const size = typeof ResizeObserver !== "undefined" ? new ResizeObserver(apply) : null;
	const kids = typeof MutationObserver !== "undefined" ? new MutationObserver(apply) : null;
	// restoring is over (it fit, the user moved, or time ran out): nothing left to watch but the scroll itself
	function done() {
		restoring = false;
		clearTimeout(giveUp);
		size?.disconnect();
		kids?.disconnect();
	}
	node.addEventListener("scroll", onScroll, { passive: true });
	// a real gesture ends restoring (a programmatic restore fires `scroll` too, so listen to the input itself)
	for (const ev of GESTURES) node.addEventListener(ev, done, { passive: true });
	const giveUp = setTimeout(done, 4000);
	if (restoring) {
		size?.observe(node);
		for (const child of Array.from(node.children)) size?.observe(child);
		kids?.observe(node, { childList: true, subtree: true });
		queueMicrotask(apply);
	} else done();
	return {
		update(next: ScrollMemoryOptions) { o = next; },
		destroy() {
			done();
			flush();
			node.removeEventListener("scroll", onScroll);
			for (const ev of GESTURES) node.removeEventListener(ev, done);
		},
	};
}
