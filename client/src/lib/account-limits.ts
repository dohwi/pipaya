import { localeTag, t } from "./i18n";

/** Minimal view of GET /acp/usage. Only the display preference is persisted, never the readings. */
export interface AccountLimits {
	profileId: string;
	agent: string;
	status: "ok" | "unavailable" | "auth" | "error";
	windows: { label: string; group?: string; usedPercent: number; windowMinutes: number | null }[];
}

export function remainingLimits(q: AccountLimits | undefined): string[] {
	if (q?.status !== "ok") return [];
	return q.windows.flatMap(w => {
		if (!Number.isFinite(w.usedPercent) || w.usedPercent < 0 || w.usedPercent > 100) return [];
		const label = w.label === "Weekly" ? t("주간") : w.label === "5-hour" ? t("{n}시간", { n: 5 }) : w.label;
		const percent = Number((100 - w.usedPercent).toFixed(1)).toLocaleString(localeTag());
		return [`${w.group ? `${w.group} · ` : ""}${label} ${percent}%`];
	});
}
