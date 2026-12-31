import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ACTIVITY_TONE, activityOf, activitySummary, setGoalActivity, type ActivityView } from "../src/lib/activity";
import { lastPromptOf, sentPrompts } from "../src/lib/composer/input-keys";
import { goalActivity, goalLevel, goalStopHint, goalTime, goalTone, goalUsage, resumable } from "../src/lib/goals";
import { setLang } from "../src/lib/i18n";
import type { Goal } from "../src/lib/types";

beforeEach(() => setLang("ko"));
afterAll(() => setLang("en"));

const baseGoal = (over: Partial<Goal> = {}): Goal => ({
	sessionId: "s1",
	goalId: "g1",
	objective: "Fix tests",
	status: "active",
	tokenBudget: null,
	tokensUsed: 142_380,
	timeUsedSeconds: 138,
	createdAt: 1,
	updatedAt: 1,
	...over,
});

afterEach(() => {
	setGoalActivity(() => null);
});

describe("goals helpers", () => {
	test("explains automatic stops in both languages but leaves legacy goals alone", () => {
		expect(goalStopHint(baseGoal({ status: "blocked" }))).toBe("");
		const g = baseGoal({ status: "blocked", stopReason: "repeated" });
		expect(goalStopHint(g)).toContain("세 번");
		setLang("en");
		expect(goalStopHint(g)).toContain("three times");
	});

	test("maps goal statuses to activity, tone, and resumability", () => {
		expect(goalActivity("active")).toBe("working");
		expect(goalActivity("blocked")).toBe("asking");
		expect(goalActivity("usage_limited")).toBe("asking");
		expect(goalActivity("budget_limited")).toBe("asking");
		expect(goalActivity("paused")).toBeNull();
		expect(goalActivity("complete")).toBeNull();

		expect(ACTIVITY_TONE.working).toBe("working");
		expect(goalTone("active")).toBe(ACTIVITY_TONE.working);
		expect(goalTone("complete")).toBe("ok");
		expect(goalTone("paused")).toBe("neutral");
		expect(goalTone("blocked")).toBe("warn");
		expect(goalTone("budget_limited")).toBe("warn");

		expect(resumable("paused")).toBe(true);
		expect(resumable("blocked")).toBe(true);
		expect(resumable("usage_limited")).toBe(true);
		expect(resumable("active")).toBe(false);
		expect(resumable("budget_limited")).toBe(false);
		expect(resumable("complete")).toBe(false);
	});

	test("labels cumulative goal time in both languages", () => {
		expect(goalUsage(baseGoal({ timeUsedSeconds: 0 }))).toBe("142k · 누적 0초");
		setLang("en");
		expect(goalUsage(baseGoal())).toBe("142k · 2m 18s total");
	});

	test("formats usage, duration, and warning levels", () => {
		expect(goalTime(45)).toBe("45초");
		expect(goalTime(120)).toBe("2분");
		expect(goalTime(138)).toBe("2분 18초");
		expect(goalTime(3600)).toBe("1시간");
		expect(goalTime(3720)).toBe("1시간 2분");

		expect(goalUsage(baseGoal({ tokenBudget: null }))).toBe("142k · 누적 2분 18초");
		expect(goalUsage(baseGoal({ tokenBudget: 500_000 }))).toBe("142k / 500k");

		expect(goalLevel(baseGoal({ tokenBudget: 500_000, tokensUsed: 100_000 }))).toBe("");
		expect(goalLevel(baseGoal({ tokenBudget: 500_000, tokensUsed: 400_000 }))).toBe("warn");
		expect(goalLevel(baseGoal({ status: "budget_limited", tokenBudget: 500_000, tokensUsed: 500_000 }))).toBe("danger");
	});
});

describe("activityOf with goal status", () => {
	const empty: ActivityView = { running: {}, awaiting: {}, unread: {}, failed: {} };

	test("keeps active goal as working and stopped-short goal as asking, outranking unread done", () => {
		setGoalActivity((id) => (id === "a" ? "working" : id === "b" ? "asking" : null));
		expect(activityOf({ ...empty, unread: { a: true, b: true } }, "a")).toBe("working");
		expect(activityOf({ ...empty, unread: { a: true, b: true } }, "b")).toBe("asking");
		expect(activityOf({ ...empty, unread: { c: true } }, "c")).toBe("done");
	});

	test("real asking, running, and failed states outrank goal activity", () => {
		setGoalActivity(() => "working");
		expect(activityOf({ ...empty, awaiting: { s1: 1 } }, "s1")).toBe("asking");
		expect(activityOf({ ...empty, failed: { s1: true } }, "s1")).toBe("failed");
	});
});

describe("prompt recall skips automatic goal continuations", () => {
	test("lastPromptOf and sentPrompts ignore user items marked goal: true", () => {
		const items = [
			{ kind: "user", text: "/goal fix all tests" },
			{ kind: "assistant", text: "turn 1" },
			{ kind: "user", text: "Continue working toward the active session goal.", goal: true },
			{ kind: "assistant", text: "turn 2" },
			{ kind: "user", text: "Continue working toward the active session goal.", goal: true },
		];
		expect(lastPromptOf(items)).toBe("/goal fix all tests");
		expect(sentPrompts(items)).toEqual(["/goal fix all tests"]);
	});
});

test("activity counts describe the urgent state, not every conversation in the folder", () => {
	const state = activitySummary(["idle", "working", "working", "done", "failed", "asking"]);
	expect(state).toMatchObject({ state: "asking", count: 1, active: 5, counts: { working: 2, done: 1, failed: 1, idle: 1, asking: 1 } });
	expect(state.label).toBe("확인 필요 1 · 실패 1 · 작업 완료 1 · 작업 중 2 · 대기 1");
	expect(activitySummary(["idle", "idle"])).toMatchObject({ state: "idle", count: 2, active: 0, label: "대기 2" });
	expect(activitySummary([]).count).toBe(0);
});

test("the same id on two servers does not share a goal or an activity badge", () => {
	setGoalActivity((_id, server) => server === "one" ? "asking" : null);
	const view = { awaiting: {}, running: {}, failed: {}, unread: {} };
	expect(activityOf(view, "same", "one")).toBe("asking");
	expect(activityOf(view, "same", "two")).toBe("idle");
});
