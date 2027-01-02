import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp, type App } from "../src/app.ts";
import { prepareFrom } from "../src/compaction-ahead.ts";
import { formatTouchedFiles, SUMMARY_PREFIX } from "../src/compaction.ts";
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
/** Like LIGHT, but its chats are never compacted automatically. */
const MANUAL = { ...BIG, id: "echo-manual", name: "Echo manual", compaction: { auto: false } };
/** A real extension: what a test puts in `globalThis.onCompactionStarted` runs inside its event handler. */
const EXTENSION = `export default (pi) => {
	pi.subscribe((e) => { globalThis.onCompactionStarted?.(pi, e.sessionId); }, { types: ["compaction_started"] });
};`;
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
	mkdirSync(join(dir, "exts"));
	writeFileSync(join(dir, "exts", "switcher.js"), EXTENSION);
	app = await buildApp(cfg, { strictResponses: true, extensionDirs: [join(dir, "exts")], home: dir });
	await put("/configuration/providers/echo", { ...echoProviderBody(upstream.baseUrl), models: [BIG, LIGHT, MANUAL] });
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

test("a warm pool that started concurrently is trimmed when launches settle, not during setup", () => {
	const manager = app.sessions as any;
	const original = manager.live;
	manager.live = new Map();
	try {
		for (let i = 0; i < 6; i++) manager.live.set(`warm-${i}`, {
			lastActive: i, agent: { hasQueuedMessages: () => false }, unsubscribe() {},
			acp: { warmed: true, preparing: i > 2 },
		});
		manager.trimWarmAcp();
		expect(manager.live.size).toBe(6);
		for (const live of manager.live.values()) live.acp.preparing = false;
		manager.trimWarmAcp();
		expect([...manager.live.keys()]).toEqual(["warm-2", "warm-3", "warm-4", "warm-5"]);
	} finally { manager.live = original; }
});

test("surplus idle sessions expire oldest first; recent, queued and busy agents retain ownership", () => {
	const manager = app.sessions as any;
	const now = Date.now(), ids: string[] = [];
	const live = manager.live;
	manager.live = new Map();
	try {
		for (let i = 0; i < 20; i++) {
			const id = `idle-${i}`;
			ids.push(id);
			manager.live.set(id, { lastActive: now - (i < 19 ? 600_000 - i : 1_000), running: i === 0,
				agent: { hasQueuedMessages: () => i === 1 }, pendingPrompt: i === 2 ? {} : undefined,
				compacting: i === 3, acpMove: i === 4 ? "next" : undefined, unsubscribe() {} });
		}
		manager.evictIdle();
		expect(ids.filter(id => !manager.live.has(id))).toEqual(["idle-5", "idle-6", "idle-7"]);
	} finally { manager.live = live; }
});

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
async function nearThreshold(model = BIG.id, provider = "echo"): Promise<string> {
	const { id } = await app.sessions.create({ cwd: ws, provider, model });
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
		expect(compactions(id).map((c) => [c.upto_seq >= 0, c.usage !== null])).toEqual([[true, true]]);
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
		const out = await inner().compactMidRun(id);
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
		const request = { tokens: 200_000, incoming: 217_600 };
		expect(inner().ahead.wait(id, request, new AbortController().signal)).toBeUndefined();
		expect(inner().ahead.take(id, request)).toBeUndefined();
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

	/** A connection with two slots. */
	const duo = () => put("/configuration/providers/duo", { ...echoProviderBody(upstream.baseUrl), maxConcurrent: 2, models: [BIG] });
	/** Another chat's request that keeps its slot until `release()`. */
	const busy = () => {
		const { models } = inner().registry;
		return models.completeSimple(models.getModel("duo", BIG.id), { messages: [{ role: "user", content: "Write the summary now.", timestamp: 1 }] }, {});
	};

	test("two that hold every slot of a connection give one back to a chat, and are not tried again", async () => {
		await duo();
		release = hold();
		const before = upstream.requests.length;
		const a = await nearThreshold(BIG.id, "duo");
		const b = await nearThreshold(BIG.id, "duo");
		await until(() => summaries(before).length === 2);
		const { id } = await app.sessions.create({ cwd: ws, provider: "duo", model: BIG.id });
		await sayOnly(id, "hello"); // times out when it has to wait for a summary
		expect(events(id, "run_finished").at(-1)!.data).toMatchObject({ status: "ok" });
		expect([job(a), job(b)].map((j) => j.controller.signal.aborted)).toEqual([true, false]);
		await sayOnly(a, "more");
		expect(summaries(before)).toHaveLength(2);
	});

	test("without a free slot none is started, nor waits for one", async () => {
		await settings({ prepareAhead: false });
		await duo();
		const id = await nearThreshold(BIG.id, "duo");
		await settings();
		release = hold();
		const before = upstream.requests.length;
		const others = [busy(), busy()];
		await until(() => summaries(before).length === 2);
		const consider = () => inner().ahead.consider(id, () => inner().effectiveContextUsage(id));
		consider();
		await until(() => !job(id));
		release();
		await Promise.all(others);
		await app.sessions.idle();
		expect(summaries(before)).toHaveLength(2);
		consider(); // nothing had been sent: a later turn may try again
		await app.sessions.idle();
		expect(summaries(before)).toHaveLength(3);
	});

	test("one its own compaction waits for keeps its slot", async () => {
		await duo();
		release = hold();
		const id = await nearThreshold(BIG.id, "duo");
		const before = upstream.requests.length;
		const { signal } = job(id).controller;
		const compact = app.sessions.compact(id);
		await until(() => events(id, "compaction_started").length === 1);
		const others = [busy(), busy()];
		await until(() => summaries(before).length === 1);
		await Bun.sleep(20);
		expect(signal.aborted).toBe(false);
		release();
		await Promise.all([compact, ...others]);
		expect(summaries(before)).toHaveLength(2); // the two others
	});

	test("each reply counts at once, so a used-up budget stops the next try", async () => {
		await settings({ prepareAhead: false });
		const id = await nearThreshold();
		await settings();
		answer = (body) => new Response(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: body.model, choices: [{ index: 0, delta: { role: "assistant", content: "cut" }, finish_reason: "length" }], usage: { prompt_tokens: 700, completion_tokens: 10, total_tokens: 710 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
		const before = upstream.requests.length, spent = total(id);
		const consider = () => { inner().ahead.consider(id, () => inner().effectiveContextUsage(id)); };
		app.sessions.update(id, { tokenBudget: spent + 100 });
		consider();
		await app.sessions.idle();
		expect(summaries(before)).toHaveLength(1);
		expect(total(id)).toBe(spent + 710);
		// Without a budget every try is counted, each once.
		app.sessions.update(id, { tokenBudget: null });
		const warn = spyOn(console, "warn").mockImplementation(() => {});
		try {
			consider();
			await app.sessions.idle();
		} finally { warn.mockRestore(); }
		expect(summaries(before).length).toBeGreaterThan(2);
		expect(total(id)).toBe(spent + 710 * summaries(before).length);
	}, 20_000);

	test("another model chosen while a compaction waits for it writes the summary", async () => {
		release = hold();
		const id = await nearThreshold();
		const before = upstream.requests.length;
		await app.sessions.send(id, { text: chars(40_000) });
		await until(() => events(id, "compaction_started").length === 1);
		app.sessions.update(id, { provider: "echo", model: LIGHT.id });
		release();
		await app.sessions.idle();
		expect(summaries(before).map((r) => r.body.model)).toEqual([LIGHT.id]);
		expect(types(id)).toEqual(["compaction_started", "compaction_finished"]);
	});

	test("automatic compaction switched off while it is waited for compacts nothing; the prompt still goes out", async () => {
		release = hold();
		const id = await nearThreshold();
		const before = upstream.requests.length;
		await app.sessions.send(id, { text: chars(40_000) });
		await until(() => events(id, "compaction_started").length === 1);
		await settings({ auto: false });
		release();
		await app.sessions.idle();
		expect(requestsAfter(before).map((r) => r.summary)).toEqual([false]);
		expect(store().latestCompaction(id)).toBeUndefined();
		expect(events(id, "compaction_failed")[0]!.data).toMatchObject({ aborted: true });
		expect(events(id, "run_finished").at(-1)!.data).toMatchObject({ status: "ok" });
	});

	/** Runs `change` once the summary a compaction waits for is written, and before the compaction goes on with it. */
	async function changeOnceWritten(id: string, change: () => void) {
		const ahead = inner().ahead, wait = ahead.wait.bind(ahead);
		let changed = false;
		const spy = spyOn(ahead, "wait").mockImplementation((...args: any[]) => wait(...args)?.then(() => {
			expect(job(id).summary).toBe("SUMMARY");
			change();
			changed = true;
		}));
		try {
			await app.sessions.send(id, { text: chars(40_000) });
			await until(() => job(id)?.awaited);
			release();
			await app.sessions.idle();
		} finally { spy.mockRestore(); }
		expect(changed).toBe(true);
	}
	const types = (id: string) => app.bus.history({ sessionId: id, after: 0, limit: 500 }).map((e) => e.type).filter((t) => t.startsWith("compaction"));

	test("the model changing just as it is handed over: the new model writes the summary", async () => {
		release = hold();
		const id = await nearThreshold();
		const before = upstream.requests.length;
		await changeOnceWritten(id, () => app.sessions.update(id, { provider: "echo", model: LIGHT.id }));
		expect(summaries(before).map((r) => r.body.model)).toEqual([LIGHT.id]);
		expect(types(id)).toEqual(["compaction_started", "compaction_finished"]);
	});

	test("automatic compaction switched off just as it is handed over: nothing is compacted", async () => {
		release = hold();
		const id = await nearThreshold();
		const before = upstream.requests.length;
		await changeOnceWritten(id, () => inner().compaction.set({ auto: false }));
		expect(requestsAfter(before).map((r) => r.summary)).toEqual([false]);
		expect(store().latestCompaction(id)).toBeUndefined();
		expect(types(id)).toEqual(["compaction_started", "compaction_failed"]);
		expect(events(id, "compaction_failed")[0]!.data).toMatchObject({ aborted: true });
	});

	describe("an extension that acts on compaction_started", () => {
		const on = (act: (pi: any, id: string) => void) => {
			let calls = 0;
			(globalThis as any).onCompactionStarted = (pi: any, id: string) => { calls++; act(pi, id); };
			return () => calls;
		};
		const to = (model: string) => on((pi, id) => { pi.sessions.update(id, { provider: "echo", model }); });
		afterEach(() => { delete (globalThis as any).onCompactionStarted; });

		/** Over the threshold with the next prompt, with its summary in this state when compaction_started goes out. */
		const states: Record<string, () => Promise<string>> = {
			finished: () => nearThreshold(),
			"still being written": () => { release = hold(); return nearThreshold(); },
			"not prepared": async () => { await settings({ prepareAhead: false }); return nearThreshold(); },
		};
		for (const [state, start] of Object.entries(states)) {
			const run = async () => {
				const id = await start();
				if (state !== "not prepared") expect(job(id).summary).toBe(state === "finished" ? "SUMMARY" : undefined);
				const before = upstream.requests.length;
				await app.sessions.send(id, { text: chars(40_000, "q") });
				await until(() => types(id).length > 0);
				release();
				await app.sessions.idle();
				return { id, sent: upstream.requests.slice(before).map((r) => [isSummary(r.body), r.body.model]) };
			};

			test(`${state}: a switch to a model without automatic compaction compacts nothing, and the prompt goes out`, async () => {
				const calls = to(MANUAL.id);
				const { id, sent } = await run();
				expect(calls()).toBe(1);
				expect(store().latestCompaction(id)).toBeUndefined();
				expect(types(id)).toEqual(["compaction_started", "compaction_failed"]);
				expect(events(id, "compaction_failed")[0]!.data).toEqual({ aborted: true });
				expect(sent).toEqual([[false, MANUAL.id]]);
				expect(events(id, "run_finished").at(-1)!.data).toMatchObject({ status: "ok" });
			});

			test(`${state}: a switch to a model that is compacted too has that model write the summary`, async () => {
				to(LIGHT.id);
				const { id, sent } = await run();
				expect(types(id)).toEqual(["compaction_started", "compaction_finished"]);
				expect(sent).toEqual([[true, LIGHT.id], [false, LIGHT.id]]);
			});

			test(`${state}: a stop compacts nothing and sends nothing`, async () => {
				on((pi, id) => { pi.sessions.abort(id); });
				const { id, sent } = await run();
				expect(store().latestCompaction(id)).toBeUndefined();
				expect(types(id)).toEqual(["compaction_started", "compaction_failed"]);
				expect(events(id, "compaction_failed")[0]!.data).toEqual({ aborted: true });
				expect(sent).toEqual([]);
			});
		}
	});

	test("a model look-up that changes the session during the last check: the summary is not used", async () => {
		const { models } = inner().registry;
		// An extension's provider lists its models itself, so each look-up can run its code. Try every one of the check.
		for (let nth = 1, changed = true; changed; nth++) {
			const id = await nearThreshold();
			const getModel = models.getModel;
			let calls = 0;
			changed = false;
			models.getModel = (provider: string, model: string) => {
				if (++calls === nth) { changed = true; app.sessions.update(id, { provider: "echo", model: LIGHT.id }); }
				return getModel(provider, model);
			};
			try {
				const taken = inner().ahead.take(id, { tokens: 200_000, incoming: 0 });
				if (changed) expect([nth, taken]).toEqual([nth, undefined]);
				else expect([taken.summary, nth > 1]).toEqual(["SUMMARY", true]);
			} finally { delete models.getModel; }
		}
	}, 20_000);

	describe("a provider that switches the model when its summary request is aborted", () => {
		const switchOnAbort = (id: string) => {
			let calls = 0;
			job(id).controller.signal.addEventListener("abort", () => { calls++; app.sessions.update(id, { provider: "echo", model: MANUAL.id }); }, { once: true });
			return () => calls;
		};

		test("a finished summary is used without an abort", async () => {
			const id = await nearThreshold();
			expect(job(id).summary).toBe("SUMMARY");
			const calls = switchOnAbort(id);
			await app.sessions.send(id, { text: chars(40_000, "q") });
			await app.sessions.idle();
			expect(calls()).toBe(0);
			expect(app.sessions.get(id).model).not.toBe(MANUAL.id);
			expect(store().latestCompaction(id)!.summary).toContain("SUMMARY");
			expect(types(id)).toEqual(["compaction_started", "compaction_finished"]);
		});

		test("an unfinished one that no longer fits is dropped, and the new model's settings count", async () => {
			release = hold();
			const id = await nearThreshold();
			expect(job(id).done).toBe(false);
			const calls = switchOnAbort(id);
			const wait = spyOn(inner().ahead, "wait").mockReturnValue(undefined); // as when it does not fit
			const before = upstream.requests.length;
			try {
				await app.sessions.send(id, { text: chars(40_000, "q") });
				await until(() => types(id).length > 0);
				release();
				await app.sessions.idle();
			} finally { wait.mockRestore(); }
			expect(calls()).toBe(1);
			expect(store().latestCompaction(id)).toBeUndefined();
			expect(types(id)).toEqual(["compaction_started", "compaction_failed"]);
			expect(upstream.requests.slice(before).map((r) => [isSummary(r.body), r.body.model])).toEqual([[false, MANUAL.id]]);
		});
	});

	/** An extension with a `session_before_compact` handler, from now on. */
	function listen(answer: (messages: unknown[]) => { summary?: string; cancel?: boolean } | undefined) {
		const ext = inner().ext;
		const has = spyOn(ext, "has").mockImplementation((e: any) => e === "session_before_compact");
		const emit = spyOn(ext, "emit").mockImplementation(async (e: any, p: any, _id: any, on: any) => {
			const own = e === "session_before_compact" ? answer(p.messages) : undefined;
			if (own) on?.(own);
		});
		return () => { has.mockRestore(); emit.mockRestore(); };
	}

	test("a listening extension sees exactly what is compacted, also when the settings change meanwhile", async () => {
		await settings({ prepareAhead: false, keepRecentTokens: 100_000 });
		const id = await nearThreshold();
		let seen = 0, order: string[] = [];
		const stop = listen((messages) => {
			seen = messages.length;
			order = types(id);
			inner().compaction.set({ keepRecentTokens: 20_000 });
			return undefined;
		});
		try { await app.sessions.compact(id); } finally { stop(); }
		expect(order).toEqual([]); // before compaction_started, as there was nothing to wait for
		expect(seen).toBeGreaterThan(0);
		expect(store().messages(id).filter((m) => m.seq <= store().latestCompaction(id)!.uptoSeq)).toHaveLength(seen);
	});

	test("an extension loaded while a compaction waits for it is asked, and may cancel", async () => {
		for (const own of [{ summary: "FROM EXTENSION" }, { cancel: true }]) {
			release = hold();
			const id = await nearThreshold();
			const before = upstream.requests.length;
			const compact = app.sessions.compact(id).then(() => "done", (e) => e.message);
			await until(() => types(id).length === 1);
			let seen = 0;
			const stop = listen((messages) => { seen = messages.length; return own; });
			try {
				release();
				const outcome = await compact;
				expect(seen).toBeGreaterThan(0);
				expect(summaries(before)).toHaveLength(0);
				if (own.cancel) {
					expect(outcome).toContain("cancelled by an extension");
					expect(types(id)).toEqual(["compaction_started", "compaction_failed"]);
					expect(events(id, "compaction_failed")[0]!.data).toEqual({ aborted: true });
					expect(store().latestCompaction(id)).toBeUndefined();
				} else {
					expect(types(id)).toEqual(["compaction_started", "compaction_finished"]);
					expect(store().latestCompaction(id)!.summary).toContain("FROM EXTENSION");
					expect(store().messages(id).filter((m) => m.seq <= store().latestCompaction(id)!.uptoSeq)).toHaveLength(seen);
				}
			} finally { stop(); }
		}
	});

	/** A provider that ignores the abort: its reply comes only with `answer()`. */
	function deaf() {
		const { models } = inner().registry;
		const { promise, resolve } = Promise.withResolvers<any>();
		let asked = false;
		const complete = models.completeSimple;
		models.completeSimple = () => { asked = true; return promise; };
		const unhandled: unknown[] = [];
		const note = (e: unknown) => { unhandled.push(e); };
		process.on("unhandledRejection", note);
		return {
			asked: () => asked,
			unhandled,
			answer: async () => {
				resolve({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "LATE" }], usage: { input: 500, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 500, cost: { total: 0 } } });
				await Bun.sleep(20);
			},
			restore: () => { models.completeSimple = complete; process.off("unhandledRejection", note); },
		};
	}
	const ends = (p: Promise<unknown>) => Promise.race([p.then(() => "ended"), Bun.sleep(8000).then(() => "stuck")]);

	test("closing a session does not wait for a provider that ignores the abort, whose reply still counts", async () => {
		await settings({ prepareAhead: false });
		const id = await nearThreshold();
		await settings();
		const provider = deaf();
		try {
			const spent = total(id);
			inner().ahead.consider(id, () => inner().effectiveContextUsage(id));
			await until(provider.asked);
			app.sessions.update(id, { closed: true });
			expect(await ends(app.sessions.idle())).toBe("ended");
			await provider.answer();
			expect(total(id)).toBe(spent + 500);
			expect(store().latestCompaction(id)).toBeUndefined();
			expect(provider.unhandled).toEqual([]);
		} finally {
			await provider.answer();
			provider.restore();
		}
	}, 20_000);

	test("a reply that follows a cancel shortly is counted before idle ends", async () => {
		await settings({ prepareAhead: false });
		const id = await nearThreshold();
		await settings();
		const provider = deaf();
		try {
			const spent = total(id);
			inner().ahead.consider(id, () => inner().effectiveContextUsage(id));
			await until(provider.asked);
			inner().ahead.cancel(id);
			const idle = app.sessions.idle();
			setTimeout(() => void provider.answer(), 100);
			await idle;
			expect(total(id)).toBe(spent + 500);
		} finally { provider.restore(); }
	});

	test("server shutdown does not wait for such a provider either, and a reply after it does no harm", async () => {
		const own = mkdtempSync(join(tmpdir(), "pipaya-ahead-deaf-"));
		const main = app;
		let provider: ReturnType<typeof deaf> | undefined;
		try {
			app = await buildApp({ host: "127.0.0.1", port: 0, dataDir: own, dbPath: ":memory:", token: "test-token", workspaceRoot: ws, logLevel: "silent" });
			await put("/configuration/providers/echo", { ...echoProviderBody(upstream.baseUrl), models: [BIG] });
			await settings({ prepareAhead: false });
			const id = await nearThreshold();
			await settings();
			provider = deaf();
			inner().ahead.consider(id, () => inner().effectiveContextUsage(id));
			await until(provider.asked);
			expect(await ends(app.close())).toBe("ended");
			await provider.answer();
			expect(provider.unhandled).toEqual([]);
		} finally {
			await provider?.answer();
			provider?.restore();
			app = main;
			rmSync(own, { recursive: true, force: true });
		}
	}, 20_000);

	test("the list of touched files counts toward what applying it leaves", async () => {
		await settings({ prepareAhead: false });
		const id = await nearThreshold();
		await settings();
		const files = Array.from({ length: 50 }, (_, i) => ({ type: "toolCall", id: `c${i}`, name: "read", arguments: { path: `/${i}/${"p".repeat(400)}` } }));
		const reads = { ...(store().messages(id)[1]!.message as any), content: files };
		store().replaceMessage(id, 1, reads);
		expect(formatTouchedFiles([reads]).length / 4).toBeGreaterThan(5000);
		const room = async (tokens: number) => {
			inner().ahead.consider(id, () => ({ tokens: 200_000, contextWindow: WINDOW }));
			await app.sessions.idle();
			const kept = store().messages(id).filter((m) => m.seq > job(id).uptoSeq).reduce((n, m) => n + Math.ceil(JSON.stringify((m.message as any).content[0].text).length / 4), 0);
			return inner().ahead.take(id, { tokens: 0, incoming: 217_600 - kept - tokens });
		};
		expect(await room(8000)).toBeDefined();
		expect(await room(1000)).toBeUndefined();
	});

	test("an auth check that never answers holds up neither idle nor shutdown", async () => {
		await settings({ prepareAhead: false });
		const id = await nearThreshold();
		await settings();
		const { models } = inner().registry;
		let signal: AbortSignal | undefined;
		const stuck = Promise.withResolvers<undefined>();
		models.checkAuth = (_: string, o?: { signal?: AbortSignal }) => { signal = o?.signal; return stuck.promise; };
		try {
			inner().ahead.consider(id, () => inner().effectiveContextUsage(id));
			await Bun.sleep(5);
			inner().ahead.cancel(id);
			expect(await Promise.race([app.sessions.idle().then(() => "idle"), Bun.sleep(500).then(() => "stuck")])).toBe("idle");
			expect(signal?.aborted).toBe(true);
		} finally {
			delete models.checkAuth;
			stuck.resolve(undefined);
		}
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

	test("move into the compaction they were spent on, so a fork and a rewind take them along", () => {
		const s = new SessionStore(openDb(":memory:"));
		fill(s, "a");
		s.addCompaction("a", { uptoSeq: 0, summary: "first", tokensBefore: 9, usage: usage(5) });
		const rows = [s.addCompactionUsage("a", usage(100))!, s.addCompactionUsage("a", usage(20))!];
		s.addCompactionUsage("a", usage(1)); // spent on another one that was never used
		s.addCompaction("a", { uptoSeq: 3, summary: "second", tokensBefore: 9, usage: null, usageRows: rows });
		expect(s.usage("a").totalTokens).toBe(126);
		expect(s.database.query("SELECT upto_seq, json_extract(usage, '$.totalTokens') AS n FROM session_compactions ORDER BY id").all()).toEqual([{ upto_seq: 0, n: 5 }, { upto_seq: 0, n: 1 }, { upto_seq: 3, n: 120 }]);
		const fork = (to: string, upTo?: number) => { s.create(record(to)); s.copyMessages("a", to, upTo); return s.usage(to).totalTokens; };
		expect(fork("all")).toBe(126);
		expect(fork("with", 4)).toBe(125);
		expect(fork("without", 2)).toBe(5);
		s.truncateFrom("a", 2);
		expect(s.usage("a").totalTokens).toBe(6);
		expect(s.latestCompaction("a")!.summary).toBe("first");
	});

	test("without a compaction they stay after a rewind and go only into a full fork", () => {
		const s = new SessionStore(openDb(":memory:"));
		fill(s, "a");
		s.addCompactionUsage("a", usage(100));
		s.create(record("all"));
		s.copyMessages("a", "all");
		expect(s.usage("all").totalTokens).toBe(100);
		s.create(record("part"));
		s.copyMessages("a", "part", 3);
		expect(s.usage("part").totalTokens).toBe(0);
		s.truncateFrom("a", 0);
		expect(s.usage("a").totalTokens).toBe(100);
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
