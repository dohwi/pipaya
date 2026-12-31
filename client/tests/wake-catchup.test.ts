import { describe, expect, test } from "bun:test";
import type { Api } from "../src/lib/api";
import { loadRunes } from "./compile-runes";
import { setLang } from "../src/lib/i18n";

const { ChatState, formatRunError } = await loadRunes<typeof import("../src/lib/chat.svelte")>("chat.svelte", ["api", "i18n", "ko-error"]);

const assistant = (text: string, stopReason = "pending") => ({ role: "assistant", content: [{ type: "text", text }], stopReason, timestamp: Date.now() });

/**
 * A chat whose server says what `status()` returns. `running`/`streamingMessage` are what a wake reads back, because the
 * run transitions can be missed on reconnect and `message_update` is live-only.
 */
const setup = (status: () => Record<string, unknown>) => {
	const api = {
		tailMessages: async () => [], questions: async () => [], serverExtensionEntries: async () => [],
		getSession: async () => ({ status: status(), context: { tokens: 10, contextWindow: 128000 }, usage: {} }),
	} as unknown as Api;
	const chat = new ChatState("session", api);
	return chat;
};
const base = { running: false, compacting: false, pendingToolCalls: [], pendingQuestions: 0, queuedMessages: [], streamingMessage: null };

describe("catching up after the window was in the background", () => {
	test("a run that started while away turns the working state on", async () => {
		let running = false;
		const chat = setup(() => ({ ...base, running }));
		await chat.load();
		expect(chat.running).toBe(false);

		// The window was away and run_started has not arrived.
		running = true;
		await chat.catchUp();
		expect(chat.running).toBe(true);
	});

	test("a running delegate restores resolved defaults and ignores a wake older than live progress or completion", async () => {
		const choice = { model: "role/model", thinking: "high" };
		const fallback = { model: "fallback/model", thinking: "off" };
		const status = { ...base, running: true, pendingToolCalls: ["a", "b"], pendingDelegates: { a: choice } };
		const chat = setup(() => status);
		await chat.load();
		expect(chat.tools.a?.details).toEqual(choice);
		expect(chat.tools.b?.details).toBeUndefined();
		const data = { toolCallId: "a", toolName: "delegate" };
		const update = (details: object) => chat.apply({ id: 0, sessionId: chat.id, ts: 1, type: "tool_execution_update",
			data: { ...data, partialResult: { content: [{ type: "text", text: "working" }], details } } });
		update({ acp: { status: "running" } });
		await chat.catchUp();
		expect(chat.tools.a).toMatchObject({ output: "working", details: { ...choice, acp: { status: "running" } } });
		const stale = chat.catchUp();
		update(fallback);
		await stale;
		expect(chat.tools.a?.details).toEqual(fallback);
		chat.apply({ id: 2, sessionId: chat.id, ts: 2, type: "tool_execution_end", data: { ...data, result: { content: [], details: { ...fallback, turns: 2 } } } });
		await chat.catchUp();
		expect(chat.tools.a).toMatchObject({ state: "done", details: { ...fallback, turns: 2 } });
		chat.dispose();
	});

	test("a slower wake cannot restore an older run or its partial response", async () => {
		const status = (runId: string) => ({ ...base, running: true, runId, streamingMessage: assistant(runId) });
		const chat = setup(() => status("first"));
		await chat.load();
		const slow = Promise.withResolvers<unknown>();
		let requests = 0;
		Object.assign(chat["api"], { getSession: async () => ++requests === 1 ? slow.promise : { status: status("second") } });
		const stale = chat.catchUp();
		await chat.catchUp();
		slow.resolve({ status: status("first") });
		await stale;
		expect(chat.runId).toBe("second");
		expect(JSON.stringify(chat.items)).toContain("second");
	});

	test("a second idle wake does not discard the first wake's missing transcript rows", async () => {
		let running = true;
		const chat = setup(() => ({ ...base, running }));
		await chat.load();
		const reading = Promise.withResolvers<void>();
		const rows = Promise.withResolvers<unknown[]>();
		Object.assign(chat["api"], { messagesAfter: () => { reading.resolve(); return rows.promise; } });
		running = false;
		const first = chat.catchUp();
		await reading.promise;
		await chat.catchUp();
		rows.resolve([{ seq: 0, createdAt: 10, message: assistant("persisted result", "stop") }]);
		await first;
		expect(JSON.stringify(chat.items)).toContain("persisted result");
	});

	test("a run that ended while away stops the working state and settles the bubble", async () => {
		let running = true;
		const chat = setup(() => ({ ...base, running, streamingMessage: assistant("half an ans") }));
		await chat.load();
		expect(chat.running).toBe(true);

		running = false;
		await chat.catchUp();
		expect(chat.running).toBe(false);
		expect(chat.items.filter((i) => i.kind === "assistant" && i.streaming)).toHaveLength(0);
	});

	test("a reply that streamed while away takes the text the server has", async () => {
		let partial = "first words";
		const chat = setup(() => ({ ...base, running: true, streamingMessage: assistant(partial) }));
		await chat.load();
		const before = chat.items.find((i) => i.kind === "assistant");
		expect(JSON.stringify(before)).toContain("first words");

		// message_update is live-only: the bubble sat at the text it had when the window went away.
		partial = "first words and everything written while the window was in the background";
		await chat.catchUp();
		const items = chat.items.filter((i) => i.kind === "assistant");
		expect(items).toHaveLength(1); // the same bubble, not a second one
		expect(JSON.stringify(items[0])).toContain("in the background");
	});

	test("a reply that began while away is put in place once", async () => {
		let streaming: unknown = null;
		const chat = setup(() => ({ ...base, running: true, streamingMessage: streaming }));
		await chat.load();
		expect(chat.items.filter((i) => i.kind === "assistant")).toHaveLength(0);

		streaming = assistant("written while away");
		await chat.catchUp();
		expect(chat.items.filter((i) => i.kind === "assistant")).toHaveLength(1);
		// A second wake with nothing new must not add another.
		await chat.catchUp();
		expect(chat.items.filter((i) => i.kind === "assistant")).toHaveLength(1);
	});

	test("nothing changes when the server agrees with what is on screen", async () => {
		const chat = setup(() => ({ ...base, running: true, streamingMessage: assistant("same") }));
		await chat.load();
		const items = chat.items;
		const blocks = JSON.stringify(chat.items);
		await chat.catchUp();
		expect(chat.items).toBe(items); // the array itself: no re-render of the transcript
		expect(JSON.stringify(chat.items)).toBe(blocks);
	});

	test("a run interrupted by a server restart pulls the persisted error reply on catchUp without duplicating on replay", async () => {
		let running = true;
		const storedAfter = [
			{ seq: 1, role: "toolResult", createdAt: 10, message: { role: "toolResult", toolCallId: "tc1", toolName: "bash", content: [{ type: "text", text: "Tool execution was interrupted because the server stopped unexpectedly." }], isError: true, timestamp: 10 } },
			{ seq: 2, role: "assistant", createdAt: 11, message: { role: "assistant", content: [], stopReason: "error", errorMessage: "The run was interrupted because the server stopped unexpectedly.", timestamp: 11 } },
		];
		const api = {
			tailMessages: async () => [
				{ seq: 0, role: "assistant", createdAt: 5, message: { role: "assistant", content: [{ type: "toolCall", id: "tc1", name: "bash", arguments: { command: "sleep 10" } }], stopReason: "toolUse", timestamp: 5 } },
			],
			questions: async () => [],
			serverExtensionEntries: async () => [],
			getSession: async () => ({ status: { ...base, running, pendingToolCalls: running ? ["tc1"] : [] }, context: { tokens: 10, contextWindow: 128000 }, usage: {} }),
			messagesAfter: async (_id: string, after: number) => storedAfter.filter((m) => m.seq > after),
		} as unknown as Api;
		const chat = new ChatState("session", api);
		await chat.load();
		expect(chat.running).toBe(true);
		expect(chat.tools.tc1?.state).toBe("running");

		// Server rebooted and finalized the interrupted run.
		running = false;
		await chat.catchUp();
		expect(chat.running).toBe(false);
		expect(chat.tools.tc1?.state).toBe("error");
		const assistants = chat.items.filter((i) => i.kind === "assistant");
		expect(assistants).toHaveLength(2);
		expect(assistants[1]).toMatchObject({
			seq: 2,
			stopReason: "error",
			error: "The run was interrupted because the server stopped unexpectedly.",
		});

		// Late SSE replay of the same message_end must not create a duplicate item.
		chat.apply({ id: 5, sessionId: "session", type: "message_end", ts: 11, data: { seq: 2, message: storedAfter[1]!.message } });
		expect(chat.items.filter((i) => i.kind === "assistant")).toHaveLength(2);
	});

	test("an unsettled streaming bubble settled by catchUp is replaced (not duplicated) when message_end arrives", async () => {
		let running = true;
		const chat = setup(() => ({ ...base, running, streamingMessage: running ? assistant("partial") : null }));
		await chat.load();
		expect(chat.items.filter((i) => i.kind === "assistant")).toHaveLength(1);

		// catchUp runs just before the SSE replay of message_end arrives.
		running = false;
		await chat.catchUp();
		chat.apply({
			id: 9,
			sessionId: "session",
			type: "message_end",
			ts: Date.now(),
			data: {
				seq: 1,
				message: { role: "assistant", content: [{ type: "text", text: "partial" }], stopReason: "error", errorMessage: "The run was interrupted because the server shut down.", timestamp: Date.now() },
			},
		});
		const assistants = chat.items.filter((i) => i.kind === "assistant");
		expect(assistants).toHaveLength(1);
		expect(assistants[0]).toMatchObject({
			seq: 1,
			streaming: false,
			stopReason: "error",
			error: "The run was interrupted because the server shut down.",
		});
	});

	test("formatRunError localizes server shutdown / crash messages and preserves unknown provider errors", () => {
		setLang("ko");
		expect(formatRunError("The run was interrupted because the server shut down.")).toBe("서버가 종료되어 작업이 중단되었습니다.");
		expect(formatRunError("The run was interrupted because the server stopped unexpectedly.")).toBe("서버가 예기치 않게 멈춰 작업이 중단되었습니다.");
		expect(formatRunError("Stopped: the same tool call was repeated 6 times in a row.")).toContain("6회 연속");
		expect(formatRunError("Stopped: the same tool error repeated 5 times in a row.")).toContain("오류가 5회");
		expect(formatRunError("Stopped: detected a repeating 3-step tool call cycle (3 times in a row).")).toContain("3단계");
		expect(formatRunError("429 Too Many Requests")).toContain("429 요청이 너무 많습니다");
		expect(formatRunError("unknown provider detail")).toBe("unknown provider detail");
		setLang("en");
		expect(formatRunError("The run was interrupted because the server shut down.")).toBe("The run was interrupted because the server shut down.");
	});

	test("onStatus reports load and catchUp status changes once buffers are applied", async () => {
		let running = true;
		const seen: { kind: string; running: boolean }[] = [];
		const api = {
			tailMessages: async () => [],
			questions: async () => [],
			serverExtensionEntries: async () => [],
			getSession: async () => ({ status: { ...base, running, pendingToolCalls: [] }, context: { tokens: 10, contextWindow: 128000 }, usage: {} }),
		} as unknown as Api;
		const chat = new ChatState("session", api, (c, kind) => seen.push({ kind, running: c.running }));
		await chat.load();
		expect(seen).toEqual([{ kind: "load", running: true }]);

		running = false;
		await chat.catchUp();
		expect(seen).toEqual([
			{ kind: "load", running: true },
			{ kind: "catchUp", running: false },
		]);
	});

	test("message_end with stripped toolResult keeps live preview images from tool_execution_end", async () => {
		const api = {
			tailMessages: async () => [],
			questions: async () => [],
			serverExtensionEntries: async () => [],
			getSession: async () => ({ status: { ...base, running: true, pendingToolCalls: [] }, context: { tokens: 10, contextWindow: 128000 }, usage: {} }),
		} as unknown as Api;
		const chat = new ChatState("session", api);
		await chat.load();
		chat.apply({
			id: 1,
			sessionId: "session",
			type: "tool_execution_end",
			ts: 100,
			data: {
				toolCallId: "tc1",
				toolName: "generate_image",
				isError: false,
				durationMs: 500,
				result: { content: [{ type: "text", text: "Saved a.png" }, { type: "image", data: "IMGDATA", mimeType: "image/png" }], details: { paths: ["a.png"] } },
			},
		});
		expect(chat.tools.tc1?.images).toEqual([{ type: "image", data: "IMGDATA", mimeType: "image/png" }]);

		chat.apply({
			id: 2,
			sessionId: "session",
			type: "message_end",
			ts: 101,
			data: {
				seq: 1,
				message: {
					role: "toolResult",
					toolCallId: "tc1",
					toolName: "generate_image",
					content: [{ type: "text", text: "Saved a.png" }],
					details: { paths: ["a.png"] },
					isError: false,
					timestamp: 101,
				},
			},
		});
		expect(chat.tools.tc1?.images).toEqual([{ type: "image", data: "IMGDATA", mimeType: "image/png" }]);
	});

	test("catchUp does not clobber newer live deltas or resurrect a run that finished while getSession was in flight", async () => {
		let resolveSession!: (v: unknown) => void;
		let initial = true;
		const api = {
			tailMessages: async () => [],
			questions: async () => [],
			serverExtensionEntries: async () => [],
			getSession: () => {
				if (initial) {
					initial = false;
					return Promise.resolve({ status: { ...base, running: true, streamingMessage: assistant("hello") }, context: { tokens: 10, contextWindow: 128000 }, usage: {} });
				}
				return new Promise((resolve) => { resolveSession = resolve; });
			},
		} as unknown as Api;
		const chat = new ChatState("session", api);
		await chat.load();

		const pending = chat.catchUp();
		// Live SSE deltas arrive while getSession() is still slow on the network.
		chat.apply({ id: 0, sessionId: "session", type: "message_update", ts: 10, data: { event: { type: "text_delta", contentIndex: 0, delta: " live world" } } });
		// Now the stale getSession() snapshot resolves with older text.
		resolveSession({ status: { ...base, running: true, streamingMessage: assistant("hello stale") }, context: { tokens: 10, contextWindow: 128000 }, usage: {} });
		await pending;
		expect(JSON.stringify(chat.items)).toContain("hello live world");
		expect(JSON.stringify(chat.items)).not.toContain("stale");

		// Next catchUp starts while running; run_finished arrives before getSession() resolves with running: true.
		const pending2 = chat.catchUp();
		chat.apply({ id: 0, sessionId: "session", type: "run_finished", ts: 20, data: { status: "done" } });
		expect(chat.running).toBe(false);
		resolveSession({ status: { ...base, running: true, streamingMessage: assistant("stale partial") }, context: { tokens: 10, contextWindow: 128000 }, usage: {} });
		await pending2;
		expect(chat.running).toBe(false);
	});

	for (const source of ["live", "replay", "delta only", "snapshot"] as const) test(`overlapping history and ${source} keep a single reply with suggestions`, async () => {
		const reply = { ...assistant("done", "stop"), timestamp: 10 };
		const api = {
			tailMessages: async () => [{ seq: 5, role: "assistant", createdAt: 10, message: reply }],
			serverExtensionEntries: async () => [],
			getSession: async () => ({ status: source === "snapshot" ? {
				...base, running: true, streamingMessage: { ...assistant("do"), timestamp: reply.timestamp },
			} : base }),
		} as unknown as Api;
		const chat = new ChatState("session", api);
		const loading = chat.load();
		// The tail request includes the answer before the buffered live events reach the reducer.
		if (source === "live" || source === "replay") {
			const message = source === "live" ? { ...reply, content: [] } : { role: "assistant" };
			chat.apply({ id: 10, sessionId: "session", type: "message_start", ts: 10, data: { message } });
		}
		chat.apply({ id: 0, sessionId: "session", type: "message_update", ts: 11, data: { event: { type: "text_delta", contentIndex: 0, delta: "done", offset: 0 } } });
		chat.apply({ id: 11, sessionId: "session", type: "message_end", ts: 12, data: { seq: 5, message: reply } });
		chat.apply({ id: 12, sessionId: "session", type: "run_finished", ts: 13, data: { status: "done" } });
		chat.apply({ id: 13, sessionId: "session", type: "follow_up_suggestions", ts: 14, data: { afterSeq: 5, suggestions: ["Continue"] } });
		await loading;
		expect(chat.items).toHaveLength(1);
		expect(chat.items[0]).toMatchObject({ seq: 5, stopReason: "stop", streaming: false });
		expect(chat.suggestions).toEqual(["Continue"]);
	});

	test("an older message_end cannot discard an identically worded newer partial", async () => {
		const old = { ...assistant("same", "stop"), timestamp: 10 };
		const partial = { ...assistant("same"), timestamp: 20 };
		const api = {
			tailMessages: async () => [{ seq: 0, role: "assistant", createdAt: 10, message: old }],
			serverExtensionEntries: async () => [],
			getSession: async () => ({ status: { ...base, running: true, streamingMessage: partial } }),
		} as unknown as Api;
		const chat = new ChatState("session", api);
		await chat.load();
		chat.apply({ id: 1, sessionId: "session", type: "message_start", ts: 10, data: { message: { role: "assistant" } } });
		chat.apply({ id: 2, sessionId: "session", type: "message_end", ts: 11, data: { seq: 0, message: old } });
		expect(chat.lastAssistant).toMatchObject({ seq: null, ts: 20, streaming: true });
		chat.apply({ id: 3, sessionId: "session", type: "message_end", ts: 21, data: { seq: 1, message: { ...partial, stopReason: "stop" } } });
		expect(chat.items).toHaveLength(2);
		expect(chat.lastAssistant).toMatchObject({ seq: 1, ts: 20, streaming: false });
	});

	test("replayed message_start followed by already-loaded message_end removes the empty ghost bubble", async () => {
		const api = {
			tailMessages: async () => [
				{ seq: 5, role: "assistant", createdAt: 10, message: { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop", timestamp: 10 } },
			],
			questions: async () => [],
			serverExtensionEntries: async () => [],
			getSession: async () => ({ status: { ...base, running: false }, context: { tokens: 10, contextWindow: 128000 }, usage: {} }),
		} as unknown as Api;
		const chat = new ChatState("session", api);
		await chat.load();
		expect(chat.items).toHaveLength(1);

		// Replay arrives for seq 5 which was already loaded by tailMessages.
		chat.apply({ id: 10, sessionId: "session", type: "message_start", ts: 10, data: { message: { role: "assistant", content: [] } } });
		chat.apply({ id: 11, sessionId: "session", type: "message_end", ts: 10, data: { seq: 5, message: { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop", timestamp: 10 } } });
		expect(chat.items).toHaveLength(1);
		expect(chat.streaming).toBe(false);
	});
});

for (const type of ["text", "thinking"]) test(`waking in the middle of a buffered ${type} delta neither repeats nor drops characters`, async () => {
	let partial = "가";
	const chat = setup(() => ({ ...base, running: true, streamingMessage: { ...assistant(""), content: [{ type, [type]: partial }] } }));
	await chat.load();
	partial = "가🙂나";
	await chat.catchUp();
	const push = (delta: string, offset: number) => chat.apply({ id: 0, sessionId: "session", type: "message_update", ts: 1,
		data: { event: { type: `${type}_delta`, contentIndex: 0, delta, offset } } });
	push("가", 0);
	push("🙂나나", 1);
	push("나", 5);
	expect(chat.lastAssistant?.blocks[0]).toMatchObject({ type, text: "가🙂나나나" });
});


test("workdir history survives load, duplicate replay, wake races and transcript rewind", async () => {
	const chat = setup(() => base);
	const first = { id: 1, seq: 0, at: 1, from: "/a", to: "/b", back: false };
	const next = { ...first, id: 2, seq: 2, from: "/b", to: "/a", back: true };
	const snapshot = { status: base, workdirChanges: [first] };
	Object.assign(chat["api"], { getSession: async () => snapshot });
	await chat.load();
	expect(chat.workdirChanges).toEqual([first]);
	const wake = chat.catchUp();
	for (const data of [first, next, next]) chat.apply({ id: data.id, sessionId: chat.id, type: "workdir_changed", data, ts: data.at });
	await wake;
	expect(chat.workdirChanges).toEqual([first, next]);
	expect(chat.items).toEqual([]);
	chat.apply({ id: 3, sessionId: chat.id, type: "session_rewound", data: { truncatedFromSeq: 0 }, ts: 4 });
	expect(chat.workdirChanges).toEqual([first]);
	Object.assign(chat["api"], { getSession: async () => ({ ...snapshot, workdirChanges: [first, next] }) });
	await chat.catchUp();
	expect(chat.workdirChanges).toEqual([first, next]);
});

test("settings load, live replay and wake agree, even when an older snapshot finishes last", async () => {
	const chat = setup(() => base);
	const first = { id: 1, seq: 0, at: 1, changes: [{ key: "theme" }] };
	const next = { ...first, id: 2, seq: 2, at: 2 };
	const snapshot = { status: base, settingsChanges: [first] };
	Object.assign(chat["api"], { getSession: async () => snapshot });
	await chat.load();
	expect(chat.settingsChanges).toEqual([first]);
	const wake = chat.catchUp();
	for (const data of [first, next, next]) chat.apply({ id: data.id, sessionId: chat.id, type: "app_settings_changed", data, ts: data.at });
	await wake;
	expect(chat.settingsChanges).toEqual([first, next]);
	expect(chat.items).toEqual([]);
	chat.apply({ id: 3, sessionId: chat.id, type: "session_rewound", data: { truncatedFromSeq: 0 }, ts: 4 });
	expect(chat.settingsChanges).toEqual([first]);
	Object.assign(chat["api"], { getSession: async () => ({ ...snapshot, settingsChanges: [first, next] }) });
	await chat.catchUp();
	expect(chat.settingsChanges).toEqual([first, next]);
});
