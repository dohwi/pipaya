import { previewImage } from "./image-resize.ts";

/** Images larger than this are downscaled when requested with `?max=` for fast inline preview. */
export const PREVIEW_MIN_BYTES = 100 * 1024;
const PREVIEW_CACHE_MAX_ENTRIES = 80;
const PREVIEW_CACHE_MAX_BYTES = 24 * 1024 * 1024;
const PREVIEW_CACHE_MAX_RAW_FALLBACK_BYTES = 4 * 1024 * 1024;

export function etagMatches(header: string | string[] | undefined, etag: string): boolean {
	if (!header) return false;
	const raw = Array.isArray(header) ? header.join(",") : header;
	return raw.split(",").some((part) => part.trim() === etag || part.trim() === `W/${etag}` || part.trim() === "*");
}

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

	async getOrBuild(source: string, load: () => Buffer | Promise<Buffer>, origMime: string, maxDim: number): Promise<CachedPreview> {
		const key = `${source}\0${maxDim}`;
		const hit = this.entries.get(key);
		if (hit) return this.touch(key, hit);
		const pending = this.inflight.get(key);
		if (pending) return pending;
		const work = (async (): Promise<CachedPreview> => {
			const raw = await load();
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

export const previewCache = new PreviewCache();
