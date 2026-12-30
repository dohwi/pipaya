import { expect, test } from "bun:test";
import { SessionManager } from "../src/sessions.ts";

test("activity identifies the current run, never a previous run during compaction or a standalone question", () => {
	const live = new Map([
		["running", { running: true, compacting: false, runStartedAt: 1500 }],
		["manual", { running: false, compacting: true, runStartedAt: 1000 }],
		["idle", { running: false, compacting: false, runStartedAt: 500 }],
	]);
	const questions = { list: () => [{ sessionId: "waiting" }, { sessionId: "running" }] };
	expect(SessionManager.prototype.activity.call({ live, questions } as unknown as SessionManager)).toEqual([
		{ sessionId: "running", running: true, runStartedAt: 1500, pendingQuestions: 1 },
		{ sessionId: "manual", running: true, pendingQuestions: 0 },
		{ sessionId: "waiting", running: false, pendingQuestions: 1 },
	]);
});
