import { limitTone, orderWindows, remainingLimits, type AccountLimits, type LimitAmount, type LimitTone } from "./account-limits";
import { usedUp } from "./limit-meter";
import { K, read, write } from "./persist";
import type { Session } from "./types";

/**
 * The always-visible limit strip: one tile per agent CLI (as the server names it) and per extension source, each showing
 * the tightest window its accounts have left. Pure helpers here; the strip component and the feed live elsewhere.
 */

/** The pi SDK providers whose subscription limits the server reads (server/src/provider-limits.ts). */
export const PI_LIMIT_PROVIDERS: readonly string[] = ["anthropic", "openai-codex"];

/** Where the strip sits: the header's right end on wider screens / the sidebar top on a phone ("auto"), or nowhere. */
export type LimitStripMode = "auto" | "off";
export const parseLimitStripMode = (raw: unknown): LimitStripMode => (raw === "off" ? "off" : "auto");

/** Remaining share (0-100) at or under which a toast warns once per window reset. 0 = never. */
export const LIMIT_ALERT_STEPS = [0, 10, 20, 30] as const;
export type LimitAlertAt = (typeof LIMIT_ALERT_STEPS)[number];
export const parseLimitAlertAt = (raw: unknown): LimitAlertAt => ((LIMIT_ALERT_STEPS as readonly unknown[]).includes(raw) ? (raw as LimitAlertAt) : 10);

/** One reading the strip can show: an agent-CLI account, or an account an extension reported. */
export interface LimitAccount extends AccountLimits {
	/** Stable key across sources: `acp-<agent>\0<profileId>` or `ext:<extId>\0<accountId>`. */
	key: string;
	/** Account name shown in the sheet. */
	name: string;
	/** Tile it belongs to: an agent id or the provider an extension named. */
	tile: string;
	/** Who reported it: "acp" (agent CLIs), "pi" (pi SDK subscriptions) or `ext:<extension id>`. */
	source: string;
	/** The tile's name an extension gave (its provider); CLI tiles take the server's name instead. */
	provider?: string;
	/** An extension says this account is the one its source works on now (CLI accounts: see activeAccounts). */
	inUse?: boolean;
}

export interface LimitTile {
	id: string;
	label: string;
	/** Lowest remaining percentage over every window of every account in the tile; null when none has numbers. */
	remaining: number | null;
	tone: LimitTone | "none";
	/** Window kind that is tightest ("5시간", "주간"), for the tooltip. */
	window: string;
	accounts: LimitAccount[];
}

/** A CLI's id as a name when the server gave none: "codex" -> "Codex". */
export const agentLabel = (agent: string): string => (agent ? agent[0]!.toUpperCase() + agent.slice(1) : agent);

/**
 * The pi SDK subscription readings as strip accounts: one tile per provider (`pi:<provider>`, never a CLI's tile), named
 * by the provider the server gives and listing the signed-in account (its email when the server shows it).
 */
export function piAccounts(readings: ReadonlyMap<string, AccountLimits & { provider?: string }>): LimitAccount[] {
	return [...readings.entries()].map(([key, q]) => {
		const provider = q.provider?.trim() || q.agent;
		return { ...q, key, name: q.label?.trim() || provider, tile: `pi:${q.agent}`, provider, source: "pi" };
	});
}

/** Server readings use lowercase identifiers; keep a source's own mixed-case branding. */
export function planLabel(plan?: string): string {
	const name = plan?.trim().replace(/_/g, " ") ?? "";
	if (/^(unknown|none|n\/a)$/i.test(name)) return "";
	return name === name.toLowerCase() ? agentLabel(name) : name;
}

/** Tiles in first-seen order (the server's profile order), the hidden ones left out. */
export function limitTiles(accounts: LimitAccount[], hidden: readonly string[] = [], names: ReadonlyMap<string, string> = new Map()): LimitTile[] {
	const tiles = new Map<string, LimitTile>();
	for (const a of accounts) {
		if (hidden.includes(a.tile)) continue;
		let tile = tiles.get(a.tile);
		if (!tile) tiles.set(a.tile, (tile = { id: a.tile, label: tileLabel(a, names), remaining: null, tone: "none", window: "", accounts: [] }));
		add(tile, a);
	}
	return [...tiles.values()];
}

/** Count one account into a tile: its tightest window when that is the lowest so far. */
function add(tile: LimitTile, a: LimitAccount): void {
	tile.accounts.push(a);
	for (const l of remainingLimits(a)) {
		if (tile.remaining === null || l.remaining < tile.remaining) {
			tile.remaining = l.remaining;
			tile.window = l.label;
		}
	}
	tile.tone = tile.remaining === null ? "none" : limitTone(tile.remaining);
}

/**
 * What the strip draws for a tile: one meter per account (keyed by the account), or the tile itself when it has one.
 * Plans give accounts different allowances and a CLI reports only shares, so a mean over the accounts would weigh a
 * small plan like a large one: each account keeps its own bars. The account in use (`active`, see activeAccounts)
 * comes first, then the other usable ones in the server's order (the order auto-switch tries them), then the used-up
 * ones, then those without a reading.
 */
export function accountTiles(tile: LimitTile, active: ReadonlySet<string> = new Set()): LimitTile[] {
	if (tile.accounts.length < 2) return [tile];
	const rank = (a: LimitAccount) => (a.status !== "ok" || !remainingLimits(a).length ? 3 : usedUp(a) ? 2 : active.has(a.key) ? 0 : 1);
	return [...tile.accounts].sort((x, y) => rank(x) - rank(y)).map((a) => {
		const one: LimitTile = { id: a.key, label: tile.label, remaining: null, tone: "none", window: "", accounts: [] };
		add(one, a);
		return one;
	});
}

/**
 * The agent-CLI account in use per CLI, as limit keys (`acp-<cli>\0<profile>`): the open chat's when it runs on that
 * CLI, else the most recently active open chat's. The server keeps no "current account"; a chat names its account as
 * the first part of its model id, and a failover rewrites it there.
 */
export function activeAccounts(sessions: readonly Pick<Session, "id" | "provider" | "model" | "closed" | "updatedAt">[], openId: string | null | undefined): Set<string> {
	const pick = new Map<string, { key: string; open: boolean; at: number }>();
	for (const s of sessions) {
		if (s.closed || !/^acp-[a-z]+$/.test(s.provider) || !s.model) continue;
		const key = `${s.provider}\0${s.model.split("/", 1)[0]}`;
		const open = s.id === openId;
		const was = pick.get(s.provider);
		if (!was || (open && !was.open) || (!was.open && s.updatedAt > was.at)) pick.set(s.provider, { key, open, at: s.updatedAt });
	}
	return new Set([...pick.values()].map((p) => p.key));
}

/** The accounts in use: the CLIs' (activeAccounts) plus every one an extension marked `inUse`. */
export const inUseAccounts = (cli: ReadonlySet<string>, accounts: readonly LimitAccount[]): Set<string> =>
	new Set([...cli, ...accounts.filter((a) => a.inUse).map((a) => a.key)]);

/** Every tile id the accounts give, hidden or not (the settings list). */
export const tileIds = (accounts: LimitAccount[], names: ReadonlyMap<string, string> = new Map()): { id: string; label: string }[] =>
	[...new Map(accounts.map(a => [a.tile, { id: a.tile, label: tileLabel(a, names) }])).values()];

/**
 * A tile's name: the CLI's name from the server (`names` by `acp-<agent>`), or the provider's name (a pi SDK subscription,
 * or what an extension called its provider).
 */
export const tileLabel = (a: Pick<LimitAccount, "tile" | "source" | "provider">, names: ReadonlyMap<string, string> = new Map()): string =>
	a.source === "acp" ? names.get(`acp-${a.tile}`) || agentLabel(a.tile) : a.provider || a.tile;

/**
 * The name over one source's run of tiles: "CLI" for the app's own agent CLIs, "PI SDK" for the subscriptions signed in
 * through the pi SDK; for an extension, the prefix its tiles
 * share ("Relay" for "Relay · Alpha", "Relay · Beta"), else the extension's name, else its id.
 */
export function familyLabel(source: string, labels: readonly string[], extName?: string): string {
	if (source === "acp") return "CLI";
	if (source === "pi") return "PI SDK";
	const heads = labels.map((l) => (l.includes(" · ") ? l.slice(0, l.indexOf(" · ")).trim() : ""));
	const head = heads[0];
	if (head && heads.every((h) => h === head)) return head;
	return extName?.trim() || source.replace(/^ext:/, "");
}

/**
 * Windows that just crossed the alert line. `seen` remembers each window's last alert by its reset time, so one window
 * warns once until it fills up again; the caller keeps `seen` between readings. An account's first reading warns of nothing.
 */
const NEW_WINDOW_MS = 15 * 60_000;
const newWindow = (was: number | null, now: number | null) => was !== null && now !== null && now - was > NEW_WINDOW_MS;

export function limitAlerts(accounts: LimitAccount[], at: LimitAlertAt, seen: Map<string, number | null>): { account: LimitAccount; label: string; remaining: number }[] {
	if (!at) return [];
	const out: { account: LimitAccount; label: string; remaining: number }[] = [];
	for (const a of accounts) {
		// only the app's own readings warn (agent CLIs, pi SDK subscriptions): an extension's numbers show in the strip
		// but never raise an app toast
		if (a.source !== "acp" && a.source !== "pi") continue;
		const limits = remainingLimits(a);
		if (!limits.length) continue;
		// an account read for the first time (just connected, just added) only marks what is already low: old news
		const fresh = !seen.has(a.key);
		if (fresh) seen.set(a.key, null);
		for (const [i, l] of limits.entries()) {
			// keyed by the window as the server named it, not the translated label (a language switch is not a new window)
			const w = orderWindows(a.windows).filter(x => Number.isFinite(x.usedPercent) && x.usedPercent >= 0 && x.usedPercent <= 100)[i];
			const id = `${a.key}\0${w?.group ?? ""}\0${w?.label ?? l.label}`;
			if (l.remaining > at) {
				// back above the line (reset or a fresh window): it may warn again next time
				if (seen.has(id) && l.remaining > at + 5) seen.delete(id);
				continue;
			}
			// the same window unless its reset moved on by a real stretch (a CLI's reset time jitters by seconds between reads)
			if (seen.has(id) && !newWindow(seen.get(id) ?? null, l.resetsAt)) continue;
			seen.set(id, l.resetsAt);
			if (!fresh) out.push({ account: a, label: l.label, remaining: l.remaining });
		}
	}
	return out;
}

/**
 * Remembered view state per server: the strip's sideways scroll and the sheet's scroll. Only where you were, never the
 * readings. `open` (the accounts the old sheet had unfolded) still parses from old storage; nothing writes it any more.
 * Bounded so a server with many past accounts does not grow it forever.
 */
export interface LimitViewMemory {
	strip: number;
	sheet: number;
	open: string[];
}
const EMPTY: LimitViewMemory = { strip: 0, sheet: 0, open: [] };
const MAX_SERVERS = 20;
const MAX_OPEN = 50;

export function sanitizeViewMemory(raw: unknown): Record<string, LimitViewMemory> {
	const out: Record<string, LimitViewMemory> = {};
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
	for (const [server, v] of Object.entries(raw as Record<string, unknown>).slice(-MAX_SERVERS)) {
		if (!v || typeof v !== "object") continue;
		const o = v as Record<string, unknown>;
		const px = (n: unknown) => (typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.round(Math.min(n, 1e6)) : 0);
		out[server] = {
			strip: px(o.strip),
			sheet: px(o.sheet),
			open: Array.isArray(o.open) ? o.open.filter((x): x is string => typeof x === "string" && x.length <= 200).slice(-MAX_OPEN) : [],
		};
	}
	return out;
}

export function viewMemory(server: string): LimitViewMemory {
	return sanitizeViewMemory(read<unknown>(K.limitView, null))[server] ?? { ...EMPTY, open: [] };
}

export function rememberView(server: string, patch: Partial<LimitViewMemory>): void {
	const all = sanitizeViewMemory(read<unknown>(K.limitView, null));
	const { [server]: prev, ...rest } = all;
	// the server last touched goes to the end, so the cap drops the one unused longest
	write(K.limitView, { ...rest, [server]: { ...(prev ?? EMPTY), ...patch } });
}

/**
 * A window's `amount` ({used, limit, currency?}): both finite, nothing spent below 0, an allowance above 0, the currency
 * a three-letter code (upper-cased). Anything else drops the amount, never the window: the bar still has its percentage.
 */
export function parseAmount(raw: unknown): LimitAmount | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const o = raw as Record<string, unknown>;
	const { used, limit } = o;
	if (typeof used !== "number" || !Number.isFinite(used) || used < 0) return undefined;
	if (typeof limit !== "number" || !Number.isFinite(limit) || limit <= 0) return undefined;
	if (o.currency !== undefined && (typeof o.currency !== "string" || !/^[A-Za-z]{3}$/.test(o.currency))) return undefined;
	return { used, limit, ...(typeof o.currency === "string" ? { currency: o.currency.toUpperCase() } : {}) };
}

/** What `sdk.accountLimits.set` may carry: per call at most this many accounts, each with at most this many windows. */
export const MAX_EXT_ACCOUNTS = 50;
export const MAX_EXT_WINDOWS = 12;

/**
 * An extension's `sdk.accountLimits.set(accounts)` argument, checked and trimmed into strip accounts owned by `owner`. Unknown
 * fields are dropped, text is cut short, a bad window is skipped and a bad account is skipped (never thrown away whole:
 * one odd provider must not blank the rest). Throws only when the argument is not a list or is too long.
 */
export function parseExtensionLimits(owner: string, raw: unknown): LimitAccount[] {
	if (!Array.isArray(raw)) throw new TypeError("accountLimits.set expects an array of accounts");
	if (raw.length > MAX_EXT_ACCOUNTS) throw new RangeError(`accountLimits.set takes at most ${MAX_EXT_ACCOUNTS} accounts`);
	const text = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);
	const finite = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
	const out: LimitAccount[] = [];
	const ids = new Set<string>();
	for (const item of raw) {
		if (!item || typeof item !== "object" || Array.isArray(item)) continue;
		const o = item as Record<string, unknown>;
		const id = text(o.id, 80);
		const provider = text(o.provider, 40);
		if (!id || !provider || ids.has(id)) continue;
		ids.add(id);
		const windows: AccountLimits["windows"] = [];
		for (const w of Array.isArray(o.windows) ? o.windows.slice(0, MAX_EXT_WINDOWS) : []) {
			if (!w || typeof w !== "object") continue;
			const x = w as Record<string, unknown>;
			const label = text(x.label, 40);
			const used = finite(x.usedPercent);
			if (!label || used === undefined) continue;
			const minutes = finite(x.windowMinutes);
			const resets = finite(x.resetsAt);
			const group = text(x.group, 40);
			const amount = parseAmount(x.amount);
			windows.push({
				label,
				...(group ? { group } : {}),
				usedPercent: Math.min(100, Math.max(0, used)),
				windowMinutes: minutes !== undefined && minutes > 0 ? minutes : null,
				resetsAt: resets !== undefined && resets > 0 ? resets : null,
				...(amount ? { amount } : {}),
			});
		}
		const status = o.status === "auth" || o.status === "error" || o.status === "unavailable" ? o.status : windows.length ? "ok" : "unavailable";
		const checked = finite(o.checkedAt);
		const plan = text(o.plan, 40);
		out.push({
			key: `ext:${owner}\0${id}`,
			name: text(o.name, 80) ?? id,
			...(plan ? { plan } : {}),
			// its own tile, never a CLI's: an extension naming its provider "codex" must not add to the app's own reading
			tile: `ext:${owner}\0${provider}`,
			provider,
			source: `ext:${owner}`,
			agent: provider,
			profileId: id,
			status,
			windows: status === "ok" ? windows : [],
			...(checked !== undefined && checked > 0 ? { checkedAt: checked } : {}),
			...(o.inUse === true ? { inUse: true } : {}),
		});
	}
	return out;
}
