/**
 * A single selection marker that slides to the active item (Tabs, `useSlidingIndicator`).
 *
 *   <nav use:slidingIndicator={{ selector: ".item.active" }}>
 *
 * The action prepends one absolutely positioned `.slide-ind` to the container and keeps it on top of the
 * element matching `selector`. Only a change of target slides it; the same target moving (a group opens
 * above it, the sidebar resizes, fonts load) is placed immediately, exactly like that. While a target
 * exists the container carries `data-indicator-ready`, so the active item can drop its own background.
 * Easing and duration are CSS (`.slide-ind` in app.css), which also covers reduced motion and theme flips.
 */

import { schedule as scheduleFrame, unschedule as unscheduleFrame } from "./frame";

export type Box = { x: number; y: number; width: number; height: number };
type Rect = { left: number; top: number; width: number; height: number };
type ContainerRect = Rect & {
	scrollLeft: number;
	scrollTop: number;
	clientLeft: number;
	clientTop: number;
	/** Ancestor transforms (a dialog scaling in): screen px per layout px. */
	scaleX?: number;
	scaleY?: number;
};

/**
 * Position of `selected` inside the container's scrollable content box, or null when it cannot be measured.
 * Screen rects are divided by the ancestor scale so the result is in layout pixels, which is what the marker
 * (a child of the same transformed tree) is positioned in. Without this a marker mounted while its dialog is
 * still scaling in would be placed at .94 of the right spot and stay there.
 */
export function indicatorBox(container: ContainerRect, selected: Rect | undefined): Box | null {
	if (!selected || !container.width || !container.height || !selected.width || !selected.height) return null;
	const sx = container.scaleX || 1, sy = container.scaleY || 1;
	return {
		x: (selected.left - container.left) / sx + container.scrollLeft - container.clientLeft,
		y: (selected.top - container.top) / sy + container.scrollTop - container.clientTop,
		width: selected.width / sx,
		height: selected.height / sy,
	};
}

/** Intersect `target` with any clipping ancestor rects inside the container (`overflow: hidden | clip`), returning null once fully clipped. */
export function clipToRect(target: Rect, clips: readonly { rect: Rect; x: boolean; y: boolean }[]): Rect | null {
	let left = target.left;
	let top = target.top;
	let right = target.left + target.width;
	let bottom = target.top + target.height;
	for (const c of clips) {
		if (c.x) {
			left = Math.max(left, c.rect.left);
			right = Math.min(right, c.rect.left + c.rect.width);
		}
		if (c.y) {
			top = Math.max(top, c.rect.top);
			bottom = Math.min(bottom, c.rect.top + c.rect.height);
		}
		if (right <= left || bottom <= top) return null;
	}
	return { left, top, width: right - left, height: bottom - top };
}

/** A bar along the bottom edge of `box` (underline tabs). */
export const edgeBox = (box: Box, thickness: number): Box => ({ x: box.x, y: box.y + box.height - thickness, width: box.width, height: thickness });

/**
 * Slide only when the selection moved to a different element that sat beside the old one; everything else snaps.
 * `previousShown`: the old target is still in the container. When the whole list was replaced (another server's tabs),
 * there is nothing to slide from: gliding in from a spot that no longer exists read as the whole strip wobbling.
 */
export const shouldSlide = (previous: unknown, next: unknown, previousShown = true) => previous != null && previous !== next && previousShown;

/**
 * fill: sits under the item (sidebar rows, segmented controls) · ring: fill + hairline (rail)
 * outline / accent: transparent ring drawn over the item (cards, chips) · level: reasoning colour
 * underline: bottom bar for tabs, tinted by --ind-color.
 */
export type Variant = "fill" | "ring" | "outline" | "accent" | "level" | "underline";
export type SlidingOptions = {
	selector: string;
	/** Keep the active tab visible on selection or resize without scrolling any parent or stealing focus. */
	revealX?: boolean | number; // number: reserve that much room inside a faded edge
	variant?: Variant;
	radius?: string;
	/** `bottom`: collapse the marker to a bar of `thickness` px on the item's bottom edge. */
	edge?: "bottom";
	thickness?: number;
	/** Attributes copied from the selected item to the marker, so it can pick up e.g. data-level colours. */
	mirror?: string[];
};

export function slidingIndicator(container: HTMLElement, options: SlidingOptions) {
	const view = container.ownerDocument.defaultView;
	if (!view) return {};
	let { selector, revealX } = options;
	let lastWidth = 0;
	const { mirror = [], edge, thickness = 2 } = options;

	const el = container.ownerDocument.createElement("span");
	el.className = "slide-ind";
	el.setAttribute("aria-hidden", "true");
	el.style.display = "none";
	if (options.radius) el.style.borderRadius = options.radius;
	if (options.variant) el.dataset.variant = options.variant;
	container.prepend(el);

	let last: HTMLElement | null = null;
	let lastBox: Box | null = null;
	/** A slide is in flight: re-measuring the same target must retarget it, not cut it short. */
	let sliding = false;
	/** The previous target this slide started from: if it leaves the container mid-slide, snap instead of gliding from empty space. */
	let slideFrom: HTMLElement | null = null;
	let slideTimer: ReturnType<typeof setTimeout> | undefined;
	let frame = 0;
	let restoreFrame = 0;
	let snapped = false;
	let disposed = false;
	const observed = new Set<Element>();
	let childrenDirty = true;
	let cachedClipTarget: HTMLElement | null = null;
	let cachedClippers: { node: HTMLElement; x: boolean; y: boolean }[] = [];

	const resize = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(() => schedule());

	function clippingAncestors(selected: HTMLElement | null): { node: HTMLElement; rect: Rect; x: boolean; y: boolean }[] {
		if (!selected) {
			cachedClipTarget = null;
			cachedClippers = [];
			return [];
		}
		if (selected !== cachedClipTarget || childrenDirty) {
			cachedClipTarget = selected;
			const found: { node: HTMLElement; x: boolean; y: boolean }[] = [];
			let cur = selected.parentElement;
			while (cur && cur !== container) {
				const cs = view!.getComputedStyle(cur);
				const x = cs.overflowX === "hidden" || cs.overflowX === "clip";
				const y = cs.overflowY === "hidden" || cs.overflowY === "clip";
				if (x || y) found.push({ node: cur, x, y });
				cur = cur.parentElement;
			}
			cachedClippers = found;
		}
		return cachedClippers.map((c) => ({ node: c.node, rect: c.node.getBoundingClientRect(), x: c.x, y: c.y }));
	}

	function observeChildren(selected: HTMLElement | null, clippers: readonly { node: HTMLElement }[]) {
		if (!childrenDirty && selected === last) return;
		childrenDirty = false;
		const next = new Set<Element>([container, ...Array.from(container.children).filter((c) => c !== el)]);
		if (selected) next.add(selected);
		for (const c of clippers) next.add(c.node);
		for (const old of observed)
			if (!next.has(old)) {
				resize?.unobserve(old);
				observed.delete(old);
			}
		for (const add of next)
			if (!observed.has(add)) {
				resize?.observe(add);
				observed.add(add);
			}
	}

	const endSlide = () => {
		sliding = false;
		slideFrom = null;
		clearTimeout(slideTimer);
	};
	el.addEventListener("transitionend", (e) => {
		if (e.target === el && e.propertyName === "transform") endSlide();
	});

	function hide() {
		endSlide();
		last = null;
		lastBox = null;
		el.style.display = "none";
		container.removeAttribute("data-indicator-ready");
	}

	function readMeasure(): (() => void) | void {
		if (disposed) return;
		const selected = container.querySelector<HTMLElement>(selector);
		const clippers = selected && container.isConnected ? clippingAncestors(selected) : [];
		observeChildren(selected, clippers);
		const cr = container.getBoundingClientRect();
		const clipped = selected && container.isConnected ? clipToRect(selected.getBoundingClientRect(), clippers) : null;
		const full = clipped ? indicatorBox(
			{
				left: cr.left,
				top: cr.top,
				width: cr.width,
				height: cr.height,
				scrollLeft: container.scrollLeft,
				scrollTop: container.scrollTop,
				clientLeft: container.clientLeft,
				clientTop: container.clientTop,
				scaleX: container.offsetWidth ? cr.width / container.offsetWidth : 1,
				scaleY: container.offsetHeight ? cr.height / container.offsetHeight : 1,
			},
			clipped,
		) : null;
		if (!selected || !full) return () => !disposed && hide();
		const box = edge === "bottom" ? edgeBox(full, thickness) : full;
		const mirrored = mirror.map((name) => [name, selected.getAttribute(name)] as const);

		// Same target, same place: nothing to do, unless the tab we are sliding from was just removed.
		const originGone = sliding && !!slideFrom && (!slideFrom.isConnected || !container.contains(slideFrom));
		const unchanged = last === selected && lastBox && lastBox.x === box.x && lastBox.y === box.y && lastBox.width === box.width && lastBox.height === box.height;
		const width = revealX ? container.clientWidth : 0;
		// Move only on a new selection or layout. A manual scroll away from the selection must stick.
		const reveal = width > 0 && (width !== lastWidth || !unchanged) && container.scrollWidth > width + 1;
		const pad = typeof revealX === "number" ? Math.max(0, Math.min(revealX, (width - box.width) / 2)) : 0;
		const left = reveal ? Math.min(box.x - pad, Math.max(container.scrollLeft, box.x + box.width + pad - width)) : null;
		if (width === lastWidth && unchanged && !originGone && el.style.display !== "none" && mirrored.every(([n, v]) => el.getAttribute(n) === v)) return;

		const newTarget = shouldSlide(last, selected, !!last && last.isConnected && container.contains(last)) && el.style.display !== "none";
		// A moved-but-same target snaps (reflow), unless it is mid-slide from a still-present origin, where it keeps gliding.
		const slide = newTarget || (sliding && !originGone && last === selected);

		return () => {
			if (disposed) return;
			lastWidth = width;
			if (left !== null && Math.abs(container.scrollLeft - left) > 0.5) container.scrollLeft = left;
			for (const [name, v] of mirrored) {
				if (v == null) el.removeAttribute(name);
				else if (el.getAttribute(name) !== v) el.setAttribute(name, v);
			}
			if (newTarget) {
				slideFrom = last;
				sliding = true;
				clearTimeout(slideTimer);
				slideTimer = setTimeout(endSlide, 1000); // transitionend does not fire when motion is reduced
			} else if (!slide && sliding) {
				endSlide();
			}
			if (!slide) {
				if (!snapped) {
					el.style.transition = "none";
					snapped = true;
				}
				if (restoreFrame) view!.cancelAnimationFrame(restoreFrame);
				restoreFrame = view!.requestAnimationFrame(() => {
					restoreFrame = 0;
					if (!disposed && snapped) {
						el.style.transition = "";
						snapped = false;
					}
				});
			} else if (snapped) {
				if (restoreFrame) {
					view!.cancelAnimationFrame(restoreFrame);
					restoreFrame = 0;
				}
				// Commit the snapped starting point once before starting a glide to the new target.
				void el.offsetWidth;
				el.style.transition = "";
				snapped = false;
			}
			el.style.display = "";
			el.style.width = `${box.width}px`;
			el.style.height = `${box.height}px`;
			el.style.transform = `translate(${box.x}px, ${box.y}px)`;
			container.setAttribute("data-indicator-ready", "");
			last = selected;
			lastBox = box;
		};
	}

	function measure() {
		readMeasure()?.();
	}

	const useSharedFrame = typeof window !== "undefined" && view === window;
	function schedule() {
		if (disposed) return;
		if (useSharedFrame) {
			scheduleFrame(el, readMeasure);
			return;
		}
		if (frame) return;
		frame = view!.requestAnimationFrame(() => {
			frame = 0;
			measure();
		});
	}

	const mutations = new MutationObserver((records) => {
		// our own style writes are not interesting; everything else may move the target
		if (records.every((r) => r.target === el || (r.type === "childList" && [...r.addedNodes, ...r.removedNodes].every((n) => n === el)))) return;
		childrenDirty = true;
		schedule();
	});
	mutations.observe(container, { subtree: true, childList: true, attributes: true, attributeFilter: ["class", "aria-current", "aria-selected", "aria-checked", "aria-pressed", "data-state", "hidden"] });
	view.addEventListener("resize", schedule);
	// a scroll box inside the container (a group's chips in the tab strip) moves the target without moving the marker
	const innerScroll = (e: Event) => e.target !== container && schedule();
	container.addEventListener("scroll", innerScroll, { capture: true, passive: true });
	void container.ownerDocument.fonts?.ready.then(schedule);

	measure(); // first placement before paint
	schedule(); // and once more after children/styles have settled

	return {
		update(next: SlidingOptions) {
			if (next.selector !== selector || next.revealX !== revealX) {
				selector = next.selector;
				revealX = next.revealX;
				endSlide();
				last = null;
				lastBox = null;
				schedule();
			}
		},
		destroy() {
			disposed = true;
			endSlide();
			unscheduleFrame(el);
			view.cancelAnimationFrame(frame);
			view.cancelAnimationFrame(restoreFrame);
			resize?.disconnect();
			mutations.disconnect();
			view.removeEventListener("resize", schedule);
			container.removeEventListener("scroll", innerScroll, { capture: true });
			el.remove();
			container.removeAttribute("data-indicator-ready");
		},
	};
}
