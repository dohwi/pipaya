import type { Api } from "./api";
import type { Activity } from "./activity";
import { compact } from "./format";
import { msg, t } from "./i18n";
import type { Goal, GoalStatus } from "./types";

const LABEL: Record<GoalStatus, string> = {
	active: msg("진행 중"),
	paused: msg("일시정지"),
	blocked: msg("막힘"),
	usage_limited: msg("사용 한도"),
	budget_limited: msg("예산 소진"),
	complete: msg("달성"),
};
export const goalLabel = (s: GoalStatus) => t(LABEL[s]);

/**
 * What a goal makes of its conversation's activity (`lib/activity`), so the goal mark, the agent's logo and its `@name`
 * share one colour: an active goal keeps the agent working (blue) between its turns too; a goal that stopped short
 * (stalled, usage limit, budget spent) needs the person (amber, "확인 필요"). Paused and achieved goals add nothing.
 */
export const goalActivity = (s: GoalStatus): Activity | null =>
	s === "active" ? "working" : s === "blocked" || s === "usage_limited" || s === "budget_limited" ? "asking" : null;

/** Badge tone: the activity colours (working blue, asking amber), green once achieved, grey while paused. */
export const goalTone = (s: GoalStatus): "info" | "ok" | "neutral" | "warn" =>
	s === "active" ? "info" : s === "complete" ? "ok" : s === "paused" ? "neutral" : "warn";

const STOP_HINT: Record<NonNullable<Goal["stopReason"]>, string> = {
	empty: msg("세 번 연속 응답이 없어 멈췄습니다. 모델 연결을 확인한 뒤 재개하세요."),
	repeated: msg("작업 없이 같은 답을 세 번 반복했습니다. 목표나 접근 방법을 구체화한 뒤 재개하세요."),
	tool_loop: msg("도구 호출이나 오류가 반복됐습니다. 마지막 도구 결과를 확인한 뒤 재개하세요."),
	turn_limit: msg("세 번 연속 실행 한도에 도달했습니다. 목표를 더 작게 나눠 보세요."),
	unmetered: msg("CLI에서 토큰 사용량을 확인할 수 없어 멈췄습니다. 사용량을 보고하는 모델로 바꾼 뒤 재개하세요."),
	restart: msg("서버가 다시 시작되어 멈췄습니다. 재개하면 이 목표를 이어서 진행합니다."),
	run_error: msg("실행 중 오류가 발생했습니다. 대화에서 오류를 확인한 뒤 재개하세요."),
	session_budget: msg("대화 토큰 예산을 다 썼습니다. /budget으로 대화 예산을 늘린 뒤 재개하세요."),
};
export const goalStopHint = (g: Goal) => g.stopReason && Object.hasOwn(STOP_HINT, g.stopReason) ? t(STOP_HINT[g.stopReason]) : "";

/** Can be resumed (Codex: paused, stalled, usage limited). */
export const resumable = (s: GoalStatus) => s === "paused" || s === "blocked" || s === "usage_limited";

/** "1분 20초", "2시간 5분": the time the agent spent on it (idle time between turns is not counted). */
export function goalTime(sec: number): string {
	const total = Math.max(0, Math.floor(sec));
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	const s = total % 60;
	if (h > 0) return m > 0 ? t("{h}시간 {m}분", { h, m }) : t("{h}시간", { h });
	if (m > 0) return s > 0 ? t("{m}분 {s}초", { m, s }) : t("{m}분", { m });
	return t("{s}초", { s });
}

export const goalTotalTime = (g: Goal) => t("누적 {time}", { time: goalTime(g.timeUsedSeconds) });

/** What it has used, short: "142k / 500k" against its budget, else "142k · 누적 2분 18초". */
export const goalUsage = (g: Goal) =>
	g.tokenBudget ? `${compact(g.tokensUsed)} / ${compact(g.tokenBudget)}` : `${compact(g.tokensUsed)} · ${goalTotalTime(g)}`;

/** "" | warn (80% of its budget) | danger (the budget stopped it). */
export const goalLevel = (g: Goal): "" | "warn" | "danger" =>
	g.status === "budget_limited" ? "danger" : g.tokenBudget && g.tokensUsed >= g.tokenBudget * 0.8 ? "warn" : "";

/** Token accounting changes during a turn. Only changes to the goal the user saw invalidate an edit. */
export function sameGoal(a: Goal | null, b: Goal | null): boolean {
	return a?.goalId === b?.goalId && a?.objective === b?.objective && a?.tokenBudget === b?.tokenBudget && a?.status === b?.status;
}

/** A missing entry in the local book does not mean that creating a goal is safe. */
export async function readGoal(api: Pick<Api, "goals">, id: string): Promise<Goal | null> {
	const { goals } = await api.goals(id);
	if (!Array.isArray(goals) || goals.length > 1 || (goals.length && goals[0]?.sessionId !== id)) throw new Error(t("불러오지 못했습니다"));
	return goals[0] ?? null;
}
