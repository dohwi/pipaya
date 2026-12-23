import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import Type, { type TSchema } from "typebox";
import { MAX_PROMPT, MAX_TITLE, MIN_EVERY_MS, type PatchScheduleInput, type ScheduleRecord } from "./scheduler.ts";
import type { ToolDef } from "./tools.ts";

/**
 * `schedule`: the agent sets up, changes and removes scheduled tasks itself (a prompt sent to a session once, or every so
 * often), the same tasks the user manages in the settings. Times go in and come out as the server's local time.
 */

export const SCHEDULE_TOOL = "schedule";
const ACTIONS = ["list", "create", "update", "delete", "run"] as const;
type Action = (typeof ACTIONS)[number];

/** What the tool may ask of the server; the session manager wires it to the scheduler. */
export interface ScheduleOps {
	/** This session's tasks, or every task. */
	list(all: boolean): ScheduleRecord[];
	/** `session`: a session name (@name) to send to instead of this one. `newChat`: a new chat kept for scheduled tasks, set up like this one. */
	create(input: { session?: string; newChat?: boolean; title?: string; prompt: string; runAt?: number; everyMs?: number }): Promise<ScheduleRecord>;
	update(id: string, patch: PatchScheduleInput): ScheduleRecord;
	delete(id: string): ScheduleRecord;
	run(id: string): Promise<ScheduleRecord>;
	/** Session id that created `id` via the agent tool (persisted across restarts), or null. */
	createdBy?(id: string): string | null;
	/** `@name` of a session for the result text ("this session" for the caller's own). */
	label(sessionId: string): string;
	now(): number;
}

const defineTool = <T extends TSchema>(tool: AgentTool<T>): AgentTool<any> => tool;
const text = (t: string, details: Record<string, unknown> = {}): AgentToolResult<any> => ({ content: [{ type: "text", text: t }], details });

const pad = (n: number) => String(Math.abs(n)).padStart(2, "0");

/** `2026-11-15 09:00 (UTC+09:00)`: the server's local time, which is also how `at` is read when it has no offset. */
export function localTime(ms: number): string {
	const d = new Date(ms);
	const off = -d.getTimezoneOffset();
	const local = new Date(ms + off * 60_000).toISOString().slice(0, 16).replace("T", " ");
	return `${local} (UTC${off >= 0 ? "+" : "-"}${pad(Math.trunc(off / 60))}:${pad(off % 60)})`;
}

const minutes = (ms: number) => (ms % 3_600_000 === 0 ? `${ms / 3_600_000} h` : `${ms / 60_000} min`);
const clip = (s: string, n: number) => {
	const one = s.replace(/\s+/g, " ").trim();
	return one.length > n ? `${one.slice(0, n - 1)}…` : one;
};

export function describeTask(t: ScheduleRecord, label: (sessionId: string) => string): string {
	const when = t.kind === "once" ? `once at ${localTime(t.runAt!)}` : `every ${minutes(t.everyMs!)}`;
	// a used-up one-time task is history (does not count towards the limit, deleted a week after its last run)
	const state = t.enabled ? `next ${localTime(t.nextRunAt!)}` : t.kind === "once" && t.lastStatus ? "finished" : "off";
	const last = t.lastRunAt ? `; last ${t.lastStatus ?? "?"} at ${localTime(t.lastRunAt)}${t.lastError ? ` (${clip(t.lastError, 120)})` : ""}` : "";
	return `- ${t.id} · ${when} · ${state}${last} · to ${label(t.sessionId)}${t.title ? ` · "${t.title}"` : ""}\n  prompt: ${clip(t.prompt, 200)}`;
}

/** `at` (a date-time) or `inMinutes` (from now) → ms; undefined when neither is given. */
function timeOf(p: { at?: string; inMinutes?: number }, now: number): number | undefined {
	if (p.at !== undefined && p.inMinutes !== undefined) throw new Error("give either `at` or `inMinutes`, not both");
	if (p.inMinutes !== undefined) return now + Math.round(p.inMinutes * 60_000);
	if (p.at === undefined) return undefined;
	const at = p.at.trim().replace(" ", "T").replace(/T(\d):/, "T0$1:");
	// A date alone would be read as midnight UTC, not local: ask for the time.
	const ms = /T\d{2}:\d{2}/.test(at) ? Date.parse(at) : Number.NaN;
	if (Number.isNaN(ms)) throw new Error(`cannot read the time "${p.at}"; use e.g. 2026-11-15T09:00 (server local time) or 2026-11-15T09:00+09:00`);
	return ms;
}

const need = <T>(v: T | undefined, what: string, action: Action): T => {
	if (v === undefined || v === "") throw new Error(`schedule ${action} needs \`${what}\``);
	return v;
};

const DESCRIPTION = [
	"Schedule prompts only when the user requests later or recurring work. Times are server-local unless `at` includes an offset. Busy or closed targets skip due runs; nothing queues.",
	"list: this session's tasks, timing, next/last runs and server time; all:true includes every session.",
	"create: prompt + one of at, inMinutes or everyMinutes (first run after one interval). Target this session, another one (session: @name) or a new dedicated chat (newChat:true, same folder and model; it does not see this conversation). Write self-contained instructions for your future self: it sees the conversation but cannot ask for clarification.",
	"update/delete: only tasks owned or created by this session. Keep the schedule type (one-time or repeating); enabled:false pauses.",
	"run: send now, consuming a one-time task. Refused if the target is busy, including this session during your run.",
].join("\n");

export const scheduleTool: ToolDef = {
	name: SCHEDULE_TOOL,
	description: "Set up, list, change, run and remove scheduled prompts (once at a time, or every so often).",
	create(_cwd, _roots, ctx) {
		let mutex: Promise<void> = Promise.resolve();
		const withLock = <T>(fn: () => Promise<T> | T): Promise<T> => {
			const prev = mutex;
			let release!: () => void;
			mutex = new Promise<void>((resolve) => { release = resolve; });
			return prev.then(fn).finally(() => release());
		};
		return defineTool({
			name: SCHEDULE_TOOL,
			label: "Scheduled tasks",
			description: DESCRIPTION,
			parameters: Type.Object({
				action: Type.Unsafe<Action>({ type: "string", enum: [...ACTIONS] }),
				id: Type.Optional(Type.String({ maxLength: 60, description: "update, delete, run: the task id from list or create" })),
				prompt: Type.Optional(Type.String({ minLength: 1, maxLength: MAX_PROMPT, description: "create, update: the message that will be sent" })),
				title: Type.Optional(Type.String({ maxLength: MAX_TITLE, description: "create, update: a short name the user sees in the list" })),
				at: Type.Optional(Type.String({ maxLength: 40, description: "create, update (one-time): when, ISO 8601, e.g. 2026-11-15T09:00 (server local) or 2026-11-15T09:00+09:00" })),
				inMinutes: Type.Optional(Type.Number({ exclusiveMinimum: 0, maximum: 60 * 24 * 366, description: "create, update (one-time): minutes from now, instead of `at`" })),
				everyMinutes: Type.Optional(Type.Integer({ minimum: MIN_EVERY_MS / 60_000, maximum: 30 * 24 * 60, description: "create, update (repeating): minutes between runs" })),
				enabled: Type.Optional(Type.Boolean({ description: "update: false pauses the task, true switches it on again" })),
				session: Type.Optional(Type.String({ maxLength: 60, description: "create: send to this other session (@name) instead of this one" })),
				newChat: Type.Optional(Type.Boolean({ description: "create: send to a new chat kept for scheduled tasks instead of this session; not with `session`" })),
				all: Type.Optional(Type.Boolean({ description: "list: every task on the server, not only this session's" })),
			}),
			async execute(_id, p) {
				const ops = ctx?.schedules;
				if (!ops) throw new Error("scheduled tasks are not available in this session");
				const a: Action = p.action;
				const show = (t: ScheduleRecord) => describeTask(t, ops.label);
				const assertOwned = (taskId: string) => {
					if (!ctx?.sessionId) return;
					const target = ops.list(true).find((t) => t.id === taskId);
					if (target && target.sessionId !== ctx.sessionId && ops.createdBy?.(taskId) !== ctx.sessionId) {
						throw new Error(`schedule "${taskId}" belongs to another session (${ops.label(target.sessionId)}) and cannot be modified or deleted from this session`);
					}
				};
				switch (a) {
					case "list": {
						const all = ops.list(!!p.all);
						const head = `Server time now: ${localTime(ops.now())}.`;
						if (!all.length) return text(`${head} No scheduled tasks${p.all ? "" : " for this session"}.`, { action: a, count: 0 });
						return text(`${head} ${all.length} task(s):\n${all.map(show).join("\n")}`, { action: a, count: all.length });
					}
					case "create": {
						return withLock(async () => {
							const prompt = need(p.prompt, "prompt", a);
							if (p.newChat && p.session) throw new Error("give either `session` or `newChat`, not both");
							const runAt = timeOf(p, ops.now());
							if (runAt !== undefined && p.everyMinutes !== undefined) throw new Error("a task is either one-time (`at` / `inMinutes`) or repeating (`everyMinutes`), not both");
							if (runAt === undefined && p.everyMinutes === undefined) throw new Error("schedule create needs `at`, `inMinutes` or `everyMinutes`");
							const t = await ops.create({ session: p.session, newChat: p.newChat, title: p.title, prompt, ...(runAt !== undefined ? { runAt } : { everyMs: p.everyMinutes! * 60_000 }) });
							return text(`Scheduled:\n${show(t)}`, { action: a, id: t.id });
						});
					}
					case "update": {
						return withLock(() => {
							const id = need(p.id, "id", a);
							assertOwned(id);
							const runAt = timeOf(p, ops.now());
							const patch: PatchScheduleInput = {
								...(p.prompt !== undefined ? { prompt: p.prompt } : {}),
								...(p.title !== undefined ? { title: p.title } : {}),
								...(runAt !== undefined ? { runAt } : {}),
								...(p.everyMinutes !== undefined ? { everyMs: p.everyMinutes * 60_000 } : {}),
								...(p.enabled !== undefined ? { enabled: p.enabled } : {}),
							};
							if (!Object.keys(patch).length) throw new Error("schedule update needs something to change (prompt, title, at, inMinutes, everyMinutes or enabled)");
							return text(`Updated:\n${show(ops.update(id, patch))}`, { action: a, id });
						});
					}
					case "delete": {
						return withLock(() => {
							const id = need(p.id, "id", a);
							assertOwned(id);
							const t = ops.delete(id);
							return text(`Deleted:\n${show(t)}`, { action: a, id: t.id });
						});
					}
					case "run": {
						return withLock(async () => {
							const id = need(p.id, "id", a);
							const t = await ops.run(id);
							return text(`Sent now:\n${show(t)}`, { action: a, id: t.id });
						});
					}
				}
			},
		});
	},
};
