import type { Database } from "bun:sqlite";
import {
	createAssistantMessageEventStream,
	type Api,
	type AssistantMessage,
	type AssistantMessageEvent,
	type AssistantMessageEventStream,
	type Model,
	type ProviderImages,
	type ProviderResponse,
	type ProviderStreams,
	type StreamOptions,
} from "@earendil-works/pi-ai";
import { afterLast } from "./rotation.ts";
import { ABORT_GRACE_MS, nestedGate, type GiveWay } from "./concurrency-gate.ts";
import { mapRows, parseJson } from "./json-column.ts";
import { proxiedFetch } from "./proxy-url.ts";
import type { SqliteCredentialStore } from "./credential-store.ts";
import { classifyRefusal, type RefusalKind } from "./refusal.ts";
import { KEYS_FREE_AT } from "./upstream-retry.ts";

/**
 * Several API keys per custom connection, in priority or round-robin order, each with its own cap and proxy, plus one
 * proxy for the whole connection. The connection's original single key (the `credentials` row under the connection's
 * id, managed by PUT /providers/:id/credential) stays where it is and shows up here as the key `primary`; the extra keys
 * live in `connection_keys`. Every key is pinned to the origin of the base URL it was saved for, like the primary one.
 *
 * A chat uses the first eligible key with room, or waits if all are full. When the upstream refuses it before anything was streamed
 * (rate limit, used-up quota, rejected key), that key cools down and the same request is sent again with the next one.
 * Once output has started the request is never switched: the person already sees part of that answer.
 */

/** The id the connection's original credential row is listed under. */
export const PRIMARY_KEY_ID = "primary";
/** Most keys one connection holds. */
export const MAX_CONNECTION_KEYS = 20;

/** How long a key is left alone after each kind of refusal (a Retry-After from the upstream wins for rate limits). */
export const COOLDOWN_MS = { rate: 60_000, quota: 30 * 60_000, auth: 10 * 60_000 } as const;
/** A Retry-After longer than this is not trusted as-is. */
const MAX_RETRY_AFTER_MS = 24 * 60 * 60_000;

/** One stored key's metadata. `key` is absent on the `primary` row, whose secret is the credentials row. */
interface KeyRow {
	id: string;
	position: number;
	maxConcurrent?: number;
	label?: string;
	key?: string;
	proxy?: string;
	origin?: string;
}

/** A key a request can run on: the secret, where it may be sent, and the proxy it leaves through. */
export interface KeySlot {
	id: string;
	maxConcurrent?: number;
	label?: string;
	/** The secret. Never sent to the apps. */
	key: string;
	/** The key's own proxy (stored address, with its password). */
	ownProxy?: string;
}

/** What the apps see of one key. */
export interface PublicKey {
	id: string;
	maxConcurrent?: number;
	label?: string;
	/** The last characters of the key, e.g. "…a1b2" */
	hint: string;
	/** The key's own proxy, password masked */
	proxy?: string;
	/** Until when (ms since the epoch) the key is skipped after a refusal */
	coolingUntil?: number;
	primary?: true;
}

/** The last four characters of a key, for telling keys apart without showing them. */
export function keyHint(key: string): string {
	return key.length >= 12 ? `…${key.slice(-4)}` : "…";
}

/** Milliseconds a Retry-After / retry-after-ms header asks for, or undefined when there is none or it is unreadable. */
export function retryAfterMs(headers: Record<string, string> | undefined, now = Date.now()): number | undefined {
	if (!headers) return undefined;
	const get = (name: string) => Object.entries(headers).find(([k]) => k.toLowerCase() === name)?.[1];
	const ms = Number.parseFloat(get("retry-after-ms") ?? "");
	if (Number.isFinite(ms) && ms > 0) return Math.min(ms, MAX_RETRY_AFTER_MS);
	const raw = get("retry-after");
	if (!raw) return undefined;
	const seconds = Number(raw.trim());
	const wait = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(raw) - now;
	return Number.isFinite(wait) && wait > 0 ? Math.min(wait, MAX_RETRY_AFTER_MS) : undefined;
}

/* ---------- cool-downs ---------- */

/** In memory: a restart gives every key another try. */
export class Cooldowns {
	private until = new Map<string, number>();
	constructor(private now: () => number = Date.now) {}

	private static k(scope: string, id: string) { return `${scope}\u0000${id}`; }

	/** Until when the key is skipped, or undefined when it may be used. */
	get(scope: string, id: string): number | undefined {
		const k = Cooldowns.k(scope, id);
		const u = this.until.get(k);
		if (u === undefined) return undefined;
		if (u <= this.now()) { this.until.delete(k); return undefined; }
		return u;
	}

	/**
	 * Skip the key for `ms`. Calls that failed on the same key at the same time land on one cool-down (the later end
	 * wins), never one per call stacked on top of each other. Returns whether this call started the cool-down.
	 */
	mark(scope: string, id: string, ms: number): boolean {
		const k = Cooldowns.k(scope, id);
		const fresh = this.get(scope, id) === undefined;
		const end = this.now() + ms;
		this.until.set(k, Math.max(end, this.until.get(k) ?? 0));
		return fresh;
	}

	clear(scope: string, id?: string) {
		if (id !== undefined) { this.until.delete(Cooldowns.k(scope, id)); return; }
		for (const k of [...this.until.keys()]) if (k.startsWith(`${scope}\u0000`)) this.until.delete(k);
	}
}

/* ---------- storage ---------- */

type PinnedCredential = { type?: string; key?: string; origin?: string };

/** Shared across all models and API implementations of a connection. Never retain credentials in the pool. */
export class KeyCapacity {
	readonly last = new Map<string, string>();
	private active = new Map<string, number>();
	private waiters = new Map<string, Map<() => void, boolean>>();
	private optional = new Map<string, Set<GiveWay>>();

	wake(scope: string) {
		const waiting = this.waiters.get(scope);
		this.waiters.delete(scope);
		// Resume foreground callers before background helpers, FIFO within each group.
		for (const background of [false, true]) waiting?.forEach((bg, notify) => { if (bg === background) notify(); });
	}

	wait(scope: string, signal: AbortSignal | undefined, limit: number, wakeAt: number) {
		signal?.throwIfAborted();
		const hooks = nestedGate();
		if (hooks.giveWay) {
			hooks.giveWay(true);
			throw new Error("no free slot");
		}
		const notice = (queued: boolean) => {
			try { hooks.notify?.({ queued, active: limit, limit, scope: "provider" }); } catch { /* observers cannot break the call */ }
		};
		return new Promise<void>((resolve) => {
			const waiting = this.waiters.get(scope) ?? new Map<() => void, boolean>();
			let timer: ReturnType<typeof setTimeout> | undefined;
			this.waiters.set(scope, waiting);
			const notify = () => {
				signal?.removeEventListener("abort", notify);
				if (!waiting.delete(notify)) return;
				if (timer) clearTimeout(timer);
				notice(false);
				if (!waiting.size && this.waiters.get(scope) === waiting) this.waiters.delete(scope);
				resolve();
			};
			waiting.set(notify, hooks.priority === "background");
			signal?.addEventListener("abort", notify, { once: true });
			if (Number.isFinite(wakeAt)) timer = setTimeout(notify, Math.min(2_147_483_647, Math.max(1, wakeAt - Date.now())));
			notice(true);
			for (const ask of this.optional.get(scope) ?? []) if (ask(false)) break;
		});
	}

	// Count even unlimited attempts so a newly enabled limit includes in-flight work.
	take(scope: string, id: string, limit?: number, signal?: AbortSignal) {
		const key = `${scope}\0${id}`;
		const n = this.active.get(key) ?? 0;
		if (limit && n >= limit) return undefined;
		this.active.set(key, n + 1);
		const { giveWay } = nestedGate();
		if (giveWay) {
			const optional = this.optional.get(scope) ?? new Set<GiveWay>();
			optional.add(giveWay);
			this.optional.set(scope, optional);
		}
		let released = false, timer: ReturnType<typeof setTimeout> | undefined;
		const abort = () => { timer = setTimeout(release, ABORT_GRACE_MS); timer.unref?.(); };
		const release = () => {
			if (released) return;
			released = true;
			if (timer) clearTimeout(timer);
			signal?.removeEventListener("abort", abort);
			if (giveWay) {
				const optional = this.optional.get(scope);
				optional?.delete(giveWay);
				if (!optional?.size) this.optional.delete(scope);
			}
			const left = this.active.get(key)! - 1;
			if (left) this.active.set(key, left);
			else this.active.delete(key);
			this.wake(scope);
		};
		signal?.addEventListener("abort", abort, { once: true });
		return release;
	}
}

export class ConnectionKeys {
	readonly cooldowns: Cooldowns;
	readonly capacity = new KeyCapacity();

	constructor(private db: Database, private credentials: SqliteCredentialStore, now: () => number = Date.now) {
		this.cooldowns = new Cooldowns(now);
		db.run(`CREATE TABLE IF NOT EXISTS connection_keys (provider_id TEXT NOT NULL, id TEXT NOT NULL, position INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (provider_id, id));
			CREATE TABLE IF NOT EXISTS connection_proxies (provider_id TEXT PRIMARY KEY, url TEXT NOT NULL);`);
	}

	/** Stored rows in priority order (the `primary` row carries only its label, proxy and place). */
	rows(providerId: string): KeyRow[] {
		const rows = this.db.query("SELECT id, position, data FROM connection_keys WHERE provider_id = ? ORDER BY position, id").all(providerId) as { id: string; position: number; data: string }[];
		return mapRows(rows, (r) => ({ ...parseJson<Omit<KeyRow, "id" | "position">>(r.data, {}), id: r.id, position: r.position }));
	}

	/** The connection's own proxy (stored address, password included), or undefined. */
	proxy(providerId: string): string | undefined {
		return (this.db.query("SELECT url FROM connection_proxies WHERE provider_id = ?").get(providerId) as { url: string } | null)?.url || undefined;
	}

	setProxy(providerId: string, url: string | undefined) {
		if (url) this.db.query("INSERT INTO connection_proxies (provider_id, url) VALUES ($id, $url) ON CONFLICT(provider_id) DO UPDATE SET url = $url").run({ id: providerId, url });
		else this.db.query("DELETE FROM connection_proxies WHERE provider_id = ?").run(providerId);
	}

	/** Replace every row of the connection with `rows` (in this order). Synchronous, so it can run inside a transaction. */
	writeRows(providerId: string, rows: Omit<KeyRow, "position">[]) {
		this.db.transaction(() => {
			this.db.query("DELETE FROM connection_keys WHERE provider_id = ?").run(providerId);
			for (const [position, { id, ...data }] of rows.entries()) {
				this.db.query("INSERT INTO connection_keys (provider_id, id, position, data) VALUES ($p, $id, $pos, $data)").run({ p: providerId, id, pos: position, data: JSON.stringify(data) });
			}
		})();
	}

	/** Forget everything about a connection (synchronous: runs inside the delete's transaction). */
	deleteAll(providerId: string) {
		this.db.query("DELETE FROM connection_keys WHERE provider_id = ?").run(providerId);
		this.db.query("DELETE FROM connection_proxies WHERE provider_id = ?").run(providerId);
		this.cooldowns.clear(providerId);
		this.capacity.last.delete(providerId);
		this.capacity.wake(providerId);
	}

	/**
	 * Drop extra keys saved for another origin (the base URL moved to another host): they must never reach the new one.
	 * `moved` also drops the primary key's label and proxy, whose secret the move deleted, so a key saved later for the
	 * new host does not pick up the old one's proxy.
	 */
	dropOtherOrigins(providerId: string, origin: string | null, moved = false) {
		const rows = this.rows(providerId);
		const keep = rows.filter((r) => (r.id === PRIMARY_KEY_ID ? !moved : !!origin && r.origin === origin));
		if (keep.length !== rows.length) this.writeRows(providerId, keep);
	}

	/** The primary credential when it is a usable key for `origin`. */
	private async primary(providerId: string, origin: string | null): Promise<string | undefined> {
		const c = (await this.credentials.read(providerId)) as PinnedCredential | undefined;
		return c?.type === "api_key" && typeof c.key === "string" && c.key && origin && c.origin === origin ? c.key : undefined;
	}

	/** Every usable key of the connection for requests to `origin`, in priority order (cooling ones included). */
	async slots(providerId: string, origin: string | null): Promise<KeySlot[]> {
		const primaryKey = await this.primary(providerId, origin);
		const rows = this.rows(providerId);
		const out: { slot: KeySlot; position: number }[] = [];
		const primaryRow = rows.find((r) => r.id === PRIMARY_KEY_ID);
		if (primaryKey) out.push({ slot: { id: PRIMARY_KEY_ID, key: primaryKey, maxConcurrent: primaryRow?.maxConcurrent, ...(primaryRow?.label ? { label: primaryRow.label } : {}), ...(primaryRow?.proxy ? { ownProxy: primaryRow.proxy } : {}) }, position: primaryRow?.position ?? -1 });
		for (const r of rows) {
			if (r.id === PRIMARY_KEY_ID || !r.key || !origin || r.origin !== origin) continue;
			out.push({ slot: { id: r.id, key: r.key, maxConcurrent: r.maxConcurrent, ...(r.label ? { label: r.label } : {}), ...(r.proxy ? { ownProxy: r.proxy } : {}) }, position: r.position });
		}
		return out.sort((a, b) => a.position - b.position).map((o) => o.slot);
	}

	/** The key a one-off request (model list, images) uses: the first one not cooling down, else the first one. */
	async first(providerId: string, origin: string | null): Promise<KeySlot | undefined> {
		const all = await this.slots(providerId, origin);
		return all.find((s) => this.cooldowns.get(providerId, s.id) === undefined) ?? all[0];
	}

	/** The proxy a request on `slot` (or a keyless one) leaves through: the key's own, else the connection's. */
	proxyFor(providerId: string, slot: KeySlot | undefined): string | undefined {
		return slot?.ownProxy ?? this.proxy(providerId);
	}
}

/* ---------- running requests on the keys ---------- */

export interface FailoverSource {
	capacity?: KeyCapacity;
	roundRobin?: () => boolean;
	/** The connection id (also the cool-down scope). */
	scope: string;
	/** The keys to try, in priority order; empty = run keyless with whatever key auth resolved. */
	slots: () => Promise<KeySlot[]>;
	/** The proxy for a slot (or for a keyless request). */
	proxyFor: (slot: KeySlot | undefined) => string | undefined;
	cooldowns: Cooldowns;
	/** Told once per key that starts cooling down (for the server log). */
	onCooldown?: (slot: KeySlot, kind: RefusalKind, ms: number) => void;
	/**
	 * Whether a request for `model` may run with this connection's keys and proxy at all: false when the model points at
	 * another address than the connection's saved one (a model object kept from before its base URL was changed).
	 */
	allows?: (model: { baseUrl: string }) => boolean;
}

/** Refusal for a model kept from before the connection's address changed: nothing is sent, no key, no proxy. */
export const STALE_MODEL_ERROR = "This connection's address changed since this model was loaded; the request was not sent. Pick the model again.";

const emptyUsage = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });

function errorMessageFor(model: Model<Api>, text: string, reason: "error" | "aborted" = "error"): AssistantMessage {
	return { role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id, usage: emptyUsage(), stopReason: reason, errorMessage: text, timestamp: Date.now() } as AssistantMessage;
}

const HOLDABLE = new Set<AssistantMessageEvent["type"]>(["start", "text_start", "thinking_start", "toolcall_start"]);

const clock = (ms: number) => new Date(ms).toISOString().slice(11, 16);

/** Options for one attempt on `slot`: its key and its proxy, and the response status kept for the refusal check. */
function attemptOptions<O extends StreamOptions>(options: O | undefined, slot: KeySlot | undefined, proxy: string | undefined, seen: { response?: ProviderResponse }): O {
	const next = { ...(options ?? {}) } as O;
	if (slot) next.apiKey = slot.key;
	if (proxy) next.fetch = proxiedFetch(proxy, options?.fetch ?? fetch);
	next.onResponse = (response, model) => {
		seen.response = response; // the last response of this attempt: a 2xx then an in-stream error has no HTTP refusal status
		return options?.onResponse?.(response, model);
	};
	return next;
}

/**
 * Wrap an API implementation so every chat request runs on the connection's keys in turn (see the file comment).
 * A refused key cools down only when a refusal arrives before any output; an error after output is passed on as is.
 */
export function withKeyFailover(base: ProviderStreams, src: FailoverSource): ProviderStreams {
	const run = (call: (m: Model<Api>, c: any, o: any) => AssistantMessageEventStream) => (model: Model<Api>, context: unknown, options?: StreamOptions): AssistantMessageEventStream => {
		const out = createAssistantMessageEventStream();
		void (async () => {
			const signal = options?.signal;
			if (src.allows && !src.allows(model)) {
				out.push({ type: "error", reason: "error", error: errorMessageFor(model, STALE_MODEL_ERROR) });
				return out.end();
			}
			let slots: KeySlot[];
			try { slots = await src.slots(); } catch (e) {
				out.push({ type: "error", reason: "error", error: errorMessageFor(model, `Could not read the connection's API keys: ${e instanceof Error ? e.message : String(e)}`) });
				return out.end();
			}
			const tried = new Set<string>();
			const keyed = slots.length > 0;
			for (;;) {
				signal?.throwIfAborted();
				if ((src.allows && !src.allows(model)) || (keyed && !slots.length)) {
					out.push({ type: "error", reason: "error", error: errorMessageFor(model, STALE_MODEL_ERROR) });
					return out.end();
				}
				const single = slots.length <= 1;
				const rotation = src.roundRobin?.() ? src.capacity?.last : undefined;
				const queue = afterLast(slots, rotation?.get(src.scope)).filter(s => !tried.has(s.id) && (single || !src.cooldowns.get(src.scope, s.id)));
				if (keyed && !queue.length) {
					const soonest = Math.min(...slots.map(s => src.cooldowns.get(src.scope, s.id) ?? Date.now()));
					const error = errorMessageFor(model, `Every API key of this connection is cooling down after a rate limit, quota or key error (the first is free again at ${clock(soonest)} UTC).`);
					out.push({ type: "error", reason: "error", error: { ...error, [KEYS_FREE_AT]: soonest } as AssistantMessage });
					return out.end();
				}
				let release: (() => void) | undefined;
				const slot = queue.find(s => !src.capacity || (release = src.capacity.take(src.scope, s.id, s.maxConcurrent, signal)));
				if (keyed && !slot) {
					const next = Math.min(...slots.map(s => tried.has(s.id) ? Infinity : src.cooldowns.get(src.scope, s.id) ?? Infinity));
					// An unlimited key would already have been taken above. Sum only eligible, saturated keys.
					const total = queue.reduce((n, key) => n + (key.maxConcurrent ?? 0), 0);
					await src.capacity!.wait(src.scope, signal, total, next);
					signal?.throwIfAborted();
					// Re-read after waiting: keys, origin, priority and cooldowns may have changed.
					slots = await src.slots();
					continue;
				}
				if (slot) {
					// One turn per request. A retry must not move the cursor past a newer concurrent call.
					if (!tried.size) rotation?.set(src.scope, slot.id);
					tried.add(slot.id);
				}
				try {
					const seen: { response?: ProviderResponse } = {};
					let inner: AssistantMessageEventStream;
					try { inner = call(model, context, attemptOptions(options, slot, src.proxyFor(slot), seen)); } catch (e) {
						out.push({ type: "error", reason: "error", error: errorMessageFor(model, e instanceof Error ? e.message : String(e)) });
						return out.end();
					}
					// `start` and the empty `*_start` events are held back until real output (a delta, an end, done) arrives, so
					// a refusal right after them can still move to the next key without the consumer having seen anything.
					const held: AssistantMessageEvent[] = [];
					let started = false;
					let retry: Extract<AssistantMessageEvent, { type: "error" }> | undefined;
					for await (const ev of inner) {
						if (!started) {
							if (HOLDABLE.has(ev.type)) { held.push(ev); continue; }
							if (ev.type === "error" && ev.reason === "error" && slot && !single) {
								const kind = classifyRefusal(ev.error.errorMessage, seen.response?.status);
								if (kind) {
									// The last key's refusal cools it too, so the next request skips it at once.
									const ms = (kind === "rate" ? retryAfterMs(seen.response?.headers) : undefined) ?? COOLDOWN_MS[kind];
									// Slot IDs survive edits. An old request must not pause a replacement credential.
									let snapshot: KeySlot[] | undefined;
									try { snapshot = await src.slots(); } catch { /* Forward the original refusal; don't retry unknown keys. */ }
									signal?.throwIfAborted();
									const current = snapshot?.find(s => s.id === slot.id);
									if (current?.key === slot.key && src.cooldowns.mark(src.scope, slot.id, ms)) src.onCooldown?.(slot, kind, ms);
									if (snapshot && queue.length > 1 && !signal?.aborted) { retry = ev; break; }
								}
							}
							started = true;
							for (const h of held) out.push(h);
						}
						out.push(ev);
					}
					if (!retry) {
						if (!started) for (const h of held) out.push(h);
						return out.end();
					}
					// Closing the iterator can yield to a settings edit. Recheck immediately before the next take.
					try { slots = await src.slots(); } catch {
						signal?.throwIfAborted();
						for (const h of held) out.push(h);
						out.push(retry);
						return out.end();
					}
				} finally { release?.(); }
			}
		})().catch(() => {
			const aborted = options?.signal?.aborted;
			out.push({ type: "error", reason: aborted ? "aborted" : "error", error: errorMessageFor(model, aborted ? "Request aborted" : "The connection stream ended unexpectedly", aborted ? "aborted" : "error") });
			out.end();
		});
		return out;
	};
	const wrapped: ProviderStreams = {
		stream: run((m, c, o) => base.stream(m, c, o)),
		streamSimple: run((m, c, o) => base.streamSimple(m, c, o)),
	};
	if (base.fetchDeferred) wrapped.fetchDeferred = (m, h, o) => base.fetchDeferred!(m, h, o);
	if (base.cancelDeferred) wrapped.cancelDeferred = (m, h, o) => base.cancelDeferred!(m, h, o);
	return wrapped;
}

/**
 * Image generation through the connection's first usable key and its proxy. No switching: an image request that failed
 * halfway may still have been billed, so it is never sent twice.
 */
export function withKeyImages(base: ProviderImages, src: Pick<FailoverSource, "slots" | "proxyFor" | "cooldowns" | "scope" | "allows">): ProviderImages {
	return {
		async generateImages(model, context, options) {
			if (src.allows && !src.allows(model)) throw new Error(STALE_MODEL_ERROR);
			const all = await src.slots();
			const slot = all.find((s) => src.cooldowns.get(src.scope, s.id) === undefined) ?? all[0];
			const proxy = src.proxyFor(slot);
			return base.generateImages(model, context, {
				...(options ?? {}),
				...(slot ? { apiKey: slot.key } : {}),
				...(proxy ? { fetch: proxiedFetch(proxy, options?.fetch ?? fetch) } : {}),
			});
		},
	};
}
