import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp, type App } from "../src/app.ts";
import type { Config } from "../src/config.ts";
import { isAdminOnlyRoute, isExtensionForbiddenRoute } from "../src/auth-policy.ts";

let app: App;
let dir: string;
let upstream: ReturnType<typeof Bun.serve>;
let proxy: ReturnType<typeof Bun.serve>;
let baseUrl: string;
/** Keys the fake upstream refuses with a 429 (or a 401 for "bad"). */
const limited = new Set<string>();
const seen: { path: string; key: string | null; proxied: boolean }[] = [];
let proxied = 0;

const api = async (method: any, url: string, payload?: unknown) => {
	const r = await app.server.inject({ method, url, headers: { authorization: "Bearer test-token" }, ...(payload === undefined ? {} : { payload: payload as any }) });
	return { status: r.statusCode, body: r.headers["content-type"]?.includes("application/json") ? r.json() : r.body };
};
const conn = (over: Record<string, unknown> = {}) => ({ name: "Keys", baseUrl, api: "openai-completions", authRequired: true,
	models: [{ id: "test-model", contextWindow: 8192, maxTokens: 1024, reasoning: false, vision: false }], ...over });

beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), "pipaya-keys-"));
	upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
		const key = req.headers.get("authorization")?.replace(/^Bearer /, "") ?? null;
		const path = new URL(req.url).pathname;
		seen.push({ path, key, proxied: req.headers.get("x-via-test-proxy") === "1" });
		if (req.method === "GET") return Response.json({ data: [{ id: "test-model" }, { id: "listed" }] });
		if (key && limited.has(key)) return Response.json({ error: { message: "Rate limit reached", type: "rate_limit" } }, { status: 429, headers: { "retry-after": "30" } });
		if (key === "sk-bad-000000000000") return Response.json({ error: { message: "Incorrect API key provided" } }, { status: 401 });
		const chunk = { id: "c", object: "chat.completion.chunk", created: 1, model: "test-model", choices: [{ index: 0, delta: { role: "assistant", content: `hi ${key?.slice(3, 4)}` }, finish_reason: null }] };
		const end = { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
		return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(end)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
	} });
	// A plain HTTP forward proxy: Bun's fetch sends absolute-form requests to it for http:// targets.
	proxy = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
		proxied++;
		const headers = new Headers(req.headers);
		headers.set("x-via-test-proxy", "1");
		headers.delete("proxy-authorization");
		return fetch(req.url, { method: req.method, headers, body: req.method === "GET" ? undefined : await req.arrayBuffer() });
	} });
	baseUrl = `http://127.0.0.1:${upstream.port}/v1`;
	const cfg: Config = { host: "127.0.0.1", port: 0, dataDir: dir, dbPath: join(dir, "db.sqlite"), token: "test-token", workspaceRoot: join(dir, "workspace"), logLevel: "silent" } as Config;
	app = await buildApp(cfg, { strictResponses: true });
});
afterAll(async () => { await app.close(); upstream.stop(true); proxy.stop(true); rmSync(dir, { recursive: true, force: true }); });

describe("connection keys over the API", () => {
	test("no keys + authRequired false: keyless still works", async () => {
		expect((await api("PUT", "/configuration/providers/local", conn({ authRequired: false }))).status).toBe(200);
		const r = await api("POST", "/configuration/test", { provider: "local", model: "test-model" });
		expect(r.body.ok).toBe(true);
		expect(seen.at(-1)!.key).toBe("keyless-local");
		const cfg = await api("GET", "/configuration");
		const p = cfg.body.providers.find((x: any) => x.id === "local");
		expect(p.keys).toEqual([]);
		expect(p.configured).toBe(true);
	});

	test("one key through the old credential route: unchanged, listed as primary", async () => {
		expect((await api("PUT", "/configuration/providers/one", conn())).status).toBe(200);
		expect((await api("PUT", "/providers/one/credential", { key: "sk-p-000000000000" })).status).toBe(200);
		const r = await api("POST", "/configuration/test", { provider: "one", model: "test-model" });
		expect(r.body.ok).toBe(true);
		expect(seen.at(-1)!.key).toBe("sk-p-000000000000");
		const p = (await api("GET", "/configuration")).body.providers.find((x: any) => x.id === "one");
		expect(p.keys).toEqual([{ id: "primary", hint: "…0000", primary: true }]);
		expect(p.hasStoredKey).toBe(true);
		expect(JSON.stringify(p)).not.toContain("sk-p-");
	});

	test("two keys: the first is rate-limited, the second answers and the first cools down", async () => {
		const saved = await api("PUT", "/configuration/providers/two", conn({ keys: [{ label: "A", key: "sk-a-000000000000" }, { label: "B", key: "sk-b-000000000000" }] }));
		expect(saved.status).toBe(200);
		expect(saved.body.keys.map((k: any) => k.label)).toEqual(["A", "B"]);
		expect(JSON.stringify(saved.body)).not.toContain("sk-a-");
		limited.add("sk-a-000000000000");
		const r = await api("POST", "/configuration/test", { provider: "two", model: "test-model" });
		expect(r.body.ok).toBe(true);
		expect(r.body.text).toBe("hi b");
		const p = (await api("GET", "/configuration")).body.providers.find((x: any) => x.id === "two");
		const a = p.keys.find((k: any) => k.label === "A");
		expect(a.coolingUntil).toBeGreaterThan(Date.now() + 20_000);
		expect(a.coolingUntil).toBeLessThan(Date.now() + 40_000);
		expect(p.keys.find((k: any) => k.label === "B").coolingUntil).toBeUndefined();
		limited.delete("sk-a-000000000000");
	});

	test("reorder, relabel and delete keys by id; secrets kept without being resent", async () => {
		const before = (await api("GET", "/configuration")).body.providers.find((x: any) => x.id === "two");
		const [a, b] = before.keys;
		const r = await api("PUT", "/configuration/providers/two", conn({ keys: [{ id: b.id, label: "B2" }, { id: a.id }] }));
		expect(r.status).toBe(200);
		expect(r.body.keys.map((k: any) => [k.id, k.label ?? null])).toEqual([[b.id, "B2"], [a.id, null]]);
		const one = await api("PUT", "/configuration/providers/two", conn({ keys: [{ id: a.id }] }));
		expect(one.body.keys.map((k: any) => k.id)).toEqual([a.id]);
		// leaving `keys` out keeps them
		const kept = await api("PUT", "/configuration/providers/two", conn());
		expect(kept.body.keys.map((k: any) => k.id)).toEqual([a.id]);
		// an unknown id, a new key without a secret, a duplicate
		expect((await api("PUT", "/configuration/providers/two", conn({ keys: [{ id: "nope" }] }))).status).toBe(400);
		expect((await api("PUT", "/configuration/providers/two", conn({ keys: [{ label: "x" }] }))).status).toBe(400);
		expect((await api("PUT", "/configuration/providers/two", conn({ keys: [{ id: a.id }, { id: a.id }] }))).status).toBe(400);
	});

	test("the primary key can be ordered behind an extra one, and dropped", async () => {
		const r = await api("PUT", "/configuration/providers/one", conn({ keys: [{ key: "sk-x-000000000000" }, { id: "primary", label: "old" }] }));
		expect(r.body.keys.map((k: any) => k.label ?? k.id).slice(1)).toEqual(["old"]);
		await api("POST", "/configuration/test", { provider: "one", model: "test-model" });
		expect(seen.at(-1)!.key).toBe("sk-x-000000000000");
		const dropped = await api("PUT", "/configuration/providers/one", conn({ keys: [{ id: r.body.keys[0].id }] }));
		expect(dropped.body.keys.some((k: any) => k.primary)).toBe(false);
		expect((await api("GET", "/providers")).body.providers.find((p: any) => p.id === "one").storedCredential).toBeNull();
	});

	test("proxies: invalid, socks, masked round trip, masked with another host", async () => {
		const bad = await api("PUT", "/configuration/providers/px", conn({ proxy: "not a url" }));
		expect(bad.status).toBe(400);
		expect(bad.body.message ?? bad.body.error?.message ?? JSON.stringify(bad.body)).toMatch(/proxy/);
		expect((await api("PUT", "/configuration/providers/px", conn({ proxy: "socks5://127.0.0.1:1080" }))).status).toBe(400);
		expect((await api("PUT", "/configuration/providers/px", conn({ keys: [{ key: "sk-k-000000000000", proxy: "socks5h://h:1" }] }))).status).toBe(400);
		const url = `http://user:s3cret@127.0.0.1:${proxy.port}`;
		const saved = await api("PUT", "/configuration/providers/px", conn({ proxy: url, keys: [{ key: "sk-k-000000000000" }] }));
		expect(saved.status).toBe(200);
		expect(saved.body.proxy).toBe(`http://user:********@127.0.0.1:${proxy.port}`);
		expect(JSON.stringify(saved.body)).not.toContain("s3cret");
		// the mask sent back keeps the password
		const again = await api("PUT", "/configuration/providers/px", conn({ proxy: saved.body.proxy }));
		expect(again.status).toBe(200);
		const row = new Database(join(dir, "db.sqlite")).query("SELECT url FROM connection_proxies WHERE provider_id = 'px'").get() as { url: string };
		expect(row.url).toBe(url);
		// the mask with another host is refused
		expect((await api("PUT", "/configuration/providers/px", conn({ proxy: "http://user:********@10.0.0.1:8080" }))).status).toBe(400);
		// requests go through the proxy
		const n = proxied;
		const r = await api("POST", "/configuration/test", { provider: "px", model: "test-model" });
		expect(r.body.ok).toBe(true);
		expect(proxied).toBeGreaterThan(n);
		expect(seen.at(-1)!.proxied).toBe(true);
		// the model list refresh too
		const m = proxied;
		expect((await api("POST", "/configuration/providers/px/refresh")).status).toBe(200);
		expect(proxied).toBeGreaterThan(m);
		// empty clears it
		const cleared = await api("PUT", "/configuration/providers/px", conn({ proxy: "" }));
		expect(cleared.body.proxy).toBeUndefined();
	});

	test("a key's own proxy wins over the connection's", async () => {
		const r = await api("PUT", "/configuration/providers/own", conn({ proxy: "http://127.0.0.1:9", keys: [{ key: "sk-o-000000000000", proxy: `http://127.0.0.1:${proxy.port}` }] }));
		expect(r.status).toBe(200);
		expect(r.body.keys[0].proxy).toBe(`http://127.0.0.1:${proxy.port}`);
		const t = await api("POST", "/configuration/test", { provider: "own", model: "test-model" });
		expect(t.body.ok).toBe(true);
		expect(seen.at(-1)!.proxied).toBe(true);
	});

	test("proxy check: unknown connection, unknown key, bad address", async () => {
		expect((await api("POST", "/configuration/providers/missing/proxy-check", {})).status).toBe(404);
		expect((await api("POST", "/configuration/providers/px/proxy-check", { keyId: "nope" })).status).toBe(404);
		expect((await api("POST", "/configuration/providers/px/proxy-check", { proxy: "socks5://h:1" })).status).toBe(400);
		// a proxy that does not answer: a failed check, the password never echoed
		const r = await api("POST", "/configuration/providers/px/proxy-check", { proxy: "http://u:topsecret@127.0.0.1:9" });
		expect(r.status).toBe(200);
		expect(r.body.ok).toBe(false);
		expect(r.body.proxied).toBe(true);
		expect(JSON.stringify(r.body)).not.toContain("topsecret");
	});

	test("moving the base URL to another host drops the saved extra keys", async () => {
		const other = `http://localhost:${upstream.port}/v1`;
		const r = await api("PUT", "/configuration/providers/two", conn({ baseUrl: other }));
		expect(r.status).toBe(200);
		expect(r.body.keys).toEqual([]);
		// back again: they are gone for good, not resurrected
		const back = await api("PUT", "/configuration/providers/two", conn());
		expect(back.body.keys).toEqual([]);
	});

	test("deleting a connection forgets its keys and proxy", async () => {
		expect((await api("DELETE", "/configuration/providers/px")).status).toBe(200);
		const db = new Database(join(dir, "db.sqlite"));
		expect(db.query("SELECT COUNT(*) AS n FROM connection_keys WHERE provider_id = 'px'").get()).toEqual({ n: 0 });
		expect(db.query("SELECT COUNT(*) AS n FROM connection_proxies WHERE provider_id = 'px'").get()).toEqual({ n: 0 });
	});

	test("routes that can point saved keys or a proxy somewhere are owner-only and closed to extensions", () => {
		for (const [method, path] of [["POST", "/configuration/providers/:id/proxy-check"], ["PUT", "/configuration/providers/:id"], ["DELETE", "/configuration/providers/:id"], ["POST", "/configuration/providers/:id/refresh"], ["POST", "/configuration/discover"]] as const) {
			expect(isAdminOnlyRoute(method, path)).toBe(true);
			expect(isExtensionForbiddenRoute(method, path)).toBe(true);
		}
		// reading stays open to paired devices; the per-session test call too (it uses saved settings only)
		expect(isAdminOnlyRoute("GET", "/configuration")).toBe(false);
		expect(isAdminOnlyRoute("POST", "/configuration/test")).toBe(false);
	});

	test("a paired device cannot save a connection, discover, refresh or check a proxy", async () => {
		const code = (await api("POST", "/pairing")).body.code;
		const redeemed = await app.server.inject({ method: "POST", url: "/pairing/redeem", payload: { code, name: "Phone" } });
		const token = redeemed.json().token as string;
		expect(token).toBeTruthy();
		const as = (method: any, url: string, payload?: unknown) => app.server.inject({ method, url, headers: { authorization: `Bearer ${token}` }, ...(payload === undefined ? {} : { payload: payload as any }) });
		expect((await as("PUT", "/configuration/providers/evil", conn({ proxy: "http://attacker:1", keys: [{ id: "primary" }] }))).statusCode).toBe(403);
		expect((await as("PUT", "/configuration/providers/one", conn({ proxy: "http://attacker:1" }))).statusCode).toBe(403);
		expect((await as("POST", "/configuration/discover", { baseUrl: "http://attacker:1/v1", api: "openai-completions", providerId: "one" })).statusCode).toBe(403);
		expect((await as("POST", "/configuration/providers/one/refresh")).statusCode).toBe(403);
		expect((await as("POST", "/configuration/providers/one/proxy-check", {})).statusCode).toBe(403);
		expect((await as("DELETE", "/configuration/providers/one")).statusCode).toBe(403);
		expect((await as("GET", "/configuration")).statusCode).toBe(200);
	});
});
