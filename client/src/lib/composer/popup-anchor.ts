/**
 * Where a composer popup opens. The slash menu, the schedule sheet, the send menu and the attach menu all hang off the
 * composer box; when the input has grown tall they must leave from the place they belong to (the caret, the toolbar)
 * and may cover the text, instead of climbing above the whole box and being cut off by the pane.
 */

import { caretLineRect } from "./editor-dom";

export type PopupSide = "above" | "below";

export interface PopupSpot {
	side: PopupSide;
	/** CSS offset from the box's padding box (the popup's `position: absolute` origin), when the popup opens above it. */
	bottom?: number;
	/** That same offset, when the popup opens below its anchor. */
	top?: number;
	/** Room the popup may use: the free space, never offered under `MIN_HEIGHT` (it scrolls there). */
	maxHeight: number;
}

export interface PopupQuery {
	/** Box and anchor edges, in layout px (see `composerPopup` for the conversion from measured CSS px). */
	boxTop: number;
	boxBottom: number;
	anchorTop: number;
	anchorBottom: number;
	/** Free room above and below the box, in layout px. */
	clipTop: number;
	clipBottom: number;
	/** What the anchor is: the caret's line, or the toolbar row (its buttons too). */
	anchor: keyof typeof SNAP;
	/** Room the popup would like above its anchor; 0 = not measured yet, asks for the most we would flip for. */
	want: number;
}

/**
 * An input that has not really grown keeps its popups above the whole box: with the anchor this close to the box's top,
 * the box's top is the edge. The caret's first two lines start at most 37px down. The toolbar row needs more: it sits at
 * 69px (its buttons at 73) under the new-chat screen's 68px minimum, and at 85 or more from three 24px lines on.
 */
const SNAP = { caret: 56, bar: 76 } as const;
/** Clear of the edge, and of whatever clips the popup. */
const GAP = 8;
/** Room a popup asks for before it would rather open below its anchor. */
const WANT_CAP = 160;
/** Below this a popup is useless: it scrolls instead. */
const MIN_HEIGHT = 96;
/** The box's 1px border; `bottom: 100% + 9px` is 8px clear of it, which is where the +7 offsets come from. */
const BORDER = 1;

/** The edge a popup hangs from: the box's top while the anchor starts close under it (`SNAP`), else the anchor's top. All in layout px. */
export function popupEdge(boxTop: number, anchorTop: number, anchor: keyof typeof SNAP): number {
	return anchorTop - boxTop <= SNAP[anchor] ? boxTop : anchorTop;
}

/** Place a popup in layout px, with offsets relative to the box's padding box (its `position: absolute` origin). */
export function placePopup({ boxTop, boxBottom, anchorTop, anchorBottom, clipTop, clipBottom, anchor, want }: PopupQuery): PopupSpot {
	const edge = popupEdge(boxTop, anchorTop, anchor);
	const above = Math.floor(edge) - GAP - (clipTop + GAP);
	const below = clipBottom - GAP - (Math.ceil(anchorBottom) + GAP);
	if (above < Math.min(want || WANT_CAP, WANT_CAP) && below > above) {
		// The floor is a minimum the popup may keep and then scroll in; `below` is the room it actually has.
		return { side: "below", top: Math.ceil(anchorBottom) + GAP - boxTop - BORDER, maxHeight: Math.max(MIN_HEIGHT, below) };
	}
	return { side: "above", bottom: boxBottom - Math.floor(edge) + GAP - BORDER, maxHeight: Math.max(MIN_HEIGHT, above) };
}

/** The vertical edges a popup hangs from. */
interface PopupEdge {
	top: number;
	bottom: number;
}

const edgeOf = (el: Element): PopupEdge => {
	const r = el.getBoundingClientRect();
	return { top: r.top, bottom: r.bottom };
};

/** The line the caret is on, clamped to the editor's visible box; null when the selection is elsewhere. */
export function caretRect(editor: HTMLElement): PopupEdge | null {
	const line = caretLineRect(editor);
	if (!line) return null;
	const box = editor.getBoundingClientRect();
	const top = Math.min(Math.max(line.top, box.top), box.bottom);
	return { top, bottom: Math.min(Math.max(line.bottom, top), box.bottom) };
}

export interface ComposerPopupOptions {
	/** "caret": the line the caret is on; "bar": the composer's toolbar (its bottom row when there is none). */
	anchor: "caret" | "bar";
	/** Room the popup would like, in layout px; 0 asks for the node's own content height. */
	want: number;
}

/**
 * Svelte action: hangs the node from the place it belongs to inside the composer box and caps it to the room there.
 * Measured rects are divided by the UI zoom (`scale`) to reach the box's layout px, which is what a `position: absolute`
 * offset inside it means; a UI zoom scales the result back to where it belongs. Each popup keeps its own cap through
 * `--popup-cap`, and the room it may use comes through `--popup-room`.
 */
export function composerPopup(node: HTMLElement, options: ComposerPopupOptions) {
	let opts = options;
	let frame = 0;
	let stop = () => {};

	const queue = () => {
		if (!frame) frame = requestAnimationFrame(place);
	};

	function place() {
		frame = 0;
		const box = node.offsetParent as HTMLElement | null;
		if (!box) return;
		const r = box.getBoundingClientRect();
		const scale = box.offsetWidth ? r.width / box.offsetWidth : 1;
		if (!scale || !Number.isFinite(scale)) return;
		const anchor = anchorRect(box, r, scale);
		const clip = clipBounds(box, scale);
		const spot = placePopup({
			boxTop: r.top / scale,
			boxBottom: r.bottom / scale,
			anchorTop: anchor.top / scale,
			anchorBottom: anchor.bottom / scale,
			clipTop: clip.top / scale,
			clipBottom: clip.bottom / scale,
			anchor: opts.anchor,
			// an unmeasured popup asks for its own content height, which is in the box's layout px like `offsetWidth`
			want: opts.want || node.scrollHeight,
		});
		// Snap the absolute edge, not the offset: the box itself can start on a half pixel.
		// Offsets stay in the box's layout px: a UI zoom scales them with the popup, as it does the box.
		const room = `${Math.round(spot.maxHeight)}px`;
		const bottom = spot.side === "above" ? `${spot.bottom ?? 0}px` : "auto";
		const top = spot.side === "below" ? `${spot.top ?? 0}px` : "auto";
		// Written only when they change: our own resize must not feed the observer that scheduled this pass.
		if (node.style.getPropertyValue("--popup-room") !== room) node.style.setProperty("--popup-room", room);
		// each popup keeps its own cap (e.g. the slash menu's 40dvh) through --popup-cap
		const cap = "min(var(--popup-room, 100vh), var(--popup-cap, 100vh))";
		if (node.style.maxHeight !== cap) node.style.maxHeight = cap;
		if (node.style.bottom !== bottom) node.style.bottom = bottom;
		if (node.style.top !== top) node.style.top = top;
	}

	function anchorRect(box: HTMLElement, r: DOMRect, scale: number): PopupEdge {
		if (opts.anchor === "caret") {
			const editor = box.querySelector<HTMLElement>("[data-composer]");
			const caret = editor ? caretRect(editor) : null;
			if (caret) return caret;
			if (editor) return edgeOf(editor);
		}
		const bar = box.querySelector<HTMLElement>('[data-part="composer.bar"]');
		if (bar) return edgeOf(bar);
		// no toolbar to hang from: the box's bottom row, as tall as one
		return { top: r.bottom - 40 * scale, bottom: r.bottom };
	}

	function start() {
		const box = node.offsetParent as HTMLElement | null;
		const seen = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(queue);
		seen?.observe(node); // the content height `want: 0` reads, and its own capped size
		if (box) {
			seen?.observe(box);
			const editor = box.querySelector<HTMLElement>("[data-composer]");
			editor?.addEventListener("scroll", queue, { passive: true });
			if (editor) seen?.observe(editor); // the caret's own line moves when the input grows
			const pane = box.parentElement?.parentElement;
			if (pane) seen?.observe(pane);
		}
		const onSelect = () => {
			if (opts.anchor === "caret") queue();
		};
		document.addEventListener("selectionchange", onSelect);
		addEventListener("resize", queue);
		const vv = window.visualViewport;
		vv?.addEventListener("resize", queue);
		vv?.addEventListener("scroll", queue);
		stop = () => {
			seen?.disconnect();
			box?.querySelector<HTMLElement>("[data-composer]")?.removeEventListener("scroll", queue);
			document.removeEventListener("selectionchange", onSelect);
			removeEventListener("resize", queue);
			vv?.removeEventListener("resize", queue);
			vv?.removeEventListener("scroll", queue);
		};
	}

	/** The free room the popup may use: under the page's own bars and inside whatever clips the pane and the screen. */
	function clipBounds(box: HTMLElement, scale: number): { top: number; bottom: number } {
		const r = box.getBoundingClientRect();
		// the page header and tab strip lie over the pane, so clear them as well as whatever clips the pane
		let top = 0;
		for (const bar of document.querySelectorAll('[data-part="header"], [data-part="tabbar"]')) {
			const b = bar.getBoundingClientRect();
			if (b.height && b.bottom <= r.top && b.left < r.right && b.right > r.left) top = Math.max(top, b.bottom);
		}
		const vv = window.visualViewport;
		// The home indicator belongs to the viewport, not to each nested clipping pane.
		const inset = Number.parseFloat(getComputedStyle(box).getPropertyValue("--sab")) || 0;
		let bottom = (vv ? vv.offsetTop + vv.height : window.innerHeight) - inset * scale;
		for (let el = box.parentElement; el; el = el.parentElement) {
			if (getComputedStyle(el).overflowY === "visible") continue;
			const b = el.getBoundingClientRect();
			top = Math.max(top, b.top);
			bottom = Math.min(bottom, b.bottom);
		}
		if (vv) top = Math.max(top, vv.offsetTop);
		return { top, bottom };
	}

	place(); // before the first paint, so nothing jumps
	start();

	return {
		update(next: ComposerPopupOptions) {
			opts = next;
			queue();
		},
		destroy() {
			if (frame) cancelAnimationFrame(frame);
			stop();
		},
	};
}
