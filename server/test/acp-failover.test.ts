import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpFailover, classifyAcpFailure, EXHAUSTED_DEFAULT_MS, modelOnAccount, resetFromReading } from "../src/acp/failover.ts";
import { RpcError } from "../src/acp/rpc.ts";
import { buildApp, type App } from "../src/app.ts";
import type { Config } from "../src/config.ts";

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
	{ id: "c1", label: "Claude A", agent: "claude", enabled: true },
	{ id: "c2", label: "Claude B", agent: "claude", enabled: true },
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
	for (const name of ["claude-agent-acp", "codex-acp"]) {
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
		expect(classifyAcpFailure({ error: new RpcError(-32603, "Claude AI usage limit reached", { errorKind: "rate_limit", rateLimit: { resetsAt: 1_900_000_000 } }) })).toEqual({ kind: "quota", resetsAt: 1_900_000_000_000 });
		expect(classifyAcpFailure({ error: new RpcError(-32603, "x", { codexErrorInfo: "usageLimitExceeded" }) }).kind).toBe("quota");
		expect(classifyAcpFailure({ error: new Error("RESOURCE_EXHAUSTED: You have exhausted your quota on this model.") }).kind).toBe("quota");
		expect(classifyAcpFailure({ error: new Error("individual quota reached") }).kind).toBe("quota");
		expect(classifyAcpFailure({ error: new Error("429 Too Many Requests") }).kind).toBe("quota");
		expect(classifyAcpFailure({ replyText: "You have exhausted your quota on this model." }).kind).toBe("quota");
		// server capacity is everyone's: another account would meet it too
		expect(classifyAcpFailure({ error: new Error("model_capacity_exhausted: overloaded") }).kind).toBe("other");
		expect(classifyAcpFailure({ error: new Error("503 overloaded") }).kind).toBe("other");
		expect(classifyAcpFailure({ error: new Error("synthetic crash") }).kind).toBe("other");
		// a long answer that only mentions quotas is an answer, not a failure
		expect(classifyAcpFailure({ replyText: `Here is how quotas work: ${"x".repeat(600)}` }).kind).toBe("other");
		expect(classifyAcpFailure({ replyText: "Your quota is exhausted, says the docs" }).kind).toBe("other");
		expect(classifyAcpFailure({ signedOut: true }).kind).toBe("auth");
		expect(classifyAcpFailure({}).kind).toBe("other");
	});

	test("a spent account counts until its reset (capped), a default without one, and comes back with a reading that has room", () => {
		const f = new AcpFailover(new Database(":memory:"));
		let now = 1_000_000;
		f.now = () => now;
		f.mark("a", "quota");
		expect(f.spentUntil("a")?.until).toBe(now + EXHAUSTED_DEFAULT_MS);
		f.mark("b", "quota", now + 3_600_000);
		expect(f.spentUntil("b")?.until).toBe(now + 3_600_000);
		f.mark("c", "quota", now + 400 * 24 * 3_600_000); // a broken reset time does not keep it out for good
		expect(f.spentUntil("c")!.until).toBeLessThan(now + 9 * 24 * 3_600_000);
		f.mark("d", "quota", now - 5); // already past: the default wait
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
		f.mark("a", "quota");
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

describe("automatic account switching in a chat", () => {
	// each test starts from every account usable and switching as the test says
	beforeEach(async () => {
		for (const p of PROFILES) { unspend(p.id); await api("POST", `/acp/profiles/${p.id}/available`); }
		await api("PUT", "/acp/profiles", { profiles: PROFILES });
		await api("PUT", "/acp/failover", { claude: { enabled: true, onSignedOut: false }, codex: { enabled: false, onSignedOut: false } });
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
		expect(put.json.failover.claude).toEqual({ enabled: true, onSignedOut: false });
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
		expect(retry.content[0].text).toStartWith("<pipaya-switch>");
		expect(JSON.parse(retry.content[0].text.replace(/<\/?pipaya-switch>/g, ""))).toEqual({ from: "Claude A", to: "Claude B", reason: "quota" });
		expect(all.at(-3).stopReason).toBe("error");
		expect(all.filter((m: any) => m.role === "user").length).toBe(3);
		// A is out of switching until its reset; the settings say so
		const prof = (await api("GET", "/acp/profiles")).json.profiles.find((p: any) => p.id === "c1");
		expect(prof.spent.reason).toBe("quota");
		expect(prof.spent.until).toBeGreaterThan(Date.now() + 50 * 60_000);
		// the next prompt runs on B without switching again
		await say(id, "carried note");
		expect(texts(await transcript(id)).at(-1)).toBe("note without history"); // the note went only with the switched turn
		unspend("c1");
		expect((await api("POST", "/acp/profiles/c1/available")).json.profiles.find((p: any) => p.id === "c1").spent).toBeUndefined();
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

	test("a reply that is only the CLI's quota message counts; signed out switches only when asked", async () => {
		const id = await chat();
		spend("c1", "reply");
		await say(id, "hello");
		expect((await api("GET", `/sessions/${id}`)).json.model).toBe("c2");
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

	test("the settings are the owner's; bad values are refused", async () => {
		expect((await api("PUT", "/acp/failover", { claude: { enabled: "yes" } })).status).toBe(400);
		expect((await api("PUT", "/acp/failover", { gemini: { enabled: true } })).status).toBe(400);
		expect((await api("POST", "/acp/profiles/nope/available")).status).toBe(404);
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
