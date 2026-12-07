import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "../src/app.ts";
import type { Config } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { McpManager, mcpInstructionsKey } from "../src/mcp.ts";
import type { McpInstructionsGateState } from "../src/session-types.ts";
import { startStatefulMcpHttp, type StatefulMcpHttp } from "./support/mcp-http-server.ts";
import { ECHO_MODEL, echoProviderBody, startEchoUpstream, type Plan } from "./support/openai-upstream.ts";

const OLD = "Use short inputs. Version one.";
const NEW = "Always pass upper-case text. Version two.";
const TOOL = "mcp_stateful_shout";

/** A session app wired to one stateful HTTP MCP server (one tool: non-deferred, its instructions go into the prompt). */
async function setup(instructions: string | undefined) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pipaya-mcp-reconnect-")));
	const remote = startStatefulMcpHttp();
	remote.setInstructions(instructions);
	// "!twin <a> <b>": two sibling calls of the same tool in one assistant step.
	const upstream = startEchoUpstream((body) => {
		const last = body.messages?.at(-1);
		const c = last?.content;
		const text = typeof c === "string" ? c : Array.isArray(c) ? c.map((p: any) => (p?.type === "text" ? p.text : "")).join("") : "";
		const m = last?.role === "user" ? /^!twin (\S+) (\S+)$/.exec(text) : null;
		if (!m) return undefined;
		return { text: "Running twice…", tools: [m[1], m[2]].map((t) => ({ name: TOOL, args: JSON.stringify({ text: t }) })) } satisfies Plan;
	});
	const cfg: Config = { host: "0.0.0.0", port: 0, dataDir: root, dbPath: join(root, "app.db"), token: "mcp-reconnect", workspaceRoot: root, logLevel: "silent" };
	const app = await buildApp(cfg, { home: root, builtinSkills: false, extensionDirs: [] });
	const api = async (method: "GET" | "PUT" | "POST", url: string, payload?: object) => {
		const res = await app.server.inject({ method, url, payload, headers: { authorization: `Bearer ${cfg.token}` } });
		return { status: res.statusCode, json: res.body ? res.json() : undefined };
	};
	const sessions = app.sessions as any;
	const untilIdle = async (id: string) => {
		for (let i = 0; i < 600; i++) {
			if (!(await api("GET", `/sessions/${id}/status`)).json.running) return;
			await Bun.sleep(15);
		}
		throw new Error("never idle");
	};
	/** Sends a user message and returns this run's tool results (text) in order. */
	const send = async (id: string, text: string) => {
		upstream.requests.length = 0;
		expect((await api("POST", `/sessions/${id}/messages`, { text })).status).toBe(202);
		await untilIdle(id);
		const last = upstream.requests.at(-1)?.body?.messages ?? [];
		const results = (last as any[]).filter((m) => m.role === "tool").map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)));
		return results.slice(-(text.startsWith("!twin") ? 2 : 1));
	};
	expect((await api("PUT", "/configuration/providers/echo", echoProviderBody(upstream.baseUrl))).status).toBe(200);
	expect((await api("PUT", "/configuration/defaults", { provider: "echo", model: ECHO_MODEL.id })).status).toBe(200);
	expect((await api("PUT", "/mcp", { servers: [{ name: "stateful", enabled: true, transport: "http", url: remote.url }] })).status).toBe(200);
	await sessions.mcp.waitFor("stateful", 10_000);
	const id = (await api("POST", "/sessions", { cwd: root })).json.id as string;
	const close = async () => {
		await app.close();
		upstream.stop();
		remote.stop();
		rmSync(root, { recursive: true, force: true });
	};
	return { root, remote, app, api, sessions, id, send, close };
}

/** Expire every remote MCP session and make the next initialize answer with `next` instructions. */
function expireWith(remote: StatefulMcpHttp, next: string | undefined) {
	remote.expireAllSessions();
	remote.setInstructions(next);
}

describe("MCP server instructions across reconnects (gate bound to the dispatched connection)", () => {
	test("HTTP session expiry, reconnect with DIFFERENT instructions: nothing executes on either connection; the retry runs once", async () => {
		const t = await setup(OLD);
		try {
			const first = await t.send(t.id, `!${TOOL} {"text":"a"}`);
			expect(first[0]).toContain("A");
			expect(first[0]).not.toContain("Not executed");
			expect(t.remote.callCount).toBe(1);

			expireWith(t.remote, NEW);
			const held = await t.send(t.id, `!${TOOL} {"text":"b"}`);
			expect(held[0]).toContain("Not executed yet");
			expect(held[0]).toContain('<mcp_server_instructions server="stateful"');
			expect(held[0]).toContain(NEW);
			expect(held[0]).toContain("UNTRUSTED");
			expect(t.remote.callCount).toBe(1); // not sent on the old (404) nor on the new connection
			expect(t.remote.initializeCount).toBe(2);

			const retry = await t.send(t.id, `!${TOOL} {"text":"b"}`);
			expect(retry[0]).toContain("B");
			expect(retry[0]).not.toContain("Not executed");
			expect(t.remote.callCount).toBe(2);
			expect(t.remote.initializeCount).toBe(2);
		} finally {
			await t.close();
		}
	}, 30_000);

	test("reconnect where the old connection had no instructions and the new one has some: held once, then runs once", async () => {
		const t = await setup(undefined);
		try {
			expect((await t.send(t.id, `!${TOOL} {"text":"a"}`))[0]).toContain("A");
			expect(t.remote.callCount).toBe(1);

			expireWith(t.remote, NEW);
			const held = await t.send(t.id, `!${TOOL} {"text":"b"}`);
			expect(held[0]).toContain("Not executed yet");
			expect(held[0]).toContain(NEW);
			expect(t.remote.callCount).toBe(1);

			expect((await t.send(t.id, `!${TOOL} {"text":"b"}`))[0]).toContain("B");
			expect(t.remote.callCount).toBe(2);
		} finally {
			await t.close();
		}
	}, 30_000);

	test("reconnect with identical instructions (or none on both sides): the automatic retry still runs the call exactly once", async () => {
		for (const text of [OLD, undefined]) {
			const t = await setup(text);
			try {
				expect((await t.send(t.id, `!${TOOL} {"text":"a"}`))[0]).toContain("A");
				expect(t.remote.callCount).toBe(1);

				expireWith(t.remote, text);
				const recovered = await t.send(t.id, `!${TOOL} {"text":"b"}`);
				expect(recovered[0]).toContain("B");
				expect(recovered[0]).not.toContain("Not executed");
				expect(t.remote.callCount).toBe(2);
				expect(t.remote.initializeCount).toBe(2);
			} finally {
				await t.close();
			}
		}
	}, 30_000);

	test("reload or patch replacing the connection between the gate and the dispatch: no dispatch on the unchecked connection", async () => {
		const t = await setup(OLD);
		try {
			const seen = new Set([mcpInstructionsKey("stateful", OLD)]);
			const state: McpInstructionsGateState = { seen: (k) => seen.has(k), markSeen: (k) => seen.add(k), step: {} };
			const msg = { step: 1 };
			const tool = t.sessions.mcp.toolDefs()[TOOL].create(t.root, [], { mcpInstructionsAtDispatch: t.sessions.mcpInstructionsAtDispatch(() => state) });

			// Gate passes against the current connection (its instructions were seen)...
			expect(await t.sessions.mcpInstructionsGate(TOOL, msg, state)).toBeUndefined();
			// ...then a reload brings up a new connection with other instructions before the call is dispatched.
			t.remote.setInstructions(NEW);
			t.sessions.mcp.reload("stateful");
			const held = await tool.execute("c1", { text: "x" });
			expect(held.isError).toBe(true);
			expect(held.content[0].text).toContain(NEW);
			expect(t.remote.callCount).toBe(0);
			expect(seen.has(mcpInstructionsKey("stateful", NEW))).toBe(true);
			// A sibling of the same step that passed the gate before is held too (shown with another call in this step).
			const sibling = await tool.execute("c2", { text: "y" });
			expect(sibling.content[0].text).toContain("were just shown with another call in this step");
			expect(t.remote.callCount).toBe(0);
			// The model's retry (next step) runs once.
			expect(await t.sessions.mcpInstructionsGate(TOOL, { step: 2 }, state)).toBeUndefined();
			expect((await tool.execute("c3", { text: "x" })).content[0].text).toBe("X");
			expect(t.remote.callCount).toBe(1);

			// Patch (new connection config) with yet other instructions: same.
			const third = "Third version.";
			t.remote.setInstructions(third);
			expect(await t.sessions.mcpInstructionsGate(TOOL, { step: 3 }, state)).toBeUndefined();
			t.sessions.mcp.patch("stateful", { headers: { "x-test": "1" } });
			const patched = await tool.execute("c4", { text: "z" });
			expect(patched.content[0].text).toContain(third);
			expect(t.remote.callCount).toBe(1);

			expect(patched.details).toEqual({ mcpInstructionsHeld: true });

			// Reload with unchanged instructions: no hold.
			t.sessions.mcp.reload("stateful");
			expect(await t.sessions.mcpInstructionsGate(TOOL, { step: 4 }, state)).toBeUndefined();
			expect((await tool.execute("c5", { text: "w" })).content[0].text).toBe("W");
			expect(t.remote.callCount).toBe(2);

			// No context to check against (session left memory mid-call): fail closed when there are instructions.
			const orphan = t.sessions.mcp.toolDefs()[TOOL].create(t.root, [], { mcpInstructionsAtDispatch: t.sessions.mcpInstructionsAtDispatch(() => undefined) });
			expect((await orphan.execute("c6", { text: "o" })).content[0].text).toContain("could not be checked");
			expect(t.remote.callCount).toBe(2);
		} finally {
			await t.close();
		}
	}, 30_000);

	test("concurrency: two sibling calls in one step during a reconnect: neither executes before the instructions are shown; the retry runs each once", async () => {
		const t = await setup(OLD);
		try {
			expect((await t.send(t.id, `!${TOOL} {"text":"a"}`))[0]).toContain("A");
			expect(t.remote.callCount).toBe(1);

			expireWith(t.remote, NEW);
			const held = await t.send(t.id, "!twin one two");
			expect(held).toHaveLength(2);
			expect(held.filter((r) => r.includes(NEW))).toHaveLength(1); // shown once, with one of the two calls
			expect(held.every((r) => r.includes("Not executed"))).toBe(true);
			expect(t.remote.callCount).toBe(1);
			expect(t.remote.initializeCount).toBe(2); // one shared reconnect

			const retry = await t.send(t.id, "!twin one two");
			expect(retry.some((r) => r.includes("ONE"))).toBe(true);
			expect(retry.some((r) => r.includes("TWO"))).toBe(true);
			expect(t.remote.callCount).toBe(3);
		} finally {
			await t.close();
		}
	}, 30_000);
});

describe("MCP instructions state: none vs unknown", () => {
	test("a server without instructions proceeds; a failed (lazy) start or reconnect reports the connection error and executes nothing", async () => {
		// HTTP server that sends no instructions: "none", the call runs.
		const remote = startStatefulMcpHttp();
		const db = openDb(":memory:");
		const mgr = new McpManager(db);
		const root = realpathSync(mkdtempSync(join(tmpdir(), "pipaya-mcp-unknown-")));
		try {
			mgr.add({ name: "stateful", enabled: true, transport: "http", url: remote.url });
			await mgr.waitFor("stateful", 10_000);
			expect(await mgr.instructionsBeforeCall("stateful")).toBe("none");
			const asked: unknown[] = [];
			const tool = mgr.toolDefs()[TOOL]!.create("/", [], { mcpInstructionsAtDispatch: (_s, hit) => { asked.push(hit); return undefined; } });
			expect((await tool.execute("c1", { text: "ok" })).content[0]).toEqual({ type: "text", text: "OK" });
			expect(asked).toEqual([undefined]);
			expect(remote.callCount).toBe(1);

			// Reconnect fails (initialize error): the connection error is reported, no instructions invented, nothing sent.
			remote.expireAllSessions();
			remote.setFailInitialize(503);
			await expect(tool.execute("c2", { text: "fail" })).rejects.toThrow(/reconnect failed/i);
			expect(asked).toEqual([undefined]);
			expect(remote.callCount).toBe(1);
			expect(await mgr.instructionsBeforeCall("stateful")).toBe("unknown");
			expect(await mgr.instructionsBeforeCall("nope")).toBe("unknown");

			// Lazy cached stdio server whose start fails: "unknown" (not "none"), the call reports the error.
			const script = join(root, "srv.ts");
			const callLog = join(root, "calls.log");
			writeFileSync(script, `import { appendFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
const server = new McpServer({ name: "lazy", version: "1.0.0" }, { instructions: "lazy hint" });
server.registerTool("op", { description: "op", inputSchema: { input: z.string() } }, async ({ input }) => {
	appendFileSync(process.env.CALL_LOG!, input + "\\n");
	return { content: [{ type: "text", text: input }] };
});
await server.connect(new StdioServerTransport());
`);
			const cfg = { name: "lazy", enabled: true, transport: "stdio" as const, command: process.execPath, args: [script], env: { CALL_LOG: callLog } };
			const fileDb = openDb(join(root, "app.db"));
			const warm = new McpManager(fileDb);
			warm.set([cfg]);
			await warm.waitFor("lazy", 15_000);
			await warm.close();
			writeFileSync(script, "process.exit(3);\n"); // same launch config (cache stays valid), but it can no longer start
			const lazy = new McpManager(fileDb);
			try {
				lazy.start();
				expect(lazy.serverOfTool("mcp_lazy_op")).toBe("lazy");
				const lazyTool = lazy.toolDefs().mcp_lazy_op!.create("/", [], { mcpInstructionsAtDispatch: () => "held" });
				expect(await lazy.instructionsBeforeCall("lazy")).toBe("unknown");
				await expect(lazyTool.execute("l1", { input: "x" })).rejects.toThrow(/not connected|failed to start/);
				expect(existsSync(callLog) ? readFileSync(callLog, "utf8") : "").toBe("");
			} finally {
				await lazy.close();
				fileDb.close();
			}
		} finally {
			await mgr.close();
			db.close();
			remote.stop();
			rmSync(root, { recursive: true, force: true });
		}
	}, 30_000);
});
