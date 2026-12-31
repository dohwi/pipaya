import type { FastifyInstance } from "fastify";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import Type from "typebox";
import { badRequest, HttpError, notFound } from "../errors.ts";
import { previewImage } from "../image-resize.ts";
import { errors } from "../schemas.ts";
import { safePath } from "../tools.ts";
import type { TypeBoxProvider } from "../typebox-provider.ts";
import { MAX_FILE_BYTES, mimeOf } from "../uploads.ts";

/** Files larger than this are streamed directly from disk instead of buffered whole into RAM. */
const STREAM_MIN_BYTES = 256 * 1024;

/** Parse a single `Range: bytes=...` header. Returns `invalid` (416), a concrete `{ start, end }` slice, or `null` (ignore). */
export function parseByteRange(header: string | undefined, size: number): { start: number; end: number } | "unsatisfiable" | null {
	if (!header) return null;
	const m = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
	if (!m) return null;
	const [, a, b] = m;
	if (!a && !b) return null;
	if (size <= 0) return "unsatisfiable";
	if (!a) {
		const suffix = Number.parseInt(b!, 10);
		if (!Number.isFinite(suffix) || suffix <= 0) return "unsatisfiable";
		return { start: Math.max(0, size - suffix), end: size - 1 };
	}
	const start = Number.parseInt(a, 10);
	const end = b ? Math.min(size - 1, Number.parseInt(b, 10)) : size - 1;
	if (!Number.isFinite(start) || !Number.isFinite(end) || start >= size || start > end) return "unsatisfiable";
	return { start, end };
}

/** Images larger than this are downscaled when requested with `?max=` for fast inline preview. */
const PREVIEW_MIN_BYTES = 100 * 1024;
const PREVIEW_MIME = new Set(["image/png", "image/jpeg", "image/webp", "image/bmp"]);
const PREVIEW_CACHE_MAX_ENTRIES = 80;
const PREVIEW_CACHE_MAX_BYTES = 24 * 1024 * 1024;
const PREVIEW_CACHE_MAX_RAW_FALLBACK_BYTES = 4 * 1024 * 1024;
// Always revalidate with ETag (`If-None-Match` -> 304) so overwriting a file at the same path never serves a stale preview.
const FILE_CACHE_CONTROL = "private, no-cache";

export const FileQuery = Type.Object({
	download: Type.Optional(Type.Literal("1")),
	location: Type.Optional(Type.Literal("1")),
	path: Type.String({ minLength: 1, description: "Relative to the session's working directory, or absolute" }),
	max: Type.Optional(Type.Integer({ minimum: 64, maximum: 4096, description: "Optional max dimension in pixels for raster image previews" })),
});

type CachedPreview = { bytes: Buffer; mimeType: string };

class PreviewCache {
	private readonly entries = new Map<string, CachedPreview>();
	private readonly inflight = new Map<string, Promise<CachedPreview>>();
	private totalBytes = 0;

	private touch(key: string, val: CachedPreview): CachedPreview {
		this.entries.delete(key);
		this.entries.set(key, val);
		return val;
	}

	private put(key: string, val: CachedPreview): void {
		const existing = this.entries.get(key);
		if (existing) {
			this.totalBytes -= existing.bytes.byteLength;
			this.entries.delete(key);
		}
		if (val.bytes.byteLength > PREVIEW_CACHE_MAX_BYTES) return;
		this.entries.set(key, val);
		this.totalBytes += val.bytes.byteLength;
		while (this.entries.size > PREVIEW_CACHE_MAX_ENTRIES || this.totalBytes > PREVIEW_CACHE_MAX_BYTES) {
			const oldest = this.entries.keys().next().value;
			if (oldest === undefined) break;
			const dropped = this.entries.get(oldest)!;
			this.entries.delete(oldest);
			this.totalBytes -= dropped.bytes.byteLength;
		}
	}

	async getOrBuild(key: string, abs: string, origMime: string, maxDim: number): Promise<CachedPreview> {
		const hit = this.entries.get(key);
		if (hit) return this.touch(key, hit);
		const pending = this.inflight.get(key);
		if (pending) return pending;
		const work = (async (): Promise<CachedPreview> => {
			const raw = await readFile(abs);
			const resized = await previewImage(raw, maxDim);
			if (resized) {
				const val: CachedPreview = { bytes: Buffer.from(resized.bytes), mimeType: resized.mimeType };
				this.put(key, val);
				return val;
			}
			const val: CachedPreview = { bytes: raw, mimeType: origMime };
			// Large raw fallbacks stay uncached in memory so a single unshrinkable file does not evict smaller previews.
			if (raw.byteLength <= PREVIEW_CACHE_MAX_RAW_FALLBACK_BYTES) this.put(key, val);
			return val;
		})().finally(() => {
			this.inflight.delete(key);
		});
		this.inflight.set(key, work);
		return work;
	}
}

const previewCache = new PreviewCache();

function etagMatches(header: string | string[] | undefined, etag: string): boolean {
	if (!header) return false;
	const raw = Array.isArray(header) ? header.join(",") : header;
	return raw.split(",").some((part) => part.trim() === etag || part.trim() === `W/${etag}` || part.trim() === "*");
}

/**
 * Read a file back for previews. Paths resolve against the session's working directory but are not confined to it
 * (see `safePath`): whoever holds a token can read any file the server user can, as the `read` tool already lets them.
 */
/** `dirsOf`: the folders a session's relative paths may be written against, first match wins (where it works now, then where it was made).
 *  `fallbackOf`: optional archived snapshot lookup used only when the original file is no longer on disk. */
export function registerFileRoutes(
	server: FastifyInstance,
	dirsOf: (sessionId: string) => string[] | undefined,
	fallbackOf?: (sessionId: string, path: string) => Promise<string | null>,
): void {
	const app = server.withTypeProvider<TypeBoxProvider>();

	app.get("/sessions/:id/files", {
		schema: { params: Type.Object({ id: Type.String() }), querystring: FileQuery, response: { ...errors(400, 401, 404, 413) } },
		handler: async (req, reply) => {
			const dirs = dirsOf(req.params.id);
			if (!dirs?.length) throw notFound("session");
			let abs = "";
			let info;
			for (const dir of dirs) {
				try { abs = safePath(dir, req.query.path); } catch (e) { throw badRequest((e as Error).message); }
				try { info = await stat(abs); } catch { continue; }
				if (info.isFile()) break;
				info = undefined;
			}
			// Only reveal the actual working file, never the internal archive fallback.
			const location = info && req.query.location ? encodeURIComponent(abs) : null;
			if (!info && fallbackOf) {
				const archived = await fallbackOf(req.params.id, req.query.path);
				if (archived) {
					try {
						const st = await stat(archived);
						if (st.isFile()) {
							abs = archived;
							info = st;
						}
					} catch {
						/* snapshot vanished concurrently */
					}
				}
			}
			if (!info) throw notFound("file");
			if (location && location.length <= 8192) reply.header("x-pipaya-file-path", location);
			const download = req.query.download === "1";
			if (!download && info.size > MAX_FILE_BYTES) throw new HttpError(413, "too_large", "file is too large to preview");

			const origMime = mimeOf(abs);
			if (download) reply.header("content-disposition", "attachment");
			const maxDim = download ? undefined : req.query.max;
			const usePreview = maxDim !== undefined && PREVIEW_MIME.has(origMime) && info.size > PREVIEW_MIN_BYTES;
			const fileVersion = `${info.mtimeMs}-${info.ctimeMs}-${info.ino}-${info.size}`;
			const etag = `"${fileVersion}${usePreview ? `-m${maxDim}` : ""}"`;

			if (etagMatches(req.headers["if-none-match"], etag)) {
				return reply
					.code(304)
					.header("etag", etag)
					.header("cache-control", FILE_CACHE_CONTROL)
					.send();
			}

			if (usePreview) {
				const body = await previewCache.getOrBuild(`${abs}\0${fileVersion}\0${maxDim}`, abs, origMime, maxDim);
				return reply
					.header("content-type", body.mimeType)
					.header("etag", etag)
					.header("cache-control", FILE_CACHE_CONTROL)
					.header("x-content-type-options", "nosniff")
					.header("content-security-policy", "sandbox; default-src 'none'")
					.send(body.bytes);
			}

			const rangeHeader = typeof req.headers.range === "string" ? req.headers.range : undefined;
			const range = parseByteRange(rangeHeader, info.size);
			if (range === "unsatisfiable") {
				return reply
					.code(416)
					.header("content-range", `bytes */${info.size}`)
					.header("accept-ranges", "bytes")
					.send();
			}
			if (range) {
				const length = range.end - range.start + 1;
				return reply
					.code(206)
					.header("content-type", origMime)
					.header("content-range", `bytes ${range.start}-${range.end}/${info.size}`)
					.header("content-length", String(length))
					.header("accept-ranges", "bytes")
					.header("etag", etag)
					.header("cache-control", FILE_CACHE_CONTROL)
					.header("x-content-type-options", "nosniff")
					.header("content-security-policy", "sandbox; default-src 'none'")
					.send(createReadStream(abs, { start: range.start, end: range.end }));
			}

			return reply
				.header("content-type", origMime)
				.header("content-length", String(info.size))
				.header("accept-ranges", "bytes")
				.header("etag", etag)
				.header("cache-control", FILE_CACHE_CONTROL)
				// bytes made by the user or the agent: never let a browser run them as a page
				.header("x-content-type-options", "nosniff")
				.header("content-security-policy", "sandbox; default-src 'none'")
				.send(info.size > STREAM_MIN_BYTES ? createReadStream(abs, { end: info.size - 1 }) : await readFile(abs));
		},
	});
}
