import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "../src/app.ts";
import type { Config } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { computeStdioConfigHash, isHttpSessionExpiredError, MASK, McpManager } from "../src/mcp.ts";
import { startMcpHttp, startStatefulMcpHttp } from "./support/mcp-http-server.ts";

const SERVER = join(import.meta.dir, "support", "mcp-echo-server.ts");

async function until<T>(fn: () => Promise<T>, ok: (v: T) => boolean): Promise<T> {
	for (let i = 0; i < 100; i++) {
		const v = await fn();
		if (ok(v)) return v;
		await Bun.sleep(100);
	}
	return fn();
}

describe("MCP servers", () => {
	test("connect over stdio, list tools, call them, keep secrets masked, drop on disable", async () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "pipaya-mcp-")));
		const cfg: Config = { host: "0.0.0.0", port: 0, dataDir: root, dbPath: join(root, "app.db"), token: "mcp-test", workspaceRoot: root, logLevel: "silent" };
		const app = await buildApp(cfg, { strictResponses: true, home: root, builtinSkills: false });
		const api = async (method: "GET" | "PUT" | "POST", url: string, payload?: object, authorized = true) => {
			const res = await app.server.inject({ method, url, payload, headers: authorized ? { authorization: `Bearer ${cfg.token}` } : {} });
			return { status: res.statusCode, json: res.body ? res.json() : undefined };
		};
		const echo = { name: "echo", enabled: true, transport: "stdio", command: process.execPath, args: [SERVER], env: { PREFIX: "hi:" } };
		try {
			expect((await api("GET", "/mcp", undefined, false)).status).toBe(401);
			expect((await api("GET", "/mcp")).json).toMatchObject({ servers: [], ready: 0, tools: 0 });

			expect((await api("PUT", "/mcp", { servers: [{ ...echo, name: "bad name" }] })).status).toBe(400);
			expect((await api("PUT", "/mcp", { servers: [{ ...echo, command: " " }] })).status).toBe(400);
			expect((await api("PUT", "/mcp", { servers: [{ name: "w", enabled: true, transport: "http", url: "ftp://x" }] })).status).toBe(400);
			expect((await api("PUT", "/mcp", { servers: [echo, echo] })).status).toBe(400);

			const saved = await api("PUT", "/mcp", { servers: [{ ...echo, args: [SERVER, "  My\u202eEcho\nServer  "] }] });
			expect(saved.status).toBe(200);
			expect(saved.json.servers[0].env).toEqual({ PREFIX: MASK });

			const ready = await until(async () => (await api("GET", "/mcp")).json, (j) => j.ready === 1);
			expect(ready).toMatchObject({ ready: 1, tools: 1 });
			expect(ready.servers[0]).toMatchObject({ name: "echo", serverTitle: "My Echo Server" });
			expect(ready.servers[0].tools[0]).toMatchObject({ name: "mcp_echo_echo", tool: "echo" });

			// The tool reaches sessions and runs.
			const defs = (app.sessions as any).toolDefs();
			const tool = defs.mcp_echo_echo.create("/", [], {});
			expect(tool.constrainedSampling).toBeUndefined(); // MCP supplies a schema, not a request for strict decoding.
			const out = await tool.execute("c1", { text: "yo" }, undefined);
			expect(out.content[0].text).toBe("hi:yo");

			// Sending the masked value back keeps the stored secret.
			await api("PUT", "/mcp", { servers: [{ ...echo, env: { PREFIX: MASK } }] });
			await until(async () => (await api("GET", "/mcp")).json, (j) => j.ready === 1);
			const again = (app.sessions as any).toolDefs().mcp_echo_echo.create("/", [], {});
			expect((await again.execute("c2", { text: "x" }, undefined)).content[0].text).toBe("hi:x");

			// An advertised title echoing even a short environment secret falls back to serverInfo.name.
			await api("PUT", "/mcp", { servers: [{ ...echo, args: [SERVER, "prefix hi:"] }] });
			const masked = await until(async () => (await api("GET", "/mcp")).json, (j) => j.ready === 1);
			expect(masked.servers[0].serverTitle).toBe("echo");

			// A server that cannot start shows an error and no tools.
			const broken = await api("PUT", "/mcp", { servers: [{ ...echo, command: "/no/such/program" }] });
			expect(broken.status).toBe(200);
			const failed = await until(async () => (await api("GET", "/mcp")).json, (j) => j.servers[0].status === "error");
			expect(failed).toMatchObject({ ready: 0, tools: 0 });
			expect(failed.servers[0].serverTitle).toBeUndefined();
			expect(failed.servers[0].error).toBeTruthy();

			// Switched off: no connection, no tools.
			const off = await api("PUT", "/mcp", { servers: [{ ...echo, enabled: false, serverTitle: "stale" }] });
			expect(off.status).toBe(200);
			expect(off.json.servers[0].serverTitle).toBeUndefined();
			expect(off.json).toMatchObject({ ready: 0, tools: 0 });
			expect(off.json.servers[0].status).toBe("off");
			expect((app.sessions as any).toolDefs().mcp_echo_echo).toBeUndefined();
		} finally {
			await app.close();
			rmSync(root, { recursive: true, force: true });
		}
	}, 30_000);
});

describe("MCP tools in a real conversation", () => {
	test("the model calls an MCP tool through a session and the result comes back; a disconnected server's tool is gone", async () => {
		const { ECHO_MODEL, echoProviderBody, startEchoUpstream } = await import("./support/openai-upstream.ts");
		const root = realpathSync(mkdtempSync(join(tmpdir(), "pipaya-mcp-e2e-")));
		const upstream = startEchoUpstream();
		const cfg: Config = { host: "0.0.0.0", port: 0, dataDir: root, dbPath: join(root, "app.db"), token: "mcp-e2e", workspaceRoot: root, logLevel: "silent" };
		const app = await buildApp(cfg, { strictResponses: true, home: root, builtinSkills: false, extensionDirs: [] });
		const api = async (method: "GET" | "PUT" | "POST", url: string, payload?: object) => {
			const res = await app.server.inject({ method, url, payload, headers: { authorization: `Bearer ${cfg.token}` } });
			return { status: res.statusCode, json: res.body ? res.json() : undefined };
		};
		const idle = async (id: string) => {
			for (let i = 0; i < 200; i++) {
				if (!(await api("GET", `/sessions/${id}/status`)).json.running) return;
				await Bun.sleep(25);
			}
			throw new Error("never idle");
		};
		try {
			expect((await api("PUT", "/configuration/providers/echo", echoProviderBody(upstream.baseUrl))).status).toBe(200);
			expect((await api("PUT", "/configuration/defaults", { provider: "echo", model: ECHO_MODEL.id })).status).toBe(200);
			await api("PUT", "/mcp", { servers: [{ name: "echo", enabled: true, transport: "stdio", command: process.execPath, args: [SERVER], env: { PREFIX: "mcp says: " } }] });
			await until(async () => (await api("GET", "/mcp")).json, (j) => j.ready === 1);

			const id = (await api("POST", "/sessions", {})).json.id as string;
			// What the model is offered.
			const ctx = (await api("GET", `/sessions/${id}/context`)).json;
			expect(ctx.toolSpecs.map((t: any) => t.name)).toContain("mcp_echo_echo");

			await api("POST", `/sessions/${id}/messages`, { text: '!mcp_echo_echo {"text":"ping"}' });
			await idle(id);
			const msgs = (await api("GET", `/sessions/${id}/messages`)).json.messages;
			const result = JSON.stringify(msgs);
			expect(result).toContain("mcp says: ping");
			expect(result).toContain("Tool mcp_echo_echo finished");

			// Switched off: the next session no longer gets the tool.
			await api("PUT", "/mcp", { servers: [{ name: "echo", enabled: false, transport: "stdio", command: process.execPath, args: [SERVER] }] });
			const id2 = (await api("POST", "/sessions", {})).json.id as string;
			const ctx2 = (await api("GET", `/sessions/${id2}/context`)).json;
			expect(ctx2.toolSpecs.map((t: any) => t.name)).not.toContain("mcp_echo_echo");
		} finally {
			await app.close();
			upstream.stop();
			rmSync(root, { recursive: true, force: true });
		}
	}, 30_000);
});

describe("MCP over HTTP", () => {
	test("connects with headers, runs a tool, and shows an error when the header is wrong", async () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "pipaya-mcp-http-")));
		const remote = startMcpHttp();
		const cfg: Config = { host: "0.0.0.0", port: 0, dataDir: root, dbPath: join(root, "app.db"), token: "mcp-http", workspaceRoot: root, logLevel: "silent" };
		const app = await buildApp(cfg, { strictResponses: true, home: root, builtinSkills: false, extensionDirs: [] });
		const api = async (method: "GET" | "PUT", url: string, payload?: object) => {
			const res = await app.server.inject({ method, url, payload, headers: { authorization: `Bearer ${cfg.token}` } });
			return { status: res.statusCode, json: res.body ? res.json() : undefined };
		};
		const srv = (key: string) => ({ name: "remote", enabled: true, transport: "http", url: remote.url, headers: { "x-key": key } });
		try {
			await api("PUT", "/mcp", { servers: [srv("wrong")] });
			const bad = await until(async () => (await api("GET", "/mcp")).json, (j) => j.servers[0].status === "error");
			expect(bad.servers[0].error).toBeTruthy();
			expect(bad.servers[0].headers).toEqual({ "x-key": MASK });

			await api("PUT", "/mcp", { servers: [srv("secret")] });
			const ok = await until(async () => (await api("GET", "/mcp")).json, (j) => j.ready === 1);
			expect(ok.servers[0]).toMatchObject({ name: "remote", serverTitle: "shout" });
			expect(ok.servers[0].tools[0]).toMatchObject({ name: "mcp_remote_shout", tool: "shout" });
			const tool = (app.sessions as any).toolDefs().mcp_remote_shout.create("/", [], {});
			expect((await tool.execute("c", { text: "hello" }, undefined)).content[0].text).toBe("HELLO");
		} finally {
			await app.close();
			remote.stop();
			rmSync(root, { recursive: true, force: true });
		}
	}, 30_000);
});

describe("MCP single-server REST routes", () => {
	test("POST /mcp, PATCH /mcp/:name, DELETE /mcp/:name preserve other servers and stored secrets", async () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "pipaya-mcp-crud-")));
		const cfg: Config = { host: "0.0.0.0", port: 0, dataDir: root, dbPath: join(root, "app.db"), token: "mcp-crud", workspaceRoot: root, logLevel: "silent" };
		const app = await buildApp(cfg, { strictResponses: true, home: root, builtinSkills: false, extensionDirs: [] });
		const api = async (method: "GET" | "POST" | "PATCH" | "DELETE", url: string, payload?: object) => {
			const res = await app.server.inject({ method, url, payload, headers: { authorization: `Bearer ${cfg.token}` } });
			return { status: res.statusCode, json: res.body ? res.json() : undefined };
		};
		const echo = { name: "echo", enabled: true, transport: "stdio", command: process.execPath, args: [SERVER], env: { PREFIX: "crud:" } };
		const other = { name: "other", enabled: false, transport: "stdio", command: process.execPath, args: [SERVER] };
		try {
			const created = await api("POST", "/mcp", echo);
			expect(created.status).toBe(201);
			expect(created.json.servers).toHaveLength(1);
			expect(created.json.servers[0].env).toEqual({ PREFIX: MASK });

			// Duplicate name returns 409
			expect((await api("POST", "/mcp", { ...echo, name: "ECHO" })).status).toBe(409);

			// Add a second server without touching the first
			expect((await api("POST", "/mcp", other)).status).toBe(201);
			await until(async () => (await api("GET", "/mcp")).json, (j) => j.ready === 1);

			// PATCH merges env and preserves untouched PREFIX secret
			const patched = await api("PATCH", "/mcp/echo", { env: { EXTRA: "1" } });
			expect(patched.status).toBe(200);
			expect(patched.json.servers.find((s: any) => s.name === "echo").env).toEqual({ PREFIX: MASK, EXTRA: MASK });
			await until(async () => (await api("GET", "/mcp")).json, (j) => j.ready === 1);
			const tool = (app.sessions as any).toolDefs().mcp_echo_echo.create("/", [], {});
			expect((await tool.execute("c1", { text: "ok" }, undefined)).content[0].text).toBe("crud:ok");

			// PATCH unknown returns 404; invalid transport switch without url returns 400
			expect((await api("PATCH", "/mcp/missing", { enabled: false })).status).toBe(404);
			expect((await api("PATCH", "/mcp/other", { transport: "http" })).status).toBe(400);

			// PATCH switching transport stdio -> http strips stdio fields and merges headers; http -> stdio strips http fields
			const toHttp = await api("PATCH", "/mcp/other", { transport: "http", url: "https://example.com/mcp", headers: { authorization: "Bearer s1" } });
			expect(toHttp.status).toBe(200);
			const httpSrv = toHttp.json.servers.find((s: any) => s.name === "other");
			expect(httpSrv).toMatchObject({ transport: "http", url: "https://example.com/mcp", headers: { authorization: MASK } });
			expect(httpSrv.command).toBeUndefined();
			const mergedHdr = await api("PATCH", "/mcp/other", { headers: { "x-extra": "2" } });
			expect(mergedHdr.json.servers.find((s: any) => s.name === "other").headers).toEqual({ authorization: MASK, "x-extra": MASK });
			const backStdio = await api("PATCH", "/mcp/other", { transport: "stdio", command: process.execPath, args: [SERVER] });
			expect(backStdio.status).toBe(200);
			const stdioSrv = backStdio.json.servers.find((s: any) => s.name === "other");
			expect(stdioSrv.url).toBeUndefined();
			expect(stdioSrv.headers).toBeUndefined();

			// DELETE removes only the named server (case-insensitive); second DELETE returns 404
			const del = await api("DELETE", "/mcp/ECHO");
			expect(del.status).toBe(200);
			expect(del.json.servers.map((s: any) => s.name)).toEqual(["other"]);
			expect((await api("DELETE", "/mcp/echo")).status).toBe(404);

			// MAX_SERVERS (50) cap enforced on POST /mcp
			for (let i = 0; i < 49; i++) {
				expect((await api("POST", "/mcp", { name: `s_${i}`, enabled: false, transport: "stdio", command: "echo" })).status).toBe(201);
			}
			expect((await api("POST", "/mcp", { name: "s_overflow", enabled: false, transport: "stdio", command: "echo" })).status).toBe(400);
		} finally {
			await app.close();
			rmSync(root, { recursive: true, force: true });
		}
	}, 30_000);
});

describe("MCP over HTTP connect retry", () => {
	/** A manager whose waits between retries are milliseconds; counts the catalog refreshes it announces. */
	const manager = (db: ReturnType<typeof openDb>) => {
		let changes = 0;
		const mgr = new McpManager(db, () => { changes++; });
		mgr.reconnectDelays = [20, 20];
		return { mgr, changes: () => changes };
	};

	test("a server that was down is retried and its tools are offered once it answers", async () => {
		const remote = startStatefulMcpHttp();
		const db = openDb(":memory:");
		const { mgr, changes } = manager(db);
		try {
			remote.setFailInitialize(503);
			mgr.add({ name: "stateful", enabled: true, transport: "http", url: remote.url });
			await mgr.waitFor("stateful", 10_000);
			expect(mgr.info().servers[0]?.status).toBe("error");
			expect(mgr.toolNames()).toEqual([]);
			const afterFirst = changes();

			remote.setFailInitialize(null);
			const ready = await until(async () => mgr.info(), (i) => i.ready === 1);
			expect(ready.servers[0]?.status).toBe("ready");
			expect(Object.keys(mgr.toolDefs())).toEqual(["mcp_stateful_shout"]);
			// Recovery is announced once, so clients and sessions get the tools again.
			expect(changes()).toBe(afterFirst + 1);
			// A later failure of this connection must not be reported with the old reason.
			expect((mgr as any).conns.get("stateful").error).toBeUndefined();
			const tool = mgr.toolDefs().mcp_stateful_shout!.create("/", [], {});
			expect((await tool.execute("c1", { text: "back" }, undefined)).content[0]).toEqual({ type: "text", text: "BACK" });
		} finally {
			await mgr.close();
			db.close();
			remote.stop();
		}
	}, 20_000);

	test("the status stays error during an attempt and the attempt holds nothing up", async () => {
		const remote = startStatefulMcpHttp();
		const db = openDb(":memory:");
		const { mgr } = manager(db);
		try {
			remote.setFailInitialize(503);
			mgr.add({ name: "stateful", enabled: true, transport: "http", url: remote.url });
			await mgr.waitFor("stateful", 10_000);
			expect(remote.initializeCount).toBe(1);

			// Hold the retry's initialize at the server: the attempt is in flight now.
			const gate = remote.pauseInitialize();
			await gate.waitUntilStarted;
			expect(remote.initializeCount).toBe(2);
			expect(mgr.info().servers[0]?.status).toBe("error");

			// Nothing waits on the attempt: the tool list stays empty, the call fails at once and waitFor() returns.
			expect(mgr.toolDefs()).toEqual({});
			await expect((mgr as any).call("stateful", "shout", { text: "x" }, undefined)).rejects.toThrow(/not connected/);
			const started = Date.now();
			await mgr.waitFor("stateful", 10_000);
			expect(Date.now() - started).toBeLessThan(1000);
			gate.release();
			await Bun.sleep(50);
		} finally {
			await mgr.close();
			db.close();
			remote.stop();
		}
	}, 20_000);

	test("credentials refused (401, 403) are not retried", async () => {
		const remote = startStatefulMcpHttp();
		const db = openDb(":memory:");
		const { mgr } = manager(db);
		try {
			for (const status of [401, 403]) {
				remote.setFailInitialize(status);
				mgr.add({ name: `auth${status}`, enabled: true, transport: "http", url: remote.url });
				await mgr.waitFor(`auth${status}`, 10_000);
				const before = remote.initializeCount;
				await Bun.sleep(150);
				expect([status, remote.initializeCount]).toEqual([status, before]);
				mgr.remove(`auth${status}`);
			}
		} finally {
			await mgr.close();
			db.close();
			remote.stop();
		}
	}, 20_000);

	test("an outage whose text mentions refused credentials is retried", async () => {
		let asked = 0;
		const down = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => {
			if (req.method === "POST") asked++;
			return new Response("403 forbidden: unauthorized upstream", { status: asked % 2 ? 502 : 503 });
		} });
		const db = openDb(":memory:");
		const { mgr } = manager(db);
		try {
			mgr.add({ name: "gateway", enabled: true, transport: "http", url: `http://127.0.0.1:${down.port}/mcp` });
			await mgr.waitFor("gateway", 10_000);
			expect(await until(async () => asked, (n) => n >= 3)).toBeGreaterThanOrEqual(3);
			expect(mgr.info().servers[0]?.status).toBe("error");
		} finally {
			await mgr.close();
			db.close();
			await down.stop(true);
		}
	}, 20_000);

	test("removing, disabling, reloading and close() cancel the wait", async () => {
		const remote = startStatefulMcpHttp();
		const db = openDb(":memory:");
		const { mgr } = manager(db);
		const waitOf = (name: string) => (mgr as any).conns.get(name)?.retryTimer;
		try {
			remote.setFailInitialize(503);
			for (const stop of ["disable", "reload", "remove"] as const) {
				mgr.add({ name: "stateful", enabled: true, transport: "http", url: remote.url });
				await mgr.waitFor("stateful", 10_000);
				const failed = (mgr as any).conns.get("stateful");
				expect(failed.retryTimer).toBeDefined();
				if (stop === "disable") {
					mgr.patch("stateful", { enabled: false });
					expect(mgr.info().servers[0]?.status).toBe("off");
				} else if (stop === "reload") {
					mgr.reload("stateful");
				} else {
					mgr.remove("stateful");
					expect(mgr.info().servers).toEqual([]);
				}
				// The dropped connection's wait is gone, so it can never connect behind the new configuration's back.
				expect([stop, failed.retryTimer]).toEqual([stop, undefined]);
				expect((mgr as any).conns.get("stateful")).not.toBe(failed);
				if (stop !== "remove") mgr.remove("stateful");
			}
			mgr.add({ name: "stateful", enabled: true, transport: "http", url: remote.url });
			await mgr.waitFor("stateful", 10_000);
			expect(waitOf("stateful")).toBeDefined();
			await mgr.close();
			expect((mgr as any).conns.size).toBe(0);
			const before = remote.initializeCount;
			await Bun.sleep(150);
			expect(remote.initializeCount).toBe(before);
		} finally {
			await mgr.close();
			db.close();
			remote.stop();
		}
	}, 20_000);

	test("an attempt already under way is voided when the server is disabled, and its client is closed", async () => {
		const remote = startStatefulMcpHttp();
		const db = openDb(":memory:");
		const { mgr } = manager(db);
		try {
			remote.setFailInitialize(503);
			mgr.add({ name: "stateful", enabled: true, transport: "http", url: remote.url });
			await mgr.waitFor("stateful", 10_000);
			const gate = remote.pauseInitialize();
			await gate.waitUntilStarted;
			const conn = (mgr as any).conns.get("stateful");
			expect(conn.client).toBeDefined();

			mgr.patch("stateful", { enabled: false });
			gate.release();
			await Bun.sleep(100);

			// Nothing of the voided attempt survives: no connection, no tools, and it did not re-arm the retry.
			expect((mgr as any).conns.size).toBe(0);
			expect(mgr.info().servers[0]?.status).toBe("off");
			expect(mgr.toolNames()).toEqual([]);
			expect(conn.retryTimer).toBeUndefined();
			const before = remote.initializeCount;
			await Bun.sleep(150);
			expect(remote.initializeCount).toBe(before);
		} finally {
			await mgr.close();
			db.close();
			remote.stop();
		}
	}, 20_000);

	test("the retry timer does not keep the process alive", async () => {
		const remote = startStatefulMcpHttp();
		const db = openDb(":memory:");
		const { mgr } = manager(db);
		try {
			remote.setFailInitialize(503);
			mgr.add({ name: "stateful", enabled: true, transport: "http", url: remote.url });
			await mgr.waitFor("stateful", 10_000);
			const timer = (mgr as any).conns.get("stateful")?.retryTimer;
			expect(timer).toBeDefined();
			expect(timer.hasRef?.()).toBe(false);
		} finally {
			await mgr.close();
			db.close();
			remote.stop();
		}
	}, 20_000);
});

describe("MCP over HTTP auto-reconnect", () => {
	test("isHttpSessionExpiredError matches only HTTP 404 StreamableHTTPError", () => {
		expect(isHttpSessionExpiredError(new StreamableHTTPError(404, "Unknown or expired MCP session"))).toBe(true);
		expect(isHttpSessionExpiredError(new StreamableHTTPError(400, "Bad Request"))).toBe(false);
		expect(isHttpSessionExpiredError(new StreamableHTTPError(401, "Unauthorized"))).toBe(false);
		expect(isHttpSessionExpiredError(new StreamableHTTPError(500, "Internal Server Error"))).toBe(false);
		expect(isHttpSessionExpiredError(new StreamableHTTPError(undefined, "Unknown"))).toBe(false);
		expect(isHttpSessionExpiredError(new Error("404"))).toBe(false);
		expect(isHttpSessionExpiredError(null)).toBe(false);
	});

	test("reconnects automatically on 404 session expiry and retries tool call once", async () => {
		const remote = startStatefulMcpHttp();
		const db = openDb(":memory:");
		const mgr = new McpManager(db);
		try {
			mgr.add({ name: "stateful", enabled: true, transport: "http", url: remote.url });
			const ready = await mgr.waitFor("stateful", 10_000);
			expect(ready.ready).toBe(1);
			expect(remote.initializeCount).toBe(1);

			const tool = mgr.toolDefs().mcp_stateful_shout!.create("/", [], {});
			expect((await tool.execute("c1", { text: "first" }, undefined)).content[0]).toEqual({ type: "text", text: "FIRST" });
			expect(remote.initializeCount).toBe(1);

			// Simulate idle session expiry or server restart on the remote MCP server.
			remote.expireAllSessions();
			expect((await tool.execute("c2", { text: "recovered" }, undefined)).content[0]).toEqual({ type: "text", text: "RECOVERED" });
			expect(remote.initializeCount).toBe(2);
			expect(mgr.info().servers[0]?.status).toBe("ready");

			// Subsequent call reuses the newly established session without reconnecting again.
			expect((await tool.execute("c3", { text: "steady" }, undefined)).content[0]).toEqual({ type: "text", text: "STEADY" });
			expect(remote.initializeCount).toBe(2);
		} finally {
			await mgr.close();
			db.close();
			remote.stop();
		}
	}, 15_000);

	test("single-flight reconnect shares one reconnection across concurrent 404 calls", async () => {
		const remote = startStatefulMcpHttp();
		const db = openDb(":memory:");
		const mgr = new McpManager(db);
		try {
			mgr.add({ name: "stateful", enabled: true, transport: "http", url: remote.url });
			await mgr.waitFor("stateful", 10_000);
			expect(remote.initializeCount).toBe(1);

			const tool = mgr.toolDefs().mcp_stateful_shout!.create("/", [], {});
			remote.expireAllSessions();
			const gate = remote.pauseInitialize();

			const pending = Promise.all([
				tool.execute("c1", { text: "one" }, undefined),
				tool.execute("c2", { text: "two" }, undefined),
				tool.execute("c3", { text: "three" }, undefined),
				tool.execute("c4", { text: "four" }, undefined),
				tool.execute("c5", { text: "five" }, undefined),
			]);

			await gate.waitUntilStarted;
			// Allow all concurrent 404s / sibling aborts to reach reconnectHttp before releasing.
			await Bun.sleep(30);
			expect(remote.initializeCount).toBe(2);
			gate.release();

			const results = await pending;
			expect(results.map((r) => (r.content[0] as { text: string }).text)).toEqual(["ONE", "TWO", "THREE", "FOUR", "FIVE"]);
			expect(remote.initializeCount).toBe(2);
		} finally {
			await mgr.close();
			db.close();
			remote.stop();
		}
	}, 15_000);

	test("limits retry to once when 404 persists after reconnect (no infinite loop)", async () => {
		const remote = startStatefulMcpHttp();
		const db = openDb(":memory:");
		const mgr = new McpManager(db);
		try {
			mgr.add({ name: "stateful", enabled: true, transport: "http", url: remote.url });
			await mgr.waitFor("stateful", 10_000);
			expect(remote.initializeCount).toBe(1);

			const tool = mgr.toolDefs().mcp_stateful_shout!.create("/", [], {});
			remote.expireAllSessions();
			remote.setAlwaysCallStatus(404);

			let caught: unknown;
			try {
				await tool.execute("c1", { text: "loop" }, undefined);
			} catch (err) {
				caught = err;
			}
			expect(caught).toBeInstanceOf(StreamableHTTPError);
			expect((caught as StreamableHTTPError).code).toBe(404);
			expect(remote.initializeCount).toBe(2);
		} finally {
			await mgr.close();
			db.close();
			remote.stop();
		}
	}, 15_000);

	test("propagates reconnect failure and marks server as error", async () => {
		const remote = startStatefulMcpHttp();
		const db = openDb(":memory:");
		const mgr = new McpManager(db);
		try {
			mgr.add({ name: "stateful", enabled: true, transport: "http", url: remote.url });
			await mgr.waitFor("stateful", 10_000);

			const tool = mgr.toolDefs().mcp_stateful_shout!.create("/", [], {});
			remote.expireAllSessions();
			remote.setFailInitialize(503);

			await expect(tool.execute("c1", { text: "fail" }, undefined)).rejects.toThrow(/reconnect failed/i);
			expect(remote.initializeCount).toBe(2);
			expect(mgr.info().servers[0]?.status).toBe("error");
		} finally {
			await mgr.close();
			db.close();
			remote.stop();
		}
	}, 15_000);

	test("does not reconnect on non-404 HTTP errors (400, 401, 500)", async () => {
		const remote = startStatefulMcpHttp();
		const db = openDb(":memory:");
		const mgr = new McpManager(db);
		try {
			mgr.add({ name: "stateful", enabled: true, transport: "http", url: remote.url });
			await mgr.waitFor("stateful", 10_000);
			expect(remote.initializeCount).toBe(1);

			const tool = mgr.toolDefs().mcp_stateful_shout!.create("/", [], {});
			for (const status of [400, 401, 500]) {
				remote.setNextCallStatus(status);
				let caught: unknown;
				try {
					await tool.execute(`c_${status}`, { text: "bad" }, undefined);
				} catch (err) {
					caught = err;
				}
				expect(caught).toBeInstanceOf(StreamableHTTPError);
				expect((caught as StreamableHTTPError).code).toBe(status);
				expect(remote.initializeCount).toBe(1);
			}

			// Original session is still intact.
			expect((await tool.execute("c_ok", { text: "still-good" }, undefined)).content[0]).toEqual({ type: "text", text: "STILL-GOOD" });
			expect(remote.initializeCount).toBe(1);
		} finally {
			await mgr.close();
			db.close();
			remote.stop();
		}
	}, 15_000);

	test("honors AbortSignal before call and mid-reconnect without breaking other callers", async () => {
		const remote = startStatefulMcpHttp();
		const db = openDb(":memory:");
		const mgr = new McpManager(db);
		try {
			mgr.add({ name: "stateful", enabled: true, transport: "http", url: remote.url });
			await mgr.waitFor("stateful", 10_000);

			const tool = mgr.toolDefs().mcp_stateful_shout!.create("/", [], {});

			// Already aborted signal rejects immediately without hitting the server.
			const preAborted = new AbortController();
			preAborted.abort("cancelled-before");
			const callsBefore = remote.callCount;
			await expect(tool.execute("c0", { text: "skip" }, preAborted.signal)).rejects.toThrow("cancelled-before");
			expect(remote.callCount).toBe(callsBefore);
			expect(remote.initializeCount).toBe(1);

			// Abort while waiting on an in-flight reconnect: aborted caller fails, healthy caller still succeeds.
			remote.expireAllSessions();
			const gate = remote.pauseInitialize();
			const ac = new AbortController();
			const abortedCall = tool.execute("c1", { text: "cancel-me" }, ac.signal);
			const healthyCall = tool.execute("c2", { text: "keep-me" }, undefined);

			await gate.waitUntilStarted;
			ac.abort("cancelled-mid-reconnect");
			await expect(abortedCall).rejects.toThrow("cancelled-mid-reconnect");

			gate.release();
			expect((await healthyCall).content[0]).toEqual({ type: "text", text: "KEEP-ME" });
			expect(remote.initializeCount).toBe(2);
		} finally {
			await mgr.close();
			db.close();
			remote.stop();
		}
	}, 15_000);

	test("does not overwrite disabled/dropped server if drop occurs mid-reconnect", async () => {
		const remote = startStatefulMcpHttp();
		const db = openDb(":memory:");
		const mgr = new McpManager(db);
		try {
			mgr.add({ name: "stateful", enabled: true, transport: "http", url: remote.url });
			await mgr.waitFor("stateful", 10_000);

			const tool = mgr.toolDefs().mcp_stateful_shout!.create("/", [], {});
			remote.expireAllSessions();
			const gate = remote.pauseInitialize();

			const pending = tool.execute("c1", { text: "race" }, undefined);
			await gate.waitUntilStarted;

			// Disable the server while auto-reconnect is in flight.
			mgr.patch("stateful", { enabled: false });
			await expect(pending).rejects.toThrow(/not connected/);

			gate.release();
			await Bun.sleep(50);

			expect(mgr.info().servers[0]?.status).toBe("off");
			expect(mgr.toolNames()).toEqual([]);
		} finally {
			await mgr.close();
			db.close();
			remote.stop();
		}
	}, 15_000);
});

describe("MCP stdio tool cache & lazy startup", () => {
	function readPids(logFile: string): number[] {
		if (!existsSync(logFile)) return [];
		return readFileSync(logFile, "utf8")
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((s) => Number(s));
	}

	function isAlive(pid: number): boolean {
		try {
			process.kill(pid, 0);
			return true;
		} catch {
			return false;
		}
	}

	test("caches stdio tool schemas with SHA-256 hash (no plaintext secrets) and boots lazily without spawning", async () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "pipaya-mcp-cache-")));
		const startLog = join(root, "starts.log");
		const db = openDb(join(root, "app.db"));
		const secret = "SUPER-SECRET-TOKEN-987654";
		const mgr1 = new McpManager(db);
		let mgr2: McpManager | undefined;
		try {
			mgr1.add({
				name: "echo",
				enabled: true,
				transport: "stdio",
				command: process.execPath,
				args: [SERVER],
				env: { PREFIX: secret, MCP_START_LOG: startLog },
			});
			await mgr1.waitFor("echo", 15_000);
			expect(mgr1.info().servers[0]?.status).toBe("ready");
			expect(readPids(startLog)).toHaveLength(1);

			// Inspect SQLite cache row: hash is 64-hex SHA-256 and plaintext secret is never stored.
			const row = db.query("SELECT server_name, config_hash, tools_json FROM mcp_tool_cache WHERE server_name = 'echo'").get() as {
				server_name: string;
				config_hash: string;
				tools_json: string;
			} | null;
			expect(row).not.toBeNull();
			expect(row!.config_hash).toMatch(/^[a-f0-9]{64}$/);
			expect(row!.config_hash).not.toContain(secret);
			expect(row!.tools_json).not.toContain(secret);

			await mgr1.close();

			// Reboot: new McpManager loads tools from SQLite cache without spawning a child process.
			mgr2 = new McpManager(db);
			mgr2.start();
			await mgr2.waitInitial();

			expect(readPids(startLog)).toHaveLength(1);
			expect(mgr2.info()).toMatchObject({ ready: 1, tools: 1 });
			expect(mgr2.info().servers[0]).toMatchObject({
				name: "echo",
				status: "ready",
				tools: [{ name: "mcp_echo_echo", tool: "echo" }],
			});
			expect(mgr2.toolNames()).toEqual(["mcp_echo_echo"]);
		} finally {
			await mgr2?.close();
			await mgr1.close();
			db.close();
			rmSync(root, { recursive: true, force: true });
		}
	}, 20_000);

	test("first callTool triggers single-flight lazy startup for concurrent callers and respects AbortSignal", async () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "pipaya-mcp-lazy-")));
		const startLog = join(root, "starts.log");
		const db = openDb(join(root, "app.db"));
		const mgr1 = new McpManager(db);
		let mgr2: McpManager | undefined;
		try {
			mgr1.add({
				name: "echo",
				enabled: true,
				transport: "stdio",
				command: process.execPath,
				args: [SERVER],
				env: { PREFIX: "lazy:", MCP_START_LOG: startLog, MCP_START_DELAY_MS: "150" },
			});
			await mgr1.waitFor("echo", 15_000);
			expect(readPids(startLog)).toHaveLength(1);
			await mgr1.close();

			// Boot from cache (no new spawn).
			mgr2 = new McpManager(db);
			mgr2.start();
			await mgr2.waitInitial();
			expect(readPids(startLog)).toHaveLength(1);

			expect(mgr2.info().servers[0]?.serverTitle).toBeUndefined();
			const beforeConnect = mgr2.catalogRevision;
			const tool = mgr2.toolDefs().mcp_echo_echo!.create("/", [], {});

			// Pre-aborted signal must not trigger lazy startup.
			const preAborted = new AbortController();
			preAborted.abort("cancelled-early");
			await expect(tool.execute("c0", { text: "skip" }, preAborted.signal)).rejects.toThrow("cancelled-early");
			expect(readPids(startLog)).toHaveLength(1);

			// Two concurrent calls: one aborts mid-startup while the other completes; only ONE process spawns.
			const midAbort = new AbortController();
			const abortedCall = tool.execute("c1-abort", { text: "abort-me" }, midAbort.signal);
			const okCall = tool.execute("c1-ok", { text: "one" }, undefined);
			const okCall2 = tool.execute("c2-ok", { text: "two" }, undefined);
			await Bun.sleep(30);
			midAbort.abort("cancelled-mid-start");

			await expect(abortedCall).rejects.toThrow("cancelled-mid-start");
			const [r1, r2] = await Promise.all([okCall, okCall2]);
			expect(mgr2.info().servers[0]?.serverTitle).toBe("echo");
			expect(mgr2.catalogRevision).toBeGreaterThan(beforeConnect);
			expect(mgr2.patch("echo", { displayName: " Local label " }).servers[0]).toMatchObject({
				name: "echo", displayName: "Local label", serverTitle: "echo", status: "ready",
			});
			expect(mgr2.patch("echo", { displayName: null }).servers[0]?.displayName).toBeUndefined();
			expect(r1.content[0]).toEqual({ type: "text", text: "lazy:one" });
			expect(r2.content[0]).toEqual({ type: "text", text: "lazy:two" });
			expect(readPids(startLog)).toHaveLength(2);

			// Subsequent call reuses the already-running process.
			const r3 = await tool.execute("c3", { text: "three" }, undefined);
			expect(r3.content[0]).toEqual({ type: "text", text: "lazy:three" });
			expect(readPids(startLog)).toHaveLength(2);
		} finally {
			await mgr2?.close();
			await mgr1.close();
			db.close();
			rmSync(root, { recursive: true, force: true });
		}
	}, 20_000);

	test("config changes (command, args, env, inheritEnv) invalidate cache and reconnect eagerly", async () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "pipaya-mcp-inval-")));
		const startLog = join(root, "starts.log");
		const db = openDb(join(root, "app.db"));
		const baseCfg = {
			name: "echo",
			enabled: true,
			transport: "stdio" as const,
			command: process.execPath,
			args: [SERVER],
			env: { PREFIX: "v1:", MCP_START_LOG: startLog },
		};
		// Verify config hash changes for every launch/filter field.
		const hBase = computeStdioConfigHash(baseCfg);
		expect(computeStdioConfigHash({ ...baseCfg, command: "/other/bin" })).not.toBe(hBase);
		expect(computeStdioConfigHash({ ...baseCfg, args: [SERVER, "--flag"] })).not.toBe(hBase);
		expect(computeStdioConfigHash({ ...baseCfg, env: { ...baseCfg.env, PREFIX: "v2:" } })).not.toBe(hBase);
		expect(computeStdioConfigHash({ ...baseCfg, inheritEnv: true })).not.toBe(hBase);
		expect(computeStdioConfigHash({ ...baseCfg, allowTools: ["echo"] })).not.toBe(hBase);
		expect(computeStdioConfigHash({ ...baseCfg, denyTools: ["echo"] })).not.toBe(hBase);
		// Key order in env must not change the hash.
		expect(computeStdioConfigHash({ ...baseCfg, env: { MCP_START_LOG: startLog, PREFIX: "v1:" } })).toBe(hBase);

		const mgr1 = new McpManager(db);
		let mgr2: McpManager | undefined;
		try {
			mgr1.add(baseCfg);
			await mgr1.waitFor("echo", 15_000);
			expect(readPids(startLog)).toHaveLength(1);
			await mgr1.close();

			// Simulate offline config edit in SQLite (env changed) before reboot.
			const updated = [{ ...baseCfg, env: { PREFIX: "v2:", MCP_START_LOG: startLog } }];
			db.query("UPDATE settings SET data = $d WHERE key = 'mcp_servers'").run({ d: JSON.stringify(updated) });

			mgr2 = new McpManager(db);
			mgr2.start();
			await mgr2.waitInitial();

			// Cache hash mismatched -> eagerly spawned on boot and refreshed cache hash.
			expect(readPids(startLog)).toHaveLength(2);
			const row = db.query("SELECT config_hash FROM mcp_tool_cache WHERE server_name = 'echo'").get() as { config_hash: string };
			expect(row.config_hash).toBe(computeStdioConfigHash(updated[0]!));

			const tool = mgr2.toolDefs().mcp_echo_echo!.create("/", [], {});
			expect((await tool.execute("c1", { text: "ok" }, undefined)).content[0]).toEqual({ type: "text", text: "v2:ok" });
		} finally {
			await mgr2?.close();
			await mgr1.close();
			db.close();
			rmSync(root, { recursive: true, force: true });
		}
	}, 20_000);

	test("explicit reload bypasses cache, spawns fresh process, and refreshes cached tools", async () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "pipaya-mcp-reload-")));
		const startLog = join(root, "starts.log");
		const extraToolFile = join(root, "enable-ping");
		const db = openDb(join(root, "app.db"));
		const mgr1 = new McpManager(db);
		let mgr2: McpManager | undefined;
		try {
			mgr1.add({
				name: "echo",
				enabled: true,
				transport: "stdio",
				command: process.execPath,
				args: [SERVER],
				env: { MCP_START_LOG: startLog, MCP_EXTRA_TOOL_FILE: extraToolFile },
			});
			await mgr1.waitFor("echo", 15_000);
			expect(mgr1.toolNames()).toEqual(["mcp_echo_echo"]);
			expect(readPids(startLog)).toHaveLength(1);
			await mgr1.close();

			// Server now exposes an extra tool, but reboot still loads stale cache without spawning.
			writeFileSync(extraToolFile, "1");
			mgr2 = new McpManager(db);
			mgr2.start();
			await mgr2.waitInitial();
			expect(readPids(startLog)).toHaveLength(1);
			expect(mgr2.toolNames()).toEqual(["mcp_echo_echo"]);

			// Explicit reload ignores cache, spawns fresh process, and updates SQLite cache.
			mgr2.reload("echo");
			await mgr2.waitFor("echo", 15_000);
			expect(readPids(startLog)).toHaveLength(2);
			expect(mgr2.toolNames()).toEqual(["mcp_echo_echo", "mcp_echo_ping"]);

			const row = db.query("SELECT tools_json FROM mcp_tool_cache WHERE server_name = 'echo'").get() as { tools_json: string };
			expect(row.tools_json).toContain("mcp_echo_ping");
		} finally {
			await mgr2?.close();
			await mgr1.close();
			db.close();
			rmSync(root, { recursive: true, force: true });
		}
	}, 20_000);

	test("lazy startup failure propagates redacted error, transitions to error state, and recovers on reload", async () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "pipaya-mcp-fail-")));
		const startLog = join(root, "starts.log");
		const failFile = join(root, "fail-now");
		const secret = "SECRET-ERR-VALUE-123";
		const db = openDb(join(root, "app.db"));
		const mgr1 = new McpManager(db);
		let mgr2: McpManager | undefined;
		try {
			mgr1.add({
				name: "echo",
				enabled: true,
				transport: "stdio",
				command: process.execPath,
				args: [SERVER],
				env: { PREFIX: secret, MCP_START_LOG: startLog, MCP_FAIL_FILE: failFile },
			});
			await mgr1.waitFor("echo", 15_000);
			expect(readPids(startLog)).toHaveLength(1);
			await mgr1.close();

			// Next startup will fail when lazily spawned.
			writeFileSync(failFile, "1");
			mgr2 = new McpManager(db);
			mgr2.start();
			await mgr2.waitInitial();
			expect(mgr2.info().servers[0]?.status).toBe("ready");
			expect(readPids(startLog)).toHaveLength(1);

			const tool = mgr2.toolDefs().mcp_echo_echo!.create("/", [], {});
			let caught: Error | undefined;
			try {
				await tool.execute("c1", { text: "boom" }, undefined);
			} catch (e) {
				caught = e as Error;
			}
			expect(caught).toBeDefined();
			expect(caught!.message).toContain('MCP server "echo" failed to start');
			expect(caught!.message).not.toContain(secret);

			// State recovered cleanly to error with no stale tools.
			const info = mgr2.info();
			expect(info.servers[0]?.status).toBe("error");
			expect(info.servers[0]?.error).toBeTruthy();
			expect(info.servers[0]?.error).not.toContain(secret);
			expect(mgr2.toolNames()).toEqual([]);

			// Once fixed, reload recovers back to ready.
			rmSync(failFile, { force: true });
			mgr2.reload("echo");
			await mgr2.waitFor("echo", 15_000);
			expect(mgr2.info().servers[0]?.status).toBe("ready");
			const recovered = mgr2.toolDefs().mcp_echo_echo!.create("/", [], {});
			expect((await recovered.execute("c2", { text: "ok" }, undefined)).content[0]).toEqual({ type: "text", text: `${secret}ok` });
		} finally {
			await mgr2?.close();
			await mgr1.close();
			db.close();
			rmSync(root, { recursive: true, force: true });
		}
	}, 20_000);

	test("disable or remove during in-flight lazy startup cleans up child process without leak", async () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "pipaya-mcp-drop-")));
		const startLog = join(root, "starts.log");
		const db = openDb(join(root, "app.db"));
		const mgr1 = new McpManager(db);
		let mgr2: McpManager | undefined;
		try {
			// 1) Disable mid-lazy-startup
			mgr1.add({
				name: "echo",
				enabled: true,
				transport: "stdio",
				command: process.execPath,
				args: [SERVER],
				env: { MCP_START_LOG: startLog, MCP_START_DELAY_MS: "400" },
			});
			await mgr1.waitFor("echo", 15_000);
			expect(readPids(startLog)).toHaveLength(1);
			await mgr1.close();

			mgr2 = new McpManager(db);
			mgr2.start();
			await mgr2.waitInitial();

			const tool = mgr2.toolDefs().mcp_echo_echo!.create("/", [], {});
			const pendingDisable = tool.execute("c1", { text: "abort" }, undefined);
			// Wait until the lazy child process has started and logged its PID.
			await until(async () => readPids(startLog).length, (n) => n >= 2);
			const pid1 = readPids(startLog)[1]!;

			mgr2.patch("echo", { enabled: false });
			await expect(pendingDisable).rejects.toThrow(/not connected/);
			expect(mgr2.info().servers[0]?.status).toBe("off");
			expect(mgr2.toolNames()).toEqual([]);

			// Verify child process exited (no leak).
			const exited1 = await until(async () => !isAlive(pid1), (dead) => dead);
			expect(exited1).toBe(true);

			// 2) Re-enable, reboot from cache, and remove mid-lazy-startup
			mgr2.patch("echo", { enabled: true });
			await mgr2.waitFor("echo", 15_000);
			await mgr2.close();

			mgr2 = new McpManager(db);
			mgr2.start();
			await mgr2.waitInitial();
			const countBeforeRemove = readPids(startLog).length;

			const tool2 = mgr2.toolDefs().mcp_echo_echo!.create("/", [], {});
			const pendingRemove = tool2.execute("c2", { text: "remove" }, undefined);
			await until(async () => readPids(startLog).length, (n) => n > countBeforeRemove);
			const pid2 = readPids(startLog)[countBeforeRemove]!;

			mgr2.remove("echo");
			await expect(pendingRemove).rejects.toThrow(/not connected/);
			expect(mgr2.info().servers).toHaveLength(0);

			// Cache row is deleted when server is removed.
			const row = db.query("SELECT server_name FROM mcp_tool_cache WHERE server_name = 'echo'").get();
			expect(row).toBeNull();

			const exited2 = await until(async () => !isAlive(pid2), (dead) => dead);
			expect(exited2).toBe(true);
		} finally {
			await mgr2?.close();
			await mgr1.close();
			db.close();
			rmSync(root, { recursive: true, force: true });
		}
	}, 25_000);

	test("empty or tampered cache rows fall back to eager startup and refresh cache", async () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "pipaya-mcp-corrupt-")));
		const startLog = join(root, "starts.log");
		const db = openDb(join(root, "app.db"));
		const cfg = {
			name: "echo",
			enabled: true,
			transport: "stdio" as const,
			command: process.execPath,
			args: [SERVER],
			env: { MCP_START_LOG: startLog },
		};
		const mgr1 = new McpManager(db);
		let mgr2: McpManager | undefined;
		let mgr3: McpManager | undefined;
		try {
			mgr1.add(cfg);
			await mgr1.waitFor("echo", 15_000);
			expect(readPids(startLog)).toHaveLength(1);
			await mgr1.close();

			// 1) Empty tool list in cache must be treated as a cache miss (eager connect).
			db.query("UPDATE mcp_tool_cache SET tools_json = '[]' WHERE server_name = 'echo'").run();
			mgr2 = new McpManager(db);
			mgr2.start();
			await mgr2.waitInitial();
			expect(readPids(startLog)).toHaveLength(2);
			expect(mgr2.toolNames()).toEqual(["mcp_echo_echo"]);
			await mgr2.close();

			// 2) Tampered tool name (prototype pollution attempt) must be treated as a cache miss.
			const tampered = JSON.stringify([{ name: "__proto__", tool: "echo", description: "", schema: { type: "object" } }]);
			db.query("UPDATE mcp_tool_cache SET tools_json = $j WHERE server_name = 'echo'").run({ j: tampered });
			mgr3 = new McpManager(db);
			mgr3.start();
			await mgr3.waitInitial();
			expect(readPids(startLog)).toHaveLength(3);
			expect(mgr3.toolNames()).toEqual(["mcp_echo_echo"]);
		} finally {
			await mgr3?.close();
			await mgr2?.close();
			await mgr1.close();
			db.close();
			rmSync(root, { recursive: true, force: true });
		}
	}, 20_000);

	test("reload during in-flight lazy startup waits for replacement connection instead of throwing not connected", async () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "pipaya-mcp-reload-race-")));
		const startLog = join(root, "starts.log");
		const db = openDb(join(root, "app.db"));
		const mgr1 = new McpManager(db);
		let mgr2: McpManager | undefined;
		try {
			mgr1.add({
				name: "echo",
				enabled: true,
				transport: "stdio",
				command: process.execPath,
				args: [SERVER],
				env: { MCP_START_LOG: startLog, MCP_START_DELAY_MS: "350" },
			});
			await mgr1.waitFor("echo", 15_000);
			await mgr1.close();

			mgr2 = new McpManager(db);
			const rev0 = mgr2.catalogRevision;
			mgr2.start();
			await mgr2.waitInitial();

			const tool = mgr2.toolDefs().mcp_echo_echo!.create("/", [], {});
			const pendingCall = tool.execute("c-race", { text: "survived-reload" }, undefined);
			// Wait until lazy child process has started, then reload to replace the Conn with a connecting one.
			await until(async () => readPids(startLog).length, (n) => n >= 2);
			mgr2.reload("echo");
			expect(mgr2.catalogRevision).toBeGreaterThan(rev0);

			const res = await pendingCall;
			expect(res.content[0]).toEqual({ type: "text", text: "survived-reload" });
		} finally {
			await mgr2?.close();
			await mgr1.close();
			db.close();
			rmSync(root, { recursive: true, force: true });
		}
	}, 20_000);
});
