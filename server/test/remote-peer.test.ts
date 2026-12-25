import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp, type App } from "../src/app.ts";
import { maintainDb, MIGRATIONS, openDb } from "../src/db.ts";
import type { PeerNetworkRequest, PeerOperation, PeerOptions, PeerRejection } from "../src/extensions/types.ts";
import { PEER_OPTIONS, type OutboundPeer } from "../src/peers.ts";
import { askQuestion, builtinAsk, type QuestionManager } from "../src/questions.ts";
import { SessionStore } from "../src/store.ts";
import { TOOL_DEFS, type ToolContext } from "../src/tools.ts";
import { ECHO_MODEL, echoProviderBody, startEchoUpstream } from "./support/openai-upstream.ts";

const root = mkdtempSync(join(tmpdir(), "pipaya-peer-network-"));
const ws = join(root, "work"), cwd = join(ws, "project");
const cfg = { host: "0.0.0.0", port: 0, dataDir: root, dbPath: join(root, "fixture.sqlite"), token: "fixture", workspaceRoot: ws, restrictWorkspace: true, logLevel: "silent" };
const start = () => buildApp(cfg, { home: root, extensionDirs: [], builtinSkills: false });
let app: App, echo: ReturnType<typeof startEchoUpstream>;
const store = () => (app.sessions as unknown as { store: SessionStore }).store;
const peers = () => app.sessions.peers;
const base = { server: "lab", sender: "Tester", senderId: "session-1", hops: 0 };
const source = { id: `${"a".repeat(64)}:primary` };
const request = (op: PeerOperation, name?: string, options?: PeerOptions): PeerNetworkRequest => ({
	action: "manage", ...base, op, name, options, ...(op === "create" || op === "send" ? { message: "hello" } : {}),
});
const run = (op: PeerOperation, name?: string, options?: PeerOptions, id = op as string) => peers().localPeer(request(op, name, options), { id });
const reject = async (promise: Promise<unknown>, code: PeerRejection = "invalid") => {
	await expect(promise).rejects.toMatchObject({ message: code, peerRejection: code });
};
const until = async (ok: () => boolean) => {
	for (let i = 0; i < 300 && !ok(); i++) await Bun.sleep(10);
	expect(ok()).toBe(true);
};
const idle = (id: string) => until(() => !app.sessions.isRunning(id));
const created = async (reply: string) => {
	const name = /^Created @(\w+)/.exec(reply)![1]!;
	const row = store().list({ limit: 100 }).find(r => r.name === name)!;
	await idle(row.id);
	return row;
};

beforeAll(async () => {
	mkdirSync(cwd, { recursive: true });
	echo = startEchoUpstream();
	app = await start();
	for (const [url, payload] of [["/configuration/providers/echo", echoProviderBody(echo.baseUrl)], ["/configuration/defaults", { provider: "echo", model: ECHO_MODEL.id }]] as const) {
		expect((await app.server.inject({ method: "PUT", url, headers: { authorization: "Bearer fixture" }, payload })).statusCode).toBe(200);
	}
});
afterAll(async () => {
	await app?.close();
	echo?.stop();
	rmSync(root, { recursive: true, force: true });
});

const samples: Record<PeerOperation, PeerOptions> = {
	get: {}, abort: {}, close: {}, resume: {}, delete: {}, list_models: {},
	answer: { toolCallId: "call", answer: null }, cancel_queued: { mode: "follow_up", text: "hello" },
	rename: { newName: "R" }, set: { purpose: "review" }, send: { mode: "steer" }, read: { count: 5, detail: true }, create: { cwd },
	group_create: { members: ["A", "B"] }, group_add: { members: ["A"], group: "g" }, group_remove: { members: ["B"], group: "g" }, group_dissolve: { group: "g" },
};

test("every operation: validate source, op, options and types before delivery; qualified addresses never fall through", async () => {
	const { name, id } = await app.sessions.create({});
	const outbound = (r: OutboundPeer) => peers().outbound(id, r);
	const sent: PeerNetworkRequest[] = [];
	const bridge = { hasGroup: (s: string) => s === "lab/conflict", network: async (r: OutboundPeer) => { sent.push(outbound(r)); return "sent"; } };
	const tool = TOOL_DEFS.peer!.create(ws, undefined, { peers: bridge as unknown as ToolContext["peers"] });
	const call = (p: object) => tool.execute("id", p);
	for (const op of Object.keys(samples) as PeerOperation[]) {
		const options = samples[op];
		const named = op !== "list_models" && op !== "create" && !op.startsWith("group_");
		const req = request(op, named ? name : undefined, options);
		await reject(peers().localPeer(req));
		await reject(peers().localPeer({ ...req, op: "__proto__" } as any, source));
		await reject(peers().localPeer({ ...req, options: { ...options, unexpected: "hidden" } } as any, source));
		await reject(peers().localPeer({ ...req, options: "bad" } as any, source));
		for (const key of PEER_OPTIONS[op]) await reject(peers().localPeer({ ...req, options: { ...options, [key]: {} } } as any, source));
		const key = op === "send" ? "to" : "name";
		const args = { action: op, ...options, ...(req.message ? { message: req.message } : {}) };
		await call({ ...args, server: "lab", ...(named ? { [key]: name } : {}) });
		const expected = { ...req, sender: name, senderId: id, options: Object.keys(options).length ? options : undefined };
		expect(sent.pop()).toEqual(expected);
		if (named) {
			await call({ ...args, [key]: `@lab/${name}` });
			expect(sent.pop()).toEqual(expected);
			await expect(call({ ...args, [key]: "lab/conflict" })).rejects.toThrow("Ambiguous");
		}
	}
	for (const action of ["send", "create", "manage"] as const) {
		const r = action === "manage" ? request("close", name) : { action, ...base, name, message: "test" };
		for (const bad of [{ senderId: "a/1" }, { senderId: "x".repeat(162) }, { hops: -1 }, { hops: 0.25 }, { hops: null }, { hops: 2 ** 53 }]) {
			await reject(peers().localPeer({ ...r, ...bad } as any, source));
		}
	}
	for (const bad of ["", "a/b", "s".repeat(201)]) await reject(peers().localPeer(request("get", name), { id: bad }));
	for (const args of [{ title: "x" }, { cwd }, { source }]) await reject(peers().localPeer(request("set", name, args as any), source));
	await reject(peers().localPeer(request("send", name, { wake: false, mode: "steer" }), source));
	for (const action of ["send", "create", "manage"]) {
		const fake = { action, server: "lab", op: "close", name, message: "x", sender: "fake", senderId: "fake", hops: 5, source };
		const r = outbound(fake as OutboundPeer);
		expect(r).toMatchObject({ sender: name, senderId: id, hops: 0 });
		expect(r).not.toHaveProperty("source");
	}
	expect(sent).toHaveLength(0);
	expect(store().get(id)?.closed).toBe(false);
});

test("remote management, model discovery and split groups use the destination's services", async () => {
	const [a, b, c] = await Promise.all([app.sessions.create({}), app.sessions.create({}), app.sessions.create({})]);
	expect(await run("list_models")).toContain(ECHO_MODEL.id);
	expect(await run("group_create", undefined, { members: [a.name, b.name], groupName: "Review" })).toContain("2 sessions");
	expect(await run("group_add", undefined, { group: "Review", members: [c.name] })).toContain("3 sessions");
	expect(await run("group_remove", undefined, { group: "Review", members: [a.name] })).toContain("2 sessions");
	expect(await run("group_dissolve", undefined, { group: "Review" })).toContain("dissolved");
	await reject(run("rename", a.name, { newName: b.name }), "conflict");
	await run("rename", a.name, { newName: "ReviewTarget" });
	await run("set", "ReviewTarget", { purpose: "check", provider: "echo", model: ECHO_MODEL.id, thinkingLevel: "off" });
	await run("close", "ReviewTarget");
	const status = JSON.parse(await run("get", "ReviewTarget"));
	expect(status).toEqual({ name: "ReviewTarget", purpose: "check", provider: "echo", model: ECHO_MODEL.id, thinkingLevel: "off", busy: false, closed: true, questions: [] });
	await run("resume", "ReviewTarget");
	expect(store().get(a.id)?.closed).toBe(false);
	await reject(run("delete", "ReviewTarget"), "forbidden");
	await reject(run("close", "NoSuchSession"), "missing");
});

test("only the built-in ask_user is visible and answerable; busy close/delete refuse without changing anything", async () => {
	const record = await created(await peers().localPeer(request("create", undefined, { title: "Task", purpose: "test", provider: "echo", model: ECHO_MODEL.id, cwd }), source));
	const { id, name } = record;
	expect(record).toMatchObject({ cwd, title: "Task", purpose: "test", parentId: null });
	await app.sessions.send(id, { text: '!ask_user {"question":"Ready?"}' });
	await until(() => app.sessions.status(id).pendingQuestions === 1);
	const manager = (app.sessions as unknown as { questions: QuestionManager }).questions;
	const stop = new AbortController();
	const q = { sessionId: id, question: "private", allowFreeText: true };
	const blocked = ["permission", "sessionChange", "adminHandoff", "guard", "extension"];
	const pending = blocked.map(toolCallId => toolCallId === "extension" ? askQuestion(manager, id, toolCallId, q, stop.signal).catch(() => {}) :
		manager.ask({ ...q, toolCallId, ...(toolCallId === "guard" ? {} : { [builtinAsk]: true as const, [toolCallId]: true }) }, stop.signal));
	try {
		const original = store().get(id);
		for (const action of ["close", "delete"] as const) await reject(peers().localPeer(request(action, name), source), "busy");
		expect(store().get(id)).toEqual(original);
		const status = JSON.parse(await run("get", name));
		expect(status.busy).toBe(true);
		expect(status.questions).toEqual([{ toolCallId: expect.any(String), question: "Ready?", allowFreeText: true }]);
		for (const toolCallId of blocked) await reject(run("answer", name, { toolCallId, answer: "yes" }), "forbidden");
		await reject(run("answer", name, { answer: "yes" }));
		const toolCallId = status.questions[0].toolCallId;
		await reject(run("answer", name, { toolCallId, answer: "yes", answers: [null] }));
		await reject(run("answer", name, { toolCallId, answers: Array(9).fill(null) }));
		await reject(run("answer", name, { toolCallId, answers: ["x".repeat(8001)] }));
		expect(manager.list(id)).toHaveLength(6);
		await run("send", name, { mode: "steer" });
		expect(await run("cancel_queued", name, { mode: "steer" })).toContain("hello");
		expect(await run("cancel_queued", name, { text: "hello" })).toContain("Took back");
		expect(await run("answer", name, { toolCallId, answer: "yes" })).toContain("Answered");
		await reject(run("answer", name, { toolCallId, answer: null }), "missing");
	} finally { stop.abort(); await Promise.all(pending); }
	await idle(id);
	await run("send", name, { wake: false });
	expect(app.sessions.isRunning(id)).toBe(false);
	await app.sessions.send(id, { text: "consume mail" });
	await idle(id);
	expect(JSON.stringify(store().lastMessages(id, 2))).toContain("Peer inbox");
	await app.sessions.send(id, { text: '!ask_user {"question":"Wait?"}' });
	await until(() => app.sessions.status(id).pendingQuestions === 1);
	expect(await run("abort", name)).toContain("Stopped");
	await idle(id);
	expect(await peers().localPeer(request("delete", name), source)).toContain("Deleted");
});

test("bad model, provider or workspace never creates a directory or a session", async () => {
	const missing = join(ws, "missing"), link = join(ws, "escape");
	symlinkSync(root, link, "junction");
	const before = store().activeCount();
	for (const options of [{ cwd: "project" }, { cwd: missing }, { cwd: root }, { cwd: link }, { model: "absent" }, { provider: "unknown" }]) {
		await reject(run("create", undefined, options));
		expect(store().activeCount()).toBe(before);
	}
	expect(existsSync(missing)).toBe(false);
});

test("remote read count 1 skips tool-only rows, preserves long text, marks a cut and retains older multi-read caps", async () => {
	const { id, name } = await app.sessions.create({});
	const read = (count: number) => peers().localPeer({ action: "read", server: "lab", sender: "Tester", name, count });
	const body = "long ".repeat(5000);
	store().appendMessage(id, 0, { role: "user", content: body, timestamp: 1 });
	store().appendMessage(id, 1, { role: "assistant", content: [{ type: "toolCall", name: "ls", id: "t", arguments: { x: "arg" } }] } as any);
	store().appendMessage(id, 2, { role: "toolResult", toolName: "ls", toolCallId: "t", isError: true, content: [{ type: "text", text: "result" }], timestamp: 2 });
	expect(await read(1)).toBe(`user: ${body}`);
	expect(await run("read", name, { count: 1, detail: true })).toBe(`user: ${body}`);
	expect(await read(3)).toHaveLength(601);
	expect(await run("read", name, { count: 3, detail: true })).toMatch(/arg[\s\S]*tool ERROR ls: result/);
	store().appendMessage(id, 3, { role: "assistant", content: [{ type: "text", text: body.repeat(2) }] } as any);
	const clipped = await read(1);
	expect(clipped.length).toBeLessThan(32000);
	expect(clipped).toEndWith("[message truncated]");
	const { db } = store() as unknown as { db: ReturnType<typeof openDb> };
	expect(maintainDb(db).walTruncated).toBe(true);
});

test("plain cross-server replies carry hops until the limit, independently of management permission", async () => {
	const a = await app.sessions.create({}), b = await app.sessions.create({});
	for (let i = 0; i < 6; i++) {
		const [from, to] = i % 2 ? [b, a] as const : [a, b] as const;
		const packet = peers().outbound(from.id, { action: "send", server: "other", name: to.name, message: "next" });
		expect(packet).toMatchObject({ action: "send", hops: i, senderId: from.id });
		await peers().localPeer(packet, { id: "other" });
		await idle(to.id);
	}
	expect(() => peers().outbound(a.id, { action: "create", server: "other", message: "next" })).toThrow("limited");
	await reject(peers().localPeer({ ...base, action: "send", name: b.name, hops: 6, message: "no" }, source), "limited");
	await reject(peers().localPeer({ ...request("get", b.name), hops: 7 }, source), "limited");
}, 15_000);

test("plain create provenance survives reopen, never follows forks or replacement handles, and cascades on deletion", async () => {
	const send = { ...base, action: "create" as const, message: "remote" };
	const a = await created(await peers().localPeer(send, source));
	const b = await created(await peers().localPeer(send, source));
	const legacy = await created(await peers().localPeer({ action: "create", server: "lab", sender: "Tester", message: "legacy" }, source));
	await app.close();
	app = await start();
	const remove = (name: string) => peers().localPeer(request("delete", name), source);
	await reject(remove(legacy.name), "forbidden");
	await reject(run("delete", a.name, {}, "another-source"), "forbidden");
	await reject(peers().localPeer({ ...request("delete", a.name), senderId: "other" }, source), "forbidden");
	const fork = await app.sessions.fork(a.id);
	await reject(remove(fork.name), "forbidden");
	const replacement = await app.sessions.clearedSession(b.id);
	await app.sessions.update(b.id, { closed: true });
	await reject(remove(replacement.name), "forbidden");
	const origin = { sourceId: source.id, senderId: base.senderId };
	expect(store().createdByPeer(a.id, origin)).toBe(true);
	await remove(a.name);
	expect(store().get(a.id)).toBeUndefined();
	expect(store().createdByPeer(a.id, origin)).toBe(false);
}, 15_000);

test("migration preserves pre-existing sessions without inventing ownership, and origin insert is atomic", () => {
	const path = join(root, "migration.sqlite");
	let db = openDb(path);
	const original = { id: "old", name: "A1", cwd, title: "old", purpose: "", provider: "echo", model: ECHO_MODEL.id,
		thinkingLevel: "off" as const, systemPrompt: "", tools: [], parentId: null, closed: false, createdAt: 1, updatedAt: 1 };
	new SessionStore(db).create(original);
	db.exec(`DROP TABLE peer_origin; PRAGMA user_version = ${MIGRATIONS.length - 1}`);
	db.close();
	db = openDb(path);
	try {
		const migrated = new SessionStore(db);
		expect(migrated.get(original.id)?.name).toBe(original.name);
		expect(db.query("SELECT * FROM peer_origin").all()).toEqual([]);
		db.exec("CREATE TRIGGER fail_origin BEFORE INSERT ON peer_origin BEGIN SELECT RAISE(ABORT, 'test'); END;");
		expect(() => migrated.create({ ...original, id: "new", name: "Z99" }, { sourceId: "a", senderId: "b" })).toThrow();
		expect(migrated.get("new")).toBeUndefined();
	} finally { db.close(); }
});

test("a source cannot consume another's write allowance; even changing identities hits the global ceiling", async () => {
	await app.close();
	app = await start();
	const { name } = await app.sessions.create({});
	const post = (id: string) => run("send", name, { wake: false }, id);
	for (let i = 0; i < 10; i++) await post("one");
	await reject(post("one"), "limited");
	for (let i = 0; i < 90; i++) await post(`other-${i}`);
	await reject(post("fresh"), "limited");
	expect(JSON.parse(await run("get", name)).busy).toBe(false);
});
