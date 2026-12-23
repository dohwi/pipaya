import { ApiError, type Api, type CreateSessionInput } from "./api";
import type { Schedule, ScheduleInput, Session } from "./types";

type ScheduleApi = Pick<Api, "createSession" | "deleteSession" | "createSchedule" | "deleteSchedule" | "schedules">;

/** Kept by the caller between tries of one task, so a lost answer does not end in two chats or two tasks. */
export interface ScheduleAttempt {
	/** The dedicated chat an earlier try made. */
	chat?: Session;
	/** What an earlier try sent without getting an answer: the server may have taken it. */
	unsure?: Omit<ScheduleInput, "sessionId">;
}

type Task = Omit<ScheduleInput, "sessionId">;
const same = (a: Task, b: Task) => a.prompt === b.prompt && a.kind === b.kind && (a.runAt ?? null) === (b.runAt ?? null) && (a.everyMs ?? null) === (b.everyMs ?? null);
const lost = (e: unknown) => !(e instanceof ApiError) || e.status === 0;

/**
 * Create a task in an existing conversation (`to.sessionId`) or in a new one made for it (`to.newChat`). The one way the
 * client makes a task: the settings form and the composer's sheet both use it. A refused task takes its new chat with it.
 * `known`: ids of the conversation's tasks before this one, so an equal older task is not taken for the lost one.
 */
export async function createScheduledTask(
	api: ScheduleApi,
	to: { sessionId: string } | { newChat: CreateSessionInput },
	task: Task,
	opts: { attempt?: ScheduleAttempt; known?: ReadonlySet<string>; onchat?: (chat: Session) => void } = {},
): Promise<Schedule> {
	const attempt = opts.attempt ?? {};
	let sessionId: string;
	if ("sessionId" in to) sessionId = to.sessionId;
	else {
		if (!attempt.chat) {
			attempt.chat = await api.createSession(to.newChat);
			opts.onchat?.(attempt.chat);
		}
		sessionId = attempt.chat.id;
	}
	const taken = async (sent: Task) => (await api.schedules(sessionId)).schedules.find((s) => !opts.known?.has(s.id) && same(s, sent));
	if (attempt.unsure) {
		const found = await taken(attempt.unsure);
		if (found && same(found, task)) return found;
		if (found) await api.deleteSchedule(found.id); // changed since: the new one replaces it
		attempt.unsure = undefined;
	}
	try {
		return await api.createSchedule({ sessionId, ...task });
	} catch (e) {
		if (lost(e)) {
			attempt.unsure = task;
			const found = await taken(task).catch(() => undefined);
			if (found) return found;
		} else if (attempt.chat) {
			const { id } = attempt.chat;
			attempt.chat = undefined;
			await api.deleteSession(id).catch(() => {});
		}
		throw e;
	}
}
