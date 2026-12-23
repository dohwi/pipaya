import type { Tile } from "./icon-gallery";
import { iconFileToBase64 } from "./model-icon-image";

const PX = 128;
/** The server's limit for an item's icon file (`routes/tool-icons-routes.ts`), as base64. */
const MAX_BASE64 = Math.floor((64 * 1024) / 3) * 4;

/** Draw a tile the way `IconTile` shows it, as a 128px PNG (base64 without the prefix). */
export function tileToPng(tile: Tile): string {
	const canvas = document.createElement("canvas");
	canvas.width = canvas.height = PX;
	const g = canvas.getContext("2d")!;
	if (!tile.plain) {
		g.fillStyle = `oklch(0.52 ${tile.chroma} ${tile.hue})`;
		g.fillRect(0, 0, PX, PX); // square: every place that shows it rounds the corners itself
	}
	if (tile.path) {
		const size = PX * 0.56;
		g.translate((PX - size) / 2, (PX - size) / 2);
		g.scale(size / 24, size / 24);
		g.strokeStyle = "white";
		g.lineWidth = 2;
		g.lineCap = g.lineJoin = "round";
		g.stroke(new Path2D(tile.path));
	} else {
		const text = tile.text ?? "";
		g.fillStyle = "white";
		g.font = `700 ${Math.round(PX * (tile.plain ? 0.8 : 0.6))}px ${getComputedStyle(document.body).fontFamily}`;
		g.textAlign = "left";
		const m = g.measureText(text);
		// centred on its ink, not on the font's line box
		g.fillText(text, (PX - m.actualBoundingBoxRight + m.actualBoundingBoxLeft) / 2, (PX + m.actualBoundingBoxAscent - m.actualBoundingBoxDescent) / 2);
	}
	return canvas.toDataURL("image/png").slice("data:image/png;base64,".length);
}

/** A picked picture as a PNG small enough for an icon file: a noisy photo falls back to 64px. */
export async function pictureToPng(file: File): Promise<string> {
	const data = await iconFileToBase64(file);
	return data.length <= MAX_BASE64 ? data : iconFileToBase64(file, 64);
}
