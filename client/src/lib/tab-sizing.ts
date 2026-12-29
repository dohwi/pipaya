/**
 * Adaptive tab width for the tab strip ("water-filling"): tabs take as much of the bar as they need, and once the bar
 * is full the longest ones shrink first, down to a readable floor, after which the strip scrolls sideways.
 * The result is written as `--tab-max` on the strip (a `<length>` in px, never `none`: `calc(var(--tab-max) - X)`
 * inside `clamp()` would turn invalid and reopen the pill overflow bug of ec1415f0).
 * Everything is measured in layout px: with the CSS root zoom of `ui-scale.ts` `getBoundingClientRect` is in viewport px,
 * while `clientWidth`, `scrollLeft` and the length we write stay in layout px (a CSS `zoom` multiplies rects only).
 */

import { cssZoom } from "./ui-scale";

/** The cap while everything fits: far wider than any tab */
export const TAB_UNBOUNDED = 9999;
/** The narrowest cap on a desktop strip (16 pad + 16 icon + 48 handle + 24 marks + 16 gaps = 120px fit) */
export const TAB_MIN_CAP_DESKTOP = 128;
/** The narrowest cap with a touch screen / phone strip (the close button is in the flow) */
export const TAB_MIN_CAP_COMPACT = 152;
/** The open tab stays readable up to this width when it shares the header's row: nothing else in that row has its title */
export const TAB_OPEN_MIN = 240;
/** Sub-pixel slack so rounding never pushes the last tab over the edge */
export const TAB_SAFETY_PX = 1;

const COMPACT_QUERY = "(pointer: coarse), (max-width: 600px)";

const clean = (n: number) => (Number.isFinite(n) && n > 0 ? n : 0);

/**
 * The widest a tab may be so that all fit in `availableWidth` (shortest tabs keep their size, the long ones share the
 * rest equally), or `null` when they all fit as they are. Never below `minCap`.
 */
export function computeTabCap(availableWidth: number, fixedWidth: number, itemWidths: readonly number[], minCap: number, safetyPx = TAB_SAFETY_PX): number | null {
	if (!Number.isFinite(availableWidth) || availableWidth <= 0) return null;
	if (itemWidths.length === 0) return null;
	const floor = Number.isFinite(minCap) && minCap > 0 ? minCap : TAB_MIN_CAP_DESKTOP;
	const budget = availableWidth - clean(fixedWidth) - clean(safetyPx);
	const sorted = itemWidths.map(clean).sort((a, b) => a - b);
	const total = sorted.reduce((s, w) => s + w, 0);
	if (total <= budget) return null;
	if (budget <= 0) return floor;
	let used = 0;
	for (let i = 0; i < sorted.length; i++) {
		const cand = (budget - used) / (sorted.length - i);
		if (sorted[i]! > cand) return Math.max(floor, Math.floor(cand));
		used += sorted[i]!;
	}
	return null;
}

/**
 * `computeTabCap` for the tabs around an open one that may stay up to `openMin` wide: when the shared cap would cut it
 * shorter than that, it takes its width first and the others share what is left.
 */
export function computeCapAround(availableWidth: number, fixedWidth: number, itemWidths: readonly number[], open: number, openMin: number, minCap: number): number | null {
	const cap = computeTabCap(availableWidth, fixedWidth, itemWidths, minCap);
	const keep = Math.min(clean(itemWidths[open] ?? 0), openMin);
	if (cap === null || keep <= cap) return cap;
	return computeTabCap(availableWidth, clean(fixedWidth) + keep, itemWidths.filter((_, i) => i !== open), minCap) ?? cap;
}

const px = (n: number) => `${n}px`;
const isSlide = (n: Node | null) => {
	const el = n && (n.nodeType === 1 ? (n as Element) : n.parentElement);
	return !!el && typeof el.closest === "function" && !!el.closest(".slide-ind");
};

/** Sizes the strip's tabs: sets `--tab-max` on the node. Pass `paused` while a drag is on (the drop gaps would jump the widths),
 *  `openMin` where the open tab keeps up to that width (the strip's CSS must allow it too). */
export function tabFit(strip: HTMLElement, options: { paused?: boolean; openMin?: number } = {}) {
	const bar = strip.parentElement;
	const view = strip.ownerDocument?.defaultView ?? (globalThis as unknown as Window);
	let paused = !!options.paused;
	let openMin = options.openMin ?? 0;
	let disposed = false;
	let raf = 0;
	let lastApplied = "";
	let minCap = TAB_MIN_CAP_DESKTOP;
	/** Natural (unbounded) tab geometry: only invalidated when tabs/text/fonts/media change, so container resizes never toggle `--tab-max` twice. */
	let natural: { fixed: number; widths: number[]; open: number } | null = null;

	const mq = view.matchMedia?.(COMPACT_QUERY) ?? null;
	if (mq?.matches) minCap = TAB_MIN_CAP_COMPACT;

	const num = (v: string | null | undefined) => {
		const n = parseFloat(v ?? "");
		return Number.isFinite(n) ? n : 0;
	};
	const slots = () => (bar ? Array.from(bar.children).filter((c) => c.classList.contains("ctlslot")) : []);

	/** The bar's width without its padding and the controls beside the strip, in layout px (`zoom` divides the rects) */
	function available(zoom: number): number {
		if (!bar) return 0;
		const cs = view.getComputedStyle(bar);
		let w = bar.clientWidth - num(cs.paddingLeft) - num(cs.paddingRight);
		for (const slot of slots()) {
			const s = view.getComputedStyle(slot);
			if (s.display === "none") continue;
			if (slot.classList.contains("count")) {
				// flex: 1 0 auto stretches it: only its padding and its button count
				w -= num(s.paddingLeft) + num(s.paddingRight) + (slot.firstElementChild?.getBoundingClientRect().width ?? 0) / zoom;
			} else {
				w -= slot.getBoundingClientRect().width / zoom;
			}
		}
		return w;
	}

	const requestFrame = (f: () => void) => (view.requestAnimationFrame ? view.requestAnimationFrame(f) : requestAnimationFrame(f));
	const cancelFrame = (id: number) => (view.cancelAnimationFrame ? view.cancelAnimationFrame(id) : cancelAnimationFrame(id));

	function measure(recalcNatural = true) {
		if (raf) {
			cancelFrame(raf);
			raf = 0;
		}
		if (disposed || paused || !bar) return;
		// one root read per measure (never per tab): resizes keep reusing the cached natural geometry
		const zoom = cssZoom(strip.ownerDocument);
		const avail = available(zoom);
		const prevScrollLeft = strip.scrollLeft;
		let geom = recalcNatural ? null : natural;
		const touchedUnbounded = geom === null;
		if (!geom) {
			strip.style.setProperty("--tab-max", px(TAB_UNBOUNDED));
			const cs = view.getComputedStyle(strip);
			const padRight = num(cs.paddingRight);
			const origin = strip.getBoundingClientRect().left / zoom - strip.scrollLeft;
			let maxRight = -Infinity;
			const items: HTMLElement[] = [];
			for (const child of Array.from(strip.children) as HTMLElement[]) {
				if (child.classList.contains("slide-ind")) continue;
				maxRight = Math.max(maxRight, child.getBoundingClientRect().right / zoom);
				if (child.classList.contains("tab")) {
					if (!child.querySelector(".inline-rename")) items.push(child);
				} else if (child.classList.contains("gbox")) {
					for (const g of Array.from(child.querySelectorAll<HTMLElement>(".gitem"))) if (!g.querySelector(".inline-rename")) items.push(g);
				}
			}
			const totalNatural = Number.isFinite(maxRight) ? Math.max(0, maxRight - origin + padRight) : 0;
			const widths = items.map((e) => e.getBoundingClientRect().width / zoom);
			const fixed = Math.max(0, totalNatural - widths.reduce((s, w) => s + w, 0));
			geom = { fixed, widths, open: items.findIndex((e) => e.classList.contains("on")) };
			natural = geom;
		}
		const cap = computeCapAround(avail, geom.fixed, geom.widths, geom.open, openMin, minCap);
		const next = cap === null ? px(TAB_UNBOUNDED) : px(cap);
		if (touchedUnbounded || next !== lastApplied) strip.style.setProperty("--tab-max", next);
		if (next !== lastApplied) {
			lastApplied = next;
			// the strip's own size did not change, but its content did: the edge fade must look again
			strip.dispatchEvent(new Event("scroll"));
		} else if (touchedUnbounded && strip.scrollLeft !== prevScrollLeft) {
			strip.scrollLeft = prevScrollLeft;
		}
	}

	const later = () => {
		if (disposed || paused || raf) return;
		raf = requestFrame(() => {
			raf = 0;
			measure(true);
		});
	};

	const resize = typeof ResizeObserver !== "undefined" && bar ? new ResizeObserver(() => measure(false)) : null;
	if (resize && bar) {
		resize.observe(bar);
		// the count slot stretches (flex: 1 0 auto) with the strip: watch its button, not the slot
		for (const s of slots()) resize.observe(s.classList.contains("count") ? (s.firstElementChild ?? s) : s);
	}
	const mutations =
		typeof MutationObserver !== "undefined"
			? new MutationObserver((records) => {
					const real = records.some((r) => {
						if (isSlide(r.target)) return false;
						if (r.type !== "childList") return true;
						return ![...Array.from(r.addedNodes), ...Array.from(r.removedNodes)].every((n) => isSlide(n));
					});
					if (real) {
						natural = null;
						later();
					}
				})
			: null;
	mutations?.observe(strip, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["aria-selected", "aria-current"] });
	const onMedia = () => {
		minCap = mq?.matches ? TAB_MIN_CAP_COMPACT : TAB_MIN_CAP_DESKTOP;
		natural = null;
		measure(true);
	};
	mq?.addEventListener?.("change", onMedia);
	void strip.ownerDocument?.fonts?.ready.then(() => {
		if (!disposed) {
			natural = null;
			measure(true);
		}
	});
	measure(true);

	return {
		update(next: { paused?: boolean; openMin?: number } = {}) {
			const was = paused;
			const wasMin = openMin;
			paused = !!next.paused;
			openMin = next.openMin ?? 0;
			if ((was && !paused) || wasMin !== openMin) {
				natural = null;
				measure(true);
			}
		},
		destroy() {
			disposed = true;
			if (raf) cancelFrame(raf);
			raf = 0;
			resize?.disconnect();
			mutations?.disconnect();
			mq?.removeEventListener?.("change", onMedia);
			strip.style.removeProperty("--tab-max");
		},
	};
}
