/** Recognising picture files for the `read` tool: format by magic bytes (never by extension) and pixel size from the header. */

import type { ImageMime } from "./shared/image-header.ts";
export { sniffImage, type ImageMime, type ImageInfo } from "./shared/image-header.ts";

/** Providers reject larger pictures (the strictest common limit is 5 MB). */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

const ascii = (b: Uint8Array, from: number, to: number) => String.fromCharCode(...b.subarray(from, to));

/** BMP, TIFF, ICO, AVIF/HEIC: pictures, but not in a form the model APIs accept. */
export function isUnsupportedPicture(b: Uint8Array): string | null {
	if (b.length >= 2 && b[0] === 0x42 && b[1] === 0x4d) return "BMP";
	if (b.length >= 4 && ((b[0] === 0x49 && b[1] === 0x49 && b[2] === 0x2a && b[3] === 0) || (b[0] === 0x4d && b[1] === 0x4d && b[2] === 0 && b[3] === 0x2a))) return "TIFF";
	if (b.length >= 4 && b[0] === 0 && b[1] === 0 && b[2] === 1 && b[3] === 0) return "ICO";
	if (b.length >= 12 && ascii(b, 4, 8) === "ftyp" && /^(avif|avis|heic|heix|mif1|msf1)$/.test(ascii(b, 8, 12))) return "AVIF/HEIC";
	return null;
}

export const formatBytes = (n: number): string => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

const JPEG_END = Buffer.from([0xff, 0xd9]);

/** Check framing, not pixels. A readable size header can survive even when most of the picture is missing.
 * Stop at the actual end marker: trailing bytes are harmless, and metadata can contain embedded thumbnails. */
export function hasImageEnd(b: Buffer, mime: ImageMime): boolean {
	switch (mime) {
		case "image/webp":
			if (b.length < 20) return false;
			// RIFF covers the WEBP signature and all chunks, including the first chunk.
			return b.readUInt32LE(4) + 8 <= b.length && b.readUInt32LE(16) + 20 <= b.readUInt32LE(4) + 8;
		case "image/png": {
			let data = false;
			for (let i = 8; i + 12 <= b.length;) {
				const size = b.readUInt32BE(i);
				const kind = b.readUInt32BE(i + 4);
				if (kind === 0x49454e44) return data && size === 0; // IEND
				if (kind === 0x49444154 && size) data = true; // IDAT
				i += 12 + size;
			}
			return false;
		}
		case "image/jpeg": {
			// Skip length-prefixed segments before the first scan (notably EXIF previews).
			let i = 2;
			while (i + 3 < b.length && b[i++] === 0xff) {
				while (b[i] === 0xff) i++;
				const marker = b[i++];
				if (i + 2 > b.length) return false;
				const size = b.readUInt16BE(i);
				if (size < 2) return false;
				i += size;
				if (marker === 0xda) return b.indexOf(JPEG_END, i) >= 0;
			}
			return false;
		}
		case "image/gif": {
			// Skip colour tables and data sub-blocks: a 0x3b inside either is not a trailer.
			const tableSize = (flags: number) => flags & 0x80 ? 3 << ((flags & 7) + 1) : 0;
			let i = 13 + tableSize(b[10]!);
			let frame = false;
			while (i < b.length) {
				const kind = b[i++];
				if (kind === 0x3b) return frame;
				if (kind === 0x21) i++; // extension label
				else if (kind === 0x2c) {
					frame = true;
					i += 9 + tableSize(b[i + 8]!) + 1; // descriptor, local table, LZW code size
				} else return false;
				while (i < b.length && b[i]) i += 1 + b[i]!;
				i++;
			}
			return false;
		}
	}
}
