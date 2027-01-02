import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pair } from "../src/lib/layout";
import { composerWarmTimers } from "../src/lib/acp-warm";
import { compileModule } from "svelte/compiler";
import ts from "typescript";
import type { app as store } from "../src/lib/store.svelte";
import type { PipayaEvent, Session } from "../src/lib/types";

let app: typeof store;
let ApiError: typeof import("../src/lib/api").ApiError;
let dir: string;
const storage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
beforeAll(async () => {
	const tmp = resolve("../tmp");
	await mkdir(tmp, { recursive: true });
	dir = await mkdtemp(join(tmp, "first-prompt-"));
	const build = await Bun.build({ entrypoints: [resolve("src/lib/store.svelte.ts")], target: "bun", define: { "document.visibilityState": '"hidden"', "import.meta.env.VITE_PIPAYA_CHANNEL": '"stable"' }, plugins: [{ name: "runes", setup(builder) {
		builder.onLoad({ filter: /\.svelte\.ts$/ }, async ({ path }) => {
			const source = ts.transpileModule(await Bun.file(path).text(), { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext } }).outputText;
			const compiled = compileModule(source, { filename: path, generate: "client" }).js.code;
			// Use the same error constructor as the bundled store for instanceof checks.
			return { contents: compiled + (path.endsWith("store.svelte.ts") ? '\nexport { ApiError } from "./api";' : ""), loader: "js" };
		});
	} }] });
	if (!build.success) throw new Error(build.logs.join("\n"));
	const file = join(dir, "store.mjs");
	await Bun.write(file, build.outputs[0]!);
	const previous = [Object.getOwnPropertyDescriptor(globalThis, "localStorage"), Object.getOwnPropertyDescriptor(globalThis, "sessionStorage")];
	try {
		for (const key of ["localStorage", "sessionStorage"]) Object.defineProperty(globalThis, key, { configurable: true, value: storage });
		({ app, ApiError } = await import(file));
	} finally {
		for (const [i, key] of ["localStorage", "sessionStorage"].entries()) {
			if (previous[i]) Object.defineProperty(globalThis, key, previous[i]!); else Reflect.deleteProperty(globalThis, key);
		}
	}
}, 30_000);
afterAll(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

function gate<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>(r => { resolve = r; });
	return { promise, resolve };
}
const entry = (id: number) => ({ id, type: "note", extension: "bootstrap", data: id, createdAt: id });
const event = (type: string, data: unknown): PipayaEvent => ({ type, sessionId: "s", id: 0, ts: 10, data });
function setup() {
	const entries = gate<ReturnType<typeof entry>[]>(), snapshot = gate<void>(), loading = gate<void>();
	const calls: string[] = [];
	const s = { id: "s", provider: "p", model: "m" } as Session;
	const api = {
		createSession: async () => s,
		tailMessages: async () => [{ seq: 0, createdAt: 0, message: { role: "user", content: "bootstrap", timestamp: 0 } }],
		questions: async () => [],
		getSession: async () => { loading.resolve(); await snapshot.promise; return { status: { running: false, pendingToolCalls: [], pendingQuestions: 0 } }; },
		serverExtensionEntries: () => entries.promise,
		send: async (_id: string, text: string, mode: string) => { calls.push(`${mode}:${text}`); },
	};
	const link = { id: "test", api, data: { running: {}, compacting: {}, awaiting: {}, unread: {}, failed: {} } };
	const draftLoads = new Map();
	// Exercise the real send transaction, chat cache and snapshot/SSE reducer; no device storage or network.
	const ctx = Object.create(Object.getPrototypeOf(app));
	Object.defineProperties(ctx, Object.fromEntries(Object.entries({ conversation: null, restoreTarget: null, drawerDragging: false, zoomId: null, mountedPeek: null, draftLoads, link, api, serverId: link.id, sessions: [], chats: {}, activeId: null,
		launches: new Map(), ui: { chatPeek: null, prefill: null }, feedback: { pending: () => () => {} },
		groups: [], terminals: [], closedSessions: [], serverPrefs: {}, draft: s, workdir: ".", sendingMap: {}, session: (id: string) => ctx.sessions.find((row: Session) => row.id === id),
		scheduledUnsupported: {}, staleGroups: new Set(), nextConnection: () => null, saveLaunchPrefs: () => {}, launchPrefsOf: () => ({}), syncChatStatus: () => {},
		toast: () => {}, probeIfNetwork: () => {}, openSession: async (id: string) => { ctx.activeId = id; },
	}).map(([k, value]) => [k, { value, writable: true }])));
	return { ctx: ctx as typeof store, entries, snapshot, loading, calls, api, loadingChat: () => draftLoads.get(link), emit: (e: PipayaEvent) => ctx.handle(e) };
}

test("automatic CLI picks patch an empty chat in place and keep the account until history is known", async () => {
	for (const [ready, itemCount, expected] of [[true, 0, "*/small"], [false, 0, "c1/small"], [true, 1, "c1/small"]] as const) {
		const { ctx, api } = setup();
		const state = ctx as any;
		const provider = "acp-claude";
		const source = { id: "s", provider, model: "c1/big", runtime: "acp" };
		state.sessions.push(source);
		state.link.sessionById = new Map([["s", source]]);
		state.chats.s = { ready, items: Array.from({ length: itemCount }, () => ({ kind: "user" })) };
		state.configureQueues = new Map();
		Object.defineProperty(state, "nextConnections", { value: {}, writable: true });
		state.link.models = ["c1/big", "c1/small", "*/small"].map(id => ({ provider, id, acpAuto: id.startsWith("*"), configured: true }));
		const patches: string[] = [];
		Object.assign(api, { patchSession: async (_id: string, patch: { model: string }) => {
			patches.push(patch.model);
			return { ...source, model: "c1/small" };
		} });
		expect(await ctx.chooseChatModel({ provider, model: "*/small" }, "s")).toBe(true);
		expect(patches).toEqual([expected]);
		expect(state.nextConnections).toEqual({});
	}
});

test("ordinary chat opens from two reads, without waiting on optional records or dropping buffered questions", async () => {
	const { ctx, api, snapshot, loading, entries } = setup();
	const reads: string[] = [];
	const detail = api.getSession;
	Object.assign(api, {
		tailMessages: async () => { reads.push("tail"); return []; },
		getSession: async (_id: string, view: string) => {
			reads.push(view);
			await detail();
			return { status: { running: true, pendingToolCalls: [], pendingQuestions: 1 }, chat: {
				questions: [{ sessionId: "s", toolCallId: "old", question: "old?" }], hasEntries: false, hasCheckpoints: false,
			} };
		},
		questions: async () => { reads.push("questions"); return []; },
		sessionCheckpoints: async () => { reads.push("checkpoints"); return { turns: [] }; },
		serverExtensionEntries: () => { reads.push("entries"); return entries.promise; },
	});
	const opened = ctx.ensureChat("s");
	await loading.promise;
	const chat = ctx.chats.s!;
	chat.apply(event("question_requested", { toolCallId: "new", question: "new?" }));
	chat.apply(event("extension_entry", entry(2)));
	snapshot.resolve();
	await opened;
	expect(chat.ready).toBe(true);
	expect(reads).toEqual(["tail", "chat"]);
	expect(chat.tools.old?.question?.question).toBe("old?");
	expect(chat.tools.new?.question?.question).toBe("new?");
	expect(chat.items.map(i => i.key)).toEqual(["e2"]);
});

test("existing chat on a legacy server is usable before entries arrive; ties, live ids and pending sends survive the merge", async () => {
	const { ctx, api, snapshot, entries } = setup();
	api.questions = async () => { throw Error("zero pending questions"); };
	snapshot.resolve();
	await ctx.ensureChat("s");
	const chat = ctx.chats.s!;
	expect(chat.ready).toBe(true);
	chat.addEntry({ ...entry(2), data: "live" });
	chat.addOptimisticUser("queued", [], []);
	entries.resolve([entry(3), entry(2), { ...entry(1), createdAt: 2 }, entry(1)]);
	await Promise.resolve();
	expect(chat.items.map(i => i.kind === "entry" ? i.data : i.kind)).toEqual(["user", 1, "live", 3, "user"]);
	chat.apply(event("message_end", { seq: 1, message: { role: "user", content: "queued", timestamp: 10 } }));
	expect(chat.items.filter(i => i.kind === "user")).toHaveLength(2);
});

test("reload keeps append-only entries visible until deferred additions arrive, but respects a confirmed empty list", async () => {
	const { ctx, api, snapshot, entries } = setup();
	snapshot.resolve();
	entries.resolve([entry(1)]);
	await ctx.ensureChat("s");
	const chat = ctx.chats.s!;
	const next = gate<ReturnType<typeof entry>[]>();
	api.serverExtensionEntries = () => next.promise;
	const loaded = () => chat.items.filter(i => i.kind === "entry").map(i => i.id);
	expect(loaded()).toEqual([1]);
	await chat.load();
	expect(loaded()).toEqual([1]);
	chat.addEntry(entry(3));
	next.resolve([entry(1), entry(2), entry(3)]);
	await Promise.resolve();
	expect(loaded()).toEqual([1, 2, 3]);
	const detail = api.getSession;
	api.getSession = async () => ({ ...await detail(), chat: { questions: [], hasEntries: false, hasCheckpoints: false } });
	await chat.load();
	expect(loaded()).toEqual([]);
});

const bootstrap = {
	status: { running: false, pendingToolCalls: [], pendingQuestions: 0, compacting: false, queued: false, queueCursor: 5 },
	chat: { questions: [], hasEntries: false, hasCheckpoints: false }, usage: { turns: 0 },
};

test("fresh empty CLI: the create response is enough to send; no tail or detail request", async () => {
	const { ctx, calls, api } = setup();
	let checks = 0;
	Object.assign(ctx.link!, { watchCreation: () => (id: string) => { checks++; return id === "s"; } });
	Object.assign(api, {
		createSession: async (_input: unknown, launch: boolean, chat: boolean) => {
			expect([launch, chat]).toEqual([false, true]);
			return { id: "s", provider: "acp-codex", model: "codex-1", runtime: "acp", bootstrap };
		},
		tailMessages: () => { throw Error("unexpected tail"); }, getSession: () => { throw Error("unexpected detail"); },
	});
	expect(await ctx.send("go")).toBe(true);
	expect(checks).toBe(1);
	expect(calls).toEqual(["prompt:go"]);
	expect(ctx.session("s")).not.toHaveProperty("bootstrap");
	expect(ctx.chats.s?.ready).toBe(true);
	expect(ctx.chats.s?.items[0]).toMatchObject({ kind: "user", text: "go" });
});

for (const alreadyOpened of [false, true]) test(`new chat snapshot respects an existing transcript: ${alreadyOpened}`, async () => {
	const { ctx, api, snapshot } = setup();
	const choice = { provider: "acp-claude", model: "demo", thinkingLevel: "medium" as const };
	const s = { ...choice, id: "s", runtime: "acp" } as Session;
	Object.defineProperty(ctx, "links", { value: { test: ctx.link } });
	Object.assign(ctx.link!, { watchCreation: () => () => true, data: { sessions: ctx.sessions } });
	let reads = 0;
	const tail = api.tailMessages;
	api.tailMessages = async () => { reads++; return tail(); };
	snapshot.resolve();
	Object.assign(api, { createSession: async () => {
		if (alreadyOpened) {
			ctx.sessions.push(s);
			await ctx.ensureChat(s.id); // session_created arrived ahead of POST
		}
		return { ...s, bootstrap };
	} });
	Object.assign(ctx, { openSession: (id: string, fresh: boolean, _reveal: boolean, opts: Parameters<typeof ctx.openSession>[3]) =>
		ctx.ensureChat(id, fresh, opts?.created, opts?.bootstrap) });
	await ctx.startChat(choice);
	expect(ctx.chats.s?.ready).toBe(true);
	expect(ctx.sessions).toHaveLength(1);
	expect(ctx.sessions[0]).not.toHaveProperty("bootstrap");
	expect(reads).toBe(alreadyOpened ? 2 : 0);
	expect(ctx.chats.s?.items).toHaveLength(alreadyOpened ? 1 : 0);
});

test("an SSE race during POST restores normal snapshot checks before sending", async () => {
	const { ctx, calls, api, snapshot, loading } = setup();
	Object.assign(ctx.link!, { watchCreation: () => () => false });
	const session = await api.createSession();
	api.createSession = async () => ({ ...session, bootstrap });
	const sent = ctx.send("go");
	await loading.promise;
	expect(calls).toEqual([]);
	snapshot.resolve();
	expect(await sent).toBe(true);
	expect(ctx.chats.s?.items[0]).toMatchObject({ kind: "user", text: "bootstrap" });
});

test("a failed creation releases its stream guard", async () => {
	const { ctx, calls, api } = setup();
	const checks: (string | undefined)[] = [];
	Object.assign(ctx.link!, { watchCreation: () => (id?: string) => { checks.push(id); return true; } });
	api.createSession = async () => { throw Error("offline"); };
	expect(await ctx.send("hello")).toBe(false);
	expect(checks).toEqual([undefined]);
	expect(calls).toEqual([]);
});

test("a first POST waits for the transcript, not display-only records; late entries merge with bootstrap SSE", async () => {
	const { ctx, entries, snapshot, loading, calls, loadingChat, emit, api } = setup();
	api.questions = async () => { throw new Error("no pending questions: unnecessary read"); };
	const sending = ctx.send("hello");
	await loading.promise;
	expect(await ctx.send("duplicate")).toBe(false);
	expect(ctx.chats.s).toBeUndefined();
	const chat = loadingChat() as NonNullable<typeof ctx.chat>;
	emit(event("extension_entry", entry(2)));
	emit(event("tool_execution_start", { toolCallId: "bootstrap-tool" }));
	expect(calls).toEqual([]);
	snapshot.resolve();
	expect(await sending).toBe(true);
	expect(calls).toEqual(["prompt:hello"]);
	expect(chat.tools["bootstrap-tool"]?.state).toBe("running");
	chat.apply(event("message_end", { seq: 1, message: { role: "user", content: "hello" } }));
	entries.resolve([entry(1), entry(2)]);
	await Promise.resolve();
	expect(chat.items.map(item => item.kind === "entry" ? item.id : item.kind === "user" ? item.text : item.kind)).toEqual(["bootstrap", 1, 2, "hello"]);
});

for (const cause of ["cancel", "navigate", "delete", "folder", "replay reset"] as const) {
	test(`${cause} during bootstrap never posts or changes focus`, async () => {
		const { ctx, snapshot, loading, calls, loadingChat } = setup();
		const sending = ctx.send("keep this draft");
		await loading.promise;
		if (cause === "cancel") ctx.cancelSend(null);
		if (cause === "replay reset") (ctx as any).invalidateBootstrap(ctx.link);
		if (cause === "navigate") ctx.activeId = "other";
		if (cause === "delete") ctx.sessions.splice(0);
		if (cause === "folder") ctx.workdir = "another";
		snapshot.resolve();
		expect(await sending).toBe(false);
		expect(ctx.activeId).toBe(cause === "navigate" ? "other" : null);
		expect(ctx.chats.s).toBeUndefined();
		expect(loadingChat()).toBeUndefined();
		expect(calls).toEqual([]);
		expect(ctx.isSending(null)).toBe(false);
	});
}

test("failed POST removes only the optimistic user; retry uses the created session", async () => {
	const { ctx, snapshot, entries, api } = setup();
	const post = api.send;
	api.send = async () => { throw new Error("network"); };
	snapshot.resolve();
	expect(await ctx.send("retry me")).toBe(false);
	expect(ctx.activeId).toBe("s");
	expect(ctx.chat?.items.map(i => i.kind === "user" && i.text)).toEqual(["bootstrap"]);
	api.send = post;
	expect(await ctx.send("retry me")).toBe(true);
	entries.resolve([]);
	expect(ctx.chat?.items.map(i => i.kind === "user" && i.text)).toEqual(["bootstrap", "retry me"]);
});

test("failed required snapshot keeps the draft and never posts", async () => {
	const { ctx, calls, api } = setup();
	api.getSession = async () => ({ status: { running: false, pendingToolCalls: [], pendingQuestions: 1 } });
	api.questions = async () => { throw new Error("bootstrap failed"); };
	expect(await ctx.send("keep draft")).toBe(false);
	expect(ctx.activeId).toBeNull();
	expect(ctx.isSending(null)).toBe(false);
	expect(calls).toEqual([]);
});

test("entries from a superseded bootstrap cannot modify a newer snapshot", async () => {
	const { ctx, snapshot, entries, api } = setup();
	snapshot.resolve();
	expect(await ctx.send("hello")).toBe(true);
	api.serverExtensionEntries = async () => [entry(3)];
	await ctx.chat!.load();
	entries.resolve([entry(1)]);
	await Promise.resolve();
	expect(ctx.chat!.items.filter(i => i.kind === "entry").map(i => i.id)).toEqual([3]);
});

test("hover before create returns or during bootstrap does not steal the draft transcript", async () => {
	const { ctx, api, loading, snapshot, calls } = setup();
	const created = gate<Session>();
	const s = await api.createSession();
	api.createSession = () => created.promise;
	const send = ctx.send("first");
	ctx.sessions.push(s); // session_created SSE exposes the row before the HTTP result
	ctx.prefetchChat("test", s.id);
	expect(ctx.chats.s).toBeUndefined();
	created.resolve(s);
	await loading.promise;
	ctx.prefetchChat("test", s.id);
	expect(ctx.chats.s).toBeUndefined();
	snapshot.resolve();
	expect(await send).toBe(true);
	expect(calls).toEqual(["prompt:first"]);
});

test("late future-dated entry keeps delta and message_end on the same assistant", async () => {
	const { ctx, entries, snapshot } = setup();
	snapshot.resolve();
	await ctx.send("first");
	const chat = ctx.chat!;
	chat.apply(event("message_start", { message: { role: "assistant" } }));
	const key = chat.items.at(-1)?.key;
	entries.resolve([{ ...entry(2), createdAt: Date.now() + 60_000 }]);
	await Promise.resolve();
	chat.apply(event("message_update", { event: { type: "text_delta", contentIndex: 0, delta: "ok" } }));
	expect(chat.lastAssistant?.key).toBe(key);
	expect(chat.lastAssistant?.blocks.map(b => b.type === "text" && b.text)).toEqual(["ok"]);
	chat.apply(event("message_end", { seq: 2, message: { role: "assistant", timestamp: 12, content: [{ type: "text", text: "ok" }], stopReason: "stop" } }));
	expect(chat.items.filter(i => i.kind === "assistant")).toHaveLength(1);
	expect(chat.lastAssistant?.key).toBe(key);
	expect(chat.lastAssistant?.seq).toBe(2);
	expect(chat.lastAssistant?.streaming).toBe(false);
	expect(chat.items.some(i => i.kind === "entry" && i.id === 2)).toBe(true);
});

for (const action of ["dispose", "reload"]) {
	test(`${action} aborts the deferred entries read`, async () => {
		const { ctx, api, snapshot, entries } = setup();
		const scopes: AbortSignal[] = [];
		Object.assign(api, { scoped: (signal: AbortSignal) => { scopes.push(signal); return api; } });
		snapshot.resolve();
		await ctx.send("first");
		const pending = scopes.at(-1)!;
		expect(pending.aborted).toBe(false);
		if (action === "dispose") ctx.chat!.dispose();
		else {
			api.serverExtensionEntries = async () => [];
			await ctx.chat!.load();
		}
		expect(pending.aborted).toBe(true);
		entries.resolve([]);
	});
}

for (const mode of ["manual", "automatic"]) {
	test(`${mode} retry replaces the failed seq even after a delayed entry takes the tail`, async () => {
		const { ctx, entries, snapshot } = setup();
		snapshot.resolve();
		await ctx.send("hello");
		const chat = ctx.chat!;
		const end = (text: string, stopReason: string) => event("message_end", { seq: 2, message: {
			role: "assistant", timestamp: 100, content: [{ type: "text", text }], stopReason,
		} });
		chat.apply(end("failed", "error"));
		entries.resolve([{ ...entry(1), createdAt: Date.now() + 60_000 }]);
		await Promise.resolve();
		expect(chat.items.at(-1)?.kind).toBe("entry");
		if (mode === "manual") {
			chat.apply(event("run_finished", { status: "error", error: "failure" }));
			expect(chat.items.some(i => i.kind === "notice")).toBe(false);
			chat.apply(event("run_started", { mode: "retry", droppedSeq: 2 }));
		} else chat.apply(event("run_retrying", { attempt: 1, maxRetries: 3, delayMs: 10, restart: true }));
		chat.apply(end("replacement", "stop"));
		expect(chat.items.filter(i => i.kind === "assistant")).toHaveLength(1);
		expect(chat.lastAssistant?.seq).toBe(2);
		expect(chat.lastAssistant?.stopReason).toBe("stop");
		expect(chat.lastAssistant?.blocks.map(b => b.type === "text" && b.text)).toEqual(["replacement"]);
		expect(chat.items.filter(i => i.kind === "entry").map(i => i.id)).toEqual([1]);
	});
}

test("continue with another model after a spent limit only prepares the composer: no request goes out until the person sends", () => {
	const calls: string[] = [];
	const ctx = Object.create(Object.getPrototypeOf(app));
	const source = { id: "c", provider: "acp-agy", model: "agy-1/gemini" } as Session;
	const models = [{ provider: "acp-agy", id: "agy-1/gemini", agentFamily: "acp:agy-1" }, { provider: "cliproxy", id: "sol", agentFamily: "pi" }];
	const link = { id: "test", models, fallbackModel: { model: { provider: "cliproxy", model: "sol", thinkingLevel: "high" } }, api: new Proxy({}, { get: (_t, k) => () => { calls.push(`api.${String(k)}`); } }) };
	const ui = { insertText: null as null | { paneId: string; text: string }, modelPickerTick: 0 };
	Object.defineProperties(ctx, Object.fromEntries(Object.entries({
		link, serverId: "test", ui, sendingMap: {}, chats: { c: { items: [1, 2, 3] } }, continueDrafted: new Set<string>(),
		session: (id: string) => (id === "c" ? source : undefined),
		chooseChatModel: async (patch: object, id: string) => { calls.push(`next ${id} ${JSON.stringify(patch)}`); return true; },
		send: async () => { calls.push("send"); return true; },
	}).map(([k, value]) => [k, { value, writable: true }])));
	const c = ctx as typeof store;
	// a fallback of another agent: it becomes the chat's next connection, and a draft waits in the composer
	expect(c.prepareContinueElsewhere("c")).toBe("fallback");
	expect(calls).toEqual([`next c ${JSON.stringify({ provider: "cliproxy", model: "sol", thinkingLevel: "high" })}`]);
	expect(ui.insertText?.paneId).toBe("c");
	// pressing again does not draft twice
	ui.insertText = null;
	c.prepareContinueElsewhere("c");
	expect(ui.insertText).toBeNull();
	// no usable fallback (same agent): the picker opens instead; a turn that ran tools asks to check the state first
	link.fallbackModel = { model: { provider: "acp-agy", model: "agy-1/gemini", thinkingLevel: "high" } };
	ctx.chats.c.items.push(4);
	expect(c.prepareContinueElsewhere("c", true)).toBe("picker");
	expect(ui.modelPickerTick).toBe(1);
	expect(ui.insertText!.text).toMatch(/check the current state first|현재 상태를 먼저 확인/);
	// nothing was sent and the server was never called
	expect(calls.filter((x) => x === "send" || x.startsWith("api."))).toEqual([]);
});

test("opening the launch menu and typing share one CLI hint, not a chat or a prompt", async () => {
	const { ctx, calls } = setup();
	const choice = { provider: "acp-claude", model: "claude1" };
	const hints: string[][] = [];
	const link = { id: "test", loaded: true, online: true, loadingLaunchProfiles: true, serverDefault: choice,
		models: [{ provider: choice.provider, id: choice.model, configured: true }],
		launchChoices: [{ ref: { provider: choice.provider, profile: choice.model }, cli: true }],
		api: { prepareAcp: async (...args: string[]) => { hints.push(args); throw new Error("old server"); } },
	};
	Object.defineProperty(ctx, "links", { value: { test: link } });
	ctx.prepareChat("test", ".", "draft"); // initially an API draft
	link.online = false;
	ctx.prepareChat("test", ".");
	expect(hints).toEqual([]);
	link.online = true;
	ctx.prepareChat("test", ".", "menu");
	expect(hints).toEqual([[choice.provider, choice.model, "."]]);
	ctx.prepareChat("test", ".");
	Object.assign(ctx.draft, choice);
	ctx.prepareChat("test", ".", "draft");
	ctx.prepareChat("test", "other", "draft");
	expect(hints).toEqual([[choice.provider, choice.model, "."], [choice.provider, choice.model, "other"]]);
	expect(calls).toEqual([]);
	expect(ctx.sessions).toEqual([]);
});

test("a declined standby gets one early retry, not a hot loop on a full pool", async () => {
	const { ctx } = setup();
	Object.assign(ctx.draft, { provider: "acp-agy", model: "agy1" });
	let now = 0, calls = 0;
	const clock = spyOn(Date, "now").mockImplementation(() => now);
	const api = { prepareAcp: async () => ({ warm: ++calls > 2 }) };
	Object.defineProperty(ctx, "links", { value: { test: { loaded: true, online: true, api } } });
	try {
		for (const [at, expected] of [[0, 1], [1999, 1], [2000, 2], [4000, 2], [11999, 2], [12000, 3], [14000, 3]] as const) {
			now = at;
			ctx.prepareChat("test", ".", "draft");
			await Promise.resolve();
			expect(calls).toBe(expected);
		}
	} finally { clock.mockRestore(); }
});

test("a paused CLI draft recovers a refused start and renews before expiry without polling forever", async () => {
	for (const provider of ["acp-agy", "acp-claude", "acp-codex"]) {
		const { ctx } = setup();
		Object.assign(ctx.draft, { provider, model: "one" });
		let now = 0;
		const calls: number[] = [];
		const clock = spyOn(Date, "now").mockImplementation(() => now);
		const api = { prepareAcp: async () => ({ warm: calls.push(now) > 1 }) };
		Object.defineProperty(ctx, "links", { value: { test: { loaded: true, online: true, api } } });
		const pending = new Set<number>();
		const schedule = (ms: number) => { pending.add(ms); return () => { pending.delete(ms); }; };
		const prepare = () => ctx.prepareChat("test", ".", "draft");
		try {
			const leave = composerWarmTimers(prepare, false, schedule);
			expect(pending.size).toBe(1);
			leave();
			expect(pending.size).toBe(0);
			prepare(); // paste, then no more input
			await Promise.resolve();
			const cancel = composerWarmTimers(prepare, true, schedule);
			for (const ms of pending) { now = ms; prepare(); await Promise.resolve(); }
			expect(calls).toEqual([0, 2100, 12500, 23000]);
			cancel();
			expect(pending.size).toBe(0);
		} finally { clock.mockRestore(); }
	}
});

test("slow create replies keep the new row without stealing focus from later navigation or a newer launch", async () => {
	for (const navigate of [false, true]) {
		const { ctx, api } = setup();
		Object.defineProperty(ctx, "links", { value: { test: ctx.link } });
		Object.assign(ctx.link!.data, { sessions: ctx.sessions });
		const slow = gate<Session>();
		const choice = { provider: "p", model: "m", thinkingLevel: "medium" as const };
		api.createSession = () => slow.promise;
		const first = ctx.startChat(choice);
		if (navigate) ctx.activeId = "other";
		else {
			api.createSession = async () => ({ ...choice, id: "other" } as Session);
			await ctx.startChat(choice, { cwd: "different" });
		}
		const row = { ...choice, id: "slow" } as Session;
		ctx.sessions.push(row); // SSE landed before the HTTP reply
		slow.resolve(row);
		await first;
		expect(ctx.activeId).toBe("other");
		expect(ctx.sessions.filter(s => s.id === row.id)).toHaveLength(1);
	}
});

test("restoration starts before the editor handoff, but a stale handoff never starts settings sync", async () => {
	for (const switchServer of [false, true]) {
		const { ctx } = setup();
		const state = ctx as any;
		const handoff = gate<void>();
		const calls: string[] = [];
		Object.assign(state, {
			attachToken: 0, idleExtensions: { settled: handoff.promise }, activeId: "old",
			refreshServerExtensions: () => {}, syncLocales: () => {}, ensureDraftModel: () => {},
			shows: () => true, openSession: async (id: string) => { calls.push(id); },
			startSettingsSync: () => { calls.push("settings"); state.attachToken++; },
		});
		const attaching = state.attach(ctx.link);
		expect(calls).toEqual(["old"]);
		if (switchServer) state.serverId = "elsewhere";
		handoff.resolve();
		await attaching;
		expect(calls).toEqual(switchServer ? ["old"] : ["old", "settings"]);
	}
});

test("a queued launch posts before the settings handoff and never restores the old conversation over it", async () => {
	const { ctx, api } = setup();
	const handoff = gate<void>();
	const calls: string[] = [];
	const link = ctx.link!;
	Object.assign(link, { data: { sessions: [] }, loaded: true, online: true,
		models: [{ provider: "p", id: "m", configured: true }], launchChoices: [{ ref: { provider: "p" }, cli: false }],
	});
	const state = ctx as any;
	Object.defineProperty(state, "links", { value: { test: link } });
	Object.assign(state, {
		attachToken: 0, idleExtensions: { settled: handoff.promise },
		pendingChat: { cwd: "project" }, activeId: "old", refreshServerExtensions: () => {}, syncLocales: () => {},
		ensureDraftModel: () => {}, startSettingsSync: () => { calls.push("settings"); state.attachToken++; },
		shows: () => true, openSession: async (id: string) => { calls.push(id); state.activeId = id; },
	});
	api.createSession = async ({ cwd }: { cwd?: string } = {}) => { calls.push(`create:${cwd}`); return { id: "new", provider: "p", model: "m" } as Session; };
	const attaching = state.attach(link);
	expect(calls).toEqual(["create:project"]);
	expect(state.pendingChat).toBeNull();
	await Bun.sleep(0);
	expect(ctx.activeId).toBe("new");
	handoff.resolve();
	await attaching;
	expect(calls).toEqual(["create:project", "new", "settings"]);
});

test("a new chat starts during a profile refresh if the selected CLI account is already available", async () => {
	const { ctx, api } = setup();
	const choice = { provider: "acp-agy", model: "agy1" };
	const calls: string[] = [];
	Object.assign(ctx.link!, {
		online: true, loaded: true, serverDefault: choice, loadingLaunchProfiles: true, waitForLaunchProfiles: async () => { calls.push("wait"); },
		models: [{ provider: choice.provider, id: choice.model, configured: true }],
		launchChoices: [{ ref: { provider: choice.provider, profile: choice.model }, cli: true }],
		data: { sessions: [] },
	});
	Object.defineProperty(ctx, "links", { value: { test: ctx.link } });
	Object.assign(api, { prepareAcp: async () => { calls.push("hint"); } });
	ctx.prepareChat("test", ".", "menu");
	api.createSession = async () => { calls.push("create"); return { id: "s", ...choice, runtime: "acp" } as Session; };
	await ctx.startChat();
	expect(calls).toEqual(["hint", "create"]);
	expect(ctx.activeId).toBe("s");
	Object.assign(ctx.link!, { launchProfilesInvalidated: true });
	ctx.prepareChat("test", ".", "menu");
	await ctx.startChat();
	expect(calls).toEqual(["hint", "create", "wait", "create"]);
});

test("a pending folder switch cannot send to or retire the source after navigation, failure or a concurrent edit", async () => {
	for (const cause of ["navigation", "failure", "edit", "folder-history", "settings-history", "nested", "empty"] as const) {
		const { ctx, api, calls } = setup();
		const state = ctx as any;
		const link = ctx.link!;
		const closed: string[] = [];
		Object.assign(link.data, { sessions: ctx.sessions, groups: [] });
		const old = { id: "old", cwd: "/work", model: "m", provider: "p", thinkingLevel: "medium" } as Session;
		ctx.sessions.push(old);
		ctx.activeId = old.id;
		const before = { ready: true, items: [] as string[], settingsChanges: [] as number[], workdirChanges: [] as number[] };
		Object.assign(ctx.chats, { old: before });
		const child = { ...old, id: "child", listedUnder: "old" };
		const tabs = cause === "nested" ? [{ kind: "session", id: child.id, session: child, under: old.id }] : [];
		for (const [key, value] of Object.entries({ links: { test: link }, schedules: { of: () => ({ count: 0 }) },
			rawDirsByServer: { test: [{ path: old.cwd, tabs: [{ kind: "session", id: old.id, session: old }, ...tabs] }] },
			effectiveOf: () => old, closeHoldFor: () => null, fail: () => {}, close: (id: string) => closed.push(id),
			openSession: async (id: string) => { state.activeId = id; state.chats[id] = { ready: true }; },
		})) Object.defineProperty(ctx, key, { value });
		const slow = gate<Session>();
		api.createSession = async () => { await slow.promise; if (cause === "failure") throw new Error("failed"); return slow.promise; };
		const start = ctx.startChat.bind(ctx);
		let pending: Promise<void> | undefined;
		state.startChat = (...args: Parameters<typeof start>) => pending = start(...args);
		expect(ctx.changeWorkdir("project")).toBe(true);
		expect(ctx.workdir).toBe(".");
		expect(await ctx.send("no wrong folder")).toBe(false);
		expect(calls).toEqual([]);
		if (cause === "navigation") ctx.activeId = "elsewhere";
		if (cause === "edit") before.items.push("new message");
		if (cause === "folder-history") before.workdirChanges.push(1);
		if (cause === "settings-history") before.settingsChanges.push(1);
		slow.resolve({ ...old, id: "new", cwd: "/work/project" });
		await pending;
		expect(closed).toEqual(cause === "empty" ? ["old"] : []);
		expect(ctx.activeId).toBe(cause === "navigation" ? "elsewhere" : cause === "failure" ? "old" : "new");
	}
});

test("a queue snapshot includes earlier swaps but not later events, even when SSE is buffered", async () => {
	const { ctx, api, loading, snapshot } = setup();
	const mode = "follow_up" as const;
	const swap = { ...event("queue_changed", { mode, text: "one", swap: "two" }), id: 12 };
	const get = api.getSession;
	api.getSession = async () => {
		const { status } = await get();
		return { status: { ...status, running: true, queueCursor: 12, queuedMessages: [{ mode, text: "two" }, { mode, text: "one" }] } };
	};
	const opening = ctx.ensureChat("s");
	await loading.promise;
	const chat = ctx.chats.s!;
	chat.apply(swap);
	chat.apply({ ...event("message_queued", { mode, text: "three" }), id: 13 });
	snapshot.resolve();
	await opening;
	const order = () => chat.queued.map(q => q.text);
	expect(order()).toEqual(["two", "one", "three"]);
	chat.apply(swap);
	expect(order()).toEqual(["two", "one", "three"]);
	const stale = chat.catchUp();
	chat.apply({ ...swap, id: 14 });
	await stale;
	expect(order()).toEqual(["one", "two", "three"]);
});

test("a slow pane restore cannot steal focus after navigating to another chat or server", async () => {
	for (const undo of [false, true]) for (const navigation of ["none", "chat", "server"]) {
		const { ctx, api } = setup();
		const state = ctx as any;
		const entry = { server: "test", session: "s", placement: { group: "g", closedAt: 5 } };
		const restoring = gate<void>(), finish = gate<null>();
		const focus: string[] = [];
		const link = ctx.link!;
		Object.assign(link.data, { sessions: [], closedSessions: [], groups: [] });
		Object.defineProperty(link, "sessionById", { get: () => new Map(link.data.sessions.map(s => [s.id, s])) });
		Object.defineProperty(state, "links", { value: { test: link } });
		Object.assign(state, {
			activeId: "original", reopenQueue: Promise.resolve(),
			closedHistory: { get: () => entry, pop: () => entry, remove: () => {} },
			layoutSaveBusy: new Set(), pendingPaneRestores: new Set(), focusRestored: (_: unknown, id: string) => focus.push(id),
		});
		Object.assign(api, { patchSession: async () => ({ id: "s" }), restoreGroupPane: () => { restoring.resolve(); return finish.promise; } });
		const task = undo ? ctx.reopenLastClosed() : ctx.restoreClosed("test", "s", true);
		await restoring.promise;
		if (navigation === "chat") ctx.activeId = "other";
		if (navigation === "server") ctx.serverId = "other";
		finish.resolve(null);
		await task;
		expect(link.data.sessions.map(s => s.id)).toEqual(["s"]);
		expect(focus).toEqual(navigation === "none" ? ["s"] : []);
	}
});

test("background transcript sync never reads a completion or failure, even for the previously selected pane", () => {
	const { ctx } = setup(); // this store runs with document.visibilityState === 'hidden'
	Object.assign(ctx, { chatUsed: new Map(), lastVisible: new Set(["a", "b"]), chats: { a: {}, b: {} } });
	ctx.unread.a = true;
	ctx.failed.b = true;
	for (const id of ["a", "b"]) {
		ctx.activeId = id;
		ctx.syncChats(["a", "b"]);
		ctx.markSeen();
	}
	expect(ctx.unread).toEqual({ a: true });
	expect(ctx.failed).toEqual({ b: true });
});

test("transcript eviction preserves held and returned input until it is consumed", async () => {
	const { ctx, snapshot } = setup();
	snapshot.resolve();
	await ctx.ensureChat("s");
	const chat = ctx.chats.s!;
	Object.assign(ctx, { chatUsed: new Map(), lastVisible: new Set() });
	for (let i = 0; i < 9; i++) {
		const id = `newer-${i}`;
		ctx.chats[id] = { dispose: () => {} } as typeof chat;
		(ctx as any).chatUsed.set(id, i + 1);
	}
	chat.held.push({ text: "unsent", images: [], files: [] });
	expect((ctx as any).keepLocalInput(ctx.chats).s === chat).toBe(true);
	ctx.syncChats([]);
	expect(ctx.chats.s === chat).toBe(true);
	chat.restoreHeld();
	ctx.syncChats([]);
	expect(ctx.chats.s === chat).toBe(true);
	chat.restored.splice(0);
	ctx.syncChats([]);
	expect(ctx.chats.s).toBeUndefined();
});

test("a parked transcript with local input reloads missed turns even when another tab opens", async () => {
	const { ctx, api, snapshot } = setup();
	snapshot.resolve();
	await ctx.ensureChat("s");
	const chat = ctx.chats.s!;
	chat.restored.push({ text: "draft", images: [], files: [] });
	api.tailMessages = async () => [{ seq: 1, createdAt: 1, message: { role: "user", content: "missed", timestamp: 1 } }];
	const state = ctx as any;
	Object.defineProperty(state, "visibleIds", { value: ["other"] });
	Object.assign(state, {
		attachToken: 0, activeId: "other", shows: () => true, refreshServerExtensions: () => {},
		syncLocales: () => {}, ensureDraftModel: () => {}, attachSettings: async () => { state.attachToken++; },
	});
	await state.attach(ctx.link);
	await Bun.sleep(0);
	expect(ctx.chats.s === chat).toBe(true);
	expect(chat.items.at(-1)).toMatchObject({ kind: "user", text: "missed" });
	expect(chat.restored.map(m => m.text)).toEqual(["draft"]);
});

test("a compaction flush never sends the rest of a batch to another server's same-named chat", async () => {
	const { ctx, snapshot } = setup();
	snapshot.resolve();
	await ctx.ensureChat("s");
	const chat = ctx.chats.s!;
	for (const text of ["one", "two"]) chat.held.push({ text, images: [], files: [] });
	const sent: string[] = [];
	Object.assign(ctx, {
		send: async (text: string) => { sent.push(text); ctx.chats = { s: {} as typeof chat }; return true; },
		queue: async (text: string) => { sent.push(text); return true; },
	});
	await (ctx as any).flushHeld(chat);
	expect(sent).toEqual(["one"]);
	expect(chat.restored.map(m => m.text)).toEqual(["two"]);
});

function launching() {
	const { ctx, api } = setup();
	const link = ctx.link!;
	Object.defineProperty(ctx, "links", { value: { test: link } });
	Object.assign(link, { workspace: { root: "/work" }, loaded: true, online: true,
		models: [{ provider: "p", id: "m", configured: true }], launchChoices: [{ ref: { provider: "p" }, cli: false }],
	});
	Object.assign(link.data, { sessions: ctx.sessions, groups: ctx.groups, terminals: ctx.terminals });
	const source = { id: "source", cwd: "/work", provider: "p", model: "m", thinkingLevel: "medium" } as Session;
	ctx.sessions.push(source);
	ctx.activeId = source.id;
	const made = { ...source, id: "made" };
	const opened: string[] = [];
	Object.assign(ctx, { openSession: async (id: string) => { opened.push(id); ctx.activeId = id; }, fail: () => {} });
	return { ctx, link, api, made, opened };
}

test("fork confirmation preserves the selected turn, rejects stale clicks and only applies once", () => {
	const { ctx } = launching();
	const posts: (number | undefined)[] = [];
	Object.assign(ctx, { fork: (_: string, seq?: number) => posts.push(seq) });
	ctx.requestFork("source", 0);
	const first = ctx.ui.forkConfirm!;
	ctx.requestFork("source", 3);
	expect(ctx.ui.forkConfirm).toBe(first);
	expect(posts).toEqual([]);
	first.apply();
	first.apply();
	expect(posts).toEqual([0]);
	ctx.requestFork("source");
	const canceled = ctx.ui.forkConfirm!;
	ctx.ui.forkConfirm = null;
	canceled.apply();
	ctx.requestFork("source", 2);
	ctx.sessions.length = 0;
	ctx.ui.forkConfirm!.apply();
	expect(ctx.ui.forkConfirm).toBeNull();
	expect(posts).toEqual([0]);
});

test("rewriting the first message waits for confirmation before opening a draft", () => {
	const { ctx } = launching();
	let drafts = 0;
	Object.assign(ctx, { newChat: () => drafts++ });
	ctx.requestFork("source", 0, "original");
	expect(ctx.ui.forkConfirm?.rewrite).toBe(true);
	expect(ctx.ui.forkConfirm?.canDelete).toBe(false);
	expect(drafts).toBe(0);
	expect(ctx.prefill).toBeNull();
	ctx.ui.forkConfirm!.apply();
	expect(drafts).toBe(1);
	expect(ctx.prefill).toBe("original");
});

test("only explicit deletion after opening a complete branch submits a guarded request", async () => {
	for (const scenario of ["keep", "delete", "rewrite", "legacy", "changed", "rewound", "failed", "load-error", "away", "conflict"]) {
		const { ctx, api, made } = launching();
		const sequence: string[] = [];
		const edits = scenario === "rewrite";
		const source = { historyTail: 3, historyEdits: 0, ready: true, queued: [] };
		Object.assign(ctx.chats, { source });
		Object.assign(api, {
			getSession: async () => ({ forkSource: scenario === "legacy" ? undefined : { tail: 3, revision: 9 } }),
			forkSession: async (_: string, seq: number) => {
				sequence.push(`fork:${seq}`);
				if (scenario === "failed") throw Error("offline");
				if (scenario === "away") ctx.activeId = "other";
				return { ...made, parentId: "source" };
			},
			deleteForkSource: async (...args: unknown[]) => {
				sequence.push(args.join(":"));
				if (scenario === "conflict") throw new ApiError(409, "conflict", "changed");
			},
		});
		Object.assign(ctx, { openSession: async (id: string) => {
			ctx.activeId = id;
			sequence.push(`open:${id}`);
			if (scenario === "changed") source.historyTail++;
			Object.assign(ctx.chats, { made: { ready: scenario !== "load-error", historyTail: 1 } });
		} });
		ctx.requestFork("source", edits ? 2 : 1, edits ? "rewrite" : undefined);
		expect(ctx.ui.forkConfirm?.canDelete).toBe(false);
		await Promise.resolve();
		expect(ctx.ui.forkConfirm?.canDelete).toBe(scenario !== "legacy");
		if (scenario === "rewound") source.historyEdits++;
		if (scenario === "keep") ctx.ui.forkConfirm!.apply();
		else ctx.ui.forkConfirm!.apply(true);
		await Bun.sleep(0);
		const expected = ["fork:1"];
		if (!["failed", "away"].includes(scenario)) expected.push("open:made");
		if (["delete", "rewrite", "conflict"].includes(scenario)) expected.push("source:made:1:9");
		expect(sequence).toEqual(expected);
		if (edits) expect(ctx.prefill).toBe("rewrite");
	}
});

test("repeated fork, rewrite and shortcut triggers share the source guard through opening, then release it", async () => {
	const { ctx, api, made, opened } = launching();
	const reply = gate<Session>(), save = gate<boolean>();
	const posts: (number | undefined)[] = [];
	Object.assign(api, { forkSession: (_: string, seq?: number) => { posts.push(seq); return reply.promise; } });
	ctx.groups.push({ id: "g", name: "group", layout: pair("source", "other") } as typeof ctx.groups[number]);
	Object.assign(ctx, { saveLayout: () => save.promise, refreshGroups: () => {} });
	const first = ctx.branchEdit("source", 1, "original");
	expect(ctx.forkState("source", 1, true)).toBe("pending");
	expect(ctx.forkState("source", 0)).toBe("blocked");
	expect(ctx.forkState("other", 1)).toBeUndefined();
	await ctx.branchEdit("source", 1, "duplicate");
	await ctx.fork("source");
	ctx.sessions.push(made); // the creation event beat the response
	reply.resolve(made);
	await Bun.sleep(0);
	expect(opened).toEqual(["made"]); // no layout round trip before reading the transcript
	expect(ctx.prefill).toBe("original");
	await ctx.fork("source", 0);
	save.resolve(true);
	await first;
	expect(posts).toEqual([0]);
	expect(opened).toEqual(["made"]);
	expect(ctx.sessions.filter(x => x.id === made.id)).toHaveLength(1);
	expect(ctx.forkState("source", 1, true)).toBeUndefined();
});

test("a failed fork unlocks immediately; navigation during retry keeps the new row without stealing focus or input", async () => {
	const { ctx, api, made, opened } = launching();
	const reply = gate<Session>();
	Object.assign(api, { forkSession: async () => { throw Error("offline"); } });
	expect(await ctx.fork("source", 0)).toBe(false);
	expect(ctx.forkState("source", 0)).toBeUndefined();
	Object.assign(api, { forkSession: () => reply.promise });
	const pending = ctx.branchEdit("source", 1, "rewrite");
	ctx.activeId = "elsewhere";
	reply.resolve(made);
	await pending;
	expect(ctx.sessions[0]?.id).toBe(made.id);
	expect(opened).toEqual([]);
	expect(ctx.prefill).toBeNull();
});

test("new chat in the same folder coalesces the menu and shortcut even during profile resolution", async () => {
	const { ctx, api, link, made, opened } = launching();
	const profiles = gate<void>(), reply = gate<Session>();
	let waits = 0, posts = 0;
	Object.assign(link, { loadingLaunchProfiles: true, launchChoices: [], waitForLaunchProfiles: () => { waits++; return profiles.promise; } });
	api.createSession = () => { posts++; return reply.promise; };
	const first = ctx.newChatInPane();
	await ctx.startChat();
	expect(waits).toBe(1);
	Object.assign(link, { loadingLaunchProfiles: false, launchChoices: [{ ref: { provider: "p" }, cli: false }] });
	profiles.resolve();
	await Bun.sleep(0);
	await ctx.newChatInPane();
	expect(posts).toBe(1);
	reply.resolve(made);
	await first;
	expect(opened).toEqual(["made"]);
	await ctx.startChat();
	expect(posts).toBe(2);
});

test("creating a chat or terminal during cold restore keeps focus and a failure releases the blank pane", async () => {
	for (const kind of ["chat", "terminal", "failed"] as const) {
		const { ctx, link, api, made, opened } = launching();
		const state = ctx as any;
		const reply = gate<Session>();
		Object.assign(state, {
			activeId: null, restoreTarget: "source", attachToken: 0, shows: () => true,
			refreshServerExtensions: () => {}, syncLocales: () => {}, ensureDraftModel: () => {},
			attachSettings: async () => { state.attachToken++; },
		});
		const create = async () => {
			const row = await reply.promise;
			if (kind === "failed") throw new Error("failed");
			return row;
		};
		Object.assign(api, { createSession: create, createTerminal: create });
		const creating = kind === "terminal" ? ctx.openTerminal() : ctx.newChatInPane();
		await state.attach(link);
		expect(opened).toEqual([]);
		expect(ctx.restoringPane).toBe(true);
		reply.resolve(made);
		await creating;
		expect(opened).toEqual(kind === "failed" ? [] : [made.id]);
		expect(ctx.restoringPane).toBe(false);
	}
});

test("rapid interactive pane and terminal launches issue one create and respect later navigation", async () => {
	for (const kind of ["split", "terminal", "terminalSplit"] as const) {
		const { ctx, api, made, opened } = launching();
		const reply = gate<Session>();
		const calls: string[] = [];
		const create = () => { calls.push("create"); return reply.promise; };
		Object.assign(api, { createSession: create, createTerminal: create });
		Object.assign(ctx, { dropSession: () => { calls.push("layout"); } });
		const trigger = () => kind === "split" ? ctx.splitActive("right") : kind === "terminal" ? ctx.openTerminal(".") : ctx.splitTerminal();
		const first = trigger();
		await trigger();
		ctx.activeId = "elsewhere";
		reply.resolve(made);
		await first;
		expect(calls).toEqual(kind === "terminal" ? ["create"] : ["create", "layout"]);
		expect(opened).toEqual([]);
	}
});

/** Use the real openSession navigation path (including focus invalidation), without a browser or history fetch. */
function navigatingLaunch() {
	const { ctx, link, api, made } = launching();
	Object.defineProperties(ctx, { tabProject: { value: null }, allDirs: { value: [] }, dirsByServer: { value: {} } });
	Object.assign(link.data, { closedSessions: [] });
	Object.assign(ctx.ui, { closeChatPeek: () => { ctx.chatPeek = null; } });
	Object.assign(ctx.feedback, { dismissSessionNotices: () => {} });
	Object.assign(ctx, {
		lastTabIn: {}, closedHistory: [], sidebar: { replaceTab: () => {} },
		openSession: Object.getPrototypeOf(app).openSession, recordChatVisit: () => {},
		revealRow: () => {}, memberDir: () => undefined, warmChat: () => {}, ensureChat: async () => {},
		fail: (e: unknown) => { throw e; },
	});
	return { ctx, link, api, made };
}

test("opening a neighbouring group pane cannot acknowledge it behind a temporary zoom", async () => {
	const { ctx, made } = navigatingLaunch();
	ctx.sessions.push(made);
	ctx.groups.push({ id: "g", layout: pair("source", made.id) } as typeof ctx.groups[number]);
	Object.defineProperties(ctx, { fullGroups: { value: [] }, lastPane: { value: {} } });
	ctx.zoomId = "source";
	Object.assign(ctx, { rememberPrevious: () => {} });
	Object.assign(ctx.chats, { source: { ready: true }, made: { ready: true } });
	await ctx.openSession("source", false, false);
	expect(ctx.zoomId).toBe("source");
	await ctx.openSession(made.id, false, false);
	expect([ctx.activeId, ctx.zoomId, ctx.readableId]).toEqual([made.id, null, made.id]);
	ctx.zoomId = "source"; // a change not initiated by openSession
	expect(ctx.readableId).toBeNull();
	ctx.zoomId = null;
	expect(ctx.readableId).toBe(made.id);
});

test("a covered conversation is not readable; only a live peek can replace it", () => {
	const { ctx, made } = navigatingLaunch();
	ctx.sessions.push(made);
	Object.assign(ctx.chats, { source: { ready: true }, made: { ready: true } });
	expect(ctx.readableId).toBe("source");
	ctx.settingsOpen = true;
	expect(ctx.readableId).toBeNull();
	ctx.settingsOpen = false;
	ctx.graphOpen = true;
	expect(ctx.readableId).toBeNull();
	ctx.graphPeek = { server: "test", session: "source" };
	expect(ctx.readableId).toBeNull(); // loading, even though the transcript is cached
	ctx.mountedPeek = ctx.graphPeek;
	expect(ctx.readableId).toBe("source");
	ctx.graphPeek = { server: "other", session: "source" };
	expect(ctx.readableId).toBeNull();
	ctx.graphOpen = false;
	ctx.chatPeek = { server: "other", session: made.id };
	expect(ctx.readableId).toBeNull();
	ctx.chatPeek = { server: "test", session: made.id };
	expect(ctx.readableId).toBeNull(); // the old pane has not been replaced yet
	ctx.mountedPeek = ctx.chatPeek;
	expect(ctx.readableId).toBe(made.id);
	ctx.settingsOpen = true;
	expect(ctx.readableId).toBeNull();
	ctx.settingsOpen = false;
	Object.assign(ctx.chats[made.id]!, { ready: false, loadError: "offline" });
	expect(ctx.readableId).toBeNull();
});

test("only the first render of a new tab gets the entrance, not a revisit or folder replacement", async () => {
	for (const replaceEmpty of [undefined, "source"]) {
		const { ctx, api, made } = navigatingLaunch();
		api.createSession = async () => made;
		const hints: (string | null)[] = [];
		Object.assign(ctx, { ensureChat: async () => { hints.push(ctx.ui.enteringChat ?? null); } });
		await ctx.startChat(undefined, { replaceEmpty });
		await ctx.openSession("source");
		await ctx.openSession(made.id);
		expect(hints).toEqual([replaceEmpty ? null : made.id, null, null]);
	}
});

test("a new-chat click after navigation can reclaim the pending launch before or after its POST", async () => {
	for (const beforePost of [true, false]) {
		const { ctx, link, api, made } = navigatingLaunch();
		const wait = gate<void>();
		let posts = 0;
		if (beforePost) Object.assign(link, { loadingLaunchProfiles: true, launchChoices: [], waitForLaunchProfiles: () => wait.promise });
		api.createSession = async () => { posts++; await wait.promise; return made; };
		const original = ctx.startChat();
		await ctx.openSession("other");
		await ctx.startChat();
		expect(posts).toBe(beforePost ? 0 : 1);
		Object.assign(link, { loadingLaunchProfiles: false, launchChoices: [{ ref: { provider: "p" }, cli: false }] });
		wait.resolve();
		await original;
		expect(posts).toBe(1);
		expect(ctx.activeId).toBe("made");
	}
});

test("a delayed clear replaces the active source before close without cancelling a newer launch or hiding a preview", async () => {
	for (const next of ["create", "preview", "other"] as const) {
		const { ctx, api, made } = navigatingLaunch();
		const cleared = gate<Session>(), created = gate<Session>();
		Object.assign(ctx.sessions[0]!, { toolOverrides: {} });
		const atClose: (string | null)[] = [];
		Object.assign(api, {
			clearSession: () => cleared.promise, createSession: () => created.promise,
			patchSession: async () => { atClose.push(ctx.activeId); return { ...ctx.sessions.find(s => s.id === "source"), closed: true }; },
		});
		const clearing = ctx.clearChatInPane();
		const pending = next === "create" ? ctx.startChat() : undefined;
		if (next === "preview") ctx.chatPeek = { server: "test", session: "preview" };
		if (next === "other") await ctx.openSession("other");
		cleared.resolve({ ...made, id: "replacement" });
		await clearing;
		expect(atClose).toEqual([next === "other" ? "other" : "replacement"]);
		created.resolve(made);
		await pending;
		expect(ctx.activeId).toBe(next === "create" ? "made" : next === "other" ? "other" : "replacement");
		expect(ctx.chatPeek?.session).toBe(next === "preview" ? "preview" : undefined);
	}
});

test("an unverified catalog leaves a queued draft unsent and reports why", async () => {
	const { ctx, calls } = setup();
	const messages: string[] = [];
	Object.assign(ctx.link!, { catalogStale: true, waitForCatalog: async () => false });
	Object.assign(ctx, { chatOf: () => chat, toast: (msg: string) => messages.push(msg) });
	const chat = { id: "s" };
	expect(await (ctx as any).during("follow_up", "keep", [], "failed", "s", [])).toBe(false);
	expect(messages).toHaveLength(1);
	expect(calls).toEqual([]);
});

for (const action of ["send", "cancel", "stop", "restart", "handoff", "finish", "remote stop"] as const) test(`queued input owns its slot throughout catalog verification: ${action}`, async () => {
	const { ctx, api, snapshot, calls } = setup();
	snapshot.resolve();
	await ctx.ensureChat("s");
	const chat = ctx.chats.s!;
	chat.apply(event("run_started", {}));
	const wait = gate<boolean>();
	Object.assign(api, { abort: async () => ({ aborted: true }) });
	Object.assign(ctx.link!, { catalogStale: true, waitForCatalog: () => wait.promise });
	const notices: string[] = [];
	Object.assign(ctx, { toast: (message: string) => notices.push(message) });
	const queue = () => (ctx as any).during("follow_up", "keep", [], "failed", "s");
	const pending = queue();
	expect(ctx.isSending("s")).toBe(true);
	expect(await queue()).toBe(false);
	notices.length = 0;
	if (action === "finish" || action === "remote stop") chat.apply(event("run_finished", { status: action === "finish" ? "ok" : "aborted" }));
	if (action === "cancel") ctx.cancelSend("s");
	if (action === "stop") await ctx.abort("s");
	if (action === "restart") {
		chat.apply(event("run_finished", { status: "aborted" }));
		chat.apply(event("run_started", {}));
	}
	if (action === "handoff") Object.assign(ctx, { nextConnection: () => ({ requestId: "next" }) });
	ctx.link!.catalogStale = false;
	wait.resolve(true);
	const submitted = action === "send" || action === "finish";
	expect(await pending).toBe(submitted);
	if (action === "remote stop" || action === "restart") expect(notices).toHaveLength(1);
	expect(calls).toEqual(submitted ? ["follow_up:keep"] : []);
	expect(chat.mine).toHaveLength(calls.length);
	expect(ctx.isSending("s")).toBe(false);
});

for (const refresh of ["load", "catchUp"] as const) for (const mode of ["send", "queue"] as const) {
	test(`${mode} never crosses a replacement run visible only in ${refresh}`, async () => {
		const { ctx, api, snapshot, calls } = setup();
		snapshot.resolve();
		await ctx.ensureChat("s");
		const chat = ctx.chats.s!;
		chat.apply(event("run_started", { runId: "first" }));
		const wait = gate<boolean>();
		Object.assign(ctx.link!, { catalogStale: true, waitForCatalog: () => wait.promise });
		const pending = mode === "send" ? ctx.send("keep", [], "s") : (ctx as any).during("follow_up", "keep", [], "failed", "s");
		Object.assign(api, { getSession: async () => ({ status: { running: true, runId: "replacement", pendingToolCalls: [], pendingQuestions: 0 } }) });
		await chat[refresh]();
		ctx.link!.catalogStale = false;
		wait.resolve(true);
		expect(await pending).toBe(false);
		expect(calls).toEqual([]);
		expect(chat.mine).toEqual([]);
		expect(ctx.isSending("s")).toBe(false);
	});
}

for (const outcome of ["same", "run_changed", "idle", "new-before-retry", "legacy"] as const) test(`run guard keeps a queued draft or safely retries: ${outcome}`, async () => {
	const { ctx, api, snapshot } = setup();
	snapshot.resolve();
	await ctx.ensureChat("s");
	const chat = ctx.chats.s!;
	const runId = outcome === "legacy" ? undefined : "first";
	chat.apply(event("run_started", { runId }));
	const calls: unknown[] = [];
	Object.assign(api, { send: async (_id: string, _text: string, mode: string, _images: unknown, _files: unknown, opts: { expectedRunId?: string }) => {
		calls.push([mode, opts.expectedRunId]);
		if (calls.length !== 1 || outcome === "same" || outcome === "legacy") return;
		if (outcome === "run_changed") throw new ApiError(409, "conflict", "different run", { reason: "run_changed" });
		chat.apply(event("run_finished", { status: "ok" }));
		if (outcome === "new-before-retry") chat.apply(event("run_started", { runId: "second" }));
		throw new ApiError(409, "conflict", "idle");
	} });
	const result = await (ctx as any).during("steer", "keep", [], "failed", "s");
	expect(result).toBe(outcome !== "run_changed" && outcome !== "new-before-retry");
	expect(calls).toEqual([["steer", runId], ...(outcome === "idle" ? [["prompt", undefined]] : [])]);
	if (!result) expect(chat.mine).toEqual([]);
	expect(ctx.isSending("s")).toBe(false);
});

for (const refresh of ["load", "catchUp"] as const) test(`a running ${refresh} snapshot supersedes the previous stop`, async () => {
	const { ctx, api, snapshot, calls } = setup();
	snapshot.resolve();
	await ctx.ensureChat("s");
	const chat = ctx.chats.s!;
	chat.apply(event("run_finished", { status: "aborted" }));
	expect(chat.stopped).toBe(true);
	Object.assign(api, { getSession: async () => ({ status: { running: true, pendingToolCalls: [], pendingQuestions: 0 } }) });
	await chat[refresh]();
	expect(chat.running).toBe(true);
	expect(chat.stopped).toBe(false);
	Object.assign(ctx.link!, { catalogStale: true, waitForCatalog: async () => true });
	expect(await (ctx as any).during("steer", "new", [], "failed", "s")).toBe(true);
	expect(calls).toEqual(["steer:new"]);
});

test("500 hover intents without navigation keep one speculative read and protect visible and unsent chats", async () => {
	const { ctx, api, snapshot } = setup();
	const seed = await api.createSession();
	const signals: AbortSignal[] = [];
	Object.assign(api, { scoped: (signal: AbortSignal) => { signals.push(signal); return api; } });
	Object.assign(ctx, { chatUsed: new Map(), lastVisible: new Set(["visible"]) });
	Object.defineProperty(ctx, "visibleIds", { value: ["visible"] });
	const opening = ctx.ensureChat("visible");
	const visible = ctx.chats.visible;
	for (let i = 0; i < 500; i++) {
		const id = `hover-${i}`;
		ctx.sessions.push({ ...seed, id });
		ctx.prefetchChat("test", id);
		if (i === 0) ctx.chats[id]!.held.push({ text: "keep", files: [], images: [] });
	}
	expect(Object.keys(ctx.chats).sort()).toEqual(["hover-0", "hover-499", "visible"]);
	expect(signals.filter(s => !s.aborted)).toHaveLength(3);
	expect(ctx.chats.visible).toBe(visible);
	const last = ctx.chats["hover-499"];
	ctx.syncChats(["hover-499"]);
	snapshot.resolve();
	await opening;
	expect(ctx.chats["hover-499"]).toBe(last);
	expect(last?.ready).toBe(true);
	expect(ctx.chats["hover-0"]?.held[0]?.text).toBe("keep");
});

test("only a cold eligible tab asks for transport prep, independently of transcript caching and real warmup", async () => {
	const { ctx, api, calls } = setup();
	Object.assign(ctx.link!, { online: true, loaded: true });
	Object.defineProperty(ctx, "visibleIds", { value: ["visible"] });
	Object.assign(api, { prepareAcpResume: async (id: string) => { calls.push(id); throw Error("older server"); } });
	for (const id of ["active", "visible", "busy", "scheduled", "pi", "api", "warm", "s", "other"]) {
		ctx.sessions.push({ id, runtime: id === "api" ? undefined : "acp", provider: id === "pi" ? "acp-pi" : "acp-claude", scheduled: id === "scheduled" } as Session);
	}
	ctx.activeId = "active";
	ctx.running.busy = true;
	Object.assign(ctx.chats, { s: { ready: true, running: false }, warm: { ready: true, acp: {} } });
	ctx.prefetchChat("different", "s", "prepare");
	for (const id of ["unknown", "active", "visible", "busy", "scheduled", "pi", "api", "warm"]) ctx.prefetchChat("test", id, "prepare");
	expect(calls).toEqual([]);
	ctx.prefetchChat("test", "s", "prepare");
	ctx.prefetchChat("test", "other", "prepare");
	await Promise.resolve();
	expect(calls).toEqual(["s"]);
	expect(ctx.chats.other).toBeUndefined();
	expect(ctx.activeId).toBe("active");
});

test("an unsuccessful hover is not the final result of opening a conversation", async () => {
	const { ctx, api, snapshot } = setup();
	const s = await api.createSession();
	ctx.sessions.push(s);
	const detail = api.getSession;
	let reads = 0;
	api.getSession = async () => { if (++reads === 1) throw Error("offline"); return detail(); };
	ctx.prefetchChat("test", s.id);
	await Bun.sleep(0);
	snapshot.resolve();
	await ctx.ensureChat(s.id);
	expect(reads).toBe(2);
	expect(ctx.chats[s.id]?.ready).toBe(true);
});

for (const mode of ["steer", "follow_up"] as const) test(`cancel the second same-text attachment after ${mode}, even before the ACK`, async () => {
	const { ctx, api, snapshot, entries } = setup();
	snapshot.resolve(); entries.resolve([]);
	await ctx.ensureChat("s");
	const chat = ctx.chats.s!;
	chat.apply(event("run_started", { runId: "r" }));
	const first = { mode, text: "same", clientRequestId: "A" };
	const second = { mode: "follow_up" as const, text: "same", clientRequestId: "B" };
	for (const row of [first, second]) {
		expect(await (ctx as any).during(row.mode, row.text, [], "failed", "s", [{ name: `${row.clientRequestId}.txt`, data: "YQ==" }], row.clientRequestId)).toBe(true);
		chat.apply(event("message_queued", row));
	}
	Object.assign(api, { cancelQueued: async (...args: unknown[]) => {
		expect(args[4]).toBe("B");
		chat.apply(event("message_dequeued", second));
		return { cancelled: true };
	} });
	expect(await ctx.cancelQueued(chat.queued[1]!, "s")).toBe(true);
	expect(chat.queued).toEqual([first]);
	expect(chat.restored[0]?.files[0]?.name).toBe("B.txt");
	expect(chat.mine[0]?.files[0]?.name).toBe("A.txt");
});

test("a stale queue change or cancellation does not mutate a newer local draft", async () => {
	const { ctx, api, snapshot, entries } = setup();
	const row = { mode: "follow_up" as const, text: "new" };
	const detail = api.getSession;
	api.getSession = async () => ({ status: { ...(await detail()).status, running: true, queueCursor: 12, queuedMessages: [row] } });
	snapshot.resolve(); entries.resolve([]);
	await ctx.ensureChat("s");
	const chat = ctx.chats.s!;
	chat.mine.push({ ...row, files: [], images: [] });
	chat.apply({ ...event("queue_changed", { ...row, replacement: "old" }), id: 10 });
	chat.apply({ ...event("message_dequeued", row), id: 11 });
	expect(chat.queued).toEqual([row]);
	expect(chat.mine.map(m => m.text)).toEqual(["new"]);
});
