import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp, type App } from "../src/app.ts";
import type { Config } from "../src/config.ts";

let app: App;
let dir: string;
let upstream: ReturnType<typeof Bun.serve>;
let cfg: Config;
let listed: string[] = ["alpha", "beta"];
let handleRace: (() => Response | Promise<Response>) | undefined;
const api = async (method: any, url: string, payload?: unknown) => {
	const r = await app.server.inject({ method, url, headers: { authorization: "Bearer test-token" }, ...(payload === undefined ? {} : { payload: payload as any }) });
	return { status: r.statusCode, body: r.json() };
};
const model = (id: string, extra = {}) => ({ id, contextWindow: 8192, maxTokens: 1024, reasoning: false, vision: false, ...extra });

beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), "pipaya-refresh-"));
	upstream = Bun.serve({ hostname: "0.0.0.0", port: 0, fetch: (req) => new URL(req.url).pathname === "/race/models" && handleRace ? handleRace() : Response.json({ data: listed.map((id) => ({ id })) }) });
	cfg = { host: "0.0.0.0", port: 0, dataDir: dir, dbPath: join(dir, "db.sqlite"), token: "test-token", workspaceRoot: join(dir, "workspace"), logLevel: "silent" };
	app = await buildApp(cfg, { strictResponses: true });
});
afterAll(async () => { await app.close(); upstream.stop(true); rmSync(dir, { recursive: true, force: true }); });

describe("live model list", () => {
	test("new upstream models appear, removed ones are flagged unavailable, an unreachable upstream changes nothing", async () => {
		const baseUrl = `http://127.0.0.1:${upstream.port}/v1`;
		const put = await api("PUT", "/configuration/providers/live", {
			name: "Live", baseUrl, api: "openai-completions", authRequired: false,
			models: [model("alpha", { fromUpstream: true }), model("beta", { fromUpstream: true }), model("manual")],
		});
		expect(put.status).toBe(200);
		const endpoint = { provider: "live", model: "beta" };
		expect((await api("PUT", "/configuration/endpoint-default", endpoint)).body).toEqual({ endpointDefaults: [endpoint] });
		const state = async () => Object.fromEntries((await api("GET", "/models?provider=live")).body.models.map((m: any) => [m.id, m.available]));
		const wait = () => new Promise((r) => setTimeout(r, 150));

		listed = ["alpha", "gamma"]; // beta removed, gamma new
		await api("GET", "/models?provider=live"); // triggers the background refresh
		await wait();
		expect(await state()).toEqual({ alpha: true, beta: false, gamma: true, manual: true });
		const { endpointDefaults, providers } = (await api("GET", "/configuration")).body;
		expect(endpointDefaults).toEqual([]);
		expect((await api("PUT", "/configuration/endpoint-default", endpoint)).status).toBe(400);
		const cfgModels = providers[0].models;
		expect(cfgModels.find((m: any) => m.id === "beta").unavailable).toBe(true);
		expect(cfgModels.find((m: any) => m.id === "gamma").fromUpstream).toBe(true);
		await app.close();
		app = await buildApp(cfg, { strictResponses: true });
		expect((await api("GET", "/configuration")).body.endpointDefaults).toEqual([]);
		expect((await api("PUT", "/configuration/endpoint-default", { ...endpoint, model: null })).status).toBe(200);
	});

	test("the refresh endpoint reads the list now, flags models the upstream lacks and reports failures", async () => {
		const baseUrl = `http://127.0.0.1:${upstream.port}/v1`;
		listed = ["one"];
		expect((await api("PUT", "/configuration/providers/now", { name: "Now", baseUrl, api: "openai-completions", authRequired: false, models: [model("typed")] })).status).toBe(200);
		listed = ["one", "two"];
		const r = await api("POST", "/configuration/providers/now/refresh");
		expect(r.status).toBe(200);
		const rows = (body: any) => body.models.map((m: any) => [m.id, m.unavailable ?? false, m.fromUpstream ?? false]);
		expect(rows(r.body)).toEqual([["typed", false, false], ["one", false, true], ["two", false, true]]);
		listed = ["typed", "two"]; // the typed model is adopted, "one" is gone
		expect(rows((await api("POST", "/configuration/providers/now/refresh")).body)).toEqual([["typed", false, true], ["one", true, true], ["two", false, true]]);
		listed = ["typed", "one", "two"];
		expect((await api("POST", "/configuration/providers/now/refresh")).body.models.some((m: any) => m.unavailable)).toBe(false);

		expect((await api("POST", "/configuration/providers/missing/refresh")).status).toBe(404);
		await api("PUT", "/configuration/providers/dead", { name: "Dead", baseUrl: "http://127.0.0.1:1/v1", api: "openai-completions", authRequired: false, models: [] });
		expect((await api("POST", "/configuration/providers/dead/refresh")).status).toBe(400);
		await api("PUT", "/configuration/providers/keyed", { name: "Keyed", baseUrl, api: "openai-completions", authRequired: true, models: [] });
		expect((await api("POST", "/configuration/providers/keyed/refresh")).status).toBe(400);
	});

	test("an older listing cannot overwrite a newer completed refresh", async () => {
		const baseUrl = `http://127.0.0.1:${upstream.port}/race`;
		const endpoint = { provider: "race", model: "racing" };
		const { promise: requested, resolve: sawRequest } = Promise.withResolvers<void>();
		const { promise: blocked, resolve: finishFirst } = Promise.withResolvers<Response>();
		const available = () => Response.json({ data: [{ id: endpoint.model }] });
		handleRace = () => {
			handleRace = available;
			sawRequest();
			return blocked;
		};
		const path = `/configuration/providers/${endpoint.provider}`;
		expect((await api("PUT", path, { name: "Race", baseUrl, api: "openai-completions", authRequired: false, models: [model(endpoint.model, { fromUpstream: true })] })).status).toBe(200);
		const first = api("POST", `${path}/refresh`);
		try {
			await requested;
			expect((await api("POST", `${path}/refresh`)).status).toBe(200);
			finishFirst(Response.json({ data: [{ id: "older-model" }] }));
			expect((await first).status).toBe(200);
			expect((await api("PUT", "/configuration/endpoint-default", endpoint)).status).toBe(200);
		} finally {
			finishFirst(available());
			await first;
			await api("PUT", "/configuration/endpoint-default", { ...endpoint, model: null });
			await api("DELETE", path);
			handleRace = undefined;
		}
	});

	test("new Messages IDs inherit native Claude limits while saved limits survive refresh", async () => {
		listed = ["claude-sonnet-5-6", "claude-opus-5-6"];
		const path = "/configuration/providers/native-messages";
		expect((await api("PUT", path, {
			name: "Native", baseUrl: `http://127.0.0.1:${upstream.port}`, api: "anthropic-messages", authRequired: false,
			models: [model("claude-opus-5-6")],
		})).status).toBe(200);
		const refreshed = await api("POST", `${path}/refresh`);
		expect(refreshed.body.models).toMatchObject([
			{ id: "claude-opus-5-6", contextWindow: 8192, maxTokens: 1024, reasoning: true },
			{ id: "claude-sonnet-5-6", contextWindow: 1_000_000, maxTokens: 128_000, reasoning: true, vision: true, thinkingLevels: ["low", "medium", "high", "xhigh", "max"] },
		]);
	});

	test("a pre-1.11 Messages connection with an obsolete default can be read and saved again", async () => {
		const id = "legacy-messages";
		const old = { id, api: "anthropic-messages", baseUrl: `http://127.0.0.1:${upstream.port}`, name: "Old", authRequired: false,
			models: [model("claude-opus-5-6", { reasoning: true, defaultThinkingLevel: "off", thinkingLevels: ["off", "high"] })] };
		const db = new Database(cfg.dbPath);
		try { db.query("INSERT INTO custom_providers (id, data) VALUES (?, ?)").run(id, JSON.stringify(old)); }
		finally { db.close(); }
		const provider = (await api("GET", "/configuration")).body.providers.find((p: any) => p.id === id);
		const { thinkingSource: _source, ...row } = provider.models[0];
		expect(row).toMatchObject({ defaultThinkingLevel: "high", thinkingLevels: ["high"] });
		const { id: _id, ...body } = old;
		expect((await api("PUT", `/configuration/providers/${id}`, { ...body, models: [row] })).status).toBe(200);
	});

	test("a restarted server reads every connection's model list on its own", async () => {
		listed = ["one", "two", "three"];
		await app.close();
		app = await buildApp(cfg, { strictResponses: true });
		for (let i = 0; i < 40; i++) {
			const ids = (await app.server.inject({ method: "GET", url: "/configuration", headers: { authorization: "Bearer test-token" } })).json()
				.providers.find((p: any) => p.id === "now").models.map((m: any) => m.id);
			if (ids.includes("three")) return;
			await new Promise((r) => setTimeout(r, 25));
		}
		throw new Error("startup refresh did not add the new model");
	});
});
