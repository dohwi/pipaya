import { isAcpProvider } from "./agent-family";
import { msg, t } from "./i18n";
import { settingVisibleOnDevice, type DeviceSettingGate, type SettingsDeviceCaps } from "./settings-device";
import { builtInToolNames, toolLabel, toolSearchText } from "./tool-settings";
import type { ProviderInfo, ToolsInfo } from "./types";

/**
 * The settings window's sections. `server: false` ones are common to every server (device settings and backup); `server: true` ones belong to the chosen server (the server group).
 *
 * Stable routing groups. The nav expands general into DEVICE_SECTIONS:
 *  - Common (3): 이 기기, 단축키, 백업
 *  - Server (7):
 *      - server: 서버 (연결 정보 · 버전 · 접속 기기)
 *      - agent: 모델 (모델 연결 · 기본/이미지 모델), 에이전트 (도구 · 서브에이전트 · 명령 보호), MCP
 *      - workflow: 대화 (기본 폴더 · 자동 삭제 · 프롬프트 템플릿 · 음성 입력), 예약 작업
 *      - ext: 확장 (마켓플레이스 · 설치 · 권한 · 설정)
 */
export const SETTINGS_TABS = [
	{ id: "general", label: msg("이 기기"), icon: "settings", sub: msg("화면 · 입력 · 알림 · 고급"), server: false, cluster: "common" },
	{ id: "keys", label: msg("단축키"), icon: "keyboard", sub: msg("키 지정과 초기화"), server: false, cluster: "common" },
	{ id: "backup", label: msg("백업"), icon: "download", sub: msg("설정 내보내기 · 가져오기"), server: false, cluster: "common" },
	{ id: "sessions", label: msg("대화 관리"), icon: "chat", sub: msg("작업 폴더 · 알림 · 자동 삭제 · 템플릿 · 음성 입력"), server: true, cluster: "workflow" },
	{ id: "schedules", label: msg("예약 작업"), icon: "clock", sub: msg("정해진 때에 대화로 프롬프트 보내기"), server: true, cluster: "workflow" },
	{ id: "models", label: msg("모델"), icon: "key", sub: msg("기본 모델 · API · CLI 계정 · PI SDK"), server: true, cluster: "agent" },
	{ id: "tools", label: msg("에이전트 도구"), icon: "widgets", sub: msg("도구 · 서브에이전트 · 명령 보호"), server: true, cluster: "agent" },
	{ id: "mcp", label: msg("MCP"), icon: "plug", sub: msg("MCP 서버 연결"), server: true, cluster: "agent" },
	{ id: "srvext", label: msg("서버 확장"), icon: "bolt", sub: msg("마켓플레이스 · 설치 · 권한 · 설정"), server: true, cluster: "ext" },
	{ id: "info", label: msg("서버 연결"), icon: "server", sub: msg("연결 정보 · 버전 · 접속 기기"), server: true, cluster: "server" },
] as const;
export type SettingsTabId = (typeof SETTINGS_TABS)[number]["id"];

export const DEVICE_SECTIONS = [
	{ id: "display", icon: "monitor", label: msg("화면") },
	{ id: "input", icon: "cursor", label: msg("입력") },
	{ id: "notifications", icon: "bell", label: msg("알림") },
	{ id: "advanced", icon: "settings", label: msg("고급") },
] as const;
export type DeviceSection = (typeof DEVICE_SECTIONS)[number]["id"];
export function deviceSection(value: string | undefined): DeviceSection {
	return DEVICE_SECTIONS.find(x => x.id === value)?.id ?? "display";
}

/**
 * Legacy / sub-tab ids accepted by `openSettings(...)` and routed into their parent section. Under "모델": `defaults`
 * (the server-wide model choices, which take any model), `pisdk` (subscription sign-ins through the PI SDK), `api`,
 * `acp` (all agent CLI accounts in one pane) and `acp:<agent>` (the unified CLI pane focused on that CLI's group).
 */
export type SettingsSectionAlias = DeviceSection | "servers" | "agent" | "devices" | "guard" | "defaults" | "pisdk" | "api" | "acp" | `acp:${string}` | "templates" | "voice";

/** The "모델" sub-tabs: defaults, PI SDK sign-ins, API connections, and the unified agent CLI pane (`acp` or `acp:<agent>` target). */
export type ModelsSub = "defaults" | "pisdk" | "api" | "acp" | `acp:${string}`;
export const isModelsSub = (v: string | undefined): v is ModelsSub => v === "defaults" || v === "pisdk" || v === "api" || v === "acp" || (!!v && /^acp:[a-z0-9-]+$/.test(v));

/**
 * The "모델" sub-tab to show: all agent CLIs share one "acp" tab (deep links like "acp:codex" also land on it, and
 * fall back to API only when the server offers no agent CLIs at all).
 */
export function shownModelsSub(want: ModelsSub, clis: readonly string[] | null): "defaults" | "pisdk" | "api" | "acp" {
	if (want === "defaults" || want === "pisdk" || want === "api") return want;
	return clis && !clis.length ? "api" : "acp";
}

/** The connection manager for the picker’s selected model, using its actual credential type. */
export function modelConnectionTab(provider: string | undefined, providers: readonly Pick<ProviderInfo, "id" | "builtin" | "storedCredential">[]): ModelsSub {
	if (isAcpProvider(provider)) {
		const agent = provider?.slice(4);
		return agent ? `acp:${agent}` : "acp";
	}
	return providers.some(p => p.id === provider && p.builtin && p.storedCredential === "oauth") ? "pisdk" : "api";
}

export function resolveSettingsTab(raw: string): { tab: SettingsTabId; sub?: string } {
	if (isModelsSub(raw)) return { tab: "models", sub: raw };
	switch (raw) {
		case "display": case "input": case "notifications": case "advanced": return { tab: "general", sub: raw };
		case "servers": return { tab: "info" };
		case "devices": return { tab: "info", sub: "devices" };
		case "agent": return { tab: "models" };
		case "guard": return { tab: "tools", sub: "guard" };
		case "templates": return { tab: "sessions", sub: "templates" };
		case "voice": return { tab: "sessions", sub: "voice" };
		default:
			return { tab: (SETTINGS_TABS.some((x) => x.id === raw) ? raw : "general") as SettingsTabId };
	}
}

/** A server's own sections need the server to answer; only "서버" (info: address, token) stays open while it is offline. */
export const needsOnlineServer = (id: string) => SETTINGS_TABS.some((x) => x.id === id && x.server) && id !== "info";

/**
 * The section shown as the server drops and comes back. Offline, a section that needs the server gives way to "info" and
 * is remembered (`parked`); once online again it comes back, unless the person picked another section meanwhile. A phone
 * that went to the browser to sign in reconnects on return, and must land on the section it left, not on "서버".
 */
export function offlineTab(s: { tab: string; parked: string | null; online: boolean }): { tab: string; parked: string | null } {
	if (!s.online && needsOnlineServer(s.tab)) return { tab: "info", parked: s.tab };
	if (s.online && s.parked) return { tab: s.tab === "info" ? s.parked : s.tab, parked: null };
	return { tab: s.tab, parked: s.parked };
}

/** Settings that are not a tab of their own; `words` are what a person may type to find them (any language). */
export const SETTINGS_ITEMS: { tab: SettingsTabId; sub?: string; device?: DeviceSettingGate; label: string; words: string }[] = [
	{ tab: "backup", sub: "transfer", label: msg("기기 설정 이전"), words: "transfer export import clipboard canary device migration 내보내기 가져오기 클립보드 카나리 기기 이전" }, // i18n-ok: search words in either language
	{ tab: "general", sub: "display", label: msg("언어"), words: "language 한국어 english" }, // i18n-ok: search words in either language
	{ tab: "general", sub: "display", label: msg("강조 색상"), words: "accent color colour primary blue teal green violet rose monochrome 색깔 블루 틸 그린 바이올렛 로즈 모노크롬" }, // i18n-ok: search words
	{ tab: "general", sub: "display", label: msg("테마"), words: "theme dark light 다크 라이트 어둡게 밝게" }, // i18n-ok: search words in either language
	{ tab: "general", sub: "display", label: msg("화면 배율"), words: "zoom scale size 배율 확대 축소 크기" }, // i18n-ok: search words in either language
	{ tab: "general", sub: "display", label: msg("작업 내역 펼쳐 두기"), words: "tool calls work expand collapse verbose ctrl+o 도구 호출 작업 내역 펼치기 접기 자세히" }, // i18n-ok: search words in either language
	{ tab: "general", sub: "display", label: msg("새 채팅 효과"), words: "seasonal new chat background effect 배경 효과" }, // i18n-ok: search words in either language
	{ tab: "general", sub: "display", label: msg("출력 속도 표시"), words: "footer output speed average 요청별 평균 푸터" }, // i18n-ok: search words in either language
	{ tab: "general", sub: "display", label: msg("동작 줄이기"), words: "reduced motion animation spark transition 동작 줄이기 애니메이션 모션 효과" }, // i18n-ok: search words in either language
	{ tab: "general", sub: "display", device: "tray", label: msg("트레이 아이콘"), words: "tray menu bar menubar icon status background close window 트레이 메뉴 막대 메뉴바 아이콘 상태 표시 백그라운드 창 닫기" }, // i18n-ok: search words in either language
	{ tab: "general", sub: "input", label: msg("@멘션 클릭"), words: "mention tag chip modal peek quick open click 멘션 태그 세션 대화 클릭 모달 미리보기 빠른보기 바로이동" }, // i18n-ok: search words in either language
	{ tab: "general", sub: "input", label: msg("그래프에서 대화 클릭"), words: "graph view session chat card modal peek quick open click 그래프 뷰 세션 대화 카드 클릭 모달 미리보기 빠른보기 바로이동" }, // i18n-ok: search words in either language
	{ tab: "general", sub: "notifications", label: msg("완료 알림 클릭"), words: "toast notice done failed modal peek quick open click 완료 실패 알림 토스트 클릭 모달 미리보기 바로이동" }, // i18n-ok: search words in either language
	{ tab: "general", sub: "input", device: "hover", label: msg("멘션 미리 보기 카드"), words: "mention hover tooltip preview card session chat 멘션 호버 툴팁 미리보기 미리 보기 카드 세션 대화" }, // i18n-ok: search words in either language
	{ tab: "general", sub: "input", device: "desktopSend", label: msg("보내기 키"), words: "send key enter ctrl+enter cmd+enter newline composer 보내기 키 엔터 줄바꿈 입력" }, // i18n-ok: search words in either language
	{ tab: "general", sub: "input", device: "desktopSend", label: msg("실행 중 보내기"), words: "running enter steer queue followup follow-up alt+enter 실행 중 작업 중 엔터 보내기 끼워 넣기 대기열 팔로우업" }, // i18n-ok: search words in either language
	{ tab: "general", sub: "input", label: msg("CLI 실행 중 보내기"), words: "cli acp queue steer 대기열 끼워 넣기" }, // i18n-ok: search words in either language
	{ tab: "general", sub: "input", label: msg("MCP 서버 자동완성"), words: "mcp /mcp: server autocomplete slash suggestions composer 자동완성 자동 완성 슬래시 추천 입력" }, // i18n-ok: search words in either language
	{ tab: "general", sub: "input", device: "touchHold", label: msg("길게 눌러 바로 대기열에 넣기"), words: "mobile touch hold long press queue followup follow-up steer send menu 모바일 터치 길게 꾹 대기열 팔로우업 끼워 넣기 전송 선택창" }, // i18n-ok: search words in either language
	{ tab: "general", sub: "notifications", label: msg("알림 미리보기"), words: "notification previews privacy lock screen push 알림 내용 숨기기 잠금 화면 푸시" }, // i18n-ok: search words in either language
	{ tab: "general", sub: "notifications", label: msg("알림음"), words: "sound volume notification voice recording 소리 볼륨 크기 알림 음성 녹음" }, // i18n-ok: search words in either language
	{ tab: "general", sub: "input", label: msg("마이크 권한"), words: "microphone permission access recording mic 마이크 권한 허용 차단 초기화 녹음" }, // i18n-ok: search words in either language
	{ tab: "general", sub: "input", device: "voiceDuck", label: msg("녹음 중 미디어 소리 줄이기"), words: "voice stt duck ducking media audio volume lower quiet mute recording 음성 녹음 인식 미디어 소리 볼륨 줄이기 낮추기 음소거 오디오" }, // i18n-ok: search words in either language
	{ tab: "general", sub: "input", label: msg("터미널"), words: "terminal font size 글꼴 폰트 글자 크기 maple mono" }, // i18n-ok: search words in either language
	{ tab: "general", sub: "input", label: msg("앱 단축키 우선"), words: "terminal shortcut priority keybinding 터미널 단축키 우선 먹히지" }, // i18n-ok: search words in either language
	{ tab: "general", sub: "advanced", label: msg("화면 확장 업데이트 자동 유지"), words: "extension update trust auto approve ui-components ui-style 화면 확장 업데이트 자동 유지 승인" }, // i18n-ok: search words in either language
	{ tab: "general", sub: "advanced", label: msg("안전 모드"), words: "safe mode extensions off disable troubleshoot 안전 모드 확장 중지 문제 해결" }, // i18n-ok: search words in either language
	{ tab: "general", sub: "advanced", label: msg("앱 업데이트"), words: "update version alerts notifications startup 자동 업데이트 알림 새 버전 시작 확인" }, // i18n-ok: search words in either language
	{ tab: "keys", label: msg("입력창 기본 편집 단축키 우선"), words: "shortcut input terminal native cursor arrow cmd ctrl edit line start end 입력창 터미널 기본 편집 커서 화살표 단축키 네이티브 줄 처음 끝" }, // i18n-ok: search words in either language
	{ tab: "keys", label: msg("입력 중에도 음성 입력 단축키 사용"), words: "voice microphone dictation shortcut input composer terminal focus typing 음성 마이크 받아쓰기 단축키 입력창 터미널 포커스 입력 중" }, // i18n-ok: search words in either language
	{ tab: "info", sub: "devices", label: msg("접속 기기"), words: "device phone qr pair mobile 기기 폰 모바일 페어링 연결 링크" }, // i18n-ok: search words in either language
	{ tab: "models", sub: "api", label: msg("모델 연결"), words: "model provider key api 모델 연결 키 프로바이더" }, // i18n-ok: search words in either language
	{ tab: "models", sub: "defaults", label: msg("새 대화 기본 모델"), words: "default model new chat start reasoning thinking speed 기본 모델 새 대화 시작 추론 강도 속도" }, // i18n-ok: search words in either language
	{ tab: "models", sub: "pisdk", label: msg("PI SDK 로그인"), words: "pi sdk oauth subscription login sign in pro max plus 구독 로그인 계정" }, // i18n-ok: search words in either language
	{ tab: "models", sub: "defaults", label: msg("컨텍스트 압축 모델"), words: "compaction compact summary auto threshold keep recent tokens max prompt style prepare ahead background 컨텍스트 압축 모델 요약 자동 미리 준비 기준 보존 토큰 최대 길이 프롬프트 스타일 지침" }, // i18n-ok: search words in either language
	{ tab: "models", sub: "defaults", label: msg("시스템 모델"), words: "system model title purpose session name group handle refresh periodic interval prompt style language follow-up suggestions 시스템 모델 대화 제목 역할 세션 이름 그룹 이름 코드네임 중간 자동 갱신 주기 간격 프롬프트 스타일 언어 지침 다음 질문 추천 개수" }, // i18n-ok: search words in either language
	{ tab: "models", sub: "defaults", label: msg("폴백 모델"), words: "fallback retry zero output model 폴백 모델 대체 우회 재시도 무응답" }, // i18n-ok: search words in either language
	{ tab: "models", sub: "defaults", label: msg("이미지 모델"), words: "image model picture draw generate 이미지 모델 그림 생성" }, // i18n-ok: search words in either language
	{ tab: "tools", label: msg("에이전트 도구"), words: "tools agent permission 도구 에이전트" }, // i18n-ok: search words in either language
	{ tab: "tools", sub: "guard", label: msg("명령 보호"), words: "guard bash rm find delete mkfs wipefs blkdiscard sgdisk dd tee fork bomb chmod chown chgrp 명령 보호 차단 보안 안전 삭제 디스크 포크 권한" }, // i18n-ok: search words in either language
	{ tab: "tools", sub: "guard", label: msg("추가 명령 보호"), words: "curl wget sh remote script shutdown reboot poweroff halt systemctl init git push force --force -f 원격 스크립트 종료 재부팅 강제 푸시" }, // i18n-ok: search words in either language
	{ tab: "models", sub: "acp", label: msg("에이전트 CLI 계정"), words: "acp agent cli profile code codex agy github copilot 코파일럿 login account subscription model hide show compaction compact auto threshold token limit 에이전트 CLI 프로필 코덱스 로그인 계정 구독 모델 숨기기 표시 압축 자동 기준 토큰" }, // i18n-ok: search words in either language
	{ tab: "mcp", label: msg("MCP 서버"), words: "mcp server tool 도구 서버 연결" }, // i18n-ok: search words in either language
	{ tab: "sessions", label: msg("CLI 권한 모드"), words: "cli permission mode accept edits approval 수정 자동 승인 권한 계획 모드" }, // i18n-ok: bilingual search terms
	{ tab: "sessions", label: msg("새 대화 기본 연결"), words: "new chat session default launch recent connection endpoint cli api model profile 새 대화 기본 연결 최근 모델 프로필" }, // i18n-ok: search words in either language
	{ tab: "sessions", label: msg("기본 작업 폴더"), words: "folder workdir directory workspace cwd default 기본 폴더 작업 폴더 작업 디렉터리 워크스페이스" }, // i18n-ok: search words in either language
	{ tab: "sessions", label: msg("기본 시스템 프롬프트"), words: "system prompt default base instructions custom override 기본 시스템 프롬프트 지침 수정 커스텀" }, // i18n-ok: search words in either language
	{ tab: "sessions", label: msg("에이전트 간 대화는 알림 안 함"), words: "quiet peers agent notification mute policy 에이전트 간 대화 알림 안 함 정책 끄기" }, // i18n-ok: search words in either language
	{ tab: "sessions", label: msg("폰으로 다시 알림"), words: "escalate mobile push notification delay phone policy 폰으로 다시 알림 모바일 푸시 지연 정책" }, // i18n-ok: search words in either language
	{ tab: "sessions", label: msg("자동 삭제"), words: "retention delete cleanup old auto 보관 자동 삭제 정리 오래된" }, // i18n-ok: search words in either language
	{ tab: "sessions", sub: "templates", label: msg("프롬프트 템플릿"), words: "prompt template slash command /prompt: 프롬프트 템플릿 명령 상용구" }, // i18n-ok: search words in either language
	{ tab: "sessions", sub: "voice", label: msg("음성 입력"), words: "voice stt speech transcribe whisper dictation mic microphone 음성 마이크 받아쓰기 변환 서버 주소 경로 모델 언어 키" }, // i18n-ok: search words in either language
	{ tab: "srvext", label: msg("확장 마켓플레이스"), words: "marketplace store extensions install plugin 마켓플레이스 스토어 확장 설치" }, // i18n-ok: search words in either language
	{ tab: "schedules", label: msg("예약 작업"), words: "schedule scheduled task timer cron repeat interval later 예약 반복 정기 주기 자동 실행 알람" }, // i18n-ok: search words in either language
	{ tab: "general", sub: "display", label: msg("푸터"), words: "footer status bar alignment wrap layout 화면 하단 상태 아이콘 푸터 정렬 줄바꿈 항목" }, // i18n-ok: search words in either language
	{ tab: "general", sub: "notifications", label: msg("잔량 부족 알림"), words: "limit alert usage 사용량 한도 알림" }, // i18n-ok: search words in either language
	{ tab: "sessions", label: msg("자동 삭제 범위"), words: "retention delete closed open scope 열린 대화 포함 닫은 대화만 자동 삭제 범위" }, // i18n-ok: search words in either language
];

const norm = (s: string) => s.toLowerCase();
/** The words of a query: split on whitespace, case-insensitive. Empty = no search. */
export const queryWords = (query: string) => norm(query).split(/\s+/).filter(Boolean);
/** Every word of the query appears somewhere in `text`. */
export const matches = (words: readonly string[], text: string) => words.every((w) => norm(text).includes(w));

export interface Hit {
	key: string;
	title: string;
	where: string;
	combo?: string;
	target: { tab: SettingsTabId; sub?: string; keyFilter?: string; tool?: string };
}

/** Arrow navigation wraps and works against the current filtered results. */
export function nextSearchHit(hits: readonly Hit[], key: string, delta: -1 | 1): Hit | undefined {
	if (!hits.length) return undefined;
	const at = hits.findIndex(h => h.key === key);
	const start = at < 0 ? (delta === 1 ? -1 : 0) : at;
	return hits[(start + delta + hits.length) % hits.length];
}

export interface ShortcutEntry {
	id: string;
	label: string;
	hint?: string;
	combo: string;
	/** The combo as the person reads it ("Ctrl+B") */
	shown: string;
}

/** One list for the search box: sections, loose settings and shortcuts that match. */
export function searchSettings(words: readonly string[], opts: { hasServer: boolean; serverOnline?: boolean; device?: SettingsDeviceCaps; tools?: Pick<ToolsInfo, "toggleable" | "locked"> | null; shortcuts: readonly ShortcutEntry[] }): Hit[] {
	if (!words.length) return [];
	const out: Hit[] = [];
	const tabName = (id: SettingsTabId) => t(SETTINGS_TABS.find((x) => x.id === id)!.label);
	const breadcrumb = (tab: SettingsTabId, sub?: string) => tab === "general" && sub ? `${t("이 기기")} · ${t(DEVICE_SECTIONS.find(x => x.id === sub)!.label)}` : tabName(tab);
	for (const x of SETTINGS_TABS) {
		if (x.id === "general") continue; // its visible rows are indexed below
		if (x.server && !opts.hasServer) continue;
		if (opts.serverOnline === false && needsOnlineServer(x.id)) continue;
		if (matches(words, `${t(x.label)} ${x.label} ${t(x.sub)}`)) out.push({ key: `tab:${x.id}`, title: t(x.label), where: x.sub ? t(x.sub) : t("설정"), target: { tab: x.id } });
	}
	for (const x of DEVICE_SECTIONS) {
		if (matches(words, `${t(x.label)} ${x.label} ${x.id} ${tabName("general")} ${t("내 설정")}`)) out.push({ key: `sub:general:${x.id}`, title: t(x.label), where: tabName("general"), target: { tab: "general", sub: x.id } });
	}
	for (const x of SETTINGS_ITEMS) {
		const isServer = SETTINGS_TABS.find((tab) => tab.id === x.tab)?.server;
		if (isServer && !opts.hasServer) continue;
		if (opts.serverOnline === false && (needsOnlineServer(x.tab) || x.sub === "devices")) continue;
		if (x.device && opts.device && !settingVisibleOnDevice(x.device, opts.device)) continue;
		if (matches(words, `${t(x.label)} ${x.label} ${x.words}`)) out.push({ key: `item:${x.label}`, title: t(x.label), where: breadcrumb(x.tab, x.sub), target: { tab: x.tab, ...(x.sub ? { sub: x.sub } : {}) } });
	}
	if (opts.hasServer && opts.serverOnline !== false) {
		const names = opts.tools ? new Set([...opts.tools.toggleable, ...opts.tools.locked]) : builtInToolNames;
		for (const name of names) {
			const aliases = name === "delegate" ? "subagent sub-agent helper role 역할 도우미" : name === "ask_user" ? "approval auto 승인 자동 모두 묻기" : ""; // i18n-ok: bilingual search terms, including the previous name for subagents
			if (matches(words, `${toolSearchText(name)} ${aliases}`)) {
				const hit: Hit = { key: `tool:${name}`, title: toolLabel(name), where: t("에이전트 도구"), target: { tab: "tools", tool: name } };
				out.push(hit);
			}
		}
	}
	for (const a of opts.shortcuts) {
		if (matches(words, `${t(a.label)} ${a.label} ${a.hint ? t(a.hint) : ""} ${a.combo} ${a.shown}`))
			out.push({ key: `key:${a.id}`, title: t(a.label), where: tabName("keys"), combo: a.shown, target: { tab: "keys", keyFilter: t(a.label) } });
	}
	// Stable within a tier, including aliases that match only a hint.
	const query = words.join(" ");
	function rank(h: Hit) {
		if (h.target.tool && norm(h.target.tool) === query) return 0;
		if (norm(h.title) === query) return 1;
		return matches(words, h.title) ? 2 : 3;
	}
	return out.sort((a, b) => rank(a) - rank(b));
}
