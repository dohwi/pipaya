import { SETTINGS_LINK_TARGETS, settingsHref, type SettingsLinkTarget } from "@shared/settings-links";
import { msg, t } from "./i18n";
import type { SettingsFocus } from "./settings-focus";
import type { SettingsSectionAlias, SettingsTabId } from "./settings-search";

type Tab = SettingsTabId | SettingsSectionAlias;
/** Targets that are one block inside a section: the section to open and the heading or row to bring into view. */
const ROWS = {
	terminal: { tab: "input", label: msg("터미널") },
	footer: { tab: "display", label: msg("푸터") },
	limits: { tab: "notifications", label: msg("계정 잔량") },
	compaction: { tab: "defaults", label: msg("컨텍스트 압축 모델") },
	"system-model": { tab: "defaults", label: msg("시스템 모델") },
	"fallback-model": { tab: "defaults", label: msg("폴백 모델") },
	"image-model": { tab: "defaults", label: msg("이미지 모델") },
	delegate: { tab: "tools", label: msg("서브에이전트 위임 설정") },
	workdir: { tab: "sessions", label: msg("기본 작업 폴더") },
	"system-prompt": { tab: "sessions", label: msg("기본 시스템 프롬프트") },
	"notification-policy": { tab: "sessions", label: msg("알림 정책") },
	retention: { tab: "sessions", label: msg("자동 삭제") },
} as const satisfies Partial<Record<SettingsLinkTarget, { tab: Tab; label: string }>>;

// Chat navigation only. Never forward a custom URI to the OS or accept server ids or mutations.
export function settingsLink(href: string): { tab: Tab; focus: SettingsFocus | null } | undefined {
	const target = SETTINGS_LINK_TARGETS.find((x) => href === settingsHref(x));
	if (!target) return undefined;
	if (!(target in ROWS)) return { tab: target as Exclude<SettingsLinkTarget, keyof typeof ROWS>, focus: null };
	const row = ROWS[target as keyof typeof ROWS];
	return { tab: row.tab, focus: { kind: "label", text: t(row.label) } };
}
