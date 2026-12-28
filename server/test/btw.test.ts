import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createAssistantMessageEventStream, type AssistantMessage, type Context, type Message } from "@earendil-works/pi-ai";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp, type App } from "../src/app.ts";
import type { Config } from "../src/config.ts";
import { BTW_MAX_QUESTION_CHARS } from "../src/schemas.ts";
import { snapshotBtwMessages } from "../src/sessions.ts";
import { leavingPost, within } from "./support/leaving-client.ts";
import { ECHO_MODEL, echoProviderBody, startEchoUpstream, type EchoUpstream } from "./support/openai-upstream.ts";

let app: App;
let dir: string;
let base: string;
let upstream: EchoUpstream;
const TOKEN = "btw-test-token";

const api = async (method: string, path: string, payload?: unknown, auth = true) => {
	const r = await fetch(`${base}${path}`, {
		method,
		headers: {
			...(auth ? { authorization: `Bearer ${TOKEN}` } : {}),
			...(payload !== undefined ? { "content-type": "application/json" } : {}),
		},
		...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
	});
	const text = await r.text();
	let json: any;
	try {
		json = text ? JSON.parse(text) : undefined;
	} catch {
		json = text;
	}
	return { status: r.status, json, headers: r.headers };
};

interface ParsedSseEvent {
	event: string;
	data: any;
}

async function readSse(res: Response): Promise<ParsedSseEvent[]> {
	const text = await res.text();
	const out: ParsedSseEvent[] = [];
	for (const block of text.split("\n\n")) {
		const trimmed = block.trim();
		if (!trimmed) continue;
		let event = "message";
		const dataLines: string[] = [];
		for (const line of trimmed.split("\n")) {
			if (line.startsWith("event:")) event = line.slice(6).trim();
			else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
		}
		if (dataLines.length) out.push({ event, data: JSON.parse(dataLines.join("\n")) });
	}
	return out;
}

function fakeAssistant(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-completions",
		provider: "echo",
		model: ECHO_MODEL.id,
		usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), "pipaya-btw-"));
	upstream = startEchoUpstream();
	const cfg: Config = {
		host: "127.0.0.1",
		port: 0,
		dataDir: dir,
		dbPath: join(dir, "db.sqlite"),
		token: TOKEN,
		workspaceRoot: join(dir, "ws"),
		logLevel: "silent",
	};
	app = await buildApp(cfg, { strictResponses: true });
	base = await app.server.listen({ port: 0, host: "127.0.0.1" });
	expect((await api("PUT", "/configuration/providers/echo", { ...echoProviderBody(upstream.baseUrl), models: [ECHO_MODEL, { ...ECHO_MODEL, id: "echo-alt" }] })).status).toBe(200);
	expect((await api("PUT", "/configuration/defaults", { provider: "echo", model: ECHO_MODEL.id })).status).toBe(200);
});

afterAll(async () => {
	await app.close();
	upstream.stop();
	rmSync(dir, { recursive: true, force: true });
});

describe("snapshotBtwMessages", () => {
	test("omits reasoning-only replies and thinking blocks without changing the transcript", () => {
		const hidden = { type: "thinking", thinking: "private", thinkingSignature: "signature" };
		const mixed = { ...fakeAssistant("answer"), content: [hidden, { type: "text", text: "answer" }] };
		const snapshot = snapshotBtwMessages([{ ...mixed, content: [hidden] }, mixed] as any);
		expect(snapshot.map(m => m.content)).toEqual([[{ type: "text", text: "answer" }]]);
		expect(mixed.content).toHaveLength(2);
	});

	test("strips system messages, notes, trailing incomplete tool calls, and flattens completed tool blocks to text", () => {
		const msgs: any[] = [
			{ role: "system", content: "sys", tools: [{ name: "bash" }] },
			{
				role: "user",
				content: [
					{ type: "text", text: "hello" },
					{ type: "text", text: '<pipaya-note>{"text":"secret internal","call":"x"}</pipaya-note>' },
				],
				timestamp: 1,
			},
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "tc-1", name: "read", arguments: { path: "a.ts" } }],
				timestamp: 2,
			},
			{ role: "toolResult", toolCallId: "tc-1", toolName: "read", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 3 },
			{
				role: "assistant",
				content: [
					{ type: "toolCall", id: "tc-2", name: "bash", arguments: { command: "sleep 10" } },
					{ type: "toolCall", id: "tc-3", name: "read", arguments: { path: "b.ts" } },
				],
				timestamp: 4,
			},
			{ role: "toolResult", toolCallId: "tc-2", toolName: "bash", content: [{ type: "text", text: "partial" }], isError: false, timestamp: 5 },
		];

		const snap = snapshotBtwMessages(msgs);
		// Leading system dropped; incomplete tc-2/tc-3 turn and partial result dropped; completed tool blocks flattened to text.
		expect(snap.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
		const userBlocks = (snap[0] as Message & { content: { type: string; text: string }[] }).content;
		expect(userBlocks).toEqual([{ type: "text", text: "hello" }]);
		expect((snap[1] as Message & { content: { type: string; text: string }[] }).content[0]?.text).toContain("[tool_call: read");
		expect((snap[2] as Message & { content: { type: string; text: string }[] }).content[0]?.text).toContain("[tool_result: read]");
		// Original input messages must remain completely untouched.
		expect(msgs[2].content[0].type).toBe("toolCall");
		expect(msgs[3].role).toBe("toolResult");
	});
});

describe("POST /sessions/:id/btw", () => {
	test("validates auth, missing session, closed session, empty/long question, and missing model", async () => {
		const created = await api("POST", "/sessions", { title: "btw-validation" });
		expect(created.status).toBe(201);
		const id = created.json.id as string;

		// 401 without token
		expect((await api("POST", `/sessions/${id}/btw`, { question: "hi" }, false)).status).toBe(401);
		// 404 unknown session
		expect((await api("POST", "/sessions/nonexistent-session-id/btw", { question: "hi" })).status).toBe(404);
		// 400 empty / whitespace-only / too long
		expect((await api("POST", `/sessions/${id}/btw`, { question: "" })).status).toBe(400);
		expect((await api("POST", `/sessions/${id}/btw`, { question: "   \n\t  " })).status).toBe(400);
		expect((await api("POST", `/sessions/${id}/btw`, { question: "x".repeat(BTW_MAX_QUESTION_CHARS + 1) })).status).toBe(400);

		// 409 closed session
		expect((await api("PATCH", `/sessions/${id}`, { closed: true })).status).toBe(200);
		expect((await api("POST", `/sessions/${id}/btw`, { question: "still there?" })).status).toBe(409);
		expect((await api("PATCH", `/sessions/${id}`, { closed: false })).status).toBe(200);

		// 400 when provider/model is unavailable
		const origGetModel = (app.sessions as any).registry.models.getModel;
		(app.sessions as any).registry.models.getModel = () => undefined;
		try {
			const r = await api("POST", `/sessions/${id}/btw`, { question: "any model?" });
			expect(r.status).toBe(400);
		} finally {
			(app.sessions as any).registry.models.getModel = origGetModel;
		}
	});

	test("streams pure text without tools and leaves DB, transcript, updatedAt, usage, and unread untouched", async () => {
		const created = await api("POST", "/sessions", { title: "btw-readonly" });
		const id = created.json.id as string;

		// Run one normal turn first so the session has real history.
		expect((await api("POST", `/sessions/${id}/messages`, { text: "remember alpha=42" })).status).toBe(202);
		for (let i = 0; i < 60; i++) {
			const st = await api("GET", `/sessions/${id}/status`);
			if (!st.json.running && (await api("GET", `/sessions/${id}/messages`)).json.messages.length >= 2) break;
			await Bun.sleep(25);
		}

		app.sessions["live"].get(id)!.runSystem = { replace: "idle override", append: " + appendix" };
		const beforeSession = (await api("GET", `/sessions/${id}`)).json;
		const beforeMessages = (await api("GET", `/sessions/${id}/messages`)).json.messages;
		const beforeUsage = (await api("GET", `/sessions/${id}/usage`)).json;
		const beforeEvents = (await api("GET", `/events/history?sessionId=${id}&limit=100`)).json.events;

		let capturedContext: Context | undefined;
		const origStreamSimple = (app.sessions as any).registry.models.streamSimple;
		(app.sessions as any).registry.models.streamSimple = (_model: any, ctx: Context, opts: { sessionId: string; disableContinuation: boolean }) => {
			expect(opts.sessionId).toBeTruthy();
			expect(opts.sessionId).not.toBe(id);
			expect(opts.disableContinuation).toBe(true);
			capturedContext = ctx;
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const msg = fakeAssistant("alpha is 42");
				s.push({ type: "start", partial: { ...msg, content: [] } });
				s.push({ type: "text_start", contentIndex: 0, partial: { ...msg, content: [{ type: "text", text: "" }] } });
				s.push({ type: "text_delta", contentIndex: 0, delta: "alpha ", partial: { ...msg, content: [{ type: "text", text: "alpha " }] } });
				s.push({ type: "text_delta", contentIndex: 0, delta: "is 42", partial: msg });
				s.push({ type: "text_end", contentIndex: 0, content: "alpha is 42", partial: msg });
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		};

		try {
			const res = await fetch(`${base}/sessions/${id}/btw`, {
				method: "POST",
				headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
				body: JSON.stringify({ question: "what was alpha?" }),
			});
			expect(res.status).toBe(200);
			expect(res.headers.get("content-type")).toContain("text/event-stream");
			const events = await readSse(res);
			expect(events.map((e) => e.event)).toEqual(["start", "delta", "delta", "done"]);
			expect(events.filter((e) => e.event === "delta").map((e) => e.data.text).join("")).toBe("alpha is 42");
			expect(events[events.length - 1]!.data.text).toBe("alpha is 42");
		} finally {
			(app.sessions as any).registry.models.streamSimple = origStreamSimple;
		}

		// Verify tool-free context with existing conversation prefix preserved.
		expect(capturedContext).toBeDefined();
		expect(capturedContext!.tools).toBeUndefined();
		expect(capturedContext!.systemPrompt).toBe("idle override + appendix");
		expect(capturedContext!.messages.length).toBe(beforeMessages.length + 1);
		const lastMsg = capturedContext!.messages[capturedContext!.messages.length - 1]!;
		expect(lastMsg.role).toBe("user");
		expect(String(lastMsg.content)).toContain("what was alpha?");

		// Verify zero mutation to DB, transcript, updatedAt, usage, and session events.
		const afterSession = (await api("GET", `/sessions/${id}`)).json;
		const afterMessages = (await api("GET", `/sessions/${id}/messages`)).json.messages;
		const afterUsage = (await api("GET", `/sessions/${id}/usage`)).json;
		const afterEvents = (await api("GET", `/events/history?sessionId=${id}&limit=100`)).json.events;

		expect(afterMessages.length).toBe(beforeMessages.length);
		expect(afterMessages).toEqual(beforeMessages);
		expect(afterSession.updatedAt).toBe(beforeSession.updatedAt);
		expect(afterUsage).toEqual(beforeUsage);
		expect(afterEvents.length).toBe(beforeEvents.length);
	});

	test("works concurrently while the session is running without interfering with the main run", async () => {
		const created = await api("POST", "/sessions", { title: "btw-while-running" });
		const id = created.json.id as string;

		let releaseMain!: () => void;
		const mainGate = new Promise<void>((r) => { releaseMain = r; });
		let mainStartedResolve!: () => void;
		const mainStarted = new Promise<void>((r) => { mainStartedResolve = r; });

		const origStreamSimple = (app.sessions as any).registry.models.streamSimple;
		(app.sessions as any).registry.models.streamSimple = (_model: any, ctx: Context) => {
			const last = ctx.messages[ctx.messages.length - 1];
			const isBtw = last?.role === "user" && String(last.content).includes("<btw-side-question>");
			const s = createAssistantMessageEventStream();
			if (isBtw) {
				expect(ctx.systemPrompt).toBe("busy override + appendix");
				queueMicrotask(() => {
					const msg = fakeAssistant("side answer while busy");
					s.push({ type: "start", partial: { ...msg, content: [] } });
					s.push({ type: "text_delta", contentIndex: 0, delta: "side answer while busy", partial: msg });
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				});
			} else {
				void (async () => {
					const msg = fakeAssistant("main run complete");
					s.push({ type: "start", partial: { ...msg, content: [] } });
					mainStartedResolve();
					await mainGate;
					s.push({ type: "text_delta", contentIndex: 0, delta: "main run complete", partial: msg });
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				})();
			}
			return s;
		};

		try {
			// Start main run and wait until it is actively streaming.
			expect((await api("POST", `/sessions/${id}/messages`, { text: "long main task" })).status).toBe(202);
			await mainStarted;
			expect((await api("GET", `/sessions/${id}/status`)).json.running).toBe(true);

			// A new selection must not discard the extension replacement or appendix.
			app.sessions["live"].get(id)!.runSystem = { replace: "busy override", append: " + appendix" };
			expect((await api("PATCH", `/sessions/${id}`, { model: "echo-alt" })).status).toBe(200);
			const btwRes = await fetch(`${base}/sessions/${id}/btw`, {
				method: "POST",
				headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
				body: JSON.stringify({ question: "quick check?" }),
			});
			expect(btwRes.status).toBe(200);
			const events = await readSse(btwRes);
			expect(events.filter((e) => e.event === "delta").map((e) => e.data.text).join("")).toBe("side answer while busy");

			// Main run must still be running, unaffected!
			expect((await api("GET", `/sessions/${id}/status`)).json.running).toBe(true);

			// Release main run and verify it completes cleanly with only the 2 main messages.
			releaseMain();
			for (let i = 0; i < 60; i++) {
				if (!(await api("GET", `/sessions/${id}/status`)).json.running) break;
				await Bun.sleep(25);
			}
			expect((await api("GET", `/sessions/${id}/status`)).json.running).toBe(false);
			const msgs = (await api("GET", `/sessions/${id}/messages`)).json.messages;
			expect(msgs.length).toBe(2);
			expect(msgs[1].message.content[0].text).toBe("main run complete");
		} finally {
			releaseMain();
			(app.sessions as any).registry.models.streamSimple = origStreamSimple;
		}
	});

	test("aborts the upstream stream promptly when the caller's AbortSignal fires", async () => {
		const created = await api("POST", "/sessions", { title: "btw-abort" });
		const id = created.json.id as string;

		// Pre-aborted signal must reject immediately without invoking upstream.
		const preAborted = new AbortController();
		preAborted.abort();
		let upstreamCalled = false;
		const origStreamSimple = (app.sessions as any).registry.models.streamSimple;
		(app.sessions as any).registry.models.streamSimple = () => {
			upstreamCalled = true;
			return createAssistantMessageEventStream();
		};
		try {
			await expect(app.sessions.btw(id, "pre-aborted?", preAborted.signal)).rejects.toMatchObject({ status: 499, code: "aborted" });
			expect(upstreamCalled).toBe(false);
		} finally {
			(app.sessions as any).registry.models.streamSimple = origStreamSimple;
		}

		// Mid-stream abort propagates immediately to the upstream streamSimple signal.
		let upstreamAbortedResolve!: () => void;
		const upstreamAborted = new Promise<void>((r) => { upstreamAbortedResolve = r; });

		(app.sessions as any).registry.models.streamSimple = (_model: any, _ctx: Context, opts?: { signal?: AbortSignal }) => {
			const s = createAssistantMessageEventStream();
			const partial = fakeAssistant("");
			queueMicrotask(() => {
				s.push({ type: "start", partial: { ...partial, content: [] } });
				s.push({ type: "text_delta", contentIndex: 0, delta: "chunk1", partial });
			});
			opts?.signal?.addEventListener("abort", () => {
				upstreamAbortedResolve();
				const err = { ...partial, stopReason: "aborted" as const, errorMessage: "aborted" };
				s.push({ type: "error", reason: "aborted", error: err });
				s.end(err);
			}, { once: true });
			return s;
		};

		try {
			const ac = new AbortController();
			const { stream } = await app.sessions.btw(id, "stream forever", ac.signal);
			const received: string[] = [];
			for await (const ev of stream) {
				if (ev.type === "text_delta") {
					received.push(ev.delta);
					ac.abort();
				}
			}
			expect(received).toEqual(["chunk1"]);
			const winner = await Promise.race([
				upstreamAborted.then(() => "aborted"),
				Bun.sleep(1000).then(() => "timeout"),
			]);
			expect(winner).toBe("aborted");
		} finally {
			(app.sessions as any).registry.models.streamSimple = origStreamSimple;
		}
	});

	test("a client that leaves mid-answer stops the model call", async () => {
		const id = (await api("POST", "/sessions", { title: "btw-left" })).json.id as string;
		const models = (app.sessions as any).registry.models;
		const origStreamSimple = models.streamSimple;
		let signal: AbortSignal | undefined;
		models.streamSimple = (_model: any, _ctx: Context, opts?: { signal?: AbortSignal }) => {
			signal = opts?.signal;
			const s = createAssistantMessageEventStream();
			const partial = fakeAssistant("");
			s.push({ type: "start", partial: { ...partial, content: [] } });
			s.push({ type: "text_delta", contentIndex: 0, delta: "first words", partial });
			signal?.addEventListener("abort", () => {
				const err = { ...partial, stopReason: "aborted" as const, errorMessage: "aborted" };
				s.push({ type: "error", reason: "aborted", error: err });
				s.end(err);
			}, { once: true });
			return s;
		};
		try {
			const client = await leavingPost(base, `/sessions/${id}/btw`, { token: TOKEN, body: JSON.stringify({ question: "still there?" }) });
			expect(await within(3000, () => client.received().includes("first words"))).toBe(true);
			expect(signal?.aborted).toBe(false);
			client.leave();
			expect(await within(4000, () => signal?.aborted === true)).toBe(true);
		} finally {
			models.streamSimple = origStreamSimple;
		}
	}, 10_000);

	test("limits /btw to one in-flight call per session by aborting the previous request, and aborts on session close", async () => {
		const created = await api("POST", "/sessions", { title: "btw-concurrency" });
		const id = created.json.id as string;

		const signals: AbortSignal[] = [];
		const origStreamSimple = (app.sessions as any).registry.models.streamSimple;
		(app.sessions as any).registry.models.streamSimple = (_model: any, _ctx: Context, opts?: { signal?: AbortSignal }) => {
			if (opts?.signal) signals.push(opts.signal);
			const s = createAssistantMessageEventStream();
			const partial = fakeAssistant("");
			opts?.signal?.addEventListener("abort", () => {
				const err = { ...partial, stopReason: "aborted" as const, errorMessage: "aborted" };
				s.push({ type: "error", reason: "aborted", error: err });
				s.end(err);
			}, { once: true });
			return s;
		};

		try {
			const first = await app.sessions.btw(id, "first question");
			expect(signals.length).toBe(1);
			expect(signals[0]!.aborted).toBe(false);

			// Starting a second /btw on the same session must abort the first one.
			const second = await app.sessions.btw(id, "second question");
			expect(signals.length).toBe(2);
			expect(signals[0]!.aborted).toBe(true);
			expect(signals[1]!.aborted).toBe(false);

			// Closing the session must abort the active /btw.
			app.sessions.update(id, { closed: true });
			expect(signals[1]!.aborted).toBe(true);
			first.release();
			second.release();
		} finally {
			(app.sessions as any).registry.models.streamSimple = origStreamSimple;
		}
	});
});
