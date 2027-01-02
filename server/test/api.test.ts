import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { EXTENSION_CALLER_HEADER } from "../src/auth-policy.ts";
import { buildApp, type App } from "../src/app.ts";
import { MAX_FILE_BYTES } from "../src/uploads.ts";
import { MAX_IMAGES } from "../src/schemas.ts";
import type { Config } from "../src/config.ts";
import { ECHO_MODEL, ECHO_PNG, echoProviderBody, startEchoUpstream, type EchoUpstream } from "./support/openai-upstream.ts";

let app: App;
let base: string;
let dir: string;
let upstream: EchoUpstream;
const TOKEN = "test-token";
const auth = { authorization: `Bearer ${TOKEN}` };

const api = async (method: string, path: string, body?: unknown, headers: Record<string, string> = auth) => {
	const res = await fetch(base + path, {
		method,
		headers: { ...headers, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
		body: body !== undefined ? JSON.stringify(body) : undefined,
	});
	const text = await res.text();
	return { status: res.status, json: text ? JSON.parse(text) : undefined };
};

const untilIdle = async (id: string) => {
	for (let i = 0; i < 200; i++) {
		const { json } = await api("GET", `/sessions/${id}/status`);
		if (!json.running) return;
		await Bun.sleep(25);
	}
	throw new Error("session never went idle");
};

beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), "pipaya-test-"));
	upstream = startEchoUpstream();
	const cfg: Config = {
		host: "0.0.0.0",
		port: 0,
		dataDir: dir,
		dbPath: join(dir, "test.db"),
		token: TOKEN,
		workspaceRoot: join(dir, "ws"),
		logLevel: "silent",
	};
	app = await buildApp(cfg, { strictResponses: true, extensionDirs: [] });
	await app.server.listen({ host: "0.0.0.0", port: 0 });
	const addr = app.server.server.address() as { port: number };
	base = `http://127.0.0.1:${addr.port}`;
	// Fresh servers have an empty catalog: register the local echo upstream like any user would.
	expect((await api("PUT", "/configuration/providers/echo", echoProviderBody(upstream.baseUrl))).status).toBe(200);
	expect((await api("PUT", "/configuration/defaults", { provider: "echo", model: ECHO_MODEL.id })).status).toBe(200);
});

afterAll(async () => {
	await app.close();
	upstream.stop();
	rmSync(dir, { recursive: true, force: true });
});

/** Read SSE frames until `until` returns true or the deadline passes. */
async function collectSse(path: string, until: (events: any[]) => boolean, headers: Record<string, string> = auth) {
	const ctrl = new AbortController();
	const res = await fetch(base + path, { headers, signal: ctrl.signal });
	expect(res.headers.get("content-type")).toContain("text/event-stream");
	const events: any[] = [];
	const reader = res.body!.getReader();
	const decoder = new TextDecoder();
	let buf = "";
	const deadline = Date.now() + 5000;
	try {
		while (Date.now() < deadline && !until(events)) {
			const { value, done } = await Promise.race([
				reader.read(),
				Bun.sleep(300).then(() => ({ value: undefined, done: false })),
			]);
			if (done) break;
			if (!value) continue;
			buf += decoder.decode(value, { stream: true });
			let i: number;
			while ((i = buf.indexOf("\n\n")) !== -1) {
				const frame = buf.slice(0, i);
				buf = buf.slice(i + 2);
				const data = frame.split("\n").find((l) => l.startsWith("data: "));
				if (data) events.push(JSON.parse(data.slice(6)));
			}
		}
	} finally {
		ctrl.abort();
	}
	return events;
}

describe("API contracts", () => {
	test("removed web routes return JSON errors, never HTML or assets", async () => {
		for (const path of ["/", "/docs", "/docs/", "/docs/json", "/openapi.json", "/settings", "/settings/", "/settings/app.js", "/settings/style.css", "/settings/fonts/manrope-variable.woff2"]) {
			const missing = await api("GET", path);
			expect(missing.status).toBe(404);
			expect(missing.json.error.code).toBe("not_found");
			const unauthenticated = await api("GET", path, undefined, {});
			expect(unauthenticated.status).toBe(401);
			expect(unauthenticated.json.error.code).toBe("unauthorized");
		}
	});

	test("health exception applies only to the exact GET endpoint", async () => {
		expect((await api("GET", "/health?probe=1", undefined, {})).status).toBe(200);
		expect((await api("GET", "/health/private", undefined, {})).status).toBe(401);
		expect((await api("POST", "/health", {}, {})).status).toBe(401);
	});

	test("separate client origins can preflight authenticated configuration requests", async () => {
		const res = await fetch(`${base}/configuration`, { method: "OPTIONS", headers: {
			Origin: "http://100.64.0.1:1420", "Access-Control-Request-Method": "PUT", "Access-Control-Request-Headers": "authorization,content-type",
		} });
		expect(res.status).toBe(204);
		expect(res.headers.get("access-control-allow-origin")).toBe("http://100.64.0.1:1420");
		expect(res.headers.get("access-control-allow-headers")).toContain("authorization");
	});

	test("CORS rejects untrusted web origins but allows Tailscale, LAN, loopback and Tauri clients", async () => {
		const preflight = (origin: string) => fetch(`${base}/configuration`, { method: "OPTIONS", headers: {
			Origin: origin, "Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": "authorization",
		} });
		for (const origin of ["https://evil.example", "http://100.200.0.1:1420", "http://172.32.0.1", "null"]) {
			expect((await preflight(origin)).headers.get("access-control-allow-origin")).toBeNull();
		}
		for (const origin of ["http://100.64.0.1:1420", "http://localhost:1420", "http://192.168.0.5:8787", "tauri://localhost", "http://tauri.localhost"]) {
			expect((await preflight(origin)).headers.get("access-control-allow-origin")).toBe(origin);
		}
	});

	test("SSE responses only echo trusted origins", async () => {
		const open = async (origin: string) => {
			const ctrl = new AbortController();
			const res = await fetch(`${base}/events?token=${TOKEN}`, { headers: { Origin: origin }, signal: ctrl.signal });
			const allow = res.headers.get("access-control-allow-origin");
			ctrl.abort();
			return allow;
		};
		expect(await open("https://evil.example")).toBeNull();
		expect(await open("http://100.64.0.1:1420")).toBe("http://100.64.0.1:1420");
	});

	test("event catalog covers every event type the server publishes", async () => {
		const catalog = (await api("GET", "/events/types")).json.events;
		const known = new Set(catalog.map((e: any) => e.type));
		const id = (await api("POST", "/sessions", {})).json.id as string;
		await api("POST", `/sessions/${id}/messages`, { text: "!bash echo hi" });
		await untilIdle(id);
		const hist = (await api("GET", `/events/history?sessionId=${id}&limit=1000`)).json.events;
		for (const e of hist) expect(known.has(e.type)).toBe(true);
		expect(catalog.find((e: any) => e.type === "message_update").persisted).toBe(false);
	});

	test("chat hints only report this session's optional records; defaults stay compatible", async () => {
		const id = (await api("POST", "/sessions", {})).json.id;
		const other = (await api("POST", "/sessions", {})).json.id;
		const db = app.sessions["store"].database;
		const hints = async (sid: string) => (await api("GET", `/sessions/${sid}?view=chat`)).json.chat;
		db.query("INSERT INTO extension_entries(session_id, extension, type, data, created_at) VALUES (?, 'test', 'note', '{}', 1)").run(id);
		expect(await hints(id)).toEqual({ questions: [], hasEntries: true, hasCheckpoints: false });
		db.query("INSERT INTO file_checkpoints(session_id, turn_seq, path, rel_path, existed, created_at) VALUES (?, 0, 'item', 'item', 0, 1)").run(id);
		expect(await hints(id)).toEqual({ questions: [], hasEntries: true, hasCheckpoints: true });
		expect(await hints(other)).toEqual({ questions: [], hasEntries: false, hasCheckpoints: false });
		expect((await api("GET", "/sessions/missing?view=chat")).status).toBe(404);
	});

	test("ask_user waits for an answer, validates it, and hands it to the model", async () => {
		const id = (await api("POST", "/sessions", {})).json.id as string;
		const args = JSON.stringify({ question: "Which one?", options: ["red", "blue"], allowFreeText: false });
		await api("POST", `/sessions/${id}/messages`, { text: `!ask_user ${args}` });
		let q: any;
		for (let i = 0; i < 100 && !q; i++) {
			q = (await api("GET", `/questions?sessionId=${id}`)).json.questions[0];
			await Bun.sleep(20);
		}
		expect(q).toMatchObject({ sessionId: id, question: "Which one?", options: ["red", "blue"], allowFreeText: false });
		expect((await api("GET", `/sessions/${id}/status`)).json.pendingQuestions).toBe(1);
		const detail = (await api("GET", `/sessions/${id}?view=chat`)).json;
		expect(detail.chat).toEqual({ questions: [q], hasEntries: false, hasCheckpoints: false });
		expect(detail.status.pendingQuestions).toBe(1);
		expect((await api("GET", `/sessions/${id}`)).json.chat).toBeUndefined();
		expect(app.sessions.restartBlocker()).toBe("work");
		const activity = (await api("GET", "/activity")).json;
		expect(activity.sessions.find((s: any) => s.sessionId === id)).toMatchObject({ running: true, pendingQuestions: 1 });
		const head = (await api("GET", "/events/history?after=0&limit=1&view=activity")).json;
		expect(head).toEqual({ latestId: app.bus.latestId(), events: [], activity });
		const history = (await api("GET", "/events/history?after=0&limit=1")).json;
		expect(history.activity).toBeUndefined();
		expect(history.events).toHaveLength(1);

		// an answer outside the options is refused and the question stays open
		expect((await api("POST", `/sessions/${id}/questions/${q.toolCallId}`, { answer: "green" })).status).toBe(400);
		expect((await api("GET", `/questions?sessionId=${id}`)).json.questions).toHaveLength(1);
		expect((await api("POST", `/sessions/${id}/questions/nope`, { answer: "red" })).status).toBe(404);

		expect((await api("POST", `/sessions/${id}/questions/${q.toolCallId}`, { answer: "blue" })).status).toBe(200);
		await untilIdle(id);
		expect((await api("GET", `/questions?sessionId=${id}`)).json.questions).toEqual([]);
		// answering twice: nothing is waiting any more
		expect((await api("POST", `/sessions/${id}/questions/${q.toolCallId}`, { answer: "blue" })).status).toBe(404);

		const hist = (await api("GET", `/events/history?sessionId=${id}&limit=1000`)).json.events;
		expect(hist.some((e: any) => e.type === "question_requested")).toBe(true);
		expect(hist.find((e: any) => e.type === "question_resolved").data).toMatchObject({ answered: true, source: "user" });
		const msgs = JSON.stringify((await api("GET", `/sessions/${id}/messages`)).json.messages);
		expect(msgs).toContain("Tool ask_user finished:\\nblue");
	});

	test("ask_user shows a repeated option once", async () => {
		const id = (await api("POST", "/sessions", {})).json.id as string;
		const args = JSON.stringify({ questions: [{ question: "A?", options: ["yes", "no", "yes"] }, { question: "B?", options: ["x", "x"] }] });
		await api("POST", `/sessions/${id}/messages`, { text: `!ask_user ${args}` });
		let q: any;
		for (let i = 0; i < 100 && !q; i++) {
			q = (await api("GET", `/questions?sessionId=${id}`)).json.questions[0];
			await Bun.sleep(20);
		}
		expect(q.options).toEqual(["yes", "no"]);
		expect(q.items.map((x: any) => x.options)).toEqual([["yes", "no"], ["x"]]);
		expect((await api("POST", `/sessions/${id}/questions/${q.toolCallId}`, { answers: ["yes", "x"] })).status).toBe(200);
		await untilIdle(id);
	});

	test("ask_user passes a scale on to the client only with options", async () => {
		const id = (await api("POST", "/sessions", {})).json.id as string;
		const args = JSON.stringify({ questions: [{ question: "How hard?", options: ["low", "medium", "high"], scale: true }, { question: "Name?", scale: true }] });
		await api("POST", `/sessions/${id}/messages`, { text: `!ask_user ${args}` });
		let q: any;
		for (let i = 0; i < 100 && !q; i++) {
			q = (await api("GET", `/questions?sessionId=${id}`)).json.questions[0];
			await Bun.sleep(20);
		}
		expect(q.scale).toBe(true);
		expect(q.items.map((x: any) => x.scale ?? false)).toEqual([true, false]);
		expect((await api("POST", `/sessions/${id}/questions/${q.toolCallId}`, { answers: ["high", "x"] })).status).toBe(200);
		await untilIdle(id);
	});

	test("ask_user takes several picks, option descriptions, and a question left to the agent", async () => {
		const id = (await api("POST", "/sessions", {})).json.id as string;
		const args = JSON.stringify({ questions: [
			{ question: "Which checks?", options: ["lint", "test", "build"], descriptions: ["fast", "", "slow"], multiple: true, allowFreeText: false },
			{ question: "Branch?", options: ["main", "dev"], descriptions: ["only one"], recommended: "main" },
		] });
		await api("POST", `/sessions/${id}/messages`, { text: `!ask_user ${args}` });
		let q: any;
		for (let i = 0; i < 100 && !q; i++) {
			q = (await api("GET", `/questions?sessionId=${id}`)).json.questions[0];
			await Bun.sleep(20);
		}
		expect(q.items[0]).toMatchObject({ multiple: true, descriptions: ["fast", "", "slow"] });
		expect(q.items[1].descriptions).toBeUndefined(); // one line for two options: dropped
		const answer = (answers: unknown[]) => api("POST", `/sessions/${id}/questions/${q.toolCallId}`, { answers });
		expect((await answer(["lint\nnope", "main"])).status).toBe(400); // a pick outside the options
		expect((await answer(["\n", "main"])).status).toBe(400); // no pick at all
		expect((await answer(["test\nlint\ntest", null])).status).toBe(200);
		await untilIdle(id);
		const msgs = JSON.stringify((await api("GET", `/sessions/${id}/messages`)).json);
		expect(msgs).toContain("→ test | lint");
		expect(msgs).toContain("→ (left to you: decide)");
	});

	test("ask_user: a single question left to the agent says so", async () => {
		const id = (await api("POST", "/sessions", {})).json.id as string;
		await api("POST", `/sessions/${id}/messages`, { text: `!ask_user ${JSON.stringify({ question: "Name?", options: ["a", "b"], recommended: "b" })}` });
		let q: any;
		for (let i = 0; i < 100 && !q; i++) {
			q = (await api("GET", `/questions?sessionId=${id}`)).json.questions[0];
			await Bun.sleep(20);
		}
		expect((await api("POST", `/sessions/${id}/questions/${q.toolCallId}`, { answer: null })).status).toBe(200);
		await untilIdle(id);
		expect(JSON.stringify((await api("GET", `/sessions/${id}/messages`)).json)).toContain("The user left this to you");
	});

	test("switchable tools can be turned off, locked ones cannot", async () => {
		const info = (await api("GET", "/configuration")).json.tools;
		expect(info.toggleable).toEqual(["glob", "ask_user", "peer", "delegate", "schedule", "goal", "mcp", "sidebar", "app_settings", "server_settings", "mcp_skill"]); // plus whatever extensions mark `switchable`
		expect(info.locked).toContain("read");
		expect((await api("PUT", "/configuration/tools", { disabled: ["read"] })).status).toBe(400);
		expect((await api("PUT", "/configuration/tools", { disabled: ["delegate"] })).json.disabled).toEqual(["delegate"]);
		expect((await api("PUT", "/configuration/tools", { disabled: ["nonexistent"] })).status).toBe(400);
		// role list: authenticated; the editor needs each role's instructions
		expect((await api("GET", "/configuration/subagents", undefined, {})).status).toBe(401);
		const roles = await api("GET", "/configuration/subagents");
		expect(roles.status).toBe(200);
		for (const r of roles.json.subagents) expect(typeof r.prompt).toBe("string");
		expect((await api("PUT", "/configuration/tools", { disabled: [] })).json.disabled).toEqual([]);
	});

	test("session tool preferences follow defaults unless pinned, even after a context snapshot", async () => {
		const a = (await api("POST", "/sessions", {})).json.id as string;
		const b = (await api("POST", "/sessions", {})).json.id as string;
		const enabled = async (id: string, name: string) => (await api("GET", `/sessions/${id}/context?breakdown=0`)).json.toolSpecs.find((t: { name: string }) => t.name === name)?.enabled;
		try {
			await api("POST", `/sessions/${a}/messages`, { text: "hello" });
			await untilIdle(a);
			expect((await api("PATCH", `/sessions/${a}`, { tools: [] })).status).toBe(409);
			for (const toolOverrides of [{ read: false }, { bogus: true }, { ask_user: "no" }]) {
				expect((await api("PATCH", `/sessions/${a}`, { toolOverrides })).status).toBe(400);
			}
			const toolOverrides = { ask_user: true, peer: false };
			expect((await api("PATCH", `/sessions/${a}`, { toolOverrides })).json.toolOverrides).toEqual(toolOverrides);
			expect(await enabled(a, "peer")).toBe(false);
			expect(await enabled(b, "peer")).toBe(true);
			await api("PUT", "/configuration/tools", { disabled: ["ask_user", "delegate"] });
			expect(await enabled(a, "ask_user")).toBe(true);
			expect(await enabled(b, "ask_user")).toBe(false);
			expect(await enabled(a, "delegate")).toBe(false);
			expect((await api("GET", `/sessions/${a}`)).json.toolOverrides).toEqual(toolOverrides);
			expect((await api("PATCH", `/sessions/${a}`, { toolOverrides: { peer: null, goal: false } })).json.toolOverrides).toEqual({ ask_user: true, goal: false });
			expect((await api("PATCH", `/sessions/${a}`, { toolOverrides: {} })).json.toolOverrides).toEqual({});
			expect(await enabled(a, "ask_user")).toBe(false);
			expect(await enabled(a, "peer")).toBe(true);
		} finally {
			await api("PUT", "/configuration/tools", { disabled: [] });
			for (const id of [a, b]) await api("DELETE", `/sessions/${id}`);
		}
	});

	test("transcript search limits by session, cursor and role", async () => {
		const id = (await api("POST", "/sessions", {})).json.id;
		const path = `/sessions/${id}`;
		await api("POST", `${path}/messages`, { text: "FindME 무지개" });
		await untilIdle(id);
		const results = await api("POST", `${path}/search`, { query: "findme", role: "user" });
		expect(results.status).toBe(200);
		expect(results.json.hits).toEqual([{ seq: 0, role: "user", snippet: "FindME 무지개" }]);
		expect((await api("POST", `${path}/search`, { query: "무지개", before: 0 })).json.hits).toEqual([]);
		expect((await api("POST", `${path}/search`, { query: "a".repeat(513) })).status).toBe(400);
		await api("DELETE", path);
	});

	test("chat media lists attached images and serves their bytes", async () => {
		const id = (await api("POST", "/sessions", {})).json.id;
		const path = `/sessions/${id}`;
		expect((await api("GET", `${path}/media`)).json).toEqual({ items: [], before: null });
		const { store } = app.sessions as unknown as { store: import("../src/store.ts").SessionStore };
		store.appendMessage(id, 0, { role: "user", content: [{ type: "image", data: "aGk=", mimeType: "image/png" }], timestamp: 5 });
		const media = await api("GET", `${path}/media`);
		expect(media.json.items).toEqual([{ seq: 0, role: "user", kind: "image", mimeType: "image/png", name: "image-1", ts: 5, image: 0 }]);
		expect((await api("GET", `${path}/messages/0/images/1`)).status).toBe(404);
		expect((await api("GET", "/sessions/missing/media")).status).toBe(404);
		await api("DELETE", path);
	});

	test("copy settings creates an independent empty chat without moving the handle", async () => {
		const source = (await api("POST", "/sessions", { systemPrompt: "custom", tools: ["read"] })).json.id;
		const path = `/sessions/${source}`;
		const settings = { purpose: "Review", toolOverrides: { ask_user: false, peer: true } };
		await api("PATCH", path, { name: "copy-source", ...settings });
		await api("POST", `${path}/messages`, { text: "independent" });
		await untilIdle(source);
		const { store } = app.sessions as unknown as { store: import("../src/store.ts").SessionStore };
		store.setDescribeState(source, { titleAuto: true, purposeAuto: true, lastUserCount: 1 });
		const result = await api("POST", `${path}/copy-settings`);
		expect(store.describeState(result.json.id)).toEqual({ titleAuto: false, purposeAuto: true, lastUserCount: 0 });
		expect(result.status).toBe(201);
		expect(result.json).toMatchObject({ ...settings, systemPrompt: "custom", tools: ["read"], parentId: null, scheduled: false });
		expect(result.json.name).not.toBe("copy-source");
		expect((await api("GET", `/sessions/${result.json.id}/messages`)).json.messages).toHaveLength(0);
		expect((await api("GET", path)).json).toMatchObject({ name: "copy-source", closed: false });
		await api("PATCH", path, { closed: true });
		expect((await api("POST", `${path}/copy-settings`)).status).toBe(409);
		for (const id of [source, result.json.id]) await api("DELETE", `/sessions/${id}`);
	});

	test("clear moves the unique handle and preserves preferences without copying the transcript", async () => {
		const a = (await api("POST", "/sessions", { tools: ["read", "ask_user"], systemPrompt: "custom" })).json.id as string;
		const b = (await api("POST", "/sessions", {})).json.id as string;
		const settings = { name: "my-chat", title: "Title", purpose: "My role", toolOverrides: { ask_user: false, peer: true } };
		expect((await api("PATCH", `/sessions/${a}`, settings)).json).toMatchObject(settings);
		for (const name of ["bad name", "MY-chat"]) expect((await api("PATCH", `/sessions/${b}`, { name })).status).toBe(409);
		await api("POST", `/sessions/${a}/messages`, { text: "history" });
		await untilIdle(a);
		const [replacement, retry] = await Promise.all([api("POST", `/sessions/${a}/clear`), api("POST", `/sessions/${a}/clear`)]);
		expect(retry.json.id).toBe(replacement.json.id);
		expect(replacement.status).toBe(201);
		expect(replacement.json).toMatchObject({ ...settings, systemPrompt: "custom", tools: ["read", "ask_user"] });
		const id = replacement.json.id;
		expect((await api("GET", `/sessions/${id}/messages`)).json.messages).toHaveLength(0);
		expect((await api("GET", `/sessions/${a}/messages`)).json.messages.length).toBeGreaterThan(0);
		expect((await api("PATCH", `/sessions/${a}`, { closed: true })).json.name).not.toBe(settings.name);
		expect((await api("POST", `/sessions/${a}/clear`)).status).toBe(409);
		expect((await api("GET", `/sessions/${id}`)).json).toMatchObject(settings);
		expect((await api("PATCH", `/sessions/${id}?deleteIfEmpty=true`, { closed: true })).status).toBe(200);
		expect((await api("PATCH", `/sessions/${id}`, { closed: false, name: "restored" })).json.name).toBe("restored");
		await api("PATCH", `/sessions/${id}`, { toolOverrides: { glob: true } });
		expect((await api("GET", `/sessions/${id}/context`)).json.toolSpecs).toContainEqual(expect.objectContaining({ name: "glob", enabled: true }));
		const fork = await api("POST", `/sessions/${id}/fork`, {});
		expect(fork.json.toolOverrides).toEqual({ ask_user: false });
		await api("DELETE", `/sessions/${fork.json.id}`);
		for (const target of [a, b, id]) await api("DELETE", `/sessions/${target}`);
	});

	test("aborting a run releases a waiting ask_user question", async () => {
		const id = (await api("POST", "/sessions", {})).json.id as string;
		await api("POST", `/sessions/${id}/messages`, { text: `!ask_user ${JSON.stringify({ question: "Still there?" })}` });
		for (let i = 0; i < 100 && !(await api("GET", `/questions?sessionId=${id}`)).json.questions.length; i++) await Bun.sleep(20);
		await api("POST", `/sessions/${id}/abort`);
		await untilIdle(id);
		expect((await api("GET", `/questions?sessionId=${id}`)).json.questions).toEqual([]);
	});

	test("query params are coerced and validated", async () => {
		expect((await api("GET", "/sessions?limit=2")).status).toBe(200);
		expect((await api("GET", "/sessions?limit=abc")).status).toBe(400);
		expect((await api("GET", "/sessions?limit=0")).status).toBe(400);
		expect((await api("GET", "/models?configured=true")).status).toBe(200);
		// empty POST body is accepted when every field is optional
		expect((await api("POST", "/sessions", {})).status).toBe(201);
	});
});

describe("auth & meta", () => {
	test("health is public but reveals load figures only to the token holder", async () => {
		const r = await api("GET", "/health", undefined, {});
		expect(r.status).toBe(200);
		// versions are public on purpose (a client reads them before it has a token); load figures are not
		expect(Object.keys(r.json).sort()).toEqual(["canary", "minClientProtocol", "ok", "protocol", "version"]);
		const owner = await api("GET", "/health");
		expect(owner.json.ok).toBe(true);
		expect(typeof owner.json.runningSessions).toBe("number");
	});

	test("other routes require the token", async () => {
		expect((await api("GET", "/sessions", undefined, {})).status).toBe(401);
		expect((await api("GET", "/sessions", undefined, { authorization: "Bearer nope" })).status).toBe(401);
		expect((await api("GET", `/sessions?token=${TOKEN}`, undefined, {})).status).toBe(401);
		expect((await api("POST", `/sessions?token=${TOKEN}`, {}, {})).status).toBe(401);
		expect((await api("PUT", `/providers/openai/credential?token=${TOKEN}`, { key: "not-saved" }, {})).status).toBe(401);
	});

	test("lists tools and models", async () => {
		const tools = await api("GET", "/tools");
		expect(tools.json.tools.map((t: any) => t.name)).toContain("bash");
		const models = await api("GET", "/models?configured=true");
		expect(models.json.models.some((m: any) => m.provider === "echo" && m.id === ECHO_MODEL.id)).toBe(true);
	});

	test("unknown routes return JSON 404", async () => {
		const r = await api("GET", "/nope");
		expect(r.status).toBe(404);
		expect(r.json.error.code).toBe("not_found");
	});
});

describe("working directories", () => {
	test("sessions can start in any existing directory, and the default is configurable", async () => {
		const other = mkdtempSync(join(tmpdir(), "pipaya-elsewhere-"));
		try {
			const outside = await api("POST", "/sessions", { cwd: other });
			expect(outside.status).toBe(201);
			expect(outside.json.cwd).toBe(other);
			// the workspace listing labels directories outside the default by absolute path
			expect((await api("GET", "/workspace")).json.workdirs.map((w: any) => w.path)).toContain(other);
			expect((await api("GET", "/workspace")).json.home).toBe(homedir());

			const before = (await api("GET", "/configuration")).json.workdir;
			expect(before.saved).toBeNull();
			expect(before.effective).toBe(before.fallback);

			expect((await api("PUT", "/configuration/workdir", { path: "relative/dir" })).status).toBe(400);
			expect((await api("PUT", "/configuration/workdir", { path: join(other, "nope") })).status).toBe(400);
			const set = await api("PUT", "/configuration/workdir", { path: other });
			expect(set.status).toBe(200);
			expect(set.json.effective).toBe(other);

			// no cwd -> the new default; a relative cwd resolves against it and is created on demand
			expect((await api("POST", "/sessions", {})).json.cwd).toBe(other);
			const rel = await api("POST", "/sessions", { cwd: "sub/new" });
			expect(rel.json.cwd).toBe(join(other, "sub", "new"));
			expect((await api("GET", "/workspace")).json.root).toBe(other);

			const reset = await api("PUT", "/configuration/workdir", { path: null });
			expect(reset.json.saved).toBeNull();
			expect(reset.json.effective).toBe(before.fallback);
		} finally {
			await api("PUT", "/configuration/workdir", { path: null });
			rmSync(other, { recursive: true, force: true });
		}
	});

	test("directory browser lists folders only and creates new ones", async () => {
		const root = mkdtempSync(join(tmpdir(), "pipaya-fs-"));
		try {
			await api("POST", "/fs/dirs", { parent: root, name: "alpha" });
			await api("POST", "/fs/dirs", { parent: root, name: ".hidden" });
			await Bun.write(join(root, "file.txt"), "x");
			const list = await api("GET", `/fs/dirs?path=${encodeURIComponent(root)}`);
			expect(list.status).toBe(200);
			expect(list.json.entries.map((e: any) => e.name)).toEqual(["alpha"]);
			expect(list.json.parent).toBe(join(root, ".."));
			const all = await api("GET", `/fs/dirs?path=${encodeURIComponent(root)}&hidden=true`);
			expect(all.json.entries.map((e: any) => e.name)).toEqual([".hidden", "alpha"]);

			expect((await api("POST", "/fs/dirs", { parent: root, name: "alpha" })).status).toBe(400);
			expect((await api("POST", "/fs/dirs", { parent: root, name: "../evil" })).status).toBe(400);
			expect((await api("POST", "/fs/dirs", { parent: join(root, "missing"), name: "x" })).status).toBe(400);
			expect((await api("GET", "/fs/dirs?path=relative")).status).toBe(400);
			expect((await api("GET", `/fs/dirs?path=${encodeURIComponent(join(root, "file.txt"))}`)).status).toBe(400);
			expect((await api("GET", "/fs/dirs", undefined, {})).status).toBe(401);
			expect((await api("GET", "/fs/dirs")).json.path).toBeTruthy();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("sessions", () => {
	test("create validates input", async () => {
		for (const thinkingLevel of ["ultra", "none", "extreme"]) {
			expect((await api("POST", "/sessions", { thinkingLevel })).status).toBe(400);
		}
		const badModel = await api("POST", "/sessions", { provider: "echo", model: "nope" });
		expect(badModel.status).toBe(400);
		// outside the default directory is allowed only for directories that already exist
		const missing = await api("POST", "/sessions", { cwd: "/nonexistent-pipaya-dir/x" });
		expect(missing.status).toBe(400);
		const escapedMissing = await api("POST", "/sessions", { cwd: "../../nonexistent-pipaya-dir" });
		expect(escapedMissing.status).toBe(400);
		const badTool = await api("POST", "/sessions", { tools: ["rm_rf"] });
		expect(badTool.status).toBe(400);
	});

	test("prompt round-trip persists messages and streams events over SSE", async () => {
		const created = await api("POST", "/sessions", {});
		expect(created.status).toBe(201);
		expect(created.json.thinkingLevel).toBe("medium");
		const id = created.json.id as string;

		const sse = collectSse(`/sessions/${id}/events`, (ev) => ev.some((e) => e.type === "run_finished"));
		await Bun.sleep(50); // let the stream attach
		const sent = await api("POST", `/sessions/${id}/messages`, { text: "hello world", clientRequestId: "echo-key" });
		expect(sent.status).toBe(202);
		const events = await sse;

		const types = events.map((e) => e.type);
		expect(types).toContain("run_started");
		expect(types).toContain("message_update");
		expect(types).toContain("run_finished");
		expect(types.indexOf("run_started")).toBeLessThan(types.indexOf("run_finished"));
		const deltas = events
			.filter((e) => e.type === "message_update" && e.data.event.type === "text_delta")
			.map((e) => e.data.event.delta)
			.join("");
		expect(deltas).toBe("Echo: hello world");
		let offset = 0;
		for (const { data } of events.filter(e => e.type === "message_update" && e.data.event.type === "text_delta")) {
			expect(data.event.offset).toBe(offset);
			offset += data.event.delta.length;
		}
		const user = events.find(e => e.type === "message_end" && e.data.message.role === "user");
		expect(user.data.clientRequestId).toBe("echo-key");
		expect(user.data.message.clientRequestId).toBeUndefined();
		// Deltas are ephemeral: never persisted, never carry the heavy partial snapshot.
		expect(events.find((e) => e.type === "message_update").id).toBe(0);
		expect(events.find((e) => e.type === "message_update").data.event.partial).toBeUndefined();

		const msgs = await api("GET", `/sessions/${id}/messages`);
		expect(msgs.json.messages.map((m: any) => m.role)).toEqual(["user", "assistant"]);
		expect(msgs.json.messages.map((m: any) => m.seq)).toEqual([0, 1]);

		const detail = await api("GET", `/sessions/${id}`);
		expect(detail.json.title).toBe("hello world");
		expect(detail.json.usage.turns).toBe(1);
		expect(detail.json.status.running).toBe(false);
	});

	test("busy session rejects a second prompt; steer needs an active run", async () => {
		const id = (await api("POST", "/sessions", {})).json.id as string;
		const idleSteer = await api("POST", `/sessions/${id}/messages`, { text: "x", mode: "steer" });
		expect(idleSteer.status).toBe(409);
		expect((await api("POST", `/sessions/${id}/messages`, { text: "" })).status).toBe(400);
	});

	test("deleting after a fork requires the exact idle source and its intact, open copy", async () => {
		const id = (await api("POST", "/sessions", {})).json.id;
		await api("POST", `/sessions/${id}/messages`, { text: "first" });
		await untilIdle(id);
		const { revision, tail } = (await api("GET", `/sessions/${id}`)).json.forkSource;
		expect(tail).toBe(1);
		const forkId = (await api("POST", `/sessions/${id}/fork`, { atSeq: 0 })).json.id;
		const path = `/sessions/${id}/delete-after-fork`;
		const body = { forkId, revision, atSeq: 0 };
		expect((await api("POST", path, body, {})).status).toBe(401);
		expect((await api("POST", path, body, { ...auth, [EXTENSION_CALLER_HEADER]: "test-extension" })).status).toBe(403);
		expect((await api("POST", path, { ...body, revision: revision - 1 })).status).toBe(409);
		expect((await api("POST", path, { ...body, atSeq: 1 })).status).toBe(409);
		expect((await api("POST", path, { ...body, forkId: id })).status).toBe(409);
		expect((await api("GET", `/sessions/${id}`)).status).toBe(200);
		const spill = join(dir, "tmp", "spill", id);
		mkdirSync(spill, { recursive: true });
		writeFileSync(join(spill, "tool.txt"), "full output");
		expect((await api("POST", path, body)).status).toBe(409);
		expect((await api("GET", `/sessions/${id}`)).status).toBe(200);
		rmSync(spill, { recursive: true });
		expect((await api("POST", path, body)).status).toBe(204);
		expect((await api("GET", `/sessions/${id}`)).status).toBe(404);
		expect((await api("GET", `/sessions/${forkId}/messages`)).json.messages).toHaveLength(1);
	});

	test("a changed source or a missing fork never deletes the original", async () => {
		const id = (await api("POST", "/sessions", {})).json.id;
		await api("POST", `/sessions/${id}/messages`, { text: "first" });
		await untilIdle(id);
		const { revision, tail } = (await api("GET", `/sessions/${id}`)).json.forkSource;
		const forkId = (await api("POST", `/sessions/${id}/fork`, { atSeq: tail })).json.id;
		const path = `/sessions/${id}/delete-after-fork`;
		const body = { forkId, revision, atSeq: tail };
		expect((await api("PATCH", `/sessions/${id}`, { toolOverrides: { peer: false } })).status).toBe(200);
		expect((await api("POST", path, body)).status).toBe(409);
		expect((await api("PATCH", `/sessions/${id}`, { toolOverrides: {} })).status).toBe(200);
		await api("POST", `/sessions/${id}/messages`, { text: "newer" });
		await untilIdle(id);
		expect((await api("POST", path, body)).status).toBe(409);
		await api("DELETE", `/sessions/${forkId}`);
		expect((await api("POST", path, body)).status).toBe(404);
		expect((await api("GET", `/sessions/${id}/messages`)).json.messages).toHaveLength(4);
	});

	test("patch, fork and delete", async () => {
		const id = (await api("POST", "/sessions", { title: "orig" })).json.id as string;
		await api("POST", `/sessions/${id}/messages`, { text: "first" });
		await untilIdle(id);

		const patched = await api("PATCH", `/sessions/${id}`, { title: "renamed", thinkingLevel: "low" });
		expect(patched.json.title).toBe("renamed");
		expect(patched.json.thinkingLevel).toBe("low");
		expect((await api("PATCH", `/sessions/${id}`, { thinkingLevel: "off" })).json.thinkingLevel).toBe("off");
		expect((await api("GET", `/sessions/${id}`)).json.thinkingLevel).toBe("off");
		expect((await api("PATCH", `/sessions/${id}`, { thinkingLevel: "ultra" })).status).toBe(400);
		// tools are frozen once history exists
		expect((await api("PATCH", `/sessions/${id}`, { tools: ["read"] })).status).toBe(409);

		const fork = await api("POST", `/sessions/${id}/fork`, { atSeq: 0 });
		expect(fork.status).toBe(201);
		expect(fork.json.parentId).toBe(id);
		const forkMsgs = await api("GET", `/sessions/${fork.json.id}/messages`);
		expect(forkMsgs.json.messages.length).toBe(1);

		expect((await api("DELETE", `/sessions/${fork.json.id}`)).status).toBe(204);
		expect((await api("GET", `/sessions/${fork.json.id}`)).status).toBe(404);
	});

	test("the removed muted field is ignored, not rejected (older clients)", async () => {
		const id = (await api("POST", "/sessions", { title: "quiet", cwd: "proj/mute", muted: true })).json.id as string;
		expect((await api("GET", `/sessions/${id}`)).json.muted).toBeUndefined();
		const patched = await api("PATCH", `/sessions/${id}`, { muted: true, title: "still renamed" });
		expect(patched.status).toBe(200);
		expect(patched.json.title).toBe("still renamed");
		expect(patched.json.muted).toBeUndefined();
	});

	test("the archive is gone: a session is listed, closed or deleted", async () => {
		const id = (await api("POST", "/sessions", { title: "noarchive", cwd: "proj/arch" })).json.id as string;
		expect((await api("GET", `/sessions/${id}`)).json.archived).toBeUndefined();
		// a patch that still carries it is refused rather than silently ignored
		expect((await api("PATCH", `/sessions/${id}`, { archived: true })).status).toBe(400);
	});

	test("scheduled flag marks dedicated sessions, toggles via PATCH, survives close/resume, resets on fork, and evicts from split groups", async () => {
		const regular = await api("POST", "/sessions", { title: "regular", cwd: "proj/sched" });
		expect(regular.status).toBe(201);
		expect(regular.json.scheduled).toBe(false);

		const dedicated = await api("POST", "/sessions", { title: "daily check", cwd: "proj/sched", scheduled: true });
		expect(dedicated.status).toBe(201);
		expect(dedicated.json.scheduled).toBe(true);
		expect((await api("GET", `/sessions/${dedicated.json.id}`)).json.scheduled).toBe(true);
		const listed = (await api("GET", "/sessions?closed=false&limit=200")).json.sessions as Array<{ id: string; scheduled?: boolean }>;
		expect(listed.find((s) => s.id === dedicated.json.id)?.scheduled).toBe(true);

		// fork starts as a regular session
		const forked = await api("POST", `/sessions/${dedicated.json.id}/fork`, {});
		expect(forked.status).toBe(201);
		expect(forked.json.scheduled).toBe(false);

		// close + resume preserves scheduled
		expect((await api("PATCH", `/sessions/${dedicated.json.id}`, { closed: true })).json.scheduled).toBe(true);
		expect((await api("PATCH", `/sessions/${dedicated.json.id}`, { closed: false })).json.scheduled).toBe(true);

		// toggle off and back on
		expect((await api("PATCH", `/sessions/${dedicated.json.id}`, { scheduled: false })).json.scheduled).toBe(false);
		expect((await api("PATCH", `/sessions/${dedicated.json.id}`, { scheduled: true })).json.scheduled).toBe(true);

		// a dedicated scheduled session cannot be placed in a split group
		const rejected = await api("POST", "/groups", {
			name: "bad",
			layout: { type: "split", dir: "row", ratio: 0.5, a: { type: "pane", sessionId: dedicated.json.id }, b: { type: "pane", sessionId: regular.json.id } },
		});
		expect(rejected.status).toBe(400);

		// moving a grouped session to scheduled evicts it from its split group (dissolving a 2-pane group)
		const grp = await api("POST", "/groups", {
			name: "pair",
			layout: { type: "split", dir: "row", ratio: 0.5, a: { type: "pane", sessionId: regular.json.id }, b: { type: "pane", sessionId: forked.json.id } },
		});
		expect(grp.status).toBe(201);
		expect((await api("PATCH", `/sessions/${regular.json.id}`, { scheduled: true })).status).toBe(200);
		// eviction runs in a microtask on the event bus
		await new Promise((r) => setTimeout(r, 20));
		const groups = (await api("GET", "/groups")).json.groups as Array<{ id: string }>;
		expect(groups.find((g) => g.id === grp.json.id)).toBeUndefined();
	});

	test("closed sessions leave the active list, refuse work, and can be resumed", async () => {
		const id = (await api("POST", "/sessions", { title: "closeme", cwd: "proj/a" })).json.id as string;
		await api("POST", `/sessions/${id}/messages`, { text: "hello" });
		await untilIdle(id);
		expect((await api("GET", `/sessions/${id}`)).json.closed).toBe(false);

		const closed = await api("PATCH", `/sessions/${id}`, { closed: true });
		expect(closed.status).toBe(200);
		expect(closed.json.closed).toBe(true);

		const ids = (r: any) => r.json.sessions.map((s: any) => s.id);
		expect(ids(await api("GET", "/sessions?closed=false&limit=200"))).not.toContain(id);
		expect(ids(await api("GET", "/sessions?closed=true&limit=200"))).toContain(id);
		expect(ids(await api("GET", "/sessions?limit=200"))).toContain(id);

		expect((await api("POST", `/sessions/${id}/messages`, { text: "nope" })).status).toBe(409);
		expect((await api("POST", `/sessions/${id}/retry`)).status).toBe(409);
		// history is intact and can be forked while closed; the fork starts active
		expect((await api("GET", `/sessions/${id}/messages`)).json.messages.length).toBeGreaterThan(0);
		const fork = await api("POST", `/sessions/${id}/fork`, {});
		expect(fork.json.closed).toBe(false);
		expect(fork.json.cwd).toBe((await api("GET", `/sessions/${id}`)).json.cwd);

		const ws = (await api("GET", "/workspace")).json;
		const wd = ws.workdirs.find((w: any) => w.path === "proj/a");
		expect(wd.closed).toBe(1);
		expect(wd.active).toBe(1); // the fork

		const back = await api("PATCH", `/sessions/${id}`, { closed: false });
		expect(back.json.closed).toBe(false);
		expect((await api("POST", `/sessions/${id}/messages`, { text: "again" })).status).toBe(202);
		await untilIdle(id);
	});

	test("closing with deleteIfEmpty removes only truly empty sessions", async () => {
		const ids = (r: any) => r.json.sessions.map((s: any) => s.id);

		// 1. Empty session + deleteIfEmpty=true + closed=true -> 204 deleted
		const emptyId = (await api("POST", "/sessions", {})).json.id as string;
		const del = await api("PATCH", `/sessions/${emptyId}?deleteIfEmpty=true`, { closed: true });
		expect(del.status).toBe(204);
		expect((await api("GET", `/sessions/${emptyId}`)).status).toBe(404);
		expect(ids(await api("GET", "/sessions?closed=true&limit=200"))).not.toContain(emptyId);
		expect(ids(await api("GET", "/sessions?limit=200"))).not.toContain(emptyId);

		// 2. Empty session + deleteIfEmpty=true WITHOUT closed=true -> kept
		const renamedId = (await api("POST", "/sessions", {})).json.id as string;
		const ren = await api("PATCH", `/sessions/${renamedId}?deleteIfEmpty=true`, { title: "kept" });
		expect(ren.status).toBe(200);
		expect(ren.json.title).toBe("kept");
		expect(ren.json.closed).toBe(false);

		// 3. Empty session WITHOUT deleteIfEmpty -> stays closed (default REST contract)
		const keptEmpty = await api("PATCH", `/sessions/${renamedId}`, { closed: true });
		expect(keptEmpty.status).toBe(200);
		expect(keptEmpty.json.closed).toBe(true);
		expect(ids(await api("GET", "/sessions?closed=true&limit=200"))).toContain(renamedId);

		// 4. Non-empty session + deleteIfEmpty=true -> closed, not deleted
		const usedId = (await api("POST", "/sessions", {})).json.id as string;
		await api("POST", `/sessions/${usedId}/messages`, { text: "hello" });
		await untilIdle(usedId);
		const closedUsed = await api("PATCH", `/sessions/${usedId}?deleteIfEmpty=true`, { closed: true });
		expect(closedUsed.status).toBe(200);
		expect(closedUsed.json.closed).toBe(true);
		expect(ids(await api("GET", "/sessions?closed=true&limit=200"))).toContain(usedId);

		// 5. Empty session with a scheduled task + deleteIfEmpty=true -> closed, not deleted
		const schedId = (await api("POST", "/sessions", {})).json.id as string;
		expect((await api("POST", "/schedules", { sessionId: schedId, prompt: "ping", kind: "once", runAt: Date.now() + 60 * 60_000 })).status).toBe(201);
		const closedSched = await api("PATCH", `/sessions/${schedId}?deleteIfEmpty=true`, { closed: true });
		expect(closedSched.status).toBe(200);
		expect(closedSched.json.closed).toBe(true);

		// 6. Missing session -> 404
		expect((await api("PATCH", "/sessions/does-not-exist?deleteIfEmpty=true", { closed: true })).status).toBe(404);
	});

	test("closing a running session aborts the run", async () => {
		const id = (await api("POST", "/sessions", {})).json.id as string;
		await api("POST", `/sessions/${id}/messages`, { text: "!bash sleep 20" });
		for (let i = 0; i < 100 && !(await api("GET", `/sessions/${id}/status`)).json.running; i++) await Bun.sleep(20);
		expect((await api("PATCH", `/sessions/${id}`, { closed: true })).json.closed).toBe(true);
		await untilIdle(id);
	});

	test("conversation resumes from SQLite history", async () => {
		const id = (await api("POST", "/sessions", {})).json.id as string;
		await api("POST", `/sessions/${id}/messages`, { text: "one" });
		await untilIdle(id);
		await api("POST", `/sessions/${id}/messages`, { text: "two" });
		await untilIdle(id);
		const msgs = await api("GET", `/sessions/${id}/messages`);
		expect(msgs.json.messages.map((m: any) => m.seq)).toEqual([0, 1, 2, 3]);
		const after = await api("GET", `/sessions/${id}/messages?after=1`);
		expect(after.json.messages.map((m: any) => m.seq)).toEqual([2, 3]);
	});
});

describe("tools", () => {
	test("a tool runs without asking and records the result", async () => {
		const id = (await api("POST", "/sessions", {})).json.id as string;
		await api("POST", `/sessions/${id}/messages`, { text: "!bash echo from-bash" });
		await untilIdle(id);
		const msgs = (await api("GET", `/sessions/${id}/messages`)).json.messages;
		const toolResult = msgs.find((m: any) => m.role === "toolResult");
		expect(toolResult.message.content[0].text).toContain("from-bash");
		expect(toolResult.message.isError).toBe(false);
	});

	test("file tools may leave the session directory (restriction disabled)", async () => {
		const id = (await api("POST", "/sessions", {})).json.id as string;
		await api("POST", `/sessions/${id}/messages`, { text: '!read {"path":"../../../etc/passwd"}' });
		await untilIdle(id);
		const result = (await api("GET", `/sessions/${id}/messages`)).json.messages.find((m: any) => m.role === "toolResult").message;
		expect(result.content[0].text).not.toContain("outside the session working directory");
	});

	test("abort cancels a running command", async () => {
		const id = (await api("POST", "/sessions", {})).json.id as string;
		await api("POST", `/sessions/${id}/messages`, { text: "!bash sleep 30" });
		for (let i = 0; i < 100; i++) {
			if ((await api("GET", `/sessions/${id}/status`)).json.pendingToolCalls.length > 0) break;
			await Bun.sleep(25);
		}
		const t0 = Date.now();
		expect((await api("POST", `/sessions/${id}/abort`)).json.aborted).toBe(true);
		await untilIdle(id);
		expect(Date.now() - t0).toBeLessThan(5000);
		expect((await api("POST", `/sessions/${id}/abort`)).json.aborted).toBe(false);
	});

	test("run_finished records who stopped the run (cause)", async () => {
		const finished = async (id: string) => {
			const events = await collectSse(`/sessions/${id}/events?after=0&types=run_finished`, (ev) => ev.length >= 1);
			return events.find((e: any) => e.type === "run_finished").data;
		};
		const startSleep = async () => {
			const id = (await api("POST", "/sessions", {})).json.id as string;
			await api("POST", `/sessions/${id}/messages`, { text: "!bash sleep 30" });
			for (let i = 0; i < 100; i++) {
				if ((await api("GET", `/sessions/${id}/status`)).json.pendingToolCalls.length > 0) break;
				await Bun.sleep(25);
			}
			return id;
		};
		const a = await startSleep();
		await api("POST", `/sessions/${a}/abort`);
		await untilIdle(a);
		expect((await finished(a)).cause).toBe("user");
		const b = await startSleep();
		await api("PATCH", `/sessions/${b}`, { closed: true });
		await untilIdle(b);
		expect((await finished(b)).cause).toBe("close");
		const c = (await api("POST", "/sessions", {})).json.id as string;
		await api("POST", `/sessions/${c}/messages`, { text: "hello" });
		await untilIdle(c);
		expect((await finished(c)).cause).toBeUndefined();
	});

	test("queue edits preserve order and reject stale swaps", async () => {
		const id = (await api("POST", "/sessions", {})).json.id as string;
		const path = `/sessions/${id}`;
		await api("POST", `${path}/messages`, { text: "!bash sleep 30" });
		try {
			for (let i = 0; i < 100 && !(await api("GET", `${path}/status`)).json.pendingToolCalls.length; i++) await Bun.sleep(25);
			const mode = "follow_up";
			for (const text of ["one", "two"]) await api("POST", `${path}/messages`, { text, mode });
			const change = async (text: string, patch: object) => (await api("POST", `${path}/queue/change`, { text, mode, ...patch })).json.changed;
			const pair = await api("POST", "/pairing");
			const device = await api("POST", "/pairing/redeem", { code: pair.json.code }, {});
			expect(device.status).toBe(200);
			const pairedEdit = await api("POST", `${path}/queue/change`, { text: "one", mode, replacement: "three" }, { authorization: `Bearer ${device.json.token}` });
			expect(pairedEdit.json.changed).toBe(false);
			expect(await change("one", { replacement: "three" })).toBe(true);
			expect(await change("one", { swap: "two" })).toBe(false);
			const before = (await api("GET", `${path}/status`)).json.queueCursor;
			expect(await change("three", { swap: "two" })).toBe(true);
			const after = (await api("GET", `${path}?view=chat`)).json.status.queueCursor;
			expect(after).toBeGreaterThan(before);
			expect(await change("two", { replacement: "/compact" })).toBe(false);
			expect((await api("GET", `${path}/status`)).json.queuedMessages).toEqual([{ mode, text: "two" }, { mode, text: "three" }]);
			expect(await change("two", { replacement: "test@example.com" })).toBe(true);
			expect(await change("three", { target: "steer" })).toBe(true);
			expect((await api("GET", `${path}/status`)).json.queuedMessages).toEqual([{ mode: "steer", text: "three" }, { mode, text: "test@example.com" }]);
			expect(await change("three", { target: "steer" })).toBe(false);
		} finally { await api("POST", `${path}/abort`); await untilIdle(id); }
	});

	test("queue IDs survive snapshots and cancellation targets only the selected duplicate", async () => {
		const id = (await api("POST", "/sessions", {})).json.id as string;
		const path = `/sessions/${id}`;
		const row = { mode: "follow_up", text: "same" };
		const status = async () => (await api("GET", `${path}/status`)).json;
		try {
			await api("POST", `${path}/messages`, { text: "!bash sleep 30" });
			for (let i = 0; i < 100 && !(await status()).pendingToolCalls.length; i++) await Bun.sleep(25);
			for (const clientRequestId of ["A", "B"]) expect((await api("POST", `${path}/messages`, { ...row, clientRequestId })).status).toBe(202);
			expect((await status()).queuedMessages.map((m: any) => m.clientRequestId)).toEqual(["A", "B"]);
			const cancel = async () => (await api("POST", `${path}/queue/cancel`, { ...row, clientRequestId: "B" })).json.cancelled;
			expect(await cancel()).toBe(true);
			expect(await cancel()).toBe(false);
			expect((await status()).queuedMessages).toEqual([{ ...row, clientRequestId: "A" }]);
			const event = await collectSse(`${path}/events?after=0&types=message_dequeued`, ev => ev.length > 0);
			expect(event[0]?.data).toMatchObject({ ...row, clientRequestId: "B" });
		} finally { await api("POST", `${path}/abort`); await untilIdle(id); }
	});

	test("stopping a run drops what was queued for it; nothing rides along with the next message", async () => {
		const id = (await api("POST", "/sessions", {})).json.id as string;
		await api("POST", `/sessions/${id}/messages`, { text: "!bash sleep 30" });
		for (let i = 0; i < 100 && !(await api("GET", `/sessions/${id}/status`)).json.pendingToolCalls.length; i++) await Bun.sleep(25);
		expect((await api("POST", `/sessions/${id}/messages`, { text: "STEER-1", mode: "steer" })).status).toBe(202);
		expect((await api("POST", `/sessions/${id}/messages`, { text: "FOLLOW-1", mode: "follow_up" })).status).toBe(202);
		expect((await api("GET", `/sessions/${id}/status`)).json.queuedMessages).toHaveLength(2);
		await api("POST", `/sessions/${id}/abort`);
		await untilIdle(id);
		const st = (await api("GET", `/sessions/${id}/status`)).json;
		expect(st.queued).toBe(false);
		expect(st.queuedMessages).toEqual([]);
		const dropped = (await collectSse(`/sessions/${id}/events?after=0&types=message_dequeued`, (ev) => ev.length >= 2)).map((e: any) => e.data);
		expect(dropped).toEqual([{ mode: "steer", text: "STEER-1", reason: "stopped" }, { mode: "follow_up", text: "FOLLOW-1", reason: "stopped" }]);
		// The steer never reached the transcript, and the next message starts a run of its own.
		await api("POST", `/sessions/${id}/messages`, { text: "NEXT" });
		await untilIdle(id);
		const texts = (await api("GET", `/sessions/${id}/messages`)).json.messages.filter((m: any) => m.message.role === "user").map((m: any) => m.message.content[0].text);
		expect(texts).toEqual(["!bash sleep 30", "NEXT"]);
	});

	test("a stopped run refuses a late steer / follow_up with reason stopped, until the next run starts", async () => {
		const id = (await api("POST", "/sessions", {})).json.id as string;
		await api("POST", `/sessions/${id}/messages`, { text: "!bash sleep 30" });
		for (let i = 0; i < 100 && !(await api("GET", `/sessions/${id}/status`)).json.pendingToolCalls.length; i++) await Bun.sleep(25);
		await api("POST", `/sessions/${id}/abort`);
		const late = await api("POST", `/sessions/${id}/messages`, { text: "late", mode: "follow_up" });
		expect(late.status).toBe(409);
		expect(late.json.error.reason).toBe("stopped");
		await untilIdle(id);
		expect((await api("POST", `/sessions/${id}/messages`, { text: "late", mode: "steer" })).json.error.reason).toBe("stopped");
		await api("POST", `/sessions/${id}/messages`, { text: "again" });
		await untilIdle(id);
		const idle = await api("POST", `/sessions/${id}/messages`, { text: "x", mode: "follow_up" });
		expect(idle.status).toBe(409);
		expect(idle.json.error.reason).toBeUndefined();
	});

	test("a queued send targets one run across reconnects, without changing legacy sends or idempotent retries", async () => {
		const id = (await api("POST", "/sessions", {})).json.id as string;
		const path = `/sessions/${id}`;
		const status = async () => (await api("GET", `${path}/status`)).json;
		const post = (body: object) => api("POST", `${path}/messages`, body);
		const start = async () => {
			expect((await post({ text: "!bash sleep 30" })).status).toBe(202);
			for (let i = 0; i < 100 && !(await status()).pendingToolCalls.length; i++) await Bun.sleep(25);
			const current = (await status()).runId;
			expect(current).toBeString();
			expect(current.length).toBeGreaterThan(0);
			expect((await api("GET", `${path}?view=chat`)).json.status.runId).toBe(current);
			const events = (await api("GET", `/events/history?sessionId=${id}&limit=1000`)).json.events;
			expect(events.filter((e: any) => e.type === "run_started").at(-1).data.runId).toBe(current);
			return current as string;
		};
		const stop = async () => {
			await api("POST", `${path}/abort`);
			await untilIdle(id);
			expect((await status()).runId).toBeUndefined();
		};
		try {
			const first = await start();
			// Hold one send after the first check, as a slow input hook would.
			const active = Promise.withResolvers<void>();
			const resume = Promise.withResolvers<void>();
			const manager = app.sessions as unknown as { preprocess: typeof app.sessions["preprocess"] };
			const hook = spyOn(manager, "preprocess").mockImplementationOnce(async (_id, text) => {
				active.resolve();
				await resume.promise;
				return { handled: false, text, parts: [] };
			});
			const delayed = post({ mode: "steer", text: "delayed", expectedRunId: first });
			let second: string;
			try {
				await Promise.race([active.promise, delayed.then(() => { throw Error("send did not wait for the hook"); })]);
				await stop();
				second = await start();
			} finally {
				resume.resolve();
				hook.mockRestore();
			}
			expect((await delayed).json.error.reason).toBe("run_changed");
			expect(second).not.toBe(first);
			for (const input of [{ mode: "steer" }, { mode: "follow_up" }, { mode: "follow_up", command: { name: "compact" } }]) {
				const stale = await post({ ...input, text: "stale", expectedRunId: first });
				expect(stale.status).toBe(409);
				expect(stale.json.error.reason).toBe("run_changed");
			}
			expect((await status()).queuedMessages).toEqual([]);
			const send = { mode: "steer", text: "current", clientRequestId: "guard-retry" };
			expect((await post({ ...send, expectedRunId: second })).status).toBe(202);
			expect((await post({ ...send, expectedRunId: first })).status).toBe(202);
			expect((await post({ text: "legacy", mode: "follow_up" })).status).toBe(202);
			expect((await status()).queuedMessages.map((m: any) => m.text)).toEqual(["current", "legacy"]);
		} finally { await stop(); }
	});
});

describe("events", () => {
	test("browser SSE accepts a query token without headers", async () => {
		const id = (await api("POST", "/sessions", {})).json.id as string;
		const events = await collectSse(`/sessions/${id}/events?after=0&token=${TOKEN}`, (ev) => ev.length >= 1, {});
		expect(events[0].type).toBe("session_created");
	});

	test("history + Last-Event-ID replay with no gaps or duplicates", async () => {
		const id = (await api("POST", "/sessions", {})).json.id as string;
		await api("POST", `/sessions/${id}/messages`, { text: "replay me" });
		await untilIdle(id);

		const hist = await api("GET", `/events/history?sessionId=${id}`);
		const ids: number[] = hist.json.events.map((e: any) => e.id);
		expect(ids.length).toBeGreaterThan(3);
		expect(ids).toEqual([...ids].sort((a, b) => a - b));
		expect(new Set(ids).size).toBe(ids.length);

		const cut = ids[2]!;
		const replayed = await collectSse(`/sessions/${id}/events`, (ev) => ev.length >= ids.length - 3, {
			...auth,
			"last-event-id": String(cut),
		});
		expect(replayed.map((e) => e.id)).toEqual(ids.slice(3));
	});

	test("run_started/run_finished carry who the run is for (origin): peer message vs user message", async () => {
		const id = (await api("POST", "/sessions", {})).json.id as string;
		const seen = async (origin?: "peer") => {
			const sse = collectSse(`/sessions/${id}/events?after=0&types=run_started,run_finished`, (ev) => ev.filter((e: any) => e.type === "run_finished").length >= (origin ? 1 : 2));
			await app.sessions.send(id, { text: origin ? "from a peer" : "from the user", ...(origin ? { origin } : {}) });
			await app.sessions.idle();
			return (await sse) as any[];
		};
		const peer = await seen("peer");
		expect(peer.map((e) => e.data.origin)).toEqual(["peer", "peer"]);
		const both = await seen();
		expect(both.slice(-2).map((e) => e.data.origin)).toEqual(["user", "user"]);
	});

	test("type filter", async () => {
		const id = (await api("POST", "/sessions", {})).json.id as string;
		const sse = collectSse(`/sessions/${id}/events?types=run_started,run_finished`, (ev) => ev.length >= 2);
		await Bun.sleep(50);
		await api("POST", `/sessions/${id}/messages`, { text: "filter" });
		const events = await sse;
		expect(events.map((e) => e.type)).toEqual(["run_started", "run_finished"]);
	});
});

describe("websocket", () => {
	test("subscribe, prompt and receive events over one socket", async () => {
		const id = (await api("POST", "/sessions", {})).json.id as string;
		const ws = new WebSocket(`${base.replace("http", "ws")}/ws?token=${TOKEN}`);
		const frames: any[] = [];
		ws.onmessage = (m) => frames.push(JSON.parse(String(m.data)));
		await new Promise((r) => (ws.onopen = r));

		const waitFor = async (pred: (f: any) => boolean) => {
			for (let i = 0; i < 200; i++) {
				const f = frames.find(pred);
				if (f) return f;
				await Bun.sleep(25);
			}
			throw new Error(`timeout; got ${JSON.stringify(frames.map((f) => f.type + ":" + (f.event?.type ?? "")))}`);
		};

		ws.send(JSON.stringify({ id: 1, op: "subscribe", sessionId: id }));
		expect((await waitFor((f) => f.type === "ack" && f.id === 1)).ok).toBe(true);
		ws.send(JSON.stringify({ id: 2, op: "prompt", sessionId: id, text: "over ws" }));
		expect((await waitFor((f) => f.type === "ack" && f.id === 2)).result.accepted).toBe("prompt");
		await waitFor((f) => f.type === "event" && f.event.type === "run_finished");

		ws.send(JSON.stringify({ id: 3, op: "bogus" }));
		expect((await waitFor((f) => f.id === 3)).error.code).toBe("unknown_op");
		ws.send("not json");
		await waitFor((f) => f.type === "ack" && f.ok === false && f.id === undefined);
		ws.close();
	});

	test("rejects unauthenticated sockets", async () => {
		const ws = new WebSocket(`${base.replace("http", "ws")}/ws`);
		const outcome = await new Promise<string>((resolve) => {
			ws.onopen = () => resolve("open");
			ws.onerror = () => resolve("error");
			ws.onclose = () => resolve("closed");
		});
		expect(outcome).not.toBe("open");
	});
});

describe("request size limits", () => {
	// just over the 2 MB default: the server answers 413 before the client has finished uploading
	const over = "x".repeat(2 * 1024 * 1024 + 1024);
	const large = "x".repeat(3 * 1024 * 1024);
	test("ordinary routes refuse bodies over 2 MB", async () => {
		expect((await api("POST", "/sessions", { title: over })).status).toBe(413);
		expect((await api("PUT", "/providers/openai/credential", { type: "api_key", key: over })).status).toBe(413);
	});
	test("a large synced setting (extensions) still fits its own route limit", async () => {
		const r = await api("PUT", "/client-settings/extensions", { value: { blob: over } });
		expect(r.status).not.toBe(413);
	});
	test("a message may carry images larger than 2 MB", async () => {
		const made = await api("POST", "/sessions", {});
		const sent = await api("POST", `/sessions/${made.json.id}/messages`, { text: "hi", images: [{ type: "image", data: large, mimeType: "image/png" }] });
		expect(sent.status).not.toBe(413);
	});
	test("a message accepts up to MAX_IMAGES (16) inline images and rejects the 17th", async () => {
		expect(MAX_IMAGES).toBe(16);
		const made = await api("POST", "/sessions", {});
		const img = { type: "image" as const, data: ECHO_PNG, mimeType: "image/png" };
		const ok = await api("POST", `/sessions/${made.json.id}/messages`, { text: "sixteen", images: Array.from({ length: MAX_IMAGES }, () => img) });
		expect(ok.status).toBe(202);
		await untilIdle(made.json.id);
		const tooMany = await api("POST", `/sessions/${made.json.id}/messages`, { text: "seventeen", images: Array.from({ length: MAX_IMAGES + 1 }, () => img) });
		expect(tooMany.status).toBe(400);
	});
});

describe("files", () => {
	const raw = async (path: string) => fetch(base + path, { headers: auth });
	const b64 = (s: string) => Buffer.from(s).toString("base64");

	test("an attached file is saved in the working directory, and read back from there", async () => {
		const made = await api("POST", "/sessions", {});
		const sent = await api("POST", `/sessions/${made.json.id}/messages`, { text: "see file", files: [{ name: "../../evil dir/notes 1.txt", data: b64("hello") }] });
		expect(sent.status).toBe(202);
		await untilIdle(made.json.id);
		const { json } = await api("GET", `/sessions/${made.json.id}/messages`);
		const note = JSON.stringify(json.messages[0]);
		const path = /\.pipaya\/uploads\/[a-f0-9]{6}-notes_1\.txt/.exec(note)?.[0];
		expect(path).toBeTruthy();
		const url = `/sessions/${made.json.id}/files?path=${encodeURIComponent(path!)}`;
		const got = await raw(url);
		expect(got.headers.has("x-pipaya-file-path")).toBe(false);
		const located = await raw(`${url}&location=1`);
		expect(decodeURIComponent(located.headers.get("x-pipaya-file-path") ?? "").replaceAll("\\", "/")).toEndWith(`/${path}`);
		expect(await located.text()).toBe("hello");
		expect(got.status).toBe(200);
		expect(got.headers.get("content-type")).toBe("text/plain");
		expect(got.headers.get("x-content-type-options")).toBe("nosniff");
		expect(await got.text()).toBe("hello");
	});

	test("reading is not confined to the working directory (restriction disabled)", async () => {
		const made = await api("POST", "/sessions", {});
		expect((await raw(`/sessions/${made.json.id}/files?path=${encodeURIComponent("/etc/hostname")}`)).status).toBe(200);
		expect((await raw(`/sessions/${made.json.id}/files?path=missing.txt`)).status).toBe(404);
		expect((await raw(`/sessions/nope/files?path=a.txt`)).status).toBe(404);
	});

	test("a file over the limit is refused", async () => {
		const made = await api("POST", "/sessions", {});
		const big = Buffer.alloc(MAX_FILE_BYTES + 1).toString("base64");
		expect((await api("POST", `/sessions/${made.json.id}/messages`, { text: "x", files: [{ name: "big.bin", data: big }] })).status).toBe(413);
	});
});

describe("send idempotency (clientRequestId)", () => {
	test("deduplicates concurrent and repeated retries on the same session without re-running", async () => {
		const s1 = (await api("POST", "/sessions", {})).json.id as string;
		const s2 = (await api("POST", "/sessions", {})).json.id as string;
		const key = "req-dup-1";

		// Concurrent duplicates coalesce to one run (neither fails with 409).
		const [r1, r2] = await Promise.all([
			api("POST", `/sessions/${s1}/messages`, { text: "hello once", clientRequestId: key }),
			api("POST", `/sessions/${s1}/messages`, { text: "hello once", clientRequestId: key }),
		]);
		expect(r1.status).toBe(202);
		expect(r2.status).toBe(202);
		expect(r1.json).toEqual({ accepted: "prompt" });
		expect(r2.json).toEqual({ accepted: "prompt" });
		await untilIdle(s1);

		// Late retry after the run finished returns the original 202 without sending a second prompt.
		const r3 = await api("POST", `/sessions/${s1}/messages`, { text: "hello once", clientRequestId: key });
		expect(r3.status).toBe(202);
		expect(r3.json).toEqual({ accepted: "prompt" });
		await untilIdle(s1);
		const msgs = (await api("GET", `/sessions/${s1}/messages`)).json.messages as { role: string }[];
		expect(msgs.filter((m) => m.role === "user")).toHaveLength(1);

		// Same clientRequestId on another session is scoped per session and runs normally.
		const other = await api("POST", `/sessions/${s2}/messages`, { text: "other session", clientRequestId: key });
		expect(other.status).toBe(202);
		await untilIdle(s2);
		const msgs2 = (await api("GET", `/sessions/${s2}/messages`)).json.messages as { role: string }[];
		expect(msgs2.filter((m) => m.role === "user")).toHaveLength(1);

		// Deleting the session returns 404 even for a previously accepted key.
		await api("DELETE", `/sessions/${s1}`);
		expect((await api("POST", `/sessions/${s1}/messages`, { text: "hello once", clientRequestId: key })).status).toBe(404);
	});

	test("a failed send is not cached, so retrying with the same clientRequestId after fixing succeeds", async () => {
		const id = (await api("POST", "/sessions", {})).json.id as string;
		const key = "req-fail-then-ok";
		// Sending steer while idle returns 409 and must not poison the idempotency cache.
		expect((await api("POST", `/sessions/${id}/messages`, { text: "first", mode: "steer", clientRequestId: key })).status).toBe(409);
		const ok = await api("POST", `/sessions/${id}/messages`, { text: "first", mode: "prompt", clientRequestId: key });
		expect(ok.status).toBe(202);
		await untilIdle(id);
	});
});

describe("idempotent creation and forking (requestId)", () => {
	const store = () => app.sessions["store"];
	const forksOf = async (source: string) =>
		((await api("GET", "/sessions?limit=200")).json.sessions as { id: string; parentId: string | null }[]).filter((s) => s.parentId === source);

	test("a repeated fork request returns the first fork once, with one created and one forked event", async () => {
		const source = (await api("POST", "/sessions", { title: "fork-source" })).json.id as string;
		await api("POST", `/sessions/${source}/messages`, { text: "first" });
		await untilIdle(source);
		const seen: { sessionId: string | null; type: string }[] = [];
		// How much history the new session already had when its session_created event went out.
		const historyAtCreated = new Map<string, number>();
		const off = app.bus.subscribe((ev) => {
			seen.push({ sessionId: ev.sessionId, type: ev.type });
			if (ev.type === "session_created" && ev.sessionId) historyAtCreated.set(ev.sessionId, store().nextSeq(ev.sessionId));
		});
		const made: string[] = [];
		try {
			const key = "fork-key-1";
			const body = { atSeq: 0, requestId: key };
			const [a, b] = await Promise.all([api("POST", `/sessions/${source}/fork`, body), api("POST", `/sessions/${source}/fork`, body)]);
			expect(a.status).toBe(201);
			expect(b.status).toBe(201);
			expect(a.json.id).toBe(b.json.id);
			const id = a.json.id as string;
			made.push(id);
			const retry = await api("POST", `/sessions/${source}/fork`, body);
			expect(retry.status).toBe(201);
			expect(retry.json.id).toBe(id);

			// exactly one session was made and forked for that id
			expect(seen.filter((e) => e.sessionId === id && e.type === "session_created")).toHaveLength(1);
			expect(seen.filter((e) => e.sessionId === id && e.type === "session_forked")).toHaveLength(1);
			// the copied history was already there when clients were told about the session
			expect(historyAtCreated.get(id)).toBe(1);
			expect((await api("GET", `/sessions/${id}/messages`)).json.messages).toHaveLength(1);
			expect(await forksOf(source)).toHaveLength(1);

			// another key, and no key at all, each fork independently
			for (const other of [{ atSeq: 0, requestId: "fork-key-2" }, { atSeq: 0 }]) {
				const extra = await api("POST", `/sessions/${source}/fork`, other);
				expect(extra.status).toBe(201);
				expect(extra.json.id).not.toBe(id);
				made.push(extra.json.id);
			}
			// the same key with a different atSeq or title is refused, not silently answered with the first fork
			expect((await api("POST", `/sessions/${source}/fork`, { atSeq: 1, requestId: key })).status).toBe(409);
			expect((await api("POST", `/sessions/${source}/fork`, { atSeq: 0, title: "elsewhere", requestId: key })).status).toBe(409);
			expect(await forksOf(source)).toHaveLength(3);
		} finally {
			off();
			for (const id of made) await api("DELETE", `/sessions/${id}`);
			await api("DELETE", `/sessions/${source}`);
		}
	});

	test("a fork whose history copy fails leaves no session behind, and the same key then succeeds", async () => {
		const source = (await api("POST", "/sessions", { title: "fork-copy-fail" })).json.id as string;
		await api("POST", `/sessions/${source}/messages`, { text: "first" });
		await untilIdle(source);
		const seen: string[] = [];
		const off = app.bus.subscribe((ev) => seen.push(ev.type));
		const copy = spyOn(store(), "copyMessages").mockImplementationOnce(() => {
			throw new Error("copy failed");
		});
		const made: string[] = [];
		try {
			const key = "fork-key-copy";
			const failed = await api("POST", `/sessions/${source}/fork`, { atSeq: 0, requestId: key });
			expect(failed.status).toBeGreaterThanOrEqual(500);
			expect(seen).not.toContain("session_created");
			expect(seen).not.toContain("session_forked");
			expect(await forksOf(source)).toEqual([]);
			// the failed attempt is not remembered: the same key forks properly once copying works again
			const retried = await api("POST", `/sessions/${source}/fork`, { atSeq: 0, requestId: key });
			expect(retried.status).toBe(201);
			made.push(retried.json.id);
			expect((await api("GET", `/sessions/${retried.json.id}/messages`)).json.messages).toHaveLength(1);
			expect(await forksOf(source)).toHaveLength(1);
		} finally {
			copy.mockRestore();
			off();
			for (const id of made) await api("DELETE", `/sessions/${id}`);
			await api("DELETE", `/sessions/${source}`);
		}
	});

	test("only the first interactive creation can include a certified empty chat snapshot", async () => {
		const path = "/sessions?view=chat";
		const body = { title: "instant", requestId: "instant-create" };
		const made = await api("POST", path, body);
		expect(made.status).toBe(201);
		const id = made.json.id;
		const ids = [id];
		try {
			const { bootstrap, ...session } = made.json;
			expect(bootstrap).toMatchObject({ status: { running: false, pendingQuestions: 0 }, chat: { questions: [], hasEntries: false, hasCheckpoints: false }, usage: { turns: 0 } });
			expect((await api("GET", `/sessions/${id}?view=chat`)).json).toMatchObject({ ...session, ...bootstrap });
			expect((await api("POST", path, body)).json).toEqual(session);
			expect((await api("POST", `/sessions/${id}/messages`, { text: "hello" })).status).toBe(202);
			await untilIdle(id);
			const again = await api("POST", path, body);
			expect(again.json.id).toBe(id);
			expect(again.json.bootstrap).toBeUndefined();
			for (const result of [await api("POST", "/sessions", {}), await api("POST", path, {}, { ...auth, [EXTENSION_CALLER_HEADER]: "test-extension" })]) {
				expect(result.status).toBe(201);
				ids.push(result.json.id);
				expect(result.json.bootstrap).toBeUndefined();
			}
		} finally { for (const target of ids) await api("DELETE", `/sessions/${target}`); }
	});

	test("POST /sessions is idempotent per requestId, refuses a changed body, and does not cache failures", async () => {
		const key = "create-key-1";
		const first = await api("POST", "/sessions", { title: "once", requestId: key });
		expect(first.status).toBe(201);
		const id = first.json.id as string;
		const made: string[] = [];
		try {
			const again = await api("POST", "/sessions", { title: "once", requestId: key });
			expect(again.status).toBe(201);
			expect(again.json.id).toBe(id);
			expect((await api("POST", "/sessions", { title: "other", requestId: key })).status).toBe(409);

			// a refused attempt is not remembered, so retrying the same key with a valid body creates the session
			const failed = await api("POST", "/sessions", { title: "retry", tools: ["rm_rf"], requestId: "create-key-2" });
			expect(failed.status).toBe(400);
			const good = await api("POST", "/sessions", { title: "retry", requestId: "create-key-2" });
			expect(good.status).toBe(201);
			expect(good.json.id).not.toBe(id);
			made.push(good.json.id);
		} finally {
			for (const target of [id, ...made]) await api("DELETE", `/sessions/${target}`);
		}
	});
});
