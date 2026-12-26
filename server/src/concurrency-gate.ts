import { AsyncLocalStorage } from "node:async_hooks";
import { createAssistantMessageEventStream, type AssistantMessage, type AssistantMessageEventStream, type AssistantImages, type MutableModels, type Model, type Api, type Context, type SimpleStreamOptions } from "@earendil-works/pi-ai";

/**
 * Per-endpoint request limits, server-wide. Some upstreams (a proxy with N seats, a local server with N slots) refuse or
 * rate-limit beyond a few simultaneous requests; every session, subagent and helper call sharing one connection would hit
 * that wall at once. The gate wraps the model registry so each call first takes a slot and waits in line when none is free,
 * instead of being sent and failing with 429.
 *
 * Two optional limits per call, both read live from the registered model object (so a settings change applies to the next
 * waiter): the connection's (`providerMaxConcurrent`, shared by every model of it) and the model's own (`maxConcurrent`,
 * its own pool inside the connection's). A call takes the model slot first, then the connection slot, always in that order,
 * so a holder of a connection slot never waits for anything and the pools cannot deadlock.
 */

/** Call options the gate reads and strips before the request leaves (symbols: never sent upstream, survive `{ ...opts }`). */
export const GATE_PRIORITY = Symbol("gatePriority");
export const GATE_ON_QUEUE = Symbol("gateOnQueue");
const GATE_BEFORE_DISPATCH = Symbol("gateBeforeDispatch");
const GATE_GIVE_WAY = Symbol("gateGiveWay");

/** Internal opt-in to a stream that becomes available only after its dispatch check succeeds. */
const GATE_CONDITIONAL_STREAM = Symbol("gateConditionalStream");
type ConditionalStream = (model: Model<Api>, context: Context, opts: SimpleStreamOptions, valid: () => boolean) => Promise<AssistantMessageEventStream | undefined>;

export function conditionalStream(models: MutableModels): ConditionalStream {
	return (models as MutableModels & { [GATE_CONDITIONAL_STREAM]: ConditionalStream })[GATE_CONDITIONAL_STREAM];
}

export type GatePriority = "foreground" | "background";
/** `queued: true` when the call starts waiting, `false` once it got its slot (or gave up). */
export interface QueueNotice { queued: boolean; active: number; limit: number; scope: "provider" | "model" }
/** Ends an optional call: `noSlot` when none was free for it, else because another call needs its slot. False = it goes on. */
export type GiveWay = (noSlot: boolean) => boolean;
export interface GateHooks { [GATE_BEFORE_DISPATCH]?: () => void; [GATE_GIVE_WAY]?: GiveWay; [GATE_PRIORITY]?: GatePriority; [GATE_ON_QUEUE]?: (n: QueueNotice) => void }

/** Marks a helper call (titles, summaries of other sessions, suggestions): it yields its place to a chat waiting on the same endpoint. */
export function inBackground<T extends object | undefined>(opts: T): T & GateHooks {
	return { ...(opts ?? {}), [GATE_PRIORITY]: "background" } as T & GateHooks;
}

/** Adds a queue observer (a session shows "waiting for a free slot"). */
export function onQueue<T extends object | undefined>(opts: T, fn: (n: QueueNotice) => void): T & GateHooks {
	return { ...(opts ?? {}), [GATE_ON_QUEUE]: fn } as T & GateHooks;
}

/** Revalidate after waiting for slots, on every stream or completion attempt. Throw to prevent dispatch. */
export function beforeDispatch<T extends object>(opts: T, check: () => void): T & GateHooks {
	return { ...opts, [GATE_BEFORE_DISPATCH]: check };
}

/** Marks an optional call: it never waits for a slot, and is asked to end when any other call has to wait for one it holds. */
export function givingWay<T extends object>(opts: T, giveWay: GiveWay): T & GateHooks {
	return { ...opts, [GATE_GIVE_WAY]: giveWay };
}

const limitOf = (v: unknown): number | undefined => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : undefined);

interface Waiter { priority: GatePriority; grant: () => void }
interface Pool { active: number; waiters: Waiter[]; optional: Set<GiveWay> }

/** A counting semaphore per key whose limit is looked up on every grant; unset (or not a positive integer) = unlimited. */
export class Semaphores {
	private pools = new Map<string, Pool>();

	/** Live counts, for tests and diagnostics. */
	state(key: string): { active: number; waiting: number } {
		const p = this.pools.get(key);
		return { active: p?.active ?? 0, waiting: p?.waiters.length ?? 0 };
	}

	/**
	 * Resolves with a release function once a slot is free. `onWait` runs only when the call has to wait.
	 * Rejects with the abort reason when the signal fires while waiting (nothing is held then).
	 * With `giveWay` (see givingWay) it throws instead of waiting.
	 */
	acquire(key: string, limit: () => number | undefined, priority: GatePriority, signal?: AbortSignal, onWait?: (active: number, limit: number) => void, giveWay?: GiveWay): Promise<() => void> {
		signal?.throwIfAborted();
		const pool = this.pools.get(key) ?? { active: 0, waiters: [], optional: new Set() };
		this.pools.set(key, pool);
		let released = false;
		const release = () => {
			if (released) return;
			released = true;
			pool.active--;
			if (giveWay) pool.optional.delete(giveWay);
			this.pump(key, pool, limit);
		};
		const max = limit();
		if (pool.waiters.length === 0 && (max === undefined || pool.active < max)) {
			pool.active++;
			if (giveWay) pool.optional.add(giveWay);
			return Promise.resolve(release);
		}
		if (giveWay) {
			giveWay(true);
			throw new Error("no free slot");
		}
		return new Promise((resolve, reject) => {
			const waiter: Waiter = {
				priority,
				grant: () => {
					signal?.removeEventListener("abort", onAbort);
					pool.active++;
					resolve(release);
				},
			};
			const onAbort = () => {
				const i = pool.waiters.indexOf(waiter);
				if (i >= 0) pool.waiters.splice(i, 1);
				this.pump(key, pool, limit);
				reject(signal!.reason ?? new Error("aborted"));
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			// A chat goes ahead of every waiting helper call; same priority keeps arrival order.
			const at = priority === "foreground" ? pool.waiters.findIndex((w) => w.priority === "background") : -1;
			if (at >= 0) pool.waiters.splice(at, 0, waiter);
			else pool.waiters.push(waiter);
			onWait?.(pool.active, max ?? 0);
			// One optional call is enough for one waiting call. A helper counts too: a chat may be waiting behind it in another pool.
			for (const ask of pool.optional) if (ask(false)) { pool.optional.delete(ask); break; }
		});
	}

	/** A live limit changed: admit waiting calls without waiting for a holder to finish. */
	refresh(key: string, limit: () => number | undefined): void {
		const pool = this.pools.get(key);
		if (pool) this.pump(key, pool, limit);
	}

	private pump(key: string, pool: Pool, limit: () => number | undefined) {
		for (;;) {
			const max = limit();
			if (!pool.waiters.length || (max !== undefined && pool.active >= max)) break;
			pool.waiters.shift()!.grant();
		}
		if (pool.active <= 0 && !pool.waiters.length && this.pools.get(key) === pool) this.pools.delete(key);
	}
}

interface Limits { provider?: number; model?: number }
interface Ref { provider: string; id: string }

/** The limits of a model as the registry knows it now (custom connections carry them on the model object). */
function limitsFrom(models: MutableModels, ref: Ref): Limits {
	const m = models.getModel(ref.provider, ref.id) as (Record<string, unknown> | undefined);
	return { provider: limitOf(m?.providerMaxConcurrent), model: limitOf(m?.maxConcurrent) };
}

// A nested provider pool (e.g. per API key) needs the same queue observers, but transport options must stay clean.
const dispatchHooks = new AsyncLocalStorage<GateHooks | undefined>();
export function nestedGate() {
	const hooks = dispatchHooks.getStore();
	return { notify: hooks?.[GATE_ON_QUEUE], priority: hooks?.[GATE_PRIORITY], giveWay: hooks?.[GATE_GIVE_WAY] };
}

const stripHooks = <T>(opts: T): T => {
	if (!opts || typeof opts !== "object" || !(GATE_PRIORITY in opts || GATE_ON_QUEUE in opts || GATE_BEFORE_DISPATCH in opts || GATE_GIVE_WAY in opts)) return opts;
	const { [GATE_PRIORITY]: _p, [GATE_ON_QUEUE]: _q, [GATE_BEFORE_DISPATCH]: _d, [GATE_GIVE_WAY]: _g, ...rest } = opts as T & GateHooks;
	return rest as T;
};

function abortedMessage(ref: Ref & { api?: string }, reason: "aborted" | "error", message?: string): AssistantMessage {
	return {
		role: "assistant", content: [], api: ref.api ?? "", provider: ref.provider, model: ref.id,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: reason, ...(message ? { errorMessage: message } : {}), timestamp: Date.now(),
	} as AssistantMessage;
}

/**
 * Takes the slots a call to this model needs (model pool first, then connection pool). Resolves with one release for all;
 * rejects when the signal fires while waiting, holding nothing.
 */
export async function takeSlots(sems: Semaphores, models: MutableModels, ref: Ref, opts: GateHooks & { signal?: AbortSignal } | undefined): Promise<() => void> {
	const priority = opts?.[GATE_PRIORITY] ?? "foreground";
	const notify = opts?.[GATE_ON_QUEUE];
	const held: (() => void)[] = [];
	const releaseAll = () => { for (const r of held.splice(0).reverse()) r(); };
	const steps: ["model" | "provider", string, () => number | undefined][] = [
		["model", `m:${ref.provider}/${ref.id}`, () => limitsFrom(models, ref).model],
		["provider", `p:${ref.provider}`, () => limitsFrom(models, ref).provider],
	];
	let waited: QueueNotice | undefined;
	try {
		for (const [scope, key, limit] of steps) {
			// Skip a pool that has no limit and nothing in it: the common, unlimited case allocates nothing.
			if (limit() === undefined && sems.state(key).waiting === 0) continue;
			held.push(await sems.acquire(key, limit, priority, opts?.signal, (active, max) => {
				waited = { queued: true, active, limit: max, scope };
				try { notify?.(waited); } catch { /* an observer never breaks the call */ }
			}, opts?.[GATE_GIVE_WAY]));
		}
	} catch (e) {
		releaseAll();
		if (waited) try { notify?.({ ...waited, queued: false }); } catch { /* ignore */ }
		throw e;
	}
	if (waited) try { notify?.({ ...waited, queued: false }); } catch { /* ignore */ }
	return releaseAll;
}

type StreamFn = (model: any, context: any, options?: any) => AssistantMessageEventStream;

/** How long an aborted call keeps its slot while the upstream request winds down, before the next waiter may start anyway. */
export const ABORT_GRACE_MS = 5_000;

/**
 * The stream holds its slots for its whole life: they go back when the upstream stream ends (done or error), when starting
 * it throws, or ABORT_GRACE_MS after the signal aborts (an upstream that ignores the abort would otherwise hold the slot
 * forever; releasing at once could briefly run one request over the limit while the old one closes).
 */
function gateStream(sems: Semaphores, models: MutableModels, call: StreamFn, graceMs: number): { stream: StreamFn; ifValid: ConditionalStream } {
	const start = (model: Model<Api>, context: Context, options?: SimpleStreamOptions & GateHooks, valid?: () => boolean) => {
		const ref = { provider: model.provider, id: model.id, api: model.api };
		const out = createAssistantMessageEventStream();
		const dispatch = valid && Promise.withResolvers<AssistantMessageEventStream | undefined>();
		const signal = options?.signal;
		void (async () => {
			let release: (() => void) | undefined;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const onAbort = () => { timer = setTimeout(() => release?.(), graceMs); timer.unref?.(); };
			try {
				release = await takeSlots(sems, models, ref, options);
				signal?.throwIfAborted();
				if (valid && !valid()) {
					dispatch?.resolve(undefined);
					return;
				}
				// A session threshold can change during provider backoff or while waiting for a slot.
				options?.[GATE_BEFORE_DISPATCH]?.();
				signal?.addEventListener("abort", onAbort, { once: true });
				const inner = dispatchHooks.run(options, () => call(model, context, stripHooks(options)));
				dispatch?.resolve(out);
				let last: AssistantMessage | undefined;
				for await (const ev of inner) {
					if (ev.type === "done") last = ev.message;
					else if (ev.type === "error") last = ev.error;
					out.push(ev);
				}
				out.end(last);
			} catch (e) {
				const reason = signal?.aborted ? "aborted" : "error";
				const error = abortedMessage(ref, reason, reason === "error" ? (e instanceof Error ? e.message : String(e)) : undefined);
				out.push({ type: "error", reason, error });
				out.end(error);
				dispatch?.resolve(out);
			} finally {
				signal?.removeEventListener("abort", onAbort);
				clearTimeout(timer);
				release?.();
			}
		})();
		return dispatch?.promise ?? out;
	};
	return {
		stream: (model, context, opts) => start(model, context, opts) as AssistantMessageEventStream,
		ifValid: (model, context, opts, valid) => start(model, context, opts, valid) as Promise<AssistantMessageEventStream | undefined>,
	};
}

/**
 * The registry's models object with every request method gated (streams, one-shot completions, image generation);
 * everything else (setProvider, getModel, auth …) passes straight through.
 */
export function gateModels(target: MutableModels, sems = new Semaphores(), abortGraceMs = ABORT_GRACE_MS): MutableModels {
	const { stream: streamSimple, ifValid: simpleIfValid } = gateStream(sems, target, (m, c, o) => target.streamSimple(m, c, o), abortGraceMs);
	const { stream } = gateStream(sems, target, (m, c, o) => target.stream(m, c, o), abortGraceMs);
	const gated: Partial<MutableModels> = {
		streamSimple,
		completeSimple: (m, c, o) => streamSimple(m, c, o).result(),
		stream,
		complete: (m, c, o) => stream(m, c, o).result(),
		generateImages: async (model, context, options): Promise<AssistantImages> => {
			let release: () => void;
			try {
				release = await takeSlots(sems, target, model, options as GateHooks & { signal?: AbortSignal });
			} catch (e) {
				const aborted = !!options?.signal?.aborted;
				return { api: model.api, provider: model.provider, model: model.id, output: [], stopReason: aborted ? "aborted" : "error", errorMessage: e instanceof Error ? e.message : String(e), timestamp: Date.now() };
			}
			try {
				return await target.generateImages(model, context, stripHooks(options));
			} finally {
				release();
			}
		},
	};
	// A method assigned on the gated object (a test stubbing completeSimple, an extension wrapping it) replaces the gated
	// one until it is assigned back; assigning the gated function itself restores it.
	const overrides = new Map<PropertyKey, unknown>();
	// Bound once per function, so `models.getModel === models.getModel` like on the plain object. Bound to the target, so
	// its own internal calls (complete → stream) are not gated a second time.
	const bound = new WeakMap<object, unknown>();
	return new Proxy(target, {
		get(t, prop, receiver) {
			if (prop === GATE_CONDITIONAL_STREAM) return simpleIfValid;
			if (overrides.has(prop)) return overrides.get(prop);
			if (Object.hasOwn(gated, prop)) return gated[prop as keyof MutableModels];
			const v = Reflect.get(t, prop, receiver);
			if (typeof v !== "function") return v;
			let b = bound.get(v);
			if (!b) bound.set(v, (b = v.bind(t)));
			return b;
		},
		set(t, prop, value) {
			if (!Object.hasOwn(gated, prop)) return Reflect.set(t, prop, value);
			if (value === gated[prop as keyof MutableModels]) overrides.delete(prop);
			else overrides.set(prop, value);
			return true;
		},
	});
}
