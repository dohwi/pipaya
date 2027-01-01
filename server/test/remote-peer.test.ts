import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp, type App } from "../src/app.ts";
import { badRequest } from "../src/errors.ts";
import { maintainDb, openDb } from "../src/db.ts";
import type { PeerNetworkRequest, PeerOperation, PeerOptions, PeerRejection } from "../src/extensions/types.ts";
import { PEER_OPTIONS, type OutboundPeer, type PeerHost } from "../src/peers.ts";
import { askQuestion, builtinAsk, type QuestionManager } from "../src/questions.ts";
import { clientPromptKey } from "../src/sessions.ts";
import { SessionStore } from "../src/store.ts";
import { TOOL_DEFS, type ToolContext } from "../src/tools.ts";
import { ECHO_MODEL, echoProviderBody, startEchoUpstream } from "./support/openai-upstream.ts";

const root = mkdtempSync(join(tmpdir(), "pipaya-peer-network-"));
const ws = join(root, "work"), cwd = join(ws, "project");
const cfg = { maxActiveSessions: 0, host: "0.0.0.0", port: 0, dataDir: root, dbPath: join(root, "fixture.sqlite"), token: "fixture", workspaceRoot: ws, restrictWorkspace: true, logLevel: "silent" };
const start = () => buildApp(cfg, { home: root, extensionDirs: [], builtinSkills: false });
let app: App, echo: ReturnType<typeof startEchoUpstream>;
const store = () => (app.sessions as unknown as { store: SessionStore }).store;
const peers = () => app.sessions.peers;
const host = () => (peers() as unknown as { host: PeerHost }).host;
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
	for (const message of ["   ", "x".repeat(8000)]) {
		await expect(call({ action: "send", to: "lab/target", message, notify: true })).rejects.toThrow("No request was sent");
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

test("local and remote peer prompts follow the recipient's explicit question preference", async () => {
	const sender = await app.sessions.create({});
	const { id, name } = await app.sessions.create({});
	for (const enabled of [false, true]) {
		await app.sessions.configureSession(id, { toolOverrides: { ask_user: enabled } });
		for (const remote of [false, true]) {
			const before = echo.requests.length;
			if (remote) await peers().localPeer({ action: "send", ...base, name, message: "remote task" }, { id: "policy" });
			else await peers().send(sender.id, name, "local task");
			await idle(id);
			expect(echo.requests.length).toBeGreaterThan(before);
			const body = echo.requests.at(-1)!.body;
			const policy = body.messages.find((m: { role: string }) => m.role === "system").content;
			expect(policy).toContain("This is a peer run");
			expect(policy.includes("Proceed without asking again")).toBe(!enabled);
			expect(body.tools.some((t: { function: { name: string } }) => t.function.name === "ask_user")).toBe(enabled);
		}
	}
});

test("a remote follow-up gets peer guidance when consumed inside a user run", async () => {
	const { id, name } = await app.sessions.create({});
	await app.sessions.configureSession(id, { toolOverrides: { ask_user: false } });
	await app.sessions.send(id, { text: "start a user run" });
	expect(await run("send", name, {}, "queued")).toContain("busy; waits");
	await idle(id);
	const guidance = echo.requests.slice(-2).map(r => r.body.messages.find((m: { role: string }) => m.role === "system").content);
	expect(guidance[0]).not.toContain("This is a peer run");
	expect(guidance[1]).toContain("This is a peer run");
	expect(guidance[1]).toContain("Proceed without asking again");
});

test("a native client follow-up uses direct guidance after a peer", async () => {
	const { id } = await app.sessions.create({});
	await app.sessions.configureSession(id, { toolOverrides: { ask_user: false } });
	await app.sessions.send(id, { text: "start", origin: "peer" });
	expect((await app.sessions.send(id, { text: "follow", mode: "follow_up", [clientPromptKey]: true })).accepted).toBe("follow_up");
	await idle(id);
	const guidance = echo.requests.slice(-2).map(r => r.body.messages.find((m: { role: string }) => m.role === "system").content);
	expect(guidance[0]).toContain("This is a peer run");
	expect(guidance[1]).toContain("Treat the direct request");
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
	// The get reply names the folder the session was made in, the worktree it works in now (null while none) and the
	// folder its tools really start in; the title comes along even for a closed session.
	expect(status).toEqual({
		name: "ReviewTarget", title: expect.any(String), purpose: "check", provider: "echo", model: ECHO_MODEL.id, thinkingLevel: "off",
		cwd: ws, activeDir: null, workDir: ws, busy: false, closed: true, questions: [],
	});
	expect(status.title).toBe(store().get(a.id)?.title);
	await run("resume", "ReviewTarget");
	expect(store().get(a.id)?.closed).toBe(false);
	await reject(run("delete", "ReviewTarget"), "forbidden");
	await reject(run("close", "NoSuchSession"), "missing");
});

test("remote create resolves a relative cwd against the destination's default workdir; get reports cwd, activeDir, workDir and the title even when closed", async () => {
	const reply = await peers().localPeer(request("create", undefined, { cwd: "./project" }), source);
	const row = await created(reply);
	expect(row.cwd).toBe(cwd);
	// The managed create reply names the folder the session works in; a plain create still exposes no path.
	expect(reply).toContain(cwd);
	const legacy = await peers().localPeer({ action: "create", server: "lab", sender: "Tester", message: "hello" }, source);
	expect(legacy).not.toContain(ws);
	expect((await created(legacy)).cwd).toBe(ws);
	expect(JSON.parse(await run("get", row.name))).toMatchObject({ cwd, activeDir: null, workDir: cwd, closed: false, title: store().get(row.id)?.title });
	app.sessions.moveWorkdir(row.id, ws, "user");
	expect(JSON.parse(await run("get", row.name))).toMatchObject({ cwd, activeDir: ws, workDir: ws });
	await run("close", row.name);
	const closed = JSON.parse(await run("get", row.name));
	expect(closed).toMatchObject({ closed: true, cwd, activeDir: ws, workDir: ws, title: store().get(row.id)?.title });
	expect(closed.title).toEqual(expect.any(String));
	const home = await created(await run("create", undefined, { cwd: "~/work/project" }, "home-relative"));
	expect(home.cwd).toBe(cwd);
	const setDefault = (path: string | null) => app.server.inject({ method: "PUT", url: "/configuration/workdir", headers: { authorization: "Bearer fixture" }, payload: { path } });
	try {
		expect((await setDefault(cwd)).statusCode).toBe(200);
		const relative = await created(await run("create", undefined, { cwd: "." }, "relative"));
		expect(relative.cwd).toBe(cwd);
		expect(await peers().localPeer({ action: "list", server: "lab", sender: "Tester" }, source)).not.toContain(ws);
	} finally { await setDefault(null); }
});

test("a remote create with no cwd gets a definite refusal for an unusable default folder", async () => {
	const sessionManager = app.sessions as unknown as { defaultWorkdir: () => string };
	const original = sessionManager.defaultWorkdir;
	const count = store().activeCount();
	const file = join(ws, "plain-file");
	await Bun.write(file, "not a directory");
	try {
		for (const path of [file, join(file, "child")]) {
			sessionManager.defaultWorkdir = () => path;
			await reject(run("create", undefined, {}, "bad-default"));
			await reject(peers().localPeer({ action: "create", server: "lab", sender: "Tester", message: "hello" }, { id: "bad-default" }));
		}
		expect(store().activeCount()).toBe(count);
	} finally { sessionManager.defaultWorkdir = original; }
});

test("only the built-in ask_user is visible and answerable; busy close/delete refuse without changing anything", async () => {
	const record = await created(await peers().localPeer(request("create", undefined, { title: "Task", purpose: "test", provider: "echo", model: ECHO_MODEL.id, cwd }), source));
	const { id, name } = record;
	expect(record).toMatchObject({ cwd, title: "Task", purpose: "test", parentId: null });
	const question = { question: "Ready?", options: ["no", "yes"], descriptions: ["not yet", "ready now"], scale: true };
	await app.sessions.send(id, { text: `!ask_user ${JSON.stringify(question)}` });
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
		expect(status.questions).toEqual([{ toolCallId: expect.any(String), ...question, allowFreeText: true }]);
		for (const toolCallId of blocked) await reject(run("answer", name, { toolCallId, answer: "yes" }), "forbidden");
		await reject(run("answer", name, { answer: "yes" }));
		const toolCallId = status.questions[0].toolCallId;
		await reject(run("answer", name, { toolCallId, answer: "yes", answers: [null] }));
		await reject(run("answer", name, { toolCallId, answers: Array(9).fill(null) }));
		await reject(run("answer", name, { toolCallId, answers: ["x".repeat(8001)] }));
		expect(manager.list(id)).toHaveLength(6);
		for (const mode of ["steer", "follow_up"] as const) {
			expect(await run("send", name, { mode })).toContain(mode === "steer" ? "busy; steered" : "busy; waits");
			expect(await run("cancel_queued", name, { mode })).toContain("hello");
			expect(await run("cancel_queued", name, { mode, text: "hello" })).toContain("Took back");
		}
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

test("remote create drops only idle, empty sessions after failed delivery, including with an initial purpose", async () => {
	const bridge = host(), { deliver, queued } = bridge;
	let createdId = "";
	const off = app.bus.subscribe(e => {
		if (e.type === "session_created") createdId = e.sessionId!;
	});
	try {
		for (const state of ["empty", "history", "queued", "mail"] as const) {
			createdId = "";
			bridge.queued = id => state === "queued" ? [{ mode: "steer", text: "waiting" }] : queued(id);
			bridge.deliver = async id => {
				if (state === "history") store().appendMessage(id, 0, { role: "user", content: "mine", timestamp: 1 });
				if (state === "mail") bridge.post!(id, "mine");
				throw badRequest("internal detail");
			};
			await expect(run("create", undefined, { purpose: "remote" }, "cleanup")).rejects.toThrow("remote peer delivery uncertain");
			expect(createdId).not.toBe("");
			expect(!!store().get(createdId)).toBe(state !== "empty");
		}
	} finally { off(); bridge.deliver = deliver; bridge.queued = queued; }
});

test("remote create never removes a user's run started from session_created before initial delivery", async () => {
	let id = "";
	let started: Promise<unknown> | undefined;
	const off = app.bus.subscribe(e => {
		if (e.type !== "session_created" || !e.sessionId) return;
		id = e.sessionId;
		started = app.sessions.send(id, { text: '!ask_user {"question":"Person first?"}' });
	});
	const bridge = host(), { deliver } = bridge;
	bridge.deliver = async (...args) => { await started; return deliver(...args); };
	try {
		await expect(run("create", undefined, {}, "race")).rejects.toThrow("remote peer delivery uncertain");
		expect(store().get(id)).toBeDefined();
		expect(app.sessions.isRunning(id)).toBe(true);
		await until(() => app.sessions.status(id).pendingQuestions === 1);
		expect(JSON.stringify(store().lastMessages(id, 3))).toContain("Person first?");
	} finally {
		off();
		bridge.deliver = deliver;
		if (id && store().get(id)) await bridge.abort(id);
	}
});

test("remote model and session limit refusals precede updates; failures after an update remain uncertain", async () => {
	const a = await app.sessions.create({}), closed = await app.sessions.create({});
	app.sessions.update(closed.id, { closed: true });
	const bridge = host(), { update } = bridge;
	let calls = 0;
	bridge.update = (id, patch) => { calls++; update(id, patch); throw badRequest("after update"); };
	try {
		const before = store().activeCount();
		cfg.maxActiveSessions = before;
		await reject(run("create", undefined, {}, "capacity"), "limited");
		await reject(peers().localPeer({ ...base, action: "create", message: "more" }, { id: "capacity" }), "limited");
		await reject(run("resume", closed.name), "limited");
		expect(store().activeCount()).toBe(before);
		expect(store().get(closed.id)?.closed).toBe(true);
		expect(await run("resume", a.name)).toContain("already open");
		await reject(run("set", a.name, { model: "unknown", purpose: "no change" }));
		store().update(a.id, { provider: "acp-claude", model: "claude1" });
		store().appendMessage(a.id, 0, { role: "user", content: "history", timestamp: 1 });
		// Appending history touches updatedAt. Compare against the state just before the refused request.
		const original = store().get(a.id);
		await reject(run("set", a.name, { model: `echo/${ECHO_MODEL.id}` }), "conflict");
		expect(store().get(a.id)).toEqual(original);
		expect(calls).toBe(0);
		await expect(run("set", a.name, { purpose: "changed" })).rejects.toThrow("remote peer delivery uncertain");
		expect(store().get(a.id)?.purpose).toBe("changed");
		expect(calls).toBe(1);
	} finally { cfg.maxActiveSessions = 0; bridge.update = update; }
});

test("full inbox refuses passive mail without writing or leaking internal errors", async () => {
	const { id, name } = await app.sessions.create({});
	host().post!(id, "m".repeat(63_998));
	const next = run("send", name, { wake: false }, "full-inbox");
	await expect(next).rejects.toThrow("remote peer delivery uncertain");
	expect(app.sessions.isRunning(id)).toBe(false);
	expect(store().nextSeq(id)).toBe(0);
});

test("bad model, provider or workspace never creates a directory or a session", async () => {
	const missing = join(ws, "missing"), link = join(ws, "escape");
	symlinkSync(root, link, "junction");
	const before = store().activeCount();
	for (const options of [{ cwd: "./project/../project" }, { cwd: missing }, { cwd: root }, { cwd: link }, { cwd: "escape" }, { cwd: "project\n" }, { model: "absent" }, { provider: "unknown" }]) {
		await reject(run("create", undefined, options), options.cwd ? "workdir" : "invalid");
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
	const tools = store().lastMessages(id, 2);
	for (let seq = 3; seq < 203; seq++) store().appendMessage(id, seq, tools[(seq - 3) % 2]!.message);
	expect(await read(1)).toBe(`user: ${body}`);
	expect(await run("read", name, { count: 1, detail: true })).toBe(`user: ${body}`);
	expect(await read(10)).toHaveLength(601);
	expect(await read(2)).not.toContain("arg");
	expect(await run("read", name, { count: 2, detail: true })).toContain("tool ERROR ls");
	store().appendMessage(id, 203, { role: "assistant", content: [{ type: "text", text: body.repeat(2) }] } as any);
	const clipped = await read(1);
	expect(clipped.length).toBeLessThan(32000);
	expect(clipped).toEndWith("[message truncated]");
	expect((await read(2)).split("\n").map(line => line.slice(0, line.indexOf(":")))).toEqual(["user", `@${name}`]);
	for (let seq = 204; seq < 480; seq++) store().appendMessage(id, seq, tools[0]!.message);
	expect(await read(10)).toContain("History scan limited");
	expect(await read(1)).toBe(clipped);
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
	expect(() => peers().outbound(a.id, { action: "create", server: "other", message: "next" })).toThrow(/hop limit.*stop and report to the user/);
	await reject(peers().localPeer({ ...base, action: "send", name: b.name, hops: 6, message: "no" }, source), "limited");
	await reject(peers().localPeer({ ...request("get", b.name), hops: 7 }, source), "limited");
	const send = { action: "manage", op: "send", server: "other", name: b.name, message: "final FYI" } as const;
	expect(() => peers().outbound(a.id, send)).toThrow(/hop limit/);
	const passive = peers().outbound(a.id, { ...send, options: { wake: false } });
	expect(passive.hops).toBe(6);
	await reject(peers().localPeer({ ...passive, hops: 7 }, source), "limited");
	await reject(peers().localPeer(passive));
	expect(await peers().localPeer(passive, { id: "other" })).toContain("no wake");
	expect(app.sessions.isRunning(b.id)).toBe(false);
	await app.sessions.send(b.id, { text: "consume mail" });
	await idle(b.id);
	expect(JSON.stringify(store().lastMessages(b.id, 2))).toContain("final FYI");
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
	db.exec("DROP TABLE peer_origin; PRAGMA user_version = 66"); // before the ownership migration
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
