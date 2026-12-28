import type { Database } from "bun:sqlite";
import Type, { type Static } from "typebox";
import Value from "typebox/value";
import { ACP_AGENT_KINDS } from "../shared/cli-kinds.ts";
import { RpcError } from "./rpc.ts";
import type { AcpQuotaReading } from "./quota.ts";

/**
 * Automatic account switching for agent CLIs: when the account a chat runs on has spent its plan's usage limit (or,
 * if asked, is signed out), the chat goes on with the next account of the same CLI. The order of the accounts in the
 * settings is their priority: the first one that can run is used. Each CLI has its own switch (off by default), and
 * each account can be left out of the switching (`autoSwitch: false` on the profile).
 *
 * The other account keeps no memory of the chat (each account's CLI keeps its own conversations), so the chat's recent
 * transcript goes over with the prompt, as a handoff does.
 *
 * `distribute` (off unless saved) is a separate switch: a new chat is started on the account of that CLI with free turns
 * (`pickAccount` in profiles.ts), whatever `enabled` says about moving a running chat.
 */

export const ACP_FAILOVER_KINDS = ACP_AGENT_KINDS;
type Kind = (typeof ACP_FAILOVER_KINDS)[number];

const Entry = Type.Object({
	enabled: Type.Boolean({ description: "Switch to the next account when the chat's account has spent its usage limit" }),
	onSignedOut: Type.Boolean({ description: "Also switch when the chat's account turns out signed out" }),
	roundRobin: Type.Optional(Type.Boolean({ description: "Rotate eligible accounts per new automatic task while distribution is on. Default: fill in priority order." })),
	distribute: Type.Optional(Type.Boolean({ description: "Start a new chat on the account of this CLI with free turns (least over its limit when all are full) instead of always the first one; absent = off, and independent of `enabled`" })),
}, { additionalProperties: false });
export type AcpFailoverEntry = Static<typeof Entry>;
export const AcpFailoverSchema = Type.Object({ claude: Entry, codex: Entry, agy: Entry, copilot: Entry, opencode: Entry, pi: Entry }, { additionalProperties: false });
export type AcpFailoverSettings = Record<Kind, AcpFailoverEntry>;
const Patch = Type.Optional(Type.Partial(Entry));
export const AcpFailoverBody = Type.Object({ claude: Patch, codex: Patch, agy: Patch, copilot: Patch, opencode: Patch, pi: Patch }, { additionalProperties: false });
export type AcpFailoverPatch = Partial<Record<Kind, Partial<AcpFailoverEntry>>>;
export const DEFAULT_ACP_FAILOVER = (): AcpFailoverSettings => Object.fromEntries(ACP_FAILOVER_KINDS.map((k) => [k, { enabled: false, onSignedOut: false }])) as AcpFailoverSettings;

/** How long an account counts as spent when neither the CLI nor its last limit reading says when it comes back. */
export const EXHAUSTED_DEFAULT_MS = 30 * 60_000;
/** Never longer than this: a wrong reset time must not keep an account out for good. */
const EXHAUSTED_MAX_MS = 8 * 24 * 60 * 60_000;
/** An account that was signed out is tried again this long after (someone may sign it in meanwhile). */
export const SIGNED_OUT_MS = 10 * 60_000;

/** Why a CLI turn failed, as far as switching accounts goes. */
export type AcpFailure = { kind: "limit"; resetsAt?: number } | { kind: "auth" } | { kind: "other" };

/** On a reply the account's usage limit stopped (`pipayaLimit`): when it resets, and whether the turn had tried tools. */
export type AcpLimitMark = { resetsAt?: number; ranTools?: true };

/** "Resets in 1h28m52s" (Antigravity), "resets in 45m": when the limit comes back, from now. */
export function resetFromText(text: string, now = Date.now()): number | undefined {
	const m = /resets?\s+in\s+((?:\d+\s*[dhms]\s*)+)/i.exec(text);
	if (!m) return undefined;
	const unit = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 } as const;
	let ms = 0;
	for (const [, n, u] of m[1]!.matchAll(/(\d+)\s*([dhms])/gi)) ms += Number(n) * unit[u!.toLowerCase() as keyof typeof unit];
	return ms > 0 ? now + ms : undefined;
}

/**
 * A CLI that says its limit is spent as the reply's text and ends the turn normally (Antigravity writes
 * "⚠ Individual quota reached. … Resets in 1h28m52s." with stop reason end_turn). Only a short reply that is nothing
 * but such a notice counts: the warning sign and the CLI's own wording, never an answer that talks about quotas.
 */
const QUOTA_NOTICE = /^\s*⚠\uFE0F?\s*(?:individual quota reached|you have exhausted your quota|quota (?:exceeded|exhausted|reached)|you'?ve hit your (?:usage )?limit|(?:claude ai )?usage limit reached|rate limit(?:ed| reached| exceeded))/i;
export function quotaNotice(text: string, now = Date.now()): AcpFailure | undefined {
	const t = text.trim();
	if (!t || t.length > 400 || !QUOTA_NOTICE.test(t)) return undefined;
	const resetsAt = resetFromText(t, now);
	return { kind: "limit", ...(resetsAt ? { resetsAt } : {}) };
}

/**
 * What the CLIs say when the account's plan limit is spent: Claude Code (`rate_limit` error kind, "usage limit
 * reached", "hit your limit"), Codex (`usageLimitExceeded`, "You've hit your usage limit"), Antigravity
 * (`RESOURCE_EXHAUSTED`, "You have exhausted your quota on this model.", "individual quota reached"). Server capacity
 * ("model_capacity_exhausted", overloaded) is not the account's: another account would meet the same.
 */
const QUOTA_TEXT = /RESOURCE_EXHAUSTED|exhausted your quota|individual quota|quota (?:is )?(?:exceeded|exhausted|reached)|usage[ _-]?limit|rate[ _-]?limit|hit your (?:usage )?limit|limit (?:has been )?reached|too many requests|\b429\b|insufficient_quota|usageLimitExceeded|rateLimitExceeded|quota_exhausted|rate_limited/i;
const CAPACITY_TEXT = /capacity|overloaded|\b529\b|\b503\b/i;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A reset time in the error data (Claude Code `rateLimit.resetsAt`, Codex `resetsAt`, seconds or ms), if any. */
function resetOf(data: unknown, depth = 0): number | undefined {
	if (!isRecord(data) || depth > 3) return undefined;
	for (const key of ["resetsAt", "resets_at", "resetAt", "reset_time"]) {
		const v = data[key];
		const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? (Number.isFinite(Number(v)) ? Number(v) : Date.parse(v)) : NaN;
		if (Number.isFinite(n) && n > 0) return n < 1e12 ? n * 1000 : n;
	}
	for (const v of Object.values(data)) {
		const r = resetOf(v, depth + 1);
		if (r) return r;
	}
	return undefined;
}

function dataText(data: unknown): string {
	if (data === undefined) return "";
	try { return JSON.stringify(data).slice(0, 4000); } catch { return ""; }
}

/** Reads a turn's failure: the error the CLI failed it with (its message and data), or the text of a reply that is only an error. */
export function classifyAcpFailure(input: { error?: unknown; message?: string; signedOut?: boolean }): AcpFailure {
	if (input.signedOut) return { kind: "auth" };
	const e = input.error;
	const data = e instanceof RpcError ? e.data : undefined;
	if (isRecord(data)) {
		const kind = String(data.errorKind ?? data.category ?? "");
		const codex = dataText(data.codexErrorInfo);
		if (kind === "rate_limit" || kind === "quota_exhausted" || kind === "rate_limited" || /usageLimitExceeded|rateLimitExceeded/.test(codex)) return { kind: "limit", ...(resetOf(data) ? { resetsAt: resetOf(data) } : {}) };
	}
	const text = `${input.message ?? ""}\n${e instanceof Error ? e.message : ""}\n${dataText(data)}`;
	if (QUOTA_TEXT.test(text) && !(CAPACITY_TEXT.test(text) && !/quota|usage[ _-]?limit/i.test(text))) {
		const resetsAt = resetOf(data) ?? resetFromText(text);
		return { kind: "limit", ...(resetsAt ? { resetsAt } : {}) };
	}
	return { kind: "other" };
}

/** When a spent account comes back, from its last limit reading: the latest reset among windows at their limit. */
export function resetFromReading(reading: AcpQuotaReading | undefined, now: number): number | undefined {
	if (!reading || reading.status !== "ok") return undefined;
	const full = reading.windows.filter((w) => w.usedPercent >= 99.5 && w.resetsAt && w.resetsAt > now);
	return full.length ? Math.max(...full.map((w) => w.resetsAt!)) : undefined;
}

/** A reading that says the account has room again on every window outside per-model pools. */
function readingHasRoom(reading: AcpQuotaReading | undefined): boolean {
	if (!reading || reading.status !== "ok" || !reading.windows.length) return false;
	const general = reading.windows.filter((w) => !w.group);
	return general.length > 0 && general.every((w) => w.usedPercent < 99.5);
}

export interface FailoverCandidate { id: string; agent: string; enabled: boolean; pending: boolean; autoSwitch: boolean; signedOut: boolean; broken: boolean }

export class AcpFailover {
	/** Accounts known to be spent (or signed out), until when (memory only: a restart tries them again). */
	private spent = new Map<string, { until: number; why: "limit" | "auth" }>();
	private onChange: (() => void) | undefined;
	now: () => number = () => Date.now();

	constructor(private db: Database) {}

	listen(fn: () => void): void { this.onChange = fn; }

	get(): AcpFailoverSettings {
		const out = DEFAULT_ACP_FAILOVER();
		const row = this.db.query("SELECT data FROM settings WHERE key = 'acp_failover'").get() as { data: string } | null;
		if (!row) return out;
		let saved: unknown;
		try { saved = JSON.parse(row.data); } catch { return out; }
		if (!isRecord(saved)) return out;
		for (const k of ACP_FAILOVER_KINDS) if (Value.Check(Entry, saved[k])) out[k] = saved[k] as AcpFailoverEntry;
		return out;
	}

	set(patch: AcpFailoverPatch): AcpFailoverSettings {
		const next = this.get();
		for (const k of ACP_FAILOVER_KINDS) {
			const change = patch[k];
			if (!change) continue;
			next[k] = { ...next[k], ...Object.fromEntries(Object.entries(change).filter(([, v]) => v !== undefined)) };
		}
		this.db.query("INSERT INTO settings (key, data) VALUES ('acp_failover', $data) ON CONFLICT(key) DO UPDATE SET data = $data").run({ data: JSON.stringify(next) });
		return next;
	}

	/** Whether a failure of this kind on this CLI switches accounts. */
	switches(agent: string, failure: AcpFailure): boolean {
		const s = this.get()[agent as Kind];
		if (!s?.enabled) return false;
		return failure.kind === "limit" || (failure.kind === "auth" && s.onSignedOut);
	}

	/** Notes that an account is spent (or signed out) until `until` (a default wait when nobody knows). */
	mark(id: string, why: "limit" | "auth", until?: number): void {
		const now = this.now();
		const fallback = now + (why === "auth" ? SIGNED_OUT_MS : EXHAUSTED_DEFAULT_MS);
		const at = until && until > now ? Math.min(until, now + EXHAUSTED_MAX_MS) : fallback;
		const prev = this.spent.get(id);
		this.spent.set(id, { until: at, why });
		if (prev?.until !== at || prev.why !== why) this.onChange?.();
	}

	/** The account is usable again (signed in anew, a reading shows room, or the person cleared it). */
	clear(id: string): void {
		if (this.spent.delete(id)) this.onChange?.();
	}

	/** Until when an account counts as spent, or undefined when it does not (an expired mark is dropped). */
	spentUntil(id: string): { until: number; why: "limit" | "auth" } | undefined {
		const hit = this.spent.get(id);
		if (!hit) return undefined;
		if (hit.until <= this.now()) {
			this.spent.delete(id);
			return undefined;
		}
		return hit;
	}

	/** A new limit reading: a spent account whose general windows all have room again is usable at once. */
	noteReading(id: string, reading: AcpQuotaReading | undefined): void {
		if (this.spent.get(id)?.why === "limit" && readingHasRoom(reading)) this.clear(id);
	}

	/**
	 * The account to go on with after `current`: the first account of the same CLI, in priority (settings) order, that is
	 * switched on, signed in as far as is known, not broken, not left out of switching, not spent, and not `tried` in
	 * this run already. undefined when there is none.
	 */
	next(candidates: FailoverCandidate[], current: string, tried: ReadonlySet<string>): FailoverCandidate | undefined {
		const agent = candidates.find((c) => c.id === current)?.agent;
		if (!agent) return undefined;
		return candidates.find((c) => c.agent === agent && c.id !== current && !tried.has(c.id) && c.enabled && !c.pending && c.autoSwitch && !c.signedOut && !c.broken && !this.spentUntil(c.id));
	}

	forget(id: string): void { this.spent.delete(id); }
}

/** The model id on the other account: the same CLI model when that account offers it (or its list is not read yet), else its default. */
export function modelOnAccount(model: string, targetProfile: string, offered: readonly string[] | undefined): string {
	const cut = model.indexOf("/");
	if (cut < 0) return targetProfile;
	const value = model.slice(cut + 1);
	return !offered || offered.length === 0 || offered.includes(value) ? `${targetProfile}/${value}` : targetProfile;
}
