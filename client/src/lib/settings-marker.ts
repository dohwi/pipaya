import type { DevicePrefKey, DevicePrefValue } from "@shared/device-prefs";
import { languages, msg, t } from "./i18n";
import { ACTIONS, formatCombo } from "./keys";

const labels: Record<DevicePrefKey, string> = {
	theme: msg("테마"), accentColor: msg("강조 색상"), language: msg("언어"), uiScale: msg("배율"),
	sound: msg("알림음"), volume: msg("알림음 크기"), expandWork: msg("작업 내역 펼쳐 두기"),
	holdToQueue: msg("길게 눌러 바로 대기열에 넣기"), mcpAutocomplete: msg("MCP 서버 자동완성"),
	mentionClick: msg("@멘션 클릭"), graphClick: msg("그래프에서 대화 클릭"), noticeClick: msg("완료 알림 클릭"),
	mentionHover: msg("멘션 미리 보기 카드"), seasonal: msg("새 채팅 효과"), sendKey: msg("보내기 키"),
	runningEnter: msg("실행 중 보내기"), cliRunningEnter: msg("CLI 실행 중 보내기"), reducedMotion: msg("동작 줄이기"),
	nativeInputKeys: msg("입력창 기본 편집 단축키 우선"), voiceKeyInInputs: msg("입력 중에도 음성 입력 단축키 사용"),
	voiceDuckMedia: msg("녹음 중 미디어 소리 줄이기"), voiceDuckLevel: msg("녹음 중 미디어 소리 크기"),
	tray: msg("트레이 아이콘"), limitStrip: msg("잔량 표시줄"), limitAlert: msg("잔량 부족 알림"),
	terminal: msg("터미널"), footer: msg("푸터"), launchDefault: msg("새 대화 기본 연결"),
};

export function settingLabel(key: string): string {
	if (key.startsWith("keybindings.")) {
		const id = key.slice("keybindings.".length);
		const action = ACTIONS.find(a => a.id === id);
		return `${t("단축키")} · ${action ? t(action.label) : id}`;
	}
	return Object.hasOwn(labels, key) ? t(labels[key as DevicePrefKey]) : key;
}

const choices: Record<string, string> = {
	system: msg("시스템"), light: msg("라이트"), dark: msg("다크"), on: msg("항상"),
	peek: msg("미리 보기"), open: msg("바로 이동"), steer: msg("끼워 넣기"), queue: msg("대기열"),
	blue: msg("블루"), green: msg("그린"), teal: msg("틸"), rose: msg("로즈"), violet: msg("바이올렛"), mono: msg("모노크롬"),
};

export function settingValue(key: string, value: DevicePrefValue): string {
	if (typeof value === "boolean") return value ? t("켜짐") : t("꺼짐");
	if (key === "limitStrip") return value === "off" ? t("꺼짐") : t("켜짐");
	if (key === "limitAlert" && value === 0) return t("꺼짐");
	if (typeof value === "number") return `${value}%`;
	if (key === "language" && value !== "system") return languages().find(l => l.tag === value)?.name ?? value;
	if (key === "sendKey") return value === "mod-enter" ? formatCombo("Mod+Enter") : "Enter";
	return Object.hasOwn(choices, value) ? t(choices[value]!) : value;
}
