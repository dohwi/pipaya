import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp, type App } from "../src/app.ts";
import { prepareFrom } from "../src/compaction-ahead.ts";
import { SUMMARY_PREFIX } from "../src/compaction.ts";
import type { Config } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { SessionStore } from "../src/store.ts";
import { ECHO_MODEL, echoProviderBody, startEchoUpstream, type EchoUpstream } from "./support/openai-upstream.ts";

let app: App;
let dir: string;
let ws: string;
let upstream: EchoUpstream;

const WINDOW = 272_000;
const BIG = { ...ECHO_MODEL, id: "echo-big", name: "Echo big", contextWindow: WINDOW, maxTokens: 4096 };
const LIGHT = { ...BIG, id: "echo-light", name: "Echo light" };
/** Test hooks of the fake provider: what a summary request waits for and answers with. */
let gate: Promise<void> | undefined;
let answer: ((body: any) => Response | undefined) | undefined;
const isSummary = (body: any) => JSON.stringify(body?.messages?.at(-1) ?? "").includes("Write the summary now.");

/** Unlike the shared fixture's fixed numbers, reports the size of the request as usage, as a real provider does. */
async function reply(body: any): Promise<Response> {
	if (isSummary(body)) {
		await gate;
		const own = answer?.(body);
		if (own) return own;
	}
	const input = Math.ceil(JSON.stringify(body.messages).length / 4);
	const base = { id: "c", object: "chat.completion.chunk", created: 1, model: body.model };
	if (!isSummary(body) && input > WINDOW) {
		return Response.json({ error: { message: `This model's maximum context length is ${WINDOW} tokens. However, your messages resulted in ${input} tokens.`, code: "context_length_exceeded" } }, { status: 400 });
	}
	const frames = [
		{ ...base, choices: [{ index: 0, delta: { role: "assistant", content: isSummary(body) ? "SUMMARY" : "ok" }, finish_reason: null }] },
		{ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: input, completion_tokens: 1, total_tokens: input + 1 } },
	];
	return new Response(`${frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join("")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
}

const put = async (url: string, payload: unknown) => {
	const r = await app.server.inject({ method: "PUT", url, headers: { authorization: "Bearer test-token", "content-type": "application/json" }, payload: JSON.stringify(payload) });
	expect(r.statusCode).toBe(200);
};

beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), "pipaya-compaction-ahead-"));
	ws = join(dir, "ws");
	mkdirSync(ws, { recursive: true });
	upstream = startEchoUpstream(reply);
	const cfg: Config = { host: "127.0.0.1", port: 0, dataDir: dir, dbPath: ":memory:", token: "test-token", workspaceRoot: ws, logLevel: "silent" };
	app = await buildApp(cfg, { strictResponses: true });
	await put("/configuration/providers/echo", { ...echoProviderBody(upstream.baseUrl), models: [BIG, LIGHT] });
	await put("/configuration/defaults", { provider: "echo", model: BIG.id });
});
afterAll(async () => {
	await app.close();
	upstream.stop();
	rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => put("/compaction", { auto: true, model: null, thresholdPercent: 80, prepareAhead: false }));

const chars = (tokens: number, letter = "x") => letter.repeat(tokens * 4);
const say = async (id: string, text: string) => { await app.sessions.send(id, { text }); await app.sessions.idle(); };
const events = (id: string, type: string) => app.bus.history({ sessionId: id, after: 0, limit: 500 }).filter((e) => e.type === type);
/** A session whose stored history is about `tokens` long, in small enough exchanges to cut between. */
async function sessionWith(tokens: number): Promise<string> {
	const { id } = await app.sessions.create({ cwd: ws });
	for (let i = 0; i < 4; i++) await say(id, chars(tokens / 4, "h"));
	expect(events(id, "compaction_started")).toHaveLength(0);
	return id;
}
const requestsAfter = (n: number) => upstream.requests.slice(n).map((r) => ({ summary: isSummary(r.body), tokens: Math.ceil(JSON.stringify(r.body.messages).length / 4) }));

describe("the incoming message counts toward the threshold", () => {
	test("200K of history plus a 400,000-character message compacts before the request goes out", async () => {
		const id = await sessionWith(200_000);
		const before = upstream.requests.length;
		const shown = app.sessions.contextUsage(id)!.tokens!;
		expect(shown).toBeLessThan(WINDOW * 0.8);
		await say(id, chars(100_000));
		const sent = requestsAfter(before);
		expect(sent.map((r) => r.summary)).toEqual([true, false]);
		expect(sent[1]!.tokens).toBeLessThan(WINDOW * 0.8);
		// The size shown to clients is still the stored history, without the message that was on its way.
		expect((events(id, "compaction_finished")[0]!.data as any).tokensBefore).toBe(shown);
		expect((events(id, "run_finished").at(-1)!.data as any).status).toBe("ok");
	});

	test("a message that stays under the threshold does not compact", async () => {
		const id = await sessionWith(100_000);
		await say(id, chars(50_000));
		expect(events(id, "compaction_started")).toHaveLength(0);
	});

	test("a deferred batch counts every message it sends", async () => {
		const id = await sessionWith(150_000);
		const live = (app.sessions as any).live.get(id);
		const before = upstream.requests.length;
		// Held behind a queued command in real use; each one alone stays under the threshold.
		const item = (letter: string) => ({ kind: "message", text: letter, origin: "user", message: { role: "user", content: [{ type: "text", text: chars(40_000, letter) }], timestamp: Date.now() } });
		live.deferred = [item("p"), item("q")];
		await (app.sessions as any).drainDeferred(id, live, "ok");
		await app.sessions.idle();
		expect(requestsAfter(before).map((r) => r.summary)).toEqual([true, false, false]);
	});

	test("a deferred batch counts no message twice", async () => {
		const id = await sessionWith(120_000);
		const live = (app.sessions as any).live.get(id);
		const item = (letter: string) => ({ kind: "message", text: letter, origin: "user", message: { role: "user", content: [{ type: "text", text: chars(30_000, letter) }], timestamp: Date.now() } });
		live.deferred = [item("p"), item("q")]; // 120K + 60K stays under 217.6K; counted twice it would not
		await (app.sessions as any).drainDeferred(id, live, "ok");
		await app.sessions.idle();
		expect(events(id, "compaction_started")).toHaveLength(0);
	});

	test("a message larger than the window compacts nothing up front and keeps the provider's error", async () => {
		const id = await sessionWith(100_000);
		const before = upstream.requests.length;
		await say(id, chars(WINDOW + 10_000));
		const sent = requestsAfter(before);
		// Refused, then the one overflow recovery, then refused again: the path from before this check existed.
		expect(sent.map((r) => r.summary)).toEqual([false, true, false]);
		expect(events(id, "run_finished").at(-1)!.data).toMatchObject({ status: "error" });
		expect((events(id, "run_finished").at(-1)!.data as any).error).toContain("maximum context length");
	});
});

const settings = (patch: object = {}) => put("/compaction", { auto: true, model: null, thresholdPercent: 80, prepareAhead: true, ...patch });
const summaries = (from = 0) => upstream.requests.slice(from).filter((r) => isSummary(r.body));
const until = async (what: () => unknown) => {
	for (let i = 0; i < 500; i++) { if (what()) return; await Bun.sleep(5); }
	throw new Error("timed out");
};
const inner = () => app.sessions as any;
const store = () => inner().store as SessionStore;
const job = (id: string) => inner().ahead.jobs.get(id);
const total = (id: string) => store().usage(id).totalTokens;
const compactions = (id: string) => store().database.query("SELECT upto_seq, summary, tokens_before, usage, created_at FROM session_compactions WHERE session_id = ? ORDER BY id").all(id) as { upto_seq: number; summary: string; usage: string | null; created_at: number }[];
const mainTokens = (id: string) => store().messages(id).reduce((n, m) => n + ((m.message as any).usage?.totalTokens ?? 0), 0);
/** Sends without waiting for a preparation, which `idle()` would. */
const sayOnly = async (id: string, text: string) => { await app.sessions.send(id, { text }); await until(() => !app.sessions.isRunning(id)); };
function hold(): () => void {
	const { promise, resolve } = Promise.withResolvers<void>();
	gate = promise;
	return () => { gate = undefined; resolve(); };
}
/** Close to the 217,600 threshold (preparation starts at 184,960), with the summary written or, when held, under way. */
async function nearThreshold(model = BIG.id): Promise<string> {
	const { id } = await app.sessions.create({ cwd: ws, provider: "echo", model });
	for (let i = 0; i < 4; i++) await sayOnly(id, chars(48_000, "h"));
	if (gate) await until(() => job(id));
	else await app.sessions.idle();
	return id;
}

describe("a summary prepared ahead", () => {
	let release = () => {};
	beforeEach(() => settings());
	afterEach(async () => {
		release();
		release = () => {};
		gate = answer = undefined;
		await app.sessions.idle();
	});

	test("starts a fixed distance below the threshold", () => {
		expect(prepareFrom(217_600)).toBe(184_960);
		expect(prepareFrom(900_000)).toBe(860_000);
	});

	test("is written in the background, shows nothing, blocks nothing, and is used at the threshold", async () => {
		release = hold();
		const before = upstream.requests.length;
		const id = await nearThreshold();
		await until(() => summaries(before).length === 1);
		expect(inner().live.get(id).compacting).toBeUndefined();
		expect(app.sessions.activity().some((a) => a.sessionId === id)).toBe(false);
		await sayOnly(id, "a prompt while it is being written");
		expect(events(id, "run_finished").at(-1)!.data).toMatchObject({ status: "ok" });
		expect(app.bus.history({ sessionId: id, after: 0, limit: 500 }).some((e) => e.type.startsWith("compaction"))).toBe(false);
		release();
		await app.sessions.idle();

		// Messages were added after it was prepared: it is still used, and nothing else is asked of the model.
		const spent = total(id), sent = upstream.requests.length;
		await say(id, chars(30_000));
		expect(requestsAfter(sent).map((r) => r.summary)).toEqual([false]);
		expect(requestsAfter(sent)[0]!.tokens).toBeLessThan(217_600);
		expect(JSON.stringify(upstream.requests.at(-1)!.body.messages)).toContain(`${SUMMARY_PREFIX.trim()}\\n\\nSUMMARY`);
		expect(JSON.stringify(upstream.requests.at(-1)!.body.messages)).toContain("a prompt while it is being written");
		expect(events(id, "compaction_started").map((e) => e.data)).toEqual([{ reason: "threshold" }]);
		expect(events(id, "compaction_finished")).toHaveLength(1);
		// Counted when it was written, not again when it was applied.
		expect((events(id, "compaction_finished")[0]!.data as any).usage.totalTokens).toBe(spent);
		expect(compactions(id).map((c) => [c.upto_seq >= 0, c.usage !== null])).toEqual([[false, true], [true, false]]);
		expect(total(id)).toBe(mainTokens(id) + JSON.parse(compactions(id)[0]!.usage!).totalTokens);
	});

	test("one still being written is waited for instead of starting a second", async () => {
		release = hold();
		const before = upstream.requests.length;
		const id = await nearThreshold();
		await until(() => summaries(before).length === 1);
		await app.sessions.send(id, { text: chars(40_000) });
		await until(() => events(id, "compaction_started").length === 1);
		await Bun.sleep(20);
		expect(events(id, "compaction_finished")).toHaveLength(0);
		release();
		await app.sessions.idle();
		expect(summaries(before)).toHaveLength(1);
		expect(events(id, "compaction_finished")).toHaveLength(1);
		expect(events(id, "run_finished").at(-1)!.data).toMatchObject({ status: "ok" });
	});

	test("it is also used between the turns of a run", async () => {
		const id = await nearThreshold();
		const before = upstream.requests.length;
		const live = inner().live.get(id);
		const extra = { role: "user", content: chars(40_000), timestamp: Date.now() } as any;
		store().appendMessage(id, live.nextSeq++, extra);
		live.agent.state.messages = [...live.agent.state.messages, extra];
		const out = await inner().compactMidRun(id, []);
		expect(JSON.stringify(out.context.messages)).toContain("SUMMARY");
		expect(summaries(before)).toHaveLength(0);
	});

	test("stopping the chat while it waits cancels the summary and compacts nothing", async () => {
		release = hold();
		const id = await nearThreshold();
		await app.sessions.send(id, { text: chars(40_000) });
		await until(() => events(id, "compaction_started").length === 1);
		await app.sessions.abortAndWait(id);
		await until(() => events(id, "compaction_failed").length === 1);
		expect(events(id, "compaction_failed")[0]!.data).toMatchObject({ aborted: true });
		expect(job(id)).toBeUndefined();
		release();
		await app.sessions.idle();
		expect(store().latestCompaction(id)).toBeUndefined();
	});

	test("is discarded when it would not bring the context below the threshold", async () => {
		const id = await nearThreshold();
		const before = upstream.requests.length;
		// Too much was added after the part it covers.
		await say(id, chars(20_000));
		const live = inner().live.get(id);
		for (let i = 0; i < 4; i++) {
			const m = { role: "user", content: chars(50_000, "n"), timestamp: Date.now() } as any;
			store().appendMessage(id, live.nextSeq++, m);
			live.agent.state.messages = [...live.agent.state.messages, m];
		}
		await app.sessions.compact(id, undefined, "threshold");
		expect(summaries(before)).toHaveLength(1);
		expect(store().latestCompaction(id)!.uptoSeq).toBeGreaterThan(8);
	});

	test("one that cannot free enough is not waited for", async () => {
		release = hold();
		const id = await nearThreshold();
		const { signal } = job(id).controller;
		const taken = inner().ahead.take(id, { tokens: 200_000, incoming: 217_600, signal: new AbortController().signal });
		expect(await Promise.race([taken, Bun.sleep(1000).then(() => "waited")])).toBeUndefined();
		expect(signal.aborted).toBe(true);
	});

	test("a failed one stays remembered after a compaction asked for it", async () => {
		const warn = spyOn(console, "warn").mockImplementation(() => {});
		try {
			answer = () => Response.json({ error: { message: "invalid api key", code: "invalid_api_key" } }, { status: 401 });
			const id = await nearThreshold();
			await expect(app.sessions.compact(id)).rejects.toThrow();
			const before = upstream.requests.length;
			await say(id, "more");
			expect(summaries(before)).toHaveLength(0);
		} finally { warn.mockRestore(); }
	});

	test("a changed message inside the summarized part discards it", async () => {
		const id = await nearThreshold();
		const before = upstream.requests.length;
		store().replaceMessage(id, 0, { role: "user", content: chars(48_000, "z"), timestamp: 1 } as any);
		await say(id, chars(40_000));
		expect(summaries(before)).toHaveLength(1);
		expect(events(id, "compaction_finished")).toHaveLength(1);
	});

	test("a rewind into the summarized part discards it", async () => {
		const id = await nearThreshold();
		const { uptoSeq } = job(id);
		await app.sessions.rewind(id, { turnSeq: 2, mode: "files_and_chat" });
		expect(uptoSeq).toBeGreaterThanOrEqual(2);
		expect(job(id)).toBeUndefined();
	});

	test("model, setting, close and delete all stop one that is being written", async () => {
		for (const change of [
			(id: string) => void app.sessions.update(id, { provider: "echo", model: LIGHT.id }),
			() => settings({ keepRecentTokens: 30_000 }),
			() => settings({ keepRecentTokens: 20_000, model: { provider: "echo", model: LIGHT.id } }),
			() => settings({ prepareAhead: false }),
			(id: string) => void app.sessions.update(id, { closed: true }),
			(id: string) => app.sessions.delete(id),
		]) {
			await settings({ keepRecentTokens: 20_000 });
			release = hold();
			const id = await nearThreshold();
			const { signal } = job(id).controller;
			await change(id);
			expect(signal.aborted).toBe(true);
			expect(job(id)).toBeUndefined();
			await app.sessions.idle(); // ends although the provider never answered
			release();
		}
	}, 20_000);

	test("an unrelated settings change keeps it", async () => {
		const id = await nearThreshold();
		app.bus.publish(null, "configuration_updated", { scope: "retention" });
		expect(job(id)).toBeDefined();
	});

	test("a failure is only logged and not tried again; the compaction itself still works", async () => {
		const warn = spyOn(console, "warn").mockImplementation(() => {});
		try {
			answer = () => Response.json({ error: { message: "invalid api key", code: "invalid_api_key" } }, { status: 401 });
			const before = upstream.requests.length;
			const id = await nearThreshold();
			for (let i = 0; i < 3; i++) await say(id, "more");
			expect(summaries(before)).toHaveLength(1);
			expect(warn.mock.calls.filter((c) => String(c[0]).includes("could not prepare a summary ahead"))).toHaveLength(1);
			expect(app.bus.history({ sessionId: id, after: 0, limit: 500 }).some((e) => e.type.startsWith("compaction"))).toBe(false);
			answer = undefined;
			await say(id, chars(40_000));
			expect(events(id, "compaction_finished")).toHaveLength(1);
		} finally { warn.mockRestore(); }
	});

	test("the tokens of an unused or failed summary count once", async () => {
		const id = await nearThreshold();
		const [row] = compactions(id);
		const spent = JSON.parse(row!.usage!).totalTokens;
		expect(spent).toBeGreaterThan(1000);
		expect(total(id)).toBe(mainTokens(id) + spent);
		app.sessions.update(id, { provider: "echo", model: LIGHT.id }); // never used
		expect(total(id)).toBe(mainTokens(id) + spent);
		expect(app.sessions.detailMetrics(app.sessions.get(id)).usage.totalTokens).toBe(total(id));

		const warn = spyOn(console, "warn").mockImplementation(() => {});
		try {
			answer = (body) => new Response(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: body.model, choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: "stop" }], usage: { prompt_tokens: 700, completion_tokens: 0, total_tokens: 700 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
			const failed = await nearThreshold();
			const calls = compactions(failed).map((c) => JSON.parse(c.usage!).totalTokens);
			expect(calls).toHaveLength(1);
			expect(calls[0] % 700).toBe(0);
			expect(calls[0]).toBeGreaterThan(0);
			expect(total(failed)).toBe(mainTokens(failed) + calls[0]);
		} finally { warn.mockRestore(); }
	}, 20_000);

	test("the session budget stops it before it is sent, and what it spends counts toward the budget", async () => {
		await settings({ prepareAhead: false });
		const id = await nearThreshold();
		await settings();
		const before = upstream.requests.length;
		const consider = () => { inner().ahead.consider(id, () => inner().effectiveContextUsage(id)); };
		app.sessions.update(id, { tokenBudget: 1 });
		consider();
		await app.sessions.idle();
		// Used up between the start and the request.
		app.sessions.update(id, { tokenBudget: null });
		consider();
		expect(job(id)).toBeDefined();
		app.sessions.update(id, { tokenBudget: 1 });
		await app.sessions.idle();
		expect(job(id)).toBeUndefined();
		expect(upstream.requests.length).toBe(before);
		app.sessions.update(id, { tokenBudget: total(id) + 1000 });
		consider();
		await app.sessions.idle();
		expect(events(id, "session_budget").at(-1)!.data).toMatchObject({ paused: true });
		await expect(app.sessions.send(id, { text: "no" })).rejects.toThrow("budget");
	});

	test("nothing is prepared for a CLI chat, when switched off, or while an extension listens to session_before_compact", async () => {
		const before = upstream.requests.length;
		await settings({ prepareAhead: false });
		await nearThreshold();
		await settings({ auto: false });
		await nearThreshold();
		await settings();
		const ext = inner().ext;
		const has = spyOn(ext, "has").mockImplementation((e: any) => e === "session_before_compact");
		try { await nearThreshold(); } finally { has.mockRestore(); }
		expect(summaries(before)).toHaveLength(0);
		const id = await nearThreshold();
		inner().ahead.cancel(id);
		const get = spyOn(inner().ahead.deps.store, "get").mockImplementation(() => ({ id, provider: "acp", model: "claude/default", closed: false }) as any);
		try { inner().ahead.consider(id, () => ({ tokens: 200_000, contextWindow: WINDOW })); } finally { get.mockRestore(); }
		expect(job(id)).toBeUndefined();
	});

	test("an extension that starts listening later still sees the compaction before it starts", async () => {
		const id = await nearThreshold();
		const before = upstream.requests.length;
		const ext = inner().ext;
		const has = spyOn(ext, "has").mockImplementation((e: any) => e === "session_before_compact");
		const emit = spyOn(ext, "emit").mockImplementation(async (_e: any, _p: any, _id: any, on: any) => { on?.({ summary: "FROM EXTENSION" }); });
		try { await app.sessions.compact(id); } finally { has.mockRestore(); emit.mockRestore(); }
		expect(store().latestCompaction(id)!.summary).toContain("FROM EXTENSION");
		expect(summaries(before)).toHaveLength(0);
	});

	test("/compact with instructions writes its own; a plain /compact may use it", async () => {
		const withText = await nearThreshold();
		const plain = await nearThreshold();
		const before = upstream.requests.length;
		await app.sessions.compact(plain);
		expect(summaries(before)).toHaveLength(0);
		await app.sessions.compact(withText, "keep the names");
		expect(summaries(before)).toHaveLength(1);
		expect(JSON.stringify(summaries(before)[0]!.body)).toContain("keep the names");
	});

	test("a connection that takes one request at a time is left to the chat", async () => {
		await put("/configuration/providers/solo", { ...echoProviderBody(upstream.baseUrl), maxConcurrent: 1, models: [BIG] });
		const before = upstream.requests.length;
		const { id } = await app.sessions.create({ cwd: ws, provider: "solo", model: BIG.id });
		for (let i = 0; i < 4; i++) await say(id, chars(48_000, "h"));
		expect(summaries(before)).toHaveLength(0);
	});

	test("one that waits for a free slot is not waited for: the chat's own request goes first", async () => {
		await put("/configuration/providers/duo", { ...echoProviderBody(upstream.baseUrl), maxConcurrent: 2, models: [BIG] });
		const { id } = await app.sessions.create({ cwd: ws, provider: "duo", model: BIG.id });
		for (let i = 0; i < 3; i++) await say(id, chars(48_000, "h"));
		// Two other chats hold both slots when the preparation starts.
		release = hold();
		const slow = { messages: [{ role: "user" as const, content: "Write the summary now.", timestamp: 1 }] };
		const { models } = inner().registry;
		const others = [1, 2].map(() => models.completeSimple(models.getModel("duo", BIG.id), slow, {}));
		inner().ahead.consider(id, () => ({ tokens: 200_000, contextWindow: WINDOW }));
		await until(() => job(id)?.queued);
		const compact = app.sessions.compact(id);
		await until(() => !job(id));
		release();
		await Promise.all([compact, ...others]);
		expect(compactions(id)).toHaveLength(1);
		expect(compactions(id)[0]!.usage).not.toBeNull();
	});

	test("the setting is on by default, saved, kept when left out, and checked", async () => {
		const get = async () => (await app.server.inject({ method: "GET", url: "/compaction", headers: { authorization: "Bearer test-token" } })).json();
		expect((await get()).defaults.prepareAhead).toBe(true);
		await settings({ prepareAhead: false });
		await put("/compaction", { auto: true, model: null });
		expect((await get()).settings.prepareAhead).toBe(false);
		const bad = await app.server.inject({ method: "PUT", url: "/compaction", headers: { authorization: "Bearer test-token" }, payload: { auto: true, model: null, prepareAhead: "yes" } });
		expect(bad.statusCode).toBe(400);
	});

	test("server shutdown ends one that is being written", async () => {
		const own = mkdtempSync(join(tmpdir(), "pipaya-ahead-stop-"));
		const main = app;
		try {
			app = await buildApp({ host: "127.0.0.1", port: 0, dataDir: own, dbPath: ":memory:", token: "test-token", workspaceRoot: ws, logLevel: "silent" });
			await put("/configuration/providers/echo", { ...echoProviderBody(upstream.baseUrl), models: [BIG] });
			await settings();
			release = hold();
			const id = await nearThreshold();
			const { signal } = job(id).controller;
			const ahead = inner().ahead;
			await app.close();
			expect(signal.aborted).toBe(true);
			expect(ahead.pendingJobs()).toHaveLength(0);
		} finally {
			app = main;
			rmSync(own, { recursive: true, force: true });
		}
	});
});

describe("usage-only compaction rows", () => {
	const usage = (n: number) => ({ input: n, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: n, cost: 0 });
	const record = (id: string) => ({ id, name: id, title: id, cwd: "/", purpose: "", provider: "p", model: "m", thinkingLevel: "off", systemPrompt: "", tools: [], parentId: null, createdAt: 1, updatedAt: 1 }) as any;
	const fill = (s: SessionStore, id: string) => {
		s.create(record(id));
		for (let i = 0; i < 6; i++) s.appendMessage(id, i, { role: i % 2 ? "assistant" : "user", content: [{ type: "text", text: `m${i}` }], timestamp: 1 } as any);
	};
	const view = (s: SessionStore, id: string) => JSON.stringify([s.latestCompaction(id), s.projection(id), s.contextHistory(id, "/", true)]);

	test("change neither the active summary nor the revision, with or without an earlier compaction", () => {
		const s = new SessionStore(openDb(":memory:"));
		fill(s, "a");
		for (const start of [() => {}, () => s.addCompaction("a", { uptoSeq: 1, summary: "first", tokensBefore: 9, usage: usage(5) })]) {
			start();
			const seen = view(s, "a"), revision = s.historyRevision("a"), before = s.usage("a").totalTokens;
			s.addCompactionUsage("a", usage(100));
			s.addCompactionUsage("a", usage(20));
			expect(view(s, "a")).toBe(seen);
			expect(s.historyRevision("a")).toBe(revision);
			expect(s.usage("a").totalTokens).toBe(before + 120);
			expect(s.detailMetrics("a").usage.totalTokens).toBe(before + 120);
		}
		expect(s.latestCompaction("a")!.summary).toBe("first");
		// An older server takes the newest row as it is: the same compaction.
		expect(s.database.query("SELECT upto_seq, summary, tokens_before FROM session_compactions ORDER BY id DESC LIMIT 1").get()).toEqual({ upto_seq: 1, summary: "first", tokens_before: 9 });
	});

	test("a rewind removes the repeated row with its compaction, and a fork keeps the summary", () => {
		const s = new SessionStore(openDb(":memory:"));
		fill(s, "a");
		s.addCompaction("a", { uptoSeq: 1, summary: "first", tokensBefore: 9, usage: null });
		s.addCompaction("a", { uptoSeq: 3, summary: "second", tokensBefore: 9, usage: null });
		s.addCompactionUsage("a", usage(100));
		s.create(record("b"));
		s.copyMessages("a", "b");
		expect(s.projection("b").summary).toBe("second");
		s.create(record("c"));
		s.copyMessages("a", "c", 2);
		expect(s.projection("c").summary).toBe("first");
		s.truncateFrom("a", 2);
		expect(s.latestCompaction("a")!.summary).toBe("first");
	});

	test("survive a restart, and are ignored for a deleted session", () => {
		const own = mkdtempSync(join(tmpdir(), "pipaya-usage-row-"));
		try {
			const db = openDb(join(own, "db.sqlite"));
			const s = new SessionStore(db);
			fill(s, "a");
			s.addCompactionUsage("a", usage(100));
			s.addCompactionUsage("gone", usage(100));
			db.close();
			const again = openDb(join(own, "db.sqlite"));
			const reopened = new SessionStore(again);
			expect(reopened.usage("a").totalTokens).toBe(100);
			expect(reopened.latestCompaction("a")).toBeUndefined();
			expect(reopened.projection("a").messages).toHaveLength(6);
			again.close();
		} finally { rmSync(own, { recursive: true, force: true }); }
	});
});

describe("a run stopped before its first request", () => {
	let release = () => {};
	afterEach(async () => {
		release();
		release = () => {};
		await app.sessions.idle();
	});
	const chats = (from: number) => upstream.requests.slice(from).filter((r) => !isSummary(r.body));
	const texts = (id: string) => store().messages(id).map(({ message: m }: any) => [m.role, m.stopReason, typeof m.content === "string" ? m.content[0] : m.content[0]?.text?.[0]]);
	/** The message once, then the reply that never came: what a stop during the first request leaves. */
	const left = (id: string, stopReason = "aborted") => {
		expect(texts(id).filter((m) => m[2] === "q")).toEqual([["user", undefined, "q"]]);
		expect(texts(id).at(-2)).toEqual(["user", undefined, "q"]);
		expect(texts(id).at(-1)!.slice(0, 2)).toEqual(["assistant", stopReason]);
	};
	/** A prompt whose compaction is being written. */
	async function waiting(origin?: string): Promise<{ id: string; before: number }> {
		const id = await sessionWith(200_000);
		release = hold();
		const before = upstream.requests.length;
		await app.sessions.send(id, { text: chars(40_000, "q"), ...(origin ? { origin } : {}) } as any);
		await until(() => summaries(before).length === 1);
		return { id, before };
	}
	/** Like `before_agent_start` of an extension: runs `during` while the run waits for the hook. */
	function hook(during: () => unknown) {
		const ext = inner().ext;
		const has = spyOn(ext, "has").mockImplementation((e: any) => e === "before_agent_start");
		const emit = spyOn(ext, "emit").mockImplementation(async (e: any) => { if (e === "before_agent_start") await during(); });
		return () => { has.mockRestore(); emit.mockRestore(); };
	}

	test("closing the session", async () => {
		const { id, before } = await waiting();
		app.sessions.update(id, { closed: true });
		await app.sessions.idle();
		expect(chats(before)).toHaveLength(0);
		left(id);
		expect(events(id, "run_finished").at(-1)!.data).toMatchObject({ status: "aborted", cause: "close" });
	});

	test("a peer's prompt, which is not recalled", async () => {
		const { id, before } = await waiting("peer");
		app.sessions.abort(id);
		await app.sessions.idle();
		expect(chats(before)).toHaveLength(0);
		left(id);
		expect(events(id, "run_finished").at(-1)!.data).toMatchObject({ status: "aborted", cause: "user" });
	});

	test("a person's prompt goes back to the composer", async () => {
		const { id, before } = await waiting();
		app.sessions.abort(id);
		await app.sessions.idle();
		expect(chats(before)).toHaveLength(0);
		expect(texts(id).some((m) => m[2] === "q")).toBe(false);
		expect((events(id, "run_finished").at(-1)!.data as any).recalledPrompt.text[0]).toBe("q");
	});

	test("a deferred prompt that follows another run", async () => {
		const id = await sessionWith(200_000);
		release = hold();
		const before = upstream.requests.length;
		await app.sessions.send(id, { text: "first" });
		inner().live.get(id).deferred = [{ kind: "message", text: "q", origin: "user", message: { role: "user", content: [{ type: "text", text: chars(40_000, "q") }], timestamp: Date.now() } }];
		await until(() => summaries(before).length === 1);
		app.sessions.abort(id);
		await app.sessions.idle();
		expect(chats(before)).toHaveLength(1); // "first"
		left(id);
	});

	test("the server shutting down", async () => {
		const own = mkdtempSync(join(tmpdir(), "pipaya-stop-early-"));
		const main = app;
		try {
			app = await buildApp({ host: "127.0.0.1", port: 0, dataDir: own, dbPath: ":memory:", token: "test-token", workspaceRoot: ws, logLevel: "silent" });
			await put("/configuration/providers/echo", { ...echoProviderBody(upstream.baseUrl), models: [BIG] });
			await put("/configuration/defaults", { provider: "echo", model: BIG.id });
			await settings({ prepareAhead: false });
			const { id, before } = await waiting();
			app.sessions.shutdown();
			await app.sessions.idle();
			expect(chats(before)).toHaveLength(0);
			left(id, "error");
			await app.close();
		} finally {
			app = main;
			rmSync(own, { recursive: true, force: true });
		}
	});

	test("while an extension prepares the run", async () => {
		const { id } = await app.sessions.create({ cwd: ws });
		const before = upstream.requests.length;
		const restore = hook(() => app.sessions.update(id, { closed: true }));
		try {
			await say(id, "q");
		} finally { restore(); }
		expect(chats(before)).toHaveLength(0);
		left(id);
	});

	test("cut loose from an extension that does not answer: the message stays, and nothing is sent later", async () => {
		const { id } = await app.sessions.create({ cwd: ws });
		const before = upstream.requests.length;
		const late = Promise.withResolvers<void>();
		const restore = hook(() => late.promise);
		try {
			await app.sessions.send(id, { text: "q" });
			const live = inner().live.get(id);
			inner().abortRun(id, live, "user", 10);
			await until(() => events(id, "run_finished").length === 1);
			late.resolve();
			await live.settled;
			await Bun.sleep(20);
		} finally { restore(); }
		expect(chats(before)).toHaveLength(0);
		left(id, "error");
	});
});
