/** Jumps to a chat on another server, against the real store. Run as a child process by cross-server-jump.test.ts. */
import assert from "node:assert/strict";

const define = (key: string, value: unknown) => Object.defineProperty(globalThis, key, { configurable: true, value });
const data = new Map<string, string>();
const storage = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => data.set(k, v), removeItem: (k: string) => data.delete(k) };
define("localStorage", storage);
define("sessionStorage", storage);
define("fetch", async () => { throw new Error("Unexpected network access"); });
const { compileModule } = await import("svelte/compiler");
const { default: ts } = await import("typescript");
Bun.plugin({ name: "jump-runes", setup(builder) {
	builder.onLoad({ filter: /\.svelte\.ts$/ }, async ({ path }) => {
		const source = ts.transpileModule(await Bun.file(path).text(), { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext } }).outputText;
		return { contents: compileModule(source, { filename: path, generate: "client" }).js.code, loader: "js" };
	});
	builder.onResolve({ filter: /^@shared\// }, ({ path }) => ({ path: `${import.meta.dir}/../../server/src/shared/${path.slice(8)}.ts` }));
} });
const { app } = await import("../src/lib/store.svelte");
const { ServerLink } = await import("../src/lib/server-link.svelte");
const { ApiError } = await import("../src/lib/api");
define("window", new EventTarget());
define("document", { visibilityState: "hidden", hasFocus: () => false });
ServerLink.prototype.start = () => {};
ServerLink.prototype.ensureConnected = async () => {};

const ctx = app as any;
const tick = () => Bun.sleep(5);
const session = (id: string, closed = false) => ({ id, name: id, title: id, cwd: "/f", provider: "p", model: "m", thinkingLevel: "medium", closed });
const toasts: { text: string; action?: { run: () => void } }[] = [];
ctx.toast = (text: string, _tone: string, _sid: unknown, action?: { run: () => void }) => toasts.push({ text, action });
ctx.warmChat = () => {};
for (const name of ["ensureChat", "attachSettings", "refreshServerExtensions", "syncLocales"]) ctx[name] = async () => {};
ctx.servers = ["a", "b"].map((id) => ({ id, baseUrl: `https://${id}.invalid`, name: id, token: "x" }));
ctx.syncLinks();

/** What each server answers for a session its lists do not hold. */
const remote: Record<string, Record<string, ReturnType<typeof session>>> = { a: {}, b: {} };
let offline = false;
let gate: Promise<void> | undefined;
const lists = (id: string) => { ctx.links[id].data.sessions = [session(`${id}1`)]; ctx.links[id].data.closedSessions = []; };
for (const id of ["a", "b"]) {
	const link = ctx.links[id];
	const api = {
		getSession: async (sid: string) => {
			await gate;
			if (offline) throw new ApiError(0, "network", "offline");
			const found = remote[id]![sid];
			if (!found) throw new ApiError(404, "not_found", "gone");
			return { ...found };
		},
		patchSession: async (sid: string) => ({ ...remote[id]![sid]!, closed: false }),
	};
	link.boundedApi = () => api;
	link.api.getSession = api.getSession;
	link.api.patchSession = api.patchSession;
	link.refreshWorkspace = async () => {};
	link.net = "online";
}
async function reset() {
	for (const id of ["a", "b"]) { lists(id); ctx.links[id].loaded = ctx.links[id].listed = true; remote[id] = {}; }
	offline = false;
	gate = undefined;
	ctx.openServer("a", true);
	await app.openSession("a1");
	await tick();
	toasts.length = 0;
}
const at = (server: string, id: string | null) => assert.deepEqual([app.serverId, app.activeId], [server, id]);

const cases: Record<string, () => Promise<void>> = {
	async coldRestore() {
		const link = ctx.links.b;
		link.loaded = false;
		data.set("pipaya.active.b", JSON.stringify("b1"));
		app.openServer("b");
		at("b", null);
		assert.equal(app.restoringPane, true);
		assert.equal(await app.send("not a new chat"), false);
		assert.equal(app.isSending(null), false);
		link.loaded = true;
		assert.equal(app.restoringPane, true, "the stream is not ready yet");
		await ctx.attach({ id: link.id }); // stale connection for the same server
		assert.equal(app.restoringPane, true);
		await ctx.attach(link);
		at("b", "b1");
		assert.equal(app.restoringPane, false);
	},
	async missingRestoreSettlesOnce() {
		const link = ctx.links.b;
		data.set("pipaya.active.b", JSON.stringify("gone"));
		app.openServer("b");
		at("b", null);
		assert.equal(app.restoringPane, false);
		// A later sync must not replace this new draft with a stale target.
		link.data.sessions.push(session("gone"));
		await ctx.attach(link, true);
		at("b", null);
		await ctx.attach(link);
		at("b", null);
	},
	async blankAndExplicitNavigation() {
		const link = ctx.links.b;
		link.loaded = false;
		data.delete("pipaya.active.b");
		app.openServer("b");
		assert.equal(app.restoringPane, false);
		data.set("pipaya.active.b", JSON.stringify("b1"));
		app.openServer("b", true);
		assert.equal(app.restoringPane, true);
		link.net = "offline";
		app.newChat();
		assert.equal(app.restoringPane, false);
		link.net = "online";
		link.loaded = true;
		await ctx.attach(link);
		at("b", null);
	},
	async crossServerCopyFailsDuringRestore() {
		const link = ctx.links.b;
		link.loaded = false;
		data.set("pipaya.active.b", JSON.stringify("b1"));
		app.openServer("b");
		let release!: () => void;
		const wait = new Promise<void>(r => { release = r; });
		ctx.links.a.api.copySettings = async () => { await wait; throw new Error("refused"); };
		const copy = app.startWithSettings("a1", "a");
		link.loaded = true;
		await ctx.attach(link);
		assert.equal(app.restoringPane, true);
		release();
		await copy;
		assert.equal(app.restoringPane, false);
		at("b", null);
	},
	async folderSupersedesCreationDuringRestore() {
		const link = ctx.links.b;
		link.loaded = false;
		data.set("pipaya.active.b", JSON.stringify("b1"));
		app.openServer("b");
		let release!: () => void;
		const wait = new Promise<void>(r => { release = r; });
		link.api.copySettings = async () => { await wait; return session("made"); };
		const copy = app.startWithSettings("b1");
		link.loaded = true;
		await ctx.attach(link);
		assert.equal(app.restoringPane, true);
		assert.equal(app.changeWorkdir("selected"), true);
		assert.equal(app.restoringPane, false);
		release();
		await copy;
		await ctx.attach(link, true);
		at("b", null);
		assert.equal(app.workdir, "selected");
		assert.ok(link.sessionById.has("made"));
	},
	async listed() { ctx.openNoticeSession("b1", "b"); await tick(); at("b", "b1"); },
	async unlisted() { remote.b!.old = session("old"); ctx.openNoticeSession("old", "b"); await tick(); at("b", "old"); assert.equal(toasts.length, 0); },
	async closed() { remote.b!.shut = session("shut", true); ctx.openNoticeSession("shut", "b"); await tick(); at("b", "shut"); },
	async deleted() { ctx.openNoticeSession("no", "b"); await tick(); at("b", null); assert.equal(toasts.length, 1); assert.equal(toasts[0]!.action, undefined); },
	async unreachableThenRetry() {
		remote.b!.old = session("old"); offline = true;
		ctx.openNoticeSession("old", "b"); await tick();
		assert.equal(toasts.length, 1);
		assert.equal(app.restoringPane, false);
		offline = false; toasts[0]!.action!.run(); await tick(); at("b", "old");
	},
	async userMovesOnDuringLookup() {
		remote.b!.old = session("old"); let open!: () => void; gate = new Promise((r) => { open = r; });
		ctx.openNoticeSession("old", "b"); await tick();
		assert.equal(app.restoringPane, true);
		await app.openSession("b1"); open(); await tick();
		assert.equal(app.restoringPane, false);
		at("b", "b1"); assert.equal(toasts.length, 0);
	},
	async restoredChatIsNotLookedUp() {
		remote.b!.old = session("old"); ctx.openServer("b", true); await tick();
		assert.equal(toasts.length, 0);
	},
	async pushWithoutServer() { remote.b!.old = session("old"); await app.openFromNotification("old"); await tick(); at("b", "old"); },
	async pushListedElsewhere() { await app.openFromNotification("b1"); await tick(); at("b", "b1"); },
	async pushDeletedEverywhere() { await app.openFromNotification("no"); at("a", "a1"); assert.equal(toasts.length, 1); },
	async pushUserMovesOn() {
		remote.b!.old = session("old"); let open!: () => void; gate = new Promise((r) => { open = r; });
		const jump = app.openFromNotification("old"); await tick(); app.newChat(); open(); await jump; await tick(); at("a", null);
	},
	async pushBeforeListsAreRead() {
		remote.a!.old = session("old"); const link = ctx.links.a; link.loaded = false;
		await app.openFromNotification("old"); lists("a"); // the first read replaces what the lookup added
		link.loaded = true; link.hooks.ready(link, false); await tick(); at("a", "old");
	},
};
for (const [name, run] of Object.entries(cases)) {
	await reset();
	try { await run(); } catch (e) { console.error(`case ${name}`); throw e; }
}
console.log(`ok ${Object.keys(cases).length}`);
process.exit(0);
