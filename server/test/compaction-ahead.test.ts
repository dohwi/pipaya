import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp, type App } from "../src/app.ts";
import type { Config } from "../src/config.ts";
import { ECHO_MODEL, echoProviderBody, startEchoUpstream, type EchoUpstream } from "./support/openai-upstream.ts";

let app: App;
let dir: string;
let ws: string;
let upstream: EchoUpstream;

const WINDOW = 272_000;
const BIG = { ...ECHO_MODEL, id: "echo-big", name: "Echo big", contextWindow: WINDOW, maxTokens: 4096 };
const isSummary = (body: any) => JSON.stringify(body?.messages?.at(-1) ?? "").includes("Write the summary now.");

/** Unlike the shared fixture's fixed numbers, reports the size of the request as usage, as a real provider does. */
function reply(body: any): Response {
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
	await put("/configuration/providers/echo", { ...echoProviderBody(upstream.baseUrl), models: [BIG] });
	await put("/configuration/defaults", { provider: "echo", model: BIG.id });
});
afterAll(async () => {
	await app.close();
	upstream.stop();
	rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => put("/compaction", { auto: true, model: null, thresholdPercent: 80 }));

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
