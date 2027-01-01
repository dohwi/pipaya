import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpFailover, classifyAcpFailure, EXHAUSTED_DEFAULT_MS, modelOnAccount, quotaNotice, resetFromReading, resetFromText } from "../src/acp/failover.ts";
import { AcpRpc, RpcError } from "../src/acp/rpc.ts";
import { buildApp, type App } from "../src/app.ts";
import type { Config } from "../src/config.ts";
import type { QuestionManager } from "../src/questions.ts";
import type { SessionStore } from "../src/store.ts";

/**
 * Automatic account switching for agent CLIs: a chat whose account spent its usage limit goes on with the next account of
 * the same CLI (settings order = priority), carrying its transcript; plus each account's own outbound proxy.
 */
let app: App;
let dir: string;
let ws: string;

const api = async (method: any, url: string, payload?: unknown, token = "test-token") => {
	const r = await app.server.inject({
		method,
		url,
		headers: { authorization: `Bearer ${token}`, ...(payload !== undefined ? { "content-type": "application/json" } : {}) },
		...(payload !== undefined ? { payload: JSON.stringify(payload) } : {}),
	});
	return { status: r.statusCode, json: r.body ? r.json() : undefined };
};
const transcript = async (id: string) => ((await api("GET", `/sessions/${id}/messages`)).json.messages as any[]).map((m) => m.message);
const texts = (messages: any[]) => messages.map((m) => (typeof m.content === "string" ? m.content : (m.content ?? []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("")));
async function untilIdle(id: string) {
	for (let i = 0; i < 500; i++) {
		if (!(await api("GET", `/sessions/${id}/status`)).json.running) return;
		await Bun.sleep(20);
	}
	throw new Error("never idle");
}
const folder = (id: string) => join(dir, "acp-profiles", id);
const spend = (id: string, how = "claude") => { mkdirSync(folder(id), { recursive: true }); writeFileSync(join(folder(id), ".fake-spent"), how); };
const unspend = (id: string) => rmSync(join(folder(id), ".fake-spent"), { force: true });

const PROFILES = [
	{ id: "c1", proxy: "", autoSwitch: true, label: "Claude A", agent: "claude", enabled: true },
	{ id: "c2", proxy: "", autoSwitch: true, label: "Claude B", agent: "claude", enabled: true },
	{ id: "c3", label: "Claude C", agent: "claude", enabled: true },
	{ id: "x1", label: "Codex A", agent: "codex", enabled: true },
	{ id: "x2", label: "Codex B", agent: "codex", enabled: true },
];

beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), "pipaya-acp-failover-"));
	ws = join(dir, "ws");
	const bin = join(dir, "bin");
	mkdirSync(ws, { recursive: true });
	mkdirSync(bin, { recursive: true });
	const fake = join(import.meta.dir, "fixtures", "fake-acp-agent.ts");
	for (const name of ["claude-agent-acp", "codex-acp", "agy", "copilot"]) {
		writeFileSync(join(bin, name), `#!/bin/sh\nexec bun ${JSON.stringify(fake)} "$@"\n`);
		chmodSync(join(bin, name), 0o755);
	}
	const cfg: Config = { host: "0.0.0.0", port: 0, dataDir: dir, dbPath: join(dir, "db.sqlite"), token: "test-token", workspaceRoot: ws, logLevel: "silent" };
	app = await buildApp(cfg, { strictResponses: true, home: join(dir, "home"), acpBinDirs: [bin] });
	await app.server.listen({ host: "127.0.0.1", port: 0 });
	expect((await api("PUT", "/acp/profiles", { profiles: PROFILES })).status).toBe(200);
	// every account signed in (the fake CLIs' own login checks read this file)
	for (const p of PROFILES) { mkdirSync(folder(p.id), { recursive: true }); writeFileSync(join(folder(p.id), ".fake-login"), "ok"); }
});

afterAll(async () => {
	await app.close();
	rmSync(dir, { recursive: true, force: true });
});

async function chat(model = "acp-claude/c1") {
	const r = await api("POST", "/sessions", { cwd: ws, model });
	expect(r.status).toBe(201);
	return r.json.id as string;
}
async function say(id: string, text: string) {
	const r = await api("POST", `/sessions/${id}/messages`, { text });
	expect(r.status).toBeLessThan(300);
	await untilIdle(id);
}

describe("reading why a CLI turn failed", () => {
	test("each CLI's way of saying the usage limit is spent counts as quota; capacity and other failures do not", () => {
		expect(classifyAcpFailure({ error: new RpcError(-32603, "Claude AI usage limit reached", { errorKind: "rate_limit", rateLimit: { resetsAt: 1_900_000_000 } }) })).toEqual({ kind: "limit", resetsAt: 1_900_000_000_000 });
		expect(classifyAcpFailure({ error: new RpcError(-32603, "x", { codexErrorInfo: "usageLimitExceeded" }) }).kind).toBe("limit");
		expect(classifyAcpFailure({ error: new Error("RESOURCE_EXHAUSTED: You have exhausted your quota on this model.") }).kind).toBe("limit");
		expect(classifyAcpFailure({ error: new Error("individual quota reached") }).kind).toBe("limit");
		expect(classifyAcpFailure({ error: new Error("429 Too Many Requests") }).kind).toBe("limit");
		// server capacity is everyone's: another account would meet it too
		expect(classifyAcpFailure({ error: new Error("model_capacity_exhausted: overloaded") }).kind).toBe("other");
		expect(classifyAcpFailure({ error: new Error("503 overloaded") }).kind).toBe("other");
		expect(classifyAcpFailure({ error: new Error("synthetic crash") }).kind).toBe("other");
		// a long answer that only mentions quotas is an answer, not a failure
		expect(classifyAcpFailure({ signedOut: true }).kind).toBe("auth");
		expect(classifyAcpFailure({}).kind).toBe("other");
	});

	test("a reply that is only the CLI's limit notice counts as the limit; an answer about quotas does not", () => {
		const now = 1_000_000;
		expect(quotaNotice("\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h28m52s.\n", now))
			.toEqual({ kind: "limit", resetsAt: now + (3600 + 28 * 60 + 52) * 1000 });
		expect(quotaNotice("⚠️ You have exhausted your quota on this model.", now)).toEqual({ kind: "limit" });
		expect(quotaNotice("Individual quota reached means the account is spent.", now)).toBeUndefined();
		expect(quotaNotice("⚠ Careful: this edit touches the quota code.", now)).toBeUndefined();
		expect(quotaNotice(`⚠ Individual quota reached. ${"x".repeat(500)}`, now)).toBeUndefined();
		expect(resetFromText("resets in 45m", now)).toBe(now + 45 * 60_000);
		expect(resetFromText("no time here", now)).toBeUndefined();
	});

	test("a spent account counts until its reset (capped), a default without one, and comes back with a reading that has room", () => {
		const f = new AcpFailover(new Database(":memory:"));
		let now = 1_000_000;
		f.now = () => now;
		f.mark("a", "limit");
		expect(f.spentUntil("a")?.until).toBe(now + EXHAUSTED_DEFAULT_MS);
		f.mark("b", "limit", now + 3_600_000);
		expect(f.spentUntil("b")?.until).toBe(now + 3_600_000);
		f.mark("c", "limit", now + 400 * 24 * 3_600_000); // a broken reset time does not keep it out for good
		expect(f.spentUntil("c")!.until).toBeLessThan(now + 9 * 24 * 3_600_000);
		f.mark("d", "limit", now - 5); // already past: the default wait
		expect(f.spentUntil("d")?.until).toBe(now + EXHAUSTED_DEFAULT_MS);
		now += EXHAUSTED_DEFAULT_MS;
		expect(f.spentUntil("a")).toBeUndefined();
		f.noteReading("b", { profileId: "b", status: "ok", checkedAt: now, windows: [{ id: "5h", label: "5-hour", usedPercent: 100, windowMinutes: 300, resetsAt: now + 1000 }] });
		expect(f.spentUntil("b")).toBeDefined();
		f.noteReading("b", { profileId: "b", status: "ok", checkedAt: now, windows: [{ id: "5h", label: "5-hour", usedPercent: 40, windowMinutes: 300, resetsAt: null }] });
		expect(f.spentUntil("b")).toBeUndefined();
		expect(resetFromReading({ profileId: "x", status: "ok", checkedAt: 0, windows: [
			{ id: "a", label: "a", usedPercent: 100, windowMinutes: 300, resetsAt: now + 10 },
			{ id: "b", label: "b", usedPercent: 100, windowMinutes: 10080, resetsAt: now + 99 },
			{ id: "c", label: "c", usedPercent: 50, windowMinutes: 10080, resetsAt: now + 999 },
		] }, now)).toBe(now + 99);
		expect(resetFromReading(undefined, now)).toBeUndefined();
	});

	test("the next account follows the settings order and skips what cannot run", () => {
		const f = new AcpFailover(new Database(":memory:"));
		const base = { agent: "claude", enabled: true, pending: false, autoSwitch: true, signedOut: false, broken: false };
		const list = [
			{ ...base, id: "a" }, { ...base, id: "off", enabled: false }, { ...base, id: "out", autoSwitch: false },
			{ ...base, id: "signed-out", signedOut: true }, { ...base, id: "broken", broken: true }, { ...base, id: "pending", pending: true },
			{ ...base, id: "codex", agent: "codex" }, { ...base, id: "b" }, { ...base, id: "c" },
		];
		expect(f.next(list, "a", new Set())?.id).toBe("b");
		expect(f.next(list, "b", new Set())?.id).toBe("a"); // the first usable one, not the one after
		f.mark("a", "limit");
		expect(f.next(list, "b", new Set())?.id).toBe("c");
		expect(f.next(list, "b", new Set(["c"]))).toBeUndefined();
		expect(f.next(list, "unknown", new Set())).toBeUndefined();
	});

	test("the other account runs the same CLI model when it offers it, else its default", () => {
		expect(modelOnAccount("c1", "c2", ["opus"])).toBe("c2");
		expect(modelOnAccount("c1/opus", "c2", ["opus", "sonnet"])).toBe("c2/opus");
		expect(modelOnAccount("c1/opus", "c2", ["sonnet"])).toBe("c2");
		expect(modelOnAccount("c1/opus", "c2", undefined)).toBe("c2/opus"); // not read yet: try the same
		expect(modelOnAccount("c1/vendor/model", "c2", ["vendor/model"])).toBe("c2/vendor/model");
	});
});

describe("concurrent ACP turns per account", () => {
	const ids: string[] = [];
	const notices: { id: string | null; data: unknown }[] = [];
	let off: () => void;
	beforeEach(() => {
		off = app.bus.subscribe(e => {
			if (e.type === "run_queued" && !e.id) notices.push({ id: e.sessionId, data: e.data });
		});
	});
	afterEach(async () => {
		off();
		notices.length = 0;
		// DELETE detaches the CLI before its pending prompt releases the account slot. Stop all
		// turns first, then wait for them to settle while their running state is still observable.
		for (const id of ids) app.sessions.abort(id);
		await Promise.all(ids.map(untilIdle));
		for (const id of ids.splice(0)) expect((await api("DELETE", `/sessions/${id}`)).status).toBe(204);
		await api("PUT", "/acp/profiles", { profiles: PROFILES });
	});
	const configure = (maxConcurrent?: number) => api("PUT", "/acp/profiles", {
		profiles: PROFILES.map(p => p.id === "c1" || p.id === "c2" ? { ...p, maxConcurrent } : p),
	});
	async function start(text = "ask permission", profile = "c1") {
		const id = await chat(`acp-claude/${profile}`);
		ids.push(id);
		await app.sessions.send(id, { text });
		return id;
	}
	async function waitFor(check: () => boolean) {
		for (let i = 0; i < 200 && !check(); i++) await Bun.sleep(10);
		expect(check()).toBe(true);
	}
	// Permission prompts hold a real CLI turn open until answered or stopped, without timing sleeps.
	const running = (id: string) => waitFor(() => app.sessions.status(id).pendingQuestions === 1);
	const queued = (id: string) => waitFor(() => notices.some(n => n.id === id));
	async function answer(id: string) {
		const q = (await api("GET", `/questions?sessionId=${id}`)).json.questions[0];
		expect((await api("POST", `/sessions/${id}/questions/${q.toolCallId}`, { answer: "Allow" })).status).toBe(200);
		await untilIdle(id);
	}
	async function stop(id: string) {
		expect((await api("POST", `/sessions/${id}/abort`)).json.aborted).toBe(true);
		await untilIdle(id);
	}

	test("validates, returns and clears the optional 1–64 limit", async () => {
		for (const n of [0, -1, 1.5, 65]) expect((await configure(n)).status).toBe(400);
		expect((await configure(64)).json.profiles[0].maxConcurrent).toBe(64);
		expect((await api("GET", "/acp/profiles")).json.profiles[0].maxConcurrent).toBe(64);
		expect((await configure()).json.profiles[0].maxConcurrent).toBeUndefined();
	});

	test("round robin advances on first send, not on empty drafts or follow-ups", async () => {
		await configure(3);
		const saved = await api("PUT", "/acp/failover", { claude: { distribute: true, roundRobin: true } });
		expect(saved.json.failover.claude.roundRobin).toBe(true);
		try {
			for (let i = 0; i < 4; i++) {
				const r = await api("POST", "/sessions", { cwd: ws, provider: "acp-claude" });
				ids.push(r.json.id);
			}
			for (const id of ids) await say(id, "hello");
			await say(ids[0]!, "again");
			expect(ids.map(id => app.sessions.get(id).model)).toEqual(["c1", "c2", "c3", "c1"]);
		} finally {
			await api("PUT", "/acp/failover", { claude: { distribute: false, roundRobin: false } });
		}
	});

	test("automatic peers created together use the next account at first send, then stay there", async () => {
		await configure(1);
		const saved = await api("PUT", "/acp/failover", { claude: { distribute: true, enabled: false } });
		expect(saved.json.failover.claude.distribute).toBe(true);
		try {
			for (let i = 0; i < 2; i++) {
				const r = await api("POST", "/sessions", { cwd: ws, provider: "acp-claude" });
				expect(r.json.model).toBe("c1");
				ids.push(r.json.id);
			}
			// The picker sends a concrete model plus an explicit Auto bit on a strength-only change.
			expect((await api("PATCH", `/sessions/${ids[1]}`, { model: "c1", accountPinned: false, thinkingLevel: "high" })).status).toBe(200);
			await Promise.all(ids.map(id => app.sessions.send(id, { text: "ask permission" })));
			await Promise.all(ids.map(running));
			expect(ids.map(id => app.sessions.get(id).model)).toEqual(["c1", "c2"]);
			await Promise.all(ids.map(answer));
			await say(ids[1]!, "hello");
			expect(app.sessions.get(ids[1]!).model).toBe("c2");
		} finally {
			await api("PUT", "/acp/failover", { claude: { distribute: false } });
		}
	});

	test("the third waits for one of two turns to finish; another profile runs independently", async () => {
		await configure(2);
		const a = await start(), b = await start();
		await Promise.all([running(a), running(b)]);
		const c = await start();
		await queued(c);
		await running(await start("ask permission", "c2"));
		expect(app.sessions.status(c).pendingQuestions).toBe(0);
		expect(notices).toEqual([{ id: c, data: { queued: true, scope: "provider", active: 2, limit: 2 } }]);
		await answer(a);
		await running(c);
		expect(notices[1]).toMatchObject({ id: c, data: { queued: false } });
	});

	test("aborting a waiter removes it; aborting a holder and a failed RPC both release their slots", async () => {
		await configure(1);
		const a = await start();
		await running(a);
		const b = await start(), c = await start("crash"), d = await start();
		await queued(d);
		expect(notices.map(n => n.id)).toEqual([b, c, d]);
		await stop(b);
		expect(notices.at(-1)).toMatchObject({ id: b, data: { queued: false } });
		expect(app.sessions.status(b)).toMatchObject({ running: false, pendingQuestions: 0 });
		await stop(a);
		await running(d);
		expect((await transcript(c)).at(-1).stopReason).toBe("error");
		expect(notices.map(n => n.id)).toEqual([b, c, d, b, c, d]);
	});

	test("unlimited turns overlap; PUT counts them on decrease and wakes the next waiter on increase or removal", async () => {
		const a = await start(), b = await start(), c = await start();
		await Promise.all([running(a), running(b), running(c)]);
		expect(notices).toHaveLength(0);
		await configure(1);
		const d = await start(), e = await start();
		await queued(e);
		await answer(a);
		expect(notices.map(n => n.id)).toEqual([d, e]);
		await configure(3);
		await running(d);
		expect(notices.map(n => n.id)).toEqual([d, e, d]);
		await configure();
		await running(e);
		expect(notices.map(n => n.id)).toEqual([d, e, d, e]);
	});

	test("removing a profile rejects a waiting turn instead of launching its old CLI", async () => {
		await configure(1);
		await running(await start());
		const b = await start("say hello");
		await queued(b);
		expect((await api("PUT", "/acp/profiles", { profiles: PROFILES.filter(p => p.id !== "c1") })).status).toBe(200);
		await untilIdle(b);
		expect((await transcript(b)).at(-1)).toMatchObject({ stopReason: "error", errorMessage: expect.stringContaining("removed or switched off") });
		expect(notices.at(-1)).toMatchObject({ id: b, data: { queued: false } });
	});

	test("failover waits on the target account", async () => {
		await configure(1);
		await api("PUT", "/acp/failover", { claude: { enabled: true } });
		const holder = await start("ask permission", "c2");
		await running(holder);
		spend("c1");
		try {
			const switched = await start("say hello");
			await queued(switched);
			expect((await api("GET", `/sessions/${switched}`)).json.model).toBe("c2");
			await answer(holder);
			await untilIdle(switched);
			expect(texts(await transcript(switched)).at(-1)).toBe("hello");
		} finally {
			unspend("c1");
			await api("POST", "/acp/profiles/c1/available");
			await api("PUT", "/acp/failover", { claude: { enabled: false } });
		}
	});
});

describe("automatic account switching in a chat", () => {
	// each test starts from every account usable and switching as the test says
	beforeEach(async () => {
		for (const p of PROFILES) { unspend(p.id); await api("POST", `/acp/profiles/${p.id}/available`); }
		await api("PUT", "/acp/profiles", { profiles: PROFILES });
		await api("PUT", "/acp/failover", { claude: { enabled: true, onSignedOut: false }, codex: { enabled: false, onSignedOut: false } });
	});

	test("Copilot authentication failure switches only to another Copilot account when enabled", async () => {
		const accounts = ["cp1", "cp2"].map(id => ({ id, label: id, agent: "copilot", enabled: true }));
		for (const { id } of accounts) {
			mkdirSync(folder(id), { recursive: true });
			writeFileSync(join(folder(id), ".pipaya-login"), "ok");
		}
		expect((await api("PUT", "/acp/profiles", { profiles: [...PROFILES, ...accounts] })).status).toBe(200);
		const id = await chat("acp-copilot/cp1");
		try {
			await say(id, "first question");
			spend("cp1", "auth");
			expect((await api("PUT", "/acp/failover", { copilot: { enabled: true, onSignedOut: true } })).status).toBe(200);
			await say(id, "second question");
			expect((await api("GET", `/sessions/${id}`)).json).toMatchObject({ provider: "acp-copilot", model: "cp2" });
			const all = await transcript(id);
			expect(all.at(-1)).toMatchObject({ provider: "acp-copilot", model: "cp2", stopReason: "stop" });
			expect(texts(all).at(-1)).toBe("second question");
		} finally {
			await api("DELETE", `/sessions/${id}`);
			await api("PUT", "/acp/failover", { copilot: { enabled: false, onSignedOut: false } });
			await api("PUT", "/acp/profiles", { profiles: PROFILES });
		}
	});

	test("off by default: a spent account fails the turn and the chat stays where it is", async () => {
		expect((await api("PUT", "/acp/failover", { claude: { enabled: false } })).json.failover.claude.enabled).toBe(false);
		const id = await chat();
		spend("c1");
		await say(id, "hello");
		const s = (await api("GET", `/sessions/${id}`)).json;
		expect(s.model).toBe("c1");
		const last = (await transcript(id)).at(-1);
		expect(last.stopReason).toBe("error");
		expect(last.errorMessage).toContain("usage limit");
		unspend("c1");
	});

	test("on: the chat goes on with the next account, the prompt is asked again there with the transcript, and stays there", async () => {
		const put = await api("PUT", "/acp/failover", { claude: { enabled: true } });
		expect(put.status).toBe(200);
		expect(put.json.failover.claude).toMatchObject({ enabled: true, onSignedOut: false });
		expect(put.json.failover.codex.enabled).toBe(false);
		const id = await chat();
		await say(id, "first question");
		spend("c1");
		await say(id, "second question");
		const s = (await api("GET", `/sessions/${id}`)).json;
		expect(s.model).toBe("c2");
		const all = await transcript(id);
		const shown = texts(all);
		// what happened stays: the failed reply on A, then the same prompt asked again on B, marked as a switch, and B's answer
		expect(all.at(-1).stopReason).toBe("stop");
		expect(shown.at(-1)).toBe("second question");
		const retry = all.at(-2);
		expect(retry.role).toBe("user");
		expect(retry.pipayaAccountSwitch).toEqual({ from: "Claude A", to: "Claude B", reason: "limit" });
		expect(all.at(-3).stopReason).toBe("error");
		expect(all.filter((m: any) => m.role === "user").length).toBe(3);
		// A is out of switching until its reset; the settings say so
		const prof = (await api("GET", "/acp/profiles")).json.profiles.find((p: any) => p.id === "c1");
		expect(prof.spent.reason).toBe("limit");
		expect(prof.spent.until).toBeGreaterThan(Date.now() + 50 * 60_000);
		// the next prompt runs on B without switching again
		await say(id, "carried note");
		expect(texts(await transcript(id)).at(-1)).toBe("note without history"); // the note went only with the switched turn
		unspend("c1");
		expect((await api("POST", "/acp/profiles/c1/available")).json.profiles.find((p: any) => p.id === "c1").spent).toBeUndefined();
	});

	test("a pre-upgrade denial is preserved across account failover when global questions are Off", async () => {
		const id = await chat();
		try {
			const db = new Database(join(dir, "db.sqlite"));
			try { db.query("INSERT INTO settings (key,data) VALUES (?,?)").run(`cli_restriction:${id}`, JSON.stringify("deny")); }
			finally { db.close(); }
			expect((await api("PUT", "/configuration/tools", { disabled: ["ask_user"], approvalMode: "off" })).status).toBe(200);
			spend("c1");
			await say(id, "switch account");
			expect(app.sessions.get(id).model).toBe("c2");
			expect((await api("POST", `/sessions/${id}/messages`, { text: "ask permission", interactive: true })).status).toBe(202);
			await untilIdle(id);
			expect(texts(await transcript(id)).at(-1)).toBe("cancelled");
		} finally {
			unspend("c1");
			await api("PUT", "/configuration/tools", { disabled: [], approvalMode: "smart" });
			await api("DELETE", `/sessions/${id}`);
		}
	});

	test("the account it switches to gets the earlier conversation", async () => {
		const id = await chat("acp-claude/c2");
		await say(id, "first question");
		spend("c2");
		await say(id, "carried note");
		expect((await api("GET", `/sessions/${id}`)).json.model).toBe("c1");
		expect(texts(await transcript(id)).at(-1)).toBe("note has history");
		unspend("c2");
		await api("POST", "/acp/profiles/c2/available");
	});

	test("goes down the list while accounts are spent, never back to one it used, and fails when none is left", async () => {
		const id = await chat();
		spend("c1"); spend("c2");
		await say(id, "hello");
		expect((await api("GET", `/sessions/${id}`)).json.model).toBe("c3");
		expect(texts(await transcript(id)).at(-1)).toBe("hello");
		// all three spent now: the turn fails on the last one tried and the chat stays there
		spend("c3");
		for (const p of ["c1", "c2"]) await api("POST", `/acp/profiles/${p}/available`);
		const before = (await transcript(id)).length;
		await say(id, "again");
		const after = await transcript(id);
		expect(after.at(-1).stopReason).toBe("error");
		expect(after.length).toBeGreaterThan(before);
		expect(["c1", "c2", "c3"]).toContain((await api("GET", `/sessions/${id}`)).json.model);
		for (const p of ["c1", "c2", "c3"]) { unspend(p); await api("POST", `/acp/profiles/${p}/available`); }
	});

	test("priority follows the account order; an account left out of switching is skipped", async () => {
		const reordered = [PROFILES[0], { ...PROFILES[1], autoSwitch: false }, PROFILES[2], PROFILES[3], PROFILES[4]];
		const put = await api("PUT", "/acp/profiles", { profiles: reordered });
		expect(put.status).toBe(200);
		expect(put.json.profiles.find((p: any) => p.id === "c2").autoSwitch).toBe(false);
		const id = await chat();
		spend("c1");
		await say(id, "hello");
		expect((await api("GET", `/sessions/${id}`)).json.model).toBe("c3");
		unspend("c1");
		await api("POST", "/acp/profiles/c1/available");
		await api("PUT", "/acp/profiles", { profiles: PROFILES });
	});

	test("another CLI's switch is its own; codex says it its way; other failures never switch", async () => {
		const id = await chat("acp-codex/x1");
		spend("x1", "codex");
		await say(id, "hello");
		expect((await api("GET", `/sessions/${id}`)).json.model).toBe("x1"); // codex switching is off
		await api("PUT", "/acp/failover", { codex: { enabled: true } });
		await say(id, "hello");
		expect((await api("GET", `/sessions/${id}`)).json.model).toBe("x2");
		unspend("x1");
		await api("POST", "/acp/profiles/x1/available");

		const other = await chat();
		spend("c1", "other");
		await say(other, "hello");
		expect((await api("GET", `/sessions/${other}`)).json.model).toBe("c1");
		unspend("c1");
	});

	test("a successful reply cannot trigger switching; signed out switches only when asked", async () => {
		const id = await chat();
		spend("c1", "reply");
		await say(id, "hello");
		expect((await api("GET", `/sessions/${id}`)).json.model).toBe("c1");
		unspend("c1");
		await api("POST", "/acp/profiles/c1/available");

		const signedOut = await chat();
		spend("c1", "auth");
		rmSync(join(folder("c1"), ".fake-login"));
		await say(signedOut, "hello");
		expect((await api("GET", `/sessions/${signedOut}`)).json.model).toBe("c1");
		await api("PUT", "/acp/failover", { claude: { onSignedOut: true } });
		const again = await chat("acp-claude/c1");
		await say(again, "hello");
		expect((await api("GET", `/sessions/${again}`)).json.model).toBe("c2");
		unspend("c1");
		writeFileSync(join(folder("c1"), ".fake-login"), "ok");
		await api("PUT", "/acp/failover", { claude: { onSignedOut: false } });
		await api("POST", "/acp/profiles/c1/check");
	});

	test("a retried peer follow-up keeps its question policy until the next user prompt", async () => {
		const id = await chat();
		await app.sessions.configureSession(id, { toolOverrides: { ask_user: false } });
		// The fixture always answers pid, but the next prompt will fail over.
		spend("c1");
		await app.sessions.send(id, { text: "pid" });
		await app.sessions.send(id, { text: "bridge guidance", origin: "peer", mode: "follow_up" });
		await untilIdle(id);
		expect(app.sessions.get(id).model).toBe("c2");
		const guidance = texts(await transcript(id)).at(-1);
		expect(guidance).toContain("This is a peer run");
		expect(guidance).toContain("Proceed without asking again");
		await say(id, "bridge guidance");
		const user = texts(await transcript(id)).at(-1);
		expect(user).toContain("The user disabled questions");
		expect(user).not.toContain("This is a peer run");
	});

	test("Off preserves only the owner's one-time approval across account failover, not a queued peer's", async () => {
		const id = await chat();
		const path = `/sessions/${id}`;
		const questions: unknown[] = [];
		const off = app.bus.subscribe(e => { if (e.type === "question_requested") questions.push(e.data); }, id);
		try {
			expect((await api("PUT", "/configuration/tools", { disabled: ["ask_user"], approvalMode: "off" })).status).toBe(200);
			spend("c1", "slow");
			expect((await api("POST", `${path}/messages`, { text: "ask permission", interactive: true })).status).toBe(202);
			const sent = await app.sessions.send(id, { text: "ask permission", mode: "follow_up", origin: "peer" });
			expect(sent.accepted).toBe("follow_up");
			await untilIdle(id);
			expect(app.sessions.get(id).model).toBe("c2");
			expect(questions).toEqual([]);
			const replies = (await transcript(id)).filter(m => m.role === "assistant" && m.stopReason === "stop");
			expect(texts(replies)).toEqual(["yes", "cancelled"]);
		} finally {
			off();
			unspend("c1");
			await api("PUT", "/configuration/tools", { disabled: [], approvalMode: "smart" });
			await api("DELETE", path);
		}
	});

	test("messages queued behind the failed turn go over to the next account; nothing is dropped", async () => {
		const id = await chat();
		spend("c1", "slow");
		const first = await api("POST", `/sessions/${id}/messages`, { text: "say hello" });
		expect(first.status).toBeLessThan(300);
		await Bun.sleep(100);
		expect((await api("POST", `/sessions/${id}/messages`, { text: "queued after", mode: "follow_up" })).status).toBeLessThan(300);
		await untilIdle(id);
		expect((await api("GET", `/sessions/${id}`)).json.model).toBe("c2");
		const shown = texts(await transcript(id));
		expect(shown.at(-1)).toBe("queued after");
		expect(shown.at(-3)).toBe("hello");
	});

	for (const secondAccountSpent of [false, true]) {
		test(`an expired notice is not retried; promotion keeps its transcript entry (${secondAccountSpent ? "two switches" : "one switch"})`, async () => {
			const [watcher, asker] = [await chat(), await chat()];
			const { store, questions } = app.sessions as unknown as { store: SessionStore; questions: QuestionManager };
			store.watch(asker, watcher);
			spend("c1");
			if (secondAccountSpent) spend("c2");
			const { promise: delivered, resolve: onDelivered } = Promise.withResolvers<void>();
			const { promise: resume, resolve: release } = Promise.withResolvers<void>();
			const switchReasons: string[] = [];
			const off = app.bus.subscribe((e) => {
				if (e.type === "run_retrying") switchReasons.push((e.data as { reason: string }).reason);
			}, watcher);
			const request = AcpRpc.prototype.request;
			const prompts: string[] = [];
			const spy = spyOn(AcpRpc.prototype, "request").mockImplementation(async function (this: AcpRpc, method, params, onReply) {
				if (method === "session/prompt") {
					const text = JSON.stringify(params.prompt);
					prompts.push(text);
					if (text.includes("is waiting for an answer")) { onDelivered(); await resume; }
				}
				return request.call(this, method, params, onReply);
			});
			try {
				const answer = questions.ask({ sessionId: asker, toolCallId: "q", question: "still waiting?", allowFreeText: true });
				await delivered;
				await app.sessions.send(watcher, { text: "carried note", mode: "follow_up" });
				expect(questions.answer(asker, "q", { answer: "yes" })).toBe("ok");
				expect((await answer).status).toBe("answered");
				release();
				await untilIdle(watcher);
				expect((await api("GET", `/sessions/${watcher}`)).json.model).toBe(secondAccountSpent ? "c3" : "c2");
				expect(switchReasons).toEqual(secondAccountSpent
					? ["usage limit reached: Claude A → Claude B", "usage limit reached: Claude B → Claude C"]
					: ["usage limit reached: Claude A → Claude B"]);
				const all = await transcript(watcher);
				const promoted = all[2];
				if (secondAccountSpent) expect(all.at(-2).pipayaAccountSwitch).toEqual({ from: "Claude B", to: "Claude C", reason: "limit" });
				expect(promoted.role).toBe("user");
				expect(texts([promoted])).toEqual(["carried note"]);
				expect(promoted.pipayaAccountSwitch).toBeUndefined();
				expect(prompts).toHaveLength(secondAccountSpent ? 3 : 2);
				for (const prompt of prompts.slice(1)) {
					expect(prompt).toContain("This chat continues on another account");
					expect(prompt).not.toContain("still waiting?");
				}
			} finally {
				release();
				off();
				spy.mockRestore();
				await api("DELETE", `/sessions/${watcher}`);
				await api("DELETE", `/sessions/${asker}`);
			}
		});
	}

	test("a notice expiring during the new account's startup leaves history for the next prompt", async () => {
		const [watcher, asker] = [await chat(), await chat()];
		// The fake agent echoes the quoted markup in its reply.
		await say(watcher, "first question: `<pipaya-hint>example</pipaya-hint>` then more");
		const { store, questions } = app.sessions as unknown as { store: SessionStore; questions: QuestionManager };
		store.watch(asker, watcher);
		spend("c1");
		const { promise: starting, resolve: started } = Promise.withResolvers<void>();
		const { promise: resume, resolve: release } = Promise.withResolvers<void>();
		const request = AcpRpc.prototype.request;
		const prompts: string[] = [];
		const spy = spyOn(AcpRpc.prototype, "request").mockImplementation(async function (this: AcpRpc, method, params, onReply) {
			if (method === "session/prompt") prompts.push(JSON.stringify(params.prompt));
			if (method === "session/new" && prompts.some((text) => text.includes("expire while switching"))) { started(); await resume; }
			return request.call(this, method, params, onReply);
		});
		try {
			const answer = questions.ask({ sessionId: asker, toolCallId: "late", question: "expire while switching", allowFreeText: true });
			await starting;
			await app.sessions.send(watcher, { text: "carried note", mode: "follow_up" });
			expect(questions.answer(asker, "late", { answer: "yes" })).toBe("ok");
			expect((await answer).status).toBe("answered");
			release();
			await untilIdle(watcher);
			expect((await api("GET", `/sessions/${watcher}`)).json.model).toBe("c2");
			expect(prompts).toHaveLength(2);
			expect(prompts[1]).toContain("User: first question");
			// The CLI can receive other, separate hints (e.g. its tool guide).
			const carried = (JSON.parse(prompts[1]!) as { text?: string }[]).find(p => p.text?.includes("This chat continues on another account"))?.text;
			expect(carried).toContain("Agent: first question: `&lt;pipaya-hint>example&lt;/pipaya-hint>` then more");
			expect(carried?.match(/<\/?pipaya-hint>/g)).toEqual(["<pipaya-hint>", "</pipaya-hint>"]);
			expect(prompts[1]).not.toContain("expire while switching");
			const all = await transcript(watcher);
			expect(all.at(-2).pipayaAccountSwitch).toBeUndefined();
			expect(texts(all).at(-1)).toBe("note has history");
		} finally {
			release();
			spy.mockRestore();
			await api("DELETE", `/sessions/${watcher}`);
			await api("DELETE", `/sessions/${asker}`);
		}
	});

	test("the person stopping the run while it switches ends it; the chat is on the new account", async () => {
		const id = await chat();
		spend("c1");
		await api("POST", `/sessions/${id}/messages`, { text: "hang" });
		// stop as soon as the switch has happened (B hangs on "hang")
		for (let i = 0; i < 200 && (await api("GET", `/sessions/${id}`)).json.model !== "c2"; i++) await Bun.sleep(10);
		expect((await api("GET", `/sessions/${id}`)).json.model).toBe("c2");
		await Bun.sleep(100);
		expect((await api("POST", `/sessions/${id}/abort`)).status).toBeLessThan(300);
		await untilIdle(id);
		const last = (await transcript(id)).at(-1);
		expect(last.stopReason).toBe("aborted");
	});

	test("a spent account's own folder is never touched; the first chat on a spent account still tries it", async () => {
		const id = await chat("acp-claude/c2");
		spend("c2");
		spend("c1");
		spend("c3");
		await say(id, "hello");
		// all spent: tried in order, failed, and the chat stays on the last account tried
		const last = (await transcript(id)).at(-1);
		expect(last.stopReason).toBe("error");
		expect(readFileSync(join(folder("c1"), ".fake-spent-seen"), "utf8")).toContain("carried");
		expect(existsSync(join(folder("c2"), ".fake-login"))).toBe(true);
	});

	test("a tool already attempted is never repeated on another account", async () => {
		const id = await chat(); spend("c1", "after-tool");
		await say(id, "hello");
		expect((await api("GET", `/sessions/${id}`)).json.model).toBe("c1");
		const last = (await transcript(id)).at(-1);
		expect(last.stopReason).toBe("error");
		expect(last.pipayaLimit).toEqual(expect.objectContaining({ ranTools: true }));
		unspend("c1");
		await api("POST", "/acp/profiles/c1/available");
	});

	test("Antigravity's limit notice written as the reply switches accounts; with none left the reply says so and stays", async () => {
		const agents = ["agy-t1", "agy-t2"].map(id => ({ id, label: id, enabled: true, agent: "agy" }));
		expect((await api("PUT", "/acp/profiles", { profiles: [...PROFILES, ...agents] })).status).toBe(200);
		await api("PUT", "/acp/failover", { agy: { enabled: true } });
		const r = await api("POST", "/sessions", { provider: "acp-agy", model: "agy-t1", cwd: ws });
		spend("agy-t1", "agy-text");
		await say(r.json.id, "hello");
		expect((await api("GET", `/sessions/${r.json.id}`)).json.model).toBe("agy-t2");
		const all = await transcript(r.json.id);
		expect(texts(all).at(-1)).toBe("hello");
		const failed = all.find((m: any) => m.role === "assistant" && m.stopReason === "error");
		expect(failed.errorMessage).toStartWith("Individual quota reached");
		expect(failed.pipayaLimit.resetsAt).toBeGreaterThan(Date.now() + 80 * 60_000);
		expect(texts([failed])[0]).toBe("");
		expect((await api("GET", "/acp/profiles")).json.profiles.find((p: any) => p.id === "agy-t1").spent.reason).toBe("limit");
		// none left: the turn ends on the limit (with its reset), marked so the apps offer another model
		spend("agy-t2", "agy-text");
		await say(r.json.id, "again");
		const last = (await transcript(r.json.id)).at(-1);
		expect(last.stopReason).toBe("error");
		expect(last.pipayaLimit.resetsAt).toBeGreaterThan(Date.now());
		expect(last.pipayaLimit.ranTools).toBeUndefined();
		expect((await api("GET", `/sessions/${r.json.id}`)).json.model).toBe("agy-t2");
		for (const p of ["agy-t1", "agy-t2"]) { unspend(p); await api("POST", `/acp/profiles/${p}/available`); }
		// a notice after a tool ran: the account is marked spent, but the prompt is not re-run on the free one
		spend("agy-t2", "agy-text-after-tool");
		await say(r.json.id, "with a tool");
		const after = (await transcript(r.json.id)).at(-1);
		expect(after.stopReason).toBe("error");
		expect(after.pipayaLimit).toEqual(expect.objectContaining({ ranTools: true }));
		expect((await api("GET", `/sessions/${r.json.id}`)).json.model).toBe("agy-t2");
		expect((await api("GET", "/acp/profiles")).json.profiles.find((p: any) => p.id === "agy-t2").spent.reason).toBe("limit");
		expect((await transcript(r.json.id)).filter((m: any) => m.pipayaAccountSwitch).length).toBe(1);
		for (const p of ["agy-t1", "agy-t2"]) { unspend(p); await api("POST", `/acp/profiles/${p}/available`); }
		await api("DELETE", `/sessions/${r.json.id}`);
	});

	test("permission mode carries over before retrying on another account", async () => {
		const id = await chat(); await say(id, "first");
		expect((await api("POST", `/sessions/${id}/acp/mode`, { modeId: "review" })).status).toBe(200);
		spend("c1"); await say(id, "report mode");
		expect(texts(await transcript(id)).at(-1)).toBe("review");
	});

	test("an AGY account chosen by priority switches on a protocol refusal, not across CLIs", async () => {
		const agents = ["agy-b", "agy-a"].map(id => ({ id, label: id, enabled: true, agent: "agy" }));
		expect((await api("PUT", "/acp/profiles", { profiles: [...PROFILES, ...agents] })).status).toBe(200);
		await api("PUT", "/acp/failover", { agy: { enabled: true } });
		const r = await api("POST", "/sessions", { provider: "acp-agy", cwd: ws });
		expect(r.json.model).toBe("agy-b");
		spend("agy-b", "agy"); await say(r.json.id, "hello");
		expect((await api("GET", `/sessions/${r.json.id}`)).json.model).toBe("agy-a");
		expect(texts(await transcript(r.json.id)).at(-1)).toBe("hello");
		await api("DELETE", `/sessions/${r.json.id}`);
	});

	test("the settings are the owner's; bad values are refused", async () => {
		expect((await api("PUT", "/acp/failover", { claude: { enabled: "yes" } })).status).toBe(400);
		expect((await api("PUT", "/acp/failover", { gemini: { enabled: true } })).status).toBe(400);
		expect((await api("POST", "/acp/profiles/nope/available")).status).toBe(404);
	});
});

describe("one model for every account of a CLI (*/<model>)", () => {
	const deps = () => (app.sessions as any).acp;
	const both = () => {
		for (const id of ["c1", "c2", "c3"]) deps().profiles.catalogs.set(id, { modelOption: "model", models: [{ value: "default", name: "Default" }, { value: "big", name: "Big 1" }, { value: "small", name: "Small 1" }], efforts: [] });
	};
	beforeEach(async () => {
		for (const p of PROFILES) { unspend(p.id); deps().failover.forget(p.id); }
		both();
		await api("PUT", "/acp/profiles", { profiles: PROFILES });
		await api("PUT", "/acp/failover", { claude: { enabled: true, onSignedOut: false }, codex: { enabled: false, onSignedOut: false } });
	});
	const models = async () => (await api("GET", "/models")).json.models as any[];

	test("listed once per CLI model, beside each account's own", async () => {
		const all = await models();
		const auto = all.filter((m) => m.provider === "acp-claude" && m.acpAuto);
		expect(auto.map((m) => m.id).sort()).toEqual(["*/big", "*/small"]);
		expect(auto.find((m) => m.id === "*/big").name).toBe("Big 1");
		expect(all.some((m) => m.id === "c2/big")).toBe(true);
		// one account of a CLI switched on: nothing to choose between
		deps().profiles.catalogs.set("x1", { modelOption: "model", models: [{ value: "big", name: "Big 1" }], efforts: [] });
		await api("PUT", "/acp/profiles", { profiles: PROFILES.map((p) => (p.id === "x2" ? { ...p, enabled: false } : p)) });
		expect((await models()).filter((m) => m.provider === "acp-codex" && m.acpAuto).length).toBe(0);
		await api("PUT", "/acp/profiles", { profiles: PROFILES });
		expect((await models()).filter((m) => m.provider === "acp-codex" && m.acpAuto).map((m) => m.id)).toContain("*/big"); // every account's models, once
	});

	test("Auto skips exhausted quota windows even before an account has failed a turn", async () => {
		const runtime = deps();
		const read = runtime.quotaReading;
		try {
			const full = new Set(["c1"]);
			runtime.quotaReading = (id: string) => full.has(id) ? { status: "ok", windows: [{ id: "five_hour", label: "5-hour", usedPercent: 100, resetsAt: Date.now() + 60_000 }] } : undefined;
			const start = () => api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "*/big" });
			expect((await start()).json.model).toBe("c2/big");
			full.add("c2"); full.add("c3");
			expect((await start()).status).toBe(400);
			full.delete("c1");
			expect((await start()).json.model).toBe("c1/big");
		} finally {
			runtime.quotaReading = read;
		}
	});

	test("a new chat goes on the first account that can run it, and is not pinned", async () => {
		const r = await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "*/big" });
		expect(r.status).toBe(201);
		expect(r.json.model).toBe("c1/big");
		expect(r.json.accountPinned).toBeUndefined();
		// a spent first account is passed over
		deps().failover.mark("c1", "limit", Date.now() + 60_000);
		expect((await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "*/big" })).json.model).toBe("c2/big");
		// an account that hides the model is passed over too
		await api("PUT", "/acp/profiles", { profiles: PROFILES.map((p) => (p.id === "c2" ? { ...p, hiddenModels: ["big"] } : p)) });
		both();
		expect((await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "*/big" })).json.model).toBe("c3/big");
		// none left
		deps().failover.mark("c3", "limit", Date.now() + 60_000);
		expect((await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "*/big" })).status).toBe(400);
	});

	test("an empty source takes an automatic model on the sole eligible account before first send", async () => {
		for (const id of ["c2", "c3"]) deps().failover.mark(id, "limit", Date.now() + 60_000);
		const provider = "acp-claude";
		const { id } = (await api("POST", "/sessions", { cwd: ws, provider, model: "c1/big" })).json;
		const choice = { provider, model: "*/small" };
		const reply = await api("POST", `/sessions/${id}/handoff`, choice);
		expect(reply.json.error.code).toBe("empty_source");
		expect((await api("PATCH", `/sessions/${id}`, choice)).json.model).toBe("c1/small");
		await say(id, "hello");
		expect(texts(await transcript(id)).at(-1)).toBe("hello");
	});

	test("switching models in a chat keeps its account; a pinned chat is not moved by switching", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "c2/big", accountPinned: true })).json.id as string;
		expect((await api("GET", `/sessions/${id}`)).json.accountPinned).toBe(true);
		await say(id, "hello");
		const p = await api("PATCH", `/sessions/${id}`, { provider: "acp-claude", model: "*/small" });
		expect(p.status).toBe(200);
		expect(p.json.model).toBe("c2/small");
		expect(p.json.accountPinned).toBeUndefined();
		// pinned again by choosing the account: a spent account fails the turn instead of switching
		expect((await api("PATCH", `/sessions/${id}`, { provider: "acp-claude", model: "c2/small", accountPinned: true })).json.accountPinned).toBe(true);
		spend("c2");
		await say(id, "again");
		expect((await api("GET", `/sessions/${id}`)).json.model).toBe("c2/small");
		expect((await transcript(id)).at(-1).stopReason).toBe("error");
		// automatic again: the next turn moves on
		const back = await api("PATCH", `/sessions/${id}`, { provider: "acp-claude", model: "*/small" });
		expect(back.json.model).toBe("c2/small"); // still the account its memory is on
		await say(id, "third");
		expect((await api("GET", `/sessions/${id}`)).json.model).toBe("c1/small");
		unspend("c2");
	});

	test("an 'any account' default carries its strength; a bare or qualified 'any account' id goes on an account, unpinned", async () => {
		const set = await api("PUT", "/configuration/defaults", { provider: "acp-claude", model: "*/big", thinkingLevel: "high" });
		expect(set.status).toBe(200);
		try {
			const d = await api("POST", "/sessions", { cwd: ws });
			expect(d.status).toBe(201);
			expect(d.json.model).toBe("c1/big");
			expect(d.json.thinkingLevel).toBe("high");
			// "acp-claude/*/big" in `model` alone, with a pin asked for: still "any account", so no pin
			const q = await api("POST", "/sessions", { cwd: ws, model: "acp-claude/*/big", accountPinned: true });
			expect(q.status).toBe(201);
			expect(q.json.model).toBe("c1/big");
			expect(q.json.accountPinned).toBeUndefined();
		} finally {
			await api("PUT", "/configuration/defaults", null);
		}
	});

	test("the id never reaches a running CLI, and moving to an API model drops the pin", async () => {
		expect(() => deps().profiles.resolveModel("*/big")).toThrow();
		const id = (await api("POST", "/sessions", { cwd: ws, provider: "acp-claude", model: "c1/big", accountPinned: true })).json.id as string;
		const any = (await models()).find((m: any) => !m.provider.startsWith("acp"));
		if (!any) return;
		const p = await api("PATCH", `/sessions/${id}`, { provider: any.provider, model: any.id });
		expect(p.json.accountPinned).toBeUndefined();
	});
});

describe("an account's outbound proxy", () => {
	test("saved per account, masked in answers, kept when the mask comes back, refused when malformed", async () => {
		const withProxy = PROFILES.map((p) => p.id === "c1" ? { ...p, proxy: "socks5://user:secret@127.0.0.1:1080" } : p);
		const put = await api("PUT", "/acp/profiles", { profiles: withProxy });
		expect(put.status).toBe(200);
		const c1 = put.json.profiles.find((p: any) => p.id === "c1");
		expect(c1.proxy).toBe("socks5://user:********@127.0.0.1:1080");
		expect(JSON.stringify(put.json)).not.toContain("secret");
		// A client that predates proxies leaves the saved network route alone on a rename.
		const older = await api("PUT", "/acp/profiles", { profiles: PROFILES.map(({ proxy: _proxy, autoSwitch: _switch, ...p }) => ({ ...p, label: p.label + " old" })) });
		expect(older.json.profiles.find((p: any) => p.id === "c1").proxy).toBe(c1.proxy);
		// the apps send back what they were shown: the stored password stays
		const back = await api("PUT", "/acp/profiles", { profiles: put.json.profiles.map((p: any) => ({ id: p.id, label: p.label, agent: p.agent, enabled: p.enabled, ...(p.proxy ? { proxy: p.proxy } : {}) })) });
		expect(back.status).toBe(200);
		const db = new Database(join(dir, "db.sqlite"), { readonly: true });
		const stored = JSON.parse((db.query("SELECT data FROM settings WHERE key = 'acp_profiles'").get() as { data: string }).data);
		db.close();
		expect(stored.find((p: any) => p.id === "c1").proxy).toBe("socks5://user:secret@127.0.0.1:1080");
		// a mask sent for another host cannot reuse the password
		expect((await api("PUT", "/acp/profiles", { profiles: withProxy.map((p) => p.id === "c1" ? { ...p, proxy: "socks5://user:********@10.0.0.1:1080" } : p) })).status).toBe(400);
		for (const bad of ["ftp://h:1", "http://h:1/path", "not a url", "http://h:1?x=1"]) {
			expect((await api("PUT", "/acp/profiles", { profiles: PROFILES.map((p) => p.id === "c2" ? { ...p, proxy: bad } : p) })).status).toBe(400);
		}
		// the CLI goes out through it, and reaches pipaya's own bridge directly
		const id = await chat();
		await say(id, "which proxy");
		const [proxy, noProxy] = texts(await transcript(id)).at(-1).split("|");
		expect(proxy).toBe("socks5://user:secret@127.0.0.1:1080");
		expect(noProxy.split(",")).toEqual(expect.arrayContaining(["localhost", "127.0.0.1", "::1"]));
		// another account goes out the server's own way
		const other = await chat("acp-claude/c2");
		await say(other, "which proxy");
		expect(texts(await transcript(other)).at(-1).startsWith("none|") || !texts(await transcript(other)).at(-1).includes("secret")).toBe(true);
		// clearing it takes effect on the next CLI started
		expect((await api("PUT", "/acp/profiles", { profiles: PROFILES })).status).toBe(200);
		await say(id, "which proxy");
		expect(texts(await transcript(id)).at(-1)).not.toContain("secret");
	});

	test("the outbound IP check answers without showing the password", async () => {
		const put = await api("PUT", "/acp/profiles", { profiles: PROFILES.map((p) => p.id === "c1" ? { ...p, proxy: "http://user:secret@127.0.0.1:1" } : p) });
		expect(put.status).toBe(200);
		const r = await api("POST", "/acp/profiles/c1/proxy-check", {});
		expect(r.status).toBe(200);
		expect(r.json.ok).toBe(false);
		expect(r.json.via).toBe("proxy");
		expect(r.json.error).not.toContain("secret");
		expect((await api("POST", "/acp/profiles/nope/proxy-check", {})).status).toBe(404);
		expect((await api("POST", "/acp/profiles/c1/proxy-check", { proxy: "gopher://x" })).status).toBe(400);
		await api("PUT", "/acp/profiles", { profiles: PROFILES });
	});
});
