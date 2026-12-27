import { guardRuleMatch, GUARD_GROUP_LABELS } from "./guard.ts";
import { ADMIN_BOUNDARY } from "./question-policy.ts";

export const ADMIN_HELP = `${ADMIN_BOUNDARY} If elevation is unavoidable and ask_user is available, use it with only question (reason) and adminCommand (one exact, secret-free, self-contained line with absolute paths; sudo -k on Linux, PowerShell on Windows). Never request credentials or bypass OS prompts. Verify the result separately.`;

export function privilegeHint(output: string): string {
	return /sudo:.*(?:password|terminal|tty)|requires? elevation|administrator privileges|access is denied|registry access is not allowed|관리자 권한|액세스가 거부|레지스트리 액세스가 허용되지/i.test(output)
		? "\n[Possible privilege issue. Check ordinary permissions first. If ask_user is unavailable, report the blocker and stop the privileged step. " + ADMIN_HELP + "]" : "";
}

const done = "실행 완료";
const failed = "실행 실패";

/** Plain text only. Never send bytes to a terminal or treat an answer as permission to execute. */
export function adminPrompt(reason: string, command: string, platform = process.platform) {
	if (platform !== "linux" && platform !== "win32") throw new Error("Admin handoff requires Linux or Windows");
	for (const line of [reason, command]) {
		if (!line.trim() || line.length > 1024 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(line)) throw new Error("Use a short, visible single line for each of question and adminCommand");
	}
	const refusal = guardRuleMatch(command, { remoteExec: true });
	if (refusal) throw new Error(`refused by guard: ${refusal.why} (${refusal.group} · ${GUARD_GROUP_LABELS[refusal.group]}). Fixed admin handoff policy; changing bash guard settings cannot override it.`);
	const where = platform === "win32" ? "대상 PC의 관리자 PowerShell" : "대상 서버의 신뢰할 수 있는 터미널(SSH 등)";
	return {
		adminHandoff: true as const,
		question: `관리자 작업 요청: ${reason}\n아래 명령을 검토하고 동의할 때만 ${where}에서 직접 실행하세요. 비밀번호는 채팅에 입력하지 마세요.\n\n${command}`,
		options: [done, failed, "거절"], allowFreeText: false,
	};
}

export function adminResult(answer: string) {
	if (answer === done) return "Reported complete, not verified. Check the result without elevation before continuing. Do not repeat the command.";
	return answer === failed ? "Reported failed. Stop and diagnose without elevation; do not retry automatically." : "Declined or unanswered. Stop this privileged step; do not retry.";
}
