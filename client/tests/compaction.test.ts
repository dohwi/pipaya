import { beforeEach, describe, expect, test } from "bun:test";
import { Api, ApiError } from "../src/lib/api";
import { loadRunes } from "./compile-runes";
import type { PipayaEvent } from "../src/lib/types";
import { setLang } from "../src/lib/i18n";

beforeEach(() => setLang("en"));

const { ChatState } = await loadRunes<typeof import("../src/lib/chat.svelte")>("chat.svelte", ["api"]);


const context = { tokens: 1000, contextWindow: 128000 };
const result = { tokensBefore: 80000, context };
function setup(overrides: Record<string, unknown> = {}) {
	const api = {
		messages: async () => [], tailMessages: async () => [], approvals: async () => [], questions: async () => [],
		getSession: async () => ({ status: { running: false, pendingToolCalls: [], streamingMessage: null, compacting: false }, context, compaction: { supported: true, autoEnabled: true }, usage: {} }),
		compactSession: async () => result,
		...overrides,
	};
	return { chat: new ChatState("session", api as unknown as Api), api };
}
const event = (type: string, data: unknown = {}): PipayaEvent => ({ id: 1, sessionId: "session", type, data, ts: Date.now() });

describe("pi compaction state", () => {
	test("reload restores server compaction and unknown context", async () => {
		const { chat } = setup({ getSession: async () => ({ status: { running: false, pendingToolCalls: [], streamingMessage: null, compacting: true }, context: { ...context, tokens: null }, compaction: { supported: true, autoEnabled: true } }) });
		await chat.load();
		expect(chat.compacting).toBe(true);
		expect(chat.context?.tokens).toBeNull();
		expect(chat.compaction?.autoEnabled).toBe(true);
	});

	test("completion arriving during reload is replayed after the snapshot", async () => {
		let complete!: (value: unknown) => void;
		const { chat } = setup({ getSession: () => new Promise((r) => { complete = r; }) });
		const load = chat.load();
		chat.apply(event("compaction_finished", { context: { ...context, tokens: 900 } }));
		complete({ context: { ...context, tokens: 80000 }, status: { running: false, pendingToolCalls: [], streamingMessage: null, compacting: true } });
		await load;
		expect(chat.compacting).toBe(false);
		expect(chat.context?.tokens).toBe(900);
	});

	test("old servers remain loadable without new fields", async () => {
		const { chat } = setup({ getSession: async () => ({ status: { running: false, pendingToolCalls: [], streamingMessage: null } }) });
		await chat.load();
		expect(chat.ready).toBe(true);
		expect(chat.context).toBeUndefined();
		expect(chat.compacting).toBe(false);
	});

	test("manual request blocks duplicates and retains transcript", async () => {
		let finish!: (value: typeof result) => void;
		let calls = 0;
		const { chat } = setup({ compactSession: () => { calls++; return new Promise((r) => { finish = r; }); } });
		chat.addOptimisticUser("keep original history", []);
		const request = chat.compact("preserve decisions");
		expect(chat.compacting).toBe(true);
		await expect(chat.compact()).rejects.toThrow("after the current run finishes");
		finish(result);
		await request;
		expect(calls).toBe(1);
		expect(chat.compacting).toBe(false);
		expect(chat.context?.tokens).toBe(1000);
		expect(chat.items[0]?.kind).toBe("user");
	});

	test("cannot compact during an agent run", async () => {
		const { chat } = setup();
		chat.apply(event("run_started"));
		await expect(chat.compact()).rejects.toThrow("after the current run finishes");
	});

	test("finished SSE context wins over stale HTTP response", async () => {
		let finish!: (value: typeof result) => void;
		const { chat } = setup({ compactSession: () => new Promise((r) => { finish = r; }), getSession: async () => { throw new Error("offline"); } });
		const request = chat.compact();
		chat.apply(event("compaction_started"));
		chat.apply(event("compaction_finished", { context: { ...context, tokens: null } }));
		finish(result);
		await request;
		expect(chat.compacting).toBe(false);
		expect(chat.context?.tokens).toBeNull();
	});

	test("a chat that goes on through another connection does not wait for a compaction it asked for over the old one", async () => {
		const answers: ((value: typeof result) => void)[] = [];
		const slow = { compactSession: () => new Promise((r) => { answers.push(r); }) };
		const { chat } = setup(slow);
		await chat.load();
		const old = chat.compact();
		expect(chat.compacting).toBe(true);
		chat.rebind(setup({ ...slow, getSession: async () => { throw new Error("no answer"); } }).api as unknown as Api);
		expect(chat.compacting).toBe(false);

		const current = chat.compact();
		answers[0]!({ ...result, context: { ...context, tokens: 7 } });
		await old;
		expect(chat.compacting).toBe(true);
		expect(chat.context?.tokens).toBe(1000);
		answers[1]!({ ...result, context: { ...context, tokens: 9 } });
		await current;
		expect(chat.compacting).toBe(false);
		expect(chat.context?.tokens).toBe(9);
	});

	test("figures the old connection still sends do not replace the ones on screen", async () => {
		const { api: fresh } = setup();
		let answer: ((value: unknown) => void) | undefined;
		let late = false;
		const { chat } = setup({ getSession: () => late ? new Promise((r) => { answer = r; }) : fresh.getSession() });
		await chat.load();
		const { usage } = chat;
		late = true;
		const refresh = chat.refreshContext();
		chat.rebind(fresh as unknown as Api);
		answer!({ ...await fresh.getSession(), usage: { old: true } });
		await refresh;
		expect(chat.usage).toEqual(usage);
	});

	test("a snapshot started before compaction cannot overwrite completed context", async () => {
		let finishSnapshot!: (value: unknown) => void;
		let snapshots = 0;
		const { chat } = setup({ getSession: () => {
			if (++snapshots === 1) return new Promise((r) => { finishSnapshot = r; });
			throw new Error("offline");
		} });
		const refresh = chat.refreshContext();
		await chat.compact();
		finishSnapshot({ context: { ...context, tokens: 80000 }, status: { compacting: false } });
		await refresh;
		expect(chat.context?.tokens).toBe(1000);
	});

	test("finished usage is available immediately and survives an older in-flight detail read", async () => {
		let complete!: (value: unknown) => void;
		const { chat } = setup({ getSession: () => new Promise(r => { complete = r; }) });
		const refresh = chat.refreshContext();
		chat.apply(event("run_finished", { status: "ok", usage: { turns: 2 } }));
		expect(chat.usage?.turns).toBe(2);
		complete({ context, status: { compacting: false }, usage: { turns: 1 } });
		await refresh;
		expect(chat.usage?.turns).toBe(2);
	});

	test("rewound usage survives a new run and a late pre-rewind wake snapshot", async () => {
		const completions: ((value: unknown) => void)[] = [];
		const { chat } = setup({ getSession: () => new Promise(r => { completions.push(r); }) });
		chat.ready = true;
		const wake = chat.catchUp();
		chat.rollbackToSeq(1, "rewind");
		const refresh = chat.refreshContext();
		chat.apply(event("run_started"));
		completions[1]!({ context, status: { running: false }, usage: { turns: 1 } });
		await refresh;
		expect(chat.usage?.turns).toBe(1);
		completions[0]!({ context, status: { running: false }, usage: { turns: 2 } });
		await wake;
		expect(chat.usage?.turns).toBe(1);
	});

	test("only the latest requested context snapshot is applied", async () => {
		const completions: ((value: unknown) => void)[] = [];
		const { chat } = setup({ getSession: () => new Promise((r) => { completions.push(r); }) });
		const first = chat.refreshContext();
		const second = chat.refreshContext();
		completions[1]!({ context, status: { compacting: false }, usage: { turns: 2 } });
		await second;
		completions[0]!({ context: { ...context, tokens: 80000 }, status: { compacting: true }, usage: { turns: 1 } });
		await first;
		expect(chat.usage?.turns).toBe(2);
		expect(chat.context?.tokens).toBe(1000);
		expect(chat.compacting).toBe(false);
	});

	test("failure preserves context, exposes error, and does not retry", async () => {
		let calls = 0;
		const { chat } = setup({ compactSession: async () => { calls++; throw new Error("provider unavailable"); }, getSession: async () => { throw new Error("offline"); } });
		chat.context = context;
		await expect(chat.compact()).rejects.toThrow("provider unavailable");
		expect(chat.compacting).toBe(false);
		expect(chat.context?.tokens).toBe(1000);
		expect(chat.compactionError).toBe("provider unavailable");
		expect(calls).toBe(1);
	});

	test("unsupported endpoint has an explicit BE requirement, not a model prompt", async () => {
		const { chat } = setup({ compactSession: async () => { throw new ApiError(501, "compaction_not_supported", "unsupported"); } });
		await expect(chat.compact()).rejects.toThrow("Update the server");
		expect(chat.items).toHaveLength(0);
		expect(chat.compacting).toBe(false);
	});

	test("new inputs keep the last measurement (no flash of an empty status line) until the next usage or context_updated", () => {
		const { chat } = setup();
		chat.context = context;
		chat.apply(event("message_end", { seq: 0, message: { role: "user", content: "new input", timestamp: 1 } }));
		expect(chat.context?.tokens).toBe(1000);
		chat.apply(event("message_end", { seq: 1, message: { role: "assistant", content: [], usage: { totalTokens: 1500 }, timestamp: 2 } as never }));
		expect(chat.context?.tokens).toBe(1500);
		chat.apply(event("context_updated", { context: { ...context, tokens: 1200 } }));
		expect(chat.context?.tokens).toBe(1200);
	});

	test("automatic compaction handles failure and cancellation without ending agent run", () => {
		const { chat } = setup();
		chat.apply(event("run_started"));
		chat.apply(event("compaction_started"));
		expect(chat.compacting).toBe(true);
		chat.apply(event("compaction_failed", { aborted: true }));
		expect(chat.compacting).toBe(false);
		expect(chat.running).toBe(true);
		expect(chat.compactionError).toContain("cancelled");
	});
});

describe("REST/SSE compaction contract", () => {
	test("POST sends custom instructions, never a user message", async () => {
		const original = globalThis.fetch;
		const requests: { url: string; init?: RequestInit }[] = [];
		globalThis.fetch = (async (url: string, init?: RequestInit) => {
			requests.push({ url: String(url), init });
			return new Response(JSON.stringify(result));
		}) as typeof fetch;
		try {
			const api = new Api({ baseUrl: "http://example.test", token: "secret" });
			expect(await api.compactSession("session", "  preserve files  ")).toEqual(result);
			expect(requests[0]?.url).toBe("http://example.test/sessions/session/compact");
			expect(requests[0]?.init?.method).toBe("POST");
			expect(JSON.parse(requests[0]?.init?.body as string)).toEqual({ customInstructions: "preserve files" });
			await api.compactSession("session");
			expect(JSON.parse(requests[1]?.init?.body as string)).toEqual({});
		} finally { globalThis.fetch = original; }
	});

	test("subscribes to all compaction and context events", async () => {
		const original = globalThis.EventSource;
		const originalFetch = globalThis.fetch;
		const names: string[] = [];
		globalThis.EventSource = class {
			addEventListener(name: string) { names.push(name); }
			close() {}
		} as unknown as typeof EventSource;
		// The stream opens once the one-time ticket has arrived.
		globalThis.fetch = (async () => Response.json({ ticket: "t", expiresAt: 0 })) as unknown as typeof fetch;
		try {
			const api = new Api({ baseUrl: "http://example.test", token: "secret" });
			const stop = api.subscribe({ onEvent() {} }, 0);
			await Bun.sleep(0);
			stop();
			for (const name of ["compaction_started", "compaction_finished", "compaction_failed", "context_updated"]) expect(names).toContain(name);
		} finally { globalThis.EventSource = original; globalThis.fetch = originalFetch; }
	});
});

describe("ask_user questions", () => {
	const asked = { toolCallId: "c1", toolName: "ask_user", question: "Which one?", options: ["red", "blue"], allowFreeText: false };

	test("a question marks its tool call as waiting and keeps what was asked", async () => {
		const { chat } = setup();
		await chat.load();
		chat.apply(event("question_requested", { sessionId: "session", ...asked, requestedAt: 1 }));
		const run = chat.tools.c1!;
		expect(run.state).toBe("awaiting_input");
		expect(run.question?.question).toBe("Which one?");
		expect([...(run.question?.options ?? [])]).toEqual(["red", "blue"]);
		expect(run.question?.allowFreeText).toBe(false);
		expect(run.question?.permission).toBeUndefined();
	});

	test("a CLI's permission question keeps its mark (the card then offers only its own options)", async () => {
		const { chat } = setup();
		await chat.load();
		chat.apply(event("question_requested", { sessionId: "session", ...asked, permission: true, requestedAt: 1 }));
		expect(chat.tools.c1!.question?.permission).toBe(true);
	});

	test("answering lets the tool run on and drops the question", async () => {
		const { chat } = setup();
		await chat.load();
		chat.apply(event("question_requested", { sessionId: "session", ...asked, requestedAt: 1 }));
		chat.apply(event("question_resolved", { toolCallId: "c1", answered: true, source: "user" }));
		expect(chat.tools.c1?.state).toBe("running");
		expect(chat.tools.c1?.question).toBeUndefined();
	});

	test("a question still open on the server is restored after a reload", async () => {
		const q = { sessionId: "session", ...asked, requestedAt: 1 };
		const { chat } = setup({ questions: async () => [q, { ...q, sessionId: "other", toolCallId: "c2" }] });
		await chat.load();
		expect(chat.tools.c1?.question?.question).toBe("Which one?");
		expect(chat.tools.c2).toBeUndefined();
	});
});

describe("paged transcript", () => {
	const stored = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => ({ seq: from + i, role: "user", createdAt: 1, message: { role: "user", content: `m${from + i}`, timestamp: 1 } }));
	/** A server holding seq 0..999: the newest `n` below `before`, like the real `tail`. */
	const server = (calls: (number | undefined)[] = [], total = 1000) => async (_id: string, n: number, before?: number) => {
		calls.push(before);
		const end = before ?? total;
		return stored(Math.max(0, end - n), end);
	};
	const settle = () => new Promise((r) => setTimeout(r, 5));
	test("a cold open paints the latest part first, then restores the split reply without duplicating the tail", async () => {
		const calls: boolean[] = [];
		const older = Promise.withResolvers<unknown[]>();
		const { chat } = setup({ tailMessages: async (_id: string, n: number, before?: number, whole = true) => {
			calls.push(whole);
			if (before !== undefined) return older.promise;
			if (whole) return stored(0, 112);
			return stored(112 - n, 112).map(row => ({ ...row, message: { role: "assistant", content: [], timestamp: 1, stopReason: "stop" } }));
		} });
		await chat.load();
		expect(chat.historyStart).toBe(100);
		expect(chat.completeHead).toBe(true); // synchronous with ready, even when an unread chat was prefetched
		expect(chat.historyTail).toBe(111);
		await settle();
		expect(calls).toEqual([false, true]);
		expect(chat.completeHead).toBe(true);
		const offsets: number[] = [];
		const pending = chat.loadEarlier(() => offsets.push(chat.historyStart));
		older.resolve(stored(0, 100));
		await pending;
		expect(offsets).toEqual([100]);
		expect(chat.completeHead).toBe(false);
		expect(chat.items).toHaveLength(112);
		expect(chat.historyStart).toBe(0);
		await chat.load();
		expect(calls).toEqual([false, true, true]);
	});
	test("a failed split head releases unread restore, allows retry and ignores stale prefetch", async () => {
		let calls = 0;
		const { chat } = setup({ tailMessages: async (_id: string, n: number, before?: number) => {
			if (before === undefined) return stored(112 - n, 112).map(row => ({ ...row, message: { role: "assistant", content: [], timestamp: 1 } }));
			if (++calls === 1) throw Error("offline");
			return stored(0, 100);
		} });
		const opening = chat.load();
		chat.showLatestPrompt = true;
		await opening;
		expect(chat.completeHead).toBe(true);
		await chat.loadEarlier();
		await settle();
		expect(chat.earlierFailed).toBe(true);
		expect(chat.completeHead || chat.loadingEarlier).toBe(false);
		expect(calls).toBe(1);
		await chat.loadEarlier();
		expect(chat.historyStart).toBe(0);
	});
	test("opens on the newest page and loads earlier ones in front", async () => {
		const calls: (number | undefined)[] = [];
		const { chat } = setup({ tailMessages: server(calls) });
		await chat.load();
		expect(chat.items).toHaveLength(12);
		expect(chat.historyTail).toBe(999);
		expect(chat.hasEarlier).toBe(true);
		await chat.loadEarlier();
		expect(calls.slice(0, 2)).toEqual([undefined, 988]);
		expect(chat.items).toHaveLength(112);
		expect(chat.items[0]!.seq).toBe(888);
		expect(chat.historyTail).toBe(999);
		expect(chat.hasEarlier).toBe(true);
	});
	test("the next older page is fetched ahead, once, and used when the reader gets there", async () => {
		const calls: (number | undefined)[] = [];
		const { chat } = setup({ tailMessages: server(calls) });
		await chat.load();
		await settle();
		expect(calls).toEqual([undefined, 988]);
		await chat.loadEarlier();
		expect(calls.slice(0, 2)).toEqual([undefined, 988]); // no second request for the same page
		await settle();
		expect(calls).toEqual([undefined, 988, 888]); // and the page after it is already on its way
	});
	test("a page stretched back to a reply's prompt (more than asked) still offers what is before it", async () => {
		const { chat } = setup({ tailMessages: async (_id: string, _n: number, before?: number) => (before === undefined ? stored(900, 1000) : stored(800, 900)) });
		await chat.load();
		expect(chat.items).toHaveLength(100);
		expect(chat.hasEarlier).toBe(true);
		await chat.loadEarlier();
		expect(chat.items[0]!.seq).toBe(800);
		expect(chat.hasEarlier).toBe(true);
	});
	test("coming back to a scrolled-in transcript reloads everything that was loaded, not only the first page", async () => {
		const sizes: number[] = [];
		const ok = server();
		const { chat } = setup({ tailMessages: async (id: string, n: number, before?: number) => { if (before === undefined) sizes.push(n); return ok(id, n, before); } });
		await chat.load();
		await chat.loadEarlier();
		expect(chat.items).toHaveLength(112);
		await chat.load(); // the tab is shown again
		expect(sizes).toEqual([12, 124]);
		expect(chat.items[0]!.seq).toBe(876);
		expect(chat.hasEarlier).toBe(true);
	});
	test("a short conversation has nothing earlier", async () => {
		const { chat } = setup({ tailMessages: async () => stored(0, 5) });
		await chat.load();
		expect(chat.hasEarlier).toBe(false);
	});
	test("an old server that ignores tail and sends everything shows no earlier button", async () => {
		const { chat } = setup({ tailMessages: async () => stored(0, 1900) });
		await chat.load();
		expect(chat.items).toHaveLength(1900);
		expect(chat.hasEarlier).toBe(false);
	});
	test("a failed earlier fetch keeps the loaded messages and the button, and retries later", async () => {
		let fail = false;
		const ok = server();
		const { chat } = setup({ tailMessages: async (id: string, n: number, before?: number) => { if (fail && before !== undefined) throw new Error("offline"); return ok(id, n, before); } });
		fail = true;
		await chat.load();
		await settle();
		await chat.loadEarlier();
		expect(chat.items).toHaveLength(12);
		expect(chat.hasEarlier).toBe(true);
		expect(chat.loadingEarlier).toBe(false);
		fail = false;
		await chat.loadEarlier();
		expect(chat.items).toHaveLength(112);
	});
	test("a page the old connection never sent does not keep the new one from loading it", async () => {
		const ok = server();
		const { chat } = setup({ tailMessages: (id: string, n: number, before?: number) => before === undefined ? ok(id, n, before) : new Promise(() => {}) });
		await chat.load();
		void chat.loadEarlier();
		expect(chat.loadingEarlier).toBe(true);
		void chat.load(); // and a refresh that is still on its way
		void chat.loadEarlier();
		chat.rebind(setup({ tailMessages: ok }).api as unknown as Api);
		expect(chat.loadingEarlier).toBe(false);
		await chat.loadEarlier();
		expect(chat.items).toHaveLength(112);
	});
	test("the reader's position is measured when the page lands, not when the request left", async () => {
		let release!: () => void;
		const gate = new Promise<void>((r) => { release = r; });
		const ok = server();
		const { chat } = setup({ tailMessages: async (id: string, n: number, before?: number) => { if (before !== undefined) await gate; return ok(id, n, before); } });
		await chat.load();
		const order: string[] = [];
		const pending = chat.loadEarlier(() => order.push(`insert@${chat.items.length}`));
		order.push("scrolled meanwhile");
		release();
		await pending;
		expect(order).toEqual(["scrolled meanwhile", "insert@12"]);
		expect(chat.items).toHaveLength(112);
	});
});
