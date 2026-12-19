import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "../src/app.ts";
import { openDb } from "../src/db.ts";
import { MASK, McpManager } from "../src/mcp.ts";

const invalid = ["", "A", "team_tools", "team.tools", "a b", " a", "a ", "a--b", "-a", "a-", "한글", "../x"];
const server = { enabled: false, transport: "stdio", command: "echo" } as const;

test("ordinary create routes require exact catalog IDs; lists, edits and lookups retain legacy keys", async () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pipaya-catalog-")));
	const dir = join(root, ".agents", "subagents");
	mkdirSync(dir, { recursive: true });
	const legacy = join(dir, "QA_Review.v1.md");
	writeFileSync(legacy, "Original");
	const cfg = { host: "0.0.0.0", port: 0, dataDir: root, dbPath: join(root, "app.db"), token: "catalog-test", workspaceRoot: root, logLevel: "silent" } as const;
	const app = await buildApp(cfg, { strictResponses: true, home: root, builtinSkills: false, extensionDirs: [] });
	const request = (method: "POST" | "PUT" | "DELETE", url: string, payload?: object) => app.server.inject({
		method, url, payload, headers: { authorization: `Bearer ${cfg.token}`, "x-pipaya-internal": "not-an-internal-request" },
	});
	const role = { scope: "global", description: "QA 팀", tools: ["read"], maxTurns: 3, prompt: "Updated" };
	try {
		for (const [path, max, body, status] of [
			["/configuration/subagents", 40, role, 200],
			["/templates", 64, { scope: "global", body: "Prompt" }, 200],
			["/skills", 64, { description: "Test", manualOnly: true, body: "Test" }, 201],
			["/mcp", 32, server, 201],
		] as const) {
			for (const name of [...invalid, "a".repeat(max + 1)]) {
				const result = await request("POST", path, { ...body, name });
				expect(result.statusCode).toBe(400);
				if (name === "team_tools") expect(result.body).toContain("single hyphens");
			}
			const name = `2-${"x".repeat(max - 2)}`;
			expect((await request("POST", path, { ...body, name })).statusCode).toBe(status);
			expect((await request("POST", path, { ...body, name })).statusCode).toBe(409);
		}
		for (const name of [...invalid, "x".repeat(33)]) {
			expect((await request("PUT", "/mcp", { servers: [{ ...server, name }] })).statusCode).toBe(400);
		}
		const edited = await request("PUT", "/configuration/subagents/QA_Review.v1", role);
		expect(edited.statusCode).toBe(200);
		expect(readFileSync(legacy, "utf8")).toContain("Updated");
		expect((await request("PUT", "/configuration/subagents/QA_Review.v1/enabled", { scope: "global", enabled: false })).statusCode).toBe(200);
		expect((await request("DELETE", "/configuration/subagents/QA_Review.v1?scope=global")).statusCode).toBe(200);
	} finally {
		await app.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test("import and restart preserve exact MCP IDs, secrets, tool calls and labels without conflating separators", async () => {
	const db = openDb(":memory:");
	const old = new McpManager(db);
	const legacy = { ...server, name: "browser_hub", command: process.execPath, args: [join(import.meta.dir, "support", "mcp-echo-server.ts")], env: { PREFIX: "legacy:" } };
	const mixed = { ...server, name: "Mixed" };
	const label = "GitHub 도구 (QA)";
	const current = { ...server, name: "browser-hub", displayName: label };
	const mgr = new McpManager(db);
	try {
		old.set([legacy, mixed], { importing: true });
		await old.close();
		mgr.start();
		expect(mgr.add(current).servers.map((s) => s.name)).toEqual([legacy.name, mixed.name, current.name]);
		expect(() => mgr.add({ ...server, name: "mixed" })).toThrow(/already exists/);
		expect(() => mgr.set([{ ...mixed, name: "mixed" }])).toThrow(/duplicate/);
		expect(() => mgr.set([legacy, { ...mixed, name: "new_legacy" }])).toThrow(/single hyphens/);
		expect(mgr.info().servers[2]?.displayName).toBe(label);
		const cleared = mgr.set([{ ...legacy, env: { PREFIX: MASK } }, mixed, { ...server, name: current.name }]);
		expect(cleared.servers[2]).toMatchObject({ name: current.name });
		expect(cleared.servers[2]?.displayName).toBeUndefined();
		mgr.patch("BROWSER_HUB", { enabled: true, displayName: label });
		const info = await mgr.waitFor(legacy.name, 10_000);
		expect(info.servers[0]).toMatchObject({ name: legacy.name, displayName: label, tools: [{ name: "mcp_browser_hub_echo" }] });
		const echo = mgr.toolDefs().mcp_browser_hub_echo!.create("/", [], {});
		expect((await echo.execute("call", { text: "ok" })).content[0]).toEqual({ type: "text", text: "legacy:ok" });
		const renamedLabel = "브라우저 Hub · QA";
		const disabled = mgr.patch(legacy.name, { enabled: false, displayName: renamedLabel });
		expect(disabled.servers[0]).toMatchObject({ name: legacy.name, enabled: false, displayName: renamedLabel, status: "off" });
		const saved = mgr.set([{ ...legacy, displayName: renamedLabel, env: { PREFIX: MASK } }, mixed, current]);
		expect(saved.servers[0]).toMatchObject({ name: legacy.name, enabled: false, displayName: renamedLabel });
		mgr.patch(legacy.name, { enabled: true });
		const restarted = await mgr.waitFor(legacy.name, 10_000);
		expect(restarted.servers[0]).toMatchObject({ name: legacy.name, enabled: true, displayName: renamedLabel, status: "ready" });
		const again = mgr.toolDefs().mcp_browser_hub_echo!.create("/", [], {});
		expect((await again.execute("after", { text: "ok" })).content[0]).toEqual({ type: "text", text: "legacy:ok" });
		mgr.remove(legacy.name);
		expect(() => mgr.add(legacy)).toThrow(/single hyphens/);
	} finally {
		await mgr.close();
		db.close();
	}
}, 15_000);
