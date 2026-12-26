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
let curatedHits = 0;
let handleRace: (() => Response | Promise<Response>) | undefined;
const api = async (method: any, url: string, payload?: unknown) => {
	const r = await app.server.inject({ method, url, headers: { authorization: "Bearer test-token" }, ...(payload === undefined ? {} : { payload: payload as any }) });
	return { status: r.statusCode, body: r.json() };
};
const model = (id: string, extra = {}) => ({ id, contextWindow: 8192, maxTokens: 1024, reasoning: false, vision: false, ...extra });

beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), "pipaya-refresh-"));
	upstream = Bun.serve({ hostname: "0.0.0.0", port: 0, fetch: (req) => {
		const path = new URL(req.url).pathname;
		if (path === "/curated/models") curatedHits++;
		if (path === "/race/models" && handleRace) return handleRace();
		return Response.json({ data: listed.map((id) => ({ id })) });
	} });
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

		listed = ["alpha", "gamma"]; // beta removed, gamma new
		expect(await state()).toEqual({ alpha: true, beta: true, manual: true });
		expect((await api("POST", "/configuration/providers/live/refresh")).status).toBe(200);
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

	test("draft discovery and saving availability are separate; a failed save cannot partly apply the list", async () => {
		const provider = "preview", path = `/configuration/providers/${provider}`;
		const endpoint = { api: "openai-completions", baseUrl: `http://127.0.0.1:${upstream.port}/preview` };
		const original = { ...endpoint, name: "Preview", authRequired: false, models: [model("lost", { fromUpstream: true }), model("typed")] };
		expect((await api("PUT", path, original)).status).toBe(200);
		listed = ["new"];
		expect((await api("POST", "/configuration/discover", { ...endpoint, providerId: provider })).body.models).toEqual([{ id: "new" }]);
		const read = async () => (await api("GET", "/configuration")).body.providers.find((p: any) => p.id === provider);
		expect((await read()).models[0].unavailable).toBeUndefined();
		const draft = { ...original, models: [...original.models, model("new", { fromUpstream: true })], missingModels: ["lost", "typed"] };
		const db = new Database(cfg.dbPath);
		try {
			db.exec("CREATE TRIGGER fail_preview BEFORE INSERT ON settings WHEN NEW.key = 'upstream_missing:preview' BEGIN SELECT RAISE(ABORT, 'fixture'); END;");
			expect((await api("PUT", path, draft)).status).toBeGreaterThanOrEqual(400);
			expect((await read()).models).toHaveLength(2);
		} finally { db.exec("DROP TRIGGER fail_preview"); db.close(); }
		expect((await api("PUT", path, draft)).body.models.map((m: any) => !!m.unavailable)).toEqual([true, false, false]);
		expect((await api("PUT", path, { ...draft, missingModels: undefined })).body.models[0].unavailable).toBe(true);
		expect((await api("PUT", path, { ...draft, missingModels: [] })).body.models[0].unavailable).toBeUndefined();
	});

	test("a stale form cannot restore availability, tuned settings or a removed provider", async () => {
		const path = "/configuration/providers/versioned";
		const body = { name: "Versioned", api: "openai-completions", authRequired: false, baseUrl: `http://127.0.0.1:${upstream.port}/versioned`, models: [model("saved", { fromUpstream: true }), model("kept", { fromUpstream: true })] };
		const opened = (await api("PUT", path, body)).body;
		expect(opened.modelRevision).toMatch(/^[a-f0-9]{64}$/);
		const save = (modelRevision: string) => api("PUT", path, { ...body, modelRevision, missingModels: [], models: [] });
		listed = ["kept"];
		const refreshed = (await api("POST", `${path}/refresh`)).body;
		expect(refreshed.models[0].unavailable).toBe(true);
		expect((await save(opened.modelRevision)).status).toBe(409);
		const tuned = await api("PUT", path, { ...body, modelRevision: refreshed.modelRevision, models: [model("saved", { fromUpstream: true, maxTokens: 512 })] });
		expect(tuned.status).toBe(200);
		expect((await save(refreshed.modelRevision)).status).toBe(409);
		expect((await save(tuned.body.modelRevision)).status).toBe(200);
		expect((await api("DELETE", path)).status).toBe(200);
		expect((await save(tuned.body.modelRevision)).status).toBe(409);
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

	test("refresh checks saved IDs beyond the discovery cap and preserves unavailable slots in full saves", async () => {
		const provider = "long-list", path = `/configuration/providers/${provider}`;
		const previous = listed;
		const endpoint = { baseUrl: `http://127.0.0.1:${upstream.port}/many`, api: "openai-completions" };
		const saved = { provider, model: "pinned" }, manual = { provider, model: "typed" };
		const image = { provider, model: "picture" };
		try {
			listed = [...Array.from({ length: 120 }, (_, i) => `listed-${i}`), saved.model, manual.model, image.model];
			expect((await api("POST", "/configuration/discover", endpoint)).body.models).toHaveLength(100);
			expect((await api("PUT", path, { ...endpoint, name: "Many", authRequired: false,
				models: [model(saved.model, { fromUpstream: true }), model(manual.model), model(image.model, { imageGeneration: true })] })).status).toBe(200);
			const preview = (await api("POST", "/configuration/discover", { ...endpoint, providerId: provider })).body.models;
			expect(preview.map((m: any) => m.id)).toContain(saved.model);
			const first = (await api("POST", `${path}/refresh`)).body.models;
			expect(first).toHaveLength(100);
			expect(first[0].unavailable).toBeUndefined();
			expect(first[1].fromUpstream).toBe(true);
			const chat = await app.sessions.create(saved);
			expect((await api("PUT", "/configuration/defaults", saved)).status).toBe(200);
			expect((await api("PUT", "/fallback-model", { model: saved })).status).toBe(200);
			expect((await api("PUT", "/image-model", { model: image })).status).toBe(200);
			expect((await api("PUT", "/compaction", { model: saved, auto: true })).status).toBe(200);
			expect((await api("PUT", "/system-model", { model: saved })).status).toBe(200);
			expect((await api("PUT", "/model-roles", { roles: { light: saved } })).status).toBe(200);
			listed = listed.slice(0, 120);
			const missing = (await api("POST", `${path}/refresh`)).body.models;
			expect(missing[0].unavailable).toBe(true);
			expect(missing[1].unavailable).toBe(true);
			expect(missing[2].unavailable).toBe(true);
			expect((await api("PUT", "/configuration/defaults", { ...saved, thinkingLevel: "off" })).status).toBe(200);
			expect((await api("PUT", "/configuration/defaults", manual)).status).toBe(400);
			expect((await api("PUT", "/fallback-model", { model: saved })).status).toBe(200);
			expect((await api("PUT", "/fallback-model", { model: manual })).status).toBe(400);
			expect((await api("PUT", "/image-model", { model: image })).status).toBe(200);
			expect((await api("PUT", "/image-model", { model: null })).status).toBe(200);
			expect((await api("PUT", "/image-model", { model: image })).status).toBe(400);
			expect(app.sessions.get(chat.id)).toMatchObject(saved);
			await expect(app.sessions.create(saved)).rejects.toThrow("unavailable upstream");
			const compact = await api("PUT", "/compaction", { model: saved, auto: false });
			expect(compact.body.settings).toMatchObject({ model: saved, auto: false });
			expect((await api("PUT", "/system-model", { model: saved, tasks: { sessionTitle: false } })).status).toBe(200);
			const roles = { light: saved, summary: { provider, model: "listed-1" } };
			expect((await api("PUT", "/model-roles", { roles })).body.roles).toEqual(roles);
			expect((await api("PUT", "/model-roles", { roles: { ...roles, summary: saved } })).status).toBe(400);
			expect((await api("PUT", "/compaction", { model: manual, auto: false })).status).toBe(400);
			expect((await api("PUT", "/system-model", { model: manual })).status).toBe(400);
		} finally {
			listed = previous;
			await api("PUT", "/configuration/defaults", null);
			await api("PUT", "/fallback-model", { model: null });
			await api("PUT", "/image-model", { model: null });
			await api("PUT", "/compaction", { model: null, auto: true });
			await api("PUT", "/system-model", { model: null, tasks: { sessionTitle: true } });
			await api("PUT", "/model-roles", { roles: {} });
		}
	});

	test("deleting the last model survives reads and restart until explicit refresh", async () => {
		const path = "/configuration/providers/curated";
		const body = { name: "Curated", baseUrl: `http://127.0.0.1:${upstream.port}/curated`, api: "openai-completions", authRequired: false };
		listed = ["one", "two"];
		expect((await api("PUT", path, { ...body, models: [model("one", { fromUpstream: true })] })).status).toBe(200);
		expect((await api("PUT", path, { ...body, models: [] })).body.models).toEqual([]);
		await app.close();
		app = await buildApp(cfg, { strictResponses: true });
		await api("GET", "/models?provider=curated");
		await api("GET", "/configuration");
		await Bun.sleep(100);
		expect(curatedHits).toBe(0);
		expect((await api("GET", "/configuration")).body.providers.find((p: any) => p.id === "curated").models).toEqual([]);
		expect((await api("POST", `${path}/refresh`)).body.models.map((m: any) => m.id)).toEqual(listed);
		expect(curatedHits).toBe(1);
	});
});
