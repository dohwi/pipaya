import { PORTABLE_KEYS, type PortableKey } from "@shared/portable-prefs";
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

export type SyncKey = "favModels" | "favDirs" | "favSkills" | "extensions" | "extensionStates" | "notificationPolicy" | "sidebar" | PortableKey;
export const SYNC_KEYS: readonly SyncKey[] = ["favModels", "favDirs", "favSkills", "extensions", "extensionStates", "notificationPolicy", "sidebar", ...PORTABLE_KEYS];

export interface SyncAdapter {
	/** The local value to upload, or `undefined` when there is nothing worth uploading on first contact. Pass `includeEmpty = true` when pushing a deletion over an already-synced server record. */
	read(includeEmpty?: boolean): unknown;
	/** Show a value that came from the server. The engine does not treat anything done inside as a local edit. */
	apply(value: unknown): void;
	/** Optional fallback payload when an older server rejects a newer schema field with 400. */
	fallback?(value: unknown, err?: unknown): unknown;
	/** Optional hook called right before pushing a winning dirty edit (or folding server-merged keys from `res.value` vs `sentValue` into a pending re-edit). */
	beforeDirtyPush?(remoteValue: unknown, sentValue?: unknown): void;
	/** Called when `applyRemote` matches the local value (or a rejected PUT returns a newer remote snapshot) to confirm migration completion. */
	onRemoteMatched?(remoteValue: unknown, sentValue?: unknown): void;
	/** When true, defer `push()` until initial `pull()` has completed so legacy migration merges remote state before any PUT. */
	deferPush?(): boolean;
	/** Optional extra options passed on PUT (e.g. atomic `mergeProjectNames` during legacy upgrade migration). */
	putExtra?(): { mergeProjectNames?: boolean; createOnly?: boolean } | undefined;
	/** Called after a PUT finishes (`applied` true/false) so one-shot migration flags can clear. */
	onPutSettled?(applied: boolean, serverValue: unknown): void;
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
	putClientSetting(
		key: string,
		value: unknown,
		at: number,
		origin: string,
		signal?: AbortSignal,
		extra?: { mergeProjectNames?: boolean; createOnly?: boolean },
	): Promise<WrittenSetting>;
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
	pendingTieSent?: unknown;
}

/** Local defaults (or edits while joining offline) must not replace an existing group before our first read. */
function joiningGroup(key: SyncKey, m: Meta) {
	return !m.base && PORTABLE_KEYS.includes(key as PortableKey);
}

export interface SyncOptions {
	api: SyncApi;
	adapters: Partial<Record<SyncKey, SyncAdapter>>;
	storage: MetaStorage;
	/** Where the per-key bookkeeping lives, one per server */
	storageKey: string;
	/** This device's id, echoed in events so a device ignores its own writes */
	origin: string;
	/** Called after a `pull()` (initial or retried via `reconnect()`) finishes cleanly, with the keys actually synced by that pull. */
	onPulled?: (syncedKeys: ReadonlySet<SyncKey>) => void;
	/** Called after any remote value for `key` is applied (`pull`, `onEvent`, `refetchKey`, or rejected PUT) and metadata is saved. */
	onApplied?: (key: SyncKey) => void;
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
	private writeRevs = new Map<SyncKey, number>();
	private refetchSeq = new Map<SyncKey, number>();
	private inFlightPuts = new Map<SyncKey, number>();
	private needsRefetch = new Set<SyncKey>();
	private tieVerifyAt = new Map<SyncKey, number>();
	private sseSeq = new Map<SyncKey, number>();
	private eventArrivalSeq = new Map<SyncKey, number>();
	private tieSeq = new Map<SyncKey, number>();
	private pendingTie = new Map<SyncKey, { sent: unknown; seq: number }>();
	private keyPulled = new Set<SyncKey>();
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
					if (m && typeof m.at === "number") {
						const entry: Meta = {
							at: m.at,
							dirty: m.dirty === true,
							base: typeof m.base === "number" ? m.base : m.dirty === true ? 0 : m.at,
							...(m.pendingTieSent !== undefined ? { pendingTieSent: m.pendingTieSent } : {}),
						};
						this.meta[key] = entry;
						if (entry.pendingTieSent !== undefined) {
							this.pendingTie.set(key, { sent: entry.pendingTieSent, seq: 0 });
						}
					}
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
		const prev = this.meta[key];
		this.meta[key] = {
			at: this.now(),
			dirty: true,
			base: prev?.base ?? 0,
			...(prev?.pendingTieSent !== undefined ? { pendingTieSent: prev.pendingTieSent } : {}),
		};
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

	/** Commit a winning remote value and notify `onApplied` after metadata is clean so follow-up migrations can mark dirty safely. */
	private applyRemote(key: SyncKey, value: unknown, updatedAt: number): void {
		const a = this.adapter(key);
		if (!a) return;
		this.keyPulled.add(key);
		this.remoteRevs.set(key, (this.remoteRevs.get(key) ?? 0) + 1);
		this.sseSeq.set(key, (this.sseSeq.get(key) ?? 0) + 1);
		this.known[key] = JSON.stringify(value);
		const changed = !same(a.read(), value);
		if (changed) this.show(key, value);
		else a.onRemoteMatched?.(value);
		this.meta[key] = { at: updatedAt, dirty: false, base: updatedAt };
		this.save();
		if (changed) this.o.onApplied?.(key);
	}

	/** Upload `key` now if it is marked as changed. Failures leave it marked; they are retried by `pull()`. */
	push(key: SyncKey): Promise<void> {
		return this.serial(key, async () => {
			const a = this.adapter(key);
			const m = this.meta[key];
			if (this.dead || !a || !m?.dirty) return;
			// Do not let an early local edit PUT (timer or flush) outrun remote confirmation for this specific key,
			// or overwrite the server while an earlier same-ms tie is waiting for refetch confirmation.
			if ((!this.keyPulled.has(key) && a.deferPush?.()) || this.pendingTie.has(key)) return;
			const hadRemote = m.base > 0 || this.known[key] !== undefined;
			const value = a.read(hadRemote);
			const extra = !hadRemote && joiningGroup(key, m) ? { createOnly: true } : a.putExtra?.();
			if (
				!extra?.mergeProjectNames &&
				(value === undefined || same(value, this.known[key] === undefined ? undefined : JSON.parse(this.known[key]!)))
			) {
				// nothing to say (or the server already holds exactly this): the mark can go
				if (value !== undefined) this.known[key] = JSON.stringify(value);
				this.tieVerifyAt.delete(key);
				this.meta[key] = { at: m.base, dirty: false, base: m.base };
				this.save();
				return;
			}
			if (value === undefined) return;
			const rev = this.revs.get(key) ?? 0;
			const remoteRev = this.remoteRevs.get(key) ?? 0;
			let sent = value;
			let res: WrittenSetting;
			let usedFallback = false;
			this.inFlightPuts.set(key, (this.inFlightPuts.get(key) ?? 0) + 1);
			try {
				try {
					res = await this.within((signal) => this.o.api.putClientSetting(key, sent, m.at, this.o.origin, signal, extra));
				} catch (err) {
					if (this.dead) return;
					const status = (err as { status?: unknown } | null)?.status;
					const alt = status === 400 ? a.fallback?.(value, err) : undefined;
					if (alt === undefined || same(alt, value)) throw err;
					sent = alt;
					res = await this.within((signal) => this.o.api.putClientSetting(key, sent, m.at, this.o.origin, signal));
					usedFallback = true;
				}
			} finally {
				const n = (this.inFlightPuts.get(key) ?? 1) - 1;
				if (n <= 0) this.inFlightPuts.delete(key);
				else this.inFlightPuts.set(key, n);
			}
			if (this.dead) return;
			if (usedFallback) a.onFallbackAccepted?.();
			this.writeRevs.set(key, (this.writeRevs.get(key) ?? 0) + 1);
			const tieAt = this.tieVerifyAt.get(key);
			this.tieVerifyAt.delete(key);
			let cur = this.meta[key];
			const remoteMoved = (this.remoteRevs.get(key) ?? 0) !== remoteRev;
			// A newer remote event/pull already converged cleanly while this PUT was in flight: never downgrade it.
			if (remoteMoved && cur && !cur.dirty && cur.at >= res.updatedAt) {
				a.onPutSettled?.(res.applied, res.value);
				return;
			}
			let remoteForMerge: unknown = res.value;
			let remoteForMergeAt = res.updatedAt;
			let usedAuthoritative = false;
			let tieUnresolved = false;
			const knownVal = this.known[key] !== undefined ? (JSON.parse(this.known[key]) as unknown) : undefined;
			if (cur && cur.base > res.updatedAt && knownVal !== undefined) {
				remoteForMerge = knownVal;
				remoteForMergeAt = cur.base;
				usedAuthoritative = true;
			} else if (tieAt !== undefined && tieAt >= res.updatedAt && (knownVal === undefined || !same(knownVal, res.value))) {
				// An SSE arrived while this PUT was in flight at a timestamp >= what the server stamped on our PUT
				// with a different payload (e.g. same-millisecond concurrent write): resolve the authoritative winner
				// synchronously inside `serial(key)` before merging or letting any queued PUT #2 proceed.
				for (let attempt = 0; attempt < 2; attempt++) {
					const startSseSeq = this.sseSeq.get(key) ?? 0;
					const startArrival = this.eventArrivalSeq.get(key) ?? 0;
					const latest = await this.within((signal) => this.o.api.clientSetting(key, signal)).catch(() => null);
					if (this.dead) return;
					cur = this.meta[key];
					if (!latest) {
						this.needsRefetch.add(key);
						this.refetchSeq.set(key, (this.refetchSeq.get(key) ?? 0) + 1);
						tieUnresolved = true;
						break;
					}
					const arrivalRaced = (this.eventArrivalSeq.get(key) ?? 0) !== startArrival;
					const sseRaced = (this.sseSeq.get(key) ?? 0) !== startSseSeq || arrivalRaced;
					if (!sseRaced && (!cur || latest.updatedAt >= cur.base)) {
						remoteForMerge = latest.value;
						remoteForMergeAt = latest.updatedAt;
						this.known[key] = JSON.stringify(latest.value);
						usedAuthoritative = true;
						break;
					}
					if (!arrivalRaced && cur && latest.updatedAt > cur.base) {
						remoteForMerge = latest.value;
						remoteForMergeAt = latest.updatedAt;
						this.known[key] = JSON.stringify(latest.value);
						usedAuthoritative = true;
						break;
					}
					// A same-or-newer SSE finished while our confirmation GET was in flight: never downgrade `known`
					// or guess the winner from completion order; retry once, and if it still races leave the tie unresolved.
					if (attempt === 1) {
						this.needsRefetch.add(key);
						this.refetchSeq.set(key, (this.refetchSeq.get(key) ?? 0) + 1);
						tieUnresolved = true;
					}
				}
			}
			const remoteMovedNow = (this.remoteRevs.get(key) ?? 0) !== remoteRev;
			const editedAgain = (this.revs.get(key) ?? 0) !== rev;
			if (remoteMovedNow && cur && !cur.dirty && cur.at >= remoteForMergeAt) {
				a.onPutSettled?.(res.applied, remoteForMerge);
				return;
			}
			if (tieUnresolved) {
				// Could not confirm the authoritative tie winner from the server: persist `sent`, keep pending edits and
				// migration flags, and block subsequent PUTs until a fresh `refetchKey`/`onEvent`/`pull` confirms the winner.
				const seq = (this.tieSeq.get(key) ?? 0) + 1;
				this.tieSeq.set(key, seq);
				this.pendingTie.set(key, { sent, seq });
				const nextBase = Math.max(cur?.base ?? 0, res.updatedAt);
				if (editedAgain && cur?.dirty) {
					this.meta[key] = { at: cur.at, dirty: true, base: nextBase, pendingTieSent: sent };
				} else if (!remoteMovedNow) {
					this.meta[key] = { at: nextBase, dirty: false, base: nextBase, pendingTieSent: sent };
				}
				this.save();
				return;
			}
			if (!res.applied) {
				if (!usedAuthoritative && (!cur || res.updatedAt >= cur.base)) {
					this.known[key] = JSON.stringify(res.value);
				}
				if (editedAgain && cur?.dirty) {
					// Preserve the newer local edit's real timestamp (never inflate it to `remoteForMergeAt`):
					// if the remote value is strictly newer than even the newer local edit, remote still wins.
					if (cur.at >= remoteForMergeAt) {
						if (!same(remoteForMerge, sent) && a.beforeDirtyPush) {
							this.applying = true;
							try {
								a.beforeDirtyPush(remoteForMerge, sent);
							} finally {
								this.applying = false;
							}
						}
						a.onRemoteMatched?.(remoteForMerge, sent);
						this.meta[key] = { at: cur.at, dirty: true, base: Math.max(cur.base, remoteForMergeAt) };
						this.save();
						return;
					}
					clearTimeout(this.timers.get(key));
					this.timers.delete(key);
				}
				if (cur && cur.base > remoteForMergeAt) {
					void this.refetchKey(key);
					return;
				}
				// the server holds something newer than this edit: it wins. Keep migration merge armed during applyRemote
				// so any unmigrated local keys can re-trigger migration if the server lacked mergeProjectNames support.
				this.applyRemote(key, remoteForMerge, remoteForMergeAt);
				if (!this.meta[key]?.dirty) a.onPutSettled?.(false, remoteForMerge);
				return;
			}
			// Mark this key as having advanced so a slow initial `pull()` that started earlier cannot revert this PUT.
			this.remoteRevs.set(key, (this.remoteRevs.get(key) ?? 0) + 1);
			const serverMerged = !same(remoteForMerge, sent);
			if (!remoteMovedNow && !usedAuthoritative && (!cur || res.updatedAt >= cur.base)) {
				this.known[key] = JSON.stringify(res.value);
			}
			// edited again while the request was in flight: fold any server-merged keys into the pending local edit
			// BEFORE clearing one-shot migration flags via `onPutSettled`.
			if (editedAgain && cur?.dirty) {
				if (cur.at < remoteForMergeAt) {
					clearTimeout(this.timers.get(key));
					this.timers.delete(key);
					this.applyRemote(key, remoteForMerge, remoteForMergeAt);
					if (!this.meta[key]?.dirty) a.onPutSettled?.(true, remoteForMerge);
					return;
				}
				if (serverMerged && a.beforeDirtyPush) {
					this.applying = true;
					try {
						a.beforeDirtyPush(remoteForMerge, sent);
					} finally {
						this.applying = false;
					}
				}
				a.onPutSettled?.(true, remoteForMerge);
				this.meta[key] = { at: cur.at, dirty: true, base: Math.max(cur.base, remoteForMergeAt) };
				this.save();
			} else if (!remoteMovedNow) {
				if (remoteForMergeAt > res.updatedAt || !same(remoteForMerge, res.value)) {
					this.applyRemote(key, remoteForMerge, remoteForMergeAt);
					if (!this.meta[key]?.dirty) a.onPutSettled?.(true, remoteForMerge);
				} else {
					a.onPutSettled?.(true, res.value);
					if (serverMerged && !same(a.read(), res.value)) this.show(key, res.value);
					this.meta[key] = { at: res.updatedAt, dirty: false, base: res.updatedAt };
					this.save();
				}
			} else {
				a.onPutSettled?.(true, remoteForMerge);
			}
		});
	}

	/** Re-read one key from the server (used after a tie-timestamp race or failed SSE GET on reconnect). */
	private async refetchKey(key: SyncKey): Promise<void> {
		if (this.dead || !this.adapter(key)) return;
		await this.serialEvent(key, async () => {
			const a = this.adapter(key);
			if (this.dead || !a) return;
			const startWriteRev = this.writeRevs.get(key) ?? 0;
			const startTieSeq = this.tieSeq.get(key) ?? 0;
			const startArrival = this.eventArrivalSeq.get(key) ?? 0;
			const startRefetch = this.refetchSeq.get(key) ?? 0;
			const remote = await this.within((signal) => this.o.api.clientSetting(key, signal)).catch(() => null);
			if (!remote || this.dead) {
				if (!this.dead) {
					this.needsRefetch.add(key);
					this.refetchSeq.set(key, (this.refetchSeq.get(key) ?? 0) + 1);
				}
				return;
			}
			// A newer SSE arrived while this refetch GET was in flight and is already queued behind us in `serialEvent`.
			if (startArrival !== (this.eventArrivalSeq.get(key) ?? 0)) return;
			const m = this.meta[key];
			const tieEntry = this.pendingTie.get(key);
			const hasPendingTie =
				!!tieEntry &&
				startTieSeq === tieEntry.seq &&
				startWriteRev === (this.writeRevs.get(key) ?? 0) &&
				(!m || remote.updatedAt >= m.base);
			if (tieEntry && !hasPendingTie) return;
			if ((this.refetchSeq.get(key) ?? 0) === startRefetch) this.needsRefetch.delete(key);
			const wasDeferred = !this.keyPulled.has(key);
			const pendingSent = hasPendingTie ? tieEntry.sent : undefined;
			if (hasPendingTie) {
				this.pendingTie.delete(key);
				if (m?.pendingTieSent !== undefined) {
					const { pendingTieSent: _, ...rest } = m;
					this.meta[key] = rest;
					this.save();
				}
			}
			const curM = this.meta[key];
			this.keyPulled.add(key);
			if (curM?.dirty) {
				if (curM.at >= remote.updatedAt && !joiningGroup(key, curM)) {
					if (remote.updatedAt >= curM.base) {
						this.known[key] = JSON.stringify(remote.value);
						this.sseSeq.set(key, (this.sseSeq.get(key) ?? 0) + 1);
						if (remote.updatedAt > curM.base) {
							this.meta[key] = { ...curM, base: remote.updatedAt };
							this.save();
						}
					}
					if ((wasDeferred || hasPendingTie) && a.beforeDirtyPush) {
						this.applying = true;
						try {
							a.beforeDirtyPush(remote.value, pendingSent);
						} finally {
							this.applying = false;
						}
					}
					if (hasPendingTie) a.onRemoteMatched?.(remote.value, pendingSent);
					if ((this.inFlightPuts.get(key) ?? 0) > 0) {
						this.tieVerifyAt.set(key, Math.max(this.tieVerifyAt.get(key) ?? 0, remote.updatedAt));
					} else if (wasDeferred || hasPendingTie) {
						clearTimeout(this.timers.get(key));
						this.timers.delete(key);
						await this.push(key).catch(() => {});
					}
					return;
				}
				clearTimeout(this.timers.get(key));
				this.timers.delete(key);
			} else if (m) {
				if (remote.updatedAt < m.at) return;
				// A local PUT completed while this GET was in flight at the same server timestamp: re-read instead of applying stale GET.
				if (remote.updatedAt === m.at && (this.writeRevs.get(key) ?? 0) !== startWriteRev) {
					void this.refetchKey(key);
					return;
				}
			}
			this.applyRemote(key, remote.value, remote.updatedAt);
			if (hasPendingTie && !this.meta[key]?.dirty) a.onRemoteMatched?.(remote.value, pendingSent);
			if (!this.dead) this.o.onPulled?.(new Set([key]));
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
		const startWriteRevs = new Map(keys.map((k) => [k, this.writeRevs.get(k) ?? 0]));
		const startTieSeq = new Map(keys.map((k) => [k, this.tieSeq.get(k) ?? 0]));
		const startArrival = new Map(keys.map((k) => [k, this.eventArrivalSeq.get(k) ?? 0]));
		const startBase = new Map(keys.map((k) => [k, this.meta[k]?.base ?? 0]));
		const startRefetch = new Map(keys.map((k) => [k, this.refetchSeq.get(k) ?? 0]));
		const { settings } = await this.within((signal) => this.o.api.clientSettings(signal, keys));
		if (this.dead) return;
		this.pulled = true;
		const syncedKeys = new Set<SyncKey>();
		const pushes: Promise<void>[] = [];
		for (const key of keys) {
			const a = this.adapter(key);
			if (!a) continue;
			const remote = settings[key];
			const m = this.meta[key];
			const concurrentEventFailed = (this.refetchSeq.get(key) ?? 0) !== startRefetch.get(key);
			const concurrentEventArrived = (this.eventArrivalSeq.get(key) ?? 0) !== startArrival.get(key);
			const remoteMovedDuringPull = (this.remoteRevs.get(key) ?? 0) !== startRemoteRevs.get(key);
			const baseMovedDuringPull = (m?.base ?? 0) > (startBase.get(key) ?? 0);
			const concurrentChange = remoteMovedDuringPull || (this.revs.get(key) ?? 0) !== startRevs.get(key);
			const tieEntry = this.pendingTie.get(key);
			const hasPendingTie =
				!!tieEntry &&
				startTieSeq.get(key) === tieEntry.seq &&
				startWriteRevs.get(key) === (this.writeRevs.get(key) ?? 0) &&
				!concurrentEventArrived &&
				(!m || !remote || remote.updatedAt >= m.base);
			// A failed SSE GET or a newer SSE event arrived while this pull was in flight: defer to that event's fresher GET/refetch.
			if (concurrentEventFailed || concurrentEventArrived) continue;
			// An unresolved tie was armed after this pull started (or pull read an older snapshot than base): leave it armed.
			if (tieEntry && !hasPendingTie) continue;
			// A newer remote snapshot already landed while this pull was in flight (via applyRemote, accepted PUT, or an
			// SSE/refetch that advanced `m.base`): never feed this older pull snapshot into `applyRemote` or `beforeDirtyPush`.
			if ((remoteMovedDuringPull || baseMovedDuringPull) && m && (!remote || remote.updatedAt <= m.base)) continue;
			// A slow pull must never revert a completed PUT that converged cleanly while the GET was in flight.
			if (concurrentChange && m && !m.dirty && (!remote || remote.updatedAt <= m.at)) continue;
			const wasDeferred = !this.keyPulled.has(key);
			const pendingSent = hasPendingTie ? tieEntry.sent : undefined;
			if (hasPendingTie) {
				this.pendingTie.delete(key);
				if (m?.pendingTieSent !== undefined) {
					const { pendingTieSent: _, ...rest } = m;
					this.meta[key] = rest;
					this.save();
				}
			}
			const curM = this.meta[key];
			this.keyPulled.add(key);
			syncedKeys.add(key);
			this.needsRefetch.delete(key);
			if (remote && (!curM || remote.updatedAt >= curM.at)) this.known[key] = JSON.stringify(remote.value);
			if (curM?.dirty) {
				if (remote && (remote.updatedAt > curM.at || joiningGroup(key, curM))) {
					clearTimeout(this.timers.get(key));
					this.timers.delete(key);
					this.applyRemote(key, remote.value, remote.updatedAt);
					if (hasPendingTie && !this.meta[key]?.dirty) a.onRemoteMatched?.(remote.value, pendingSent);
				} else {
					// Give adapters a chance to merge server-side fields (e.g. legacy v0.10.9 -> v0.10.10 projectNames,
					// or a persisted unresolved same-ms tie after restart) BEFORE our winning offline dirty edit pushes.
					if ((wasDeferred || hasPendingTie) && a.beforeDirtyPush) {
						this.applying = true;
						try {
							a.beforeDirtyPush(remote?.value, pendingSent);
						} finally {
							this.applying = false;
						}
					}
					if (hasPendingTie && remote) a.onRemoteMatched?.(remote.value, pendingSent);
					if ((this.inFlightPuts.get(key) ?? 0) > 0) {
						if (remote) this.tieVerifyAt.set(key, Math.max(this.tieVerifyAt.get(key) ?? 0, remote.updatedAt));
					} else {
						clearTimeout(this.timers.get(key));
						this.timers.delete(key);
						pushes.push(this.push(key).catch(() => {}));
					}
				}
			} else if (remote) {
				this.applyRemote(key, remote.value, remote.updatedAt);
				if (hasPendingTie && !this.meta[key]?.dirty) a.onRemoteMatched?.(remote.value, pendingSent);
			} else if (a.read() !== undefined) {
				// first contact with this server: what this device already had becomes the server's value
				if (a.beforeDirtyPush) {
					this.applying = true;
					try {
						a.beforeDirtyPush(undefined);
					} finally {
						this.applying = false;
					}
				}
				this.meta[key] = { at: this.now(), dirty: true, base: 0 };
				this.save();
				pushes.push(this.push(key).catch(() => {}));
			}
		}
		await Promise.all(pushes);
		if (!this.dead) this.o.onPulled?.(syncedKeys);
	}

	/** On a warm reconnect: complete initial pull if it never succeeded, otherwise refetch any missed SSE keys first and then flush dirty edits. */
	async reconnect(): Promise<void> {
		if (this.dead) return;
		if (!this.pulled) {
			await this.pull();
			return;
		}
		const missed = [...this.needsRefetch];
		if (missed.length) await Promise.all(missed.map((k) => this.refetchKey(k).catch(() => {})));
		await this.flush().catch(() => {});
	}

	/** `client_settings_updated` from the event stream. */
	async onEvent(data: { key?: unknown; updatedAt?: unknown; origin?: unknown }): Promise<void> {
		const key = data.key;
		if (this.dead || typeof key !== "string" || !this.adapter(key) || data.origin === this.o.origin) return;
		const k = key as SyncKey;
		const seen = this.meta[k];
		// Another device can write on the exact same millisecond (server accepts ties), so only skip strictly older events.
		if (typeof data.updatedAt === "number" && seen && !seen.dirty && data.updatedAt < seen.at) return;
		if (typeof data.updatedAt === "number" && seen && data.updatedAt < seen.base) return;
		this.eventArrivalSeq.set(k, (this.eventArrivalSeq.get(k) ?? 0) + 1);
		await this.serialEvent(k, async () => {
			const a = this.adapter(k);
			if (this.dead || !a) return;
			const startWriteRev = this.writeRevs.get(k) ?? 0;
			const startTieSeq = this.tieSeq.get(k) ?? 0;
			const startArrival = this.eventArrivalSeq.get(k) ?? 0;
			const startRefetch = this.refetchSeq.get(k) ?? 0;
			const remote = await this.within((signal) => this.o.api.clientSetting(k, signal)).catch(() => null);
			if (!remote || this.dead) {
				if (!this.dead) {
					this.needsRefetch.add(k);
					this.refetchSeq.set(k, (this.refetchSeq.get(k) ?? 0) + 1);
				}
				return;
			}
			// A newer SSE arrived while this GET was in flight and is already queued behind us in `serialEvent`:
			// defer merging, clearing `pendingTie`/deferred state, and pushing to that fresher queued read.
			if (startArrival !== (this.eventArrivalSeq.get(k) ?? 0)) return;
			const m = this.meta[k];
			const tieEntry = this.pendingTie.get(k);
			const hasPendingTie =
				!!tieEntry &&
				startTieSeq === tieEntry.seq &&
				startWriteRev === (this.writeRevs.get(k) ?? 0) &&
				(!m || remote.updatedAt >= m.base);
			if (tieEntry && !hasPendingTie) return;
			if ((this.refetchSeq.get(k) ?? 0) === startRefetch) this.needsRefetch.delete(k);
			const wasDeferred = !this.keyPulled.has(k);
			const pendingSent = hasPendingTie ? tieEntry.sent : undefined;
			if (hasPendingTie) {
				this.pendingTie.delete(k);
				if (m?.pendingTieSent !== undefined) {
					const { pendingTieSent: _, ...rest } = m;
					this.meta[k] = rest;
					this.save();
				}
			}
			const curM = this.meta[k];
			this.keyPulled.add(k);
			if (curM?.dirty && curM.at >= remote.updatedAt && !joiningGroup(k, curM)) {
				// Keep `known` and `base` fresh with what the server actually holds so a local revert still uploads and
				// an older in-flight initial `pull()` cannot later feed a stale snapshot into `beforeDirtyPush`.
				if (remote.updatedAt >= curM.base) {
					this.known[k] = JSON.stringify(remote.value);
					this.sseSeq.set(k, (this.sseSeq.get(k) ?? 0) + 1);
					if (remote.updatedAt > curM.base) {
						this.meta[k] = { ...curM, base: remote.updatedAt };
						this.save();
					}
				}
				// Only merge here when this key was still deferred waiting for its first remote snapshot, OR when
				// recovering from a failed same-ms tie confirmation GET (using the preserved `pendingSent` base).
				if ((wasDeferred || hasPendingTie) && a.beforeDirtyPush) {
					this.applying = true;
					try {
						a.beforeDirtyPush(remote.value, pendingSent);
					} finally {
						this.applying = false;
					}
				}
				if (hasPendingTie) a.onRemoteMatched?.(remote.value, pendingSent);
				// An SSE arrived while a local PUT is in flight: record its timestamp so the PUT completion can re-verify ties
				// (even if the server clamped a future local timestamp down to `now`).
				if ((this.inFlightPuts.get(k) ?? 0) > 0) {
					this.tieVerifyAt.set(k, Math.max(this.tieVerifyAt.get(k) ?? 0, remote.updatedAt));
				} else if (wasDeferred || hasPendingTie) {
					clearTimeout(this.timers.get(k));
					this.timers.delete(k);
					await this.push(k).catch(() => {});
				}
				return; // this device edited later; its upload wins
			}
			if (m && !m.dirty) {
				if (remote.updatedAt < m.at) return;
				// If a local PUT finished while this GET was in flight at the same timestamp, the GET may have read pre-PUT state:
				// re-fetch instead of reverting to the stale GET snapshot.
				if (remote.updatedAt === m.at && (this.writeRevs.get(k) ?? 0) !== startWriteRev) {
					void this.refetchKey(k);
					return;
				}
			}
			if (m?.dirty) {
				clearTimeout(this.timers.get(k));
				this.timers.delete(k);
			}
			this.applyRemote(k, remote.value, remote.updatedAt);
			if (hasPendingTie && !this.meta[k]?.dirty) a.onRemoteMatched?.(remote.value, pendingSent);
			if (!this.dead) this.o.onPulled?.(new Set([k]));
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
		this.pendingTie.clear();
	}
}

/** Mark `key` dirty directly in storage when an edit happens on a server with no live sync engine yet (offline/idle). */
export function markSyncDirty(storage: MetaStorage, storageKey: string, key: SyncKey, now = Date.now()): void {
	try {
		const raw: unknown = JSON.parse(storage.getItem(storageKey) ?? "{}");
		const map = raw && typeof raw === "object" && !Array.isArray(raw) ? { ...(raw as Record<string, Partial<Meta>>) } : {};
		const prev = map[key];
		const base = typeof prev?.base === "number" ? prev.base : prev?.dirty === true ? 0 : typeof prev?.at === "number" ? prev.at : 0;
		map[key] = {
			at: now,
			dirty: true,
			base,
			...(prev?.pendingTieSent !== undefined ? { pendingTieSent: prev.pendingTieSent } : {}),
		};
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
