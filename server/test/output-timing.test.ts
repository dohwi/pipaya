import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp, type App } from "../src/app.ts";
import { ECHO_MODEL, echoProviderBody, startEchoUpstream, type EchoUpstream } from "./support/openai-upstream.ts";

let app: App, dir: string, upstream: EchoUpstream;
const headers = { authorization: "Bearer t" };
const call = async (method: "GET" | "POST" | "PUT", url: string, payload?: object) => (await app.server.inject({ method, url, headers, payload })).json();

/** 300ms of silence, 200ms of thinking, then 200ms of answer. */
const slow = () => new Response(new ReadableStream({
	async start(c) {
		const send = (delta: object, rest: object = {}) => c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: ECHO_MODEL.id, choices: [{ index: 0, delta, finish_reason: null, ...rest }], ...("finish_reason" in rest ? { usage: { prompt_tokens: 100, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 80 }, completion_tokens_details: { reasoning_tokens: 30 } } } : {}) })}\n\n`));
		await Bun.sleep(300);
		send({ role: "assistant", reasoning_content: "hmm" });
		await Bun.sleep(200);
		send({ content: "a" });
		await Bun.sleep(200);
		send({ content: "b" });
		send({}, { finish_reason: "stop" });
		c.close();
	},
}), { headers: { "content-type": "text/event-stream" } });

beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), "pipaya-timing-"));
	upstream = startEchoUpstream(slow);
	app = await buildApp({ host: "127.0.0.1", port: 0, dataDir: dir, dbPath: join(dir, "t.db"), token: "t", workspaceRoot: join(dir, "ws"), logLevel: "silent" }, { extensionDirs: [] });
	await call("PUT", "/configuration/providers/echo", echoProviderBody(upstream.baseUrl));
	await call("PUT", "/configuration/defaults", { provider: "echo", model: ECHO_MODEL.id });
});
afterAll(async () => { await app.close(); upstream.stop(); rmSync(dir, { recursive: true, force: true }); });

test("a reply records its output time without the first-token wait, and reports new totals live only", async () => {
	const { id } = await call("POST", "/sessions", {});
	const ends: any[] = [];
	const off = app.bus.subscribe((e) => { if (e.type === "message_end") ends.push(e.data); }, id);
	await call("POST", `/sessions/${id}/messages`, { text: "hi" });
	for (let i = 0; i < 200 && (await call("GET", `/sessions/${id}/status`)).running; i++) await Bun.sleep(20);
	off();
	const m = (await call("GET", `/sessions/${id}/messages`)).messages.at(-1).message;
	expect(m.role).toBe("assistant");
	expect(m.outputMs).toBeGreaterThanOrEqual(380);
	expect(m.visibleMs).toBeGreaterThanOrEqual(180);
	expect(m.outputMs - m.visibleMs).toBeGreaterThanOrEqual(180);
	expect(m.durationMs - m.outputMs).toBeGreaterThanOrEqual(280);
	expect(ends.find((d) => d.message.role === "user").usage).toBeUndefined();
	expect(ends.at(-1).usage).toMatchObject({ input: 20, cacheRead: 80, output: 50, turns: 1 });
	const stored = app.bus.history({ sessionId: id, after: 0, limit: 100 }).filter((e) => e.type === "message_end");
	expect(stored.every((e) => !("usage" in (e.data as object)))).toBe(true);
});
