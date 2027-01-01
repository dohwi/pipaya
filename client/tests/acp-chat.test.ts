import { describe, expect, test } from "bun:test";
import { EVENT_TYPES, type Api } from "../src/lib/api";
import { loadRunes } from "./compile-runes";
import type { AcpState, PipayaEvent } from "../src/lib/types";

const { ChatState } = await loadRunes<typeof import("../src/lib/chat.svelte")>("chat.svelte", ["api"]);


const idle: AcpState = { modes: [], currentMode: null, commands: [], plan: [] };
const live: AcpState = {
	modes: [{ id: "plan", name: "Plan" }], currentMode: "plan",
	commands: [{ name: "review", description: "Review changes" }],
	plan: [{ content: "Read project", status: "in_progress" }], context: { used: 0, size: 128000 },
};
const snapshot = (acp?: AcpState) => ({ status: { acp, running: false, pendingToolCalls: [], streamingMessage: null }, usage: {} });
const event = (type: PipayaEvent["type"], data: unknown, sessionId = "s"): PipayaEvent => ({ id: 1, sessionId, type, data, ts: Date.now() });
const setup = (getSession: () => Promise<unknown> = async () => snapshot()) => new ChatState("s", {
	getSession, tailMessages: async () => [], questions: async () => [], sessionCheckpoints: async () => [],
} as unknown as Api);

describe("ACP chat state", () => {
	test("is listened for exactly once, and replaces state only in the receiving chat", async () => {
		expect(EVENT_TYPES.filter((name) => name === "acp_state")).toHaveLength(1);
		const chat = setup(async () => snapshot(live));
		const other = setup();
		await Promise.all([chat.load(), other.load()]);
		expect(chat.acp).toEqual(live);
		chat.apply(event("acp_state", { acp: idle }));
		expect(chat.acp).toEqual(idle);
		expect(other.acp).toBeUndefined();
	});

	test("a slower status snapshot never overwrites live state during load or reconnect", async () => {
		let finish!: (value: ReturnType<typeof snapshot>) => void;
		const chat = setup(() => new Promise((resolve) => { finish = resolve; }));
		const loading = chat.load();
		chat.apply(event("acp_state", { acp: live }));
		finish(snapshot(idle));
		await loading;
		expect(chat.acp).toEqual(live);

		const catchingUp = chat.catchUp();
		chat.apply(event("acp_state", { acp: idle }));
		finish(snapshot(live));
		await catchingUp;
		expect(chat.acp).toEqual(idle);

		const closed = chat.catchUp();
		finish(snapshot());
		await closed;
		expect(chat.acp).toBeUndefined();
	});

	test("only plain argument objects reach tool cards from final messages, stream deltas or partial updates", () => {
		for (const raw of [undefined, null, false, 0, "", "{bad}", [1], new Date(), { n: 0, flagged: false }, Object.assign(Object.create(null), { a: 1 })]) {
			const chat = setup(); const expected = raw && typeof raw === "object" && !(raw instanceof Date) && !Array.isArray(raw) ? raw : {};
			const call = { type: "toolCall", id: "x", name: "read", arguments: raw };
			chat.apply(event("message_update", { event: { type: "toolcall_end", contentIndex: 0, toolCall: call } }));
			const first = () => { const item = chat.items[0]; return item?.kind === "assistant" ? item.blocks[0] : null; };
			expect(first()).toMatchObject({ type: "tool", args: expected });
			chat.apply(event("message_end", { seq: 1, message: { role: "assistant", content: [call] } }));
			expect(first()).toMatchObject({ type: "tool", args: expected });
			chat.apply(event("tool_execution_update", { toolCallId: "x", args: raw }));
			expect(chat.tools.x?.args).toEqual(raw === undefined ? undefined : expected);
		}
	});

	test("a bridge question without a matching CLI tool id is answerable once, until resolved", () => {
		const chat = setup();
		chat.apply(event("question_requested", { toolCallId: "request", question: "Which option?" }));
		expect(chat.unattachedQuestions.map(q => q.id)).toEqual(["request"]);
		chat.apply(event("message_end", { seq: 1, message: { role: "assistant", content: [{ type: "toolCall", id: "request", name: "bash", arguments: {} }] } }));
		expect(chat.unattachedQuestions).toEqual([]);
		chat.apply(event("question_requested", { toolCallId: "other", question: "Continue?" }));
		chat.apply(event("question_resolved", { toolCallId: "other" }));
		expect(chat.unattachedQuestions).toEqual([]);
	});

	test("uses the latest ACP tool name, args and details without losing partial output", () => {
		const chat = setup();
		const toolCallId = "t";
		chat.apply(event("tool_execution_start", { toolCallId, toolName: "acp_tool", args: { title: "Editing" } }));
		chat.apply(event("tool_execution_update", { toolCallId, partialResult: { content: [{ type: "text", text: "Ready" }] } }));
		chat.apply(event("tool_execution_update", { toolCallId, toolName: "edit", args: { path: "a.ts", oldText: "", newText: "new" } }));
		expect(chat.tools[toolCallId]).toMatchObject({ toolName: "edit", args: { path: "a.ts", oldText: "", newText: "new" }, output: "Ready" });
		chat.apply(event("tool_execution_update", { toolCallId, toolName: "edit", partialResult: { content: [{ type: "text", text: "Done" }] } }));
		expect(chat.tools[toolCallId]).toMatchObject({ args: { path: "a.ts", newText: "new" }, output: "Done" });
		const details = { acp: { kind: "edit", title: "Edited", status: "completed", locations: [{ path: "a.ts", line: 1 }] } };
		chat.apply(event("tool_execution_end", { toolCallId, result: { content: [], details } }));
		expect(chat.tools[toolCallId]?.state).toBe("done");
		expect(JSON.parse(JSON.stringify(chat.tools[toolCallId]?.details))).toEqual(details);
	});
});

test("reconnecting keeps a running preview without shadowing a newer stored ACP call", async () => {
	const chat = new ChatState("s", {
		getSession: async () => ({ runtime: "acp", status: { running: true, pendingToolCalls: ["x"], streamingMessage: null }, usage: {} }),
		tailMessages: async () => [{ seq: 1, message: { role: "assistant", content: [{ type: "toolCall", id: "x", name: "edit", arguments: { path: "new" } }] } }],
		questions: async () => [], sessionCheckpoints: async () => [],
	} as unknown as Api);
	chat.apply(event("tool_execution_update", { toolCallId: "x", toolName: "read", args: { path: "old" }, partialResult: { content: [{ type: "text", text: "partial" }] } }));
	await chat.load();
	expect(chat.tools.x?.output).toBe("partial");
	expect(chat.tools.x?.toolName).toBeUndefined();
	chat.apply(event("tool_execution_update", { toolCallId: "x", toolName: "edit", partialResult: { content: [{ type: "text", text: "more" }] } }));
	expect(chat.tools.x?.args).toBeUndefined();
	const item = chat.items[0];
	expect(item?.kind === "assistant" && item.blocks[0]).toMatchObject({ type: "tool", name: "edit", args: { path: "new" } });
	chat.dispose();
});

test("the newest ACP status read wins across catch-up and context refresh", async () => {
	const resolvers: ((value: ReturnType<typeof snapshot>) => void)[] = [];
	const chat = setup(() => new Promise((resolve) => { resolvers.push(resolve); }));
	const initial = chat.load();
	resolvers.shift()!(snapshot(live));
	await initial;
	const slow = chat.catchUp();
	const newer = chat.refreshContext();
	const finishSlow = resolvers.shift()!;
	resolvers.shift()!(snapshot());
	await newer;
	finishSlow(snapshot(live));
	await slow;
	expect(chat.acp).toBeUndefined();
});

test("eviction invalidates in-flight loads and context refreshes without publishing status", async () => {
	const resolvers: ((value: ReturnType<typeof snapshot>) => void)[] = [];
	const published: string[] = [];
	const chat = new ChatState("evicted", {
		getSession: () => new Promise((resolve) => { resolvers.push(resolve); }), tailMessages: async () => [], questions: async () => [],
	} as unknown as Api, (_chat, kind) => { published.push(kind); });
	const load = chat.load();
	const refresh = chat.refreshContext();
	chat.dispose();
	for (const finish of resolvers) finish(snapshot(live));
	await Promise.all([load, refresh]);
	expect(published).toEqual([]);
	expect(chat.acp).toBeUndefined();
	expect(chat.ready).toBe(false);
});

test("a cursor-visible ACP revision replaces a finished block's name, args and parent without clearing its result", () => {
	const chat = setup();
	chat.apply(event("message_end", { seq: 1, message: { role: "assistant", content: [{ type: "toolCall", id: "c", name: "read", arguments: { path: "old", acpParentId: "p" } }] } }));
	chat.apply(event("message_end", { seq: 2, message: { role: "toolResult", toolCallId: "c", toolName: "read", content: [{ type: "text", text: "result" }] } }));
	chat.apply({ ...event("tool_execution_update", { toolCallId: "c", toolName: "grep", args: { pattern: "new" }, partialResult: null }), id: 3 });
	const item = chat.items[0];
	expect(item?.kind === "assistant" && item.blocks[0]).toEqual({ type: "tool", id: "c", name: "grep", args: { pattern: "new" } });
	expect(chat.tools.c).toMatchObject({ state: "done", output: "result" });
	const revision = chat.historyEdits;
	chat.apply(event("tool_execution_end", { toolCallId: "c", result: { content: [{ type: "text", text: "fixed" }] } }));
	expect(chat.historyEdits).toBeGreaterThan(revision);
	expect(chat.historyTail).toBe(2);
});

test("a reply the account's limit stopped carries the mark (and its reset) the notice offers another model on", async () => {
	const msgs = [
		{ seq: 0, message: { role: "user", content: "go", timestamp: 1 }, createdAt: 1 },
		{ seq: 1, message: { role: "assistant", content: [], stopReason: "error", errorMessage: "Individual quota reached.", pipayaLimit: { resetsAt: 99 }, timestamp: 2 }, createdAt: 2 },
		{ seq: 2, message: { role: "user", content: "again", timestamp: 3 }, createdAt: 3 },
		{ seq: 3, message: { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop", pipayaLimit: {}, timestamp: 4 }, createdAt: 4 },
	];
	const chat = new ChatState("s", {
		getSession: async () => snapshot(), tailMessages: async () => msgs, questions: async () => [], sessionCheckpoints: async () => [],
	} as unknown as Api);
	await chat.load();
	const replies = chat.items.filter((i) => i.kind === "assistant");
	expect(replies.map((r) => r.kind === "assistant" ? r.limit : null)).toEqual([{ resetsAt: 99 }, undefined]);
});

test("cached ACP revisions follow the newest call across ID reuse, insertions, rewind and reload", async () => {
	const chat = setup();
	const add = (seq: number) => chat.apply(event("message_end", { seq, message: { role: "assistant", timestamp: seq, content: [{ type: "toolCall", id: "x", name: "read", arguments: {} }] } }));
	const rename = (toolName: string) => chat.apply(event("tool_execution_update", { toolCallId: "x", toolName, args: {}, partialResult: null }));
	const names = () => chat.items.flatMap(item => item.kind === "assistant" ? item.blocks.flatMap(b => b.type === "tool" ? [b.name] : []) : []);
	add(1); rename("first"); rename("updated");
	add(2); rename("second");
	chat.addEntry({ id: 5, createdAt: 0, type: "note", extension: "ex", data: {} });
	rename("later");
	expect(names()).toEqual(["updated", "later"]);
	chat.rollbackToSeq(2); rename("remaining");
	expect(names()).toEqual(["remaining"]);
	await chat.load();
	rename("gone");
	expect(names()).toEqual([]);
});

test("optimistic user echoes keep FIFO order through entries and reset on rewind", () => {
	const chat = setup();
	chat.addOptimisticUser("one", []); chat.addOptimisticUser("two", []);
	chat.addEntry({ id: 1, type: "note", extension: "ex", data: {} });
	const echo = (seq: number, content: string) => chat.apply(event("message_end", { seq, message: { role: "user", content } }));
	echo(0, "one"); echo(1, "two");
	chat.addOptimisticUser("discard", []);
	chat.rollbackToSeq(2);
	echo(2, "other device");
	expect(chat.items.flatMap(i => i.kind === "user" ? [`${i.seq}:${i.text}`] : [])).toEqual(["0:one", "1:two", "2:other device"]);
});

test("another device's prompt cannot take a pending local bubble or its attachments", () => {
	const chat = setup();
	const visible = () => chat.items.flatMap(i => i.kind === "user" ? [{ text: i.text, seq: i.seq, files: i.files.length }] : []);
	chat.addOptimisticUser("local", [], [{ path: "", name: "note.txt", size: 1 }], "mine");
	chat.apply(event("message_end", { seq: 0, clientRequestId: "elsewhere", message: { role: "user", content: "other" } }));
	chat.dropOptimisticUser("elsewhere");
	expect(visible()).toEqual([{ text: "other", seq: 0, files: 0 }, { text: "local", seq: null, files: 1 }]);
	chat.apply(event("message_end", { seq: 1, clientRequestId: "mine", message: { role: "user", content: "local" } }));
	expect(visible()).toEqual([{ text: "other", seq: 0, files: 0 }, { text: "local", seq: 1, files: 1 }]);
});

test("history text resolves once on demand; old servers, retry, reused seq and rewind", async () => {
	const m = { role: "toolResult", toolCallId: "r", toolName: "read", timestamp: 51, content: [{ type: "text", text: "original" }] };
	const row = { seq: 4, createdAt: 50, message: m };
	const partial = { ...row, deferredTextBytes: 8, message: { ...m, content: [] } };
	let rows: unknown[] = [partial];
	let request = Promise.resolve([row]);
	const reads: unknown[] = [];
	const chat = new ChatState("s", { getSession: async () => snapshot(), questions: async () => [],
		tailMessages: async () => rows, messagesAfter: (...args: unknown[]) => { reads.push(args); return request; },
	} as unknown as Api);
	await chat.load();
	expect(reads).toEqual([]);
	expect(chat.tools.r).toMatchObject({ output: "", state: "done", endedAt: 51 });
	request = Promise.reject(new Error("offline"));
	await expect(chat.loadToolText("r")).rejects.toThrow("offline");
	expect(chat.tools.r?.deferredText?.status).toBe("error");
	request = Promise.resolve([{ ...row, seq: 5 }]);
	await expect(chat.loadToolText("r")).rejects.toThrow();
	expect(chat.tools.r?.output).toBe("");
	request = Promise.resolve([{ ...row, message: { ...m, toolCallId: "another" } }]);
	await expect(chat.loadToolText("r")).rejects.toThrow();
	expect(chat.tools.r?.output).toBe("");
	request = Promise.resolve([row]);
	await Promise.all([chat.loadToolText("r"), chat.loadToolText("r")]);
	await chat.loadToolText("r");
	expect(reads).toEqual(Array(4).fill(["s", 3, 1]));
	expect(chat.tools.r?.output).toBe("original");
	expect(chat.tools.r?.deferredText).toBeUndefined();
	await chat.load();
	const delayed = chat.loadToolText("r");
	chat.rollbackToSeq(4);
	await delayed;
	expect(chat.tools.r).toBeUndefined();
	await chat.load();
	const evicted = chat.loadToolText("r");
	chat.dispose();
	await evicted;
	expect(chat.tools.r?.output).toBe("");
	rows = [row]; // An old server ignoring deferToolText returned the whole result immediately.
	await chat.load();
	await chat.loadToolText("r");
	expect(chat.tools.r?.output).toBe("original");
	expect(reads).toHaveLength(6);
});

test("buffered tool completion replaces deferred text even when message_end is already in the snapshot", async () => {
	const result = { role: "toolResult", toolCallId: "large", toolName: "bash", timestamp: 25, content: [{ type: "text", text: "big".repeat(2000) }] };
	const row = { seq: 4, deferredTextBytes: 6000, message: { ...result, content: [] }, createdAt: 26 };
	const chat = new ChatState("s", { getSession: async () => snapshot(), questions: async () => [], tailMessages: async () => [row] } as unknown as Api);
	const loading = chat.load();
	chat.apply(event("tool_execution_end", { toolCallId: "large", toolName: "bash", result }));
	chat.apply(event("message_end", { seq: 4, message: result }));
	await loading;
	await chat.loadToolText("large");
	expect(chat.tools.large).toMatchObject({ state: "done", resultSeq: 4, endedAt: 25, output: "big".repeat(2000) });
	expect(chat.tools.large?.deferredText).toBeUndefined();
	chat.rollbackToSeq(4);
	expect(chat.tools.large).toBeUndefined();
});

for (const reload of [false, true]) test(`reused permission ID keeps the previous result and only one question, reload=${reload}`, async () => {
	const call = { role: "assistant", content: [{ type: "toolCall", id: "p", name: "bash", arguments: {} }] };
	const rows = [call, { role: "toolResult", toolName: "bash", toolCallId: "p", content: [{ type: "text", text: "old result" }] }, { role: "user", content: "next" }, call].map((message, seq) => ({ message, seq }));
	const question = { toolCallId: "p", sessionId: "s", question: "Second?", requestedAt: 20, permission: true };
	const chat = new ChatState("s", {
		getSession: async () => ({ runtime: "acp", status: { running: true, pendingToolCalls: ["p"] }, chat: { questions: [question], hasEntries: false, hasCheckpoints: false } }),
		tailMessages: async () => rows,
	} as unknown as Api);
	if (reload) await chat.load();
	else {
		for (const row of rows) chat.apply(event("message_end", row));
		chat.apply(event("question_requested", question));
	}
	chat.apply(event("question_requested", { ...question, requestedAt: 10 }));
	chat.apply(event("question_resolved", { toolCallId: "p", requestedAt: 10 }));
	const ids = chat.items.flatMap(i => i.kind === "assistant" ? i.blocks.flatMap(b => b.type === "tool" ? [b.id] : []) : []);
	expect(ids).toHaveLength(2);
	expect(chat.tools[ids[0]!]).toMatchObject({ state: "done", output: "old result" });
	expect(chat.tools.p?.question?.requestedAt).toBe(20);
	expect(chat.unattachedQuestions).toEqual([]);
	chat.dispose();
});

test("a completed result is not reopened by late question events", () => {
	const chat = new ChatState("s", {} as Api);
	const serverTime = Date.now() + 60_000;
	const request = { toolCallId: "x", requestedAt: serverTime, question: "Old?" };
	chat.apply(event("question_requested", request));
	chat.apply({ ...event("tool_execution_end", { toolCallId: "x", result: { content: [{ type: "text", text: "finished" }] } }), ts: serverTime + 1 });
	chat.apply(event("question_resolved", request));
	chat.apply(event("question_requested", request));
	expect(chat.tools.x?.state).toBe("done");
	chat.dispose();
});

test("a failed legacy question fetch retains the existing pending request", async () => {
	const api = { getSession: async () => ({ status: { ...snapshot().status, running: true, pendingQuestions: 1 } }), tailMessages: async () => [], questions: async () => { throw Error("offline"); } };
	const chat = new ChatState("s", api as unknown as Api);
	chat.apply(event("question_requested", { toolCallId: "x", question: "Still there?" }));
	await chat.load();
	expect(chat.tools.x?.question?.question).toBe("Still there?");
	expect(chat.loadError).toContain("offline");
	chat.dispose();
});
