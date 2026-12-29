import { dataUrl } from "./blob-encoding";
import type { Annotation } from "./image-annotations";

/** Device-local, editable source of an unsent attachment; never part of an outbound image block. */
export interface AnnotationDraft { original: {data: string; mimeType: string}; marks: Annotation[] }

export interface ImageEncoding {
	/** data: URL for preview */
	preview: string;
	data: string; // base64 without prefix
	mimeType: string;
}

export interface Attachment extends ImageEncoding {
	id: string;
	name: string;
	/** Changes on replacement so draft persistence notices edits without scanning base64. */
	editVersion?: number;
	annotation?: AnnotationDraft;
}

import { uid } from "./format";

const MAX_EDGE = 1568;

function hasTransparency(rgba: Uint8ClampedArray): boolean {
	for (let i = 3; i < rgba.length; i += 4) if (rgba[i] !== 255) return true;
	return false;
}

/** Downscale large images so we do not push multi-megabyte base64 over a mobile link. */
export async function fileToAttachment(file: File): Promise<Attachment> {
	const bitmap = await createImageBitmap(file);
	const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height));
	const w = Math.max(1, Math.round(bitmap.width * scale));
	const h = Math.max(1, Math.round(bitmap.height * scale));
	const canvas = document.createElement("canvas");
	canvas.width = w;
	canvas.height = h;
	const ctx = canvas.getContext("2d")!;
	try {
		ctx.drawImage(bitmap, 0, 0, w, h);
	} finally {
		bitmap.close();
	}
	// Keep PNG for small screenshots and transparent PNGs; JPEG for big opaque photos.
	const keepPng = file.type === "image/png" && (file.size < 600_000 || hasTransparency(ctx.getImageData(0, 0, w, h).data));
	const mimeType = keepPng ? "image/png" : "image/jpeg";
	const encoded = await new Promise<Blob>((resolve, reject) => {
		canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error("Image encoding failed")), mimeType, 0.85);
	});
	const preview = await dataUrl(encoded);
	return {
		id: uid(),
		name: file.name || "image",
		preview,
		data: preview.slice(preview.indexOf(",") + 1),
		mimeType,
	};
}
