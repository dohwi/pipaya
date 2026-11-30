/**
 * Settings that belong to a SERVER: every client connected to that server shows the same value.
 * This engine keeps one local copy per server in step with `GET/PUT /client-settings/:key`:
 *
 *  - an edit is uploaded after a short debounce, so other devices see it within a second or so;
 *  - other devices hear about it on the event stream (`client_settings_updated`), no polling;
 *  - last write wins per key, by the time the user made the change (an offline edit keeps its time);
 *  - an edit that could not be uploaded stays marked and is retried on the next connect.
 *
 * It knows nothing about Svelte or the stores: the owner supplies one adapter per key.
 */

export type SyncKey = "favModels" | "favDirs" | "favSkills" | "extensions" | "extensionStates" | "notificationPolicy" | "sidebar";
export const SYNC_KEYS: readonly SyncKey[] = ["favModels", "favDirs", "favSkills", "extensions", "extensionStates", "notificationPolicy", "sidebar"];

export interface SyncAdapter {
	/** The local value to upload, or `undefined` when there is nothing worth uploading (an empty list on a fresh server). */
	read(): unknown;
	/** Show a value that came from the server. The engine does not treat anything done inside as a local edit. */
	apply(value: unknown): void;
	/** Optional fallback payload when an older server rejects a newer schema field with 400. */
	fallback?(value: unknown, err?: unknown): unknown;
	/** Called only after a `fallback` retry succeeds on the server. */
	onFallbackAccepted?(): void;
}

export interface StoredSetting {
	value: unknown;
	updatedAt: number;
}
export interface WrittenSetting extends StoredSetting {
	applied: boolean;
}

export interface SyncApi {
	clientSettings(signal?: AbortSignal, keys?: readonly SyncKey[]): Promise<{ settings: Record<string, StoredSetting> }>;
	clientSetting(key: string, signal?: AbortSignal): Promise<StoredSetting>;
	putClientSetting(key: string, value: unknown, at: number, origin: string, signal?: AbortSignal): Promise<WrittenSetting>;
}

/** The little bit of `Storage` the engine needs; tests pass a Map-backed one. */
export interface MetaStorage {
	getItem(key: string): string | null;
	setItem(key: string, value: string): void;
}

/**
 * What this device knows about a key. `at` is the time of the version it holds (the edit time while `dirty`).
 * `base` is the last time the server itself confirmed, so a "change" that turns out to be nothing can go back to it.
 */
interface Meta {
	at: number;
	dirty: boolean;
	base: number;
}

export interface SyncOptions {
	api: SyncApi;
	adapters: Partial<Record<SyncKey, SyncAdapter>>;
	storage: MetaStorage;
	/** Where the per-key bookkeeping lives, one per server */
	storageKey: string;
	/** This device's id, echoed in events so a device ignores its own writes */
	origin: string;
	/** Called after a `pull()` (initial or retried via `reconnect()`) finishes cleanly. */
	onPulled?: () => void;
	now?: () => number;
	debounceMs?: number;
	/** How long a single request may take before it counts as failed */
	timeoutMs?: number;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export class ServerSettingsSync {
	private meta: Partial<Record<SyncKey, Meta>> = {};
	/** JSON of the value the server is known to hold, so a no-op edit (or the echo of what we just applied) is never uploaded */
	private known: Partial<Record<SyncKey, string>> = {};
	private timers = new Map<SyncKey, ReturnType<typeof setTimeout>>();
	private chains = new Map<SyncKey, Promise<void>>();
	private eventChains = new Map<SyncKey, Promise<void>>();
	private revs = new Map<SyncKey, number>();
	private remoteRevs = new Map<SyncKey, number>();
	private needsRefetch = new Set<SyncKey>();
	private tieVerify = new Set<SyncKey>();
	private pulled = false;
	private applying = false;
	private dead = false;
	private readonly now: () => number;
	private readonly debounce: number;
	private readonly timeout: number;

	constructor(private o: SyncOptions) {
		this.now = o.now ?? Date.now;
		this.debounce = o.debounceMs ?? 400;
		this.timeout = o.timeoutMs ?? 8000;
		try {
			const raw: unknown = JSON.parse(o.storage.getItem(o.storageKey) ?? "{}");
			if (raw && typeof raw === "object" && !Array.isArray(raw)) {
				for (const key of SYNC_KEYS) {
					const m = (raw as Record<string, unknown>)[key] as Partial<Meta> | undefined;
					if (m && typeof m.at === "number") this.meta[key] = { at: m.at, dirty: m.dirty === true, base: typeof m.base === "number" ? m.base : m.dirty === true ? 0 : m.at };
				}
			}
		} catch {
			/* unreadable bookkeeping: treated as "never synced" */
		}
	}

	private save() {
		try {
			this.o.storage.setItem(this.o.storageKey, JSON.stringify(this.meta));
		} catch {
			/* best effort */
		}
	}

	private adapter(key: string): SyncAdapter | undefined {
		return (SYNC_KEYS as readonly string[]).includes(key) ? this.o.adapters[key as SyncKey] : undefined;
	}

	private show(key: SyncKey, value: unknown) {
		const a = this.adapter(key);
		if (!a) return;
		this.applying = true;
		try {
			a.apply(value);
		} finally {
			this.applying = false;
		}
		this.known[key] = JSON.stringify(value);
	}

	private within<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		const deadline = new Promise<never>((_, reject) => {
			timer = setTimeout(() => {
				controller.abort();
				reject(new Error("timeout"));
			}, this.timeout);
		});
		return Promise.race([task(controller.signal), deadline]).finally(() => clearTimeout(timer));
	}

	/** Run per key, one at a time, so an older upload can never land after a newer one. */
	private serial(key: SyncKey, job: () => Promise<void>): Promise<void> {
		const next = (this.chains.get(key) ?? Promise.resolve()).then(job, job);
		this.chains.set(key, next);
		// `.catch` on the copy only: the caller still sees the failure, the bookkeeping chain never reports an unhandled rejection
		void next
			.finally(() => {
				if (this.chains.get(key) === next) this.chains.delete(key);
			})
			.catch(() => {});
		return next;
	}

	/** Serialize `onEvent` fetches per key so same-ms SSE reads cannot complete out of order. */
	private serialEvent(key: SyncKey, job: () => Promise<void>): Promise<void> {
		const next = (this.eventChains.get(key) ?? Promise.resolve()).then(job, job);
		this.eventChains.set(key, next);
		void next
			.finally(() => {
				if (this.eventChains.get(key) === next) this.eventChains.delete(key);
			})
			.catch(() => {});
		return next;
	}

	/** The user changed `key` on this device. */
	changed(key: SyncKey) {
		if (this.dead || this.applying || !this.adapter(key)) return;
		this.revs.set(key, (this.revs.get(key) ?? 0) + 1);
		this.meta[key] = { at: this.now(), dirty: true, base: this.meta[key]?.base ?? 0 };
		this.save();
		clearTimeout(this.timers.get(key));
		this.timers.set(
			key,
			setTimeout(() => {
				this.timers.delete(key);
				void this.push(key).catch(() => {});
			}, this.debounce),
		);
	}

	/** Upload `key` now if it is marked as changed. Failures leave it marked; they are retried by `pull()`. */
	push(key: SyncKey): Promise<void> {
		return this.serial(key, async () => {
			const a = this.adapter(key);
			const m = this.meta[key];
			if (this.dead || !a || !m?.dirty) return;
			const value = a.read();
			if (value === undefined || same(value, this.known[key] === undefined ? undefined : JSON.parse(this.known[key]!))) {
				// nothing to say (or the server already holds exactly this): the mark can go
				if (value !== undefined) this.known[key] = JSON.stringify(value);
				this.meta[key] = { at: m.base, dirty: false, base: m.base };
				this.save();
				return;
			}
			const rev = this.revs.get(key) ?? 0;
			const remoteRev = this.remoteRevs.get(key) ?? 0;
			let sent = value;
			let res: WrittenSetting;
			let usedFallback = false;
			try {
				res = await this.within((signal) => this.o.api.putClientSetting(key, sent, m.at, this.o.origin, signal));
			} catch (err) {
				if (this.dead) return;
				const status = (err as { status?: unknown } | null)?.status;
				const alt = status === 400 ? a.fallback?.(value, err) : undefined;
				if (alt === undefined || same(alt, value)) throw err;
				sent = alt;
				res = await this.within((signal) => this.o.api.putClientSetting(key, sent, m.at, this.o.origin, signal));
				usedFallback = true;
			}
			if (this.dead) return;
			if (usedFallback) a.onFallbackAccepted?.();
			const cur = this.meta[key];
			const remoteMoved = (this.remoteRevs.get(key) ?? 0) !== remoteRev;
			const editedAgain = (this.revs.get(key) ?? 0) !== rev;
			// A newer remote event/pull already converged cleanly while this PUT was in flight: never downgrade it.
			if (remoteMoved && cur && !cur.dirty && cur.at >= res.updatedAt) {
				this.tieVerify.delete(key);
				return;
			}
			if (!res.applied) {
				this.tieVerify.delete(key);
				if (!remoteMoved || !cur || res.updatedAt >= cur.base) {
					this.known[key] = JSON.stringify(res.value);
				}
				if (editedAgain && cur?.dirty) {
					// Preserve the newer local edit's real timestamp (never inflate it to `res.updatedAt`):
					// if the remote value is strictly newer than even the newer local edit, remote still wins.
					if (cur.at >= res.updatedAt) {
						this.meta[key] = { at: cur.at, dirty: true, base: Math.max(cur.base, res.updatedAt) };
						this.save();
						return;
					}
					clearTimeout(this.timers.get(key));
					this.timers.delete(key);
				}
				// the server holds something newer than this edit: it wins
				this.remoteRevs.set(key, (this.remoteRevs.get(key) ?? 0) + 1);
				this.meta[key] = { at: res.updatedAt, dirty: false, base: res.updatedAt };
				this.save();
				if (!same(a.read(), res.value)) this.show(key, res.value);
				return;
			}
			// Mark this key as having advanced so a slow initial `pull()` that started earlier cannot revert this PUT.
			this.remoteRevs.set(key, (this.remoteRevs.get(key) ?? 0) + 1);
			if (!remoteMoved) this.known[key] = JSON.stringify(sent);
			// edited again while the request was in flight: that newer edit has its own push scheduled and keeps the mark
			if (editedAgain && cur?.dirty) {
				this.meta[key] = { at: cur.at, dirty: true, base: Math.max(cur.base, res.updatedAt) };
			} else if (!remoteMoved) {
				this.meta[key] = { at: res.updatedAt, dirty: false, base: res.updatedAt };
			}
			this.save();
			// If a same-ms tie SSE arrived while this PUT was still marked dirty, re-read the authoritative winner now.
			if (!editedAgain && this.tieVerify.delete(key)) {
				void this.refetchKey(key);
			}
		});
	}

	/** Re-read one key from the server (used after a tie-timestamp race or failed SSE GET on reconnect). */
	private async refetchKey(key: SyncKey): Promise<void> {
		if (this.dead || !this.adapter(key)) return;
		await this.serialEvent(key, async () => {
			if (this.dead || !this.adapter(key)) return;
			const remote = await this.within((signal) => this.o.api.clientSetting(key, signal)).catch(() => null);
			if (!remote || this.dead) {
				if (!this.dead) this.needsRefetch.add(key);
				return;
			}
			this.needsRefetch.delete(key);
			const m = this.meta[key];
			if (m?.dirty) {
				if (m.at >= remote.updatedAt) {
					if (remote.updatedAt >= m.base) this.known[key] = JSON.stringify(remote.value);
					return;
				}
				clearTimeout(this.timers.get(key));
				this.timers.delete(key);
			} else if (m && remote.updatedAt < m.at) {
				return;
			}
			this.remoteRevs.set(key, (this.remoteRevs.get(key) ?? 0) + 1);
			this.known[key] = JSON.stringify(remote.value);
			if (!same(this.adapter(key)!.read(), remote.value)) this.show(key, remote.value);
			this.meta[key] = { at: remote.updatedAt, dirty: false, base: remote.updatedAt };
			this.save();
		});
	}

	/**
	 * On every (re)connect: take what the server has, send what only this device has.
	 * Throws when the server cannot be read, so the caller can leave the local copy alone.
	 */
	async pull(): Promise<void> {
		const keys = SYNC_KEYS.filter((k) => this.adapter(k));
		const startRevs = new Map(keys.map((k) => [k, this.revs.get(k) ?? 0]));
		const startRemoteRevs = new Map(keys.map((k) => [k, this.remoteRevs.get(k) ?? 0]));
		const { settings } = await this.within((signal) => this.o.api.clientSettings(signal, keys));
		if (this.dead) return;
		this.pulled = true;
		const pushes: Promise<void>[] = [];
		for (const key of keys) {
			const a = this.adapter(key);
			if (!a) continue;
			const remote = settings[key];
			const m = this.meta[key];
			const concurrentChange =
				(this.remoteRevs.get(key) ?? 0) !== startRemoteRevs.get(key) ||
				(this.revs.get(key) ?? 0) !== startRevs.get(key);
			// A slow pull must never revert a newer SSE event OR a local edit/PUT that happened while the GET was in flight.
			if (concurrentChange && m && (!remote || remote.updatedAt <= m.at)) continue;
			this.needsRefetch.delete(key);
			if (remote && (!m || remote.updatedAt >= m.at)) this.known[key] = JSON.stringify(remote.value);
			if (m?.dirty) {
				if (remote && remote.updatedAt > m.at) {
					clearTimeout(this.timers.get(key));
					this.timers.delete(key);
					this.remoteRevs.set(key, (this.remoteRevs.get(key) ?? 0) + 1);
					this.show(key, remote.value); // someone else changed it later than our offline edit
					this.meta[key] = { at: remote.updatedAt, dirty: false, base: remote.updatedAt };
					this.save();
				} else pushes.push(this.push(key).catch(() => {}));
			} else if (remote) {
				this.remoteRevs.set(key, (this.remoteRevs.get(key) ?? 0) + 1);
				if (!same(a.read(), remote.value)) this.show(key, remote.value);
				this.meta[key] = { at: remote.updatedAt, dirty: false, base: remote.updatedAt };
				this.save();
			} else if (a.read() !== undefined) {
				// first contact with this server: what this device already had becomes the server's value
				this.meta[key] = { at: this.now(), dirty: true, base: 0 };
				this.save();
				pushes.push(this.push(key).catch(() => {}));
			}
		}
		await Promise.all(pushes);
		if (!this.dead) this.o.onPulled?.();
	}

	/** On a warm reconnect: complete initial pull if it never succeeded, otherwise refetch any missed SSE keys and flush dirty edits. */
	async reconnect(): Promise<void> {
		if (this.dead) return;
		if (!this.pulled) {
			await this.pull();
			return;
		}
		const missed = [...this.needsRefetch];
		await Promise.all([
			...missed.map((k) => this.refetchKey(k).catch(() => {})),
			this.flush().catch(() => {}),
		]);
	}

	/** `client_settings_updated` from the event stream. */
	async onEvent(data: { key?: unknown; updatedAt?: unknown; origin?: unknown }): Promise<void> {
		const key = data.key;
		if (this.dead || typeof key !== "string" || !this.adapter(key) || data.origin === this.o.origin) return;
		const k = key as SyncKey;
		const seen = this.meta[k];
		// Another device can write on the exact same millisecond (server accepts ties), so only skip strictly older events.
		if (typeof data.updatedAt === "number" && seen && !seen.dirty && data.updatedAt < seen.at) return;
		await this.serialEvent(k, async () => {
			if (this.dead || !this.adapter(k)) return;
			const remote = await this.within((signal) => this.o.api.clientSetting(k, signal)).catch(() => null);
			if (!remote || this.dead) {
				if (!this.dead) this.needsRefetch.add(k);
				return;
			}
			this.needsRefetch.delete(k);
			const m = this.meta[k];
			if (m?.dirty && m.at >= remote.updatedAt) {
				// Keep `known` fresh with what the server actually holds so a local revert back to a pre-remote value still uploads.
				if (remote.updatedAt >= m.base) this.known[k] = JSON.stringify(remote.value);
				// Exact same-ms tie while a local PUT is in flight: re-verify once the PUT finishes so server/client winners match.
				if (remote.updatedAt === m.at) this.tieVerify.add(k);
				return; // this device edited later; its upload wins
			}
			if (m && !m.dirty && remote.updatedAt < m.at) return;
			if (m?.dirty) {
				clearTimeout(this.timers.get(k));
				this.timers.delete(k);
			}
			this.remoteRevs.set(k, (this.remoteRevs.get(k) ?? 0) + 1);
			this.known[k] = JSON.stringify(remote.value);
			if (!same(this.adapter(k)!.read(), remote.value)) this.show(k, remote.value);
			this.meta[k] = { at: remote.updatedAt, dirty: false, base: remote.updatedAt };
			this.save();
		});
	}

	/** Upload everything still marked (the app is going away or the user pressed "sync now"). */
	async flush(): Promise<void> {
		for (const timer of this.timers.values()) clearTimeout(timer);
		this.timers.clear();
		await Promise.all(SYNC_KEYS.map((key) => this.push(key).catch(() => {})));
	}

	dispose() {
		this.dead = true;
		for (const timer of this.timers.values()) clearTimeout(timer);
		this.timers.clear();
	}
}

/** Mark `key` dirty directly in storage when an edit happens on a server with no live sync engine yet (offline/idle). */
export function markSyncDirty(storage: MetaStorage, storageKey: string, key: SyncKey, now = Date.now()): void {
	try {
		const raw: unknown = JSON.parse(storage.getItem(storageKey) ?? "{}");
		const map = raw && typeof raw === "object" && !Array.isArray(raw) ? { ...(raw as Record<string, Partial<Meta>>) } : {};
		const prev = map[key];
		const base = typeof prev?.base === "number" ? prev.base : prev?.dirty === true ? 0 : typeof prev?.at === "number" ? prev.at : 0;
		map[key] = { at: now, dirty: true, base };
		storage.setItem(storageKey, JSON.stringify(map));
	} catch {
		/* best effort */
	}
}

/** One-time copy of one key's sync metadata from a combined storage key to a dedicated one, preserving offline dirty marks. */
export function seedSyncKey(storage: MetaStorage, fromKey: string, toKey: string, key: SyncKey): void {
	try {
		if (storage.getItem(toKey) !== null) return;
		const raw: unknown = JSON.parse(storage.getItem(fromKey) ?? "null");
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
		const m = (raw as Record<string, Partial<Meta>>)[key];
		if (!m || typeof m.at !== "number") return;
		storage.setItem(toKey, JSON.stringify({ [key]: m }));
	} catch {
		/* best effort */
	}
}
