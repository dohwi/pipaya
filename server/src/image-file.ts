/** Recognising picture files for the `read` tool: format by magic bytes (never by extension) and pixel size from the header. */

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
