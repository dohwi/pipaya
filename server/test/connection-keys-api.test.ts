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

/* ---------- per-key request limits: keys[].maxConcurrent ---------- */

/*
 * Its own app, its own fake upstream and its own data directory, so this block depends on nothing above: it can run (or
 * fail) on its own, and afterwards the app is closed, the fake stopped and the temp dir removed. No real account, no
 * real endpoint: every request goes to the local fixture below.
 */
const CAP_MODEL = { id: "cap-model", contextWindow: 8192, maxTokens: 1024, reasoning: false, vision: false };
/** Fake secrets: only their last four characters may ever come back (as the hint). */
const CAP_PRIMARY = "sk-cap1-aaaaaaaaaaaa";
const CAP_EXTRA = "sk-cap2-bbbbbbbbbbbb";
/** How long the fixture holds a request, so overlapping calls really overlap. */
const CAP_HOLD_MS = 80;

const capSse = (model: string) => {
	const chunk = { id: "cap", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] };
	const end = { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
	return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(end)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
};

describe("per-key request limits (keys[].maxConcurrent)", () => {
	let own: App;
	let root: string;
	let fake: ReturnType<typeof Bun.serve>;
	let fakeBase: string;
	let activeTotal = 0;
	let peakTotal = 0;
	const activeByKey = new Map<string, number>();
	const servedByKey = new Map<string, number>();
	const peakByKey = new Map<string, number>();

	const call = async (method: any, url: string, payload?: unknown) => {
		const r = await own.server.inject({ method, url, headers: { authorization: "Bearer test-token" }, ...(payload === undefined ? {} : { payload: payload as any }) });
		return { status: r.statusCode, body: r.headers["content-type"]?.includes("application/json") ? r.json() : r.body };
	};
	const capsConn = (over: Record<string, unknown> = {}) => ({ name: "Caps", baseUrl: fakeBase, api: "openai-completions", authRequired: true, models: [CAP_MODEL], ...over });
	const save = (id: string, keys?: unknown) => call("PUT", `/configuration/providers/${id}`, capsConn(keys === undefined ? {} : { keys }));
	const listed = async (id: string) => (await call("GET", "/configuration")).body.providers.find((p: any) => p.id === id);
	const complete = (provider: string, input: string) => call("POST", "/llm/complete", { provider, model: CAP_MODEL.id, input });
	const resetTally = () => { activeTotal = 0; peakTotal = 0; activeByKey.clear(); peakByKey.clear(); servedByKey.clear(); };

	beforeAll(async () => {
		root = mkdtempSync(join(tmpdir(), "pipaya-key-caps-"));
		fake = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
			const path = new URL(req.url).pathname;
			if (!path.endsWith("/chat/completions")) return new Response("not found", { status: 404 });
			await req.json().catch(() => null);
			const key = req.headers.get("authorization")?.replace(/^Bearer /, "") ?? "none";
			const now = (activeByKey.get(key) ?? 0) + 1;
			activeByKey.set(key, now);
			peakByKey.set(key, Math.max(peakByKey.get(key) ?? 0, now));
			servedByKey.set(key, (servedByKey.get(key) ?? 0) + 1);
			activeTotal++;
			peakTotal = Math.max(peakTotal, activeTotal);
			try {
				await Bun.sleep(CAP_HOLD_MS);
			} finally {
				activeTotal--;
				activeByKey.set(key, (activeByKey.get(key) ?? 1) - 1);
			}
			return capSse(CAP_MODEL.id);
		} });
		fakeBase = `http://127.0.0.1:${fake.port}/v1`;
		const cfg: Config = { host: "127.0.0.1", port: 0, dataDir: root, dbPath: join(root, "db.sqlite"), token: "test-token", workspaceRoot: join(root, "workspace"), logLevel: "silent" } as Config;
		own = await buildApp(cfg, { strictResponses: true, home: join(root, "home"), builtinSkills: false, extensionDirs: [] });
	});
	afterAll(async () => {
		await own.close();
		fake.stop(true);
		rmSync(root, { recursive: true, force: true });
	});

	test("an older provider draft cannot drop a newly added key or undo a cap change", async () => {
		const id = "stale-key-list";
		const opened = (await save(id, [])).body;
		const path = `/configuration/providers/${id}`;
		const added = (await save(id, [{ key: CAP_EXTRA, maxConcurrent: 1 }])).body;
		const row = added.keys[0].id;
		const stale = (modelRevision: string) => call("PUT", path, capsConn({ modelRevision, keys: [] }));
		expect((await stale(opened.modelRevision)).status).toBe(409);
		const revised = (await save(id, [{ id: row, maxConcurrent: 2 }])).body;
		expect((await stale(added.modelRevision)).status).toBe(409);
		expect((await listed(id)).keys).toMatchObject([{ id: row, maxConcurrent: 2 }]);
		expect((await call("PUT", `/providers/${id}/credential`, { key: CAP_PRIMARY })).status).toBe(200);
		expect((await stale(revised.modelRevision)).status).toBe(409);
		const current = await listed(id);
		expect(current.keys).toHaveLength(2);
		const { cooldowns } = (own.sessions as any).toolSettings.keys;
		cooldowns.mark(id, row, 60_000);
		expect((await listed(id)).modelRevision).toBe(current.modelRevision);
		const changed = await call("PUT", path, capsConn({ proxy: "http://proxy.invalid:3128", modelRevision: current.modelRevision }));
		expect(changed.status).toBe(200);
		expect((await stale(current.modelRevision)).status).toBe(409);
		const routed = await call("PUT", path, capsConn({ keys: [{ id: row, proxy: "http://key-proxy.invalid:3128" }, { id: "primary" }] }));
		expect(routed.status).toBe(200);
		expect((await stale(changed.body.modelRevision)).status).toBe(409);
		expect((await stale(routed.body.modelRevision)).status).toBe(200);
	});

	test("replacing a rejected extra key clears only its cooldown and legacy edits retain rotation", async () => {
		const id = "caps-replaced", path = `/configuration/providers/${id}`;
		const { body } = await call("PUT", path, capsConn({ keyRoundRobin: true, keys: [{ key: CAP_EXTRA }, { key: CAP_PRIMARY }] }));
		const [a, b] = body.keys.map((k: { id: string }) => k.id);
		const { cooldowns } = (own.sessions as any).toolSettings.keys;
		for (const slot of [a, b]) cooldowns.mark(id, slot, 60_000);
		const edited = await save(id, [{ id: b }, { id: a, key: "replacement-fixture" }]);
		expect(edited.body.keys[0].coolingUntil).toBeGreaterThan(Date.now());
		expect(edited.body.keys[1].coolingUntil).toBeUndefined();
		expect(edited.body.keyRoundRobin).toBe(true);
		expect((await call("PUT", path, capsConn({ keyRoundRobin: false }))).body.keyRoundRobin).toBeFalsy();
	});

	test("a direct primary write wakes requests blocked behind a full extra key", async () => {
		const id = "caps-wake";
		const { body } = await save(id, [{ key: CAP_EXTRA, maxConcurrent: 1 }]);
		const { capacity, cooldowns } = (own.sessions as any).toolSettings.keys;
		cooldowns.mark(id, "primary", 60_000);
		const release = capacity.take(id, body.keys[0].id, 1);
		const queued = complete(id, "waiting for primary");
		try {
			for (let i = 0; i < 100 && !capacity.waiters.has(id); i++) await Bun.sleep(5);
			expect(capacity.waiters.has(id)).toBe(true);
			expect((await call("PUT", `/providers/${id}/credential`, { key: CAP_PRIMARY })).status).toBe(200);
			expect(capacity.waiters.has(id)).toBe(false);
			expect(cooldowns.get(id, "primary")).toBeUndefined();
			expect((await queued).status).toBe(200);
		} finally {
			release();
			await queued;
		}
	});

	test("deleting the only key wakes the waiter without sending the old credential", async () => {
		const id = "caps-delete";
		expect((await save(id, [{ id: "primary", key: CAP_PRIMARY, maxConcurrent: 1 }])).status).toBe(200);
		const { capacity, cooldowns } = (own.sessions as any).toolSettings.keys;
		const release = capacity.take(id, "primary", 1);
		resetTally();
		const queued = complete(id, "withdrawn");
		try {
			for (let i = 0; i < 100 && !capacity.waiters.has(id); i++) await Bun.sleep(5);
			expect(capacity.waiters.has(id)).toBe(true);
			cooldowns.mark(id, "primary", 60_000);
			expect((await call("DELETE", `/providers/${id}/credential`)).status).toBe(200);
			expect(capacity.waiters.has(id)).toBe(false);
			expect(cooldowns.get(id, "primary")).toBeUndefined();
			expect((await queued).status).not.toBe(200);
			expect(servedByKey.size).toBe(0);
		} finally {
			release();
			await queued;
		}
	});

	test("a failed primary write rolls back metadata, order and caps together and permits retry", async () => {
		const id = "caps-rollback";
		const { body: original } = await save(id, [{ id: "primary", key: CAP_PRIMARY, maxConcurrent: 1 }, { key: CAP_EXTRA, maxConcurrent: 2 }]);
		const db = new Database(join(root, "db.sqlite"));
		const change = () => call("PUT", `/configuration/providers/${id}`, capsConn({ name: "Updated", keyRoundRobin: true,
			keys: [{ id: original.keys[1].id, maxConcurrent: 4 }, { id: "primary", key: CAP_EXTRA, maxConcurrent: 3 }] }));
		try {
			db.run(`CREATE TRIGGER reject_cap_write BEFORE INSERT ON credentials WHEN NEW.provider_id = 'caps-rollback'
				BEGIN SELECT RAISE(ABORT, 'simulated storage failure'); END`);
			expect((await change()).status).toBe(500);
			expect(await listed(id)).toEqual(original);
		} finally {
			db.run("DROP TRIGGER IF EXISTS reject_cap_write");
			db.close();
		}
		expect((await change()).status).toBe(200);
		expect((await listed(id)).keys.map((k: { maxConcurrent: number }) => k.maxConcurrent)).toEqual([4, 3]);
	});

	test("a key's cap is saved at its bounds (1 and 64) and out-of-range values are refused", async () => {
		const bounds = await save("caps-v", [{ id: "primary", key: CAP_PRIMARY, maxConcurrent: 1 }, { key: CAP_EXTRA, maxConcurrent: 64 }]);
		expect(bounds.status).toBe(200);
		expect(bounds.body.keys.map((k: any) => k.maxConcurrent)).toEqual([1, 64]);
		const extra = bounds.body.keys[1].id;
		for (const bad of [0, 65, -1, 1.5, "2", true]) {
			expect((await save("caps-v", [{ key: "sk-new-cccccccccccc", maxConcurrent: bad }])).status).toBe(400);
			expect((await save("caps-v", [{ id: extra, maxConcurrent: bad }])).status).toBe(400);
			expect((await save("caps-v", [{ id: "primary", key: CAP_PRIMARY, maxConcurrent: bad }])).status).toBe(400);
		}
		// a refused save writes nothing
		expect((await listed("caps-v")).keys.map((k: any) => [k.id, k.maxConcurrent])).toEqual([["primary", 1], [extra, 64]]);
	});

	test("created with a 1-key and a 2-key: listed in order, reordered by id, secrets never echoed", async () => {
		const created = await call("PUT", "/configuration/providers/caps-c", capsConn({ keys: [{ id: "primary", key: CAP_PRIMARY, maxConcurrent: 1 }, { key: CAP_EXTRA, maxConcurrent: 2 }] }));
		expect(created.status).toBe(200);
		const [primary, extra] = created.body.keys;
		expect(primary).toMatchObject({ id: "primary", primary: true, hint: "…aaaa", maxConcurrent: 1 });
		expect(extra.hint).toBe("…bbbb");
		expect(extra.maxConcurrent).toBe(2);
		expect(JSON.stringify(created.body)).not.toContain("sk-cap1-");
		expect(JSON.stringify(created.body)).not.toContain("sk-cap2-");
		expect(JSON.stringify(created.body)).not.toContain("aaaaaaaaaaaa");
		expect(JSON.stringify(created.body)).not.toContain("bbbbbbbbbbbb");

		const got = await listed("caps-c");
		expect(got.keys.map((k: any) => [k.id, k.maxConcurrent])).toEqual([["primary", 1], [extra.id, 2]]);
		expect(JSON.stringify(got)).not.toContain("sk-cap");

		// reorder by id: each cap stays with its key, and a header left out keeps the saved cap
		const moved = await save("caps-c", [{ id: extra.id, maxConcurrent: 3 }, { id: "primary" }]);
		expect(moved.status).toBe(200);
		expect(moved.body.keys.map((k: any) => [k.id, k.maxConcurrent])).toEqual([[extra.id, 3], ["primary", 1]]);
		expect((await listed("caps-c")).keys.map((k: any) => [k.id, k.maxConcurrent])).toEqual([[extra.id, 3], ["primary", 1]]);
		expect(JSON.stringify(moved.body)).not.toContain("sk-cap");
	});

	test("a new connection cannot overwrite an existing key list, even with concurrent creates", async () => {
		const path = "/configuration/providers/caps-create";
		const create = () => call("PUT", path, capsConn({ createOnly: true, keys: [{ id: "primary", key: CAP_PRIMARY, maxConcurrent: 3 }, { key: CAP_EXTRA, maxConcurrent: 5 }] }));
		expect((await Promise.all([create(), create()])).map(r => r.status).sort()).toEqual([200, 409]);
		const original = await listed("caps-create");
		expect(original).not.toHaveProperty("createOnly");
		expect((await call("PUT", path, capsConn({ createOnly: true, keys: [] }))).status).toBe(409);
		expect((await listed("caps-create")).keys).toEqual(original.keys);
	});

	test("a retyped primary on another origin takes the displayed cap, never the previous secret", async () => {
		const saved = await save("caps-move", [{ id: "primary", key: CAP_PRIMARY, maxConcurrent: 3 }, { key: CAP_EXTRA }]);
		expect(saved.status).toBe(200);
		const moved = await call("PUT", "/configuration/providers/caps-move", capsConn({ baseUrl: fakeBase.replace("127.0.0.1", "localhost"), keys: [{ id: "primary", key: CAP_EXTRA, maxConcurrent: 3 }, { id: saved.body.keys[1].id }] }));
		expect(moved.status).toBe(200);
		expect((await listed("caps-move")).keys).toEqual([{ id: "primary", primary: true, hint: "…bbbb", maxConcurrent: 3 }]);
	});

	test("null clears a cap and an unlimited key is listed without the field", async () => {
		const created = await save("caps-n", [{ id: "primary", key: CAP_PRIMARY, maxConcurrent: 1 }, { key: CAP_EXTRA, maxConcurrent: 2 }]);
		expect(created.status).toBe(200);
		const extra = created.body.keys[1].id;

		const cleared = await save("caps-n", [{ id: extra, maxConcurrent: null }, { id: "primary" }]);
		expect(cleared.status).toBe(200);
		expect(cleared.body.keys[0]).toMatchObject({ id: extra });
		expect(cleared.body.keys[0]).not.toHaveProperty("maxConcurrent");
		expect(cleared.body.keys[1]).toMatchObject({ id: "primary", maxConcurrent: 1 });

		const got = await listed("caps-n");
		expect(got.keys[0]).not.toHaveProperty("maxConcurrent");
		expect(got.keys[1].maxConcurrent).toBe(1);

		// nothing said again: the cleared key stays unlimited, the capped one keeps its cap
		const kept = await save("caps-n", [{ id: extra }, { id: "primary" }]);
		expect(kept.body.keys[0]).not.toHaveProperty("maxConcurrent");
		expect(kept.body.keys[1].maxConcurrent).toBe(1);
		// `keys` left out of the save changes nothing about them
		const untouched = await save("caps-n");
		expect(untouched.body.keys[0]).not.toHaveProperty("maxConcurrent");
		expect(untouched.body.keys[1].maxConcurrent).toBe(1);
	});

	test("three requests at once: one runs on the 1-key, the other two on the 2-key", async () => {
		const created = await save("caps-par", [{ id: "primary", key: CAP_PRIMARY, maxConcurrent: 1 }, { key: CAP_EXTRA, maxConcurrent: 2 }]);
		expect(created.status).toBe(200);
		resetTally();
		const rs = await Promise.all([0, 1, 2].map((i) => complete("caps-par", `parallel ${i}`)));
		expect(rs.map((r) => r.status)).toEqual([200, 200, 200]);
		expect(rs.map((r) => r.body.text)).toEqual(["ok", "ok", "ok"]);
		// never more than its cap on a key, and the cap on the first key spread the work to the second
		expect(peakByKey.get(CAP_PRIMARY) ?? 0).toBe(1);
		expect(peakByKey.get(CAP_EXTRA)).toBe(2);
		expect(servedByKey.get(CAP_PRIMARY) ?? 0).toBeGreaterThanOrEqual(1);
		expect(servedByKey.get(CAP_EXTRA) ?? 0).toBeGreaterThanOrEqual(1);
		expect((servedByKey.get(CAP_PRIMARY) ?? 0) + (servedByKey.get(CAP_EXTRA) ?? 0)).toBe(3);
		// every request carried one of the saved keys, never none
		expect(servedByKey.has("none")).toBe(false);
		// they really ran side by side, and never more than 1 + 2 at a time
		expect(peakTotal).toBe(3);

		// a raised cap lets the same key take more (4 at once, 3 and 3): never over a cap, all four answered
		const raised = await save("caps-par", [{ id: "primary", maxConcurrent: 3 }, { id: created.body.keys[1].id, maxConcurrent: 3 }]);
		expect(raised.status).toBe(200);
		resetTally();
		const more = await Promise.all([0, 1, 2, 3].map((i) => complete("caps-par", `raised ${i}`)));
		expect(more.map((r) => r.status)).toEqual([200, 200, 200, 200]);
		expect(peakByKey.get(CAP_PRIMARY) ?? 0).toBeLessThanOrEqual(3);
		expect(peakByKey.get(CAP_EXTRA) ?? 0).toBeLessThanOrEqual(3);
		expect((servedByKey.get(CAP_PRIMARY) ?? 0) + (servedByKey.get(CAP_EXTRA) ?? 0)).toBe(4);
		expect(peakTotal).toBeGreaterThanOrEqual(2);
		expect(peakTotal).toBeLessThanOrEqual(6);
	}, { timeout: 15_000 });
});
