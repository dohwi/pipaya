import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp, type App } from "../src/app.ts";
import { openDb } from "../src/db.ts";
import { TOOL_DEFS } from "../src/tools.ts";
import { ECHO_MODEL, echoProviderBody, startEchoUpstream } from "./support/openai-upstream.ts";

let app: App;
let root: string;
let dir: string;
const boot = () => buildApp({ host: "0.0.0.0", port: 0, dataDir: root, dbPath: join(root, "test.db"), token: "example", workspaceRoot: root, logLevel: "silent" }, { strictResponses: true, home: root, builtinSkills: false });
const send = async (method: "POST" | "GET" | "PUT" | "DELETE", url: string, payload?: object, status = 200) => {
	const res = await app.server.inject({ method, url, payload, headers: { authorization: "Bearer example" } });
	expect(res.statusCode).toBe(status);
	return res.json();
};
const change = (id: string, payload: object, status = 200) => send("PUT", `/server-extensions/${encodeURIComponent(id)}/execution`, payload, status);
const sample = (name: string) => `export default pi => {
	pi.registerMethod("refresh", () => pi.ui.invalidateIcons());
	pi.registerCommand("inspect", { handler: () => "${name}" });
	pi.registerTool({ name: "sample", description: "${name}", switchable: false, alwaysActive: true, parameters: pi.Type.Object({}),
		execute: async (_id, args, _ctx, signal) => {
			if (args.wait) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
			return { content: [{ type: "text", text: "${name}" }] };
		} });
}`;

beforeEach(async () => {
	root = mkdtempSync(join(tmpdir(), "ext-policy-"));
	dir = join(root, "extensions");
	mkdirSync(dir);
	writeFileSync(join(dir, "first.js"), sample("first"));
	app = await boot();
});
afterEach(async () => { await app.close(); rmSync(root, { recursive: true, force: true }); });

test("an unloaded tool cannot dispatch, publish late results, or bind to a same-name replacement", async () => {
	const old = app.sessions.toolDefs().sample!.create(root);
	const pending = old.execute("pending", { wait: true });
	const ended = pending.then(() => "unexpected success", (e: Error) => e.message);
	writeFileSync(join(dir, "first.js"), sample("new"));
	await send("POST", "/server-extensions/reload");
	expect(await ended).toContain("unloaded");
	await expect(old.execute("late", {})).rejects.toThrow("unloaded");
	const next = app.sessions.toolDefs().sample!.create(root);
	expect(next.description).toBe("new");
	await send("DELETE", "/server-extensions/first");
	await expect(next.execute("late", {})).rejects.toThrow("unloaded");
	expect(app.sessions.toolDefs().sample).toBeUndefined();
});

test("a reply after removal cannot start a tool and the next model step drops the stale definition", async () => {
	const entered = Promise.withResolvers<void>(), answer = Promise.withResolvers<void>();
	const upstream = startEchoUpstream(async body => {
		if (body.messages.at(-1)?.role === "tool") return { text: "done" };
		entered.resolve();
		await answer.promise;
		return { text: "", tool: { name: "sample", args: "{}" } };
	});
	try {
		await send("PUT", "/configuration/providers/echo", echoProviderBody(upstream.baseUrl));
		await send("PUT", "/configuration/defaults", { provider: "echo", model: ECHO_MODEL.id });
		const { id } = await send("POST", "/sessions", { cwd: root }, 201);
		await send("POST", `/sessions/${id}/messages`, { text: "test" }, 202);
		await entered.promise;
		await change("first", { enabled: false });
		answer.resolve();
		for (let i = 0; i < 200 && app.sessions.isRunning(id); i++) await Bun.sleep(15);
		const list = (await send("GET", `/sessions/${id}/messages`)).messages as { message: { role: string; content: unknown; isError?: boolean } }[];
		const result = list.find(e => e.message.role === "toolResult")!.message;
		expect(result.isError).toBe(true);
		expect(JSON.stringify(result.content)).toContain("unloaded");
		expect(upstream.requests.filter(r => r.body.tools).map(r => r.body.tools.some((t: any) => t.function.name === "sample"))).toEqual([true, false]);
	} finally { answer.resolve(); upstream.stop(); }
});

test("server stop persists without running module code, and tool switches survive a stopped owner", async () => {
	const config = async () => (await send("GET", "/configuration")).tools;
	expect((await send("GET", "/server-extensions")).canManage).toBe(true);
	expect((await config()).toggleable).toContain("sample");
	await send("PUT", "/configuration/tools", { disabled: ["sample"] });
	expect(app.sessions.previewContext(root).toolSpecs!.find(t => t.name === "sample")?.enabled).toBe(false);
	await change("first", { enabled: false });
	await send("PUT", "/configuration/tools", { disabled: ["glob"] });
	expect((await config()).toggleable).not.toContain("sample");
	const marker = join(root, "imported");
	writeFileSync(join(dir, "first.js"), `import {writeFileSync} from "node:fs";writeFileSync(${JSON.stringify(marker)}, "ran");${sample("updated")}`);
	await app.close();
	app = await boot();
	expect((await send("GET", "/server-extensions")).extensions[0]).toMatchObject({ enabled: false, tools: [], commands: [], methods: [] });
	expect(existsSync(marker)).toBe(false);
	await change("first", { enabled: true });
	expect(existsSync(marker)).toBe(true);
	expect((await config()).disabled.sort()).toEqual(["glob", "sample"]);
	await change("unknown", { enabled: true }, 404);
	await change("first", { enabled: true, provider: "second" }, 400);
});

test("stopping one entry stops the entire package without giving up the settings schema", async () => {
	const folder = join(dir, "bundle");
	mkdirSync(folder);
	writeFileSync(join(folder, "package.json"), JSON.stringify({ pipaya: { extensions: ["a.js", "b.js"], settings: [{ key: "mode", type: "string", label: "Mode" }] } }));
	for (const file of ["a", "b"]) writeFileSync(join(folder, `${file}.js`), `export default pi => pi.registerMethod("echo", () => true)`);
	await send("POST", "/server-extensions/reload");
	await Promise.all([change("bundle/a", { enabled: false }), change("first", { enabled: false })]);
	const { extensions } = await send("GET", "/server-extensions");
	expect(extensions).toHaveLength(3);
	for (const ext of extensions) expect(ext).toMatchObject({ enabled: false, methods: [] });
	expect(extensions.find((e: any) => e.name === "bundle/b").settings[0].key).toBe("mode");
	await send("POST", "/server-extensions/bundle%2Fb/methods/echo", {}, 404);
	await change("bundle/b", { enabled: true });
	expect((await send("POST", "/server-extensions/bundle%2Fa/methods/echo")).result).toBe(true);
});

test("a conflict needs an explicit provider and a missing selection does not silently switch", async () => {
	writeFileSync(join(dir, "second.js"), sample("second"));
	await send("POST", "/server-extensions/reload");
	const choice = { kind: "tool", name: "sample", provider: "second" };
	const list = () => send("GET", "/server-extensions");
	expect(app.sessions.toolDefs().sample).toBeUndefined();
	expect((await list()).commands).toEqual([]);
	expect((await list()).extensions[0].conflicts[0]).toMatchObject({ candidates: ["first", "second"], selected: null });
	await change("first", { ...choice, provider: "third" }, 400);
	await change("first", choice);
	await change("second", { kind: "command", name: "inspect", provider: "first" });
	expect((await list()).commands).toEqual([{ name: "inspect", extension: "first" }]);
	expect(app.sessions.toolDefs().sample!.description).toBe("second");
	await change("second", { enabled: false });
	expect(app.sessions.toolDefs().sample).toBeUndefined();
	await change("first", { ...choice, provider: null });
	expect(app.sessions.toolDefs().sample!.description).toBe("first");
});

test("a builtin is never silently replaced or unlocked, and an invalid load revokes old handlers", async () => {
	const file = join(dir, "first.js");
	writeFileSync(file, sample("custom").replace('name: "sample"', 'name: "read"').replace("switchable: false", "switchable: true"));
	await send("POST", "/server-extensions/reload");
	expect(app.sessions.toolDefs().read).toBe(TOOL_DEFS.read!);
	await change("first", { kind: "tool", name: "read", provider: "first" });
	const old = app.sessions.toolDefs().read!.create(root);
	expect(old.description).toBe("custom");
	await send("PUT", "/configuration/tools", { disabled: ["read"] }, 400);
	writeFileSync(file, 'export default () => { throw Error("broken") }');
	await send("POST", "/server-extensions/reload");
	await expect(old.execute("stale", {})).rejects.toThrow("unloaded");
	expect(app.sessions.toolDefs().read).toBe(TOOL_DEFS.read!);
});

test("any server extension can request a live, data-free icon refresh", async () => {
	const seen: unknown[] = [];
	const stop = app.bus.subscribe(e => { if (e.type === "tool_icons_updated") seen.push([e.sessionId, e.id, e.data]); });
	try {
		await send("POST", "/server-extensions/first/methods/refresh");
		expect(seen).toEqual([[null, 0, {}]]);
	} finally { stop(); }
});

test("portable settings cannot authorize replacements or start a stopped package", async () => {
	await change("first", { enabled: false });
	const db = openDb(join(root, "test.db"));
	try {
		expect(db.query("SELECT data FROM settings WHERE key = 'extension_execution'").get()).toBeNull();
		db.query("INSERT INTO settings (key,data) VALUES ('extension_execution', ?)").run(JSON.stringify({ disabled: [], providers: [["tool:read", "first"]] }));
		writeFileSync(join(dir, "first.js"), sample("custom").replace('name: "sample"', 'name: "read"'));
		await send("POST", "/server-extensions/reload");
		expect((await send("GET", "/server-extensions")).extensions[0].enabled).toBe(false);
		await change("first", { enabled: true });
		expect(app.sessions.toolDefs().read).toBe(TOOL_DEFS.read!);
	} finally { db.close(); }
});

test("a corrupt local execution policy blocks imports but not startup or explicit recovery", async () => {
	await app.close();
	const db = openDb(join(root, "test.db"));
	const marker = join(root, "unexpected");
	writeFileSync(join(dir, "second.js"), `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "ran");${sample("second")}`);
	try {
		db.exec("INSERT INTO extension_execution (id,data) VALUES (1,'bad-json')");
		app = await boot();
		const { extensions } = await send("GET", "/server-extensions");
		expect(extensions.map((e: any) => [e.enabled, !!e.error])).toEqual([[false, true], [false, true]]);
		expect(app.sessions.toolDefs().sample).toBeUndefined();
		await change("first", { enabled: true });
		expect(db.query("SELECT quarantined FROM extension_execution").get()).toEqual({ quarantined: "bad-json" });
		await send("POST", "/server-extensions/reload");
		expect(app.sessions.toolDefs().sample!.description).toBe("first");
		expect(existsSync(marker)).toBe(false);
	} finally { db.close(); }
});
