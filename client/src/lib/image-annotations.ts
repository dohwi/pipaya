import type { ImageEncoding } from "./images";

export interface ImagePoint { x: number; y: number }
interface Size { width: number; height: number }
export interface Rect { x: number; y: number; width: number; height: number }
/** Width of `text` set at `size` px in the annotation font (a canvas `measureText` in the app, a stub in tests). */
export type Measure = (text: string, size: number) => number;
interface Ink { color: string; width: number }
export type Annotation = Ink & (
	| { kind: "box" | "arrow" | "line"; from: ImagePoint; to: ImagePoint }
	| { kind: "pen"; points: ImagePoint[] }
	| { kind: "text"; at: ImagePoint; text: string }
);

/** The canvas CSS box has the same aspect ratio as its backing pixels (no letterboxing inside it). */
export function imagePoint(client: ImagePoint, rect: Size & { left: number; top: number }, image: Size): ImagePoint {
	return {
		x: Math.max(0, Math.min(image.width, (client.x - rect.left) * image.width / rect.width)),
		y: Math.max(0, Math.min(image.height, (client.y - rect.top) * image.height / rect.height)),
	};
}

export function hasInk(mark: Annotation): boolean {
	if (mark.kind === "text") return mark.text.trim().length > 0;
	if (mark.kind === "pen") return mark.points.length > 0;
	const dx = mark.to.x - mark.from.x;
	const dy = mark.to.y - mark.from.y;
	return mark.kind === "box" ? dx !== 0 && dy !== 0 : dx !== 0 || dy !== 0;
}

export const textFont = (size: number) => `600 ${size}px system-ui, sans-serif`;

/** Where a text mark is painted: its box is pulled back inside the image, so the hit area and the outline match the ink. */
export function textBox(mark: Extract<Annotation, { kind: "text" }>, image: Size, measure: Measure): Rect {
	const size = Math.min(image.height, mark.width);
	const width = Math.min(image.width, measure(mark.text, size));
	return { x: Math.max(0, Math.min(mark.at.x, image.width - width)), y: Math.max(0, Math.min(mark.at.y, image.height - size)), width, height: size };
}

/** The ink's bounding box, stroke width included. */
export function markBounds(mark: Annotation, image: Size, measure: Measure): Rect {
	if (mark.kind === "text") return textBox(mark, image, measure);
	const points = mark.kind === "pen" ? mark.points : [mark.from, mark.to];
	const xs = points.map((p) => p.x);
	const ys = points.map((p) => p.y);
	const pad = mark.width / 2;
	const x = Math.min(...xs) - pad;
	const y = Math.min(...ys) - pad;
	return { x, y, width: Math.max(...xs) + pad - x, height: Math.max(...ys) + pad - y };
}

function segmentDistance(p: ImagePoint, a: ImagePoint, b: ImagePoint): number {
	const dx = b.x - a.x;
	const dy = b.y - a.y;
	const length = dx * dx + dy * dy;
	const t = length ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / length)) : 0;
	return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy);
}

function inside(p: ImagePoint, r: Rect, slack = 0): boolean {
	return p.x >= r.x - slack && p.x <= r.x + r.width + slack && p.y >= r.y - slack && p.y <= r.y + r.height + slack;
}

/**
 * The topmost mark under `point` (`tolerance` in image px, for a finger). Lines are hit on their ink; when nothing is,
 * the inside of a box counts too, so a box can be picked up without aiming at its edge while marks inside it stay reachable.
 */
export function hitMark(marks: readonly Annotation[], point: ImagePoint, tolerance: number, image: Size, measure: Measure): number | undefined {
	for (let i = marks.length - 1; i >= 0; i--) {
		const mark = marks[i]!;
		if (!hasInk(mark)) continue;
		const reach = tolerance + (mark.kind === "text" ? 0 : mark.width / 2);
		if (mark.kind === "text") {
			if (inside(point, textBox(mark, image, measure), reach)) return i;
		} else if (mark.kind === "arrow" || mark.kind === "line") {
			if (segmentDistance(point, mark.from, mark.to) <= reach) return i;
		} else if (mark.kind === "pen") {
			const pts = mark.points;
			for (let k = 0; k < pts.length; k++) if (segmentDistance(point, pts[k]!, pts[k + 1] ?? pts[k]!) <= reach) return i;
		} else {
			const { from: a, to: b } = mark;
			const corners = [a, { x: b.x, y: a.y }, b, { x: a.x, y: b.y }];
			if (corners.some((c, k) => segmentDistance(point, c, corners[(k + 1) % 4]!) <= reach)) return i;
		}
	}
	for (let i = marks.length - 1; i >= 0; i--) {
		const mark = marks[i]!;
		if (mark.kind === "box" && hasInk(mark) && inside(point, markBounds(mark, image, measure))) return i;
	}
	return undefined;
}

/** Shift `mark` by (dx, dy), clamped so its ink stays on the image (a mark already wider than the image stays put on that axis). */
export function moveMark(mark: Annotation, dx: number, dy: number, image: Size, measure: Measure): Annotation {
	const box = markBounds(mark, image, measure);
	const clamp = (d: number, start: number, length: number, limit: number) =>
		length >= limit ? 0 : Math.max(-start, Math.min(limit - start - length, d));
	const x = clamp(dx, box.x, box.width, image.width);
	const y = clamp(dy, box.y, box.height, image.height);
	if (!x && !y) return mark;
	const shift = (p: ImagePoint) => ({ x: p.x + x, y: p.y + y });
	if (mark.kind === "text") return { ...mark, at: shift(box) };
	if (mark.kind === "pen") return { ...mark, points: mark.points.map(shift) };
	return { ...mark, from: shift(mark.from), to: shift(mark.to) };
}

/** The grab points of a shape that can be reshaped: a box's four corners (clockwise from `from`), an arrow's or a line's two ends. */
export function markHandles(mark: Annotation): ImagePoint[] {
	if (mark.kind === "arrow" || mark.kind === "line") return [mark.from, mark.to];
	if (mark.kind !== "box") return [];
	const { from: a, to: b } = mark;
	return [a, { x: b.x, y: a.y }, b, { x: a.x, y: b.y }];
}

/** The handle of `mark` under `point` (within `tolerance` image px), the nearest one when several are. */
export function hitHandle(mark: Annotation, point: ImagePoint, tolerance: number): number | undefined {
	let best: number | undefined;
	let bestDistance = tolerance;
	markHandles(mark).forEach((h, i) => {
		const d = Math.hypot(point.x - h.x, point.y - h.y);
		if (d <= bestDistance) {
			best = i;
			bestDistance = d;
		}
	});
	return best;
}

/** `mark` with handle `index` (see `markHandles`) moved to `point`; the opposite corner or end stays put. */
export function reshapeMark(mark: Annotation, index: number, point: ImagePoint): Annotation {
	if (mark.kind === "arrow" || mark.kind === "line") return index === 0 ? { ...mark, from: point } : index === 1 ? { ...mark, to: point } : mark;
	if (mark.kind !== "box") return mark;
	const { from, to } = mark;
	if (index === 0) return { ...mark, from: point };
	if (index === 1) return { ...mark, from: { x: from.x, y: point.y }, to: { x: point.x, y: to.y } };
	if (index === 2) return { ...mark, to: point };
	if (index === 3) return { ...mark, from: { x: point.x, y: from.y }, to: { x: to.x, y: point.y } };
	return mark;
}

/** Preview and export use the same renderer, in image pixels. CSS (including the checkerboard) isn't baked in. */
export function paintAnnotations(
	ctx: CanvasRenderingContext2D,
	image: HTMLImageElement,
	marks: readonly Annotation[],
	active?: Annotation,
	/** preview only: the selected mark's outline (or its grab handles), with how many image px one CSS px is */
	selection?: { rect: Rect; scale: number; handles?: readonly ImagePoint[] },
): void {
	const { width, height } = ctx.canvas;
	ctx.clearRect(0, 0, width, height);
	ctx.drawImage(image, 0, 0, width, height);
	for (const mark of marks) paintMark(ctx, mark);
	if (active) paintMark(ctx, active);
	if (selection?.handles?.length) paintHandles(ctx, selection.handles, selection.scale);
	else if (selection) paintSelection(ctx, selection.rect, selection.scale);
}

/** White squares with a dark rim, 10 CSS px at any zoom: the shape itself shows where it is, the squares where to grab. */
function paintHandles(ctx: CanvasRenderingContext2D, handles: readonly ImagePoint[], scale: number): void {
	const half = 5 * scale;
	ctx.save();
	ctx.setLineDash([]);
	ctx.lineWidth = 1.5 * scale;
	ctx.fillStyle = "#ffffff";
	ctx.strokeStyle = "#17171b";
	for (const h of handles) {
		ctx.fillRect(h.x - half, h.y - half, half * 2, half * 2);
		ctx.strokeRect(h.x - half, h.y - half, half * 2, half * 2);
	}
	ctx.restore();
}

function paintSelection(ctx: CanvasRenderingContext2D, rect: Rect, scale: number): void {
	const gap = 4 * scale;
	const r = { x: rect.x - gap, y: rect.y - gap, w: rect.width + gap * 2, h: rect.height + gap * 2 };
	ctx.save();
	ctx.lineWidth = 2 * scale;
	ctx.lineCap = "butt";
	// Two dash phases (dark, then light) keep the outline readable on any image.
	ctx.setLineDash([6 * scale, 6 * scale]);
	ctx.strokeStyle = "#17171b";
	ctx.strokeRect(r.x, r.y, r.w, r.h);
	ctx.lineDashOffset = 6 * scale;
	ctx.strokeStyle = "#ffffff";
	ctx.strokeRect(r.x, r.y, r.w, r.h);
	ctx.restore();
}

function paintMark(ctx: CanvasRenderingContext2D, mark: Annotation): void {
	if (!hasInk(mark)) return;
	ctx.strokeStyle = ctx.fillStyle = mark.color;
	ctx.lineWidth = mark.width;
	ctx.lineCap = ctx.lineJoin = "round";
	if (mark.kind === "text") {
		const { width, height } = ctx.canvas;
		const size = Math.min(height, mark.width);
		ctx.font = textFont(size);
		ctx.textBaseline = "top";
		ctx.textAlign = "left";
		const box = textBox(mark, { width, height }, (text) => ctx.measureText(text).width);
		ctx.fillText(mark.text, box.x, box.y, width);
	} else if (mark.kind === "box") {
		ctx.strokeRect(mark.from.x, mark.from.y, mark.to.x - mark.from.x, mark.to.y - mark.from.y);
	} else if (mark.kind === "line") {
		ctx.beginPath();
		ctx.moveTo(mark.from.x, mark.from.y);
		ctx.lineTo(mark.to.x, mark.to.y);
		ctx.stroke();
	} else if (mark.kind === "pen") {
		const first = mark.points[0];
		if (!first) return;
		ctx.beginPath();
		if (mark.points.length === 1) {
			ctx.arc(first.x, first.y, mark.width / 2, 0, Math.PI * 2);
			ctx.fill();
		} else {
			ctx.moveTo(first.x, first.y);
			for (const p of mark.points) ctx.lineTo(p.x, p.y);
			ctx.stroke();
		}
	} else {
		const { from, to } = mark;
		const dx = to.x - from.x;
		const dy = to.y - from.y;
		const length = Math.hypot(dx, dy);
		const back = Math.min(mark.width * 4, length / 2);
		const ux = dx / length * back;
		const uy = dy / length * back;
		ctx.beginPath();
		ctx.moveTo(from.x, from.y);
		ctx.lineTo(to.x, to.y);
		ctx.moveTo(to.x - ux - uy / 2, to.y - uy + ux / 2);
		ctx.lineTo(to.x, to.y);
		ctx.lineTo(to.x - ux + uy / 2, to.y - uy - ux / 2);
		ctx.stroke();
	}
}

export function encodeAnnotatedImage(canvas: HTMLCanvasElement, mimeType: string): ImageEncoding {
	const mime = mimeType === "image/jpeg" ? "image/jpeg" : "image/png";
	const preview = canvas.toDataURL(mime, 0.92);
	const prefix = `data:${mime};base64,`;
	if (!preview.startsWith(prefix) || preview.length === prefix.length) throw new Error("Canvas encoding failed");
	return { preview, data: preview.slice(prefix.length), mimeType: mime };
}
