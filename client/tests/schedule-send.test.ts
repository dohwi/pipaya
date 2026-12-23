import { describe, expect, test } from "bun:test";
import { ApiError } from "../src/lib/api";
import { fmt } from "../src/lib/format";
import { localeTag, t } from "../src/lib/i18n";
import { createScheduledTask, type ScheduleAttempt } from "../src/lib/schedule-create";
import { dialMark, everyMinutesProblem, hourOf, quickTimes, stepEvery, whenLabel, withClock, withDate } from "../src/lib/schedule-send";
import type { Schedule, ScheduleInput, Session } from "../src/lib/types";

const local = (d: number, h: number, m = 0) => new Date(2026, 11, d, h, m).getTime();

describe("times", () => {
	test("quick times are whole minutes ahead; the evening gives way when it is near or past", () => {
		const now = local(23, 14, 10) + 31_000;
		expect(quickTimes(now).map((q) => q.value)).toEqual([local(23, 14, 40), local(23, 15, 10), local(23, 18), local(24, 9)]);
		expect(quickTimes(local(23, 17, 30))[2]!.value).toBe(local(23, 20, 30));
		expect(quickTimes(local(31, 23, 50))[3]!.value).toBe(new Date(2027, 0, 1, 9).getTime());
	});
	test("clock and date edits keep the other half; a bad date is refused", () => {
		expect(withClock(local(23, 14, 10), 3, 5)).toBe(local(23, 3, 5));
		expect(withDate(local(23, 14, 10), "2026-12-25")).toBe(local(25, 14, 10));
		expect(withDate(local(23, 14), "2026-02-31")).toBeNull();
		expect(withDate(local(23, 14), "")).toBeNull();
		expect([hourOf(12, false), hourOf(12, true), hourOf(3, true)]).toEqual([0, 12, 15]);
	});
	test("the dial reads the nearest mark", () => {
		expect([dialMark(0, -80), dialMark(80, 0), dialMark(0, 80), dialMark(-80, 0), dialMark(-5, -80)]).toEqual([0, 3, 6, 9, 0]);
	});
	test("intervals mix hours and minutes within the limits", () => {
		expect(everyMinutesProblem(150)).toBeNull();
		expect(everyMinutesProblem(4)).not.toBeNull();
		expect(everyMinutesProblem(43_201)).not.toBeNull();
		expect([stepEvery(5, -5), stepEvery(60, 5), stepEvery(43_200, 60)]).toEqual([5, 65, 43_200]);
	});
	test("labels name today and tomorrow", () => {
		expect(whenLabel(local(23, 17), local(23, 9))).toBe(t("오늘 {time}", { time: fmt(localeTag(), { hour: "numeric", minute: "2-digit" }).format(local(23, 17)) }));
		expect(whenLabel(local(24, 9), local(23, 23, 59))).toBe(t("내일 {time}", { time: fmt(localeTag(), { hour: "numeric", minute: "2-digit" }).format(local(24, 9)) }));
	});
});

/** A server that can drop answers: `lose` = the request is taken but the client never hears back. */
function fake() {
	const tasks: Schedule[] = [];
	const chats: string[] = [];
	const state = { lose: false, refuse: false, offline: false };
	const net = () => new ApiError(0, "network", "offline");
	return {
		tasks, chats, state,
		createSession: async () => { chats.push(`c${chats.length + 1}`); return { id: chats.at(-1)! } as Session; },
		deleteSession: async (id: string) => void chats.splice(chats.indexOf(id), 1),
		createSchedule: async (i: ScheduleInput) => {
			if (state.refuse) throw new ApiError(400, "bad_request", "runAt must be in the future");
			const s = { id: `t${tasks.length + 1}`, enabled: true, runAt: null, everyMs: null, ...i } as Schedule;
			tasks.push(s);
			if (state.lose) throw net();
			return s;
		},
		deleteSchedule: async (id: string) => { tasks.splice(tasks.findIndex((t) => t.id === id), 1); return { ok: true }; },
		schedules: async (id?: string) => { if (state.offline) throw net(); return { schedules: tasks.filter((t) => t.sessionId === id) }; },
	};
}
const task = { prompt: "report", kind: "once" as const, runAt: 1000 };

describe("createScheduledTask", () => {
	test("a refused task takes its new chat with it", async () => {
		const api = fake();
		api.state.refuse = true;
		await expect(createScheduledTask(api, { newChat: {} }, task)).rejects.toThrow("future");
		expect(api.chats).toEqual([]);
	});
	test("a lost answer is looked up instead of making the task twice", async () => {
		const api = fake();
		api.state.lose = true;
		expect((await createScheduledTask(api, { sessionId: "s" }, task)).id).toBe("t1");
		expect(api.tasks).toHaveLength(1);
	});
	test("still offline: the retry reuses the chat and finds the task; a changed time replaces it", async () => {
		const api = fake();
		const attempt: ScheduleAttempt = {};
		Object.assign(api.state, { lose: true, offline: true });
		await expect(createScheduledTask(api, { newChat: {} }, task, { attempt })).rejects.toThrow("offline");
		Object.assign(api.state, { lose: false, offline: false });
		await createScheduledTask(api, { newChat: {} }, { ...task, runAt: 2000 }, { attempt });
		expect(api.chats).toHaveLength(1);
		expect(api.tasks.map((t) => t.runAt)).toEqual([2000]);
	});
	test("an equal task from before is not taken for the lost one", async () => {
		const api = fake();
		await createScheduledTask(api, { sessionId: "s" }, task);
		api.state.lose = true;
		expect((await createScheduledTask(api, { sessionId: "s" }, task, { known: new Set(["t1"]) })).id).toBe("t2");
	});
});
