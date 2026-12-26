import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { buildApp, type App } from "../src/app.ts";
import type { Config } from "../src/config.ts";
import { ECHO_MODEL, echoProviderBody, startEchoUpstream, type EchoUpstream } from "./support/openai-upstream.ts";

let app: App;
let dir: string;
let upstream: EchoUpstream;
let inFlight = 0, peak = 0;

const api = async (method: any, url: string, payload?: unknown) => {
	const r = await app.server.inject({
		method,
		url,
		headers: { authorization: "Bearer test-token", ...(payload !== undefined ? { "content-type": "application/json" } : {}) },
		...(payload !== undefined ? { payload: JSON.stringify(payload) } : {}),
	});
	return { status: r.statusCode, json: r.body ? r.json() : undefined };
};

beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), "pipaya-concurrency-"));
	// Every request holds the upstream for a moment, so overlapping calls really overlap.
	upstream = startEchoUpstream(async () => {
		inFlight++;
		peak = Math.max(peak, inFlight);
		await Bun.sleep(60);
		inFlight--;
		return undefined;
	});
	const cfg: Config = { host: "0.0.0.0", port: 0, dataDir: dir, dbPath: join(dir, "db.sqlite"), token: "test-token", workspaceRoot: join(dir, "ws"), logLevel: "silent" };
	app = await buildApp(cfg, { strictResponses: true });
});
afterAll(async () => {
	await app.close();
	upstream.stop();
	rmSync(dir, { recursive: true, force: true });
});

const complete = (input: string) => api("POST", "/llm/complete", { provider: "echo", model: ECHO_MODEL.id, input });

describe("maxConcurrent on a connection", () => {
	test("is validated: 0, negative, fractional and too large are refused", async () => {
		for (const bad of [0, -1, 1.5, 65, "2"]) {
			expect((await api("PUT", "/configuration/providers/echo", { ...echoProviderBody(upstream.baseUrl), maxConcurrent: bad })).status).toBe(400);
			expect((await api("PUT", "/configuration/providers/echo", { ...echoProviderBody(upstream.baseUrl), keys: [{ id: "primary", maxConcurrent: bad }] })).status).toBe(400);
			expect((await api("PUT", "/configuration/providers/echo", { ...echoProviderBody(upstream.baseUrl), models: [{ ...ECHO_MODEL, maxConcurrent: bad }] })).status).toBe(400);
		}
	});

	test("unset: requests overlap freely", async () => {
		expect((await api("PUT", "/configuration/providers/echo", echoProviderBody(upstream.baseUrl))).status).toBe(200);
		peak = 0;
		const rs = await Promise.all(Array.from({ length: 4 }, (_, i) => complete(`free ${i}`)));
		expect(rs.every((r) => r.status === 200)).toBe(true);
		expect(peak).toBeGreaterThan(2);
	});

	test("set to 2: is saved, returned, and never more than 2 requests reach the upstream", async () => {
		const r = await api("PUT", "/configuration/providers/echo", { ...echoProviderBody(upstream.baseUrl), maxConcurrent: 2, keyRoundRobin: true });
		expect(r.status).toBe(200);
		expect(r.json.maxConcurrent).toBe(2);
		expect(r.json.keyRoundRobin).toBe(true);
		expect((await api("GET", "/configuration")).json.providers.find((p: any) => p.id === "echo").maxConcurrent).toBe(2);
		peak = 0;
		const rs = await Promise.all(Array.from({ length: 6 }, (_, i) => complete(`limited ${i}`)));
		expect(rs.map((x) => x.status)).toEqual([200, 200, 200, 200, 200, 200]);
		expect(rs.map((x) => x.json.text)).toEqual(Array.from({ length: 6 }, (_, i) => `Echo: limited ${i}`));
		expect(peak).toBe(2);
	});

	test("a model's own limit of 1 applies inside the connection's", async () => {
		const r = await api("PUT", "/configuration/providers/echo", { ...echoProviderBody(upstream.baseUrl), maxConcurrent: 3, models: [{ ...ECHO_MODEL, maxConcurrent: 1 }] });
		expect(r.status).toBe(200);
		expect(r.json.models[0].maxConcurrent).toBe(1);
		peak = 0;
		await Promise.all(Array.from({ length: 3 }, (_, i) => complete(`one ${i}`)));
		expect(peak).toBe(1);
	});

	test("removing the limit lifts it again", async () => {
		await api("PUT", "/configuration/providers/echo", echoProviderBody(upstream.baseUrl));
		peak = 0;
		await Promise.all(Array.from({ length: 4 }, (_, i) => complete(`again ${i}`)));
		expect(peak).toBeGreaterThan(2);
	});
});

async function untilIdle(id: string) {
	for (let i = 0; i < 600; i++) {
		if (!(await api("GET", `/sessions/${id}/status`)).json.running) return;
		await Bun.sleep(20);
	}
	throw new Error("never idle");
}

describe("sessions sharing a limited connection", () => {
	test("three sessions with a limit of 1 run one at a time; a waiting session hears run_queued", async () => {
		expect((await api("PUT", "/configuration/providers/echo", { ...echoProviderBody(upstream.baseUrl), maxConcurrent: 1 })).status).toBe(200);
		expect((await api("PUT", "/configuration/defaults", { provider: "echo", model: ECHO_MODEL.id })).status).toBe(200);
		const ws = join(dir, "ws");
		mkdirSync(ws, { recursive: true });
		const ids = await Promise.all([0, 1, 2].map(async () => (await api("POST", "/sessions", { cwd: ws })).json.id as string));
		const queued: { sessionId: string | null; data: any }[] = [];
		const off = app.bus.subscribe((e) => { if (e.type === "run_queued") queued.push({ sessionId: e.sessionId, data: e.data }); });
		peak = 0;
		try {
			await Promise.all(ids.map((id, i) => api("POST", `/sessions/${id}/messages`, { text: `session ${i}` })));
			await Promise.all(ids.map(untilIdle));
		} finally {
			off();
		}
		expect(peak).toBe(1);
		for (const [i, id] of ids.entries()) {
			const msgs = (await api("GET", `/sessions/${id}/messages`)).json.messages as any[];
			expect(JSON.stringify(msgs.filter((m) => m.role === "assistant").at(-1)?.message.content)).toContain(`Echo: session ${i}`);
		}
		const waits = queued.filter((q) => q.data.queued);
		expect(waits.length).toBeGreaterThan(0);
		expect(waits[0]!.data).toMatchObject({ queued: true, limit: 1, active: 1, scope: "provider" });
		// every wait is closed again
		for (const w of waits) expect(queued.some((q) => q.sessionId === w.sessionId && q.data.queued === false)).toBe(true);
	}, { timeout: 15_000 });
});
