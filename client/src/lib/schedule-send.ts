import { fmt } from "./format";
import { localeTag, t } from "./i18n";
import { MAX_EVERY_MS, MIN_EVERY_MS } from "./schedules";

/**
 * The time choices of the composer's "예약 전송" sheet. Plain TypeScript, so they are tested without the component.
 * Times are the device's local time and leave as absolute ms, so the server's own time zone does not matter.
 */
const MIN = 60_000;

const inMinutes = (now: number, n: number) => Math.floor(now / MIN) * MIN + n * MIN;
function dayAt(now: number, days: number, hour: number): number {
	const d = new Date(now);
	return new Date(d.getFullYear(), d.getMonth(), d.getDate() + days, hour).getTime();
}

export interface Quick {
	label: string;
	value: number;
}
/** Quick times. "저녁 6시" gives way to "3시간 뒤" once it is less than an hour away. */
export function quickTimes(now: number): Quick[] {
	const evening = dayAt(now, 0, 18);
	return [
		{ label: t("30분 뒤"), value: inMinutes(now, 30) },
		{ label: t("1시간 뒤"), value: inMinutes(now, 60) },
		evening > inMinutes(now, 60) ? { label: t("저녁 6시"), value: evening } : { label: t("3시간 뒤"), value: inMinutes(now, 180) },
		{ label: t("내일 9시"), value: dayAt(now, 1, 9) },
	];
}
/** Quick intervals, in minutes. */
export const quickEvery = (): Quick[] => [
	{ label: t("30분"), value: 30 },
	{ label: t("1시간"), value: 60 },
	{ label: t("3시간"), value: 180 },
	{ label: t("24시간"), value: 1440 },
];

export const MIN_EVERY = MIN_EVERY_MS / MIN;
export const MAX_EVERY = MAX_EVERY_MS / MIN;
/** A step of the interval in minutes, kept inside the limits. */
export const stepEvery = (minutes: number, by: number): number => Math.min(MAX_EVERY, Math.max(MIN_EVERY, (Number.isFinite(minutes) ? minutes : 0) + by));

export function everyMinutesProblem(minutes: number): string | null {
	if (!Number.isInteger(minutes) || minutes < MIN_EVERY) return t("간격은 5분 이상이어야 합니다.");
	return minutes > MAX_EVERY ? t("간격은 30일 이하여야 합니다.") : null;
}

/** `at` moved to another clock time on the same day; `hour` 0-23. */
export function withClock(at: number, hour: number, minute: number): number {
	const d = new Date(at);
	return new Date(d.getFullYear(), d.getMonth(), d.getDate(), hour, minute).getTime();
}
/** `at` moved to the day of a date field (`2026-11-13`); null when that is not a date. */
export function withDate(at: number, value: string): number | null {
	const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
	if (!m) return null;
	const d = new Date(at);
	const next = new Date(+m[1]!, +m[2]! - 1, +m[3]!, d.getHours(), d.getMinutes());
	return next.getMonth() === +m[2]! - 1 && next.getDate() === +m[3]! ? next.getTime() : null;
}
/** The hour (0-23) of a 12-hour dial number, keeping the morning or afternoon it is in. */
export const hourOf = (dial: number, pm: boolean): number => (dial % 12) + (pm ? 12 : 0);

/** Which of the dial's twelve marks (0 at the top) a point is nearest to; `x`, `y` from the centre, y down. */
export const dialMark = (x: number, y: number): number => Math.round((Math.atan2(x, -y) * 6) / Math.PI + 12) % 12;

/** "오늘 오후 5:30", "내일 오전 9:00", "11월 29일 (토) 오전 9:00". */
export function whenLabel(at: number, now: number, locale: string = localeTag()): string {
	const time = fmt(locale, { hour: "numeric", minute: "2-digit" }).format(at);
	const day = (ms: number) => new Date(ms).toDateString();
	if (day(at) === day(now)) return t("오늘 {time}", { time });
	if (day(at) === day(dayAt(now, 1, 12))) return t("내일 {time}", { time });
	return `${fmt(locale, { month: "short", day: "numeric", weekday: "short" }).format(at)} ${time}`;
}
