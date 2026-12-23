import { afterEach, describe, expect, test } from "bun:test";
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
	return { app, api, upstream };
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
		const live = (app.sessions as any).live.get(id);
		live.agent.abort(); // simulate provider cancellation; don't set SessionManager's user stop cause
		await untilIdle(api, id);
		expect(lastRunFinished(app, id)).toMatchObject({ status: "error" });
		const messages = (await api("GET", path + "/messages")).json.messages;
		expect(messages.at(-1)?.message).toMatchObject({ role: "assistant", stopReason: "error" });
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
