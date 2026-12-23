/**
 * Where a composer popup opens. The slash menu, the schedule sheet, the send menu and the attach menu all hang off the
 * composer box; when the input has grown tall they must leave from the place they belong to (the caret, the toolbar)
 * and may cover the text, instead of climbing above the whole box and being cut off by the pane.
 */

export type PopupSide = "above" | "below";

export interface PopupSpot {
	side: PopupSide;
	/** CSS offset from the box's padding box, when the popup opens above it. */
	bottom?: number;
	/** CSS offset from the box's padding box, when the popup opens below its anchor. */
	top?: number;
	maxHeight: number;
}

export interface PopupQuery {
	/** Box edges and anchor edges, in layout px (see `composerPopup` for the conversion). */
	boxTop: number;
	boxBottom: number;
	anchorTop: number;
	anchorBottom: number;
	/** Free room above and below, in layout px. */
	clipTop: number;
	clipBottom: number;
	/** Room the popup would like above its anchor; 0 = not measured yet, asks for the most we would flip for. */
	want: number;
}

/** A one-line input keeps today's place: this close to the box's top, the box's top is the edge. */
const SNAP = 56;
/** Clear of the edge, and of whatever clips the popup. */
const GAP = 8;
/** Room a popup asks for before it would rather open below its anchor. */
const WANT_CAP = 160;
/** Below this a popup is useless: it scrolls instead. */
const MIN_HEIGHT = 96;
/** The box's 1px border; `bottom: 100% + 9px` is 8px clear of it, which is where the +7 offsets come from. */
const BORDER = 1;

/** The edge a popup hangs from: the box's top while the anchor starts one line below it, else the anchor's top. */
export function popupEdge(boxTop: number, anchorTop: number): number {
	return anchorTop - boxTop <= SNAP ? boxTop : anchorTop;
}

/** Place a popup in layout px, with offsets relative to the box's padding box (its `position: absolute` origin). */
export function placePopup({ boxTop, boxBottom, anchorTop, anchorBottom, clipTop, clipBottom, want }: PopupQuery): PopupSpot {
	const edge = popupEdge(boxTop, anchorTop);
	const above = edge - GAP - (clipTop + GAP);
	const below = clipBottom - GAP - (anchorBottom + GAP);
	const need = Math.min(want || WANT_CAP, WANT_CAP);
	if (above < need && below > above) {
		return { side: "below", top: anchorBottom + GAP - boxTop - BORDER, maxHeight: Math.max(MIN_HEIGHT, below) };
	}
	return { side: "above", bottom: boxBottom - edge + GAP - BORDER, maxHeight: Math.max(MIN_HEIGHT, above) };
}

export interface PopupRect {
	top: number;
	bottom: number;
	left: number;
	right: number;
}

const rectOf = (el: Element): PopupRect => {
	const r = el.getBoundingClientRect();
	return { top: r.top, bottom: r.bottom, left: r.left, right: r.right };
};

/** The line the caret is on, clamped to the editor's visible box; null when the selection is elsewhere. */
export function caretRect(editor: HTMLElement): PopupRect | null {
	const sel = typeof window === "undefined" ? null : window.getSelection?.();
	if (!sel || !sel.rangeCount) return null;
	const range = sel.getRangeAt(0);
	if (!editor.contains(range.startContainer) || !editor.contains(range.endContainer)) return null;
	const line = range.collapsed ? caretLine(range) : lineRect(range);
	if (!line) return null;
	const box = editor.getBoundingClientRect();
	const top = Math.min(Math.max(line.top, box.top), box.bottom);
	const bottom = Math.min(Math.max(line.bottom, top), box.bottom);
	return { top, bottom, left: line.left, right: line.right };
}

function lineRect(range: Range): PopupRect | null {
	const first = range.getClientRects()[0];
	if (first?.height) return first;
	const box = range.getBoundingClientRect();
	return box.height ? box : null;
}

/** A collapsed range has no box of its own: read the character beside the caret, else the element it sits in. */
function caretLine(range: Range): PopupRect | null {
	const own = range.getClientRects()[0];
	if (own?.height) return own;
	const node = range.startContainer;
	if (node.nodeType === 3) {
		const len = (node as Text).length;
		const at = range.startOffset;
		const near = charRect(node, at, Math.min(at + 1, len)) ?? charRect(node, Math.max(at - 1, 0), at);
		if (near) return near;
	}
	const el = node.nodeType === 1 ? (node as Element) : node.parentElement;
	if (!el) return null;
	const box = el.getBoundingClientRect();
	if (box.height) return { top: box.top, bottom: box.bottom, left: box.left, right: box.right };
	const child = el.getClientRects()[0];
	return child?.height ? child : null;
}

function charRect(node: Node, from: number, to: number): PopupRect | null {
	if (from < 0 || to <= from) return null;
	const probe = node.ownerDocument?.createRange();
	if (!probe) return null;
	probe.setStart(node, from);
	probe.setEnd(node, to);
	const r = probe.getClientRects()[0];
	return r?.height ? r : null;
}

export interface ComposerPopupOptions {
	/** "caret": the line the caret is on; "bar": the composer's toolbar (its bottom row when there is none). */
	anchor: "caret" | "bar";
	/** Room the popup would like, in layout px; 0 asks for the node's own scroll height. */
	want: number;
}

/**
 * Svelte action: hangs the node from the place it belongs to inside the composer box and caps it to the room there.
 * Positions are published as CSS px in the box's own (scaled) layout, so a UI zoom needs no extra step.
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
		const clip = clipBounds(box);
		const spot = placePopup({
			boxTop: r.top / scale,
			boxBottom: r.bottom / scale,
			anchorTop: anchor.top / scale,
			anchorBottom: anchor.bottom / scale,
			clipTop: clip.top / scale,
			clipBottom: clip.bottom / scale,
			want: opts.want,
		});
		node.style.setProperty("--popup-room", `${Math.round(spot.maxHeight)}px`);
		// each popup keeps its own cap (e.g. the slash menu's 40dvh) through --popup-cap
		node.style.maxHeight = "min(var(--popup-room, 100vh), var(--popup-cap, 100vh))";
		node.style.bottom = spot.side === "above" ? `${Math.round(spot.bottom ?? 0)}px` : "auto";
		node.style.top = spot.side === "below" ? `${Math.round(spot.top ?? 0)}px` : "auto";
	}

	function anchorRect(box: HTMLElement, r: DOMRect, scale: number): PopupRect {
		if (opts.anchor === "caret") {
			const editor = box.querySelector<HTMLElement>("[data-composer]");
			const caret = editor ? caretRect(editor) : null;
			if (caret) return caret;
			if (editor) return rectOf(editor);
		}
		const bar = box.querySelector<HTMLElement>('[data-part="composer.bar"]');
		if (bar) return rectOf(bar);
		// no toolbar to hang from: the box's bottom row, as tall as one
		return { top: r.bottom - 40 * scale, bottom: r.bottom, left: r.left, right: r.right };
	}

	function start() {
		const box = node.offsetParent as HTMLElement | null;
		const seen = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(queue);
		if (box) {
			seen?.observe(box);
			const pane = box.parentElement?.parentElement;
			if (pane) seen?.observe(pane);
		}
		const editor = box?.querySelector<HTMLElement>("[data-composer]");
		editor?.addEventListener("scroll", queue, { passive: true });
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
			editor?.removeEventListener("scroll", queue);
			document.removeEventListener("selectionchange", onSelect);
			removeEventListener("resize", queue);
			vv?.removeEventListener("resize", queue);
			vv?.removeEventListener("scroll", queue);
		};
	}

	/** The free room the popup may use: under the page's own bars and inside whatever clips the pane and the screen. */
	function clipBounds(box: HTMLElement): { top: number; bottom: number } {
		const r = box.getBoundingClientRect();
		// the page header and tab strip lie over the pane, so clear them as well as whatever clips the pane
		let top = 0;
		for (const bar of document.querySelectorAll('[data-part="header"], [data-part="tabbar"]')) {
			const b = bar.getBoundingClientRect();
			if (b.height && b.bottom <= r.top && b.left < r.right && b.right > r.left) top = Math.max(top, b.bottom);
		}
		const vv = window.visualViewport;
		let bottom = vv ? vv.offsetTop + vv.height : window.innerHeight;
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
