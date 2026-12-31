import assert from "node:assert/strict";

const mode = process.argv.at(-1);
const define = (key: string, value: unknown) => Object.defineProperty(globalThis, key, { configurable: true, value });
const data = new Map<string, string>();
const storage = {
	getItem: (key: string) => data.get(key) ?? null,
	setItem: (key: string, value: string) => data.set(key, value),
	removeItem: (key: string) => data.delete(key),
};
define("localStorage", storage);
define("sessionStorage", storage);
let network = 0;
define("fetch", async () => { network++; throw new Error("Unexpected network access"); });
const tick = () => Bun.sleep(5);

async function conversation() {
	const { compileModule } = await import("svelte/compiler");
	const { default: ts } = await import("typescript");
	Bun.plugin({ name: "window-runes", setup(builder) {
		builder.onLoad({ filter: /\.svelte\.ts$/ }, async ({ path }) => {
			const source = ts.transpileModule(await Bun.file(path).text(), {
				compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
			}).outputText;
			return { contents: compileModule(source, { filename: path, generate: "client" }).js.code, loader: "js" };
		});
		builder.onResolve({ filter: /^@shared\// }, ({ path }) => ({ path: `${import.meta.dir}/../../server/src/shared/${path.slice(8)}.ts` }));
	} });
	const { app } = await import("../src/lib/store.svelte");
	const { ServerLink } = await import("../src/lib/server-link.svelte");
	const { runCommand, parseSlash } = await import("../src/lib/commands");
	const { K } = await import("../src/lib/persist");
	const { ApiError } = await import("../src/lib/api");
	const { sameGoal } = await import("../src/lib/goals");
	const host = new EventTarget();
	define("window", host);
	define("document", { visibilityState: "hidden", hasFocus: () => false });
	ServerLink.prototype.start = () => {};
	data.set(K.servers, JSON.stringify(["a", "b"].map(id => ({ id, baseUrl: `https://${id}.invalid`, name: id }))));
	data.set(`${K.active}.b`, JSON.stringify("other"));
	const source = { id: "s", name: "start", title: "src", cwd: "/fixture", provider: "p", model: "m", thinkingLevel: "medium", closed: false };
	const dest = { ...source, id: "d", name: "dest", provider: "acp-demo", model: "profile/alt", runtime: "acp" };
	const routes: unknown[] = [], sends: string[] = [], stops: string[] = [], writes: unknown[] = [];
	const old = { sessionId: "s", goalId: "old", objective: "original", tokenBudget: 15, tokensUsed: 15, status: "budget_limited" as const, createdAt: 1, updatedAt: 1, timeUsedSeconds: 1 };
	let goals = [old], schedules = 0, readFailed = false, loadFailed = false;
	let handoffs = 0, sendFailed = false;
	let loading: (() => Promise<void>) | undefined;
	const ctx = app as any;
	ctx.prefs.init = ctx.toast = ctx.warmChat = () => {};
	ctx.showInMain = async (...args: unknown[]) => { routes.push(args); return false; };
	// The link outlives the component that made it: everything below runs after that component is gone.
	const { owned } = await import("./owned.svelte");
	const { value: end, leave } = owned(() => {
		const stop = app.attachConversation("b", "s");
		assert.equal(app.session("s"), undefined); // read once while alive, so a frozen lookup would keep this answer
		return stop;
	});
	leave();
	const link = ctx.link;
	link.api = {
		tailMessages: async (id: string) => {
			if (loadFailed) throw new ApiError(404, "not_found", "synthetic load error");
			if (id === "d" && loading) await loading();
			return [{ seq: 0, createdAt: 1, message: { role: "user", content: "bootstrap" } }];
		},
		questions: async () => [], serverExtensionEntries: async () => [],
		getSession: async (id: string) => ({ ...(id === "s" ? source : dest), status: { running: false, pendingToolCalls: [], pendingQuestions: 0 } }),
		handoffSession: async () => { handoffs++; return dest; }, forkSession: async () => dest,
		send: async (id: string) => {
			if (sendFailed) throw new Error("synthetic upload failure");
			sends.push(id);
		},
		abort: async (id: string) => { stops.push(id); return { aborted: true }; },
		goals: async () => { if (readFailed) throw new Error("no goals"); return { goals }; },
		schedules: async () => { schedules++; return { schedules: [] }; },
		putGoal: async (id: string, body: object) => { writes.push([id, body]); return { ...old, ...body }; },
		deleteGoal: async () => writes.push("delete"), patchSession: async () => writes.push("patch"),
		clearSession: async () => writes.push("clear"), createSession: async () => writes.push("create"),
	};
	link.net = "online";
	link.data.sessions = [source, { ...source, id: "other", name: "other" }];
	link.loaded = true;
	link.hooks.ready(link, false);
	await tick();
	const emit = (sessionId: string | null, type: string) => link.hooks.event(link, { type, sessionId, data: {}, ts: 5, id: 2 });
	assert.equal(app.chat?.ready, true);
	// A closed chat must not redirect a queued selection into the new-chat draft.
	const draft = { ...app.draft };
	const gone = app.chooseChatModel({ thinkingLevel: "max" }, "other");
	link.data.sessions = [source];
	assert.equal(await gone, false);
	assert.equal(await app.configure({ thinkingLevel: "max" }, "other"), false);
	assert.deepEqual({ ...app.draft }, draft);
	link.data.sessions = [source, { ...source, id: "other", name: "other" }];
	const switched = app.chooseChatModel({ thinkingLevel: "max" }, "s");
	app.serverId = "a";
	assert.equal(await switched, false);
	assert.deepEqual({ ...app.draft }, draft);
	app.serverId = "b";
	// An existing chat never borrows the new-chat draft, even while its list entry is missing.
	const savedDraft = app.draft;
	app.draft = { ...savedDraft, provider: "p", model: "new-default", thinkingLevel: "high" };
	assert.equal(app.effectiveOf("s").model, "m");
	link.data.sessions = [];
	assert.equal(app.effectiveOf("s").model, "m");
	assert.equal(app.effectiveOf("s").thinkingLevel, "medium");
	assert.equal(app.effectiveOf("unknown").model, "");
	assert.equal(app.effectiveOf(null).model, "new-default");
	link.data.sessions = [source, { ...source, id: "other", name: "other" }];
	app.draft = savedDraft;
	// Extension settings may await a rename before sending the model patch.
	const { paneAdapter } = await import("../src/lib/extensions/panes");
	const adapter = paneAdapter({
		link, shows: () => true, session: () => source, models: [],
		async rename() { this.link = {}; },
		async configure() { writes.push("wrong server"); return true; },
	} as any);
	await assert.rejects(adapter.configure("s", { title: "x", thinkingLevel: "max" }));
	assert.deepEqual(writes, []);
	// Queue both shortcuts behind a slow save, then give a different composer focus.
	const { runAction } = await import("../src/lib/actions");
	const patch = link.api.patchSession;
	const calls: unknown[] = [];
	let resume!: () => void;
	const held = new Promise<void>(resolve => { resume = resolve; });
	link.api.patchSession = async (id: string, change: object) => {
		calls.push([id, change]);
		await held;
		return { ...app.session(id), ...change };
	};
	link.models = ["m", "n"].map(id => ({ id, provider: "p", reasoning: true, configured: true }));
	ctx.serverPrefs.favModels = ["p\0m", "p\0n"];
	const conversation = app.conversation;
	app.conversation = null;
	runAction("cycleThinking");
	await tick();
	assert.equal(calls.length, 1);
	runAction("cycleThinking");
	runAction("cycleModel");
	app.activeId = "other";
	resume();
	await tick();
	assert.deepEqual(calls, [["s", { thinkingLevel: "high" }], ["s", { thinkingLevel: "xhigh" }], ["s", { provider: "p", model: "n", thinkingLevel: "medium" }]]);
	assert.equal(app.session("other")?.thinkingLevel, "medium");
	app.activeId = "s";
	// Cycle through supported levels and wrap from the latest saved level.
	calls.length = 0;
	link.models = [{ id: "n", provider: "p", reasoning: true, configured: true, thinkingLevels: ["low", "medium", "high"] }];
	for (let i = 0; i < 3; i++) runAction("cycleThinking");
	await tick();
	assert.deepEqual(calls, ["high", "low", "medium"].map(thinkingLevel => ["s", { thinkingLevel }]));
	calls.length = 0;
	for (const thinkingLevels of [["low"], ["low", "low"]]) {
		link.models = [{ id: "n", provider: "p", reasoning: true, configured: true, thinkingLevels }];
		runAction("cycleThinking");
		await tick();
		assert.deepEqual(calls, []);
	}
	link.models = [{ id: "n", provider: "p", serviceTiers: ["priority"] }];
	for (let i = 0; i < 3; i++) runAction("cycleSpeed");
	await tick();
	assert.deepEqual(calls, ["default", "priority", null].map(serviceTier => ["s", { serviceTier }]));
	calls.length = 0;
	const catalog = link.api.catalogTiers;
	link.models = [{ id: "n", provider: "p", tierCatalogId: "catalog/n" }];
	link.api.catalogTiers = async (model: string) => {
		assert.equal(model, "catalog/n");
		return { tiers: ["flex"] };
	};
	runAction("cycleSpeed");
	await tick();
	assert.deepEqual(calls, [["s", { serviceTier: "flex" }]]);
	link.api.catalogTiers = catalog;
	app.conversation = conversation;
	link.api.patchSession = patch;
	link.models = [];
	ctx.serverPrefs.favModels = [];
	link.data.sessions = [source, { ...source, id: "other", name: "other" }];
	// W1: neither a preview nor an open (even the same session id on another server) moves the command target.
	app.openMention({ kind: "session", id: "other" }, { direct: false });
	app.openMention({ kind: "session", server: "a", id: "s" }, { direct: true });
	assert.deepEqual(routes, [["b", "other", true], ["a", "s", false]]);
	assert.equal(app.chatPeek, null);
	await runCommand("stop");
	assert.deepEqual(stops, ["s"]);
	for (const input of ["/clear", "./clear", "/close", "/rm", "/reopen", "/cwd /foo"]) {
		const parsed = parseSlash(input)!;
		assert(parsed.cmd.disabledReason);
		await parsed.cmd.run(parsed.arg);
	}
	await app.clearChatInPane();
	assert.equal(app.palette, null);
	assert.deepEqual(writes, []);
	assert.equal(await app.fork("s"), false); // simulated main unavailable
	assert.deepEqual(routes.at(-1), ["b", "d"]);
	routes.length = 0;
	// W3: server books follow global events, but a command must not assume that the book is current.
	assert.equal(app.goals.of("b", "s")?.tokenBudget, 15);
	assert.equal(app.goals.of("a", "s"), null);
	goals = [{ ...old, objective: "edited" }];
	emit(null, "goals_updated");
	emit(null, "schedules_updated");
	await Bun.sleep(350);
	assert.equal(app.goals.of("b", "s")?.objective, "edited");
	assert.equal(schedules, 2);
	app.goals.patch("b", "s", null);
	await runCommand("goal", "new objective");
	assert.equal(app.goalDialog, "s");
	assert.equal(app.goals.of("b", "s")?.status, "budget_limited");
	app.goalDialog = null;
	goals = [{ ...old, goalId: "replacement" }];
	await runCommand("goal", "clear");
	assert.equal(app.goalDialog, "s");
	assert(!sameGoal(old, { ...old, tokenBudget: 25 }));
	assert(sameGoal(old, { ...old, tokensUsed: 25 }));
	app.goalDialog = null;
	app.goals.patch("b", "s", null);
	readFailed = true;
	await runCommand("goal", "do not overwrite");
	assert.deepEqual(writes, []);
	readFailed = false;
	goals = [];
	const stale = runCommand("goal", "changed during fetch");
	app.goals.patch("b", "s", old);
	await stale;
	assert.deepEqual(writes, []);
	assert.equal(app.goals.of("b", "s")?.tokenBudget, 15);
	app.goalDialog = null;
	app.goals.patch("b", "s", null);
	await runCommand("goal", "fresh");
	assert.deepEqual(writes, [["s", { objective: "fresh" }]]);
	// W5: no acknowledgement or memory-only queue, even for the steer and follow-up paths.
	emit("s", "compaction_started");
	for (const result of [await app.send("held"), await app.steer("held"), await app.queue("held")]) assert.equal(result, false);
	assert.equal(app.chat?.held.length, 0);
	emit("s", "compaction_finished");
	assert.deepEqual(sends, []);
	// W2: late choice during destination load wins. A failed navigation after POST must not invite a resend.
	assert(await app.chooseChatModel({ provider: dest.provider, model: dest.model }, "s"));
	let release!: () => void;
	loading = () => new Promise(resolve => { release = resolve; });
	const pending = app.send("first");
	await tick();
	data.set(K.nextConnections, "{}");
	// The browser has not delivered the corresponding storage event yet.
	release();
	assert.equal(await pending, false);
	assert.deepEqual(sends, []);
	loading = undefined;
	assert(await app.chooseChatModel({ provider: dest.provider, model: dest.model }, "s"));
	sendFailed = true;
	assert.equal(await app.send("first"), false);
	assert.equal(app.nextConnection("s")?.destination, "d");
	assert.equal(app.continuedIn, null);
	sendFailed = false;
	assert(await app.send("first"));
	assert.equal(handoffs, 2); // stale choice + failed upload; the retry reused the second session
	assert.equal(app.continuedIn, "d");
	assert.deepEqual(routes, [["b", "d"]]);
	assert.equal(app.activeId, "s");
	assert.equal(app.serverId, "b");
	assert.equal(app.focusedSessionId, "s");
	assert.equal(app.chatOf("d"), null);
	assert.equal(await app.send("wrong route", [], "d"), false);
	emit("s", "run_started");
	assert.equal(app.chat?.running, true);
	assert(await app.send("second"));
	assert.deepEqual(sends, ["d", "s"]);
	// W7: even a 404 during refresh must leave the route and retry affordance intact.
	loadFailed = true;
	await app.ensureChat("s", true);
	assert(app.chat?.notFound && app.chat.loadError);
	assert.equal(data.get(`${K.active}.b`), JSON.stringify("other"));
	loadFailed = false;
	await app.ensureChat("s", true);
	assert.equal(app.chat?.loadError, "");
	// A finished chat the lists do not hold is read first, so its notice names it; a deleted one gives no notice.
	const read = link.api.getSession;
	link.api.getSession = async (id: string) => {
		if (id === "deleted") throw new ApiError(404, "not_found", "gone");
		if (id === "offline") throw new Error("offline");
		return { ...source, id, title: "Unlisted title", status: {}, usage: {} };
	};
	for (const id of ["unlisted", "deleted", "offline", "again"]) {
		ctx.announce(link, id, "done");
		if (id === "again") link.data.running.again = true; // a new run started while it was read
	}
	assert.equal(app.feedback.notices.length, 0);
	await tick();
	assert.deepEqual(app.feedback.notices.map(n => n.sid).sort(), ["offline", "unlisted"]);
	assert.equal(app.sessionAny("unlisted", "b")?.title, "Unlisted title");
	app.feedback.dismissServerNotices("a");
	assert.equal(app.feedback.notices.length, 2);
	app.feedback.dismissServerNotices("b");
	assert.equal(app.feedback.notices.length, 0);
	link.api.getSession = read;
	// Clear from a live preview in the main window cannot clear the active chat underneath it either.
	ctx.conversation = null;
	app.chatPeek = { server: "b", session: "other" };
	assert(parseSlash("/clear")?.cmd.disabledReason);
	await app.clearChatInPane();
	assert.equal(writes.length, 1);
	app.chatPeek = null;
	const linkB = link;
	link.data.running = {};
	ctx.links = { ...ctx.links, a: new ServerLink({ id: "a", baseUrl: "https://a.invalid", name: "a", token: "" }, link.hooks) };
	// What was asked for on one server must not touch the view of the one opened before the answer came.
	const away = async (work: () => Promise<unknown>) => {
		app.serverId = "b";
		app.activeId = "s";
		const running = work();
		app.serverId = "a";
		app.activeId = null;
		await running;
		assert.equal(app.activeId, null);
		assert.equal(app.prefill, null);
		assert.equal(ctx.links.a.data.sessions.length, 0);
		assert.equal(ctx.links.a.data.terminals.length, 0);
		app.serverId = "b";
		app.activeId = "s";
	};
	Object.assign(link.api, {
		createSession: async () => { await tick(); return { ...source, id: "made" }; },
		createTerminal: async () => { await tick(); return { id: "term", cwd: "/", title: "t" }; },
		forkSession: async () => { await tick(); return { ...source, id: "branch" }; },
		createGroup: async (g: object) => { await tick(); return { id: "g", name: "g", ...g }; },
		groups: async () => linkB.data.groups,
	});
	await away(() => app.splitPane("s", "right"));
	assert(link.sessionById.has("made"));
	await away(() => app.openTerminal());
	assert(link.data.terminals.some((x: { id: string }) => x.id === "term"));
	await away(() => app.branchEdit("s", 3, "rewrite me"));
	assert(link.sessionById.has("branch"));
	await away(() => app.groupWith("s", "other"));
	// The same branch without leaving hands the text to the new chat.
	await app.branchEdit("s", 3, "rewrite me");
	assert.equal(app.activeId, "branch");
	assert.equal(app.prefill, "rewrite me");
	app.prefill = null;
	// A push does not name its server: the saved one that has the chat is opened.
	const opened: unknown[] = [], openAny = app.openAny, openAnyOn = app.openAnyOn;
	app.openAny = async (id: string) => { opened.push(id); };
	app.openAnyOn = (async (server: string, id: string) => { opened.push([server, id]); }) as typeof app.openAnyOn;
	app.serverId = "a";
	await app.openFromNotification("other");
	ctx.links.a.api = { getSession: async () => { throw new ApiError(404, "not_found", "no"); } };
	await app.openFromNotification("far");
	app.serverId = "b";
	await app.openFromNotification("s");
	assert.deepEqual(opened, [["b", "other"], ["b", "far"], ["b", "s"]]);
	Object.assign(app, { openAny, openAnyOn });
	// Main-window tiling follows only its own server's detached sessions, not the persisted group.
	const { separate } = await import("../src/lib/session-windows.svelte");
	const { pair, panesOf } = await import("../src/lib/layout");
	const { viewport } = await import("../src/lib/viewport.svelte");
	app.activeId = "s";
	link.data.groups = [{ id: "g", layout: pair("s", "other") }];
	const group = app.activeGroup!;
	separate.add(JSON.stringify(["a", "other"]));
	assert.equal(app.splitLayout(group), group.layout);
	separate.add(JSON.stringify(["b", "other"]));
	assert.deepEqual(panesOf(app.splitLayout(group)), ["s"]);
	assert.deepEqual(app.shownIds, ["s"]);
	assert.deepEqual(app.visibleIds, ["s"]);
	viewport.narrow = true;
	assert.equal(app.splitLayout(group), group.layout);
	viewport.narrow = false;
	app.toggleFull("g");
	assert.equal(app.splitLayout(group), group.layout);
	app.toggleFull("g");
	separate.add(JSON.stringify(["b", "s"]));
	assert.equal(app.splitLayout(group), group.layout); // keep dock controls when all panes are out
	separate.clear();
	assert.deepEqual(app.shownIds, ["s", "other"]);
	assert.deepEqual(app.visibleIds, ["s", "other"]);
	assert.equal(JSON.stringify(group.layout), JSON.stringify(pair("s", "other")));
	// A cold reconnect drops idle transcripts that missed turns; one holding the user's input stays.
	app.activeId = "s";
	link.data.groups = [];
	await app.ensureChat("s", true);
	await app.ensureChat("other");
	await app.ensureChat("made");
	app.chatOf("made")!.held.push({ text: "waiting", images: [], files: [], at: 1 } as never);
	void ctx.attach(link, false);
	await tick();
	assert.equal(app.chatOf("other"), null);
	assert(app.chatOf("made") && app.chatOf("s"));
	end();
}

async function windows() {
	const desktop = mode === "desktop", mobile = mode === "mobile", phone = mode === "phone";
	const opened: any[] = [], ipc: string[] = [], routes: unknown[] = [];
	let ready = false, flushes = 0, fail = false;
	const url = new URL("https://audit.invalid/app");
	const host = Object.assign(new EventTarget(), {
		location: url, opener: null, focus() {}, open() {
			const w = { closed: false, focus() {}, close() { this.closed = true; }, prepareDock: async () => ready };
			opened.push(w);
			return w;
		},
		...(desktop || mobile ? { __TAURI_INTERNALS__: { invoke: async (_: string, args: { action: string }) => {
			ipc.push(args.action);
			if (fail) throw new Error("IPC failed");
		} } } : {}),
	});
	define("window", host);
	define("location", url);
	define("document", Object.assign(new EventTarget(), { hidden: false, referrer: "", documentElement: {} }));
	define("navigator", { userAgent: mobile ? "Android" : "Browser", platform: "Linux" });
	define("$state", (value: unknown) => value);
	define("matchMedia", (q: string) => ({ matches: phone && q.includes("600px"), addEventListener() {} }));
	const { routeWindow, graphFragment, inWindow, watchWindows, prepareUpdateWindows } = await import("../src/lib/session-windows.svelte");
	const { registerDraftWriter } = await import("../src/lib/composer/draft-flush");
	let canFlush = false;
	registerDraftWriter(() => JSON.stringify(["a", "s"]), async () => { flushes++; await tick(); return canFlush; });
	const route = { server: "a", session: "s" }, other = { server: "b", session: "s" };
	const stop = watchWindows((server, session, action) => { routes.push([server, session, action]); return true; });
	if (phone || mobile) {
		assert(!await routeWindow("open", route));
		assert.equal(opened.length + ipc.length, 0);
		stop();
		return;
	}
	const owner = new URLSearchParams(graphFragment.split("?")[1]).get("owner");
	const remote = new BroadcastChannel("pipaya.sessions");
	let ack = false;
	remote.onmessage = ({ data: m }) => {
		if (m.action === "prepare") remote.postMessage({ owner, action: "ack", requestId: m.requestId, ok: ready });
		if (m.action === "ack" && m.requestId === "child") ack = m.ok;
	};
	assert(!await routeWindow("open", route));
	assert.equal(opened.length + ipc.length, 0);
	assert(!inWindow("a", "s"));
	canFlush = true;
	assert(await routeWindow("open", route));
	assert.equal(flushes, 2);
	remote.postMessage({ owner, action: "ready", route });
	remote.postMessage({ owner: "other-tab", action: "ready", route: other });
	for (let i = 0; !inWindow("a", "s") && i < 100; i++) await tick();
	assert(inWindow("a", "s") && !inWindow("b", "s"));
	assert(!await routeWindow("dock", route)); // child is uploading or draft flush failed
	assert.equal(routes.length, 0);
	if (desktop) assert(!await prepareUpdateWindows());
	ready = true;
	if (desktop) {
		assert(await prepareUpdateWindows());
		assert.deepEqual(ipc, ["open"]);
		remote.postMessage({ owner, action: "flush", route, requestId: "child" });
		for (let i = 0; !ack && i < 100; i++) await tick();
		assert(ack);
		assert.equal(flushes, 3);
		ack = false;
		fail = true;
		assert(!await routeWindow("dock", route));
		assert(inWindow("a", "s"));
		// A failed dock leaves the window live, but must not schedule it for the next launch.
		assert.equal(storage.getItem("pipaya.window.layout"), null);
		fail = false;
		assert(await routeWindow("dock", route));
		assert.deepEqual(ipc, ["open", "dock", "dock"]);
		assert(!inWindow("a", "s")); // no pagehide / gone was sent
		remote.postMessage({ owner, action: "ready", route: other });
		remote.postMessage({ owner, action: "dock", route: other, requestId: "child" });
		for (let i = 0; !ack && i < 50; i++) await tick();
		assert(ack);
		assert.deepEqual(routes.at(-1), ["b", "s", "dock"]);
		assert(!inWindow("b", "s"));
	} else {
		assert(await routeWindow("open", route));
		assert(await routeWindow("open", other));
		assert.equal(opened.length, 2);
		assert(await routeWindow("peek", other));
		assert(!opened[1].closed);
		assert(await routeWindow("dock", route));
		assert(opened[0].closed && !opened[1].closed);
		opened[1].close(); // no pagehide from a popup closed before startup
		for (let i = 0; inWindow("b", "s") && i < 200; i++) await tick();
		assert(!inWindow("b", "s"));
		assert.deepEqual(routes, [["b", "s", "peek"], ["a", "s", "dock"]]);
	}
	stop();
	remote.close();
}

if (mode === "conversation") await conversation();
else await windows();
assert.equal(network, 0);
process.exit(0);
