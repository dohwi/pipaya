import { msg, t, translate } from "./i18n";
import { isAcpProvider } from "./agent-family";
import { modelRefHintOf, modelRefName, splitModelRef } from "./model-name";
import type { ModelInfo, ProviderInfo, ToolsInfo } from "./types";

export const delegateModel = (m: ModelInfo) => !m.imageGeneration && (!isAcpProvider(m.provider) || m.cliDelegate === true);

export function mentionableModel(m: ModelInfo, providers: readonly ProviderInfo[]): boolean {
	return !m.imageGeneration && m.configured && m.available !== false && !providers.some(p => p.id === m.provider && !p.configured);
}

export function usableDelegateModel(m: ModelInfo, providers: readonly ProviderInfo[]): boolean {
	return delegateModel(m) && mentionableModel(m, providers);
}

/** Never borrow a name from a different connection with the same model id, or expose CLI profile ids. */
export function roleModelPreview(ref: string | undefined, models: readonly ModelInfo[], providers: readonly ProviderInfo[], ready: boolean) {
	if (!ref) return { name: t("대화 모델"), hint: t("호출한 대화의 모델"), invalid: false };
	const { provider, id } = splitModelRef(ref);
	if (!provider) return { name: id, hint: t("호출한 대화의 연결을 사용합니다"), invalid: false };
	const hit = models.find(m => m.provider === provider && m.id === id);
	const name = modelRefName(models, ref);
	const apiRef = modelRefHintOf(ref);
	const hint = hit?.account || apiRef || name;
	const invalid = ready && (!hit || !usableDelegateModel(hit, providers));
	return { name: invalid && apiRef ? apiRef : name, hint, invalid };
}

const builtInGroups = [
	{ id: "basic", label: msg("기본 작업"), names: ["read", "write", "edit", "ls", "grep", "glob", "bash", "bash_job", "workdir"] },
	{ id: "collaboration", label: msg("협업"), names: ["peer", "delegate", "ask_user"] },
	{ id: "automation", label: msg("자동화"), names: ["schedule", "goal"] },
	{ id: "connections", label: msg("연결 도구"), names: ["mcp", "mcp_skill", "generate_image"] },
	{ id: "app", label: msg("앱 도구"), names: ["sidebar", "app_settings", "server_settings"] },
];

// Labels are for scanning; the old full descriptions remain as tooltips and search terms.
const toolCopy = new Map<string, readonly [label: string, tooltip: string]>([
	["read", [msg("파일 읽기"), msg("파일 읽기 (read)")]],
	["write", [msg("파일 쓰기"), msg("파일 만들기 · 덮어쓰기 (write)")]],
	["edit", [msg("파일 수정"), msg("파일 일부 수정 (edit)")]],
	["ls", [msg("폴더 내용 보기"), msg("폴더 목록 (ls)")]],
	["grep", [msg("내용 검색"), msg("내용 검색 (grep)")]],
	["glob", [msg("파일 경로 검색"), msg("파일 경로 검색 (glob)")]],
	["bash", [msg("셸 명령 실행"), msg("셸 명령 실행 (bash)")]],
	["bash_job", [msg("백그라운드 작업"), msg("백그라운드 셸 작업 관리 (bash_job)")]],
	["workdir", [msg("작업 폴더 이동"), msg("작업 폴더 확인·이동 (workdir)")]],
	["peer", [msg("다른 세션 관리"), msg("다른 대화와 소통·관리: 메시지·읽기·목록·생성·중지·답변·그룹 (peer)")]],
	["delegate", [msg("서브에이전트 위임"), msg("일회성 서브에이전트에게 작업 위임 (delegate)")]],
	["ask_user", [msg("사용자에게 질문"), msg("CLI 실행 확인도 이 설정을 따릅니다. 끄면 자동 승인이 허용되지 않은 요청은 묻지 않고 거절합니다. 서버의 필수 승인은 유지됩니다 (ask_user)")]],
	["schedule", [msg("예약 작업"), msg("예약 작업 만들기·변경·삭제 (schedule)")]],
	["goal", [msg("세션 목표"), msg("세션 목표 조회·설정·완료 판정 (goal)")]],
	["mcp", [msg("MCP 서버 관리"), msg("MCP 서버 조회·추가·변경·삭제 (mcp)")]],
	["mcp_skill", [msg("MCP 스킬 읽기"), msg("MCP 서버가 제공하는 스킬 읽기 (mcp_skill)")]],
	["generate_image", [msg("이미지 생성"), msg("이미지 생성 (generate_image)")]],
	["sidebar", [msg("사이드바 정리"), msg("사이드바 정리: 폴더를 프로젝트로 묶기·풀기·이름·고정·순서 (sidebar)")]],
	["server_settings", [msg("서버 설정 변경"), msg("모델·CLI·압축·알림·보관·스킬 등 서버 설정 조회 및 변경 (server_settings)")]],
	["app_settings", [msg("앱 설정 변경"), msg("기기에 저장된 앱 설정 조회·변경: 테마·언어·확대·소리·단축키·터미널·하단 표시줄 (app_settings)")]],
]);

export const builtInToolNames = builtInGroups.flatMap(({ names }) => names);
export function toolLabel(name: string): string {
	const copy = toolCopy.get(name);
	return copy ? t(copy[0]) : name;
}
export function toolTooltip(name: string): string {
	const copy = toolCopy.get(name);
	return copy ? t(copy[1]) : name;
}
export function toolSearchText(name: string): string {
	const copy = toolCopy.get(name);
	return copy ? [name, ...copy, ...copy.map((key) => t(key)), ...copy.map((key) => translate("en", key))].join(" ") : name;
}

/** Only the server decides what is locked. Keep group and row positions independent of checked state. */
export function groupTools(info: Pick<ToolsInfo, "locked" | "toggleable" | "disabled">) {
	const locked = new Set(info.locked);
	const toggleable = new Set(info.toggleable.filter((name) => !locked.has(name)));
	const off = new Set(info.disabled);
	const known = new Set(builtInToolNames);
	const groups = [
		...builtInGroups,
		{ id: "extensions", label: msg("확장"), names: [...toggleable].filter((name) => !known.has(name)).sort() },
	];
	const lockedNames = [...builtInToolNames.filter((name) => locked.has(name)), ...[...locked].filter((name) => !known.has(name)).sort()];
	return groups.map(({ id, label, names }) => ({
		id,
		label,
		locked: id === "basic" ? lockedNames : [],
		rows: names.filter((name) => toggleable.has(name)).map((name) => ({ name, on: !off.has(name) })),
	})).filter(({ locked, rows }) => locked.length > 0 || rows.length > 0);
}
