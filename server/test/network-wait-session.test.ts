import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp, type App } from "../src/app.ts";
import type { Config } from "../src/config.ts";
import { ECHO_MODEL, echoProviderBody, startEchoUpstream, type EchoUpstream } from "./support/openai-upstream.ts";

// The echo upstream plays a local gateway whose own way out is gone. Its error has no HTTP status (an SSE error event),
// so it gets the single 2 s retry of an unclassified error instead of the full 90 s.
const OTHER = { ...ECHO_MODEL, id: "echo-other", name: "Echo other" };
let app: App;
let dir: string;
let upstream: EchoUpstream;
let failing = false;
let online = false;
let hangCheck = false;
let checks = 0;
let openChecks = 0;

const call = async (on: App, method: any, url: string, payload?: unknown) => {
	const r = await on.server.inject({
		method,
		url,
		headers: { authorization: "Bearer test-token", ...(payload !== undefined ? { "content-type": "application/json" } : {}) },
		...(payload !== undefined ? { payload: JSON.stringify(payload) } : {}),
	});
	return { status: r.statusCode, json: r.body ? r.json() : undefined };
};
const api = (method: string, url: string, payload?: unknown) => call(app, method, url, payload);

async function make(name: string) {
	const data = join(dir, name);
	const ws = join(data, "ws");
	mkdirSync(ws, { recursive: true });
	const cfg: Config = { host: "127.0.0.1", port: 0, dataDir: data, dbPath: ":memory:", token: "test-token", workspaceRoot: ws, logLevel: "silent" };
	const made = await buildApp(cfg, { strictResponses: true, home: join(data, "home") });
	made.sessions.networkWait = {
		online: async (signal) => {
			checks++;
			if (!hangCheck) return online;
			openChecks++;
			await new Promise<void>((r) => signal!.addEventListener("abort", () => r(), { once: true }));
			openChecks--;
			return false;
		},
		resolvesPrivate: async () => false,
		checkEveryMs: 60_000,
		maxWaitMs: 6 * 3_600_000,
		now: () => performance.now(),
	};
	const body = { ...echoProviderBody(upstream.baseUrl), maxConcurrent: 1, models: [ECHO_MODEL, OTHER] };
	expect((await call(made, "PUT", "/configuration/providers/echo", body)).status).toBe(200);
	expect((await call(made, "PUT", "/configuration/defaults", { provider: "echo", model: ECHO_MODEL.id })).status).toBe(200);
	return made;
}

beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), "pipaya-network-wait-"));
	upstream = startEchoUpstream((body) => {
		if (!failing || body.model === OTHER.id) return undefined;
		if (upstream.requests.length === 1 && JSON.stringify(body.messages.at(-1)).includes("!drop")) return undefined;
		return new Response(`data: ${JSON.stringify({ error: { message: "dial tcp: lookup api.example.com: no such host" } })}\n\n`, { headers: { "content-type": "text/event-stream" } });
	});
	app = await make("main");
});
afterAll(async () => {
	await app.close();
	upstream.stop();
	rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
	upstream.requests.length = 0;
	failing = true;
	online = hangCheck = false;
	checks = openChecks = 0;
	app.sessions.networkWait = { ...app.sessions.networkWait, checkEveryMs: 60_000 };
});

async function until(done: () => boolean | Promise<boolean>, what: string, ms = 8000) {
	const end = Date.now() + ms;
	while (!(await done())) {
		if (Date.now() > end) throw new Error(`timed out: ${what}`);
		await Bun.sleep(5);
	}
}
/** A session whose request failed and now waits for the internet (or, with `hangCheck`, sits in the check itself). */
async function waiting(on = app, text = "hello") {
	const id = (await call(on, "POST", "/sessions", {})).json.id as string;
	const notices: any[] = [];
	on.bus.subscribe((e) => { if (e.type === "run_retrying") notices.push(e.data); }, id);
	await call(on, "POST", `/sessions/${id}/messages`, { text });
	await until(() => (hangCheck ? openChecks === 1 : notices.some((n) => n.offline)), "the wait");
	return { id, notices };
}
const idle = async (id: string) => !(await api("GET", `/sessions/${id}/status`)).json.running;
const finished = (id: string) => app.bus.history({ sessionId: id, after: 0, limit: 100 }).findLast((e) => e.type === "run_finished")?.data as { status: string } | undefined;
const lastMessage = async (id: string) => (await api("GET", `/sessions/${id}/messages`)).json.messages.at(-1).message;

test("a run waits without holding the connection's only slot, then answers once the connection is back", async () => {
	app.sessions.networkWait = { ...app.sessions.networkWait, checkEveryMs: 50 };
	const { id, notices } = await waiting();
	expect(notices.find((n) => n.offline)).toMatchObject({ provider: "echo", model: ECHO_MODEL.id, delayMs: 50, offline: true });
	expect(await idle(id)).toBe(false);

	const other = (await api("POST", "/sessions", { provider: "echo", model: OTHER.id })).json.id as string;
	await api("POST", `/sessions/${other}/messages`, { text: "me first" });
	await until(() => idle(other), "the other session");
	expect(JSON.stringify((await lastMessage(other)).content)).toContain("Echo: me first");
	expect(await idle(id)).toBe(false);

	failing = false;
	online = true;
	await until(() => idle(id), "the answer");
	expect(JSON.stringify((await lastMessage(id)).content)).toContain("Echo: hello");
	expect(finished(id)?.status).toBe("ok");
	expect(notices.at(-1).offline).toBeUndefined();
}, 15_000);

test("a reply cut off mid-answer waits as well when its repeated request finds the machine offline", async () => {
	app.sessions.networkWait = { ...app.sessions.networkWait, checkEveryMs: 50 };
	const { id, notices } = await waiting(app, "!drop hello");
	expect(notices[0]).toMatchObject({ restart: true });
	failing = false;
	online = true;
	await until(() => idle(id), "the answer");
	expect(await lastMessage(id)).toMatchObject({ stopReason: "stop" });
}, 15_000);

test("a token budget used up during the wait ends it instead of checking in a tight loop", async () => {
	app.sessions.networkWait = { ...app.sessions.networkWait, checkEveryMs: 100 };
	const { id } = await waiting();
	const live = (app.sessions as any).live.get(id);
	live.stopCause = "budget"; // what checkBudget() sets; it does not abort the request
	const seen = checks;
	await until(() => idle(id), "the end of the run", 2000);
	expect(checks - seen).toBeLessThan(3);
}, 15_000);

test("a budget lowered during the wait sends no further model request", async () => {
	app.sessions.networkWait = { ...app.sessions.networkWait, checkEveryMs: 50 };
	failing = false;
	const id = (await api("POST", "/sessions", {})).json.id as string;
	await api("POST", `/sessions/${id}/messages`, { text: "spend some tokens" });
	await until(() => idle(id), "the first answer");
	failing = true;
	let offline = false;
	const off = app.bus.subscribe((e) => { if (e.type === "run_retrying" && (e.data as any).offline) offline = true; }, id);
	await api("POST", `/sessions/${id}/messages`, { text: "hello" });
	await until(() => offline, "the wait");
	off();
	const sent = upstream.requests.length;
	expect((await api("PATCH", `/sessions/${id}`, { tokenBudget: 1 })).status).toBe(200);
	failing = false;
	online = true;
	await until(() => idle(id), "the end of the run");
	expect(upstream.requests.length).toBe(sent);
	expect(finished(id)).toMatchObject({ cause: "budget" });
}, 15_000);

test("a connection with its own proxy, or a key with one, fails instead of waiting", async () => {
	// The proxy is the echo upstream itself; the made-up public address is never contacted.
	const proxy = new URL(upstream.baseUrl).origin;
	const base = { ...echoProviderBody("http://api.example.com/v1"), models: [ECHO_MODEL] };
	for (const [name, body] of [["connection", { ...base, proxy }], ["key", { ...base, keys: [{ key: "sk-test", proxy }] }]] as const) {
		expect([name, (await api("PUT", "/configuration/providers/proxied", body)).status]).toEqual([name, 200]);
		const id = (await api("POST", "/sessions", { provider: "proxied", model: ECHO_MODEL.id })).json.id as string;
		const sent = upstream.requests.length;
		await api("POST", `/sessions/${id}/messages`, { text: "hello" });
		await until(() => idle(id), `the error (${name})`, 5000);
		expect([name, upstream.requests.length - sent, checks, finished(id)?.status]).toEqual([name, 2, 0, "error"]);
	}
}, 20_000);

for (const inCheck of [false, true]) {
	const during = inCheck ? "the check" : "the wait";
	test(`stop, close, delete and a model change end ${during} at once`, async () => {
		for (const how of ["stop", "close", "delete", "model"] as const) {
			hangCheck = inCheck;
			const { id } = await waiting();
			hangCheck = false;
			const sent = upstream.requests.length;
			const start = performance.now();
			if (how === "stop") await api("POST", `/sessions/${id}/abort`);
			else if (how === "close") await api("PATCH", `/sessions/${id}`, { closed: true });
			else if (how === "delete") expect((await api("DELETE", `/sessions/${id}`)).status).toBeLessThan(300);
			else await api("PATCH", `/sessions/${id}`, { model: OTHER.id });
			if (how !== "delete") await until(() => idle(id), how);
			expect(performance.now() - start).toBeLessThan(1500);
			expect(openChecks).toBe(0);
			if (how === "model") {
				expect(await lastMessage(id)).toMatchObject({ stopReason: "stop", model: OTHER.id });
				continue;
			}
			if (how !== "delete") expect(finished(id)?.status).toBe("aborted");
			const seen = checks;
			await Bun.sleep(30);
			expect([upstream.requests.length, checks]).toEqual([sent, seen]);
		}
	}, 30_000);

	test(`closing the server is not held up by ${during}`, async () => {
		const own = await make(inCheck ? "down-check" : "down-wait");
		hangCheck = inCheck;
		await waiting(own);
		const start = performance.now();
		await own.close();
		expect(performance.now() - start).toBeLessThan(1500);
		expect(openChecks).toBe(0);
	}, 15_000);
}
