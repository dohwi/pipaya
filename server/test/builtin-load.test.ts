import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "../src/app.ts";
import { nativeLoadout } from "../src/builtin-load.ts";
import { BUILTIN_LOAD, loadedBuiltins } from "../src/builtin-receipts.ts";
import { enabledTools, planTools } from "../src/tool-plan.ts";
import { TOOL_DEFS } from "../src/tools.ts";
import { ECHO_MODEL, echoProviderBody, startEchoUpstream } from "./support/openai-upstream.ts";

const management = ["app_settings", "mcp", "schedule", "server_settings", "sidebar"];

test("loading cannot replace an extension, resolve a missing tool or enable an off tool", () => {
	const plan = planTools({ chosen: management, always: [], disabled: ["schedule"] });
	const { sidebar: _, ...defs } = TOOL_DEFS;
	const custom = { ...defs, mcp: { ...TOOL_DEFS.mcp!, description: "extension" } };
	const result = nativeLoadout(plan, custom, new Set(["schedule", "app_settings"]));
	expect(result.defs.mcp).toBe(custom.mcp);
	expect(enabledTools(result.plan)).toContain("mcp");
	expect(enabledTools(result.plan)).not.toContain("schedule");
	expect(enabledTools(result.plan)).toContain("app_settings");
	const loader = result.defs[BUILTIN_LOAD]!.create("/work");
	expect(loader.parameters.properties.names.items.enum).toEqual(["app_settings", "server_settings"]);
	const collision = { ...custom, [BUILTIN_LOAD]: { ...custom.mcp, name: BUILTIN_LOAD } };
	expect(nativeLoadout(plan, collision, new Set())).toEqual({ plan, defs: collision });
	expect(nativeLoadout(plan, custom, new Set(management)).plan).toBe(plan);
	const receipt = { role: "toolResult" as const, toolName: BUILTIN_LOAD, timestamp: 1, toolCallId: "one", content: [], isError: false, details: { loaded: ["sidebar", "bash"] } };
	expect([...loadedBuiltins([receipt])]).toEqual(["sidebar"]);
	expect(loadedBuiltins([{ ...receipt, isError: true }, { ...receipt, toolName: "other" }]).size).toBe(0);
});

test("native wire: small stable coding catalog; load only selected schemas, replay the exact fork prefix and forget compacted loads", async () => {
	const root = mkdtempSync(join(tmpdir(), "pipaya-builtin-"));
	const cfg = { host: "0.0.0.0", port: 0, dataDir: root, dbPath: join(root, "fixture.db"), token: "fixture", workspaceRoot: root, logLevel: "silent" };
	const start = () => buildApp(cfg, { home: root, extensionDirs: [], builtinSkills: false, strictResponses: true });
	const upstream = startEchoUpstream();
	let app = await start();
	try {
		for (const [url, payload] of [["providers/echo", echoProviderBody(upstream.baseUrl)], ["defaults", { provider: "echo", model: ECHO_MODEL.id }]] as const) {
			const r = await app.server.inject({ method: "PUT", url: `/configuration/${url}`, payload, headers: { authorization: "Bearer fixture" } });
			expect(r.statusCode).toBe(200);
		}
		const { id } = await app.sessions.create({ cwd: root });
		const visible = (sid: string) => app.sessions.context(sid).toolSpecs.filter(t => t.enabled).map(t => t.name);
		const send = async (text: string) => {
			const at = upstream.requests.length;
			await app.sessions.send(id, { text });
			await app.sessions.idle();
			return upstream.requests.slice(at).filter(r => r.body.tools).map(r => r.body.tools.map((t: any) => t.function));
		};
		const names = (tools: { name: string }[]) => tools.map(t => t.name);
		const catalog = (tools: any[]) => tools.find(t => t.name === BUILTIN_LOAD).parameters.properties.names.items.enum;
		const [first] = await send("code only");
		expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThan(17_000);
		expect(names(first)).toEqual(visible(id));
		expect(names(first)).toContain("peer");
		expect(names(first)).toContain("ask_user");
		expect(names(first)).toContain("goal");
		expect([...catalog(first)].sort()).toEqual(management);
		expect(names(first).filter(n => management.includes(n))).toEqual([]);
		const [same, loaded] = await send('!builtin_load {"names":["sidebar","schedule","schedule"]}');
		expect(same).toEqual(first);
		expect(names(loaded).filter(n => management.includes(n)).sort()).toEqual(["schedule", "sidebar"]);
		expect(catalog(loaded)).toEqual(catalog(first));
		expect(loaded.find((t: any) => t.name === "sidebar").parameters.required).toContain("action");
		expect((await send("again"))[0]).toEqual(loaded);
		const fork = await app.sessions.fork(id);
		const prefix = await app.sessions.fork(id, 0);
		expect(visible(fork.id)).toContain("schedule");
		expect(visible(prefix.id)).not.toContain("schedule");
		await app.close();
		app = await start();
		expect(visible(id)).toContain("schedule");
		expect(names((await send("resumed"))[0])).toContain("schedule");
		app.sessions.update(id, { toolOverrides: { schedule: false, mcp: true } });
		const [switched, rejected] = await send('!builtin_load {"names":["server_settings","schedule"]}');
		expect(names(switched)).toContain("mcp");
		expect(names(switched)).not.toContain("schedule");
		expect(catalog(switched)).not.toContain("schedule");
		expect(names(rejected)).not.toContain("server_settings");
		expect(names(rejected)).not.toContain("schedule");
		await app.sessions.compact(id);
		// The first cut keeps the second user turn, including its load; the next drops it.
		expect(visible(id)).toContain("sidebar");
		await send("continue");
		await app.sessions.compact(id);
		expect(visible(id)).not.toContain("sidebar");
		expect(visible(id)).toContain("mcp");
		expect(names((await send("post compact"))[0])).not.toContain("sidebar");
	} finally {
		await app.close();
		upstream.stop();
		rmSync(root, { recursive: true, force: true });
	}
}, 20_000);
