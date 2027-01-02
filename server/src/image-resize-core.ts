/**
 * Shrinks a picture until it fits a model's limits (pixels and encoded size). Runs the Photon (Rust/WASM) codec, so it
 * is meant to be called from a worker (see image-resize.ts); the decode/resize/encode steps take seconds for big photos.
 */

import { sniffImage } from "./shared/image-header.ts";

export interface ResizeLimits {
	maxWidth: number;
	maxHeight: number;
	/** Largest base64 payload, in bytes. */
	maxBytes: number;
	jpegQuality: number;
	/** Never answer with JPEG (an icon file must be a PNG). */
	pngOnly?: boolean;
}

/** 4.5 MB of base64: headroom below the 5 MB most providers enforce. */
export const DEFAULT_LIMITS: ResizeLimits = { maxWidth: 2000, maxHeight: 2000, maxBytes: 4.5 * 1024 * 1024, jpegQuality: 80 };

export interface ResizedImage {
	/** base64 */
	data: string;
	mimeType: string;
	width: number;
	height: number;
	originalWidth: number;
	originalHeight: number;
}

const base64Size = (bytes: number) => Math.ceil(bytes / 3) * 4;

// Photon's declarations are loose and the module is loaded lazily, so it is typed by hand where it is used.
type Photon = typeof import("@silvia-odwyer/photon-node");
type PhotonImage = import("@silvia-odwyer/photon-node").PhotonImage;

let photonPromise: Promise<Photon | null> | null = null;
const loadPhoton = (): Promise<Photon | null> => (photonPromise ??= import("@silvia-odwyer/photon-node").then((m) => m, () => null));

/** EXIF "Orientation" (1..8) of a JPEG or WebP; 1 when absent or unreadable. */
export function exifOrientation(b: Uint8Array): number {
	const tiff = b[0] === 0xff && b[1] === 0xd8 ? jpegTiffOffset(b) : b.length >= 12 && b[0] === 0x52 && b[8] === 0x57 && b[9] === 0x45 ? webpTiffOffset(b) : -1;
	if (tiff < 0 || tiff + 8 > b.length) return 1;
	const le = b[tiff] === 0x49;
	const r16 = (p: number) => (le ? b[p]! | (b[p + 1]! << 8) : (b[p]! << 8) | b[p + 1]!);
	const r32 = (p: number) => (le ? (b[p]! | (b[p + 1]! << 8) | (b[p + 2]! << 16) | (b[p + 3]! << 24)) >>> 0 : ((b[p]! << 24) | (b[p + 1]! << 16) | (b[p + 2]! << 8) | b[p + 3]!) >>> 0);
	const ifd = tiff + r32(tiff + 4);
	if (ifd + 2 > b.length) return 1;
	const n = r16(ifd);
	for (let i = 0; i < n; i++) {
		const e = ifd + 2 + i * 12;
		if (e + 12 > b.length) return 1;
		if (r16(e) === 0x0112) {
			const v = r16(e + 8);
			return v >= 1 && v <= 8 ? v : 1;
		}
	}
	return 1;
}

const isExifHeader = (b: Uint8Array, o: number) => b[o] === 0x45 && b[o + 1] === 0x78 && b[o + 2] === 0x69 && b[o + 3] === 0x66 && b[o + 4] === 0 && b[o + 5] === 0;

function jpegTiffOffset(b: Uint8Array): number {
	let o = 2;
	while (o + 4 <= b.length) {
		if (b[o] !== 0xff) return -1;
		const marker = b[o + 1]!;
		if (marker === 0xff) { o++; continue; }
		// SOS: entropy-coded data follows, no more metadata.
		if (marker === 0xda) return -1;
		if (marker === 0xe1 && o + 10 <= b.length && isExifHeader(b, o + 4)) return o + 10;
		o += 2 + ((b[o + 2]! << 8) | b[o + 3]!);
	}
	return -1;
}

function webpTiffOffset(b: Uint8Array): number {
	let o = 12;
	while (o + 8 <= b.length) {
		const id = String.fromCharCode(b[o]!, b[o + 1]!, b[o + 2]!, b[o + 3]!);
		const size = (b[o + 4]! | (b[o + 5]! << 8) | (b[o + 6]! << 16) | (b[o + 7]! << 24)) >>> 0;
		const start = o + 8;
		if (id === "EXIF") return size >= 6 && isExifHeader(b, start) ? start + 6 : start;
		o = start + size + (size % 2);
	}
	return -1;
}

function rotate90(photon: Photon, img: PhotonImage, dst: (x: number, y: number, w: number, h: number) => number): PhotonImage {
	const w = img.get_width();
	const h = img.get_height();
	const src = img.get_raw_pixels();
	const out = new Uint8Array(src.length);
	for (let y = 0; y < h; y++) {
		for (let x = 0; x < w; x++) {
			const s = (y * w + x) * 4;
			const d = dst(x, y, w, h) * 4;
			out[d] = src[s]!; out[d + 1] = src[s + 1]!; out[d + 2] = src[s + 2]!; out[d + 3] = src[s + 3]!;
		}
	}
	return new photon.PhotonImage(out, h, w);
}

/** Turns the pixels upright according to the EXIF orientation. Rotations return a new image; flips work in place. */
function uprightImage(photon: Photon, img: PhotonImage, bytes: Uint8Array): PhotonImage {
	const cw = (x: number, y: number, _w: number, h: number) => x * h + (h - 1 - y);
	const ccw = (x: number, y: number, w: number, h: number) => (w - 1 - x) * h + y;
	switch (exifOrientation(bytes)) {
		case 2: photon.fliph(img); return img;
		case 3: photon.fliph(img); photon.flipv(img); return img;
		case 4: photon.flipv(img); return img;
		case 5: { const r = rotate90(photon, img, cw); photon.fliph(r); return r; }
		case 6: return rotate90(photon, img, cw);
		case 7: { const r = rotate90(photon, img, ccw); photon.fliph(r); return r; }
		case 8: return rotate90(photon, img, ccw);
		default: return img;
	}
}

export interface PreviewResult {
	bytes: Uint8Array;
	mimeType: string;
}

function hasTransparency(img: PhotonImage): boolean {
	const pixels = img.get_raw_pixels();
	for (let i = 3; i < pixels.length; i += 4) {
		if (pixels[i]! < 255) return true;
	}
	return false;
}

/**
 * Downscales a raster image to fit within `maxDim` and encodes it as JPEG (or PNG when it actually has transparent
 * pixels) for fast inline chat previews. Returns null when the input cannot be decoded or the encoded result is not
 * smaller than the original bytes.
 */
export async function previewToFit(input: Uint8Array, maxDim: number, jpegQuality = 82): Promise<PreviewResult | null> {
	// Native JPEG decoding can subsample before allocating the full image. For PNG, resize first:
	// only the small raster needs to cross into WASM to check for real (not just declared) alpha.
	const info = sniffImage(input);
	if (typeof Bun.Image === "function" && (info?.mimeType === "image/jpeg" || info?.mimeType === "image/png")) {
		try {
			const pipeline = new Bun.Image(input, { maxPixels: 64_000_000 })
				.resize(maxDim, maxDim, { fit: "inside", withoutEnlargement: true });
			if (info.mimeType === "image/jpeg") {
				const bytes = await pipeline.jpeg({ quality: jpegQuality }).bytes();
				return bytes.length < input.length ? { bytes, mimeType: "image/jpeg" } : null;
			}
			if (info.width && info.height && Math.max(info.width, info.height) > maxDim) {
				const png = await pipeline.png({ compressionLevel: 1 }).bytes();
				const photon = await loadPhoton();
				if (!photon) return null;
				const tile = photon.PhotonImage.new_from_byteslice(png);
				try {
					const transparent = hasTransparency(tile);
					const bytes = transparent ? png : tile.get_bytes_jpeg(jpegQuality);
					return bytes.length < input.length ? { bytes, mimeType: transparent ? "image/png" : "image/jpeg" } : null;
				} finally {
					tile.free();
				}
			}
		} catch (error) {
			if ((error as { code?: string }).code === "ERR_IMAGE_TOO_MANY_PIXELS") return null;
			// Fall through for formats the native decoder could not read.
		}
	}
	const photon = await loadPhoton();
	if (!photon) return null;
	let raw: PhotonImage | undefined;
	let img: PhotonImage | undefined;
	try {
		raw = photon.PhotonImage.new_from_byteslice(input);
		img = uprightImage(photon, raw, input);
		if (img !== raw) { raw.free(); raw = undefined; }
		const ow = img.get_width();
		const oh = img.get_height();
		const transparent = hasTransparency(img);
		let w = ow;
		let h = oh;
		if (w > maxDim) { h = Math.max(1, Math.round((h * maxDim) / w)); w = maxDim; }
		if (h > maxDim) { w = Math.max(1, Math.round((w * maxDim) / h)); h = maxDim; }
		const resized = w === ow && h === oh ? img : photon.resize(img, w, h, photon.SamplingFilter.Lanczos3);
		try {
			const outBytes = transparent ? resized.get_bytes() : resized.get_bytes_jpeg(jpegQuality);
			if (outBytes.byteLength >= input.byteLength) return null;
			return { bytes: new Uint8Array(outBytes), mimeType: transparent ? "image/png" : "image/jpeg" };
		} finally {
			if (resized !== img) resized.free();
		}
	} catch {
		return null;
	} finally {
		if (img && img !== raw) img.free();
		raw?.free();
	}
}

/**
 * Fits a picture into the limits: first the pixel size, then, while the encoding is still too big, JPEG at lower
 * quality and finally smaller dimensions. PNG and JPEG are both tried and the smaller one that fits wins; a picture
 * with transparent pixels is only ever written as PNG, since JPEG would fill them in (a logo's cut-out background
 * became an opaque box that way).
 * Returns null when the bytes are not a picture Photon can decode or nothing fits.
 */
export async function resizeToFit(input: Uint8Array, limits: Partial<ResizeLimits> = {}): Promise<ResizedImage | null> {
	const opts = { ...DEFAULT_LIMITS, ...limits };
	const photon = await loadPhoton();
	if (!photon) return null;
	let raw: PhotonImage | undefined;
	let img: PhotonImage | undefined;
	try {
		raw = photon.PhotonImage.new_from_byteslice(input);
		img = uprightImage(photon, raw, input);
		if (img !== raw) { raw.free(); raw = undefined; }
		const originalWidth = img.get_width();
		const originalHeight = img.get_height();
		let w = originalWidth;
		let h = originalHeight;
		if (w > opts.maxWidth) { h = Math.max(1, Math.round((h * opts.maxWidth) / w)); w = opts.maxWidth; }
		if (h > opts.maxHeight) { w = Math.max(1, Math.round((w * opts.maxHeight) / h)); h = opts.maxHeight; }
		const qualities = [...new Set([opts.jpegQuality, 85, 70, 55, 40])];
		const transparent = hasTransparency(img);
		for (;;) {
			const resized: PhotonImage = w === originalWidth && h === originalHeight ? img : photon.resize(img, w, h, photon.SamplingFilter.Lanczos3);
			try {
				const candidates: { bytes: Uint8Array; mimeType: string }[] = [{ bytes: resized.get_bytes(), mimeType: "image/png" }];
				if (!opts.pngOnly && !transparent) for (const q of qualities) candidates.push({ bytes: resized.get_bytes_jpeg(q), mimeType: "image/jpeg" });
				const fit = candidates.filter((c) => base64Size(c.bytes.byteLength) < opts.maxBytes).sort((a, b) => a.bytes.byteLength - b.bytes.byteLength)[0];
				if (fit) return { data: Buffer.from(fit.bytes).toString("base64"), mimeType: fit.mimeType, width: w, height: h, originalWidth, originalHeight };
			} finally {
				if (resized !== img) resized.free();
			}
			if (w === 1 && h === 1) return null;
			w = Math.max(1, Math.floor(w * 0.75));
			h = Math.max(1, Math.floor(h * 0.75));
		}
	} catch {
		return null;
	} finally {
		if (img && img !== raw) img.free();
		raw?.free();
	}
}
