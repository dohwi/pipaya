import { normalizeContext, type Model } from "@earendil-works/pi-ai";
import { streamSimple as messages } from "@earendil-works/pi-ai/api/anthropic-messages";
import { streamSimple as completions } from "@earendil-works/pi-ai/api/openai-completions";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp, type App } from "../src/app.ts";
import { loadConfig, type Config } from "../src/config.ts";
import { reasoningOption } from "../src/models.ts";
import { DEFAULT_SYSTEM_PROMPT } from "../src/session-types.ts";
import { EXTENSION_CALLER_HEADER } from "../src/auth-policy.ts";

let app: App;
let dir: string;
let cfg: Config;
let upstream: ReturnType<typeof Bun.serve>;
let baseUrl: string;
const key = "private-test-secret";
const requests: { path: string; key: string | null; body: any }[] = [];
const body = () => ({ name: "Local test", baseUrl, api: "openai-completions", authRequired: false,
	models: [{ id: "test-model", name: "Test", contextWindow: 8192, maxTokens: 1024, reasoning: false, vision: false }] });
const api = async (method: any, url: string, payload?: unknown, auth = true) => {
	const r = await app.server.inject({ method, url, headers: auth ? { authorization: "Bearer test-token" } : {}, ...(payload === undefined ? {} : { payload: payload === null ? "null" : payload, ...(payload === null ? { headers: { authorization: "Bearer test-token", "content-type": "application/json" } } : {}) }) });
	return { status: r.statusCode, body: r.headers["content-type"]?.includes("application/json") ? r.json() : r.body, headers: r.headers };
};

beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), "pipaya-settings-"));
	upstream = Bun.serve({ hostname: "0.0.0.0", port: 0, async fetch(req) {
		if (req.method === "GET") return new Response("not found", { status: 404 }); // background model-list refresh
		requests.push({ path: new URL(req.url).pathname, key: req.headers.get("authorization"), body: await req.json() });
		if (new URL(req.url).pathname.endsWith("/messages")) {
			const message = { id: "msg_mock", type: "message", role: "assistant", model: "test-model", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 4, output_tokens: 0 } };
			const events = [
				{ type: "message_start", message },
				{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
				{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "OK" } },
				{ type: "content_block_stop", index: 0 },
				{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
				{ type: "message_stop" },
			];
			return new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
		}
		if (new URL(req.url).pathname.endsWith("/responses")) {
			const item = { id: "msg_mock", type: "message", role: "assistant", status: "in_progress", content: [] };
			const response = { id: "resp_mock", object: "response", status: "completed", model: "test-model", output: [{ ...item, status: "completed", content: [{ type: "output_text", text: "OK", annotations: [] }] }], usage: { input_tokens: 4, output_tokens: 1, total_tokens: 5 } };
			const events = [
				{ type: "response.created", response: { ...response, status: "in_progress", output: [] } },
				{ type: "response.output_item.added", output_index: 0, item },
				{ type: "response.content_part.added", output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
				{ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "OK" },
				{ type: "response.output_item.done", output_index: 0, item: response.output[0] },
				{ type: "response.completed", response },
			];
			return new Response(events.map((e, i) => `event: ${e.type}\ndata: ${JSON.stringify({ ...e, sequence_number: i })}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
		}
		const chunk = { id: "mock", object: "chat.completion.chunk", created: 1, model: "test-model", choices: [{ index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: null }] };
		const end = { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 } };
		return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(end)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
	} });
	baseUrl = `http://127.0.0.1:${upstream.port}/v1`;
	cfg = { host: "0.0.0.0", port: 0, dataDir: dir, dbPath: join(dir, "db.sqlite"), token: "test-token", workspaceRoot: join(dir, "workspace"), logLevel: "silent" };
	app = await buildApp(cfg, { strictResponses: true });
});
afterAll(async () => { await app.close(); upstream.stop(true); rmSync(dir, { recursive: true, force: true }); });

describe("settings", () => {
	test("all configuration APIs require bearer authentication and never leak the token", async () => {
		for (const [method, path, payload] of [
			["GET", "/configuration", undefined],
			["PUT", "/configuration/providers/private", body()],
			["DELETE", "/configuration/providers/private", undefined],
			["PUT", "/configuration/defaults", { provider: "private", model: "test-model" }],
			["PUT", "/configuration/endpoint-default", { provider: "private", model: "test-model" }],
			["POST", "/configuration/test", { provider: "private", model: "test-model" }],
		] as const) {
			const r = await api(method, path, payload, false);
			expect(r.status).toBe(401);
			expect(JSON.stringify(r.body)).not.toContain("test-token");
		}
		expect((await api("GET", "/configuration?token=test-token", undefined, false)).status).toBe(401);
		expect((await api("GET", "/configuration")).status).toBe(200);
	});

	test("endpoint defaults have the same device and extension access as global defaults", async () => {
		const { body: pairing } = await api("POST", "/pairing");
		const redeemed = await app.server.inject({ method: "POST", url: "/pairing/redeem", payload: { code: pairing.code } });
		const authorization = `Bearer ${redeemed.json().token}`;
		const read = await app.server.inject({ method: "GET", url: "/configuration", headers: { authorization } });
		expect(read.statusCode).toBe(200);
		expect(read.json().endpointDefaults).toEqual([]);
		const provider = "device-endpoint";
		const selection = { provider, model: "test-model" };
		expect((await api("PUT", `/configuration/providers/${provider}`, body())).status).toBe(200);
		try {
			for (const url of ["/configuration/endpoint-default", "/configuration/defaults"]) {
				const saved = await app.server.inject({ method: "PUT", url, headers: { authorization }, payload: selection });
				expect(saved.statusCode).toBe(200);
				const denied = await app.server.inject({ method: "PUT", url, headers: { authorization: "Bearer test-token", [EXTENSION_CALLER_HEADER]: "test-extension" }, payload: selection });
				expect(denied.statusCode).toBe(403);
			}
			const config = await app.server.inject({ method: "GET", url: "/configuration", headers: { authorization } });
			expect(config.json().endpointDefaults).toEqual([selection]);
		} finally {
			await api("PUT", "/configuration/defaults", null);
			await api("PUT", "/configuration/endpoint-default", { provider, model: null });
			await api("DELETE", `/configuration/providers/${provider}`);
		}
	});

	test("a renamed OpenRouter connection marks Claude cache breakpoints, not proxies or unrelated models", async () => {
		const id = "my-router", path = `/configuration/providers/${id}`;
		const claude = { ...body().models[0]!, id: "anthropic/claude-test" };
		const payload = async (url: string, modelId: string, cacheRetention: "short" | "none" = "short") => {
			expect((await api("PUT", path, { ...body(), baseUrl: url, models: [claude, ...body().models] })).status).toBe(200);
			const model = app.sessions["registry"].models.getModel(id, modelId)!;
			if (model.api !== "openai-completions") throw Error("wrong api");
			let wire = "";
			await completions(model as Model<"openai-completions">, normalizeContext({ systemPrompt: "system", messages: [{ role: "user", content: "hello", timestamp: 1 }] }), {
				apiKey: "fixture", cacheRetention, maxRetries: 0,
				fetch: (async (_, init) => { wire = String(init?.body); return new Response(null, { status: 400 }); }) as typeof fetch,
			}).result();
			expect(wire).toContain("hello");
			return wire;
		};
		try {
			const router = "https://openrouter.ai/api/v1";
			expect(await payload(router, claude.id)).toContain('"cache_control":{"type":"ephemeral"}');
			expect(await payload(router, claude.id, "none")).not.toContain("cache_control");
			expect(await payload(router, "test-model")).not.toContain("cache_control");
			expect(await payload(baseUrl, claude.id)).not.toContain("cache_control");
		} finally { await api("DELETE", path); }
	});

	test("saved OpenAI and Azure models remain available to session and endpoint defaults", async () => {
		const registry = app.sessions["registry"].models;
		for (const provider of ["openai", "azure"]) {
			for (const model of ["gpt-5", "gpt-5-mini", "gpt-5-nano", "gpt-5-pro", "o3", "o3-pro"]) {
				const ref = { provider, model };
				expect(registry.getModel(provider, model)).toMatchObject({ id: model, provider, api: provider === "azure" ? "azure-openai-responses" : "openai-responses" });
				expect((await api("PUT", "/configuration/defaults", ref)).body.effectiveDefaults).toEqual(ref);
			}
			const ref = { provider, model: "o3-pro" };
			expect((await api("PUT", `/providers/${provider}/credential`, { key: "test-fixture" })).status).toBe(200);
			try {
				expect((await api("PUT", "/configuration/endpoint-default", ref)).body.endpointDefaults).toContainEqual(ref);
				const rows = (await api("GET", `/models?provider=${provider}`)).body.models;
				expect(rows.filter((m: Model<any>) => m.id === ref.model)).toMatchObject([{ provider, configured: true, available: true }]);
				expect(registry.getModelsOfType("chat", provider).filter(m => m.id === ref.model)).toHaveLength(1);
			} finally {
				await api("PUT", "/configuration/endpoint-default", { provider, model: null });
				await api("DELETE", `/providers/${provider}/credential`);
			}
			expect(registry.getModel(provider, "gpt-5-unlisted")).toBeUndefined();
		}
		expect((await api("PUT", "/configuration/defaults", null)).status).toBe(200);
	});

	test("validates endpoint, provider IDs, duplicate models and limits", async () => {
		for (const baseUrl of ["file:///etc/passwd", "http://user:secret@host/v1", "https://host/v1?key=secret", "not-url"]) {
			expect((await api("PUT", "/configuration/providers/invalid", { ...body(), baseUrl })).status).toBe(400);
		}
		// Standard provider names are ordinary user IDs now; nothing is reserved.
		const openai = await api("PUT", "/configuration/providers/openai", body());
		expect(openai.status).toBe(200);
		expect(openai.body.id).toBe("openai");
		expect(app.sessions["registry"].models.getModel("openai", "gpt-5")).toBeUndefined();
		expect((await api("GET", "/models?provider=openai")).body.models.map((m: any) => m.id)).toEqual(["test-model"]);
		expect((await api("DELETE", "/configuration/providers/openai")).status).toBe(200);
		expect(app.sessions["registry"].models.getModel("openai", "gpt-5")?.id).toBe("gpt-5");
		expect((await api("GET", "/models?provider=openai")).body.models.map((m: any) => m.id)).not.toContain("test-model"); // the built-in provider is back
		expect((await api("PUT", "/configuration/providers/Bad id", body())).status).toBe(400);
		expect((await api("PUT", "/configuration/providers/invalid", { ...body(), models: [body().models[0], body().models[0]] })).status).toBe(400);
		expect((await api("PUT", "/configuration/providers/invalid", { ...body(), models: [{ ...body().models[0], maxTokens: 99999 }] })).status).toBe(400);
		expect((await api("PUT", "/configuration/providers/invalid", { ...body(), key })).status).toBe(400);
	});

	test("an endpoint default keeps a reasoning strength the model offers", async () => {
		const provider = "endpoint-thinking";
		const set = (payload: unknown) => api("PUT", "/configuration/endpoint-default", payload);
		const models = [{ id: "think", contextWindow: 8192, maxTokens: 1024, reasoning: true, vision: false, thinkingLevels: ["low", "high"] }, body().models[0]];
		try {
			expect((await api("PUT", `/configuration/providers/${provider}`, { ...body(), models })).status).toBe(200);
			for (const bad of [{ model: "think", thinkingLevel: "medium" }, { model: "think", thinkingLevel: "ultra" }, { model: "think", thinkingLevel: null }, { model: "test-model", thinkingLevel: "low" }, { model: "test-model", thinkingLevel: "off" }]) {
				expect((await set({ provider, ...bad })).status).toBe(400);
			}
			expect((await set({ provider, model: "think", thinkingLevel: "high" })).body).toEqual({ endpointDefaults: [{ provider, model: "think", thinkingLevel: "high" }] });
			expect((await api("GET", "/configuration")).body.endpointDefaults).toEqual([{ provider, model: "think", thinkingLevel: "high" }]);
			// Picking again without a strength clears it.
			expect((await set({ provider, model: "think" })).body).toEqual({ endpointDefaults: [{ provider, model: "think" }] });
			// a speed the model does not take is refused; "automatic" (null) saves no speed
			expect((await set({ provider, model: "think", serviceTier: "priority" })).status).toBe(400);
			expect((await set({ provider, model: "think", serviceTier: "fastest" })).status).toBe(400);
			expect((await set({ provider, model: "think", thinkingLevel: "low", serviceTier: null })).body).toEqual({ endpointDefaults: [{ provider, model: "think", thinkingLevel: "low" }] });
			expect((await set({ provider, model: null, thinkingLevel: "high" })).body).toEqual({ endpointDefaults: [] });
		} finally {
			await set({ provider, model: null });
			await api("DELETE", `/configuration/providers/${provider}`);
		}
	});

	test("endpoint defaults validate model eligibility and only replace one endpoint", async () => {
		const a = { provider: "endpoint-a", model: "test-model" };
		const b = { provider: "endpoint-b", model: "other-model" };
		const set = (payload?: unknown) => api("PUT", "/configuration/endpoint-default", payload);
		const sample = body().models[0];
		try {
			expect((await api("PUT", `/configuration/providers/${a.provider}`, { ...body(), models: [sample, { ...sample, id: "disabled", disabled: true }, { ...sample, id: "image", imageGeneration: true }] })).status).toBe(200);
			expect((await api("PUT", `/configuration/providers/${b.provider}`, { ...body(), models: [{ ...sample, id: b.model }] })).status).toBe(200);
			for (const payload of [undefined, {}, { provider: a.provider }, { model: null }, { ...a, model: "" }, { ...a, provider: " " }, { ...a, profile: null },
				{ ...a, model: false }, { ...a, model: 0 }, { ...a, profile: "unexpected" }, { ...a, profile: "p".repeat(32) }, { ...a, model: "x".repeat(513) }, { ...a, provider: "x".repeat(129) },
				{ ...a, model: b.model }, { ...a, model: "disabled" }, { ...a, model: "image" }, { ...a, label: "not an ID" }]) {
				expect((await set(payload)).status).toBe(400);
			}
			const events: unknown[] = [];
			const unsubscribe = app.bus.subscribe((event) => { if (event.type === "configuration_updated") events.push(event.data); });
			try {
				expect((await Promise.all([set(a), set(b)])).map((r) => r.status)).toEqual([200, 200]);
				expect(events).toEqual([{ scope: "endpoint-default" }, { scope: "endpoint-default" }]);
			} finally { unsubscribe(); }
			expect((await api("GET", "/configuration")).body.endpointDefaults).toEqual([a, b]);
			expect((await api("PUT", `/configuration/providers/${a.provider}`, { ...body(), authRequired: true })).status).toBe(200);
			expect((await set(a)).status).toBe(400);
			expect((await api("GET", "/configuration")).body.endpointDefaults).toEqual([b]);
			for (let i = 0; i < 2; i++) expect((await set({ ...a, model: null })).body).toEqual({ endpointDefaults: [b] });
		} finally {
			await set({ ...a, model: null });
			await set({ ...b, model: null });
			await api("DELETE", `/configuration/providers/${a.provider}`);
			await api("DELETE", `/configuration/providers/${b.provider}`);
		}
	});

	test("keyless custom endpoint registers and runs actual inference", async () => {
		const saved = await api("PUT", "/configuration/providers/local-test", body());
		expect(saved.status).toBe(200);
		expect(saved.body.configured).toBe(true);
		expect(saved.body.hasStoredKey).toBe(false);
		const r = await api("POST", "/configuration/test", { provider: "local-test", model: "test-model" });
		expect(r.status).toBe(200);
		expect(r.body.ok).toBe(true);
		expect(r.body.text).toBe("OK");
		expect(requests.at(-1)!.path).toBe("/v1/chat/completions");
		expect(requests.at(-1)!.body.model).toBe("test-model");
	});

	test("Responses and Anthropic formats dispatch to their upstream APIs", async () => {
		for (const [id, format, suffix] of [["responses-test", "openai-responses", "/v1/responses"], ["anthropic-test", "anthropic-messages", "/v1/messages"]]) {
			expect((await api("PUT", `/configuration/providers/${id}`, { ...body(), api: format, baseUrl: format === "anthropic-messages" ? baseUrl.replace("/v1", "") : baseUrl })).status).toBe(200);
			const r = await api("POST", "/configuration/test", { provider: id, model: "test-model" });
			expect(r.body.ok).toBe(true);
			expect(r.body.text).toBe("OK");
			expect(requests.at(-1)!.path).toBe(suffix!);
			await api("DELETE", `/configuration/providers/${id}`);
		}
	});

	test("keys are used but never returned in configuration or events", async () => {
		await api("PUT", "/configuration/providers/local-test", { ...body(), authRequired: true });
		expect((await api("POST", "/configuration/test", { provider: "local-test", model: "test-model" })).body.ok).toBe(false);
		expect((await api("POST", "/sessions", { provider: "local-test", model: "test-model" })).status).toBe(400);
		expect((await api("PUT", "/providers/local-test/credential", { key })).status).toBe(200);
		const r = await api("POST", "/configuration/test", { provider: "local-test", model: "test-model" });
		expect(r.body.ok).toBe(true);
		expect(requests.at(-1)!.key).toBe(`Bearer ${key}`);
		const config = await api("GET", "/configuration");
		expect(config.body.providers.find((p: any) => p.id === "local-test").hasStoredKey).toBe(true);
		for (const path of ["/configuration", "/providers", "/events/history"]) {
			expect(JSON.stringify((await api("GET", path)).body)).not.toContain(key);
		}
	});

	test("default settings persist across restart and apply only to new sessions", async () => {
		expect((await api("PUT", "/configuration/providers/second-test", { ...body(), name: "Second test" })).status).toBe(200);
		const before = (await api("POST", "/sessions", { provider: "second-test", model: "test-model" })).body;
		expect(before.provider).toBe("second-test");
		expect((await api("PUT", "/configuration/defaults", { provider: "local-test", model: "test-model" })).status).toBe(200);
		const endpoint = { provider: "second-test", model: "test-model" };
		expect((await api("PUT", "/configuration/endpoint-default", endpoint)).body).toEqual({ endpointDefaults: [endpoint] });
		await app.close();
		app = await buildApp(cfg, { strictResponses: true });
		const c = (await api("GET", "/configuration")).body;
		expect(c.endpointDefaults).toEqual([endpoint]);
		expect(c.defaults.provider).toBe("local-test");
		expect(c.providers.map((p: any) => p.id)).toEqual(["local-test", "second-test"]);
		expect(c.providers.find((p: any) => p.id === "local-test").hasStoredKey).toBe(true);
		expect((await api("GET", `/sessions/${before.id}`)).body.provider).toBe("second-test");
		const after = (await api("POST", "/sessions", {})).body;
		expect(after.provider).toBe("local-test");
		expect((await api("POST", "/configuration/test", c.defaults)).body.ok).toBe(true);
		expect((await api("DELETE", "/configuration/providers/local-test")).status).toBe(409);
		expect((await api("PUT", "/configuration/providers/local-test", { ...body(), models: [{ ...body().models[0], id: "different" }] })).status).toBe(409);
		expect((await api("PUT", "/configuration/defaults", { provider: "not-real", model: "nope" })).status).toBe(400);
		expect((await api("PUT", "/configuration/defaults", null)).status).toBe(200);
		expect((await api("GET", "/configuration")).body.defaults).toBeNull();
		expect((await api("DELETE", "/configuration/providers/local-test")).status).toBe(409); // existing session
		expect((await api("DELETE", "/configuration/providers/second-test")).status).toBe(409); // existing session
		await api("DELETE", `/sessions/${after.id}`);
		await api("DELETE", `/sessions/${before.id}`);
		expect((await api("DELETE", "/configuration/providers/local-test")).status).toBe(200);
		expect((await api("DELETE", "/configuration/providers/second-test")).status).toBe(200);
		expect((await api("GET", "/models?provider=local-test")).body.models).toHaveLength(0);
		expect((await api("GET", "/models?provider=second-test")).body.models).toHaveLength(0);
		expect((await api("GET", "/configuration")).body.endpointDefaults).toEqual([]);
		expect((await api("PUT", "/configuration/endpoint-default", { ...endpoint, model: null })).body).toEqual({ endpointDefaults: [] });
		expect((await api("GET", "/configuration")).body.providers).toHaveLength(0);
	});

	test("saved provider updates refresh idle sessions", async () => {
		await api("PUT", "/configuration/providers/hot", body());
		const s = (await api("POST", "/sessions", { provider: "hot", model: "test-model" })).body;
		await app.sessions.send(s.id, { text: "one" });
		await app.sessions.idle();
		await api("PUT", "/configuration/providers/hot", { ...body(), baseUrl: baseUrl.replace("/v1", "/updated/v1") });
		await app.sessions.send(s.id, { text: "two" });
		await app.sessions.idle();
		expect(requests.at(-1)!.path).toBe("/updated/v1/chat/completions");
		await api("DELETE", `/sessions/${s.id}`);
		await api("DELETE", "/configuration/providers/hot");
	});

	test("connection failures are sanitized", async () => {
		await api("PUT", "/configuration/providers/fail", { ...body(), baseUrl: "http://127.0.0.1:1/v1" });
		const r = await api("POST", "/configuration/test", { provider: "fail", model: "test-model" });
		expect(r.status).toBe(200);
		expect(r.body.ok).toBe(false);
		expect(r.body.error).toContain("failed");
		await api("DELETE", "/configuration/providers/fail");
	});

	test("config honors data directory overrides", () => {
		const conf = loadConfig({ PIPAYA_DATA_DIR: dir, PIPAYA_TOKEN: "explicit-token-0123456789-abcdef" });
		expect(conf.dataDir).toBe(dir);
		expect(conf.workspaceRoot).toBe(join(dir, "workspace"));
		expect(conf.token).toBe("explicit-token-0123456789-abcdef");
	});
});

describe("listen address", () => {
	test("loopback unless PIPAYA_HOST says otherwise", () => {
		const d = mkdtempSync(join(tmpdir(), "pipaya-host-"));
		try {
			const env = { PIPAYA_DATA_DIR: d, PIPAYA_TOKEN: "listen-address-test-token-0123456789" };
			expect(loadConfig(env).host).toBe("127.0.0.1");
			expect(loadConfig({ ...env, PIPAYA_HOST: "  " }).host).toBe("127.0.0.1"); // an empty line in an env file is not an address
			expect(loadConfig({ ...env, PIPAYA_HOST: "0.0.0.0" }).host).toBe("0.0.0.0");
			expect(loadConfig({ ...env, PIPAYA_HOST: " 100.64.0.5 " }).host).toBe("100.64.0.5");
		} finally {
			rmSync(d, { recursive: true, force: true });
		}
	});
});

describe("PIPAYA_TOKEN strength", () => {
	test("a short explicit token is refused at startup", () => {
		const d = mkdtempSync(join(tmpdir(), "pipaya-tok-"));
		try {
			expect(() => loadConfig({ PIPAYA_DATA_DIR: d, PIPAYA_TOKEN: "short" })).toThrow("at least");
			expect(loadConfig({ PIPAYA_DATA_DIR: d }).token.length).toBeGreaterThanOrEqual(24);
		} finally {
			rmSync(d, { recursive: true, force: true });
		}
	});
});

const levelsOf = async (id: string) => (await api("GET", `/models?provider=${id}`)).body.models[0].thinkingLevels;

describe("reasoning strengths of a custom model", () => {
	const reasoning = (extra: object) => ({ ...body(), models: [{ id: "unknown-model-xyz", contextWindow: 8192, maxTokens: 1024, reasoning: true, vision: false, ...extra }] });

	test("native Claude 5.6 Messages use managed effort even with a custom provider, without changing Chat aliases", async () => {
		const provider = "lv-messages", path = `/configuration/providers/${provider}`;
		const save = (id: string, extra = {}) => api("PUT", path, { ...reasoning({ id, catalogId: null, ...extra }), api: "anthropic-messages" });
		for (const id of ["claude-opus-5-6", "claude-sonnet-5-6"]) {
			const rejected = await save(id, { defaultThinkingLevel: "off" });
			expect(rejected.status).toBe(400);
			expect(JSON.stringify(rejected.body.error)).toContain("must be one of Low, Medium, High, XHigh, Max");
			const saved = await save(id, { defaultThinkingLevel: "xhigh" });
			expect(saved.status).toBe(200);
			expect(saved.body.models[0].thinkingSource.levels).toEqual(["low", "medium", "high", "xhigh", "max"]);
			const model = app.sessions["registry"].models.getModel(provider, id)! as Model<"anthropic-messages">;
			expect(model).toMatchObject({ provider, baseUrl, contextWindow: 8192, maxTokens: 1024 });
			let wire: any;
			await messages(model, normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: 1 }] }), {
				apiKey: "fixture", maxRetries: 0, reasoning: "xhigh", temperature: 1,
				fetch: (async (_, init) => { wire = JSON.parse(String(init?.body)); return new Response(null, { status: 400 }); }) as typeof fetch,
			}).result();
			expect(wire.thinking).toMatchObject({ type: "adaptive", block_binding: { prefix_mismatch_behavior: "drop_block" } });
			expect(wire.thinking.budget_tokens).toBeUndefined();
			expect(wire.temperature).toBeUndefined();
			expect(wire.messages.at(-1).output_config.effort).toBe("xhigh");
			for (const strength of [undefined, "off", "minimal", "low", "max"] as const) {
				await messages(model, normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: 1 }] }), {
					apiKey: "fixture", maxRetries: 0, ...reasoningOption(strength, model),
					fetch: (async (_, init) => { wire = JSON.parse(String(init?.body)); return new Response(null, { status: 400 }); }) as typeof fetch,
				}).result();
				expect(wire.messages.at(-1).output_config.effort).toBe(strength === "max" ? "max" : "low");
			}
			expect((await api("POST", "/configuration/test", { provider, model: id })).body.ok).toBe(true);
			expect(requests.at(-1)!.body.messages.at(-1).output_config.effort).toBe("low");
			expect((await api("POST", "/llm/complete", { provider, model: id, input: "hello" })).body.text).toBe("OK");
			expect(requests.at(-1)!.body.messages.at(-1).output_config.effort).toBe("low");
			const system = app.sessions["systemModel"]!;
			const prev = system.get();
			try {
				system.set({ model: { provider, model: id } });
				expect(await system.complete("system", "title", 32)).toBe("OK");
				expect(requests.at(-1)!.body.messages.at(-1).output_config.effort).toBe("low");
			} finally { system.set(prev); }
			const session = await app.sessions.create({ provider, model: id, thinkingLevel: "high" });
			try {
				for (const text of ["first", "second", "third"]) {
					await app.sessions.send(session.id, { text });
					await app.sessions.idle();
				}
				expect(requests.at(-1)!.body.messages.at(-1).output_config.effort).toBe("high");
				expect((await api("POST", `/sessions/${session.id}/compact`, {})).status).toBe(200);
				expect(requests.at(-1)!.body.messages.at(-1).output_config.effort).toBe("low");
			} finally { await api("DELETE", `/sessions/${session.id}`); }
			expect((await save(id, { thinkingLevels: ["off", "low", "max"] })).body.models[0].thinkingSource.levels).toEqual(["low", "max"]);
		}
		for (const id of ["claude-opus-5.6", "claude-sonnet-5.6", "claude-opus-5-6"]) {
			expect((await api("PUT", path, reasoning({ id, catalogId: null, thinkingLevels: ["off", "high"] }))).status).toBe(200);
			expect(await levelsOf(provider)).toEqual(["off", "high"]);
			expect(app.sessions["registry"].models.getModel(provider, id)?.compat).toBeUndefined();
		}
	});

	test("not set: the default off..high", async () => {
		expect((await api("PUT", "/configuration/providers/lv-auto", reasoning({}))).status).toBe(200);
		expect(await levelsOf("lv-auto")).toEqual(["off", "minimal", "low", "medium", "high"]);
	});
	test("set by the owner: exactly those, even beyond the default", async () => {
		expect((await api("PUT", "/configuration/providers/lv-own", reasoning({ thinkingLevels: ["low", "high", "max"] }))).status).toBe(200);
		expect(await levelsOf("lv-own")).toEqual(["low", "high", "max"]);
	});
	test("an unknown level is rejected", async () => {
		expect((await api("PUT", "/configuration/providers/lv-bad", reasoning({ thinkingLevels: ["ultra"] }))).status).toBe(400);
	});
});

describe("where a model's reasoning strengths come from", () => {
	const put = (id: string, models: object[]) => api("PUT", `/configuration/providers/${id}`, { ...body(), models: models.map((m) => ({ contextWindow: 8192, maxTokens: 1024, vision: false, ...m })) });

	test("a name found in the catalog reports the catalog id it matched", async () => {
		const r = await put("src-cat", [{ id: "gpt-5", reasoning: true }]);
		expect(r.status).toBe(200);
		expect(r.body.models[0].thinkingSource).toEqual({ kind: "catalog", catalogId: "openai/gpt-5", levels: ["minimal", "low", "medium", "high"] });
	});
	test("the owner's own list is reported as custom, an unknown name as default", async () => {
		const r = await put("src-other", [{ id: "unknown-model-xyz", reasoning: true, thinkingLevels: ["low", "max"] }, { id: "unknown-model-abc", reasoning: true }, { id: "plain", reasoning: false }]);
		expect(r.body.models.map((m: any) => m.thinkingSource)).toEqual([
			{ kind: "custom", levels: ["low", "max"] },
			{ kind: "default", levels: ["off", "minimal", "low", "medium", "high"] },
			{ kind: "default", levels: [] },
		]);
	});
	test("an explicit OpenRouter match decides the strengths, not the name", async () => {
		const r = await put("src-pick", [{ id: "my-haiku", reasoning: true, catalogId: "anthropic/claude-haiku-5.5" }]);
		expect(r.status).toBe(200);
		expect(r.body.models[0].thinkingSource).toEqual({ kind: "catalog", catalogId: "anthropic/claude-haiku-5.5", levels: ["off", "low", "medium", "high", "xhigh", "max"] });
		expect(await levelsOf("src-pick")).toEqual(["off", "low", "medium", "high", "xhigh", "max"]);
	});
	test("a matched model keeps the owner's own strengths", async () => {
		const r = await put("src-pick-own", [{ id: "my-haiku-2", reasoning: true, catalogId: "anthropic/claude-haiku-5.5", thinkingLevels: ["low", "high"] }]);
		expect(r.body.models[0].thinkingSource).toEqual({ kind: "custom", catalogId: "anthropic/claude-haiku-5.5", levels: ["low", "high"] });
		expect(await levelsOf("src-pick-own")).toEqual(["low", "high"]);
	});
	test("a model measured against its real API reports the measured strengths", async () => {
		const r = await put("src-measured", [{ id: "mistral-large-4", reasoning: true }, { id: "claude-sonnet-4.5", reasoning: true }]);
		expect(r.body.models[0].thinkingSource).toMatchObject({ kind: "catalog", levels: ["low", "medium", "high"] });
		expect(r.body.models[1].thinkingSource).toEqual({ kind: "catalog", catalogId: "anthropic/claude-sonnet-4.5", levels: ["off", "minimal", "low", "medium", "high"] });
	});
	test("narrowing a matched model keeps off usable", async () => {
		const r = await put("src-narrow", [{ id: "my-opus", reasoning: true, catalogId: "anthropic/claude-opus-4.7", thinkingLevels: ["off", "high"] }]);
		expect(r.status).toBe(200);
		expect(await levelsOf("src-narrow")).toEqual(["off", "high"]);
	});
	test("catalogId null means manual: the name is not looked up", async () => {
		const r = await put("src-manual", [{ id: "claude-sonnet-5", reasoning: true, catalogId: null }]);
		expect(r.body.models[0].thinkingSource).toEqual({ kind: "default", levels: ["off", "minimal", "low", "medium", "high"] });
		expect(await levelsOf("src-manual")).toEqual(["off", "minimal", "low", "medium", "high"]);
	});
	test("a model can name the strength a new chat starts at", async () => {
		const r = await put("src-default", [{ id: "gpt-5", reasoning: true, defaultThinkingLevel: "high" }]);
		expect(r.status).toBe(200);
		const list = await api("GET", "/models?provider=src-default");
		expect(list.body.models[0].defaultThinkingLevel).toBe("high");
		const made = await api("POST", "/sessions", { title: "starter", provider: "src-default", model: "gpt-5" });
		expect(made.status).toBe(201);
		expect(made.body.thinkingLevel).toBe("high");
		const asked = await api("POST", "/sessions", { title: "asked", provider: "src-default", model: "gpt-5", thinkingLevel: "low" });
		expect(asked.body.thinkingLevel).toBe("low");
	});
	test("a default the model does not offer, or on a model without reasoning, is refused", async () => {
		expect((await put("src-default-bad", [{ id: "unknown-model-xyz", reasoning: true, defaultThinkingLevel: "ultra" }])).status).toBe(400);
		expect((await put("src-default-bad2", [{ id: "unknown-model-xyz", reasoning: true, thinkingLevels: ["low", "high"], defaultThinkingLevel: "max" }])).status).toBe(400);
		expect((await put("src-default-bad3", [{ id: "unknown-model-xyz", reasoning: false, defaultThinkingLevel: "low" }])).status).toBe(400);
	});
	test("a default that the picker lists for a catalog model is accepted, even when its map leaves the level out", async () => {
		// aion-3.0 has no minimal..high in its catalog map: pi-ai still offers them, so the default may be one of them
		const ok = await put("src-default-implied", [{ id: "aion-3.0", reasoning: true, catalogId: "aion-labs/aion-3.0", defaultThinkingLevel: "medium" }]);
		expect(ok.status).toBe(200);
		expect((await api("GET", "/models?provider=src-default-implied")).body.models[0].defaultThinkingLevel).toBe("medium");
	});
	test("GET /configuration reports the same", async () => {
		const found = (await api("GET", "/configuration")).body.providers.find((p: any) => p.id === "src-cat");
		expect(found.models[0].thinkingSource.catalogId).toBe("openai/gpt-5");
	});
});

describe("disabled upstream models", () => {
	test("a disabled model is hidden from the registry but kept in the connection", async () => {
		const b = { ...body(), models: [
			{ id: "keep", contextWindow: 8192, maxTokens: 1024, reasoning: false, vision: false },
			{ id: "off", contextWindow: 8192, maxTokens: 1024, reasoning: false, vision: false, fromUpstream: true, disabled: true },
		] };
		expect((await api("PUT", "/configuration/providers/offtest", b)).status).toBe(200);
		const list = (await api("GET", "/models?provider=offtest")).body as any;
		const ids = (Array.isArray(list) ? list : list.models).map((m: any) => m.id);
		expect(ids).toEqual(["keep"]);
		const cfg2 = (await api("GET", "/configuration")).body as any;
		const saved = cfg2.providers.find((p: any) => p.id === "offtest").models.map((m: any) => [m.id, m.disabled === true]);
		expect(saved).toEqual([["keep", false], ["off", true]]);
		await api("DELETE", "/configuration/providers/offtest");
	});
});

describe("default system prompt", () => {
	test("starts at built-in default, saves custom prompt, feeds new sessions & preview, and restores on null/empty/default", async () => {
		const initial = await api("GET", "/configuration/system-prompt");
		expect(initial.status).toBe(200);
		expect(initial.body).toEqual({ saved: null, effective: DEFAULT_SYSTEM_PROMPT, fallback: DEFAULT_SYSTEM_PROMPT });

		// Save a custom global default prompt
		const custom = "You are a terse Rust assistant.";
		const put = await api("PUT", "/configuration/system-prompt", { prompt: `  ${custom}  ` });
		expect(put.status).toBe(200);
		expect(put.body).toEqual({ saved: custom, effective: custom, fallback: DEFAULT_SYSTEM_PROMPT });

		// Preview context reflects the customized global default
		const preview = await api("GET", "/context");
		expect(preview.status).toBe(200);
		expect(preview.body.systemPrompt).toBe(custom);

		// Creating a session without systemPrompt uses the global default; explicit systemPrompt overrides it
		const sDefault = await api("POST", "/sessions", { title: "global-prompt" });
		expect(sDefault.status).toBe(201);
		expect(sDefault.body.systemPrompt).toBe(custom);

		const sExplicit = await api("POST", "/sessions", { title: "explicit-prompt", systemPrompt: "Session-specific prompt" });
		expect(sExplicit.status).toBe(201);
		expect(sExplicit.body.systemPrompt).toBe("Session-specific prompt");

		// Saving exact built-in default (even with whitespace) clears saved override so future updates apply
		const sameAsDefault = await api("PUT", "/configuration/system-prompt", { prompt: `\n${DEFAULT_SYSTEM_PROMPT}\n` });
		expect(sameAsDefault.status).toBe(200);
		expect(sameAsDefault.body).toEqual({ saved: null, effective: DEFAULT_SYSTEM_PROMPT, fallback: DEFAULT_SYSTEM_PROMPT });

		// Save custom again, then whitespace-only clears back to null
		await api("PUT", "/configuration/system-prompt", { prompt: custom });
		const blank = await api("PUT", "/configuration/system-prompt", { prompt: "   \n  " });
		expect(blank.status).toBe(200);
		expect(blank.body).toEqual({ saved: null, effective: DEFAULT_SYSTEM_PROMPT, fallback: DEFAULT_SYSTEM_PROMPT });

		// Explicit null restores default as well
		await api("PUT", "/configuration/system-prompt", { prompt: custom });
		const cleared = await api("PUT", "/configuration/system-prompt", { prompt: null });
		expect(cleared.status).toBe(200);
		expect(cleared.body.saved).toBeNull();

		// Rejects overlong prompt
		const tooLong = await api("PUT", "/configuration/system-prompt", { prompt: "a".repeat(100_001) });
		expect(tooLong.status).toBe(400);
	});
});
