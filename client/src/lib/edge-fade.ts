import { schedule as scheduleFrame, unschedule as unscheduleFrame } from "./frame";

const SETTLE_EVENTS = ["transitionend", "transitioncancel", "animationend", "animationcancel"] as const;
const MUTATION_OPTS: MutationObserverInit = {
	childList: true,
	subtree: true,
	characterData: true,
	attributes: true,
	attributeFilter: ["class", "style", "hidden", "open"],
};

/**
 * Fades the edge of a sideways scroller that hides content, so a cut-off tab reads as "more this way" rather than as a
 * clipped box. Only the hidden side fades (like the queued list's top/bottom). Sets `data-fade-start` / `data-fade-end`
 * on the node; the mask itself is the `.edge-fade` rule in app.css.
 */
export function edgeFade(node: HTMLElement) {
	let disposed = false;
	let lastStart: boolean | null = null;
	let lastEnd: boolean | null = null;
	const key = {};
	const read = (): (() => void) | void => {
		if (disposed) return;
		const max = node.scrollWidth - node.clientWidth;
		const start = node.clientWidth > 0 && max > 1 && node.scrollLeft > 1;
		const end = node.clientWidth > 0 && max > 1 && max - node.scrollLeft > 1;
		if (start === lastStart && end === lastEnd) return;
		return () => {
			if (disposed) return;
			lastStart = start;
			lastEnd = end;
			if (!start && !end) {
				node.removeAttribute("data-fade-start");
				node.removeAttribute("data-fade-end");
				return;
			}
			node.toggleAttribute("data-fade-start", start);
			node.toggleAttribute("data-fade-end", end);
		};
	};
	const sync = () => {
		read()?.();
	};
	const schedule = () => {
		if (!disposed) scheduleFrame(key, read);
	};
	node.classList.add("edge-fade");
	node.addEventListener("scroll", schedule, { passive: true });
	for (const ev of SETTLE_EVENTS) node.addEventListener(ev, schedule);
	const size = typeof ResizeObserver !== "undefined" ? new ResizeObserver(schedule) : null;
	size?.observe(node);
	// tabs come and go, titles rename, indicators slide, chips appear: content changes size without the node doing so
	const kids = typeof MutationObserver !== "undefined" ? new MutationObserver(schedule) : null;
	kids?.observe(node, MUTATION_OPTS);
	const fonts = node.ownerDocument?.fonts?.ready;
	if (fonts) {
		void fonts.then(
			() => {
				if (!disposed) schedule();
			},
			() => {},
		);
	}
	sync();
	return {
		destroy() {
			disposed = true;
			unscheduleFrame(key);
			node.removeEventListener("scroll", schedule);
			for (const ev of SETTLE_EVENTS) node.removeEventListener(ev, schedule);
			size?.disconnect();
			kids?.disconnect();
			node.removeAttribute("data-fade-start");
			node.removeAttribute("data-fade-end");
			node.classList.remove("edge-fade");
		},
	};
}

/**
 * Top/bottom counterpart of `edgeFade` for vertical scrollers: sets `data-fade-top` / `data-fade-bottom` on the
 * `.vfade` host (the closest `.vfade` ancestor, else the parent) while content is hidden above / below. The gradient
 * overlays themselves are the `.vfade` rules in app.css.
 */
export function verticalFade(node: HTMLElement) {
	const host = node.closest<HTMLElement>(".vfade") ?? node.parentElement;
	if (!host) return { destroy() {} };
	let disposed = false;
	let lastTop: boolean | null = null;
	let lastBottom: boolean | null = null;
	const key = {};
	const read = (): (() => void) | void => {
		if (disposed) return;
		const max = node.scrollHeight - node.clientHeight;
		const top = node.clientHeight > 0 && max > 1 && node.scrollTop > 1;
		const bottom = node.clientHeight > 0 && max > 1 && max - node.scrollTop > 1;
		if (top === lastTop && bottom === lastBottom) return;
		return () => {
			if (disposed) return;
			lastTop = top;
			lastBottom = bottom;
			if (!top && !bottom) {
				host.removeAttribute("data-fade-top");
				host.removeAttribute("data-fade-bottom");
				return;
			}
			host.toggleAttribute("data-fade-top", top);
			host.toggleAttribute("data-fade-bottom", bottom);
		};
	};
	const sync = () => {
		read()?.();
	};
	const schedule = () => {
		if (!disposed) scheduleFrame(key, read);
	};
	node.addEventListener("scroll", schedule, { passive: true });
	for (const ev of SETTLE_EVENTS) node.addEventListener(ev, schedule);
	const size = typeof ResizeObserver !== "undefined" ? new ResizeObserver(schedule) : null;
	size?.observe(node);
	const kids = typeof MutationObserver !== "undefined" ? new MutationObserver(schedule) : null;
	kids?.observe(node, MUTATION_OPTS);
	const fonts = node.ownerDocument?.fonts?.ready;
	if (fonts) {
		void fonts.then(
			() => {
				if (!disposed) schedule();
			},
			() => {},
		);
	}
	sync();
	return {
		destroy() {
			disposed = true;
			unscheduleFrame(key);
			node.removeEventListener("scroll", schedule);
			for (const ev of SETTLE_EVENTS) node.removeEventListener(ev, schedule);
			size?.disconnect();
			kids?.disconnect();
			host.removeAttribute("data-fade-top");
			host.removeAttribute("data-fade-bottom");
		},
	};
}
