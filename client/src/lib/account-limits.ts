import { localeTag, t } from "./i18n";
import { fmt } from "./format";

/** Minimal view of GET /acp/usage. Only the display preference is persisted, never the readings. */
export interface AccountLimits {
	profileId: string;
	agent: string;
	/** The account's display name (servers from before it omit it). */
	label?: string;
	plan?: string;
	status: "ok" | "unavailable" | "auth" | "error";
	windows: { id?: string; label: string; group?: string; usedPercent: number; windowMinutes: number | null; resetsAt?: number | null; amount?: LimitAmount }[];
	checkedAt?: number;
}

/** What a budget window has spent of its allowance (Mistral's monthly dollars), when the source says it. */
export interface LimitAmount {
	used: number;
	limit: number;
	/** ISO 4217 code ("USD"); without one the numbers read plain ("18 / 150"). */
	currency?: string;
}

/**
 * "$1.50 / $150": spent over the allowance, in the locale's digits and the currency's narrow sign; a whole amount
 * without cents, any other with two. A code Intl does not know reads plain ("1.50 / 150").
 */
export function amountText(a: LimitAmount): string {
	const one = (n: number): string => {
		const digits = Number.isInteger(n) ? 0 : 2;
		const opts: Intl.NumberFormatOptions = { minimumFractionDigits: digits, maximumFractionDigits: digits };
		try {
			if (a.currency) return new Intl.NumberFormat(localeTag(), { ...opts, style: "currency", currency: a.currency, currencyDisplay: "narrowSymbol" }).format(n);
		} catch {
			// an unknown code: the number alone
		}
		return new Intl.NumberFormat(localeTag(), opts).format(n);
	};
	return `${one(a.used)} / ${one(a.limit)}`;
}

/** How full a bar reads: plenty, getting low, nearly out. */
export type LimitTone = "ok" | "warn" | "danger";
export const limitTone = (remaining: number): LimitTone => (remaining <= 10 ? "danger" : remaining <= 30 ? "warn" : "ok");

export interface RemainingLimit {
	label: string;
	/** The window alone ("5시간", "주간"), without its pool. */
	window: string;
	group?: string;
	remaining: number;
	percent: string;
	tone: LimitTone;
	resetsAt: number | null;
}

type Window = AccountLimits["windows"][number];
/** Within a pool the 5-hour window reads first and the weekly ones under it, whatever order the CLI gave them. */
const windowRank = (w: Window): number =>
	w.windowMinutes === 300 || w.label === "5-hour" ? 0 : w.windowMinutes === 10_080 || w.label === "Weekly" || w.label.startsWith("Weekly · ") ? 1 : 2;

/** Pools keep the order the CLI gave them; inside each, 5-hour before weekly before the rest (stable otherwise). */
export function orderWindows<W extends Window>(windows: readonly W[]): W[] {
	const pools = new Map<string | undefined, number>();
	for (const w of windows) if (!pools.has(w.group)) pools.set(w.group, pools.size);
	return windows
		.map((w, i) => ({ w, i }))
		.sort((a, b) => pools.get(a.w.group)! - pools.get(b.w.group)! || windowRank(a.w) - windowRank(b.w) || a.i - b.i)
		.map(x => x.w);
}

/**
 * A window's name for people. The CLIs and extensions name windows in English by kind ("5-hour", "Weekly", "Monthly")
 * or by length ("1-day", "30-day", "2-hour", "Limit"), a scoped one as kind · scope ("Weekly · Opus", "Monthly · API":
 * the kind translated, the scope kept); anything else is the tool's own name, kept.
 */
export function windowName(label: string): string {
	const dot = label.indexOf(" · ");
	if (dot > 0) {
		const kind = label.slice(0, dot);
		const named = windowName(kind);
		return named === kind ? label : `${named} · ${label.slice(dot + 3)}`;
	}
	if (label === "5-hour") return t("{n}시간", { n: 5 });
	if (label === "Weekly") return t("주간");
	if (label === "Monthly" || label === "30-day") return t("월간");
	if (label === "1-day") return t("일간");
	if (label === "Limit") return t("한도");
	const m = /^(\d+)-(day|hour|minute)$/.exec(label);
	if (m) {
		const n = Number(m[1]);
		return m[2] === "day" ? t("{n}일", { n }) : m[2] === "hour" ? t("{n}시간", { n }) : t("{n}분", { n });
	}
	return label;
}

export function remainingLimits(q: AccountLimits | undefined): RemainingLimit[] {
	if (q?.status !== "ok") return [];
	return orderWindows(q.windows).flatMap(w => {
		if (!Number.isFinite(w.usedPercent) || w.usedPercent < 0 || w.usedPercent > 100) return [];
		const window = windowName(w.label);
		const remaining = Number((100 - w.usedPercent).toFixed(1));
		const percent = `${remaining.toLocaleString(localeTag())}%`;
		const resetsAt = typeof w.resetsAt === "number" && Number.isFinite(w.resetsAt) && w.resetsAt > 0 ? w.resetsAt : null;
		return [{ label: w.group ? `${w.group} · ${window}` : window, window, ...(w.group ? { group: w.group } : {}), remaining, percent, tone: limitTone(remaining), resetsAt }];
	});
}

/** Windows grouped by pool (a CLI may meter model families apart), in the order the CLI gave them. */
export function limitPools(limits: RemainingLimit[]): { group?: string; items: RemainingLimit[] }[] {
	const pools: { group?: string; items: RemainingLimit[] }[] = [];
	for (const l of limits) {
		const pool = pools.find(p => p.group === l.group);
		if (pool) pool.items.push(l);
		else pools.push({ group: l.group, items: [l] });
	}
	return pools;
}

/**
 * One entry per window kind ("5시간", "주간"), the tightest pool's reading for it, in first-seen order: the account header
 * shows these side by side so both windows read at a glance without opening it. Per-model weekly windows ("주간 · Opus")
 * fold into their kind; `window` is the kind alone, `label` still names the pool or model that is tightest.
 */
export function windowSummary(limits: RemainingLimit[]): RemainingLimit[] {
	const byKind = new Map<string, RemainingLimit>();
	for (const l of limits) {
		const kind = l.window.split(" · ")[0];
		const seen = byKind.get(kind);
		if (!seen || l.remaining < seen.remaining) byKind.set(kind, { ...l, window: kind });
	}
	return [...byKind.values()];
}

/**
 * When a window fills up again, short: "37분 후", "3시간 후", then the weekday and time ("토 오후 2:05"), then the date.
 * Null once it is past (the next reading carries the new time).
 */
export function resetLabel(ts: number | null, now: number = Date.now(), locale: string = localeTag()): string | null {
	if (ts === null || ts <= now) return null;
	const mins = Math.ceil((ts - now) / 60_000);
	if (mins < 60) return t("{n}분 후", { n: mins });
	if (mins < 24 * 60) return t("{h}시간 후", { h: Math.floor(mins / 60) });
	if (ts - now < 6 * 86_400_000) return fmt(locale, { weekday: "short", hour: "numeric", minute: "2-digit" }).format(ts);
	return fmt(locale, { month: "short", day: "numeric" }).format(ts);
}
