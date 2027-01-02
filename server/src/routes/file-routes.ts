import type { FastifyInstance } from "fastify";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import Type from "typebox";
import { badRequest, HttpError, notFound } from "../errors.ts";
import { etagMatches, previewCache, PREVIEW_MIN_BYTES } from "../preview-cache.ts";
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

const PREVIEW_MIME = new Set(["image/png", "image/jpeg", "image/webp", "image/bmp"]);
// Always revalidate with ETag (`If-None-Match` -> 304) so overwriting a file at the same path never serves a stale preview.
const FILE_CACHE_CONTROL = "private, no-cache";

export const FileQuery = Type.Object({
	download: Type.Optional(Type.Literal("1")),
	snapshot: Type.Optional(Type.String({ pattern: "^[0-9]{1,16}-[0-9]{1,16}$" })),
	location: Type.Optional(Type.Literal("1")),
	path: Type.String({ minLength: 1, description: "Relative to the session's working directory, or absolute" }),
	max: Type.Optional(Type.Integer({ minimum: 64, maximum: 4096, description: "Optional max dimension in pixels for raster image previews" })),
});

/**
 * Read a file back for previews. Paths resolve against the session's working directory but are not confined to it
 * (see `safePath`): whoever holds a token can read any file the server user can, as the `read` tool already lets them.
 */
/** `dirsOf`: the folders a session's relative paths may be written against, first match wins (where it works now, then where it was made).
 *  `fallbackOf`: optional archived snapshot lookup preferred for message images, otherwise used only when the file is missing. */
export function registerFileRoutes(
	server: FastifyInstance,
	dirsOf: (sessionId: string) => string[] | undefined,
	fallbackOf?: (sessionId: string, path: string, snapshot?: string, dirs?: readonly string[]) => Promise<string | null>,
): void {
	const app = server.withTypeProvider<TypeBoxProvider>();

	app.get("/sessions/:id/files", {
		schema: { params: Type.Object({ id: Type.String() }), querystring: FileQuery, response: { ...errors(400, 401, 404, 413) } },
		handler: async (req, reply) => {
			const dirs = dirsOf(req.params.id);
			if (!dirs?.length) throw notFound("session");
			const { path, snapshot } = req.query;
			const archived = snapshot && await fallbackOf?.(req.params.id, path, snapshot, dirs);
			let abs = archived || "";
			let info = abs ? await stat(abs).catch(() => undefined) : undefined;
			let location: string | undefined;
			if (!info?.isFile()) {
				info = undefined;
				for (const dir of dirs) {
					try { abs = safePath(dir, path); } catch (e) { throw badRequest((e as Error).message); }
					const st = await stat(abs).catch(() => undefined);
					if (!st?.isFile()) continue;
					info = st;
					if (req.query.location) location = encodeURIComponent(abs);
					break;
				}
			}
			if (!info && !snapshot && fallbackOf) {
				abs = await fallbackOf(req.params.id, path) ?? "";
				const st = abs ? await stat(abs).catch(() => undefined) : undefined;
				if (st?.isFile()) info = st;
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
				const body = await previewCache.getOrBuild(`${abs}\0${fileVersion}`, () => readFile(abs), origMime, maxDim);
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
