/** One message's media on one server/session. Pending slots share the same download and URL. */
export class MediaUrls {
	private readonly entries = new Map<string, Promise<string>>();
	private readonly urls = new Set<string>();
	private readonly lifetime = new AbortController();

	get(path: string, load: (signal: AbortSignal) => Promise<Blob>): Promise<string> {
		const hit = this.entries.get(path);
		if (hit) return hit;
		const signal = this.lifetime.signal;
		const pending = Promise.resolve().then(() => {
			signal.throwIfAborted();
			return load(signal);
		}).then((blob) => {
			signal.throwIfAborted(); // even if the fetch ignored cancellation, don't create an orphan URL
			const url = URL.createObjectURL(blob);
			this.urls.add(url);
			return url;
		}).catch((e: unknown) => { this.entries.delete(path); throw e; });
		this.entries.set(path, pending);
		return pending;
	}

	dispose() {
		this.lifetime.abort();
		for (const url of this.urls) URL.revokeObjectURL(url);
		this.urls.clear();
		this.entries.clear();
	}
}

const DEFAULT_MAX_CACHED = 240;
const DEFAULT_MAX_RETIRED = 24;
/** How many keys a failed prefetch is remembered for (kept to the size of the cache too); the oldest is forgotten first. */
const MAX_FAILURES = 240;
/** How long a first failure is left alone at least, so a stream of frames cannot retry it. */
const MIN_FAILURE_WAIT_MS = 1000;
/** The longest a key that keeps failing is left alone: a picture may appear at that path later. */
const MAX_FAILURE_WAIT_MS = 30_000;

export type MediaLoadResult =
	| Blob
	| { status: "not_modified"; etag?: string | null }
	| { status: "ok"; blob: Blob; etag?: string | null };

export type MediaLoader = (signal: AbortSignal, etag: string | null) => Promise<MediaLoadResult>;

interface CachedMedia {
	url: string;
	etag: string | null;
	/** Epoch ms when this entry was last confirmed fresh (0 = explicitly invalidated, must revalidate). */
	checkedAt: number;
}

/** A prefetch that failed: when it may be tried again, and how long to wait after it, which doubles while it keeps failing. */
interface FailedMedia {
	failedAt: number;
	waitMs: number;
}

interface InflightMedia {
	promise: Promise<string>;
	ctl: AbortController;
	/** Invalidation generation for this key when the fetch started; mismatch means a caller needing fresh data must not join it. */
	startRev: number;
	/** Active abortable callers waiting on this fetch. When it reaches 0 and `pinned` is false, the fetch is aborted. */
	waiters: number;
	/** True when an unscoped caller (no signal, or prefetch) also requested this key. */
	pinned: boolean;
}

function keySessionId(key: string): string | null {
	const first = key.indexOf("\0");
	if (first < 0) return null;
	const second = key.indexOf("\0", first + 1);
	if (second < 0) return null;
	return key.slice(first + 1, second);
}

/**
 * App-wide LRU cache of `blob:` object URLs with ETag revalidation so switching tabs, remounting Markdown after a
 * stream settles, or revisiting a session stays flicker-free while overwriting a file at the same path always surfaces
 * the new bytes instead of sticking on a stale preview.
 */
export class SharedMediaCache {
	private readonly resolved = new Map<string, CachedMedia>();
	private readonly inflight = new Map<string, InflightMedia>();
	private readonly listeners = new Map<string, Set<(url: string) => void>>();
	private readonly sessionInvalidationListeners = new Map<string, Set<() => void>>();
	/** Superseded `blob:` URLs kept briefly so active views/saves finish cleanly before revocation. */
	private readonly retired: string[] = [];
	/** Per-session invalidation revision so invalidating session B never marks session A's in-flight fetches stale. */
	private readonly sessionRev = new Map<string, number>();
	/** Global invalidation revision bumped by predicate-based `invalidate()`. */
	private globalRev = 0;
	/** Prefetches that failed, so a picture that does not load is not asked for on every streamed frame. */
	private readonly failures = new Map<string, FailedMedia>();
	private disposeRev = 0;
	private readonly maxRetired: number;

	constructor(
		private readonly maxEntries = DEFAULT_MAX_CACHED,
		private readonly now: () => number = Date.now,
	) {
		this.maxRetired = Math.max(1, Math.min(DEFAULT_MAX_RETIRED, maxEntries));
	}

	private revOf(key: string): number {
		const sid = keySessionId(key);
		return this.globalRev + (sid ? (this.sessionRev.get(sid) ?? 0) : 0);
	}

	/** A new view must not paint a known-stale URL. Already mounted views keep theirs until replacement. */
	peek(key: string): string | null {
		const entry = this.resolved.get(key);
		if (!entry?.checkedAt) return null;
		this.touch(key, entry);
		return entry.url;
	}

	/** Subscribe to replacement `blob:` URLs whenever `key` is updated to new bytes on disk. */
	subscribe(key: string, listener: (url: string) => void): () => void {
		let set = this.listeners.get(key);
		if (!set) {
			set = new Set();
			this.listeners.set(key, set);
		}
		set.add(listener);
		return () => {
			const cur = this.listeners.get(key);
			if (!cur) return;
			cur.delete(listener);
			if (cur.size === 0) this.listeners.delete(key);
		};
	}

	/**
	 * Return a fresh cached URL immediately, or fetch/revalidate if absent or invalidated.
	 * Unlike `revalidate`, an un-invalidated cache entry is returned without issuing a network request.
	 */
	get(key: string, load: MediaLoader, signal?: AbortSignal): Promise<string> {
		const entry = this.resolved.get(key);
		if (entry && entry.checkedAt > 0) {
			this.touch(key, entry);
			return Promise.resolve(entry.url);
		}
		return this.revalidate(key, load, signal, { minIntervalMs: 0 });
	}

	/**
	 * Revalidate `key` against the server using its stored ETag.
	 * - Within `minIntervalMs` of the last confirmed check (and not invalidated), returns the cached URL with no request.
	 * - On `not_modified` (304), keeps the existing `blob:` URL untouched (zero flicker, zero re-decode).
	 * - On `ok` (200) or raw `Blob`, installs a new `blob:` URL, retires the previous one, and notifies subscribers.
	 */
	revalidate(
		key: string,
		load: MediaLoader,
		signal?: AbortSignal,
		opts?: { minIntervalMs?: number },
	): Promise<string> {
		const minIntervalMs = opts?.minIntervalMs ?? 0;
		const existing = this.resolved.get(key);
		if (existing && existing.checkedAt > 0 && minIntervalMs > 0 && this.now() - existing.checkedAt < minIntervalMs) {
			this.touch(key, existing);
			return Promise.resolve(existing.url);
		}
		if (signal?.aborted) return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));

		let entry = this.inflight.get(key);
		const curRev = this.revOf(key);
		if (entry && (entry.ctl.signal.aborted || entry.startRev !== curRev)) {
			// An invalidation occurred after the in-flight request started; don't return potentially stale bytes.
			if (!entry.pinned && entry.waiters === 0) entry.ctl.abort();
			this.inflight.delete(key);
			entry = undefined;
		}
		if (!entry) {
			const ctl = new AbortController();
			const startRev = curRev;
			const startDisposeRev = this.disposeRev;
			const baseUrl = existing?.url ?? null;
			const sentEtag = existing?.etag ?? null;

			// A write can finish while a slot is still loading, before it has a DOM subscriber.
			// Follow the newer request (or restart this one) instead of publishing obsolete bytes.
			const latest = () => this.get(key, load, ctl.signal);
			const runLoad = async (): Promise<string> => {
				ctl.signal.throwIfAborted();
				if (this.revOf(key) !== startRev) return latest();
				let result: MediaLoadResult;
				try {
					result = await load(ctl.signal, sentEtag);
				} catch (error) {
					if (ctl.signal.aborted || this.disposeRev !== startDisposeRev || this.revOf(key) === startRev) throw error;
					return latest();
				}
				ctl.signal.throwIfAborted();
				if (this.disposeRev !== startDisposeRev) throw new DOMException("Aborted", "AbortError");
				if (this.revOf(key) !== startRev) return latest();

				if (!(result instanceof Blob) && result.status === "not_modified") {
					const cur = this.resolved.get(key);
					if (cur && baseUrl && cur.url === baseUrl) {
						cur.checkedAt = this.now();
						if (result.etag !== undefined && result.etag !== null) cur.etag = result.etag;
						this.touch(key, cur);
						return cur.url;
					}
					// The entry was evicted while the 304 was in flight; refetch unconditionally without If-None-Match.
					result = await load(ctl.signal, null);
					ctl.signal.throwIfAborted();
					if (this.disposeRev !== startDisposeRev) throw new DOMException("Aborted", "AbortError");
					if (this.revOf(key) !== startRev) return latest();
					if (!(result instanceof Blob) && result.status === "not_modified") {
						throw new Error("Media revalidation returned 304 with no cached entry");
					}
				}

				const blob = result instanceof Blob ? result : result.blob;
				const nextEtag = result instanceof Blob ? null : (result.etag ?? null);
				const prev = this.resolved.get(key);
				const checkedAt = this.now();
				// If a 200 came back with the exact same non-null ETag as the cached entry, keep the existing blob URL to avoid flicker.
				if (prev && nextEtag && prev.etag === nextEtag) {
					prev.checkedAt = checkedAt;
					this.touch(key, prev);
					return prev.url;
				}
				const url = URL.createObjectURL(blob);
				this.resolved.delete(key);
				this.resolved.set(key, { url, etag: nextEtag, checkedAt });
				if (prev && prev.url !== url) this.retire(prev.url);
				this.trim();
				if (!prev || prev.url !== url) this.notify(key, url);
				return url;
			};

			const promise = Promise.resolve()
				.then(runLoad)
				.then((url) => {
					this.failures.delete(key); // it loads again: the next prefetch may try at once
					return url;
				})
				.finally(() => {
					if (this.inflight.get(key)?.promise === promise) this.inflight.delete(key);
				});
			// Prevent unhandled rejection if all waiters aborted and detached before the fetch rejects.
			promise.catch(() => {});
			entry = { promise, ctl, startRev, waiters: 0, pinned: false };
			this.inflight.set(key, entry);
		}

		if (!signal) {
			entry.pinned = true;
			return entry.promise;
		}
		const active = entry;
		active.waiters++;
		return new Promise<string>((resolve, reject) => {
			let settled = false;
			const onAbort = () => {
				if (settled) return;
				settled = true;
				active.waiters--;
				if (active.waiters <= 0 && !active.pinned) active.ctl.abort(signal.reason);
				reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
			};
			signal.addEventListener("abort", onAbort, { once: true });
			active.promise.then(
				(url) => {
					if (settled) return;
					settled = true;
					signal.removeEventListener("abort", onAbort);
					resolve(url);
				},
				(err) => {
					if (settled) return;
					settled = true;
					signal.removeEventListener("abort", onAbort);
					reject(err);
				},
			);
		});
	}

	/**
	 * Start fetching or revalidating into the cache without throwing if it fails (used while a message streams).
	 * A failure is remembered per key and not retried for a while (the caller's interval, doubling up to 30 s): a picture
	 * that does not load must not be requested again on every frame. A success, `invalidate`, `invalidateSession`,
	 * `evictSession` and `dispose` forget it, and `get`/`revalidate` never consult it.
	 */
	prefetch(key: string, load: MediaLoader, opts?: { minIntervalMs?: number }): void {
		const pending = this.inflight.get(key);
		if (pending && !pending.ctl.signal.aborted && pending.startRev === this.revOf(key)) return;
		const failed = this.failures.get(key);
		if (failed && this.now() - failed.failedAt < failed.waitMs) return;
		const existing = this.resolved.get(key);
		if (existing && existing.checkedAt > 0) {
			const minIntervalMs = opts?.minIntervalMs;
			if (minIntervalMs === undefined || (minIntervalMs > 0 && this.now() - existing.checkedAt < minIntervalMs)) return;
		}
		void this.revalidate(key, load, undefined, { minIntervalMs: opts?.minIntervalMs ?? 0 }).catch((e: unknown) => {
			if ((e as Error | undefined)?.name === "AbortError") return; // stopped, not broken
			this.rememberFailure(key, opts?.minIntervalMs ?? 0);
		});
	}

	private rememberFailure(key: string, minIntervalMs: number): void {
		const failed = this.failures.get(key);
		const waitMs = Math.min(MAX_FAILURE_WAIT_MS, Math.max(MIN_FAILURE_WAIT_MS, minIntervalMs, (failed?.waitMs ?? 0) * 2));
		this.failures.delete(key); // reinserted last: the map keeps the oldest forgotten first
		this.failures.set(key, { failedAt: this.now(), waitMs });
		while (this.failures.size > Math.min(MAX_FAILURES, this.maxEntries)) {
			const oldest = this.failures.keys().next().value;
			if (oldest === undefined) break;
			this.failures.delete(oldest);
		}
	}

	/** Forget remembered prefetch failures of the keys the predicate picks (the file may exist by now). */
	private forgetFailures(predicate: (key: string) => boolean): void {
		for (const key of [...this.failures.keys()]) if (predicate(key)) this.failures.delete(key);
	}

	/**
	 * Mark matching entries stale so the next `get`, `revalidate`, or `prefetch` checks the server immediately, while
	 * keeping existing `blob:` URLs visible until replacement bytes arrive.
	 */
	invalidate(predicate: (key: string) => boolean): void {
		this.globalRev += 1;
		for (const [key, entry] of this.resolved) {
			if (predicate(key)) entry.checkedAt = 0;
		}
		this.forgetFailures(predicate);
	}

	/** Subscribe to session-level invalidations (e.g. `workspace_changed` / `run_finished`) to refresh visible previews. */
	onSessionInvalidate(sessionId: string, listener: () => void): () => void {
		let set = this.sessionInvalidationListeners.get(sessionId);
		if (!set) {
			set = new Set();
			this.sessionInvalidationListeners.set(sessionId, set);
		}
		set.add(listener);
		return () => {
			const cur = this.sessionInvalidationListeners.get(sessionId);
			if (!cur) return;
			cur.delete(listener);
			if (cur.size === 0) this.sessionInvalidationListeners.delete(sessionId);
		};
	}

	/** Mark all cached entries belonging to `sessionId` stale (keys shaped `${base}\0${sessionId}\0...`). */
	invalidateSession(sessionId: string): void {
		if (!sessionId) return;
		this.sessionRev.set(sessionId, (this.sessionRev.get(sessionId) ?? 0) + 1);
		for (const [key, entry] of this.resolved) {
			if (keySessionId(key) === sessionId) entry.checkedAt = 0;
		}
		this.forgetFailures((key) => keySessionId(key) === sessionId);
		const set = this.sessionInvalidationListeners.get(sessionId);
		if (!set?.size) return;
		for (const listener of [...set]) {
			try {
				listener();
			} catch {
				/* isolate subscriber errors */
			}
		}
	}

	/** Drop and revoke every cached entry belonging to a deleted session. */
	evictSession(sessionId: string): void {
		if (!sessionId) return;
		this.sessionRev.delete(sessionId);
		for (const [key, entry] of [...this.inflight]) {
			if (keySessionId(key) === sessionId) {
				entry.ctl.abort();
				this.inflight.delete(key);
			}
		}
		for (const [key, entry] of [...this.resolved]) {
			if (keySessionId(key) === sessionId) {
				this.resolved.delete(key);
				URL.revokeObjectURL(entry.url);
			}
		}
		this.forgetFailures((key) => keySessionId(key) === sessionId);
		for (const key of [...this.listeners.keys()]) {
			if (keySessionId(key) === sessionId) this.listeners.delete(key);
		}
		this.sessionInvalidationListeners.delete(sessionId);
	}

	private touch(key: string, entry: CachedMedia): void {
		this.resolved.delete(key);
		this.resolved.set(key, entry);
	}

	private notify(key: string, url: string): void {
		const set = this.listeners.get(key);
		if (!set?.size) return;
		for (const listener of [...set]) {
			try {
				listener(url);
			} catch {
				/* isolate subscriber errors */
			}
		}
	}

	private retire(url: string): void {
		this.retired.push(url);
		while (this.retired.length > this.maxRetired) {
			const old = this.retired.shift();
			if (old) URL.revokeObjectURL(old);
		}
	}

	private trim(): void {
		while (this.resolved.size > this.maxEntries) {
			const oldest = this.resolved.keys().next().value;
			if (oldest === undefined) break;
			const entry = this.resolved.get(oldest)!;
			this.resolved.delete(oldest);
			URL.revokeObjectURL(entry.url);
		}
	}

	dispose(): void {
		this.disposeRev += 1;
		this.globalRev += 1;
		this.sessionRev.clear();
		for (const entry of this.inflight.values()) entry.ctl.abort();
		for (const entry of this.resolved.values()) URL.revokeObjectURL(entry.url);
		for (const url of this.retired) URL.revokeObjectURL(url);
		this.resolved.clear();
		this.inflight.clear();
		this.listeners.clear();
		this.sessionInvalidationListeners.clear();
		this.failures.clear();
		this.retired.length = 0;
	}
}

export const sharedMedia = new SharedMediaCache();
