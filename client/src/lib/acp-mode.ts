import { ApiError } from "./api";
import { msg } from "./i18n";
import type { AcpState } from "./types";

export type PendingAcpMode = { modeId: string; snapshot: AcpState };

/** A newer ACP snapshot wins even if the POST has not settled yet. */
export function displayedAcpMode(acp: AcpState, pending: PendingAcpMode | null): string {
	return (pending?.snapshot === acp ? pending.modeId : acp.currentMode) ?? "";
}

export async function requestAcpMode(request: () => Promise<unknown>): Promise<"ok" | "forbidden"> {
	try {
		await request();
		return "ok";
	} catch (e) {
		if (e instanceof ApiError && e.status === 403) return "forbidden";
		throw e;
	}
}

type ModeText = { name: string; description: string };
/**
 * Korean names for the modes the bundled agent CLIs send, keyed by the CLI's mode id. An unknown id
 * (a newer CLI, a Codex permission profile) shows the CLI's own words.
 */
const KNOWN_MODES: Record<string, ModeText> = Object.assign(Object.create(null) as Record<string, ModeText>, {
	default: { name: msg("기본"), description: msg("수정과 명령 전에 물어봅니다") },
	manual: { name: msg("기본"), description: msg("수정과 명령 전에 물어봅니다") },
	"accept-edits": { name: msg("수정 자동 승인"), description: msg("작업 폴더 안 파일 수정은 묻지 않습니다") },
	acceptEdits: { name: msg("수정 자동 승인"), description: msg("작업 폴더 안 파일 수정은 묻지 않습니다") },
	plan: { name: msg("계획"), description: msg("바꾸기 전에 먼저 계획을 세웁니다") },
	auto: { name: msg("자동"), description: msg("CLI가 위험도를 보고 승인 여부를 정합니다") },
	bypassPermissions: { name: msg("권한 확인 끔"), description: msg("모든 수정과 명령을 묻지 않고 실행합니다") },
	dontAsk: { name: msg("묻지 않음"), description: msg("허용되지 않은 작업은 묻지 않고 거부합니다") },
	"read-only": { name: msg("읽기 전용"), description: msg("파일 수정과 인터넷 접속 전에 물어봅니다") },
	"workspace-write": { name: msg("작업 폴더 쓰기"), description: msg("작업 폴더는 수정하고 그 밖과 네트워크는 물어봅니다") },
	agent: { name: msg("자동 검토"), description: msg("위험해 보이는 작업만 물어봅니다") },
	"agent-full-access": { name: msg("전체 접근"), description: msg("샌드박스 없이 모든 파일과 인터넷을 묻지 않고 씁니다") },
});
/** Codex's plan switch arrives under the server's prefix (see COLLAB_PREFIX in server/src/acp/agent.ts). */
const COLLAB_PREFIX = "pipaya-collab:";

export function acpModeText(mode: AcpState["modes"][number], tr: (key: string) => string): ModeText {
	const known = KNOWN_MODES[mode.id] ?? KNOWN_MODES[mode.id.startsWith(COLLAB_PREFIX) ? mode.id.slice(COLLAB_PREFIX.length) : ""];
	return known ? { name: tr(known.name), description: tr(known.description) } : { name: mode.name, description: mode.description ?? "" };
}
