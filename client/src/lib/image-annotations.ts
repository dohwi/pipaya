import type { ImageEncoding } from "./images";

export interface ImagePoint { x: number; y: number }
interface Size { width: number; height: number }
interface Ink { color: string; width: number }
export type Annotation = Ink & (
	| { kind: "box" | "arrow"; from: ImagePoint; to: ImagePoint }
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

/** Preview and export use the same renderer, in image pixels. CSS (including the checkerboard) isn't baked in. */
export function paintAnnotations(ctx: CanvasRenderingContext2D, image: HTMLImageElement, marks: readonly Annotation[], active?: Annotation): void {
	const { width, height } = ctx.canvas;
	ctx.clearRect(0, 0, width, height);
	ctx.drawImage(image, 0, 0, width, height);
	for (const mark of marks) paintMark(ctx, mark);
	if (active) paintMark(ctx, active);
}

function paintMark(ctx: CanvasRenderingContext2D, mark: Annotation): void {
	if (!hasInk(mark)) return;
	ctx.strokeStyle = ctx.fillStyle = mark.color;
	ctx.lineWidth = mark.width;
	ctx.lineCap = ctx.lineJoin = "round";
	if (mark.kind === "text") {
		const { width, height } = ctx.canvas;
		const size = Math.min(height, mark.width);
		ctx.font = `600 ${size}px system-ui, sans-serif`;
		ctx.textBaseline = "top";
		ctx.textAlign = "left";
		const textWidth = Math.min(width, ctx.measureText(mark.text).width);
		ctx.fillText(mark.text, Math.min(mark.at.x, width - textWidth), Math.min(mark.at.y, height - size), width);
	} else if (mark.kind === "box") {
		ctx.strokeRect(mark.from.x, mark.from.y, mark.to.x - mark.from.x, mark.to.y - mark.from.y);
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
