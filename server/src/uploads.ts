/** Files and images a user attaches: how they are named, limited, saved in the working directory and described to the model. */
import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, resolve } from "node:path";
import { badRequest, HttpError } from "./errors.ts";
import { HINT_OPEN } from "./peers.ts";
import { safePath } from "./tools.ts";

/** Where files the user attaches land, relative to the session's working directory. */
export const UPLOAD_DIR = ".pipaya/uploads";
export const MAX_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_FILES = 8;
/** One message may carry this many bytes of files in total. */
export const MAX_FILES_TOTAL = 100 * 1024 * 1024;

const MIME: Record<string, string> = {
	png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", bmp: "image/bmp", avif: "image/avif",
	svg: "image/svg+xml", pdf: "application/pdf", json: "application/json", csv: "text/csv", md: "text/markdown", markdown: "text/markdown",
	txt: "text/plain", log: "text/plain", html: "text/plain", htm: "text/plain", css: "text/css", js: "text/plain", ts: "text/plain",
	xml: "text/plain", yaml: "text/plain", yml: "text/plain", zip: "application/zip",
	tsv: "text/tab-separated-values", mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", oga: "audio/ogg", m4a: "audio/mp4", aac: "audio/aac",
	flac: "audio/flac", opus: "audio/ogg", mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm", ogv: "video/ogg", mov: "video/quicktime",
};
export const mimeOf = (file: string) => MIME[extname(file).slice(1).toLowerCase()] ?? "application/octet-stream";

/** A name that is safe as one path segment: no separators and no spaces (so a `@path` mention stays one token). */
export function safeName(raw: string): string {
	const base = basename(raw.replace(/\\/g, "/")).replace(/[^\p{L}\p{N}._-]/gu, "_").replace(/^\.+/, "_");
	return (base || "file").slice(-120);
}

/** Tells a saved file from any other that lies at its path later. Short, because the model reads it too. */
export function contentSum() {
	const hash = createHash("sha256");
	return { add: (bytes: Uint8Array) => void hash.update(bytes), end: () => hash.digest("hex").slice(0, 32) };
}
export function sumOf(bytes: Uint8Array): string {
	const sum = contentSum();
	sum.add(bytes);
	return sum.end();
}

/**
 * `path` is relative to `dir`, the real location of the working directory of that time; `sum` is the `contentSum` of the
 * file. Both are absent in messages stored before they were noted.
 */
export interface SavedFile { path: string; name: string; size: number; mimeType: string; dir?: string; sum?: string }

/** Write the files a user attached into the session's working directory and say where they went. */
export async function saveUploads(cwd: string, files: { name: string; data: string }[]): Promise<SavedFile[]> {
	const decoded = files.map((f) => ({ name: safeName(f.name), bytes: Buffer.from(f.data, "base64") }));
	let total = 0;
	for (const f of decoded) {
		if (f.bytes.length > MAX_FILE_BYTES) throw new HttpError(413, "too_large", `${f.name} is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB`);
		total += f.bytes.length;
	}
	if (total > MAX_FILES_TOTAL) throw new HttpError(413, "too_large", `files in one message may total ${MAX_FILES_TOTAL / 1024 / 1024} MB`);
	const out: SavedFile[] = [];
	for (const f of decoded) {
		const path = `${UPLOAD_DIR}/${randomUUID().slice(0, 6)}-${f.name}`;
		let abs: string;
		try { abs = safePath(cwd, path); } catch (e) { throw badRequest((e as Error).message); }
		await mkdir(dirname(abs), { recursive: true });
		const dir = realpathSync(cwd); // before writing, so the note names the place the bytes go to
		await writeFile(resolve(dir, path), f.bytes);
		out.push({ path, name: f.name, size: f.bytes.length, mimeType: mimeOf(path), dir, sum: sumOf(f.bytes) });
	}
	return out;
}

export const FILES_OPEN = "<pipaya-files>";
/**
 * The text block that tells the model where attachments went. The client reads the JSON back to draw file cards. Each
 * file is listed with its `#fileN` token (attachment order, 1-based): the message text names files that way.
 */
export function filesNote(saved: SavedFile[]): string {
	const list = saved.map((f, i) => `- #file${i + 1}: ${f.path} (${f.mimeType}, ${f.size} bytes)`).join("\n");
	return `${FILES_OPEN}${JSON.stringify(saved)}</pipaya-files>\nThe user attached these files (saved in the working directory; #fileN in the message refers to them):\n${list}`;
}

const INLINE_IMAGE_EXT = new Map<string, string>([
	["image/png", "png"],
	["image/jpeg", "jpg"],
	["image/gif", "gif"],
	["image/webp", "webp"],
	["image/bmp", "bmp"],
	["image/avif", "avif"],
]);

const canonicalInlineMime = (raw: unknown): string => {
	const norm = typeof raw === "string" ? raw.trim().toLowerCase() : "";
	return INLINE_IMAGE_EXT.has(norm) ? norm : "application/octet-stream";
};

/** `absPath` goes through no link of the working directory: the clean-up compares it with the folder's real location. */
export interface SavedInlineImage { path: string; absPath: string; size: number; mimeType: string; sum?: string; /** 1-based position among the message's images (`#imageN`) */ n?: number }

/**
 * Persist user inline images under `.pipaya/uploads/` so the agent has on-disk paths (e.g. for sharing with
 * another session via `peer(action=send/create)`). Failures on individual items are skipped so inline delivery
 * to the model is never broken by malformed payloads, oversized images, or an unwritable cwd.
 */
export async function saveInlineImages(
	cwd: string,
	images: { data: string; mimeType: string }[],
): Promise<SavedInlineImage[]> {
	if (!cwd || !images.length) return [];
	const out: SavedInlineImage[] = [];
	let total = 0;
	for (let i = 0; i < images.length; i++) {
		try {
			const img = images[i];
			if (!img || typeof img.data !== "string") continue;
			const bytes = Buffer.from(img.data, "base64");
			if (bytes.length === 0 || bytes.length > MAX_FILE_BYTES || total + bytes.length > MAX_FILES_TOTAL) continue;
			const mimeType = canonicalInlineMime(img.mimeType);
			const ext = INLINE_IMAGE_EXT.get(mimeType) ?? "img";
			const relPath = `${UPLOAD_DIR}/${randomUUID().slice(0, 6)}-image-${i + 1}.${ext}`;
			await mkdir(dirname(safePath(cwd, relPath)), { recursive: true });
			const absPath = resolve(realpathSync(cwd), relPath);
			await writeFile(absPath, bytes);
			total += bytes.length;
			out.push({ path: relPath, absPath, size: bytes.length, mimeType, sum: sumOf(bytes), n: i + 1 });
		} catch {
			// Skip malformed, oversized, or unwritable items without breaking inline image delivery.
		}
	}
	return out;
}

const IMAGES_OPEN = `${HINT_OPEN}The user's inline images`;
/** Hidden `<pipaya-hint>` block exposing saved inline image absolute paths to the model. */
export function inlineImagesHint(saved: SavedInlineImage[]): string {
	if (!saved.length) return "";
	const list = saved.map((img) => `- ${img.n ? `#image${img.n}: ` : ""}${img.absPath} (${canonicalInlineMime(img.mimeType)}, ${img.size} bytes${img.sum ? `, sum ${img.sum}` : ""})`).join("\n");
	return `${IMAGES_OPEN} were also saved on disk (#imageN in the message is the Nth attached image; pass an absolute path to another session via peer(action=send) or peer(action=create) so the receiving session can open it with read):\n${list}</pipaya-hint>`;
}

/**
 * Where the files that `filesNote` and `inlineImagesHint` name in a stored message were saved, as absolute paths. A file
 * whose folder or sum was not noted is left out: the chat may have moved since, another folder can hold the same path (a
 * copied project), and another file can lie there by now. The first block is the text somebody typed, so a look-alike in
 * there is not read.
 */
export function notedUploads(content: unknown): { path: string; size: number; sum: string }[] {
	if (!Array.isArray(content)) return [];
	const out: { path: string; size: number; sum: string }[] = [];
	for (const block of content.slice(1) as ({ type?: unknown; text?: unknown } | null)[]) {
		if (block?.type !== "text" || typeof block.text !== "string") continue;
		if (block.text.startsWith(FILES_OPEN)) {
			try {
				const files = JSON.parse(block.text.slice(FILES_OPEN.length, block.text.indexOf("</pipaya-files>"))) as Partial<SavedFile>[];
				for (const f of files) {
					if (typeof f.path !== "string" || typeof f.size !== "number" || typeof f.sum !== "string") continue;
					if (typeof f.dir === "string" && isAbsolute(f.dir)) out.push({ path: resolve(f.dir, f.path), size: f.size, sum: f.sum });
				}
			} catch { /* an unreadable note names nothing */ }
		} else if (block.text.startsWith(IMAGES_OPEN)) {
			for (const m of block.text.matchAll(/^- (?:#image\d+: )?(.+) \([^()]+, (\d+) bytes, sum ([0-9a-f]+)\)(?:<\/pipaya-hint>)?$/gm)) out.push({ path: m[1]!, size: Number(m[2]), sum: m[3]! });
		}
	}
	return out;
}
