import { DEFAULT_HISTORY_DAYS, HISTORY_KEEP_MS, MAX_EVERY_MS, MAX_PROMPT, MAX_TASKS, MAX_TITLE, MIN_EVERY_MS } from "@shared/schedules";
import { clockMinutes, fmt } from "./format";
import { localeTag, t } from "./i18n";
import type { Schedule, ScheduleStatus } from "./types";

/**
 * Helpers of the scheduled-tasks page. Plain TypeScript (no runes), so they are unit-tested directly.
 * Limits are shared directly from `server/src/shared/schedules.ts` (`@shared/schedules`).
 */
export { DEFAULT_HISTORY_DAYS, HISTORY_KEEP_MS, MAX_EVERY_MS, MAX_PROMPT, MAX_TASKS, MAX_TITLE, MIN_EVERY_MS };

export type EveryUnit = "minute" | "hour" | "day";
export const UNIT_MS: Record<EveryUnit, number> = { minute: 60_000, hour: 3_600_000, day: 86_400_000 };

/** The interval as a person wrote it: an amount and a unit. */
export interface Every {
	amount: number;
	unit: EveryUnit;
}

export const everyMs = (e: Every): number => e.amount * UNIT_MS[e.unit];

/** The largest unit that divides the interval evenly: 7_200_000 -> 2 hours, 90 minutes stay minutes. */
export function splitEvery(ms: number): Every {
	for (const unit of ["day", "hour", "minute"] as const) {
		if (ms % UNIT_MS[unit] === 0 && ms >= UNIT_MS[unit]) return { amount: ms / UNIT_MS[unit], unit };
	}
	return { amount: Math.max(1, Math.round(ms / UNIT_MS.minute)), unit: "minute" };
}

/** Why an interval is not acceptable (a sentence for the form), or null when it is. A fraction, 0, NaN and out-of-range all fail. */
export function everyProblem(e: Every): string | null {
	if (!Number.isFinite(e.amount) || !Number.isInteger(e.amount) || e.amount <= 0) return t("간격은 1 이상의 정수로 입력하세요.");
	const ms = everyMs(e);
	if (ms < MIN_EVERY_MS) return t("간격은 5분 이상이어야 합니다.");
	if (ms > MAX_EVERY_MS) return t("간격은 30일 이하여야 합니다.");
	return null;
}

/** `2026-11-13T09:30` (what <input type="datetime-local"> holds, local time) -> ms; null when empty or unreadable. */
export function parseLocal(value: string): number | null {
	const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value.trim());
	if (!m) return null;
	const [y, mo, d, h, mi] = m.slice(1).map(Number) as [number, number, number, number, number];
	const date = new Date(y, mo - 1, d, h, mi, 0, 0);
	// new Date rolls 02-31 over to 03-03: reject what did not survive
	return date.getFullYear() === y && date.getMonth() === mo - 1 && date.getDate() === d && date.getHours() === h && date.getMinutes() === mi ? date.getTime() : null;
}

/** ms -> the value of <input type="datetime-local"> in local time. */
export function toLocalInput(ms: number): string {
	const d = new Date(ms);
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** "10분마다", "2시간마다", "한 번". */
export function cadence(s: Pick<Schedule, "kind" | "everyMs">): string {
	if (s.kind === "once" || s.everyMs === null) return t("한 번");
	const e = splitEvery(s.everyMs);
	if (e.unit === "minute" && e.amount > 60) return t("{h}시간 {m}분마다", { h: Math.floor(e.amount / 60), m: e.amount % 60 });
	return e.unit === "day" ? t("{n}일마다", { n: e.amount }) : e.unit === "hour" ? t("{n}시간마다", { n: e.amount }) : t("{n}분마다", { n: e.amount });
}

export type StatusTone = "ok" | "warn" | "danger" | "neutral";

/** The last result as a short label and a Badge tone. */
export function resultOf(s: Pick<Schedule, "lastStatus" | "enabled" | "failCount" | "kind">): { label: string; tone: StatusTone } | null {
	const status: ScheduleStatus | null = s.lastStatus;
	if (!status) return null;
	switch (status) {
		case "ok": return { label: t("보냄"), tone: "ok" };
		case "skipped_busy": return { label: t("실행 중이라 건너뜀"), tone: "warn" };
		case "skipped_closed": return { label: t("닫은 대화라 건너뜀"), tone: "warn" };
		case "skipped_expired": return { label: t("시간이 지나 건너뜀"), tone: "warn" };
		case "error": return { label: s.enabled ? t("실패 {n}회", { n: s.failCount }) : t("실패로 꺼짐"), tone: "danger" };
	}
}

/** A name for the row: the title, else the prompt's first line cut short. */
export function labelOf(s: Pick<Schedule, "title" | "prompt">, max = 60): string {
	const title = s.title?.trim();
	if (title) return title;
	const line = (s.prompt.split("\n").find((l) => l.trim()) ?? "").trim();
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** Why a one-time task is not shown as "next": used up. */
export const isUsedUp = (s: Pick<Schedule, "kind" | "enabled" | "lastStatus">): boolean => s.kind === "once" && !s.enabled && s.lastStatus !== null;

/** The list split in two: what is still to come (sorted by sortSchedules) and the finished one-time tasks, latest run first. */
export function splitSchedules(list: readonly Schedule[]): { pending: Schedule[]; finished: Schedule[] } {
	const finished = list.filter(isUsedUp).sort((a, b) => (b.lastRunAt ?? b.updatedAt) - (a.lastRunAt ?? a.updatedAt) || b.createdAt - a.createdAt);
	return { pending: sortSchedules(list.filter((s) => !isUsedUp(s))), finished };
}

/** When the server deletes a finished task (uses custom `keepMs` when provided). */
export const purgeAt = (s: Pick<Schedule, "lastRunAt" | "updatedAt">, keepMs: number = HISTORY_KEEP_MS): number => (s.lastRunAt ?? s.updatedAt) + keepMs;

/** Soonest first; switched-off ones last, in the order they were made. */
export function sortSchedules(list: readonly Schedule[]): Schedule[] {
	return [...list].sort((a, b) => {
		if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
		if (a.enabled) return (a.nextRunAt ?? 0) - (b.nextRunAt ?? 0) || a.createdAt - b.createdAt;
		return a.createdAt - b.createdAt;
	});
}

/** What the sidebar shows about a set of tasks: how many are switched on and when the soonest runs next. */
export interface ScheduleSummary {
	count: number;
	next: number | null;
}
export const NO_SCHEDULES: ScheduleSummary = { count: 0, next: null };

/**
 * The switched-on tasks of one server, counted overall and per conversation, each with its soonest next run.
 * A task that is off (or used up) is not counted, and an on task without a next time counts but sets no time.
 */
export function summarizeSchedules(list: readonly Pick<Schedule, "sessionId" | "enabled" | "nextRunAt">[]): { all: ScheduleSummary; bySession: Map<string, ScheduleSummary> } {
	const soonest = (a: number | null, b: number | null) => (a === null ? b : b === null ? a : Math.min(a, b));
	const all = { count: 0, next: null as number | null };
	const bySession = new Map<string, ScheduleSummary>();
	for (const s of list) {
		if (!s.enabled) continue;
		all.count++;
		all.next = soonest(all.next, s.nextRunAt);
		const one = bySession.get(s.sessionId) ?? { count: 0, next: null };
		one.count++;
		one.next = soonest(one.next, s.nextRunAt);
		bySession.set(s.sessionId, one);
	}
	return { all, bySession };
}

/**
 * The tasks listed in one conversation's queue: the ones that will run (switched on), soonest first. A paused, failed-off
 * or used-up task is not coming, so it is not in the queue; Settings > Scheduled tasks keeps it (off, or under past tasks).
 */
export const composerSchedules = (list: readonly Schedule[], sessionId: string): Schedule[] =>
	sortSchedules(list.filter((s) => s.sessionId === sessionId && s.enabled));

/** The last run went wrong or was skipped: the composer row marks its time. */
export const lastRunTone = (s: Pick<Schedule, "lastStatus">): "warn" | "danger" | null =>
	s.lastStatus === "error" ? "danger" : s.lastStatus?.startsWith("skipped") ? "warn" : null;

const sameDay = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

/**
 * When a task runs next, as short as it can be read at a glance (the queue rows and the settings list). The mirror of
 * pastLabel (lib/format.ts), counted in clock minutes like it, so it turns over on the minute with every other label:
 *  - this clock minute (or already due): "곧"
 *  - under 1 hour: "N분 후" ("오후 12:12" at 12:00 reads "12분 후")
 *  - under 6 hours: "N시간 M분 후" ("2시간 후" on the hour)
 *  - later today: the time, "오후 2:05"
 *  - tomorrow: "내일 오전 9:00"
 *  - within a week: the weekday and time, "토 오후 2:05"
 *  - further: the date, "11월 29일"
 * Close times read as a countdown, far ones as a date: "6일 후" says less than the date it stands for.
 * The full date and time stay in the tooltip (fullTime). `now` and `locale` are for tests and the caller's clock.
 */
export function nextRunLabel(ts: number, now: number = Date.now(), locale: string = localeTag()): string {
	const mins = clockMinutes(now, ts);
	if (mins < 1) return t("곧");
	if (mins < 60) return t("{n}분 후", { n: mins });
	if (mins < 6 * 60) {
		const h = Math.floor(mins / 60);
		const m = mins % 60;
		return m ? t("{h}시간 {m}분 후", { h, m }) : t("{h}시간 후", { h });
	}
	const at = new Date(ts);
	const time = fmt(locale, { hour: "numeric", minute: "2-digit" }).format(ts);
	const today = new Date(now);
	if (sameDay(at, today)) return time;
	if (sameDay(at, new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1))) return t("내일 {time}", { time });
	if (ts - now < 6 * 86_400_000) return `${fmt(locale, { weekday: "short" }).format(ts)} ${time}`;
	return fmt(locale, { month: "short", day: "numeric" }).format(ts);
}

/** A dedicated scheduled session does not require an existing eligible chat. */
export const canAddSchedule = (dedicatedSupported: boolean, eligibleCount: number): boolean =>
	dedicatedSupported || eligibleCount > 0;
