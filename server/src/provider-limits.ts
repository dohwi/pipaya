import type { Api, Credential, Model, MutableModels, SimpleStreamOptions, StreamOptions } from "@earendil-works/pi-ai";
import Type, { type Static } from "typebox";
import { CLAUDE_WINDOWS, epochMs, windowLabel, type AcpQuotaWindow } from "./acp/quota.ts";
import { redactSecrets } from "./acp/rpc.ts";
import { Nullable } from "./schemas.ts";

/**
 * Plan limits of the subscriptions signed in through the pi SDK (Settings → PI SDK): Claude Pro/Max (`anthropic`) and
 * ChatGPT Plus/Pro (`openai-codex`). Two sources, one reading per provider:
 *
 *  - Passive: every chat response of these providers carries the account's windows in its headers
 *    (`anthropic-ratelimit-unified-<5h|7d|7d_opus|7d_sonnet>-<utilization|reset>`, utilization a 0-1 fraction;
 *    `x-codex-<primary|secondary>-<used-percent|window-minutes|reset-at|reset-after-seconds>`), read as they pass
 *    (`observeResponses`). Codex over WebSocket has no response headers; its `codex.rate_limits` stream event is read instead.
 *  - Active: when there is no fresh reading (nobody chatted lately, or a Codex WebSocket turn brought none), the same
 *    usage endpoints the official apps use are asked with the stored login: `api.anthropic.com/api/oauth/usage`
 *    (utilization 0-100) and `chatgpt.com/backend-api/wham/usage` (`rate_limit.{primary,secondary}_window`,
 *    `additional_rate_limits[]`). The token comes from the model registry, which refreshes an expiring login the same
 *    way a chat does; it is sent only to these two fixed hosts and never logged or returned.
 *
 * API keys have no plan limits, so only OAuth logins are read. Readings live in memory only.
 */

export const PI_LIMIT_PROVIDERS = ["anthropic", "openai-codex"] as const;
export type PiLimitProvider = (typeof PI_LIMIT_PROVIDERS)[number];
export const isPiLimitProvider = (id: string): id is PiLimitProvider => (PI_LIMIT_PROVIDERS as readonly string[]).includes(id);

/** The official host each provider must talk to; a custom connection that took the id (a proxy) is not read. */
const OFFICIAL_HOST: Record<PiLimitProvider, string> = { anthropic: "api.anthropic.com", "openai-codex": "chatgpt.com" };
const USAGE_URL: Record<PiLimitProvider, string> = {
	anthropic: "https://api.anthropic.com/api/oauth/usage",
	"openai-codex": "https://chatgpt.com/backend-api/wham/usage",
};

export const ProviderUsageView = Type.Object({
	profileId: Type.String({ description: "The provider id (one reading per signed-in provider)" }),
	agent: Type.String({ description: "The provider id: anthropic or openai-codex" }),
	label: Type.String({ description: "The account's email for the owner's apps, else the provider's name" }),
	provider: Type.String({ description: "The provider's display name" }),
	status: Type.Union([Type.Literal("ok"), Type.Literal("unavailable"), Type.Literal("auth"), Type.Literal("error")], {
		description: "ok: windows read; unavailable: no plan limits reported; auth: the login was refused (sign in again); error: the read failed",
	}),
	windows: Type.Array(Type.Object({
		id: Type.String(),
		label: Type.String(),
		group: Type.Optional(Type.String()),
		usedPercent: Type.Number({ minimum: 0, maximum: 100 }),
		windowMinutes: Nullable(Type.Number()),
		resetsAt: Nullable(Type.Number({ description: "Epoch milliseconds" })),
	})),
	plan: Type.Optional(Type.String()),
	error: Type.Optional(Type.String()),
	checkedAt: Type.Number(),
});
export type ProviderUsageView = Static<typeof ProviderUsageView>;

export interface ProviderLimitReading {
	status: ProviderUsageView["status"];
	windows: AcpQuotaWindow[];
	plan?: string;
	error?: string;
	checkedAt: number;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const rec = (v: unknown) => (isRecord(v) ? v : undefined);
const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const num = (v: unknown): number | undefined => {
	const n = typeof v === "string" && v.trim() ? Number(v) : v;
	return typeof n === "number" && Number.isFinite(n) ? n : undefined;
};
const clampPct = (n: number) => Math.min(100, Math.max(0, n));
const lower = (h: Record<string, string>) => Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), String(v)]));

const CLAUDE_HEADER_WINDOWS: Record<string, string> = { "5h": "five_hour", "7d": "seven_day", "7d_opus": "seven_day_opus", "7d_sonnet": "seven_day_sonnet" };
const CLAUDE_BY_KEY = new Map(CLAUDE_WINDOWS.map(([key, label, minutes]) => [key, { label, minutes }]));

/** Anthropic's unified rate-limit headers (utilization as a 0-1 fraction, reset in epoch seconds). */
export function parseAnthropicHeaders(headers: Record<string, string>): AcpQuotaWindow[] {
	const h = lower(headers);
	const out: AcpQuotaWindow[] = [];
	for (const [short, key] of Object.entries(CLAUDE_HEADER_WINDOWS)) {
		const used = num(h[`anthropic-ratelimit-unified-${short}-utilization`]);
		if (used === undefined || used < 0) continue;
		const spec = CLAUDE_BY_KEY.get(key)!;
		// documented as a fraction; a value over 1 is already a percentage
		const pct = clampPct(used <= 1 ? used * 100 : used);
		out.push({ id: key, label: spec.label, usedPercent: Number(pct.toFixed(2)), windowMinutes: spec.minutes, resetsAt: epochMs(num(h[`anthropic-ratelimit-unified-${short}-reset`]) ?? h[`anthropic-ratelimit-unified-${short}-reset`]) });
	}
	return out;
}

/** The `active-limit` names that mean the account-wide plan (the bare primary/secondary headers are its windows). */
const CODEX_ACCOUNT_LIMITS = new Set(["", "codex", "codex-other", "default", "premium", "standard", "general", "account", "plan", "main"]);

function codexSlot(slot: "primary" | "secondary", used: number | undefined, minutes: number | undefined, resetsAt: number | null): AcpQuotaWindow | undefined {
	if (used === undefined || used < 0 || minutes === 0) return undefined;
	return { id: slot, label: windowLabel(minutes), usedPercent: clampPct(used), windowMinutes: minutes ?? null, resetsAt };
}

/** Codex's `x-codex-*` headers: the account's 5-hour (`primary`) and weekly (`secondary`) windows. */
export function parseCodexHeaders(headers: Record<string, string>, now = Date.now()): { windows: AcpQuotaWindow[]; plan?: string } {
	const h = lower(headers);
	const active = (h["x-codex-active-limit"] ?? "").trim().toLowerCase().replace(/_/g, "-");
	// a feature's own limit (image generation, code review) answered on the bare headers: not the plan's windows
	if (!CODEX_ACCOUNT_LIMITS.has(active) && !(h["x-codex-primary-window-minutes"] === "300" && h["x-codex-secondary-window-minutes"] === "10080")) return { windows: [] };
	const windows: AcpQuotaWindow[] = [];
	for (const slot of ["primary", "secondary"] as const) {
		const after = num(h[`x-codex-${slot}-reset-after-seconds`]);
		const resetsAt = epochMs(num(h[`x-codex-${slot}-reset-at`]) ?? h[`x-codex-${slot}-reset-at`]) ?? (after !== undefined && after >= 0 ? now + after * 1000 : null);
		const w = codexSlot(slot, num(h[`x-codex-${slot}-used-percent`]), num(h[`x-codex-${slot}-window-minutes`]), resetsAt);
		if (w) windows.push(w);
	}
	const plan = str(h["x-codex-plan-type"])?.toLowerCase();
	return { windows, ...(plan ? { plan } : {}) };
}

/** One `primary`/`secondary` window object of Codex (WHAM `*_window`, or a stream event's slot), seconds or minutes. */
function codexWindowObject(w: Record<string, unknown> | undefined, slot: "primary" | "secondary", prefix: string, group: string | undefined, now: number): AcpQuotaWindow | undefined {
	if (!w) return undefined;
	const seconds = num(w.limit_window_seconds ?? w.limitWindowSeconds);
	const minutes = seconds !== undefined ? Math.round(seconds / 60) : num(w.window_minutes ?? w.windowMinutes ?? w.window_duration_mins);
	const after = num(w.reset_after_seconds ?? w.resetAfterSeconds ?? w.resets_in_seconds);
	const resetsAt = epochMs(w.reset_at ?? w.resets_at ?? w.resetsAt) ?? (after !== undefined && after >= 0 ? now + after * 1000 : null);
	const out = codexSlot(slot, num(w.used_percent ?? w.usedPercent), minutes, resetsAt);
	return out && { ...out, id: `${prefix}${slot}`, ...(group ? { group } : {}) };
}

function codexLimits(container: Record<string, unknown> | undefined, prefix: string, group: string | undefined, now: number): AcpQuotaWindow[] {
	if (!container) return [];
	return (["primary", "secondary"] as const).flatMap((slot) => {
		const w = codexWindowObject(rec(container[`${slot}_window`] ?? container[`${slot}Window`] ?? container[slot]), slot, prefix, group, now);
		return w ? [w] : [];
	});
}

/** `GET chatgpt.com/backend-api/wham/usage`: the plan's windows and the extra metered features. */
export function parseCodexUsage(body: unknown, now = Date.now()): Pick<ProviderLimitReading, "status" | "windows" | "plan"> {
	const r = rec(body);
	const plan = str(r?.plan_type)?.toLowerCase();
	const windows = codexLimits(rec(r?.rate_limit ?? r?.rateLimit), "", undefined, now);
	const extra = Array.isArray(r?.additional_rate_limits) ? r.additional_rate_limits : [];
	for (const item of extra.slice(0, 10)) {
		const e = rec(item);
		const name = (str(e?.limit_name) ?? str(e?.metered_feature))?.slice(0, 40);
		const id = (str(e?.metered_feature) ?? name ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-");
		if (!e || !name || !id) continue;
		windows.push(...codexLimits(rec(e.rate_limit ?? e.rateLimit), `${id}:`, name, now));
	}
	return { status: windows.length ? "ok" : "unavailable", windows, ...(plan ? { plan } : {}) };
}

/** A Codex stream event that carries the plan's windows (`codex.rate_limits`, sent over WebSocket where no headers are). */
export function parseCodexRateLimitEvent(event: unknown, now = Date.now()): { windows: AcpQuotaWindow[]; plan?: string } | undefined {
	const e = rec(event);
	if (!e || typeof e.type !== "string" || !e.type.includes("rate_limits")) return undefined;
	const windows = codexLimits(rec(e.rate_limits ?? e.rateLimits) ?? e, "", undefined, now);
	if (!windows.length) return undefined;
	const plan = str(e.plan_type)?.toLowerCase();
	return { windows, ...(plan ? { plan } : {}) };
}

/** `GET api.anthropic.com/api/oauth/usage`: `{ five_hour: { utilization 0-100, resets_at }, seven_day, … }`. */
export function parseAnthropicUsage(body: unknown): Pick<ProviderLimitReading, "status" | "windows"> {
	const r = rec(body);
	const windows: AcpQuotaWindow[] = [];
	for (const [key, label, minutes] of CLAUDE_WINDOWS) {
		const w = rec(r?.[key]);
		const used = num(w?.utilization);
		if (used === undefined) continue;
		windows.push({ id: key, label, usedPercent: clampPct(used), windowMinutes: minutes, resetsAt: epochMs(w?.resets_at) });
	}
	return { status: windows.length ? "ok" : "unavailable", windows };
}

/** The windows a reading shows: the new ones, plus the earlier ones of the same login the new source does not carry. */
function merge(prev: ProviderLimitReading | undefined, next: ProviderLimitReading): ProviderLimitReading {
	if (next.status !== "ok" || prev?.status !== "ok") return next;
	const ids = new Set(next.windows.map((w) => w.id));
	const kept = prev.windows.filter((w) => !ids.has(w.id));
	return { ...next, windows: [...next.windows, ...kept], ...(next.plan ?? prev.plan ? { plan: next.plan ?? prev.plan } : {}) };
}

const shape = (q: ProviderLimitReading) => JSON.stringify([q.status, q.plan, q.windows.map((w) => [w.id, w.usedPercent, w.resetsAt && Math.round(w.resetsAt / 60_000)])]);

/** A reading stays fresh this long (a chat refreshes it for free through its headers). */
export const PROVIDER_LIMIT_TTL_MS = 5 * 60_000;
/** A failed read is retried no sooner than this. */
const ERROR_TTL_MS = 30_000;
/** Even a forced read reuses a reading this young. */
const FORCE_FLOOR_MS = 10_000;
/** After a chat on a provider whose answer brought no reading (Codex over WebSocket), its limits are asked this much later. */
export const AFTER_USE_MS = 8_000;
/** Background reads while someone looks at limits. */
const BACKGROUND_MS = 10 * 60_000;
const INTEREST_MS = 24 * 3600_000;
const FETCH_TIMEOUT_MS = 10_000;

export interface ProviderLimitsDeps {
	models: () => Pick<MutableModels, "getAuth" | "getProviders">;
	credential: (id: string) => Promise<Credential | undefined>;
	fetch?: typeof fetch;
	now?: () => number;
	afterUseMs?: number;
}

export class ProviderLimits {
	private cache = new Map<string, ProviderLimitReading>();
	private running = new Map<string, Promise<ProviderLimitReading>>();
	private listeners = new Set<(id: string) => void>();
	private afterUse = new Map<string, ReturnType<typeof setTimeout>>();
	private timer: ReturnType<typeof setInterval> | undefined;
	private interest = Number.NEGATIVE_INFINITY;
	private stopped = false;
	private now: () => number;
	private fetchImpl: typeof fetch;

	constructor(private deps: ProviderLimitsDeps) {
		this.now = deps.now ?? Date.now;
		this.fetchImpl = deps.fetch ?? fetch;
	}

	/** Hears when a provider's reading changed (status, windows or reset times), not when it was only read again. */
	listen(fn: (id: string) => void): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}

	cached(id: string): ProviderLimitReading | undefined { return this.cache.get(id); }

	/** Signed out or signed in again: the old login's numbers go. */
	forget(id: string): void {
		const had = this.cache.delete(id);
		this.running.delete(id);
		clearTimeout(this.afterUse.get(id));
		this.afterUse.delete(id);
		if (had) this.emit(id);
	}

	noteInterest(): void { this.interest = this.now(); }
	private interested(): boolean { return this.now() - this.interest < INTEREST_MS; }

	start(): void {
		if (this.timer || this.stopped) return;
		this.timer = setInterval(() => {
			if (!this.interested()) return;
			for (const id of this.cache.keys()) if (isPiLimitProvider(id)) void this.read(id).catch(() => {});
		}, BACKGROUND_MS);
		this.timer.unref?.();
	}

	stop(): void {
		this.stopped = true;
		clearInterval(this.timer);
		this.timer = undefined;
		for (const t of this.afterUse.values()) clearTimeout(t);
		this.afterUse.clear();
	}

	private emit(id: string): void {
		for (const fn of this.listeners) { try { fn(id); } catch { /* a listener never breaks a reading */ } }
	}

	private store(id: string, next: ProviderLimitReading): ProviderLimitReading {
		const before = this.cache.get(id);
		const v = merge(before, next);
		this.cache.set(id, v);
		if (!before || shape(before) !== shape(v)) this.emit(id);
		return v;
	}

	/** Is this the official endpoint of a provider whose limits are read (not a custom connection that took the id)? */
	private official(id: string, baseUrl: string | undefined): id is PiLimitProvider {
		if (!isPiLimitProvider(id) || !baseUrl) return false;
		try { return new URL(baseUrl).hostname === OFFICIAL_HOST[id]; } catch { return false; }
	}

	/** A chat response's headers (only the official hosts of the two providers are read). */
	observeHeaders(model: Pick<Model<Api>, "provider" | "baseUrl">, headers: Record<string, string>): void {
		if (this.stopped || !this.official(model.provider, model.baseUrl)) return;
		const parsed = model.provider === "anthropic" ? { windows: parseAnthropicHeaders(headers) } : parseCodexHeaders(headers, this.now());
		if (parsed.windows.length) this.store(model.provider, { status: "ok", ...parsed, checkedAt: this.now() });
		else this.noteUse(model.provider);
	}

	/** A raw stream event (Codex sends its windows as one over WebSocket). */
	observeEvent(model: Pick<Model<Api>, "provider" | "baseUrl">, event: unknown): void {
		if (this.stopped || model.provider !== "openai-codex" || !this.official(model.provider, model.baseUrl)) return;
		const parsed = parseCodexRateLimitEvent(event, this.now());
		if (parsed) this.store(model.provider, { status: "ok", ...parsed, checkedAt: this.now() });
		else this.noteUse(model.provider);
	}

	/** A chat ran on the provider: when no reading arrives with it, ask the usage endpoint a little later. */
	private noteUse(id: string): void {
		if (!this.interested() || this.afterUse.has(id)) return;
		const t = setTimeout(async () => {
			this.afterUse.delete(id);
			if (this.stopped || !isPiLimitProvider(id)) return;
			const hit = this.cache.get(id);
			if (hit && this.now() - hit.checkedAt < 60_000) return;
			// an API key on the same provider has no plan limits: nothing to ask
			const c = await this.deps.credential(id).catch(() => undefined);
			if (c?.type === "oauth" && !this.stopped) void this.read(id, true).catch(() => {});
		}, this.deps.afterUseMs ?? AFTER_USE_MS);
		t.unref?.();
		this.afterUse.set(id, t);
	}

	/** The providers whose limits can be read now: official, signed in with a subscription (OAuth). */
	async signedIn(): Promise<{ id: PiLimitProvider; name: string }[]> {
		const out: { id: PiLimitProvider; name: string }[] = [];
		for (const p of this.deps.models().getProviders()) {
			const id = p.id;
			if (!this.official(id, p.baseUrl) || !p.auth.oauth) continue;
			const c = await this.deps.credential(id).catch(() => undefined);
			if (c?.type === "oauth") out.push({ id, name: p.name ?? id });
		}
		return out;
	}

	/** The last reading at once (a fresh one started behind it when due); waits only when there is none yet. */
	readStale(id: PiLimitProvider): Promise<ProviderLimitReading> {
		const hit = this.cache.get(id);
		if (!hit) return this.read(id);
		void this.read(id).catch(() => {});
		return Promise.resolve(hit);
	}

	read(id: PiLimitProvider, force = false): Promise<ProviderLimitReading> {
		const running = this.running.get(id);
		if (running) return running;
		const hit = this.cache.get(id);
		const ttl = hit?.status === "ok" || hit?.status === "unavailable" ? PROVIDER_LIMIT_TTL_MS : ERROR_TTL_MS;
		if (hit && this.now() - hit.checkedAt < (force ? FORCE_FLOOR_MS : ttl)) return Promise.resolve(hit);
		const job: Promise<ProviderLimitReading> = this.fetchUsage(id).then((v) => {
			// A chat can supply newer windows while the endpoint is in flight, even in the same millisecond.
			const current = this.cache.get(id);
			if (this.running.get(id) !== job) return current ?? v;
			if (current && current !== hit) {
				if (v.status !== "ok" || current.status !== "ok") return current;
				// merge() keeps the original objects for windows not covered by chat headers.
				// Overlay only chat observations since this request began, not the old weekly cache.
				const windows = current.windows.filter(w => !hit?.windows.includes(w));
				const plan = current.plan === hit?.plan ? v.plan ?? current.plan : current.plan;
				return this.store(id, merge(v, { ...current, windows, plan }));
			}
			return this.store(id, v);
		});
		void job.finally(() => { if (this.running.get(id) === job) this.running.delete(id); }).catch(() => {});
		this.running.set(id, job);
		return job;
	}

	private async fetchUsage(id: PiLimitProvider): Promise<ProviderLimitReading> {
		const checkedAt = () => this.now();
		const fail = (status: "auth" | "error" | "unavailable", error: string): ProviderLimitReading => ({ status, windows: [], error: redactSecrets(error).slice(0, 300), checkedAt: checkedAt() });
		// checked again on every read: a connection may have taken the id (a proxy) since the reading was first made
		const provider = this.deps.models().getProviders().find((p) => p.id === id);
		if (!provider || !this.official(id, provider.baseUrl)) return fail("unavailable", "not the official endpoint");
		const stored = await this.deps.credential(id).catch(() => undefined);
		if (stored?.type !== "oauth") return fail("auth", "not signed in");
		let token: string | undefined;
		try {
			// refreshes an expiring login under the credential lock, like a chat request does
			token = (await this.deps.models().getAuth(id))?.auth.apiKey;
		} catch (e) {
			return fail("auth", e instanceof Error ? e.message : String(e));
		}
		if (!token) return fail("auth", "not signed in");
		const headers: Record<string, string> = { authorization: `Bearer ${token}`, accept: "application/json" };
		if (id === "anthropic") {
			headers["anthropic-beta"] = "oauth-2025-04-20";
			headers["user-agent"] = "claude-cli/2.1.0 (external, cli)";
		} else {
			const account = (stored as unknown as { accountId?: unknown }).accountId;
			if (typeof account === "string" && account) headers["chatgpt-account-id"] = account;
			headers["user-agent"] = "pipaya";
		}
		let res: Response;
		try {
			res = await this.fetchImpl(USAGE_URL[id], { headers, redirect: "error", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
		} catch (e) {
			return fail("error", e instanceof Error ? e.message : String(e));
		}
		if (res.status === 401 || res.status === 403) return fail("auth", `HTTP ${res.status}`);
		if (!res.ok) return fail("error", `HTTP ${res.status}`);
		let body: unknown;
		try { body = await res.json(); } catch { return fail("error", "invalid response"); }
		const parsed = id === "anthropic" ? parseAnthropicUsage(body) : parseCodexUsage(body, this.now());
		return { ...parsed, checkedAt: checkedAt() };
	}
}

type Observer = Pick<ProviderLimits, "observeHeaders" | "observeEvent">;

/** Stream options that hand the response headers (and Codex's raw events) to `observer` before the caller's own hooks. */
export function observeOptions<O extends StreamOptions | SimpleStreamOptions>(opts: O | undefined, observer: () => Observer | undefined): O {
	const next = { ...(opts ?? {}) } as O;
	next.onResponse = (response, model) => {
		try { observer()?.observeHeaders(model, response.headers); } catch { /* never breaks the chat */ }
		return opts?.onResponse?.(response, model);
	};
	next.onProviderStreamEvent = (data, model) => {
		try { observer()?.observeEvent(model, data); } catch { /* never breaks the chat */ }
		return opts?.onProviderStreamEvent?.(data, model);
	};
	return next;
}

/**
 * The registry's models with every chat request of the limit-reading providers observed (`observeOptions`); every other
 * request and every other method passes through untouched.
 */
export function observeModels(target: MutableModels, observer: () => Observer | undefined): MutableModels {
	const wrap = <F extends (m: Model<Api>, c: any, o?: any) => any>(fn: F): F =>
		((m: Model<Api>, c: unknown, o?: StreamOptions) => (isPiLimitProvider(m.provider) ? fn(m, c, observeOptions(o, observer)) : fn(m, c, o))) as F;
	const stream = wrap(target.stream.bind(target));
	const streamSimple = wrap(target.streamSimple.bind(target));
	const own: Partial<MutableModels> = {
		stream,
		streamSimple,
		complete: (m, c, o) => stream(m, c, o).result(),
		completeSimple: (m, c, o) => streamSimple(m, c, o).result(),
	};
	// bound once per function, so `models.getModel === models.getModel` like on the plain object
	const bound = new WeakMap<object, unknown>();
	return new Proxy(target, {
		get(t, prop, receiver) {
			if (Object.hasOwn(own, prop)) return own[prop as keyof MutableModels];
			const v = Reflect.get(t, prop, receiver);
			if (typeof v !== "function") return v;
			let b = bound.get(v);
			if (!b) bound.set(v, (b = v.bind(t)));
			return b;
		},
	});
}
