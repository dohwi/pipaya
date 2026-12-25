/** Reopening the server already in view, against the real store. Run as a child process by reopen-server.test.ts. */
import assert from "node:assert/strict";
import type { ChatState } from "../src/lib/chat.svelte";

const define = (key: string, value: unknown) => Object.defineProperty(globalThis, key, { configurable: true, value });
const data = new Map<string, string>();
const storage = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => data.set(k, v), removeItem: (k: string) => data.delete(k) };
define("localStorage", storage);
define("sessionStorage", storage);
define("fetch", async () => { throw new Error("Unexpected network access"); });
const { compileModule } = await import("svelte/compiler");
const { default: ts } = await import("typescript");
Bun.plugin({ name: "reopen-runes", setup(builder) {
	builder.onLoad({ filter: /\.svelte\.ts$/ }, async ({ path }) => {
		const source = ts.transpileModule(await Bun.file(path).text(), { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext } }).outputText;
		return { contents: compileModule(source, { filename: path, generate: "client" }).js.code, loader: "js" };
	});
	builder.onResolve({ filter: /^@shared\// }, ({ path }) => ({ path: `${import.meta.dir}/../../server/src/shared/${path.slice(8)}.ts` }));
} });
const { app } = await import("../src/lib/store.svelte");
const { ServerLink } = await import("../src/lib/server-link.svelte");
define("window", new EventTarget());
define("document", { visibilityState: "hidden", hasFocus: () => false });
ServerLink.prototype.start = () => {};
ServerLink.prototype.ensureConnected = async () => {};

const ctx = app as any;
const tick = () => Bun.sleep(5);
const session = (id: string, closed = false) => ({ id, name: id, title: id, cwd: "/f", provider: "p", model: "m", thinkingLevel: "medium", closed });
ctx.toast = () => {};
ctx.warmChat = () => {};
for (const name of ["ensureChat", "attachSettings", "refreshServerExtensions", "syncLocales"]) ctx[name] = async () => {};
ctx.servers = ["a", "b"].map((id) => ({ id, baseUrl: `https://${id}.invalid`, name: id, token: "x" }));
ctx.syncLinks();

/** The reads each server's current connection received, so a test can tell which Api a chat went through. */
interface Probe { apis: any[]; tailSignals: AbortSignal[]; sent: string[]; loadGate?: Promise<void> }
const probes: Record<string, Probe> = {};
const patch = () => {
	for (const id of ["a", "b"]) {
		const link = ctx.links[id];
		probes[id] ??= { apis: [], tailSignals: [], sent: [] };
		const probe = probes[id]!;
		const api = link.api;
		probe.apis.push(api);
		// A read through this connection records the signal it carries, so a test can tell whether it was abandoned.
		api.scoped = (signal: AbortSignal) => ({
			...api,
			tailMessages: async () => {
				probe.tailSignals.push(signal);
				await probe.loadGate;
				return [];
			},
		});
		api.tailMessages = async () => {
			await probe.loadGate;
			return [];
		};
		api.getSession = async (sid: string) => ({ ...session(sid), status: { running: false, pendingToolCalls: [], pendingQuestions: 0, streamingMessage: null, queuedMessages: [] }, usage: null, context: null, compaction: null });
		api.questions = async () => [];
		api.sessionCheckpoints = async () => ({ turns: [] });
		api.serverExtensionEntries = async () => [];
		api.send = async (_sid: string, text: string) => { probe.sent.push(text); await probe.loadGate; return { accepted: "prompt" }; };
		api.abort = async () => ({ aborted: true });
		api.patchSession = async (sid: string) => ({ ...session(sid), closed: false });
		link.boundedApi = () => api;
		link.refreshWorkspace = async () => {};
		link.net = "online";
	}
};
patch();
const lists = (id: string) => { ctx.links[id].data.sessions = [session(`${id}1`)]; ctx.links[id].data.closedSessions = []; };
for (const id of ["a", "b"]) { lists(id); ctx.links[id].loaded = ctx.links[id].listed = true; }

const localInput = (chat: any, text: string) => chat.held.push({ interactive: true, text, images: [], files: [], at: Date.now() });
/** Compare without dumping a whole ChatState into the log. */
const same = (actual: unknown, expected: unknown, what: string) => assert.ok(Object.is(actual, expected), `${what} (${actual === undefined || actual === null ? String(actual) : typeof actual})`);
const describe = (chat: any) => (chat ? { held: chat.held.length, restored: chat.restored.map((m: any) => m.text), dropped: chat.dropped.length } : "no chat object");

/** Open the store on server a, then install a ready transcript of a1 built on its current connection. */
async function start(): Promise<ChatState> {
	probes.a = { apis: [], tailSignals: [], sent: [] };
	probes.b = { apis: [], tailSignals: [], sent: [] };
	ctx.servers = ["a", "b"].map((id) => ({ id, baseUrl: `https://${id}.invalid`, name: id, token: "x" }));
	ctx.syncLinks();
	patch();
	ctx.openServer("a", true);
	await app.openSession("a1");
	await tick();
	const chat: ChatState = ctx.chatState("a1", ctx.links.a.api); // as the store opens it, status callback included
	chat.ready = true;
	ctx.chats = { a1: chat };
	ctx.activeId = "a1";
	ctx.parkedFor = "a";
	return chat;
}

const results: Record<string, unknown> = {};
const cases: Record<string, () => Promise<void>> = {
	/** The same connection: the transcript stays the very object (what resumes after an await holds it). */
	async sameConnectionKeepsTheObject() {
		const chat = await start();
		localInput(chat, "typed during compaction");
		const api = ctx.links.a.api;
		ctx.openServer("a", true);
		await tick();
		same(ctx.chats.a1, chat, "the same ChatState object");
		assert.deepEqual(describe(ctx.chats.a1), { held: 1, restored: [], dropped: 0 });
		assert.equal(ctx.activeId, "a1");
		same(probes.a!.apis.at(-1), api, "no new connection");
		results.sameConnectionKeepsTheObject = describe(chat);
	},

	/** A rotated token rebuilds the link and Api: the input survives and later reads go through the new Api. */
	async rotatedTokenKeepsTheInput() {
		const chat = await start();
		localInput(chat, "typed during compaction");
		chat.restored.push({ text: "stopped earlier", images: [], files: [], at: Date.now() });
		const before = ctx.links.a.api;
		ctx.updateServer("a", { token: "y" });
		await tick();
		same(ctx.chats.a1, chat, "the same ChatState object");
		assert.notEqual(ctx.links.a.api, before, "a new connection");
		assert.equal((chat as any).api, ctx.links.a.api, "later requests go through the new Api");
		assert.deepEqual(describe(chat), { held: 0, restored: ["stopped earlier", "typed during compaction"], dropped: 0 });
		results.rotatedTokenKeepsTheInput = describe(chat);
	},

	/** A new address may be another server: what waited behind a compaction is handed back, never sent on its own. */
	async rotatedAddressKeepsTheInput() {
		const chat = await start();
		localInput(chat, "waiting");
		ctx.updateServer("a", { baseUrl: "https://a2.invalid" });
		await tick();
		same(ctx.chats.a1, chat, "the transcript is kept");
		assert.deepEqual(describe(chat), { held: 0, restored: ["waiting"], dropped: 1 - 1 });
		assert.deepEqual(probes.a!.sent, [], "nothing was sent through the new address");
		results.rotatedAddressKeepsTheInput = describe(chat);
	},

	/** Nothing of the user's in it: it stays on screen all the same, also while the new address does not answer. */
	async aChangedConnectionKeepsWhatIsOnScreen() {
		for (const patch of [{ token: "y" }, { baseUrl: "https://a2.invalid" }]) {
			const chat = await start();
			ctx.updateServer("a", patch);
			await tick();
			assert.equal(ctx.links.a.loaded, false, "the new connection has not read anything yet");
			same(ctx.chats.a1, chat, "the same ChatState object");
			assert.equal(ctx.activeId, "a1");
			same((chat as any).api, ctx.links.a.api, "it reads through the new Api");
		}
		results.aChangedConnectionKeepsWhatIsOnScreen = "kept";
	},

	/** A later compaction on the new connection: what waits behind it goes out when a status read says it is over. */
	async aStatusReadStillSendsWhatWaited() {
		const chat = await start();
		ctx.updateServer("a", { token: "y" });
		patch();
		localInput(chat, "typed during a later compaction");
		ctx.links.a.data.running.a1 = true;
		await chat.catchUp();
		await tick();
		assert.deepEqual(probes.a!.sent, ["typed during a later compaction"], "sent once, through the new connection");
		assert.equal(ctx.links.a.data.running.a1, false, "the sidebar follows the read too");
		results.aStatusReadStillSendsWhatWaited = { sent: probes.a!.sent };
	},

	/** Imported settings bring another token for the open server, without opening it again. */
	async importedSettingsMoveTheOpenChat() {
		for (const mode of ["overwrite", "merge"] as const) {
			const chat = await start();
			if (mode === "merge") ctx.updateServer("a", { token: "" }); // merging only fills in a missing token
			localInput(chat, "waiting");
			const before = ctx.links.a.api;
			const bundle = app.exportClientTransfer(true);
			bundle.servers.find((s) => s.baseUrl === "https://a.invalid")!.token = "imported";
			delete bundle.language; // language, theme and zoom need a page
			ctx.prefs.applyFull = () => {};
			app.applyClientTransfer(bundle, mode);
			await tick();
			assert.notEqual(ctx.links.a.api, before, `${mode}: a new connection`);
			same(ctx.chats.a1, chat, `${mode}: the same ChatState object`);
			same((chat as any).api, ctx.links.a.api, `${mode}: it reads through the new Api`);
			assert.deepEqual(describe(chat), { held: 0, restored: ["waiting"], dropped: 0 }, mode);
		}
		results.importedSettingsMoveTheOpenChat = "moved";
	},

	/** The new address is another server, which does not know the chat: what was not sent is there once it is corrected. */
	async aWrongAddressDoesNotLoseTheInput() {
		const chat = await start();
		localInput(chat, "waiting");
		ctx.updateServer("a", { baseUrl: "https://wrong.invalid" });
		const { ApiError } = await import("../src/lib/api");
		const notFound = async () => { throw new ApiError(404, "not_found", "session"); };
		Object.assign(ctx.links.a.api, { scoped: undefined, tailMessages: notFound, getSession: notFound });
		await Object.getPrototypeOf(ctx).ensureChat.call(ctx, "a1", true);
		assert.equal(ctx.activeId, null, "a chat this server does not have is not shown");
		same(ctx.chats.a1, chat, "but kept");
		ctx.updateServer("a", { baseUrl: "https://a.invalid" });
		patch();
		await Object.getPrototypeOf(ctx).ensureChat.call(ctx, "a1", true);
		assert.equal(chat.notFound, false);
		assert.deepEqual(describe(ctx.chats.a1), { held: 0, restored: ["waiting"], dropped: 0 });
		results.aWrongAddressDoesNotLoseTheInput = describe(chat);
	},

	/** A server that is not in view gets another token: the input in its parked chats survives as well. */
	async aParkedServerKeepsItsInput() {
		const chat = await start();
		localInput(chat, "waiting");
		ctx.openServer("b", true);
		ctx.updateServer("a", { token: "y" });
		ctx.openServer("a", true);
		await tick();
		same(ctx.chats.a1, chat, "the parked transcript came back");
		same((chat as any).api, ctx.links.a.api, "it reads through the new Api");
		assert.deepEqual(describe(chat), { held: 0, restored: ["waiting"], dropped: 0 });
		results.aParkedServerKeepsItsInput = describe(chat);
	},

	/** A read still on the old connection must not land in the kept transcript (no stream or timer left behind). */
	async replacedChatsAbandonTheirReads() {
		const chat = await start();
		localInput(chat, "mid-flight");
		probes.a!.loadGate = new Promise<void>(() => {}); // the read never answers
		void chat.load();
		await tick();
		const signals = [...probes.a!.tailSignals];
		assert.ok(signals.length > 0, "a read went out");
		ctx.updateServer("a", { token: "y" });
		await tick();
		same(ctx.chats.a1, chat, "the transcript is kept");
		assert.deepEqual(signals.map((s) => s.aborted), signals.map(() => true), "the old read was aborted");
		results.replacedChatsAbandonTheirReads = { reads: signals.length, aborted: signals.filter((s) => s.aborted).length };
	},

	/** A send in flight keeps its transcript: the text is not lost while it is on its way. */
	async inFlightSendKeepsItsTranscript() {
		const chat = await start();
		probes.a!.loadGate = new Promise<void>((resolve) => setTimeout(resolve, 50));
		const sending = app.send("on its way", [], "a1");
		await tick();
		assert.equal(ctx.isSending("a1"), true);
		ctx.updateServer("a", { token: "y" });
		await tick();
		same(ctx.chats.a1, chat, "kept while its send is in flight");
		assert.equal(await sending, true);
		assert.equal(ctx.isSending("a1"), false);
		results.inFlightSendKeepsItsTranscript = { same: ctx.chats.a1 === chat };
	},

	/** addServer with a known address calls updateServer and then openServer again: the input still survives both. */
	async addingTheSameAddressTwice() {
		const chat = await start();
		localInput(chat, "typed during compaction");
		ctx.addServer({ name: "a2", baseUrl: "https://a.invalid", token: "z" });
		await tick();
		same(ctx.chats.a1, chat, "kept through updateServer and the openServer after it");
		assert.deepEqual(probes.a!.sent, [], "nothing went out on its own");
		// Either still held (a compaction that goes on) or handed back once, never sent and never counted twice.
		const r = { held: chat.held.length, restored: chat.restored.map((m: any) => m.text), dropped: 0 };
		assert.ok(r.held + r.restored.length === 1, `one copy of the text: ${JSON.stringify(r)}`);
		results.addingTheSameAddressTwice = r;
	},

	/** The same connection keeps the messages held: they still go out when the compaction ends, exactly once. */
	async theSameConnectionStillFlushesOnce() {
		const chat = await start();
		localInput(chat, "waiting for the compaction");
		ctx.openServer("a", true);
		await tick();
		same(ctx.chats.a1, chat, "kept");
		assert.equal(chat.held.length, 1, "still held, not handed back");
		ctx.flushHeld(chat);
		await tick();
		assert.deepEqual(probes.a!.sent, ["waiting for the compaction"], "sent once");
		assert.equal(chat.held.length, 0);
		results.theSameConnectionStillFlushesOnce = { sent: probes.a!.sent };
	},

	/** Switching between two servers is unchanged: the transcript is parked and comes back as the same object. */
	async switchingAwayAndBackIsUnchanged() {
		const chat = await start();
		localInput(chat, "typed during compaction");
		ctx.openServer("b", true);
		await tick();
		same(ctx.chats.a1, undefined, "parked away");
		ctx.openServer("a", true);
		await tick();
		same(ctx.chats.a1, chat, "the parked transcript came back");
		assert.deepEqual(describe(ctx.chats.a1), { held: 1, restored: [], dropped: 0 });
		results.switchingAwayAndBackIsUnchanged = describe(chat);
	},
};

for (const [name, run] of Object.entries(cases)) {
	try {
		await run();
	} catch (e) {
		console.error(`case ${name}`);
		throw e;
	}
}
console.log(JSON.stringify(results));
process.exit(0);
