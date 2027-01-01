/**
 * Zoom and pan for pictures and videos: pure math (`clampZoomPan`, `zoomAtPoint`, `panBy`, `pinchStep`,
 * `wheelZoomFactor`, `isTrackpadPan`) shared by the Lightbox, and `attachInlineMediaZoom`, a DOM controller for the
 * players and previews drawn inline (video player, file previews).
 *
 * Coordinates are relative to the centre of the host (the clipping box); the target is scaled around its own centre.
 */

import { released } from "./pointer";

export const MEDIA_ZOOM_MIN = 1;
export const MEDIA_ZOOM_MAX = 8;
/** At or below this the picture counts as fit-size and snaps back to the centre. */
const SNAP = 1.001;

export interface ZoomState {
	scale: number;
	x: number;
	y: number;
}

export interface ZoomBounds {
	/** the target's size at 1x */
	contentW: number;
	contentH: number;
	/** the clipping box */
	viewW: number;
	viewH: number;
}

export interface Point {
	x: number;
	y: number;
}

const FIT: ZoomState = { scale: 1, x: 0, y: 0 };
const num = (n: number, fallback = 0) => (Number.isFinite(n) ? n : fallback);
const size = (n: number) => (Number.isFinite(n) && n > 0 ? n : 0);

/** The furthest the picture may be moved from the centre on each axis at `scale`. */
function maxPan(scale: number, content: number, view: number): number {
	return Math.max(0, (size(content) * scale - size(view)) / 2);
}

/** Keep the scale within [1, 8], snap near 1x to the centre, and (with bounds) keep the picture covering the view. */
export function clampZoomPan(state: ZoomState, bounds?: ZoomBounds): ZoomState {
	const raw = num(state.scale, 1);
	const scale = Math.min(MEDIA_ZOOM_MAX, Math.max(MEDIA_ZOOM_MIN, raw));
	if (scale <= SNAP) return { ...FIT };
	let x = num(state.x);
	let y = num(state.y);
	if (bounds) {
		const mx = maxPan(scale, bounds.contentW, bounds.viewW);
		const my = maxPan(scale, bounds.contentH, bounds.viewH);
		x = Math.min(mx, Math.max(-mx, x));
		y = Math.min(my, Math.max(-my, y));
	}
	return { scale, x, y };
}

/** Change the scale while the point (cx, cy) stays under the cursor. */
export function zoomAtPoint(state: ZoomState, nextScale: number, cx: number, cy: number, bounds?: ZoomBounds): ZoomState {
	const cur = clampZoomPan(state);
	const next = Math.min(MEDIA_ZOOM_MAX, Math.max(MEDIA_ZOOM_MIN, num(nextScale, cur.scale)));
	const k = next / cur.scale;
	const px = num(cx);
	const py = num(cy);
	return clampZoomPan({ scale: next, x: px - (px - cur.x) * k, y: py - (py - cur.y) * k }, bounds);
}

/** Move the picture by (dx, dy). Fit size stays put. */
export function panBy(state: ZoomState, dx: number, dy: number, bounds?: ZoomBounds): ZoomState {
	const cur = clampZoomPan(state);
	if (cur.scale <= SNAP) return cur;
	return clampZoomPan({ scale: cur.scale, x: cur.x + num(dx), y: cur.y + num(dy) }, bounds);
}

/**
 * One step of a two-finger gesture: scale by the change of distance and move with the midpoint, so the point that was
 * under the fingers stays under them. A zero or bad previous distance only pans.
 */
export function pinchStep(state: ZoomState, prevMid: Point, nextMid: Point, dPrev: number, dNext: number, bounds?: ZoomBounds): ZoomState {
	const cur = clampZoomPan(state);
	const ratio = dPrev > 0 && Number.isFinite(dPrev) && Number.isFinite(dNext) && dNext >= 0 ? dNext / dPrev : 1;
	const next = Math.min(MEDIA_ZOOM_MAX, Math.max(MEDIA_ZOOM_MIN, cur.scale * ratio));
	const k = next / cur.scale;
	const px = num(prevMid.x);
	const py = num(prevMid.y);
	return clampZoomPan({ scale: next, x: num(nextMid.x) - (px - cur.x) * k, y: num(nextMid.y) - (py - cur.y) * k }, bounds);
}

/** A wheel notch of a mouse is ~100px; a trackpad pinch (ctrl+wheel) sends small deltas. */
const PINCH_MAX_DELTA = 40;
/** The most a single wheel event may zoom: ±120px of delta. */
const WHEEL_CAP = 120;

/**
 * The zoom factor of one wheel event: trackpad pinch (ctrl + small delta) is steep, mouse ctrl/meta+wheel gentle and
 * capped per event, plain wheel gentlest. `deltaY` is in pixels.
 */
export function wheelZoomFactor(e: { deltaY: number; ctrlKey?: boolean; metaKey?: boolean }): number {
	const dy = num(e.deltaY);
	const abs = Math.abs(dy);
	let rate = 0.0022;
	if (e.ctrlKey && abs < PINCH_MAX_DELTA) rate = 0.01;
	else if (e.ctrlKey || e.metaKey) rate = 0.0028;
	const capped = Math.max(-WHEEL_CAP, Math.min(WHEEL_CAP, dy));
	return Math.exp(-capped * rate);
}

/** Two-finger trackpad scroll (no ctrl, horizontal or small vertical delta): pans a zoomed picture instead of zooming. */
export function isTrackpadPan(e: { deltaX: number; deltaY: number; deltaMode?: number; ctrlKey?: boolean }): boolean {
	if (e.ctrlKey) return false;
	// a Firefox notch is 3 lines, not 3 pixels
	const { dx, dy } = wheelPixels(e);
	return dx !== 0 || Math.abs(dy) < PINCH_MAX_DELTA;
}

/** Wheel deltas in pixels (lines and pages converted). */
export function wheelPixels(e: { deltaX: number; deltaY: number; deltaMode?: number }): { dx: number; dy: number } {
	const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
	return { dx: num(e.deltaX) * unit, dy: num(e.deltaY) * unit };
}

// ── DOM controller

export interface InlineMediaZoomOptions {
	/** the clipping box that receives the gestures */
	host: HTMLElement;
	/** Optional larger hit area, e.g. the margins of a dedicated video preview. */
	gestureHost?: HTMLElement;
	/** what is scaled and moved (the <video> or <img>) */
	target: HTMLElement;
	/** presses inside this selector belong to controls: no pan or pinch starts there. Default: the video player's controls. */
	ignoreTarget?: string;
	/** true while a plain wheel (no ctrl/meta) zooms too, e.g. in the standalone full screen where nothing scrolls */
	plainWheel?: () => boolean;
	/** target and view sizes; default: layout sizes of `target` and `host` */
	bounds?: () => ZoomBounds;
	onChange?: (state: ZoomState) => void;
}

export interface InlineMediaZoom {
	state: () => ZoomState;
	reset: () => void;
	/** zoom by a factor around the centre (buttons, keys) */
	zoomBy: (factor: number) => void;
	dispose: () => void;
}

export const DEFAULT_ZOOM_IGNORE = ".wd-video-bar, .wd-video-top, .wd-video-zoom, .pic-zoom, button, input";
/** Movement under this is still a tap. */
const PAN_SLOP = 4;

export function attachInlineMediaZoom(opts: InlineMediaZoomOptions): InlineMediaZoom {
	const { host, target, gestureHost = host } = opts;
	const ignore = opts.ignoreTarget ?? DEFAULT_ZOOM_IGNORE;
	let st: ZoomState = { ...FIT };
	let disposed = false;
	const pts = new Map<number, Point>();
	const captured = new Set<number>();
	let pinchDist = 0;
	let pinchMid: Point = { x: 0, y: 0 };
	let from = { x: 0, y: 0, px: 0, py: 0 };
	let engaged = false;
	/** a pan or pinch happened in this press: the click that follows is not a tap */
	let gesture = false;
	let gestureTimer: ReturnType<typeof setTimeout> | undefined;

	const isIgnored = (e: Event) => !!(e.target as Element | null)?.closest?.(ignore);
	const bounds = (): ZoomBounds =>
		opts.bounds?.() ?? {
			contentW: target.offsetWidth,
			contentH: target.offsetHeight,
			viewW: host.clientWidth,
			viewH: host.clientHeight,
		};
	const rel = (p: Point): Point => {
		const r = host.getBoundingClientRect();
		return { x: p.x - r.left - r.width / 2, y: p.y - r.top - r.height / 2 };
	};
	const mid = (): Point => {
		const [a, b] = [...pts.values()];
		return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
	};
	const dist = () => {
		const [a, b] = [...pts.values()];
		return Math.hypot(a.x - b.x, a.y - b.y);
	};

	function paint() {
		const zoomed = st.scale > 1;
		target.style.transform = zoomed ? `translate(${st.x}px, ${st.y}px) scale(${st.scale})` : "";
		host.classList.toggle("zoomed", zoomed);
		target.classList.toggle("zoomed", zoomed);
		host.classList.toggle("zoom-dragging", engaged);
		target.classList.toggle("snap", !engaged);
		// pan-x pan-y at fit size lets a finger scroll the page; zoomed, the finger moves the picture
		if (zoomed) gestureHost.style.touchAction = "none";
		else gestureHost.style.removeProperty("touch-action");
	}
	function set(next: ZoomState) {
		const before = st;
		st = next;
		paint();
		if (before.scale !== next.scale || before.x !== next.x || before.y !== next.y) opts.onChange?.(st);
	}
	const reclamp = () => {
		if (!disposed) set(clampZoomPan(st, bounds()));
	};

	function capture(id: number) {
		if (captured.has(id)) return;
		captured.add(id);
		try {
			host.setPointerCapture?.(id);
		} catch {
			/* pointer already gone */
		}
	}
	function engage() {
		gesture = true;
		engaged = true;
		paint();
	}
	function endGestureSoon() {
		clearTimeout(gestureTimer);
		// the click of this press comes right after pointerup; after that the flag must not eat a later click
		gestureTimer = setTimeout(() => (gesture = false), 0);
	}

	function onWheel(e: WheelEvent) {
		const mod = e.ctrlKey || e.metaKey;
		if (!mod) {
			if (!opts.plainWheel?.() || isIgnored(e)) return;
		}
		const { dx, dy } = wheelPixels(e);
		// Two-finger trackpad scroll in plainWheel mode pans when zoomed, and stays a no-op at 1x so it never zooms accidentally.
		if (!mod && isTrackpadPan({ deltaX: dx, deltaY: dy, deltaMode: 0 })) {
			if (st.scale > 1) {
				e.preventDefault();
				e.stopPropagation();
				set(panBy(st, -dx, -dy, bounds()));
			}
			return;
		}
		e.preventDefault();
		e.stopPropagation();
		const p = rel({ x: e.clientX, y: e.clientY });
		set(zoomAtPoint(st, st.scale * wheelZoomFactor({ deltaY: dy, ctrlKey: e.ctrlKey, metaKey: e.metaKey }), p.x, p.y, bounds()));
	}

	function onDown(e: PointerEvent) {
		if (isIgnored(e)) return;
		if (e.pointerType === "mouse" && e.button !== 0) return;
		if (pts.size === 0) {
			gesture = false;
			clearTimeout(gestureTimer);
		}
		pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
		if (pts.size === 2) {
			pinchDist = dist();
			pinchMid = rel(mid());
			engage();
			for (const id of pts.keys()) capture(id);
		} else if (pts.size === 1) {
			from = { x: e.clientX, y: e.clientY, px: st.x, py: st.y };
			engaged = false;
		}
	}

	function onMove(e: PointerEvent) {
		if (!pts.has(e.pointerId)) return;
		if (released(e)) return onUp(e); // let go where no pointerup reached us: the pan must not follow the bare pointer
		pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
		if (pts.size >= 2) {
			const d = dist();
			const m = rel(mid());
			set(pinchStep(st, pinchMid, m, pinchDist, d, bounds()));
			pinchDist = d;
			pinchMid = m;
			return;
		}
		if (st.scale <= 1) return;
		const dx = e.clientX - from.x;
		const dy = e.clientY - from.y;
		if (!engaged) {
			if (Math.hypot(dx, dy) <= PAN_SLOP) return;
			capture(e.pointerId);
			engage();
		}
		set(clampZoomPan({ scale: st.scale, x: from.px + dx, y: from.py + dy }, bounds()));
	}

	function onUp(e: PointerEvent) {
		if (!pts.delete(e.pointerId)) return;
		captured.delete(e.pointerId);
		try {
			host.releasePointerCapture?.(e.pointerId);
		} catch {
			/* not captured */
		}
		if (pts.size >= 2) {
			// a third finger lifted: the two left carry on from where they are, without a jump
			pinchDist = dist();
			pinchMid = rel(mid());
		} else if (pts.size === 1) {
			// one finger of a pinch is left: carry on panning from where it is, and it is still no tap
			const [p] = [...pts.values()];
			from = { x: p.x, y: p.y, px: st.x, py: st.y };
			pinchDist = 0;
		}
		if (pts.size === 0) {
			pinchDist = 0;
			engaged = false;
			paint();
			if (gesture) endGestureSoon();
		}
	}

	function onClickCapture(e: MouseEvent) {
		if (!gesture) return;
		gesture = false;
		e.preventDefault();
		e.stopPropagation();
		e.stopImmediatePropagation();
	}

	function onDblClickCapture(e: MouseEvent) {
		if (st.scale <= 1 || isIgnored(e)) return;
		e.preventDefault();
		e.stopPropagation();
		e.stopImmediatePropagation();
		set({ ...FIT });
	}

	// a second finger must not scroll or page-zoom the surrounding page; at 1x one finger still scrolls it
	// (preventDefault on touchstart of a single finger would also swallow the tap's click, so only moves are held back)
	function onTouchStart(e: TouchEvent) {
		if (e.touches.length >= 2 && e.cancelable && !isIgnored(e)) e.preventDefault();
	}
	function onTouchMove(e: TouchEvent) {
		if ((e.touches.length >= 2 || st.scale > 1) && e.cancelable && !isIgnored(e)) e.preventDefault();
	}

	gestureHost.addEventListener("wheel", onWheel, { passive: false });
	gestureHost.addEventListener("pointerdown", onDown);
	gestureHost.addEventListener("pointermove", onMove);
	gestureHost.addEventListener("pointerup", onUp);
	gestureHost.addEventListener("pointercancel", onUp);
	gestureHost.addEventListener("click", onClickCapture, true);
	gestureHost.addEventListener("dblclick", onDblClickCapture, true);
	gestureHost.addEventListener("touchstart", onTouchStart, { passive: false });
	gestureHost.addEventListener("touchmove", onTouchMove, { passive: false });
	const ro = typeof ResizeObserver === "function" ? new ResizeObserver(reclamp) : null;
	ro?.observe(host);
	ro?.observe(target);

	return {
		state: () => st,
		reset: () => set({ ...FIT }),
		zoomBy: (factor) => set(zoomAtPoint(st, st.scale * factor, 0, 0, bounds())),
		dispose: () => {
			if (disposed) return;
			disposed = true;
			gestureHost.removeEventListener("wheel", onWheel);
			gestureHost.removeEventListener("pointerdown", onDown);
			gestureHost.removeEventListener("pointermove", onMove);
			gestureHost.removeEventListener("pointerup", onUp);
			gestureHost.removeEventListener("pointercancel", onUp);
			gestureHost.removeEventListener("click", onClickCapture, true);
			gestureHost.removeEventListener("dblclick", onDblClickCapture, true);
			gestureHost.removeEventListener("touchstart", onTouchStart);
			gestureHost.removeEventListener("touchmove", onTouchMove);
			ro?.disconnect();
			clearTimeout(gestureTimer);
			for (const id of captured) {
				try {
					host.releasePointerCapture?.(id);
				} catch {
					/* gone */
				}
			}
			pts.clear();
			captured.clear();
			st = { ...FIT };
			engaged = false;
			target.style.transform = "";
			target.classList.remove("zoomed", "snap");
			host.classList.remove("zoomed", "zoom-dragging");
			gestureHost.style.removeProperty("touch-action");
		},
	};
}

/**
 * Toggle `.compact` on an inline picture wrapper whenever its rendered image is too small for the 32x32 corner save button
 * (`w < 72 || h < 56`). Tracks both initial load and subsequent layout resizes; returns a cleanup callback.
 */
export function watchCompactPicture(wrap: HTMLElement, img: HTMLImageElement): () => void {
	const sync = () => {
		const w = img.clientWidth || img.naturalWidth;
		const h = img.clientHeight || img.naturalHeight;
		if (w > 0 && h > 0) wrap.classList.toggle("compact", w < 72 || h < 56);
	};
	img.addEventListener("load", sync);
	const ro = typeof ResizeObserver === "function" ? new ResizeObserver(sync) : null;
	ro?.observe(img);
	if (img.complete && img.naturalWidth > 0) sync();
	return () => {
		img.removeEventListener("load", sync);
		ro?.disconnect();
	};
}
