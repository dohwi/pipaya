import { t } from "./i18n";
import type { IconName } from "./icons";
import type { Session } from "./types";

/**
 * What a session is doing right now, in the user's terms:
 *  working  the agent is running
 *  asking   the agent is waiting for the user to answer a question
 *  done     finished since the user last looked
 *  failed   the last run ended in an error since the user last looked
 *  idle     nothing to report
 */
export type Activity = "working" | "asking" | "done" | "failed" | "idle";

/** Getters, so a label is in the language in effect when it is read. */
export const ACTIVITY_LABEL: Record<Activity, string> = {
	get working() { return t("작업 중"); },
	get asking() { return t("확인 필요"); },
	get done() { return t("작업 완료"); },
	get failed() { return t("실패"); },
	get idle() { return t("대기"); },
};

/** The one colour mapping for an activity state: AgentBadge, the sidebar label and the pane header all read it. */
export const ACTIVITY_TONE: Record<Activity, "neutral" | "ok" | "warn" | "danger" | "accent" | "info"> = {
	working: "info",
	asking: "warn",
	done: "ok",
	failed: "danger",
	idle: "neutral",
};

/** The glyph beside a state's count (the sidebar's work status, the headings of its list), so colour is never the only cue. */
export const ACTIVITY_ICON: Record<Activity, IconName> = {
	asking: "chat",
	failed: "alert",
	done: "check",
	working: "play",
	idle: "moon", // not the clock: that is the scheduled tasks right below the row
};

export interface ActivityView {
	running: Record<string, boolean>;
	awaiting: Record<string, number>;
	unread: Record<string, boolean>;
	failed: Record<string, boolean>;
}

/** What the conversation's goal adds (lib/goal): working while it is active, asking once it stopped short. Set by lib/goal. */
let goalOf: (id: string, server?: string) => Activity | null = () => null;
export const setGoalActivity = (fn: typeof goalOf) => void (goalOf = fn);

export function activityOf(v: ActivityView, id: string, server?: string): Activity {
	if ((v.awaiting[id] ?? 0) > 0) return "asking";
	if (v.running[id]) return "working";
	if (v.failed[id]) return "failed";
	// a goal outranks "done": a turn that ended is not the end of the work while the goal goes on (or waits for the person)
	const goal = goalOf(id, server);
	if (goal) return goal;
	if (v.unread[id]) return "done";
	return "idle";
}

/** Most urgent first: what to put in front of the user when a tab/rail can only show one thing. */
export const URGENCY: Activity[] = ["asking", "failed", "done", "working", "idle"];

/** The most urgent of several states (idle when none): the colour a folded row's count badge takes. */
export const mostUrgent = (states: Iterable<Activity>): Activity => {
	const have = new Set(states);
	return URGENCY.find((a) => have.has(a)) ?? "idle";
};

export function summarize(v: ActivityView, sessions: Session[]): Record<Activity, number> {
	const out: Record<Activity, number> = { working: 0, asking: 0, done: 0, failed: 0, idle: 0 };
	for (const s of sessions) out[activityOf(v, s.id)]++;
	return out;
}

/** One compact count per row. Its colour always describes the number, not every pane in the folder. */
export function activitySummary(states: Iterable<Activity>) {
	const counts: Record<Activity, number> = { asking: 0, failed: 0, done: 0, working: 0, idle: 0 };
	let active = 0;
	for (const state of states) {
		counts[state]++;
		if (state !== "idle") active++;
	}
	const visible = URGENCY.filter(s => s !== "idle" && counts[s]);
	const state = visible[0] ?? "idle";
	const label = visible.map(s => `${ACTIVITY_LABEL[s]} ${counts[s]}`).join(" · ");
	return { state, count: counts[state], active, counts, label };
}
