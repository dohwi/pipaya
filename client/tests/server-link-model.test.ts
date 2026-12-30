import { describe, expect, test } from "bun:test";
import { applyLinkEvent, applyLiveEvent, emptyLinkData, reportedRunStart, settleCompactionRunning, type LinkData } from "../src/lib/server-link-model";

const session = (id: string, over: Record<string, unknown> = {}) => ({ id, title: id, closed: false, provider: "p", model: "m", ...over });
const ev = (type: string, data: unknown = {}, sessionId: string | null = null, ts = 1) => ({ type, data, sessionId, ts }) as never;

describe("a background server's live state", () => {
	test("sessions come, change sides and go", () => {
		const d = emptyLinkData();
		applyLinkEvent(d, ev("session_created", session("a")));
		applyLinkEvent(d, ev("session_created", session("b")));
		expect(d.sessions.map((s) => s.id)).toEqual(["b", "a"]);
		// a closed one leaves the list, and a deleted one goes for good
		applyLinkEvent(d, ev("session_updated", session("a", { closed: true })));
		expect(d.sessions.map((s) => s.id)).toEqual(["b"]);
		applyLinkEvent(d, ev("session_deleted", { id: "b" }));
		expect(d.sessions.length).toBe(0);
	});
	test("a run marks the session working, then done; a question marks it asking", () => {
		const d = emptyLinkData();
		applyLinkEvent(d, ev("run_started", {}, "a"));
		expect(d.running.a).toBe(true);
		applyLinkEvent(d, ev("question_requested", {}, "a"));
		applyLinkEvent(d, ev("question_requested", {}, "a"));
		applyLinkEvent(d, ev("question_resolved", {}, "a"));
		expect(d.awaiting.a).toBe(1);
		applyLinkEvent(d, ev("run_finished", { status: "ok" }, "a"));
		expect(d.running.a).toBe(false);
		expect(d.awaiting.a).toBe(0);
		applyLinkEvent(d, ev("session_unread", { sessionId: "a", kind: "failed" }));
		expect(d.failed.a).toBe(true);
		applyLinkEvent(d, ev("session_unread", { sessionId: "a", kind: null }));
		expect(d.failed.a).toBeUndefined();
	});
	test("threshold compaction preserves an active run, manual compaction clears it, and unknown compaction asks for refresh", () => {
		const d = emptyLinkData();
		const unknownCalls: string[] = [];
		// Mid-run / auto compaction: outer run is still busy after compaction_finished
		applyLinkEvent(d, ev("run_started", {}, "a"));
		applyLinkEvent(d, ev("compaction_started", { reason: "threshold" }, "a"));
		applyLinkEvent(d, ev("compaction_finished", {}, "a"), (sid) => unknownCalls.push(sid));
		expect(d.running.a).toBe(true);
		expect(unknownCalls).toEqual([]);
		applyLinkEvent(d, ev("run_finished", { status: "ok" }, "a"));
		expect(d.running.a).toBe(false);

		// Standalone manual compaction: clears running on both finish and failure
		applyLinkEvent(d, ev("compaction_started", { reason: "manual" }, "b"));
		expect(d.running.b).toBe(true);
		applyLinkEvent(d, ev("compaction_finished", {}, "b"), (sid) => unknownCalls.push(sid));
		expect(d.running.b).toBe(false);
		applyLinkEvent(d, ev("compaction_started", { reason: "manual" }, "b"));
		applyLinkEvent(d, ev("compaction_failed", {}, "b"), (sid) => unknownCalls.push(sid));
		expect(d.running.b).toBe(false);

		// Compaction finished without having seen compaction_started: keep running until /activity verifies
		d.running.c = true;
		applyLinkEvent(d, ev("compaction_finished", {}, "c"), (sid) => unknownCalls.push(sid));
		expect(d.running.c).toBe(true);
		expect(unknownCalls).toEqual(["c"]);

		// When the open chat already knows a run is active, an unseen-start compaction keeps it without a refresh
		const running = { d: true };
		const compacting = {};
		expect(settleCompactionRunning(running, compacting, "d", true)).toBe("keep");
		expect(running.d).toBe(true);
	});
	test("groups and terminals are kept by id", () => {
		const d = emptyLinkData();
		applyLinkEvent(d, ev("group_created", { id: "g", name: "one" }));
		applyLinkEvent(d, ev("group_updated", { id: "g", name: "two" }));
		expect(d.groups).toEqual([{ id: "g", name: "two" } as never]);
		applyLinkEvent(d, ev("group_deleted", { id: "g" }));
		applyLinkEvent(d, ev("terminal_created", { id: "t" }));
		applyLinkEvent(d, ev("terminal_closed", { id: "t" }));
		expect(d.groups.length + d.terminals.length).toBe(0);
	});
});

describe("per-session elapsed time", () => {
	test("a run's start comes from the server's own timestamp and goes with the run", () => {
		const d = emptyLinkData();
		applyLiveEvent(d, ev("run_started", {}, "a", 1_700_000_000_000));
		expect(d.runStartedAt.a).toBe(1_700_000_000_000);
		applyLiveEvent(d, ev("run_finished", { status: "ok" }, "a", 1_700_000_060_000));
		expect(d.runStartedAt.a).toBeUndefined();
		// the next run is timed by its own start, never by the one before
		applyLiveEvent(d, ev("run_started", {}, "a", 1_700_000_100_000));
		expect(d.runStartedAt.a).toBe(1_700_000_100_000);
		// a start the event does not carry is not invented, and outdates the stale one
		applyLiveEvent(d, ev("run_started", {}, "a", 0));
		expect(d.runStartedAt.a).toBeUndefined();
	});

	test("a manual compaction never reuses the start of the run before it; a threshold one keeps the outer run's", () => {
		const d = emptyLinkData();
		applyLiveEvent(d, ev("run_started", {}, "a", 1_000));
		applyLiveEvent(d, ev("compaction_started", { reason: "threshold" }, "a", 2_000));
		expect(d.runStartedAt.a).toBe(1_000);
		applyLiveEvent(d, ev("compaction_finished", {}, "a", 3_000));
		expect(d.runStartedAt.a).toBe(1_000);

		applyLiveEvent(d, ev("compaction_started", { reason: "manual" }, "b", 2_000));
		d.runStartedAt.b = 500; // a start seen before, from another run
		applyLiveEvent(d, ev("compaction_started", { reason: "manual" }, "b", 2_000));
		expect(d.runStartedAt.b).toBeUndefined();
		applyLiveEvent(d, ev("compaction_finished", {}, "b", 3_000));
		expect(d.runStartedAt.b).toBeUndefined();
	});

	test("a closed or deleted session keeps no start", () => {
		const d = emptyLinkData();
		applyLiveEvent(d, ev("run_started", {}, "a", 1_000));
		applyLiveEvent(d, ev("session_updated", session("a", { closed: true }), null, 2_000));
		applyLiveEvent(d, ev("run_started", {}, "b", 1_000));
		applyLiveEvent(d, ev("session_deleted", { id: "b" }));
		expect(d.runStartedAt).toEqual({});
		// a live handler clears it too, for the server in view
		applyLiveEvent(d, ev("run_started", {}, "c", 1_000));
		applyLiveEvent(d, ev("session_deleted", { id: "c" }));
		expect(d.runStartedAt).toEqual({});
	});

	test("an activity snapshot reports starts, and only for what it calls running", () => {
		// the field `/activity` adds per running session; a server from before it omits it
		expect(reportedRunStart({ runStartedAt: 1_500 })).toBe(1_500);
		expect(reportedRunStart({})).toBeUndefined();
		expect(reportedRunStart({ runStartedAt: 0 })).toBeUndefined();
		expect(reportedRunStart({ runStartedAt: Number.NaN })).toBeUndefined();
		expect(reportedRunStart({ runStartedAt: "1500" })).toBeUndefined();
	});
});

describe("the queue and current tool the graph view shows", () => {
	test("a queued message counts until it is delivered, taken back, or its run ends", () => {
		const d = emptyLinkData();
		applyLiveEvent(d, ev("message_queued", { mode: "steer", text: "now" }, "a"));
		applyLiveEvent(d, ev("message_queued", { mode: "follow_up", text: "later" }, "a"));
		applyLiveEvent(d, ev("message_queued", { mode: "follow_up", text: "after", deferred: true }, "a"));
		expect(d.queued.a?.length).toBe(3);
		applyLiveEvent(d, ev("message_end", { message: { role: "user", content: [{ type: "text", text: "now" }] } }, "a"));
		applyLiveEvent(d, ev("message_dequeued", { mode: "follow_up", text: "later" }, "a"));
		expect(d.queued.a).toEqual([{ mode: "follow_up", text: "after", deferred: true }]);
		// a held message outlives its run, unless the run was stopped
		applyLiveEvent(d, ev("run_finished", { status: "ok" }, "a"));
		expect(d.queued.a?.length).toBe(1);
		applyLiveEvent(d, ev("run_finished", { status: "aborted" }, "a"));
		expect(d.queued.a).toBeUndefined();
	});
	test("the tool in progress is kept from its start to its end, and goes with the run", () => {
		const d = emptyLinkData();
		applyLiveEvent(d, ev("tool_execution_start", { toolCallId: "1", toolName: "bash", args: { command: "ls" } }, "a"));
		expect(d.tool.a).toEqual([{ id: "1", name: "bash", args: { command: "ls" } }]);
		applyLiveEvent(d, ev("tool_execution_end", { toolCallId: "1", toolName: "bash" }, "a"));
		expect(d.tool.a).toBeUndefined();
		applyLiveEvent(d, ev("tool_execution_start", { toolCallId: "2", toolName: "read", args: null }, "a"));
		expect(d.tool.a).toEqual([{ id: "2", name: "read", args: {} }]);
		applyLiveEvent(d, ev("run_finished", { status: "error" }, "a"));
		expect(d.tool.a).toBeUndefined();
	});
	test("a closed or deleted session leaves nothing behind; an event with no session is ignored", () => {
		const d = emptyLinkData();
		applyLiveEvent(d, ev("message_queued", { mode: "steer", text: "x" }, "a"));
		applyLiveEvent(d, ev("tool_execution_start", { toolName: "bash", args: {} }, "b"));
		applyLiveEvent(d, ev("session_updated", session("a", { closed: true })));
		applyLiveEvent(d, ev("session_deleted", { id: "b" }));
		applyLiveEvent(d, ev("message_queued", { mode: "steer", text: "y" }));
		expect([d.queued, d.tool]).toEqual([{}, {}]);
	});
});

describe("the tools a working session stacks", () => {
	const start = (d: LinkData, data: Record<string, unknown>, sid = "a") => applyLiveEvent(d, ev("tool_execution_start", data, sid));
	const end = (d: LinkData, data: Record<string, unknown>, sid = "a") => applyLiveEvent(d, ev("tool_execution_end", data, sid));

	test("interleaved calls keep their start order, and each end leaves the rest", () => {
		const d = emptyLinkData();
		start(d, { toolCallId: "1", toolName: "bash", args: { command: "ls" } });
		start(d, { toolCallId: "2", toolName: "read", args: { path: "a.ts" } });
		start(d, { toolCallId: "3", toolName: "grep", args: { pattern: "x" } });
		expect(d.tool.a!.map((c) => c.id)).toEqual(["1", "2", "3"]);
		end(d, { toolCallId: "2", toolName: "read" });
		expect(d.tool.a).toEqual([
			{ id: "1", name: "bash", args: { command: "ls" } },
			{ id: "3", name: "grep", args: { pattern: "x" } },
		]);
		end(d, { toolCallId: "1", toolName: "bash" });
		expect(d.tool.a!.map((c) => c.id)).toEqual(["3"]);
		end(d, { toolCallId: "3", toolName: "grep" });
		expect(d.tool.a).toBeUndefined();
	});

	test("a second start for the same call replaces it where it stands", () => {
		const d = emptyLinkData();
		start(d, { toolCallId: "1", toolName: "bash", args: { command: "ls" } });
		start(d, { toolCallId: "2", toolName: "read", args: {} });
		start(d, { toolCallId: "1", toolName: "bash", args: { command: "pwd" } });
		expect(d.tool.a).toEqual([
			{ id: "1", name: "bash", args: { command: "pwd" } },
			{ id: "2", name: "read", args: {} },
		]);
	});

	test("an end for a call that never started changes nothing", () => {
		const d = emptyLinkData();
		start(d, { toolCallId: "1", toolName: "bash", args: {} });
		end(d, { toolCallId: "9", toolName: "bash" });
		end(d, { toolCallId: "1", toolName: "bash" }, "b");
		expect(d.tool).toEqual({ a: [{ id: "1", name: "bash", args: {} }] });
	});

	test("two running calls of one tool are both kept", () => {
		const d = emptyLinkData();
		start(d, { toolCallId: "1", toolName: "bash", args: { command: "a" } });
		start(d, { toolCallId: "2", toolName: "bash", args: { command: "b" } });
		expect(d.tool.a).toEqual([
			{ id: "1", name: "bash", args: { command: "a" } },
			{ id: "2", name: "bash", args: { command: "b" } },
		]);
		end(d, { toolCallId: "1", toolName: "bash" });
		expect(d.tool.a).toEqual([{ id: "2", name: "bash", args: { command: "b" } }]);
	});

	test("a call the server does not name is kept under an empty id and ends only with it", () => {
		const d = emptyLinkData();
		start(d, { toolName: "bash", args: { command: "ls" } });
		expect(d.tool.a).toEqual([{ id: "", name: "bash", args: { command: "ls" } }]);
		start(d, { toolCallId: "1", toolName: "read", args: {} });
		end(d, { toolCallId: "1", toolName: "read" });
		// a keyed end leaves the unnamed call in place
		expect(d.tool.a).toEqual([{ id: "", name: "bash", args: { command: "ls" } }]);
		end(d, { toolName: "bash" });
		expect(d.tool.a).toBeUndefined();
	});

	test("a new run, the end of one, and a closed session leave no tool behind", () => {
		const d = emptyLinkData();
		start(d, { toolCallId: "1", toolName: "bash", args: {} });
		applyLiveEvent(d, ev("run_started", {}, "a"));
		expect(d.tool.a).toBeUndefined();
		start(d, { toolCallId: "2", toolName: "read", args: {} });
		applyLiveEvent(d, ev("run_finished", { status: "ok" }, "a"));
		expect(d.tool.a).toBeUndefined();
		start(d, { toolCallId: "3", toolName: "bash", args: {} }, "b");
		applyLiveEvent(d, ev("session_updated", session("b", { closed: true })));
		expect(d.tool.b).toBeUndefined();
		start(d, { toolCallId: "4", toolName: "bash", args: {} }, "c");
		applyLiveEvent(d, ev("session_deleted", { id: "c" }));
		expect(d.tool).toEqual({});
	});
});

describe("applyLinkEvent (closedSessions tracking)", () => {
	test("moves sessions between sessions and closedSessions on close, resume, and delete", () => {
		const d = emptyLinkData();
		applyLinkEvent(d, ev("session_created", session("a", { closed: false })));
		expect(d.sessions.map((s) => s.id)).toEqual(["a"]);
		expect(d.closedSessions).toEqual([]);

		applyLinkEvent(d, ev("session_updated", session("a", { closed: true })));
		expect(d.sessions).toEqual([]);
		expect(d.closedSessions.map((s) => s.id)).toEqual(["a"]);

		applyLinkEvent(d, ev("session_updated", session("a", { closed: false })));
		expect(d.sessions.map((s) => s.id)).toEqual(["a"]);
		expect(d.closedSessions).toEqual([]);

		applyLinkEvent(d, ev("session_created", session("b", { closed: true })));
		expect(d.closedSessions.map((s) => s.id)).toEqual(["b"]);

		applyLinkEvent(d, ev("session_deleted", { id: "b" }));
		expect(d.closedSessions).toEqual([]);
	});
});
