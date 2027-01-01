import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { compileModule } from "svelte/compiler";
import ts from "typescript";
import { applyLinkEvent } from "../src/lib/server-link-model";
import { ApiError } from "../src/lib/api";
import { chatRecovered, invalidateChat, recoverChat } from "../src/lib/chat-recovery";
import type { ChatState as ChatStateType } from "../src/lib/chat.svelte";
import type { ServerLink as ServerLinkType } from "../src/lib/server-link.svelte";

let ServerLink: typeof ServerLinkType;
let dir: string;
let ChatState: typeof ChatStateType;

beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), "pipaya-link-reconnect-"));
	const srcPath = resolve("src/lib/server-link.svelte.ts");
	const build = await Bun.build({
		entrypoints: [srcPath, resolve("src/lib/chat.svelte.ts")],
		target: "bun",
		plugins: [
			{
				name: "runes",
				setup(builder) {
					builder.onResolve({ filter: /\/src\/lib\/api$/ }, ({ path }) => ({ path: `${path}.ts`, external: true }));
					builder.onLoad({ filter: /(?:server-link|chat)\.svelte\.ts$/ }, async ({ path }) => {
						const raw = await Bun.file(path).text();
						const rewritten = raw.replace(/from "(\.\/[^"]+)"/g, (_, rel) => `from ${JSON.stringify(resolve("src/lib", rel))}`);
						const source = ts.transpileModule(rewritten, {
							compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
						}).outputText;
						return { contents: compileModule(source, { filename: path, generate: "client" }).js.code, loader: "js" };
					});
				},
			},
		],
	});
	if (!build.success) throw new Error(build.logs.join("\n"));
	const file = join(dir, "server-link.mjs");
	await writeFile(file, await build.outputs.find(o => o.path.includes("server-link"))!.text());
	const chat = join(dir, "chat.mjs");
	await writeFile(chat, await build.outputs.find(o => o.path.includes("chat.svelte"))!.text());
	ChatState = (await import(chat)).ChatState;
	ServerLink = (await import(file)).ServerLink;
});

afterAll(async () => {
	if (dir) await rm(dir, { recursive: true, force: true });
});

describe("foreground recovery", () => {
	function setup(mobile = false) {
		const ready: boolean[] = [];
		const link = new ServerLink({ id: "wake", name: "Phone", baseUrl: "http://srv", token: "tok" }, {
			mobile, event: () => {}, ready: (_, warm) => { ready.push(warm); },
		});
		const streams: { onReset?: () => void; onOpen?: () => void; onError?: () => void; onEvent: (event: { id: number; type: string }) => void }[] = [];
		const cursors: number[] = [];
		let activityReads = 0;
		const api = {
			activity: async () => { activityReads++; return { sessions: [], unread: [] }; },
			terminals: async () => [], terminalSupport: async () => null, eventHead: async () => ({ latestId: 40 }),
			subscribe: (handlers: typeof streams[number], after: number) => {
				streams.push(handlers);
				cursors.push(after);
				return () => {};
			},
		};
		const state = link as any;
		Object.assign(state, { api, net: "online", loaded: true, cursor: 40 });
		let probes = 0, closed = 0;
		let complete!: (live: boolean) => void;
		state.unsubscribe = Object.assign(() => { closed++; }, {
			verify: () => new Promise<boolean>((resolve) => { probes++; complete = resolve; }),
		});
		return { link, state, api, streams, cursors, ready, finish: (live: boolean) => complete(live), counts: () => ({ probes, closed, activityReads }) };
	}

	test("a create snapshot is single-use, scoped to the new id and invalidated by a stream change", () => {
		const { link, state } = setup();
		try {
			const a = link.watchCreation()!, b = link.watchCreation()!;
			state.receive({ id: 41, type: "session_created", sessionId: "a" });
			state.receive({ id: 0, type: "acp_state", sessionId: "b" });
			expect(a("a")).toBe(true);
			expect(a("a")).toBe(false);
			expect(b("b")).toBe(false);
			const changed = link.watchCreation()!;
			state.receive({ id: 42, type: "message_end", sessionId: "s" });
			expect(changed("s")).toBe(false);
			const removed = link.watchCreation()!;
			state.receive({ id: 43, type: "session_deleted", sessionId: null, data: { id: "gone" } });
			expect(() => removed("gone")).toThrow();
			const overflow = link.watchCreation()!;
			for (let i = 0; i < 130; i++) state.receive({ id: 0, type: "acp_state", sessionId: `c-${i}` });
			expect(overflow("other")).toBe(false);
			const switched = link.watchCreation()!;
			state.unsubscribe = () => {};
			expect(switched("other")).toBe(false);
			expect(state.creating.size).toBe(0);
		} finally { link.stop(); }
		expect(link.watchCreation()).toBeUndefined();
	});

	for (const [name, latestId, prunedThrough] of [
		["fully expired", 42, 42], ["partly expired", 44, 42], ["rewound database", 10, 0], ["legacy after a day", 44, undefined],
	] as const) test(`${name}: recover from the requested cursor despite a racing replay`, async () => {
		const { link, state, streams, cursors, api } = setup();
		const ready: boolean[] = [];
		state.hooks.ready = (_: unknown, _warm: boolean, reset: boolean) => ready.push(!!reset);
		state.lastContact = Date.now() - 86_400_000;
		state.refreshModelSettings = async () => {};
		Object.assign(api, {
			scoped: () => api, health: async () => ({}), listSessions: async () => ({ sessions: [] }),
			workspace: async () => null, groups: async () => [], models: async () => [], providers: async () => [],
			configuration: async () => null, tools: async () => ({ tools: [] }), eventHead: async () => ({ latestId, prunedThrough }),
		});
		try {
			await link.resume(true, true);
			streams[0]!.onOpen!();
			streams[0]!.onEvent({ type: "message_end", id: 44 });
			await Bun.sleep(0);
			expect(cursors).toEqual([40, latestId]);
			streams[0]!.onReset!(); // delayed from the old socket
			streams[1]!.onOpen!();
			expect(ready).toEqual([false, true]);
			expect(state.cursor).toBe(latestId);
		} finally { link.stop(); }
	});

	test("a reset survives failed snapshots and renewed disconnects; replay is ordered and unique", async () => {
		const { link, api, streams, state, cursors } = setup();
		const ids: number[] = [];
		state.hooks.event = (_: unknown, e: { id: number }) => ids.push(e.id);
		state.refreshModelSettings = async () => {};
		let lists = 0;
		Object.assign(api, {
			scoped: () => api, health: async () => ({}), listSessions: async (_limit: number, closed: boolean) => {
				if (!closed && ++lists === 1) throw new Error("offline");
				return { sessions: [] };
			}, workspace: async () => null, groups: async () => [], models: async () => [], providers: async () => [],
			configuration: async () => null, tools: async () => ({ tools: [] }), eventHead: async () => ({ latestId: 45, prunedThrough: 40 }),
		});
		try {
			await link.resume(true, true);
			streams[0]!.onOpen!();
			for (const id of [41, 41, 43, 0, 0]) streams[0]!.onEvent({ id, type: "message_end" });
			await Bun.sleep(0);
			expect(ids).toEqual([41, 43, 0, 0]);
			streams[0]!.onReset!();
			await Bun.sleep(0);
			expect(link.net).toBe("offline");
			await link.resume(true, true);
			streams[1]!.onError!();
			await link.resume(true, true);
			streams[2]!.onOpen!();
			expect(lists).toBe(3);
			expect(cursors).toEqual([40, 45, 45]);
		} finally { link.stop(); }
	});

	test("a stale chat retries a failed read, restores more than 100 messages, then survives rewind without losing drafts", async () => {
		let n = 2, fail = false, running = true, sending = false;
		const rows = (length: number) => Array.from({ length }, (_, seq) => ({ seq, message: { role: "user", content: String(seq) } }));
		const api = {
			tailMessages: async (_: string, count: number, before = n) => {
				if (fail) throw new Error("offline");
				return rows(before).slice(-count);
			},
			getSession: async () => ({ status: { running, pendingQuestions: 0, pendingToolCalls: [] }, chat: { hasCheckpoints: false, hasEntries: false } }),
		};
		const chat = new ChatState("s", api as any, (chat, kind) => { if (kind === "load") chatRecovered(chat); });
		await chat.load();
		chat.restored.push({ text: "draft", images: [], files: [] });
		invalidateChat(chat);
		const refresh = () => recoverChat(chat, () => true, () => sending);
		n = 238; running = false; sending = true;
		await refresh();
		expect(chat.historyTail).toBe(1);
		sending = false; fail = true;
		await refresh();
		expect(chat.historyTail).toBe(1);
		fail = false;
		const pending = refresh();
		expect(refresh()).toBe(pending);
		await pending;
		expect(chat.items.map(i => "seq" in i ? i.seq : -1)).toEqual(rows(n).map(r => r.seq));
		expect(chat.running).toBe(false);
		n = 1;
		invalidateChat(chat);
		await refresh();
		expect(chat.historyTail).toBe(0);
		expect(chat.restored[0]?.text).toBe("draft");
		expect(refresh()).toBeUndefined();
		chat.dispose();
	});

	test("a slower catalog read cannot hide models from a later picker open", async () => {
		const { link, api } = setup();
		const reads: ((rows: { id: string }[]) => void)[] = [];
		Object.assign(api, { models: () => new Promise(resolve => reads.push(resolve)) });
		try {
			for (const first of [0, 1]) {
				reads.length = 0;
				const pending = [link.refreshPickerModels(), link.refreshPickerModels()];
				for (const i of [first, 1 - first]) {
					reads[i]!([{ id: i ? "deepseek" : "old" }]);
					await pending[i];
				}
				expect(link.models[0]?.id).toBe("deepseek");
			}
		} finally { link.stop(); }
	});

	test("a late settings refresh cannot roll back the model list or the endpoint default", async () => {
		const { link, api, state } = setup();
		const reads: ((rows: { id: string }[]) => void)[] = [];
		let name = "old";
		Object.assign(api, {
			models: () => new Promise(resolve => reads.push(resolve)),
			providers: async () => [{ id: name }],
			configuration: async () => ({ endpointDefaults: [{ model: name }] }),
		});
		state.refreshModelSettings = async () => {};
		try {
			const old = link.refreshCatalog();
			name = "new";
			const current = link.refreshCatalog();
			const picker = link.refreshPickerModels();
			reads[2]!([{ id: "deepseek" }]);
			await picker;
			reads[1]!([{ id: "new" }]);
			expect(await current).toBe(true);
			reads[0]!([{ id: "old" }]);
			expect(await old).toBe(false);
			expect(link.models[0]?.id).toBe("deepseek");
			expect(link.providers[0]?.id).toBe("new");
			expect(link.endpointDefaults?.[0]?.model).toBe("new");
		} finally { link.stop(); }
	});

	test("catalog verification reflects the latest refresh, not a late failure or stale success", async () => {
		const { link, api, state } = setup();
		const reads: ReturnType<typeof Promise.withResolvers<{ id: string }[]>>[] = [];
		Object.assign(api, {
			models: () => {
				const read = Promise.withResolvers<{ id: string }[]>();
				reads.push(read);
				return read.promise;
			},
			providers: async () => [], configuration: async () => ({}),
		});
		state.refreshModelSettings = async () => {};
		try {
			const slow = link.refreshCatalog(), failed = link.refreshCatalog();
			reads[1]!.reject(new Error("offline"));
			expect(await failed).toBe(false);
			reads[0]!.resolve([{ id: "cached" }]);
			await slow;
			expect(link.models[0]?.id).toBe("cached");
			expect(link.catalogStale).toBe(true);
			const late = link.refreshCatalog(), current = link.refreshCatalog();
			reads[3]!.resolve([]);
			await current;
			reads[2]!.reject(new Error("old request"));
			await late;
			expect(link.models).toEqual([]);
			expect(link.catalogStale).toBe(false);
		} finally { link.stop(); }
	});

	function boot() {
		const fixture = setup();
		const { state, api } = fixture;
		state.net = "connecting";
		state.loaded = false;
		state.refreshModelSettings = async () => {};
		Object.assign(api, {
			scoped: () => api, health: async () => ({}), listSessions: async () => ({ sessions: [] }),
			workspace: async () => null, groups: async () => [], providers: async () => [],
			configuration: async () => null, tools: async () => ({ tools: [] }), models: async () => [],
		});
		return fixture;
	}

	test("a catalog failure leaves the transcript online, then a catalog-only retry verifies a send", async () => {
		const { link, api, streams, ready } = boot();
		let reads = 0;
		Object.assign(api, { models: async () => {
			if (!reads++) throw new Error("catalog offline");
			return [{ id: "new" }];
		} });
		link.models = [{ id: "old" }] as typeof link.models;
		try {
			await link.sync();
			streams[0]!.onOpen!();
			await Bun.sleep(0);
			expect(ready).toEqual([false]);
			expect(link.online).toBe(true);
			expect(link.netError).toBe("");
			expect(link.catalogReady).toBe(false);
			expect(link.models[0]?.id).toBe("old");
			expect(link.catalogStale).toBe(true);
			expect(await link.waitForCatalog()).toBe(true);
			expect(link.models[0]?.id).toBe("new");
			expect(streams).toHaveLength(1);
		} finally { link.stop(); }
	});

	for (const outcome of ["success", "offline", "denied"] as const) test(`a settings refresh cannot finish a pending full catalog: ${outcome}`, async () => {
		const { link, api, state, streams } = boot();
		const tools = Promise.withResolvers<{ tools: { name: string }[] }>();
		let notified = 0, reads = 0;
		state.hooks.catalog = () => notified++;
		Object.assign(api, { tools: () => tools.promise, models: async () => [{ id: ++reads === 1 ? "old" : "new" }] });
		try {
			await link.sync();
			streams[0]!.onOpen!();
			// The store can adopt the updated default without letting a send skip verification.
			expect(await link.refreshCatalog()).toBe(true);
			expect(link.catalogReady).toBe(false);
			if (outcome === "success") tools.resolve({ tools: [{ name: "read" }] });
			else tools.reject(new ApiError(outcome === "offline" ? 0 : 403, "failed", "failed"));
			await Bun.sleep(0);
			expect(link.models[0]?.id).toBe("new");
			expect(notified).toBe(outcome === "success" ? 1 : 0);
			expect(link.catalogReady).toBe(outcome === "success");
			expect(link.net).toBe(outcome === "denied" ? "unauthorized" : "online");
			if (outcome === "success") expect(link.tools[0]?.name).toBe("read");
			if (outcome === "offline") expect(state.catalogRetry).toBeDefined();
		} finally { link.stop(); }
	});

	for (const status of [401, 403, 426]) test(`catalog ${status} closes an open stream and blocks queued callbacks`, async () => {
		const { link, api, streams, ready } = boot();
		const gate = Promise.withResolvers<never>();
		Object.assign(api, { configuration: () => gate.promise });
		try {
			await link.sync();
			streams[0]!.onOpen!();
			gate.reject(new ApiError(status, status === 426 ? "client_too_old" : "denied", "denied"));
			await Bun.sleep(0);
			streams[0]!.onOpen!();
			streams[0]!.onError!();
			expect(link.net).toBe(status === 426 ? "incompatible" : "unauthorized");
			expect(await link.waitForCatalog()).toBe(false);
			expect(ready).toEqual([false]);
		} finally { link.stop(); }
	});

	test("a denied snapshot never subscribes; missing configuration on an older server is optional", async () => {
		const { link, api, streams } = boot();
		Object.assign(api, { eventHead: async () => { throw new ApiError(401, "denied", "denied"); } });
		try {
			await link.sync();
			expect(streams).toHaveLength(0);
			expect(link.net).toBe("unauthorized");
			Object.assign(api, { eventHead: async () => ({ latestId: 1 }), configuration: async () => { throw new ApiError(404, "not_found", "route not found"); } });
			await link.sync();
			streams[0]!.onOpen!();
			expect(await link.waitForCatalog()).toBe(true);
		} finally { link.stop(); }
	});

	test("failed picker reads keep the catalog and late replies after stop are ignored", async () => {
		const { link, api } = setup();
		Object.assign(api, { models: async () => [{ id: "deepseek" }] });
		await link.refreshPickerModels();
		Object.assign(api, { models: async () => { throw new Error("offline"); } });
		await link.refreshPickerModels();
		expect(link.models[0]?.id).toBe("deepseek");
		Object.assign(api, { models: async () => [] });
		const pending = link.refreshPickerModels();
		link.stop();
		await pending;
		expect(link.models[0]?.id).toBe("deepseek");
	});

	test("short and long returns share a probe, preserve a live stream and cause zero catch-up reads", async () => {
		const { link, finish, counts, cursors, ready } = setup();
		try {
			for (const long of [false, true]) {
				const wake = link.resume(long);
				await link.resume(long);
				finish(true);
				await wake;
			}
			expect(counts()).toEqual({ probes: 2, closed: 0, activityReads: 0 });
			expect(cursors).toEqual([]);
			expect(ready).toEqual([]);
			expect(link.online).toBe(true);
		} finally { link.stop(); }
	});

	test("sidebar icons recover a failed initial read, retain the last map on failure, and catch up on warm reopen", async () => {
		const { link, api, finish, streams } = setup();
		const icons = { "manual:pair": { image: "img:a" } };
		let reads = 0;
		Object.assign(api, { sidebarIcons: async () => {
			reads++;
			if (reads === 2) return { icons };
			if (reads === 5) return { icons: {} }; // reset while disconnected
			throw new Error("network down");
		} });
		try {
			await link.refreshSidebarIcons();
			expect(link.sidebarIcons).toEqual(icons);
			await link.refreshSidebarIcons();
			expect(reads).toBe(4);
			expect(link.sidebarIcons).toEqual(icons);
			const wake = link.resume(false);
			finish(false);
			await wake;
			streams[0]!.onOpen!();
			await Bun.sleep(0);
			expect(link.sidebarIcons).toEqual({});
			expect(reads).toBe(5);
		} finally { link.stop(); }
	});

	test("a pending sidebar retry cannot undo a manual change or reset", async () => {
		const { link, api } = setup();
		let reads = 0;
		Object.assign(api, {
			sidebarIcons: async () => { reads++; throw new Error("offline"); },
			setSidebarIcon: async (key: string, icon: unknown) => ({ icons: icon ? { [key]: icon } : {} }),
		});
		try {
			const stale = link.refreshSidebarIcons();
			await Bun.sleep(0);
			await link.setSidebarIcon("manual:pair", { text: "P" });
			await stale;
			expect(reads).toBe(1);
			expect(link.sidebarIcons).toEqual({ "manual:pair": { text: "P" } });
			await link.setSidebarIcon("manual:pair", null);
			expect(link.sidebarIcons).toEqual({});
		} finally { link.stop(); }
	});

	test("icon changes invalidate only their own link, including missed live events", async () => {
		const { link, state, finish, streams } = setup();
		const other = setup().link;
		const emit = (type: string, sessionId: string | null = null) => state.receive({
			id: 0, sessionId, type, data: {},
		});
		try {
			emit("tool_icons_updated", "other");
			emit("extension_event");
			expect(link.itemIconsTick).toBe(0);
			emit("tool_icons_updated");
			expect(link.itemIconsTick).toBe(1);
			const wake = link.resume(false);
			finish(false);
			await wake;
			streams[0]!.onOpen!();
			await Bun.sleep(0);
			expect(link.itemIconsTick).toBe(2);
			expect(link.folderIconsTick).toBe(1);
			expect(other.itemIconsTick).toBe(0);
		} finally { link.stop(); other.stop(); }
	});

	test("a session missing from the lists is read once, and a deletion or failure adds no row", async () => {
		const { link, state, api } = setup();
		let reads = 0;
		let reply!: (row: object) => void;
		Object.assign(api, { getSession: () => { reads++; return new Promise((resolve) => { reply = resolve; }); } });
		state.listed = true;
		try {
			state.receive({ id: 0, sessionId: "x", type: "run_started", data: {} });
			const found = link.findSession("x");
			expect(reads).toBe(1);
			reply({ id: "x", title: "Real title", closed: false, status: { running: true }, usage: {} });
			expect(await found).toBe("found");
			expect(link.sessionById.get("x")?.title).toBe("Real title");
			expect("status" in link.sessionById.get("x")!).toBe(false);
			expect(await link.findSession("x")).toBe("found");
			expect(reads).toBe(1);

			const closed = link.findSession("c");
			reply({ id: "c", title: "Closed", closed: true });
			expect(await closed).toBe("found");
			expect(link.closedSessionById.get("c")?.title).toBe("Closed");

			const deleted = link.findSession("d");
			state.receive({ id: 0, sessionId: null, type: "session_deleted", data: { id: "d" } });
			reply({ id: "d", title: "Late", closed: false });
			expect(await deleted).toBe("gone");
			expect(link.sessionById.has("d")).toBe(false);

			Object.assign(api, { getSession: async () => { throw new Error("offline"); } });
			expect(await link.findSession("e")).toBe("unknown");
			expect(link.sessionById.size).toBe(1);
		} finally { link.stop(); }
	});

	test("a half-open socket replays once from the last id, and creating a chat during catch-up does not reset the link", async () => {
		const { link, finish, streams, cursors, counts, ready } = setup();
		try {
			const wake = link.resume(false);
			finish(false);
			await wake;
			await link.resume(true); // focus before the replacement ticket arrives
			expect(cursors).toEqual([40]);
			streams[0]!.onOpen!();
			streams[0]!.onEvent({ id: 41, type: "session_created" }); // /events/history already captured 40
			await Bun.sleep(0);
			expect(link.online).toBe(true);
			expect(counts()).toEqual({ probes: 1, closed: 1, activityReads: 1 });
			expect(ready).toEqual([true]);
		} finally { link.stop(); }
	});

	test("a long phone return recovers unread marks without replacing a responsive stream", async () => {
		const { link, api, finish, counts } = setup(true);
		Object.assign(api, { activity: async () => ({ sessions: [], unread: [{ sessionId: "a", kind: "done" }] }) });
		try {
			const wake = link.resume(true, false, true);
			finish(true);
			await wake;
			expect(link.data.unread).toEqual({ a: true });
			expect(counts().closed).toBe(0);
		} finally { link.stop(); }
	});

	test("a paused Android activity silences a burst of chat cues but not fresh OS notifications", () => {
		const { link, state } = setup(true);
		const previous = globalThis.window;
		const silent: boolean[] = [];
		state.hooks.event = (_: unknown, _e: unknown, quiet: boolean) => silent.push(quiet);
		try {
			globalThis.window = { __pipayaForeground: false } as unknown as typeof window;
			for (const type of ["run_finished", "run_finished", "question_requested", "notification"]) {
				state.receive({ id: 0, type, sessionId: "a", data: {} });
			}
			state.receive({ id: 0, type: "notification", sessionId: "a", data: {} }, true);
			expect(silent).toEqual([true, true, true, false, true]);
		} finally { globalThis.window = previous; link.stop(); }
	});

	test("replay racing both activity reads recovers missed marks and keeps newer live reads", async () => {
		const { link, state, api, streams } = setup(true);
		const snapshot = { sessions: [], unread: [
			{ sessionId: "a", kind: "done" }, { sessionId: "b", kind: "failed" }, { sessionId: "c", kind: "done" },
		] };
		const silent: boolean[] = [];
		state.hooks.event = (_: unknown, e: Parameters<typeof applyLinkEvent>[1], quiet: boolean) => {
			silent.push(quiet);
			applyLinkEvent(link.data, e);
		};
		Object.assign(api, {
			eventHead: async () => ({ latestId: 43, activity: snapshot }),
			activity: async () => {
				for (const [sessionId, kind] of [["c", null], ["d", "done"]]) {
					state.receive({ id: 0, type: "session_unread", sessionId: null, data: { sessionId, kind } });
				}
				return snapshot;
			},
		});
		try {
			await link.resume(true, true);
			streams[0]!.onOpen!();
			state.receive({ id: 41, type: "run_finished", sessionId: "a", data: { status: "ok" } }, true);
			await Bun.sleep(0);
			state.receive({ id: 42, type: "run_started", sessionId: "b", data: {} }, true);
			state.receive({ id: 43, type: "run_finished", sessionId: "b", data: { status: "error" } }, true);
			state.receive({ id: 44, type: "question_requested", sessionId: "new", data: {} });
			expect(silent).toEqual([true, false, false, true, true, false]);
			expect(link.data.unread).toEqual({ a: true, d: true });
			expect(link.data.failed).toEqual({ b: true });
			expect(link.data.awaiting.new).toBe(1);
		} finally { link.stop(); }
	});

	test("raced activity and terminal snapshots cannot erase live changes during reconnect", async () => {
		const { link, api, streams } = setup();
		let activityReads = 0, terminalReads = 0;
		Object.assign(api, {
			eventHead: async () => { activityReads++; return { latestId: 40, activity: { sessions: [], unread: [] } }; },
			activity: async () => { activityReads++; return { sessions: [{ sessionId: "live", running: true, pendingQuestions: 0 }], unread: [] }; },
			terminals: async () => ++terminalReads === 1 ? [] : [{ id: "new-terminal" }],
		});
		try {
			await link.resume(true, true);
			const stream = streams[0]!;
			stream.onOpen!();
			stream.onEvent({ id: 0, type: "terminal_created" });
			stream.onEvent({ id: 0, type: "run_started" });
			await Bun.sleep(0);
			expect(link.data.running.live).toBe(true);
			expect(link.data.terminals.map(t => t.id)).toEqual(["new-terminal"]);
			expect([activityReads, terminalReads]).toEqual([2, 2]);
		} finally { link.stop(); }
	});

	test("returning to a phone replaces a frozen ticket immediately, without accepting late callbacks or duplicating focus", async () => {
		const { link, state, streams, cursors, ready } = setup(true);
		try {
			await link.resume(true, true);
			state.net = "offline";
			await link.resume(false, false, true); // real app switch, well below 30s
			await link.resume(false); // pageshow/focus burst
			expect(cursors).toEqual([40, 40]);
			streams[0]!.onOpen!();
			streams[0]!.onEvent({ id: 99, type: "session_created" });
			streams[0]!.onError!();
			expect(link.online).toBe(false);
			expect(state.cursor).toBe(40);
			streams[1]!.onOpen!();
			expect(link.online).toBe(true);
			expect(ready).toEqual([true]);
		} finally { link.stop(); }
	});

	test("a background drop waits for visibility, preserves the cursor and queues the visible reply before metadata", async () => {
		const { link, state, streams, cursors, ready, api } = setup(true);
		const previous = Object.getOwnPropertyDescriptor(globalThis, "document");
		const doc = { hidden: false };
		Object.defineProperty(globalThis, "document", { configurable: true, value: doc });
		const order: string[] = [];
		try {
			await link.resume(true, true);
			streams[0]!.onOpen!();
			streams[0]!.onEvent({ id: 41, type: "session_created" });
			doc.hidden = true;
			state.retryDelay = 10;
			streams[0]!.onError!(); // interrupted before its stability timer fired
			await link.resume(true, true); // background route change
			await Bun.sleep(40);
			expect(cursors).toEqual([40]);
			expect(state.warmRetry).toBe(true);
			state.hooks.catchUpChats = () => order.push("chat");
			// Cursor and activity share one request; a cursor-only response uses the legacy fallback.
			api.eventHead = async () => { order.push("head"); return { latestId: 41 }; };
			api.activity = async () => { order.push("activity"); return { sessions: [], unread: [] }; };
			doc.hidden = false;
			await link.resume(false, false, true);
			expect(cursors).toEqual([40, 41]);
			streams[1]!.onOpen!();
			expect(order).toEqual(["chat", "head"]);
			await Bun.sleep(0);
			expect(order).toEqual(["chat", "head", "activity"]);
			expect(ready).toEqual([true, true]);
		} finally {
			link.stop();
			if (previous) Object.defineProperty(globalThis, "document", previous);
			else Reflect.deleteProperty(globalThis, "document");
		}
	});

	test("a second trip supersedes an unfinished probe; a delayed failure cannot replace a verified stream", async () => {
		const { link, state, cursors } = setup(true);
		const probes: ((live: boolean) => void)[] = [];
		state.unsubscribe.verify = () => new Promise<boolean>(resolve => probes.push(resolve));
		try {
			const first = link.resume(false, false, true);
			const second = link.resume(false, false, true);
			await link.resume(true); // duplicate focus shares the second check
			expect(probes).toHaveLength(2);
			probes[1]!(true);
			await second;
			probes[0]!(false);
			await first;
			expect(cursors).toEqual([]);
		} finally { link.stop(); }
	});

	test("a suspended socket error racing the phone probe replays once, even before stability", async () => {
		const { link, state, streams, cursors, finish } = setup(true);
		try {
			const verify = state.unsubscribe.verify;
			await link.resume(true, true);
			streams[0]!.onOpen!();
			state.unsubscribe.verify = verify;
			const wake = link.resume(false, false, true);
			streams[0]!.onError!();
			expect(cursors).toEqual([40, 40]);
			// Simulate Api.stop() completing the outstanding verification.
			finish(false);
			await wake;
			expect(cursors).toEqual([40, 40]);
		} finally { link.stop(); }
	});

	test("a phone keeps a responsive stream but does not spend seconds probing a silent one", async () => {
		const { link, state, finish, counts, cursors } = setup(true);
		try {
			const live = link.resume(false, false, true);
			finish(true);
			await live;
			expect(counts()).toEqual({ probes: 1, closed: 0, activityReads: 0 });
			state.unsubscribe.verify = (signal: AbortSignal) => new Promise(resolve => signal.addEventListener("abort", () => resolve(false)));
			const wake = link.resume(true, false, true);
			await Promise.race([wake, Bun.sleep(800)]);
			expect(cursors).toEqual([40]);
			expect(link.online).toBe(true);
		} finally { link.stop(); }
	});

	test("a stalled foreground handshake gets exactly one fresh attempt, then the normal slow-link budget", async () => {
		const { link, streams, cursors, ready } = setup(true);
		try {
			await link.resume(true, true);
			await Bun.sleep(1600);
			expect(link.net).toBe("offline");
			expect(cursors).toEqual([40, 40]);
			streams[0]!.onOpen!();
			expect(ready).toEqual([]);
			streams[1]!.onOpen!();
			expect(ready).toEqual([true]);
		} finally { link.stop(); }
	});

	test("a fast foreground error retries once without waiting for the normal backoff", async () => {
		const { link, streams, cursors, state } = setup(true);
		try {
			await link.resume(true, true);
			streams[0]!.onError!();
			await Bun.sleep(350);
			expect(cursors).toEqual([40, 40]);
			streams[1]!.onError!();
			expect(state.warmRetry).toBe(false); // repeated failure still falls back to the full snapshot
			expect(state.retryDelay).toBe(4000);
		} finally { link.stop(); }
	});

	test("a silent handshake shows offline after a short grace period, not the full open timeout", async () => {
		const { link, streams } = setup();
		try {
			await link.resume(true, true);
			expect(link.online).toBe(true);
			await Bun.sleep(1600);
			expect(link.net).toBe("offline");
			streams[0]!.onOpen!();
			expect(link.online).toBe(true);
		} finally { link.stop(); }
	});

	test("a new route or stop supersedes a probe even when its failure arrives late", async () => {
		for (const stop of [true, false]) {
			const { link, finish, cursors } = setup();
			const wake = link.resume(false);
			if (stop) link.stop(); else await link.resume(true, true);
			finish(false);
			await wake;
			expect(cursors).toEqual(stop ? [] : [40]);
			link.stop();
		}
	});

	test("a network change retries immediately, exposes a failed retry, then resumes without another snapshot", async () => {
		const { link, streams, cursors } = setup();
		try {
			await link.resume(true, true);
			expect(link.online).toBe(true);
			expect(cursors).toEqual([40]);
			streams[0]!.onError!();
			expect(link.net).toBe("offline");
			await link.resume(true);
			expect(cursors).toEqual([40, 40]);
			streams[1]!.onOpen!();
			expect(link.online).toBe(true);
		} finally { link.stop(); }
	});
});

describe("ServerLink stream drop and automatic reconnect", () => {
	test("reopening after a dropped stream (foreground server reboot) catches up failed/running activity and notifies warm ready", async () => {
		let activityState = {
			sessions: [{ sessionId: "s1", running: true, pendingQuestions: 0 }],
			unread: [] as { sessionId: string; kind: "done" | "failed" }[],
		};
		let latestId = 10;
		const streams: { onOpen?: () => void; onError?: () => void }[] = [];
		const readyCalls: boolean[] = [];

		const link = new ServerLink(
			{ id: "srv1", name: "Dev", baseUrl: "http://127.0.0.1:9999", token: "tok" },
			{
				event: () => {},
				ready: (_l, warm) => { readyCalls.push(warm); },
			},
		);

		const fakeApi: any = {
			scoped: () => fakeApi,
			health: async () => ({ ok: true, version: "0.10.4", protocol: 1, minClientProtocol: 1 }),
			listSessions: async () => ({ sessions: [{ id: "s1", title: "Task", cwd: "/w", closed: false, provider: "p", model: "m", thinkingLevel: "medium", tools: [], parentId: null, createdAt: 1, updatedAt: 1 }], nextBefore: null, nextBeforeId: null }),
			workspace: async () => ({ root: "/w", home: "/h", workdirs: [] }),
			groups: async () => [],
			terminals: async () => [],
			terminalSupport: async () => null,
			activity: async () => activityState,
			models: async () => [],
			providers: async () => [],
			tools: async () => ({ tools: [], defaults: [] }),
			eventHead: async () => ({ latestId }),
			configuration: async () => null,
			compactionSettings: async () => null,
			systemModelSettings: async () => null,
			repos: async () => ({ repos: {} }),
			subscribe: (handlers: { onOpen?: () => void; onError?: () => void }) => {
				streams.push(handlers);
				queueMicrotask(() => handlers.onOpen?.());
				return () => {};
			},
		};
		(link as any).api = fakeApi;

		await link.sync();
		expect(link.data.running).toEqual({ s1: true });
		expect(link.data.failed).toEqual({});
		expect(readyCalls).toEqual([false]);

		// Simulate unexpected server reboot while window stayed in foreground (no wake event, plain stream drop + retry).
		activityState = {
			sessions: [],
			unread: [{ sessionId: "s1", kind: "failed" }],
		};
		latestId = 12;
		(link as any).retryDelay = 10;
		streams[0]!.onError?.();

		await Bun.sleep(40);
		expect(streams.length).toBeGreaterThanOrEqual(2);
		expect(link.data.running).toEqual({});
		expect(link.data.failed).toEqual({ s1: true });
		expect(readyCalls).toEqual([false, true]);
		link.stop();
	});

	test("sync captures eventHead before reading activity so events during slow catalog load are replayed", async () => {
		const order: string[] = [];
		let subscribedAfter = -1;
		const link = new ServerLink(
			{ id: "srv2", name: "Dev", baseUrl: "http://127.0.0.1:9999", token: "tok" },
			{ event: () => {}, ready: () => {} },
		);
		const fakeApi: any = {
			scoped: () => fakeApi,
			health: async () => ({ ok: true, version: "0.10.4", protocol: 1, minClientProtocol: 1 }),
			listSessions: async () => ({ sessions: [], nextBefore: null, nextBeforeId: null }),
			workspace: async () => ({ root: "/w", home: "/h", workdirs: [] }),
			groups: async () => [],
			terminals: async () => [],
			terminalSupport: async () => null,
			eventHead: async () => {
				order.push("eventHead");
				return { latestId: 42 };
			},
			activity: async () => {
				order.push("activity");
				return { sessions: [], unread: [] };
			},
			models: async () => [],
			providers: async () => [],
			tools: async () => ({ tools: [], defaults: [] }),
			configuration: async () => null,
			compactionSettings: async () => null,
			systemModelSettings: async () => null,
			repos: async () => ({ repos: {} }),
			subscribe: (_handlers: unknown, after: number) => {
				subscribedAfter = after;
				return () => {};
			},
		};
		(link as any).api = fakeApi;

		await link.sync();
		expect(order).toEqual(["eventHead", "activity"]);
		expect(subscribedAfter).toBe(42);

		// Current servers attach activity to the cursor, including an empty database (cursor 0).
		order.length = 0;
		fakeApi.eventHead = async () => {
			order.push("eventHead");
			return { latestId: 0, activity: { sessions: [{ sessionId: "s", running: true, pendingQuestions: 1, runStartedAt: 1234 }], unread: [{ sessionId: "other", kind: "done" }] } };
		};
		await link.sync();
		expect(order).toEqual(["eventHead"]);
		expect(subscribedAfter).toBe(0);
		expect(link.data.running.s).toBe(true);
		expect(link.data.awaiting.s).toBe(1);
		expect(link.data.runStartedAt.s).toBe(1234);
		expect(link.data.unread.other).toBe(true);
		link.stop();
	});

	test("refreshActivity updates running state from server snapshot", async () => {
		let running = true;
		const link = new ServerLink(
			{ id: "srv3", name: "Dev", baseUrl: "http://127.0.0.1:9999", token: "tok" },
			{ event: () => {}, ready: () => {} },
		);
		const fakeApi: any = {
			scoped: () => fakeApi,
			activity: async () => ({
				sessions: running ? [{ sessionId: "s1", running: true, pendingQuestions: 0, runStartedAt: 3456 }] : [],
				unread: [],
			}),
		};
		(link as any).api = fakeApi;
		link.data.running = {};
		await link.refreshActivity();
		expect(link.data.running).toEqual({ s1: true });
		expect(link.data.runStartedAt).toEqual({ s1: 3456 });
		running = false;
		await link.refreshActivity();
		expect(link.data.running).toEqual({});
		expect(link.data.runStartedAt).toEqual({});
		link.stop();
	});

	test("refreshActivity drops a stacked tool when the run stopped or the run clock moved, and keeps it within the same run", async () => {
		let sessions: { sessionId: string; running: boolean; pendingQuestions: number; runStartedAt: number }[] = [];
		const link = new ServerLink(
			{ id: "srv3b", name: "Dev", baseUrl: "http://127.0.0.1:9999", token: "tok" },
			{ event: () => {}, ready: () => {} },
		);
		const fakeApi: any = { scoped: () => fakeApi, activity: async () => ({ sessions, unread: [] }) };
		(link as any).api = fakeApi;
		const stack = [{ id: "1", name: "bash", args: { command: "ls" } }];
		const running = (runStartedAt: number) => { sessions = [{ sessionId: "s1", running: true, pendingQuestions: 0, runStartedAt }]; };
		try {
			// A snapshot of the same run leaves the calls the stream announced alone.
			running(3456);
			await link.refreshActivity();
			link.data.tool = { s1: stack };
			await link.refreshActivity();
			expect(link.data.tool.s1).toEqual(stack);
			expect(link.data.runStartedAt.s1).toBe(3456);

			// A different start is a different run: whatever was running in the old one is gone.
			running(9000);
			await link.refreshActivity();
			expect(link.data.runStartedAt.s1).toBe(9000);
			expect(link.data.tool.s1).toBeUndefined();

			// Same for a run the snapshot no longer calls running.
			link.data.tool = { s1: stack };
			sessions = [];
			await link.refreshActivity();
			expect(link.data.running).toEqual({});
			expect(link.data.tool).toEqual({});
		} finally { link.stop(); }
	});

	test("falls back to full sync and preserves backoff when reopen opens and immediately drops (replay cutoff)", async () => {
		let latestId = 10;
		const subscribedAfters: number[] = [];
		const readyCalls: boolean[] = [];

		const link = new ServerLink(
			{ id: "srv4", name: "Dev", baseUrl: "http://127.0.0.1:9999", token: "tok" },
			{
				event: () => {},
				ready: (_l, warm) => { readyCalls.push(warm); },
			},
		);
		const fakeApi: any = {
			scoped: () => fakeApi,
			health: async () => ({ ok: true, version: "0.10.4", protocol: 1, minClientProtocol: 1 }),
			listSessions: async () => ({ sessions: [], nextBefore: null, nextBeforeId: null }),
			workspace: async () => ({ root: "/w", home: "/h", workdirs: [] }),
			groups: async () => [],
			terminals: async () => [],
			terminalSupport: async () => null,
			activity: async () => ({ sessions: [], unread: [] }),
			models: async () => [],
			providers: async () => [],
			tools: async () => ({ tools: [], defaults: [] }),
			eventHead: async () => ({ latestId }),
			configuration: async () => null,
			compactionSettings: async () => null,
			systemModelSettings: async () => null,
			repos: async () => ({ repos: {} }),
			subscribe: (handlers: { onOpen?: () => void; onError?: () => void }, after: number) => {
				subscribedAfters.push(after);
				if (after === 10 && subscribedAfters.length === 1) {
					queueMicrotask(() => handlers.onOpen?.());
					// Initial stream later drops (simulate a replay loop on after=10).
					setTimeout(() => handlers.onError?.(), 15);
				} else if (after === 10) {
					// Reopen opens (200 OK) and drops right away before stabilizing (like an oversized replay cutoff).
					queueMicrotask(() => {
						handlers.onOpen?.();
						queueMicrotask(() => handlers.onError?.());
					});
				} else {
					// After falling back to sync() with the new cursor, the stream stays open.
					queueMicrotask(() => handlers.onOpen?.());
				}
				return () => {};
			},
		};
		(link as any).api = fakeApi;

		await link.sync();
		(link as any).retryDelay = 10;
		latestId = 50;

		// Wait long enough for: initial drop (15ms) -> reopen quick-drop (+10ms) -> backoff (+20ms) -> fallback sync(+microtasks).
		await Bun.sleep(100);
		expect(subscribedAfters).toEqual([10, 10, 50]);
		expect(link.online).toBe(true);
		expect(readyCalls).toEqual([false, true, false]);
		link.stop();
	});

	test("falls back to full sync after consecutive reopen errors without opening, preserving backoff", async () => {
		let latestId = 10;
		const subscribedAfters: number[] = [];
		const streams: { onOpen?: () => void; onError?: () => void }[] = [];

		const link = new ServerLink(
			{ id: "srv5", name: "Dev", baseUrl: "http://127.0.0.1:9999", token: "tok" },
			{ event: () => {}, ready: () => {} },
		);
		const fakeApi: any = {
			scoped: () => fakeApi,
			health: async () => ({ ok: true, version: "0.10.4", protocol: 1, minClientProtocol: 1 }),
			listSessions: async () => ({ sessions: [], nextBefore: null, nextBeforeId: null }),
			workspace: async () => ({ root: "/w", home: "/h", workdirs: [] }),
			groups: async () => [],
			terminals: async () => [],
			terminalSupport: async () => null,
			activity: async () => ({ sessions: [], unread: [] }),
			models: async () => [],
			providers: async () => [],
			tools: async () => ({ tools: [], defaults: [] }),
			eventHead: async () => ({ latestId }),
			configuration: async () => null,
			compactionSettings: async () => null,
			systemModelSettings: async () => null,
			repos: async () => ({ repos: {} }),
			subscribe: (handlers: { onOpen?: () => void; onError?: () => void }, after: number) => {
				subscribedAfters.push(after);
				streams.push(handlers);
				if (after === 10 && subscribedAfters.length === 1) {
					queueMicrotask(() => handlers.onOpen?.());
				} else if (after === 10) {
					queueMicrotask(() => handlers.onError?.());
				} else {
					queueMicrotask(() => handlers.onOpen?.());
				}
				return () => {};
			},
		};
		(link as any).api = fakeApi;

		await link.sync();
		(link as any).retryDelay = 10;
		latestId = 25;
		streams[0]!.onError?.();

		// 1st drop (+10ms) -> reopen fail (+20ms) -> reopen fail (+40ms) -> fallback sync (after=25).
		await Bun.sleep(130);
		expect(subscribedAfters).toEqual([10, 10, 10, 25]);
		expect(link.online).toBe(true);
		link.stop();
	});

	test("does not reset retryDelay to 1000 on reopen onOpen before the stream stabilizes", async () => {
		const link = new ServerLink(
			{ id: "srv6", name: "Dev", baseUrl: "http://127.0.0.1:9999", token: "tok" },
			{ event: () => {}, ready: () => {} },
		);
		let first = true;
		const fakeApi: any = {
			scoped: () => fakeApi,
			health: async () => ({ ok: true, version: "0.10.4", protocol: 1, minClientProtocol: 1 }),
			listSessions: async () => ({ sessions: [], nextBefore: null, nextBeforeId: null }),
			workspace: async () => ({ root: "/w", home: "/h", workdirs: [] }),
			groups: async () => [],
			terminals: async () => [],
			terminalSupport: async () => null,
			activity: async () => ({ sessions: [], unread: [] }),
			models: async () => [],
			providers: async () => [],
			tools: async () => ({ tools: [], defaults: [] }),
			eventHead: async () => ({ latestId: 10 }),
			configuration: async () => null,
			compactionSettings: async () => null,
			systemModelSettings: async () => null,
			repos: async () => ({ repos: {} }),
			subscribe: (handlers: { onOpen?: () => void; onError?: () => void }) => {
				if (first) {
					first = false;
					queueMicrotask(() => handlers.onOpen?.());
				} else {
					// Reopen opens then drops immediately: retryDelay must stay backed off, not snap back to 1000.
					handlers.onOpen?.();
					handlers.onError?.();
				}
				return () => {};
			},
		};
		(link as any).api = fakeApi;

		await link.sync();
		(link as any).retryDelay = 2000;
		(link as any).reopen();
		expect((link as any).retryDelay).toBe(4000);
		link.stop();
	});

	test("probe detects a silently dead online link and kicks off resync once", async () => {
		let healthOk = true;
		let healthCalls = 0;
		let syncLists = 0;
		const link = new ServerLink(
			{ id: "srv7", name: "Dev", baseUrl: "http://127.0.0.1:9999", token: "tok" },
			{ event: () => {}, ready: () => {} },
		);
		const fakeApi: any = {
			scoped: () => fakeApi,
			health: async () => {
				healthCalls++;
				if (!healthOk) throw new Error("network down");
				return { ok: true, version: "0.10.4", protocol: 1, minClientProtocol: 1 };
			},
			listSessions: async (_limit?: number, closed?: boolean) => {
				if (!closed) syncLists++;
				return { sessions: [], nextBefore: null, nextBeforeId: null };
			},
			workspace: async () => ({ root: "/w", home: "/h", workdirs: [] }),
			groups: async () => [],
			terminals: async () => [],
			terminalSupport: async () => null,
			activity: async () => ({ sessions: [], unread: [] }),
			models: async () => [],
			providers: async () => [],
			tools: async () => ({ tools: [], defaults: [] }),
			eventHead: async () => ({ latestId: 1 }),
			configuration: async () => null,
			compactionSettings: async () => null,
			systemModelSettings: async () => null,
			repos: async () => ({ repos: {} }),
			subscribe: (handlers: { onOpen?: () => void }) => {
				queueMicrotask(() => handlers.onOpen?.());
				return () => {};
			},
		};
		(link as any).api = fakeApi;

		await link.sync();
		expect(link.online).toBe(true);
		expect(syncLists).toBe(1);

		// Concurrent probes while dead coalesce to one probe health check, flip offline, and kick off one resync.
		healthOk = false;
		const before = healthCalls;
		await Promise.all([link.probe(), link.probe()]);
		expect(healthCalls).toBe(before + 2); // 1 from probe + 1 from the triggered sync()
		expect(link.net).toBe("offline");

		// Probing while already offline is a no-op.
		const afterOffline = healthCalls;
		await link.probe();
		expect(healthCalls).toBe(afterOffline);
		link.stop();
	});

	test("sync aborts pending snapshot requests when server requires a newer app", async () => {
		let scopedSignal: AbortSignal | undefined;
		const link = new ServerLink(
			{ id: "srv8", name: "Dev", baseUrl: "http://127.0.0.1:9999", token: "tok" },
			{ event: () => {}, ready: () => {} },
		);
		const fakeApi: any = {
			scoped: (s: AbortSignal) => {
				scopedSignal = s;
				return fakeApi;
			},
			health: async () => ({ ok: true, version: "9.0.0", protocol: 99, minClientProtocol: 99 }),
			listSessions: () => new Promise(() => {}),
			workspace: () => new Promise(() => {}),
			groups: () => new Promise(() => {}),
			terminals: () => new Promise(() => {}),
			terminalSupport: () => new Promise(() => {}),
			activity: () => new Promise(() => {}),
			models: () => new Promise(() => {}),
			providers: () => new Promise(() => {}),
			tools: () => new Promise(() => {}),
			eventHead: () => new Promise(() => {}),
			configuration: () => new Promise(() => {}),
			subscribe: () => () => {},
		};
		(link as any).api = fakeApi;

		await link.sync();
		expect(link.net).toBe("incompatible");
		expect(scopedSignal?.aborted).toBe(true);
		link.stop();
	});

	test("offline retry gates on /health before firing list or catalog requests", async () => {
		let healthCalls = 0;
		let listCalls = 0;
		let modelCalls = 0;
		const link = new ServerLink(
			{ id: "srv9", name: "Dev", baseUrl: "http://127.0.0.1:9999", token: "tok" },
			{ event: () => {}, ready: () => {} },
		);
		const fakeApi: any = {
			scoped: () => fakeApi,
			health: async () => {
				healthCalls++;
				throw new Error("offline");
			},
			listSessions: async () => { listCalls++; return { sessions: [], nextBefore: null, nextBeforeId: null }; },
			models: async () => { modelCalls++; return []; },
		};
		(link as any).api = fakeApi;

		await link.sync(true);
		expect(healthCalls).toBe(1);
		expect(listCalls).toBe(0);
		expect(modelCalls).toBe(0);
		expect(link.net).toBe("offline");
		link.stop();
	});

	test("session snapshot and stream open independently of a stalled catalog; obsolete opens are ignored", async () => {
		const order: string[] = [];
		let openStream: (() => void) | undefined;
		let readyCount = 0;
		const catalogs: PromiseWithResolvers<{ id: string }[]>[] = [];
		const link = new ServerLink(
			{ id: "srv10", name: "Dev", baseUrl: "http://127.0.0.1:9999", token: "tok" },
			{ event: () => {}, ready: () => { readyCount++; } },
		);
		const fakeApi: any = {
			scoped: () => fakeApi,
			health: async () => ({ ok: true, version: "0.10.4", protocol: 1, minClientProtocol: 1 }),
			listSessions: async () => { order.push("listSessions"); return { sessions: [], nextBefore: null, nextBeforeId: null }; },
			workspace: async () => ({ root: "/w", home: "/h", workdirs: [] }),
			groups: async () => [],
			terminals: async () => [],
			terminalSupport: async () => null,
			activity: async () => ({ sessions: [], unread: [] }),
			eventHead: async () => ({ latestId: 5 }),
			models: () => {
				order.push("models");
				const gate = Promise.withResolvers<{ id: string }[]>();
				catalogs.push(gate);
				return gate.promise;
			},
			providers: async () => [],
			tools: async () => ({ tools: [], defaults: [] }),
			configuration: async () => null,
			compactionSettings: async () => null,
			systemModelSettings: async () => null,
			repos: async () => ({ repos: {} }),
			subscribe: (handlers: { onOpen?: () => void }) => {
				order.push("subscribe");
				openStream = handlers.onOpen;
				return () => {};
			},
		};
		(link as any).api = fakeApi;

		link.start();
		// Opening the saved server and the initial browser wake race with the lists and catalog.
		await Promise.all([link.ensureConnected(), link.resume(true)]);
		// The initial EventSource handshake is still pending. Don't tear it down for a focus event.
		await link.resume(false);
		expect(order).toEqual(["listSessions", "subscribe", "models"]);
		expect(link.listed).toBe(true);
		expect(link.loaded).toBe(true);
		const first = openStream;
		// Browser online and manual reconnect must still cut through a stalled handshake.
		await link.resume(true, true);
		const second = openStream;
		await link.sync();
		first?.();
		second?.();
		expect(order).toEqual(["listSessions", "subscribe", "models", "listSessions", "subscribe", "models", "listSessions", "subscribe", "models"]);
		// Must not claim "online" or fire ready() before EventSource opens.
		expect(link.online).toBe(false);
		expect(readyCount).toBe(0);

		openStream?.();
		expect(link.online).toBe(true);
		expect(readyCount).toBe(1);
		expect(link.catalogReady).toBe(false);
		expect(await link.waitForCatalog(0)).toBe(false);
		const sending = link.waitForCatalog(1000);
		catalogs[2]!.resolve([{ id: "current" }]);
		expect(await sending).toBe(true);
		catalogs[1]!.resolve([{ id: "old" }]);
		catalogs[0]!.reject(new ApiError(401, "unauthorized", "old"));
		await Bun.sleep(0);
		expect(link.models[0]?.id).toBe("current");
		expect(link.online).toBe(true);
		link.stop();
	});

	test("extraPaths (pinned folders without sessions) are included in repo lookups on sync and refreshRepos", async () => {
		const repoCalls: string[][] = [];
		let openStream: (() => void) | undefined;
		const pinned = ["/w/app", "", "/w/app-wt"];
		const link = new ServerLink(
			{ id: "srv11", name: "Dev", baseUrl: "http://127.0.0.1:9999", token: "tok" },
			{
				event: () => {},
				ready: () => {},
				extraPaths: () => pinned,
			},
		);
		const fakeApi: any = {
			scoped: () => fakeApi,
			health: async () => ({ ok: true, version: "0.10.4", protocol: 1, minClientProtocol: 1 }),
			listSessions: async () => ({
				sessions: [
					{ id: "s1", title: "Worktree", cwd: "/w/app-wt", closed: false, provider: "p", model: "m", thinkingLevel: "medium", tools: [], parentId: null, createdAt: 1, updatedAt: 1 },
				],
				nextBefore: null,
				nextBeforeId: null,
			}),
			workspace: async () => ({ root: "/w", home: "/h", workdirs: [] }),
			groups: async () => [],
			terminals: async () => [],
			terminalSupport: async () => null,
			activity: async () => ({ sessions: [], unread: [] }),
			eventHead: async () => ({ latestId: 1 }),
			models: async () => [],
			providers: async () => [],
			tools: async () => ({ tools: [], defaults: [] }),
			configuration: async () => null,
			compactionSettings: async () => null,
			systemModelSettings: async () => null,
			repos: async (paths: string[]) => {
				repoCalls.push(paths);
				return {
					repos: {
						"/w/app": { root: "/w/app", top: "/w/app", branch: "main" },
						"/w/app-wt": { root: "/w/app", top: "/w/app-wt", branch: "fix/test" },
					},
				};
			},
			subscribe: (handlers: { onOpen?: () => void }) => {
				openStream = handlers.onOpen;
				return () => {};
			},
		};
		(link as any).api = fakeApi;

		await link.sync();
		openStream?.();
		await new Promise((r) => setTimeout(r, 20));

		expect(repoCalls).toHaveLength(1);
		expect(repoCalls.some((batch) => batch.includes("/w/app") && batch.includes("/w/app-wt") && !batch.includes(""))).toBe(true);
		expect(link.repos["/w/app"]).toEqual({ root: "/w/app", top: "/w/app", branch: "main" });
		expect(link.repos["/w/app-wt"]).toEqual({ root: "/w/app", top: "/w/app-wt", branch: "fix/test" });

		const before = repoCalls.length;
		link.refreshRepos();
		await new Promise((r) => setTimeout(r, 20));
		expect(repoCalls.length).toBeGreaterThan(before);
		expect(repoCalls.at(-1)?.sort()).toEqual(["/w/app", "/w/app-wt"]);

		link.stop();
	});

	test("lookUpRepos batches >500 paths, detects main-only changes, includes session home cwd, and queues overlapping refreshRepos", async () => {
		const repoCalls: string[][] = [];
		let openStream: (() => void) | undefined;
		let gate: PromiseWithResolvers<void> | null = null;
		let mainFlag = false;
		const many = Array.from({ length: 505 }, (_, i) => `/w/d${i}`);
		const link = new ServerLink(
			{ id: "srv12", name: "Dev", baseUrl: "http://127.0.0.1:9999", token: "tok" },
			{
				event: () => {},
				ready: () => {},
				extraPaths: () => many,
			},
		);
		const fakeApi: any = {
			scoped: () => fakeApi,
			health: async () => ({ ok: true, version: "0.10.10", protocol: 1, minClientProtocol: 1 }),
			listSessions: async () => ({
				sessions: [
					{ id: "s1", title: "Moved", cwd: "/w/home-repo", activeDir: "/w/home-wt", closed: false, provider: "p", model: "m", thinkingLevel: "medium", tools: [], parentId: null, createdAt: 1, updatedAt: 1 },
				],
				nextBefore: null,
				nextBeforeId: null,
			}),
			workspace: async () => ({ root: "/w", home: "/h", workdirs: [] }),
			groups: async () => [],
			terminals: async () => [],
			terminalSupport: async () => null,
			activity: async () => ({ sessions: [], unread: [] }),
			eventHead: async () => ({ latestId: 1 }),
			models: async () => [],
			providers: async () => [],
			tools: async () => ({ tools: [], defaults: [] }),
			configuration: async () => null,
			compactionSettings: async () => null,
			systemModelSettings: async () => null,
			repos: async (paths: string[]) => {
				repoCalls.push(paths);
				if (gate) await gate.promise;
				const repos: Record<string, any> = {};
				for (const p of paths) {
					repos[p] = p === "/w/home-repo" ? { root: "/w/home-repo", top: "/w/home-repo", branch: "main", main: mainFlag } : null;
				}
				return { repos };
			},
			subscribe: (handlers: { onOpen?: () => void }) => {
				openStream = handlers.onOpen;
				return () => {};
			},
		};
		(link as any).api = fakeApi;

		await link.sync();
		openStream?.();
		await new Promise((r) => setTimeout(r, 30));

		// 505 extra + 2 session paths (activeDir + home cwd) = 507 paths -> split into <=500 batches (500 + 7)
		expect(repoCalls.length).toBeGreaterThanOrEqual(2);
		expect(repoCalls.every((b) => b.length <= 500)).toBe(true);
		expect(repoCalls.slice(-2).map((b) => b.length)).toEqual([500, 7]);
		expect(repoCalls.flat()).toContain("/w/home-repo");
		expect(link.repos["/w/home-repo"]?.main).toBe(false);

		// Trigger overlapping refresh while first refresh is blocked on gate, flipping `main` from false -> true
		gate = Promise.withResolvers<void>();
		link.refreshRepos(["/w/home-repo"]);
		await new Promise((r) => setTimeout(r, 10));
		mainFlag = true;
		link.refreshRepos(["/w/home-repo"]); // queued in reposPendingRefresh
		const g = gate;
		gate = null;
		g.resolve();
		await new Promise((r) => setTimeout(r, 30));
		expect(link.repos["/w/home-repo"]?.main).toBe(true);
		link.stop();
	});

	test("old-generation lookUpRepos finally never wipes new-generation reposPendingRefresh after full reconnect", async () => {
		let openStream: (() => void) | undefined;
		let gen1Gate: PromiseWithResolvers<void> | null = null;
		let gen2Gate: PromiseWithResolvers<void> | null = null;
		let callCount = 0;
		const link = new ServerLink(
			{ id: "srv13", name: "Dev", baseUrl: "http://127.0.0.1:9999", token: "tok" },
			{ event: () => {}, ready: () => {} },
		);
		const fakeApi: any = {
			scoped: () => fakeApi,
			health: async () => ({ ok: true, version: "0.10.10", protocol: 1, minClientProtocol: 1 }),
			listSessions: async () => ({
				sessions: [
					{ id: "s1", title: "App", cwd: "/w/app", closed: false, provider: "p", model: "m", thinkingLevel: "medium", tools: [], parentId: null, createdAt: 1, updatedAt: 1 },
				],
				nextBefore: null,
				nextBeforeId: null,
			}),
			workspace: async () => ({ root: "/w", home: "/h", workdirs: [] }),
			groups: async () => [],
			terminals: async () => [],
			terminalSupport: async () => null,
			activity: async () => ({ sessions: [], unread: [] }),
			eventHead: async () => ({ latestId: 1 }),
			models: async () => [],
			providers: async () => [],
			tools: async () => ({ tools: [], defaults: [] }),
			configuration: async () => null,
			compactionSettings: async () => null,
			systemModelSettings: async () => null,
			repos: async (paths: string[]) => {
				callCount++;
				const c = callCount;
				if (c === 1 && gen1Gate) await gen1Gate.promise;
				if (c === 2 && gen2Gate) await gen2Gate.promise;
				const repos: Record<string, any> = {};
				for (const p of paths) repos[p] = { root: "/w/app", top: "/w/app", branch: `b${c}`, main: true };
				return { repos };
			},
			subscribe: (handlers: { onOpen?: () => void }) => {
				openStream = handlers.onOpen;
				return () => {};
			},
		};
		(link as any).api = fakeApi;

		// Let initial sync + stream open settle first
		await link.sync();
		openStream?.();
		await new Promise((r) => setTimeout(r, 20));
		callCount = 0;

		// Gen 1 refresh starts and blocks on gen1Gate
		gen1Gate = Promise.withResolvers<void>();
		link.refreshRepos(["/w/app"]);
		await new Promise((r) => setTimeout(r, 15));
		expect(callCount).toBe(1);

		// Full reconnect bumps reposGen -> starts gen 2 lookup (call 2, blocked on gen2Gate)
		gen2Gate = Promise.withResolvers<void>();
		await link.sync(true);
		openStream?.();
		await new Promise((r) => setTimeout(r, 15));
		expect(callCount).toBe(2);

		// Queue a pending refresh in gen 2, then let gen 1 finish while gen 2 is still in flight
		link.refreshRepos(["/w/app"]);
		gen1Gate.resolve();
		await new Promise((r) => setTimeout(r, 15));

		// Now let gen 2 finish: its queued pending refresh MUST still run as call 3!
		gen2Gate.resolve();
		await new Promise((r) => setTimeout(r, 30));
		expect(callCount).toBe(3);
		expect(link.repos["/w/app"]?.branch).toBe("b3");

		link.stop();
	});

	test("when full sync() advances cursor but its first stream open fails, the next reopen() still delivers ready(link, false) and refreshes terminals via catchUp()", async () => {
		const readyWarm: boolean[] = [];
		let subscribeCalls = 0;
		let streamHandlers: { onOpen?: () => void; onError?: () => void } | null = null;
		let terminalsList: { id: string; title: string; cwd: string; cols: number; rows: number; createdAt: number; updatedAt: number }[] = [];
		const link = new ServerLink(
			{ id: "srv14", name: "Dev", baseUrl: "http://127.0.0.1:9999", token: "tok" },
			{
				event: () => {},
				ready: (_l, warm) => { readyWarm.push(warm); },
			},
		);
		const fakeApi: any = {
			scoped: () => fakeApi,
			health: async () => ({ ok: true, version: "0.10.10", protocol: 1, minClientProtocol: 1 }),
			listSessions: async () => ({ sessions: [], nextBefore: null, nextBeforeId: null }),
			workspace: async () => ({ root: "/w", home: "/h", workdirs: [] }),
			groups: async () => [],
			terminals: async () => terminalsList,
			terminalSupport: async () => null,
			activity: async () => ({ sessions: [], unread: [] }),
			eventHead: async () => ({ latestId: 42 }),
			models: async () => [],
			providers: async () => [],
			tools: async () => ({ tools: [], defaults: [] }),
			configuration: async () => null,
			compactionSettings: async () => null,
			systemModelSettings: async () => null,
			repos: async () => ({ repos: {} }),
			subscribe: (handlers: { onOpen?: () => void; onError?: () => void }) => {
				subscribeCalls++;
				streamHandlers = handlers;
				return () => {};
			},
		};
		(link as any).api = fakeApi;

		await link.sync();
		expect(subscribeCalls).toBe(1);
		// Set short retryDelay AFTER sync() (sync resets retryDelay to 1000) so the error triggers a real second subscribe()
		(link as any).retryDelay = 10;
		// Meanwhile another device opened a terminal whose creation event is not replayed
		terminalsList = [{ id: "term-new", title: "zsh", cwd: "/w", cols: 80, rows: 24, createdAt: 2, updatedAt: 2 }];
		// First stream open fails BEFORE onOpen fires; scheduleRetry() calls reopen() because loaded === true
		streamHandlers?.onError?.();
		await new Promise((r) => setTimeout(r, 40));
		expect(subscribeCalls).toBe(2);
		// Now the SECOND subscription (reopen) opens: MUST report warm=false AND refresh terminals via catchUp()
		streamHandlers?.onOpen?.();
		await new Promise((r) => setTimeout(r, 20));
		expect(readyWarm).toEqual([false]);
		expect(link.data.terminals.map((t) => t.id)).toEqual(["term-new"]);

		// A subsequent warm resume after full ready was delivered is warm=true as expected
		void link.resume(true);
		expect(subscribeCalls).toBe(3);
		streamHandlers?.onOpen?.();
		expect(readyWarm).toEqual([false, true]);

		link.stop();
	});
});
