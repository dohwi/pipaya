import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, createProvider, type Credential } from "@earendil-works/pi-ai";
import { buildApp, type App } from "../src/app.ts";
import { EXTENSION_CALLER_HEADER } from "../src/auth-policy.ts";
import type { ModelRegistry } from "../src/models.ts";

let dir: string;
let app: App;
let registry: ModelRegistry;
const realFetch = globalThis.fetch;
const usageCalls: { url: string; auth: string | null }[] = [];
let usageAnswer: () => Response = () => Response.json({ five_hour: { utilization: 30, resets_at: "2027-01-01T00:00:00Z" }, seven_day: { utilization: 2 } });

const api = (method: "GET" | "PUT" | "DELETE", url: string, payload?: object, asExtension = false) => app.server.inject({
	method, url, payload,
	headers: { authorization: "Bearer test-token", ...(asExtension ? { [EXTENSION_CALLER_HEADER]: "test-extension" } : {}) },
});
const usage = async (q = "", asExtension = false) => {
	const r = await api("GET", `/providers/usage${q}`, undefined, asExtension);
	expect(r.statusCode).toBe(200);
	return r.json().quotas as { profileId: string; agent: string; label: string; provider: string; status: string; windows: { id: string; usedPercent: number }[]; error?: string }[];
};
/** Stores a login the way a finished SDK sign-in does, and says so like the login route (which starts its reading over). */
const signIn = (id: string, c: Credential) => {
	const db = new Database(join(dir, "db.sqlite"));
	db.query("INSERT INTO credentials (provider_id, data) VALUES (?, ?) ON CONFLICT(provider_id) DO UPDATE SET data = excluded.data").run(id, JSON.stringify(c));
	db.close();
	app.bus.publish(null, "provider_updated", { id, configured: true });
};

beforeAll(async () => {
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		if (url === "https://api.anthropic.com/api/oauth/usage" || url === "https://chatgpt.com/backend-api/wham/usage") {
			usageCalls.push({ url, auth: new Headers(init?.headers).get("authorization") });
			return usageAnswer();
		}
		if (url.startsWith("https://api.anthropic.com/") || url.startsWith("https://chatgpt.com/")) return new Response("blocked in tests", { status: 599 });
		return realFetch(input as Request, init);
	}) as typeof fetch;
	dir = mkdtempSync(join(tmpdir(), "pipaya-provider-limits-"));
	app = await buildApp({ host: "127.0.0.1", port: 0, dataDir: dir, dbPath: join(dir, "db.sqlite"), token: "test-token", workspaceRoot: dir, logLevel: "silent" }, { strictResponses: true, home: dir, extensionDirs: [] });
	registry = (app.sessions as unknown as { registry: ModelRegistry }).registry;
});

afterAll(async () => {
	globalThis.fetch = realFetch;
	await app.close();
	rmSync(dir, { recursive: true, force: true });
});

describe("GET /providers/usage", () => {
	test("nothing signed in: an empty list and no request to any provider", async () => {
		expect(await usage()).toEqual([]);
		expect(usageCalls).toEqual([]);
	});

	test("an API key has no plan limits: not listed", async () => {
		expect((await api("PUT", "/providers/anthropic/credential", { key: "sk-ant-test" })).statusCode).toBe(200);
		expect(await usage()).toEqual([]);
		expect(usageCalls).toEqual([]);
		expect((await api("DELETE", "/providers/anthropic/credential")).statusCode).toBe(200);
	});

	test("an OAuth login is read from its usage endpoint with its token; extensions see no account and no error text", async () => {
		signIn("anthropic", { type: "oauth", access: "sub-token", refresh: "r", expires: Date.now() + 3600_000 } as Credential);
		const [q] = await usage();
		expect(q).toMatchObject({ profileId: "anthropic", agent: "anthropic", provider: "Anthropic", status: "ok" });
		expect(q!.windows.map((w) => [w.id, w.usedPercent])).toEqual([["five_hour", 30], ["seven_day", 2]]);
		expect(usageCalls).toEqual([{ url: "https://api.anthropic.com/api/oauth/usage", auth: "Bearer sub-token" }]);
		// cached: a second look asks nothing
		await usage();
		expect(usageCalls.length).toBe(1);
		const [ext] = await usage("", true);
		expect(ext!.label).toBe("Anthropic");
	});

	test("a chat's response headers replace the reading and tell the apps", async () => {
		const provider = registry.models.getProvider("anthropic")!;
		const model = registry.models.getModels("anthropic")[0]!;
		const streamSimple = (m: never, _c: never, o?: { onResponse?: (r: object, m: object) => Promise<void> | void }) => {
			const out = createAssistantMessageEventStream();
			void (async () => {
				await o?.onResponse?.({ status: 200, headers: { "anthropic-ratelimit-unified-5h-utilization": "0.75", "anthropic-ratelimit-unified-7d-utilization": "0.05" } }, m);
				const message = { role: "assistant", content: [], api: "anthropic-messages", provider: "anthropic", model: "x", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: 0 };
				out.push({ type: "done", reason: "stop", message } as never);
				out.end(message as never);
			})();
			return out;
		};
		registry.models.setProvider(createProvider({ id: "anthropic", name: "Anthropic", baseUrl: provider.baseUrl, auth: provider.auth, models: [...provider.getModels()], api: { stream: streamSimple as never, streamSimple: streamSimple as never } }));
		const events: { type: string; data: unknown }[] = [];
		const off = app.bus.subscribe((e) => { events.push(e); });
		await registry.models.completeSimple(model, { messages: [] });
		off();
		const [q] = await usage();
		expect(q!.windows.map((w) => [w.id, w.usedPercent])).toEqual([["five_hour", 75], ["seven_day", 5]]);
		expect(usageCalls.length).toBe(1);
		expect(events.some((e) => e.type === "acp_usage_updated" && (e.data as { profileId: string }).profileId === "pi:anthropic")).toBe(true);
		registry.models.setProvider(provider);
	});

	test("refresh=1 asks again; a refused login reads as auth; signing out drops it", async () => {
		usageAnswer = () => new Response("{}", { status: 401 });
		// a new sign-in starts the reading over (a forced read would reuse one younger than 10 s)
		signIn("anthropic", { type: "oauth", access: "sub-token-2", refresh: "r", expires: Date.now() + 3600_000 } as Credential);
		const [q] = await usage("?refresh=1");
		expect(q!.status).toBe("auth");
		expect(q!.error).toBe("HTTP 401");
		const [ext] = await usage("", true);
		expect(ext).not.toHaveProperty("error");
		expect((await api("DELETE", "/providers/anthropic/credential")).statusCode).toBe(200);
		expect(await usage()).toEqual([]);
	});

	test("a pending usage response cannot restore readings discarded by a new login", async () => {
		const login = { type: "oauth", access: "mock", refresh: "r", expires: Date.now() + 3600_000 } as Credential;
		signIn("anthropic", login);
		usageAnswer = () => {
			signIn("anthropic", { ...login, access: "replacement" } as Credential);
			return Response.json({ five_hour: { utilization: 90 } });
		};
		expect(await usage()).toEqual([]);
		usageAnswer = () => Response.json({ five_hour: { utilization: 5 } });
		expect((await usage())[0]?.windows[0]?.usedPercent).toBe(5);
	});
});
