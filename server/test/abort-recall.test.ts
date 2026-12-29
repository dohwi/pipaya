import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp, type App } from "../src/app.ts";
import type { Config } from "../src/config.ts";
import { hasAssistantOutputOrTools } from "../src/run-guard.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	while (cleanups.length) await cleanups.pop()!();
});

type StreamMode = "silent-hang" | "thinking-hang" | "text-hang" | "tool-hang" | "ok";

function startControlledUpstream() {
	let mode: StreamMode = "ok";
	let reply = "Done.";
	let onRequestStarted: (() => void) | null = null;
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: async (req) => {
			if (new URL(req.url).pathname !== "/v1/chat/completions") return new Response("not found", { status: 404 });
			await req.json();
			const enc = new TextEncoder();
			const frame = (delta: Record<string, unknown>, finish: string | null = null) =>
				enc.encode(
					`data: ${JSON.stringify({
						id: "chatcmpl-test",
						object: "chat.completion.chunk",
						created: 1,
						model: "ctrl-model",
						choices: [{ index: 0, delta, finish_reason: finish }],
					})}\n\n`,
				);
			const current = mode;
			const stream = new ReadableStream({
				start(controller) {
					const hang = () => {
						onRequestStarted?.();
						onRequestStarted = null;
						req.signal.addEventListener(
							"abort",
							() => {
								try { controller.close(); } catch { /* already closed */ }
							},
							{ once: true },
						);
					};
					if (current === "silent-hang") {
						controller.enqueue(frame({ role: "assistant" }));
						hang();
						return;
					}
					if (current === "thinking-hang") {
						controller.enqueue(frame({ role: "assistant", reasoning_content: "considering options..." }));
						hang();
						return;
					}
					if (current === "text-hang") {
						controller.enqueue(frame({ role: "assistant", content: "Partial answer" }));
						hang();
						return;
					}
					if (current === "tool-hang") {
						controller.enqueue(
							frame({
								role: "assistant",
								tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "bash", arguments: '{"command":"sleep 30"}' } }],
							}),
						);
						controller.enqueue(frame({}, "tool_calls"));
						controller.enqueue(enc.encode("data: [DONE]\n\n"));
						controller.close();
						onRequestStarted?.();
						onRequestStarted = null;
						return;
					}
					controller.enqueue(frame({ role: "assistant", content: reply }));
					controller.enqueue(frame({}, "stop"));
					controller.enqueue(enc.encode("data: [DONE]\n\n"));
					controller.close();
				},
			});
			return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
		},
	});
	return {
		baseUrl: `http://127.0.0.1:${server.port}/v1`,
		setMode(m: StreamMode) {
			mode = m;
		},
		setReply(text: string) {
			reply = text;
		},
		waitForRequest(): Promise<void> {
			return new Promise((resolve) => {
				onRequestStarted = resolve;
			});
		},
		stop() {
			server.stop(true);
		},
	};
}

const makeEnv = () => {
	const dir = mkdtempSync(join(tmpdir(), "pipaya-abort-recall-"));
	const ws = join(dir, "ws");
	mkdirSync(ws, { recursive: true });
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	const cfg: Config = {
		host: "0.0.0.0",
		port: 0,
		dataDir: dir,
		dbPath: join(dir, "db.sqlite"),
		token: "test-token",
		workspaceRoot: ws,
		logLevel: "silent",
	};
	return { dir, ws, cfg };
};

const clientFor = (app: App) => async (method: any, url: string, payload?: unknown) => {
	const r = await app.server.inject({
		method,
		url,
		headers: { authorization: "Bearer test-token", ...(payload !== undefined ? { "content-type": "application/json" } : {}) },
		...(payload !== undefined ? { payload: JSON.stringify(payload) } : {}),
	});
	return { status: r.statusCode, json: r.body ? r.json() : undefined };
};

async function setup(observeEnds = false) {
	const upstream = startControlledUpstream();
	cleanups.push(() => upstream.stop());
	const env = makeEnv();
	const observers = join(env.dir, "observers");
	if (observeEnds) {
		mkdirSync(observers);
		writeFileSync(join(observers, "probe.js"), `export default pi => { const ends=[]; pi.on("agent_end", e => ends.push(e)); pi.registerMethod("ends", () => ends); };`);
	}
	const app = await buildApp(env.cfg, observeEnds ? { extensionDirs: [observers], home: env.dir } : undefined);
	cleanups.push(() => app.close());
	const api = clientFor(app);
	expect(
		(
			await api("PUT", "/configuration/providers/ctrl", {
				name: "Controlled",
				baseUrl: upstream.baseUrl,
				api: "openai-completions",
				authRequired: false,
				models: [{ id: "ctrl-model", name: "Ctrl", contextWindow: 8192, maxTokens: 1024, reasoning: true, vision: false }],
			})
		).status,
	).toBe(200);
	expect((await api("PUT", "/configuration/defaults", { provider: "ctrl", model: "ctrl-model" })).status).toBe(200);
	return { app, api, upstream, env };
}

async function untilIdle(api: ReturnType<typeof clientFor>, id: string): Promise<void> {
	for (let i = 0; i < 400; i++) {
		if (!(await api("GET", `/sessions/${id}/status`)).json.running) return;
		await Bun.sleep(15);
	}
	throw new Error(`session ${id} never went idle`);
}

function lastRunFinished(app: App, sessionId: string): any {
	const events = app.bus.history({ sessionId, after: 0, limit: 200 });
	const found = [...events].reverse().find((e) => e.type === "run_finished");
	return found?.data;
}

describe("hasAssistantOutputOrTools", () => {
	test("treats thinking-only and whitespace-only assistant messages as having no output", () => {
		expect(hasAssistantOutputOrTools({ role: "assistant", content: [] })).toBe(false);
		expect(hasAssistantOutputOrTools({ role: "assistant", content: [{ type: "thinking", thinking: "hmm" }] })).toBe(false);
		expect(hasAssistantOutputOrTools({ role: "assistant", content: [{ type: "text", text: "   \n  " }] })).toBe(false);
		expect(hasAssistantOutputOrTools({ role: "assistant", content: [{ type: "text", text: "hi" }] })).toBe(true);
		expect(hasAssistantOutputOrTools({ role: "assistant", content: [{ type: "toolCall", id: "1", name: "bash", arguments: {} }] })).toBe(true);
	});
});

describe("abort prompt recall", () => {
	test("extension agent_end reports a requested stop, not a stale cause on the next run", async () => {
		const { api, upstream } = await setup(true);
		const id = (await api("POST", "/sessions", {})).json.id as string;
		const path = `/sessions/${id}`;
		upstream.setMode("silent-hang"); const started = upstream.waitForRequest();
		await api("POST", path + "/messages", { text: "interrupt me" }); await started;
		await api("POST", path + "/abort"); await untilIdle(api, id);
		upstream.setMode("ok"); await api("POST", path + "/messages", { text: "resume" }); await untilIdle(api, id);
		const ends = (await api("POST", "/server-extensions/probe/methods/ends")).json.result;
		expect(ends).toHaveLength(2); expect(ends[0]).toMatchObject({ sessionId: id, stopCause: "user" });
		expect(ends[1]).toMatchObject({ sessionId: id }); expect(ends[1]).not.toHaveProperty("stopCause");
	});

	test("a non-ACP provider reporting aborted with an error still finishes as an error", async () => {
		const { app, api, upstream } = await setup();
		const id = (await api("POST", "/sessions", {})).json.id as string;
		const path = `/sessions/${id}`;
		upstream.setMode("silent-hang");
		const started = upstream.waitForRequest();
		await api("POST", path + "/messages", { text: "first run" });
		await started;
		for (const msg of [
			{ text: "waiting", mode: "follow_up", clientRequestId: "waiting-id" },
			{ text: "steering", mode: "steer" },
			{ text: "/compact", mode: "follow_up", command: { name: "compact" } },
			{ text: "behind compact", mode: "follow_up" },
		]) expect((await api("POST", path + "/messages", msg)).status).toBe(202);
		const live = (app.sessions as any).live.get(id);
		live.agent.abort(); // simulate provider cancellation; don't set SessionManager's user stop cause
		await untilIdle(api, id);
		expect(lastRunFinished(app, id)).toMatchObject({ status: "error" });
		const messages = (await api("GET", path + "/messages")).json.messages;
		expect(messages.at(-1)?.message).toMatchObject({ role: "assistant", stopReason: "error" });
		expect(app.sessions.status(id).queuedMessages).toEqual([]);
		expect((await api("POST", path + "/messages", { text: "late", mode: "steer" })).json.error.reason).toBe("stopped");
		const history = app.bus.history({ sessionId: id, after: 0, limit: 200 });
		expect(history.some(e => e.type === "message_dequeued")).toBe(false);
		expect(history.filter(e => e.type === "queue_recovery").map(e => e.data)).toMatchObject([{ head: { count: 4 }, reset: true }]);
		upstream.setMode("ok");
		expect((await api("POST", path + "/messages", { text: "fresh", clientRequestId: "waiting-id" })).json.accepted).toBe("prompt");
		await untilIdle(api, id);
		const turns = (await api("GET", path + "/messages")).json.messages.filter((m: any) => m.role === "user");
		expect(turns.map((m: any) => m.message.content[0].text)).toEqual(["first run", "fresh"]);
	});

	for (const mixed of [false, true]) test(`terminal error reports undelivered peer mail separately (mixed=${mixed})`, async () => {
		const { app, api, upstream } = await setup();
		const sender = (await api("POST", "/sessions", {})).json.id;
		const { id, name } = (await api("POST", "/sessions", {})).json;
		upstream.setMode("silent-hang");
		const started = upstream.waitForRequest();
		await api("POST", `/sessions/${id}/messages`, { text: "running" });
		await started;
		if (mixed) await api("POST", `/sessions/${id}/messages`, { text: "/compact", mode: "follow_up", command: { name: "compact" } });
		await app.sessions.peers.send(sender, name, "undelivered-peer-mail");
		const live = (app.sessions as any).live.get(id);
		live.agent.abort();
		await untilIdle(api, id);
		const events = app.bus.history({ sessionId: id, after: 0, limit: 200 });
		expect(events.filter(e => e.type === "message_dequeued").map(e => e.data)).toMatchObject([
			{ text: expect.stringContaining("undelivered-peer-mail"), reason: "stopped", ...(mixed ? { deferred: true } : {}) },
		]);
		expect(app.sessions.status(id).queuedMessages).toEqual([]);
		expect(app.sessions.status(id).queueRecovery?.count).toBe(mixed ? 1 : undefined);
	});

	test("an uncommitted insert never enqueues; rejected admission and failed delivery leave no phantom IDs", async () => {
		const { app, api } = await setup();
		const id = (await api("POST", "/sessions", {})).json.id;
		const drafts = app.sessions.queueDrafts;
		const rejected = {}, accepted = {};
		let calls = 0;
		expect(() => drafts.admit("missing-session", rejected, "fail", () => { calls++; })).toThrow();
		expect(calls).toBe(0);
		expect(drafts.has(rejected)).toBe(false);
		expect(() => drafts.admit(id, rejected, "not accepted", () => { throw new Error("closing"); })).toThrow("closing");
		expect(drafts.has(rejected)).toBe(false);
		drafts.admit(id, accepted, "retained", () => { calls++; });
		expect(calls).toBe(1);
		drafts.forget(rejected);
		expect(() => drafts.consume(accepted, () => { throw new Error("write failed"); })).toThrow("write failed");
		expect(drafts.has(accepted)).toBe(true);
		drafts.recover();
		expect(drafts.head(id)?.count).toBe(1);
		expect(drafts.read(id, drafts.head(id)!.id).text).toBe("retained");
	});

	test("successive failures keep earlier recovered batches first", async () => {
		const { app, api } = await setup();
		const id = (await api("POST", "/sessions", {})).json.id;
		const drafts = app.sessions.queueDrafts;
		for (const batch of [["a", "b"], ["c", "d"]]) {
			for (const text of batch) drafts.admit(id, {}, text, () => {});
			drafts.park(id);
		}
		for (const text of ["a", "b", "c", "d"]) {
			const head = drafts.head(id)!;
			expect(drafts.read(id, head.id).text).toBe(text);
			drafts.ack(id, head.id);
		}
	});

	test("Stop retires drained and retry-held steers, without deleting previously parked drafts", async () => {
		const { app, api, upstream } = await setup();
		const id = (await api("POST", "/sessions", {})).json.id;
		const path = `/sessions/${id}`;
		const drafts = app.sessions.queueDrafts;
		drafts.admit(id, {}, "previous", () => {});
		drafts.park(id);
		upstream.setMode("silent-hang");
		const started = upstream.waitForRequest();
		await api("POST", path + "/messages", { text: "running" });
		await started;
		for (const text of ["already drained", "held during retry"]) {
			expect((await api("POST", path + "/messages", { mode: "steer", text })).status).toBe(202);
		}
		const live = (app.sessions as any).live.get(id);
		const queue = live.agent.steeringQueue.messages;
		queue.shift(); // pi is preparing a turn with this input and has not emitted message_end yet.
		live.retrySteers = queue.splice(0);
		await api("POST", path + "/abort");
		await untilIdle(api, id);
		expect(live.retrySteers).toEqual([]);
		drafts.recover();
		expect(drafts.head(id)?.count).toBe(1);
		expect(drafts.read(id, drafts.head(id)!.id).text).toBe("previous");
	});

	test("event storage failure neither rejects an admitted message nor prevents Stop", async () => {
		const { app, api, upstream, env } = await setup();
		const { id, name } = (await api("POST", "/sessions", {})).json;
		const sender = (await api("POST", "/sessions", {})).json.id;
		const path = `/sessions/${id}`;
		upstream.setMode("silent-hang");
		const started = upstream.waitForRequest();
		await api("POST", path + "/messages", { text: "running" });
		await started;
		const db = new Database(env.cfg.dbPath);
		try {
			db.exec(`CREATE TRIGGER reject_queue_event BEFORE INSERT ON events
				WHEN NEW.type IN ('message_queued','message_dequeued') BEGIN SELECT RAISE(ABORT,'simulated failure'); END`);
		} finally { db.close(); }
		const seen: string[] = [];
		const off = app.bus.subscribe(e => { if (e.type.startsWith("message_queued") || e.type === "message_dequeued") seen.push(e.type); }, id);
		try {
			await app.sessions.peers.send(sender, name, "batch-one");
			await app.sessions.peers.send(sender, name, "batch-two");
			const input = { mode: "follow_up", text: "once", clientRequestId: "same-request" };
			for (let i = 0; i < 2; i++) expect((await api("POST", path + "/messages", input)).status).toBe(202);
			const rows = app.sessions.status(id).queuedMessages;
			expect(rows.map(row => row.text)).toEqual(["once", expect.stringContaining("batch-one")]);
			expect(rows[1]?.text).toContain("batch-two");
			expect((await api("POST", path + "/abort")).status).toBe(200);
			await untilIdle(api, id);
			expect(seen).toEqual([
				"message_queued", "message_dequeued", "message_queued", // initial peer row, then merge
				"message_queued", "message_dequeued", "message_queued", // user row pushes peer mail behind it
				"message_dequeued", "message_dequeued", // user stop; the retry did not add a third row
			]);
			expect(lastRunFinished(app, id).status).toBe("aborted");
		} finally { off(); }
	});

	test("shutdown reports peer mail held during idle compaction, never placing it in the user drafts", async () => {
		const { app, api, upstream, env } = await setup();
		const id = (await api("POST", "/sessions", {})).json.id;
		upstream.setMode("ok");
		await api("POST", `/sessions/${id}/messages`, { text: "warm up" });
		await untilIdle(api, id);
		const live = (app.sessions as any).live.get(id);
		live.compacting = new AbortController();
		live.deferred = [{ kind: "message", text: "mail", origin: "peer", message: { role: "user", content: "mail" } }];
		await app.close();
		const restored = await buildApp(env.cfg, { home: env.dir });
		cleanups.push(() => restored.close());
		const events = restored.bus.history({ sessionId: id, after: 0, limit: 200 });
		expect(events.filter(e => e.type === "message_dequeued").map(e => e.data)).toMatchObject([{ text: "mail", deferred: true, reason: "stopped" }]);
		expect(restored.sessions.status(id).queueRecovery).toBeUndefined();
	});

	for (const paused of [false, true]) test(`graceful restart recovers ${paused ? "limit-paused" : "running"} queue without also returning it to the composer`, async () => {
		const { app, api, upstream, env } = await setup();
		const id = (await api("POST", "/sessions", {})).json.id as string;
		const path = `/sessions/${id}`;
		upstream.setMode("silent-hang");
		const started = upstream.waitForRequest();
		await api("POST", path + "/messages", { text: "running" });
		await started;
		for (const item of [
			{ mode: "steer", text: "remember" },
			{ mode: "follow_up", text: "attached", files: [{ name: "note.txt", data: "aGk=" }] },
			{ mode: "follow_up", text: "/compact", command: { name: "compact" } },
			{ mode: "follow_up", text: "last" },
		]) expect((await api("POST", path + "/messages", item)).status).toBe(202);
		if (paused) {
			const live = (app.sessions as any).live.get(id);
			live.stopCause = "limit";
			live.agent.abort();
			await untilIdle(api, id);
			expect(lastRunFinished(app, id).queuePreserved).toBe(true);
			expect(app.sessions.status(id).queuedMessages).toHaveLength(4);
		}
		await app.close();
		const restored = await buildApp(env.cfg, { home: env.dir });
		cleanups.push(() => restored.close());
		const read = clientFor(restored);
		const events = restored.bus.history({ sessionId: id, after: 0, limit: 200 });
		expect(events.some(e => e.type === "message_dequeued")).toBe(false);
		expect(events.filter(e => e.type === "queue_recovery")).toHaveLength(1);
		expect(restored.sessions.status(id)).toMatchObject({ running: false, queuedMessages: [], queueRecovery: { count: 4 } });
		for (const text of ["remember", "attached", "/compact", "last"]) {
			const url = `${path}/queue/drafts/${restored.sessions.status(id).queueRecovery!.id}`;
			const draft = (await read("GET", url)).json;
			expect(draft.text).toBe(text);
			if (text === "attached") expect(draft.files[0]).toMatchObject({ name: "note.txt", data: "aGk=" });
			await read("DELETE", url);
		}
		expect(restored.sessions.status(id).queueRecovery).toBeUndefined();
	});

	test("a crash parks the actual remaining client queue, never executing it or returning cancelled rows", async () => {
		const { api, upstream, env } = await setup();
		const id = (await api("POST", "/sessions", {})).json.id as string;
		const path = `/sessions/${id}`;
		upstream.setMode("silent-hang");
		const started = upstream.waitForRequest();
		await api("POST", path + "/messages", { text: "running" });
		await started;
		const queue = async (text: string, extra = {}) => {
			expect((await api("POST", path + "/messages", { text, mode: "follow_up", ...extra })).status).toBe(202);
		};
		await queue("old"); await queue("second"); await queue("cancelled", { mode: "steer" });
		expect((await api("POST", path + "/queue/change", { text: "old", mode: "follow_up", replacement: "edited" })).json.changed).toBe(true);
		expect((await api("POST", path + "/queue/change", { text: "edited", mode: "follow_up", swap: "second" })).json.changed).toBe(true);
		expect((await api("POST", path + "/queue/cancel", { text: "cancelled", mode: "steer" })).json.cancelled).toBe(true);
		await queue("same", { mode: "steer", files: [{ name: "note.txt", data: "aGk=" }] });
		await queue("/compact", { command: { name: "compact" } });
		await queue("same", { files: [{ name: "other.txt", data: "YQ==" }] });
		expect((await api("GET", path + "/queue/drafts/1")).status).toBe(404);
		expect((await api("DELETE", path + "/queue/drafts/1")).json.head).toBeNull();
		// Snapshot committed WAL pages while still busy, not a graceful shutdown.
		const dbPath = join(env.dir, "snapshot.db");
		const db = new Database(env.cfg.dbPath);
		try { db.query("VACUUM INTO ?").run(dbPath); } finally { db.close(); }
		await api("POST", path + "/abort");
		await untilIdle(api, id);
		const restored = await buildApp({ ...env.cfg, dbPath }, { home: env.dir });
		cleanups.push(() => restored.close());
		const read = clientFor(restored);
		const status = (await read("GET", path + "/status")).json;
		expect(status).toMatchObject({ running: false, queuedMessages: [], queueRecovery: { count: 5 } });
		expect(lastRunFinished(restored, id).cause).toBe("restart");
		expect(restored.sessions.recoverInterruptedRuns()).toBe(0);
		expect((await read("POST", path + "/messages", { text: "late", mode: "follow_up" })).json.error.reason).toBe("stopped");
		upstream.setMode("ok");
		await read("POST", path + "/messages", { text: "unrelated" });
		await untilIdle(read, id);
		expect((await read("GET", path + "/messages")).json.messages.filter((m: any) => m.role === "user")).toHaveLength(2);
		let head = status.queueRecovery;
		for (const [text, data] of [["second"], ["edited"], ["same", "aGk="], ["/compact"], ["same", "YQ=="]]) {
			const url = `${path}/queue/drafts/${head.id}`;
			expect((await read("GET", `/sessions/other/queue/drafts/${head.id}`)).status).toBe(404);
			await read("DELETE", `/sessions/other/queue/drafts/${head.id}`);
			const draft = (await read("GET", url)).json;
			expect(draft.text).toBe(text);
			expect(draft.files[0]?.data).toBe(data);
			expect((await read("GET", url)).json).toEqual(draft);
			head = (await read("DELETE", url)).json.head;
			expect((await read("DELETE", url)).json.head).toEqual(head);
			expect((await read("GET", url)).status).toBe(404);
		}
		expect(head).toBeNull();
		expect((await read("GET", path)).json.status.queueRecovery).toBeUndefined();
	});

	test("recalls user prompt and rolls back DB + memory when aborted before any assistant output", async () => {
		const { app, api, upstream } = await setup();
		const id = (await api("POST", "/sessions", {})).json.id as string;

		upstream.setMode("silent-hang");
		const started = upstream.waitForRequest();
		expect((await api("POST", `/sessions/${id}/messages`, { text: "recall me" })).status).toBe(202);
		await started;
		await Bun.sleep(30);

		expect((await api("POST", `/sessions/${id}/abort`)).json.aborted).toBe(true);
		await untilIdle(api, id);

		const msgs = (await api("GET", `/sessions/${id}/messages`)).json.messages;
		expect(msgs).toEqual([]);
		const fin = lastRunFinished(app, id);
		expect(fin.status).toBe("aborted");
		expect(fin.cause).toBe("user");
		expect(fin.recalledPrompt).toEqual({ text: "recall me", fromSeq: 0 });

		// Follow-up send reuses seq 0 cleanly.
		upstream.setMode("ok");
		expect((await api("POST", `/sessions/${id}/messages`, { text: "fresh prompt" })).status).toBe(202);
		await untilIdle(api, id);
		const after = (await api("GET", `/sessions/${id}/messages`)).json.messages;
		expect(after.map((m: any) => [m.seq, m.role])).toEqual([[0, "user"], [1, "assistant"]]);
	});

	test("recalls user prompt when aborted during thinking-only phase (before text or tool calls)", async () => {
		const { app, api, upstream } = await setup();
		const id = (await api("POST", "/sessions", {})).json.id as string;

		// Seed a prior completed turn so we also verify earlier history stays untouched.
		upstream.setMode("ok");
		await api("POST", `/sessions/${id}/messages`, { text: "turn 1" });
		await untilIdle(api, id);

		upstream.setMode("thinking-hang");
		const started = upstream.waitForRequest();
		await api("POST", `/sessions/${id}/messages`, { text: "turn 2 thinking only" });
		await started;
		await Bun.sleep(40);

		await api("POST", `/sessions/${id}/abort`);
		await untilIdle(api, id);

		const msgs = (await api("GET", `/sessions/${id}/messages`)).json.messages;
		expect(msgs.map((m: any) => [m.seq, m.role])).toEqual([[0, "user"], [1, "assistant"]]);
		const fin = lastRunFinished(app, id);
		expect(fin.recalledPrompt).toEqual({ text: "turn 2 thinking only", fromSeq: 2 });
	});

	for (const mode of ["silent-hang", "text-hang"] as const) test(`follow-up suggestions after a stop (${mode})`, async () => {
		const { app, api, upstream } = await setup();
		await api("PUT", "/system-model", {
			model: { provider: "ctrl", model: "ctrl-model" },
			tasks: { sessionTitle: false, sessionPurpose: false, sessionName: false, groupName: false, followUpSuggestions: true },
		});
		const id = (await api("POST", "/sessions", {})).json.id as string;
		const suggestions = async () => (await api("GET", `/sessions/${id}`)).json.status.followUpSuggestions;
		const seen: { type: string; data: any }[] = [];
		cleanups.push(app.bus.subscribe((e) => {
			if (e.type === "run_finished" || e.type === "follow_up_suggestions") seen.push({ type: e.type, data: e.data });
		}, id));

		upstream.setReply('{"suggestions": ["Run tests", "Add docs"]}');
		await api("POST", `/sessions/${id}/messages`, { text: "turn 1" });
		for (let i = 0; i < 200 && !(await suggestions()); i++) await Bun.sleep(15);
		expect(await suggestions()).toEqual(["Run tests", "Add docs"]);

		// Twice: restored suggestions survive another send and stop.
		for (let round = 0; round < (mode === "silent-hang" ? 2 : 1); round++) {
			seen.length = 0;
			upstream.setMode(mode);
			const started = upstream.waitForRequest();
			await api("POST", `/sessions/${id}/messages`, { text: "turn 2" });
			await started;
			await Bun.sleep(40);
			expect(await suggestions()).toBeUndefined();
			await api("POST", `/sessions/${id}/abort`);
			await untilIdle(api, id);
			if (mode === "text-hang") {
				// The prompt and its partial reply stay, so the old suggestions no longer fit.
				expect(await suggestions()).toBeUndefined();
				continue;
			}
			expect(seen.map((e) => e.type)).toEqual(["run_finished", "follow_up_suggestions"]);
			expect(seen[1]!.data).toEqual({ afterSeq: 1, suggestions: ["Run tests", "Add docs"] });
			await api("POST", `/sessions/${id}/abort`); // a second Esc on the idle chat
			expect(await suggestions()).toEqual(["Run tests", "Add docs"]);
		}
	});

	test("does NOT recall prompt when assistant has already streamed visible text", async () => {
		const { app, api, upstream } = await setup();
		const id = (await api("POST", "/sessions", {})).json.id as string;

		upstream.setMode("text-hang");
		const started = upstream.waitForRequest();
		await api("POST", `/sessions/${id}/messages`, { text: "keep me" });
		await started;
		await Bun.sleep(40);

		await api("POST", `/sessions/${id}/abort`);
		await untilIdle(api, id);

		const msgs = (await api("GET", `/sessions/${id}/messages`)).json.messages;
		expect(msgs.map((m: any) => [m.seq, m.role])).toEqual([[0, "user"], [1, "assistant"]]);
		const fin = lastRunFinished(app, id);
		expect(fin.status).toBe("aborted");
		expect(fin.cause).toBe("user");
		expect(fin.recalledPrompt).toBeUndefined();
	});

	test("does NOT recall prompt when assistant has already started a tool call", async () => {
		const { app, api, upstream } = await setup();
		const id = (await api("POST", "/sessions", {})).json.id as string;

		upstream.setMode("tool-hang");
		await api("POST", `/sessions/${id}/messages`, { text: "run tool" });
		for (let i = 0; i < 100; i++) {
			if ((await api("GET", `/sessions/${id}/status`)).json.pendingToolCalls.length > 0) break;
			await Bun.sleep(20);
		}

		await api("POST", `/sessions/${id}/abort`);
		await untilIdle(api, id);

		const msgs = (await api("GET", `/sessions/${id}/messages`)).json.messages;
		expect(msgs.length).toBeGreaterThanOrEqual(2);
		expect(msgs[0].role).toBe("user");
		const fin = lastRunFinished(app, id);
		expect(fin.recalledPrompt).toBeUndefined();
	});

	test("does NOT recall peer, schedule, or goal runs on abort", async () => {
		const { app, api, upstream } = await setup();
		for (const origin of ["peer", "schedule", "goal"] as const) {
			const id = (await api("POST", "/sessions", {})).json.id as string;
			upstream.setMode("silent-hang");
			const started = upstream.waitForRequest();
			await app.sessions.send(id, { text: `auto ${origin}`, origin });
			await started;
			await Bun.sleep(30);

			await api("POST", `/sessions/${id}/abort`);
			await untilIdle(api, id);

			const msgs = (await api("GET", `/sessions/${id}/messages`)).json.messages;
			expect(msgs.length).toBeGreaterThanOrEqual(1);
			expect(msgs[0].role).toBe("user");
			const fin = lastRunFinished(app, id);
			expect(fin.cause).toBe("user");
			expect(fin.recalledPrompt).toBeUndefined();
		}
	});

	test("recalling prompt coexists cleanly with queued steer/follow_up drops", async () => {
		const { app, api, upstream } = await setup();
		const id = (await api("POST", "/sessions", {})).json.id as string;

		upstream.setMode("silent-hang");
		const started = upstream.waitForRequest();
		await api("POST", `/sessions/${id}/messages`, { text: "first prompt" });
		await started;
		await Bun.sleep(30);
		expect((await api("POST", `/sessions/${id}/messages`, { text: "queued steer", mode: "steer" })).status).toBe(202);
		expect((await api("POST", `/sessions/${id}/messages`, { text: "queued follow", mode: "follow_up" })).status).toBe(202);

		await api("POST", `/sessions/${id}/abort`);
		await untilIdle(api, id);

		expect((await api("GET", `/sessions/${id}/messages`)).json.messages).toEqual([]);
		const events = app.bus.history({ sessionId: id, after: 0, limit: 200 });
		const dequeued = events.filter((e) => e.type === "message_dequeued").map((e) => e.data);
		expect(dequeued).toEqual([
			{ mode: "steer", text: "queued steer", reason: "stopped" },
			{ mode: "follow_up", text: "queued follow", reason: "stopped" },
		]);
		expect(lastRunFinished(app, id).recalledPrompt).toEqual({ text: "first prompt", fromSeq: 0 });
	});

	test("recalled clientRequestId is evicted from dedup cache so resending starts a real run", async () => {
		const { app, api, upstream } = await setup();
		const id = (await api("POST", "/sessions", {})).json.id as string;

		upstream.setMode("silent-hang");
		const firstStarted = upstream.waitForRequest();
		const reqId = "req-recall-dedup-1";
		expect((await api("POST", `/sessions/${id}/messages`, { text: "retry me", clientRequestId: reqId })).status).toBe(202);
		await firstStarted;
		await Bun.sleep(30);

		await api("POST", `/sessions/${id}/abort`);
		await untilIdle(api, id);
		expect(lastRunFinished(app, id).recalledPrompt).toEqual({ text: "retry me", fromSeq: 0 });

		// Re-sending with the EXACT same clientRequestId must NOT be swallowed by the 5-minute dedup cache.
		upstream.setMode("ok");
		expect((await api("POST", `/sessions/${id}/messages`, { text: "retry me", clientRequestId: reqId })).status).toBe(202);
		await untilIdle(api, id);

		const msgs = (await api("GET", `/sessions/${id}/messages`)).json.messages;
		expect(msgs.length).toBe(2);
		expect(msgs[0].role).toBe("user");
		expect(msgs[1].role).toBe("assistant");
	});

	test("abort-recall calls describer.abort(id) and tolerates cloned user message objects in memory", async () => {
		const { app, api, upstream } = await setup();
		const id = (await api("POST", "/sessions", {})).json.id as string;

		const abortedIds: string[] = [];
		const describer = (app.sessions as any).describer;
		const origAbort = describer.abort.bind(describer);
		describer.abort = (sid: string) => {
			abortedIds.push(sid);
			return origAbort(sid);
		};

		try {
			upstream.setMode("silent-hang");
			const started = upstream.waitForRequest();
			await api("POST", `/sessions/${id}/messages`, { text: "cloned prompt" });
			await started;
			await Bun.sleep(30);

			// Simulate compaction-retry replacing live.agent.state.messages with deserialized clones (different object refs).
			const live = (app.sessions as any).live.get(id);
			live.agent.state.messages = live.agent.state.messages.map((m: unknown) => structuredClone(m));

			await api("POST", `/sessions/${id}/abort`);
			await untilIdle(api, id);

			expect(lastRunFinished(app, id).recalledPrompt).toEqual({ text: "cloned prompt", fromSeq: 0 });
			expect(abortedIds).toContain(id);
			expect((await api("GET", `/sessions/${id}/messages`)).json.messages).toEqual([]);
		} finally {
			describer.abort = origAbort;
		}
	});

	test("cancelling a queued steer/follow_up message via cancelQueued or abort releases its clientRequestId dedup key", async () => {
		const { app, api, upstream } = await setup();
		const id = (await api("POST", "/sessions", {})).json.id as string;

		// 1. Cancel via cancelQueued
		upstream.setMode("text-hang");
		const firstStarted = upstream.waitForRequest();
		expect((await api("POST", `/sessions/${id}/messages`, { text: "run 1" })).status).toBe(202);
		await firstStarted;
		await Bun.sleep(30);

		const reqCancel = "req-queued-cancel-1";
		expect(
			(await api("POST", `/sessions/${id}/messages`, { text: "queued msg", mode: "follow_up", clientRequestId: reqCancel })).status,
		).toBe(202);
		expect(app.sessions.cancelQueued(id, "follow_up", "queued msg")).toBe(true);

		// Stop run 1 so session goes idle
		await api("POST", `/sessions/${id}/abort`);
		await untilIdle(api, id);

		// Re-sending with the same clientRequestId must actually run (NOT be swallowed as 202 dedup)
		upstream.setMode("ok");
		expect(
			(await api("POST", `/sessions/${id}/messages`, { text: "queued msg", clientRequestId: reqCancel })).status,
		).toBe(202);
		await untilIdle(api, id);
		const afterCancelRetry = (await api("GET", `/sessions/${id}/messages`)).json.messages;
		expect(afterCancelRetry.some((m: any) => m.role === "user" && JSON.stringify(m.message?.content ?? "").includes("queued msg"))).toBe(true);

		// 2. Drop via abort (dropQueued)
		upstream.setMode("text-hang");
		const secondStarted = upstream.waitForRequest();
		expect((await api("POST", `/sessions/${id}/messages`, { text: "run 2" })).status).toBe(202);
		await secondStarted;
		await Bun.sleep(30);

		const reqDrop = "req-queued-drop-1";
		expect(
			(await api("POST", `/sessions/${id}/messages`, { text: "dropped steer", mode: "steer", clientRequestId: reqDrop })).status,
		).toBe(202);
		// Abort drops queued steer and must release reqDrop
		await api("POST", `/sessions/${id}/abort`);
		await untilIdle(api, id);

		upstream.setMode("ok");
		expect(
			(await api("POST", `/sessions/${id}/messages`, { text: "dropped steer", clientRequestId: reqDrop })).status,
		).toBe(202);
		await untilIdle(api, id);
		const afterDropRetry = (await api("GET", `/sessions/${id}/messages`)).json.messages;
		expect(afterDropRetry.some((m: any) => m.role === "user" && JSON.stringify(m.message?.content ?? "").includes("dropped steer"))).toBe(true);
	});
});
