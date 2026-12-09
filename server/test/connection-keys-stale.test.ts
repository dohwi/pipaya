import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import { Configuration } from "../src/configuration.ts";
import { SqliteCredentialStore } from "../src/credential-store.ts";
import { openDb } from "../src/db.ts";
import { createModelRegistry } from "../src/models.ts";
import type { Config } from "../src/config.ts";

/**
 * A session keeps the model object it started with. When the owner then moves the connection to another host (with a
 * new key and proxy), a request on that old object must not send the new key or go through the new proxy to the old
 * host — nor may the old host's keys follow the move. Both chat and images.
 */
let dir: string;
let oldHost: ReturnType<typeof Bun.serve>;
let newHost: ReturnType<typeof Bun.serve>;
let proxy: ReturnType<typeof Bun.serve>;
const hits: { host: string; key: string | null }[] = [];
let proxied = 0;
let config: Configuration;
let registry: ReturnType<typeof createModelRegistry>;

const sse = (key: string | null) => {
	const chunk = { id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: null }] };
	const end = { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] };
	void key;
	return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(end)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
};
const host = (name: string) => Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
	hits.push({ host: name, key: req.headers.get("authorization") });
	if (req.method === "GET") return Response.json({ data: [{ id: "m" }] });
	if (new URL(req.url).pathname.endsWith("/images/generations")) return Response.json({ data: [{ b64_json: "iVBORw0KGgo=" }] });
	return sse(req.headers.get("authorization"));
} });
const body = (baseUrl: string, extra: Record<string, unknown> = {}) => ({ name: "S", baseUrl, api: "openai-completions" as const, authRequired: true,
	models: [{ id: "m", contextWindow: 8192, maxTokens: 100, reasoning: false, vision: false }, { id: "img", contextWindow: 8192, maxTokens: 100, reasoning: false, vision: false, imageGeneration: true, imageApi: "openai-images" as const }], ...extra });

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "pipaya-stale-"));
	oldHost = host("old");
	newHost = host("new");
	proxy = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) { proxied++; return fetch(req.url, { method: req.method, headers: req.headers, body: req.method === "GET" ? undefined : await req.arrayBuffer() }); } });
	const db = openDb(join(dir, "db.sqlite"));
	const credentials = new SqliteCredentialStore(db);
	registry = createModelRegistry(credentials);
	config = new Configuration(db, { dataDir: dir, workspaceRoot: dir } as Config, registry, credentials);
});
afterAll(() => { config.close(); oldHost.stop(true); newHost.stop(true); proxy.stop(true); rmSync(dir, { recursive: true, force: true }); });

describe("a model kept from before a base URL change", () => {
	test("chat and images on the old model object send nothing; the new one uses the new key and proxy", async () => {
		const oldUrl = `http://127.0.0.1:${oldHost.port}/v1`;
		const newUrl = `http://localhost:${newHost.port}/v1`;
		await config.save("s", body(oldUrl, { keys: [{ key: "sk-old-00000000000" }] }));
		const heldChat = registry.models.getModel("s", "m") as Model<any>;
		const heldImage = registry.models.getModel("s", "img") as Model<any>;
		expect(heldChat.baseUrl).toBe(oldUrl);
		// the held model works before the move, with the old key
		const before = await registry.models.completeSimple(heldChat, { messages: [{ role: "user", content: "hi", timestamp: 0 }] }, {});
		expect(before.stopReason).toBe("stop");
		expect(hits.at(-1)).toEqual({ host: "old", key: "Bearer sk-old-00000000000" });

		await config.save("s", body(newUrl, { proxy: `http://127.0.0.1:${proxy.port}`, keys: [{ key: "sk-new-00000000000" }] }));
		const n = hits.length;
		const p = proxied;
		const stale = await registry.models.completeSimple(heldChat, { messages: [{ role: "user", content: "hi", timestamp: 0 }] }, {});
		expect(stale.stopReason).toBe("error");
		expect(stale.errorMessage).toContain("address changed");
		const { requestImages } = await import("../src/image-generation.ts");
		await expect(requestImages(registry, heldImage, "dot", [], AbortSignal.timeout(5000))).rejects.toThrow();
		expect(hits.length).toBe(n); // neither host saw a request
		expect(proxied).toBe(p); // and the new proxy was not used

		// the current model goes to the new host, with the new key, through the new proxy
		const fresh = registry.models.getModel("s", "m") as Model<any>;
		const ok = await registry.models.completeSimple(fresh, { messages: [{ role: "user", content: "hi", timestamp: 0 }] }, {});
		expect(ok.stopReason).toBe("stop");
		expect(hits.at(-1)).toEqual({ host: "new", key: "Bearer sk-new-00000000000" });
		expect(proxied).toBeGreaterThan(p);
	});

	test("moving away drops the old keys and the old primary key's proxy; a mask does not carry the old proxy password", async () => {
		const a = `http://127.0.0.1:${oldHost.port}/v1`;
		const b = `http://localhost:${oldHost.port}/v1`;
		await config.save("t", body(a, { proxy: "http://u:pw@127.0.0.1:1", keys: [{ key: "sk-a-0000000000000", proxy: "http://u:pw@127.0.0.1:2" }] }));
		// connection proxy kept across the move only as the owner left it; a mask for another proxy is refused
		await expect(config.save("t", body(b, { proxy: "http://u:********@10.9.9.9:1" }))).rejects.toThrow(/password/);
		const moved = await config.save("t", body(b));
		expect(moved.keys).toEqual([]);
		expect(config.keys.rows("t")).toEqual([]);
		// discover against another host with a mask never restores the saved password
		await expect(config.discover({ baseUrl: "http://10.9.9.9:1/v1", api: "openai-completions", providerId: "t", proxy: "http://u:********@127.0.0.1:1" })).rejects.toThrow(/password/);
	});

	test("discover with a typed key uses that row's own proxy first, and refuses a mask for it", async () => {
		const url = `http://127.0.0.1:${oldHost.port}/v1`;
		await config.save("d", body(url, { proxy: "http://127.0.0.1:9" })); // a dead connection proxy
		const p = proxied;
		const r = await config.discover({ baseUrl: url, api: "openai-completions", providerId: "d", apiKey: "sk-typed-000000000", keyProxy: `http://127.0.0.1:${proxy.port}` });
		expect(r.models).toEqual([{ id: "m" }]);
		expect(hits.at(-1)!.key).toBe("Bearer sk-typed-000000000");
		expect(proxied).toBe(p + 1);
		await expect(config.discover({ baseUrl: url, api: "openai-completions", providerId: "d", apiKey: "sk-typed-000000000", keyProxy: "http://u:********@127.0.0.1:1" })).rejects.toThrow(/password/);
	});
});
