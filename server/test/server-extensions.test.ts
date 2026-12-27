import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp, type App } from "../src/app.ts";
import type { Config } from "../src/config.ts";
import { ECHO_MODEL, echoProviderBody, startEchoUpstream, type EchoUpstream } from "./support/openai-upstream.ts";

let app: App;
let dir: string;
let ws: string;
let extDir: string;
let upstream: EchoUpstream;

const api = async (method: any, url: string, payload?: unknown) => {
	const r = await app.server.inject({
		method, url,
		headers: { authorization: "Bearer test-token", ...(payload !== undefined ? { "content-type": "application/json" } : {}) },
		...(payload !== undefined ? { payload: JSON.stringify(payload) } : {}),
	});
	return { status: r.statusCode, json: r.body ? r.json() : undefined };
};
const untilIdle = async (id: string) => {
	for (let i = 0; i < 300; i++) {
		if (!(await api("GET", `/sessions/${id}/status`)).json.running) return;
		await Bun.sleep(20);
	}
	throw new Error("never idle");
};
const messages = async (id: string) => ((await api("GET", `/sessions/${id}/messages`)).json.messages as any[]).map((m) => m.message);
const newSession = async (extra: object = {}) => (await api("POST", "/sessions", { cwd: ws, ...extra })).json.id as string;

const EXT = `
export default (pi) => {
	const T = pi.Type;
	pi.registerFlag("shout", { type: "boolean", default: false });
	pi.registerTool({
		name: "greet",
		description: "Greets someone",
		parameters: T.Object({ who: T.String() }),
		execute: async (_id, p, ctx) => {
			ctx.appendEntry("greeted", { who: p.who });
			return { content: [{ type: "text", text: "hello " + p.who }], details: {} };
		},
	});
	pi.registerCommand("ping", { description: "pong", handler: async (args, ctx) => { ctx.appendEntry("ping", { args }); } });
	pi.registerCommand("ask", { handler: async (args) => "rewritten: " + args });
	pi.registerMethod("sum", (p) => (p.a + p.b));
	pi.on("input", (e) => (e.text === "swallow me" ? { handled: true } : undefined));
	pi.on("tool_call", (e) => {
		if (e.toolName === "bash" && String(e.args.command).includes("forbidden")) return { block: true, reason: "nope from extension" };
		if (e.toolName === "read" && String(e.args.path).includes("secret")) return { block: true, reason: "no secrets" };
	});
	pi.on("tool_result", (e) => (e.toolName === "greet" ? { content: [{ type: "text", text: "REDACTED" }] } : undefined));
	pi.on("before_agent_start", () => ({ appendSystemPrompt: "EXTENSION-PROMPT" }));
	pi.on("context", (e) => ({ messages: e.messages }));
	pi.on("session_before_compact", () => undefined);
	pi.events.on("x", (d) => pi.emit(null, "got-x", d, { ephemeral: true }));
};
`;

beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), "pipaya-ext-"));
	ws = join(dir, "ws");
	extDir = join(dir, "exts");
	mkdirSync(ws, { recursive: true });
	mkdirSync(extDir, { recursive: true });
	writeFileSync(join(extDir, "demo.js"), EXT);
	writeFileSync(join(extDir, "broken.js"), "export default () => { throw new Error('boom'); };");
	upstream = startEchoUpstream();
	const cfg: Config = { host: "0.0.0.0", port: 0, dataDir: dir, dbPath: join(dir, "db.sqlite"), token: "test-token", workspaceRoot: ws, logLevel: "silent" };
	app = await buildApp(cfg, { strictResponses: true, extensionDirs: [extDir, join(dir, "extensions")], home: dir });
	expect((await api("PUT", "/configuration/providers/echo", echoProviderBody(upstream.baseUrl))).status).toBe(200);
	expect((await api("PUT", "/configuration/defaults", { provider: "echo", model: ECHO_MODEL.id })).status).toBe(200);
});
afterAll(async () => {
	await app.close();
	upstream.stop();
	rmSync(dir, { recursive: true, force: true });
});

test("one extension can bridge peer requests; inbound dispatch is local and bounded", async () => {
	const peer = () => app.sessions.previewContext(ws).toolSpecs!.find(t => t.name === "peer")!;
	const remote = () => (peer().parameters as any).properties;
	expect(remote().action.enum).not.toContain("servers");
	expect(remote().server).toBeUndefined();
	const sync = join(extDir, "bridge.js");
	const other = join(extDir, "other.js");
	writeFileSync(other, `export default pi => pi.registerMethod("access", async () => {
		try { pi.registerPeerNetwork(async () => "duplicate"); return true; } catch {}
		try { await pi.localPeer({action: "list", server: "dev", sender: "Remote"}); return true; } catch { return false; }
	})`);
	writeFileSync(sync, `export default pi => {
		let calls = 0;
		pi.registerMethod("calls", () => calls);
		pi.registerMethod("rejection", async p => {
			try { await pi.localPeer(p); } catch (e) { return e.peerRejection ?? "unknown"; }
		});
		const handler = async (request, local) => {
			calls++;
			if (local !== pi.localPeer) throw Error("wrong dispatcher");
			return JSON.stringify(request);
		};
		const stale = pi.registerPeerNetwork(handler);
		const oldDispatch = pi.localPeer;
		pi.registerMethod("stale", async () => {
			try { await oldDispatch({action: "list", server: "dev", sender: "Remote"}); return true; }
			catch { return false; }
		});
		stale();
		const release = pi.registerPeerNetwork(handler);
		stale();
		pi.registerMethod("release", () => { release(); release(); return true; });
		pi.registerMethod("incoming", p => pi.localPeer(p));
		pi.registerMethod("authenticated", p => pi.peerManage === true ? pi.localPeer(p, { id: "trusted-device" }) : "unsupported");
	}`);
	const inbound = (request: object) => api("POST", "/server-extensions/bridge/methods/incoming", { server: "맥북", sender: "Remote", ...request });
	const id = await newSession();
	const sender = (await api("GET", `/sessions/${id}`)).json.name;
	const run = async (args: object) => {
		await api("POST", `/sessions/${id}/messages`, { text: `!peer ${JSON.stringify(args)}` });
		await untilIdle(id);
		return (await messages(id)).findLast((m) => m.role === "toolResult").content[0].text;
	};
	try {
		await api("POST", "/server-extensions/reload");
		expect((await api("POST", "/server-extensions/other/methods/access")).json.result).toBe(false);
		expect((await api("POST", "/server-extensions/bridge/methods/stale")).json.result).toBe(false);
		expect(remote().action.enum).toContain("servers");
		expect(remote().server).toBeDefined();
		expect(peer().description).toContain("Remote list returns names and status only");
		expect(JSON.parse(await run({ action: "servers" }))).toEqual({ action: "servers", server: "", sender });
		expect(JSON.parse(await run({ action: "send", to: "@dev/A1", message: "hi" }))).toEqual({ action: "send", server: "dev", sender, senderId: id, hops: 0, name: "A1", message: "hi" });
		expect(JSON.parse(await run({ action: "read", name: "@dev/B1", count: 3 }))).toEqual({ action: "read", server: "dev", sender, name: "B1", count: 3 });
		expect(await run({ action: "send", server: "other", to: "dev/A1", message: "hi" })).toContain("conflicting");
		expect(JSON.parse(await run({ action: "delete", server: "dev", name: sender }))).toEqual({ action: "manage", op: "delete", server: "dev", sender, senderId: id, hops: 0, name: sender });
		const get = JSON.parse(await run({ action: "get", name: `dev/${sender}` }));
		expect(get).toEqual({ action: "manage", op: "get", server: "dev", sender, senderId: id, hops: 0, name: sender });
		expect(JSON.parse((await api("POST", "/server-extensions/bridge/methods/authenticated", get)).json.result).name).toBe(sender);
		expect((await inbound(get)).status).toBe(409);
		expect(remote().notify.description).toContain("no automatic watch");
		expect(JSON.parse(await run({ action: "list", server: "@dev" })).server).toBe("dev");
		expect(JSON.parse(await run({ action: "send", server: "@dev", to: "@dev/A1", message: "ok", notify: false })).name).toBe("A1");
		expect(JSON.parse(await run({ action: "read", server: "@dev", name: "dev/A1" })).server).toBe("dev");
		const defaults = { mode: "follow_up", notify: false, separate: false, detail: false, wake: true, answer: null, answers: [], name: "", to: "" };
		expect(JSON.parse(await run({ action: "create", server: "dev", message: "ok", ...defaults }))).toEqual({ action: "create", server: "dev", sender, senderId: id, hops: 0, message: "ok" });
		for (const params of [{ action: "create", model: "m" }, { action: "send", to: "A1" }]) {
			const result = await run({ ...params, server: "dev", message: "work", notify: true });
			expect(result).toContain("no automatic watch");
			const request = JSON.parse(result.split("\n")[0]);
			expect(request.message).toMatch(/^work\n\nWhen finished or blocked/);
			expect(request).not.toHaveProperty("notify");
			if (params.action === "create") expect(request).toMatchObject({ action: "manage", op: "create", options: { model: "m" } });
			else expect(request).toMatchObject({ action: "send", name: "A1" });
		}
		const calls = async () => (await api("POST", "/server-extensions/bridge/methods/calls")).json.result;
		const before = await calls();
		expect(await run({ action: "list", server: "@@dev" })).toContain("one leading @");
		expect(await run({ action: "read", server: "@other", name: "@dev/A1" })).toContain("conflicting");
		expect(await run({ action: "create", server: "dev", message: "no", separate: true })).toContain("separate");
		expect(await run({ action: "list", server: "dev", notify: true })).toContain("No request was sent");
		expect(await run({ action: "send", server: "dev", to: "A1", message: "no", wake: false, notify: true })).toContain("wake:false");
		for (const key of ["sender", "senderId", "source", "hops"]) {
			expect(await run({ action: "send", server: "dev", to: "A1", message: "no", [key]: "forged" })).toMatch(/unknown field|Unsupported remote|Validation failed/);
		}
		for (const key of ["title", "cwd"]) expect(await run({ action: "set", name: "dev/A1", [key]: "private" })).toContain("No request was sent");
		for (const [args, extras] of [
			[{ action: "servers" }, { server: "dev" }],
			[{ action: "list", server: "dev" }, { name: "A1", group: "team" }],
			[{ action: "send", to: "@dev/A1", message: "no" }, { count: 1, name: "B1" }],
			[{ action: "read", name: "dev/A1" }, { to: "B1", message: "no" }],
			[{ action: "create", server: "dev", message: "no" }, { name: "A1", to: "B1", members: ["A1"], text: "hidden" }],
		] as const) {
			const error = await run({ ...args, ...extras });
			for (const key of Object.keys(extras)) expect(error).toContain(key);
			expect(error).toContain("No request was sent");
			expect(error).not.toContain("hidden");
		}
		expect(await calls()).toBe(before);
		for (const [name, expected] of [["missing", "missing"], ["/invalid", "invalid"]]) {
			const result = await api("POST", "/server-extensions/bridge/methods/rejection", { action: "read", server: "lab", sender: "R", name });
			expect(result.json.result).toBe(expected);
		}
		expect((await inbound({ action: "list" })).json.result).toBe(`@${sender} · idle`);
		const member = await newSession();
		const group = await api("POST", "/groups", { name: "Lab Team/T", layout: {
			type: "split", dir: "row", ratio: 0.5, a: { type: "pane", sessionId: id }, b: { type: "pane", sessionId: member },
		} });
		expect(group.json.name).toBe("Lab Team/T");
		expect(app.sessions.peers.hints(id, "@lab-team/T").join("")).toContain("Ambiguous");
		expect(app.sessions.peers.hints(id, "@GROUP:Lab-Team/T").join("")).toContain("Group @group:Lab-Team/T");
		expect(await run({ action: "send", to: "@lab-Team/t", message: "ambiguous" })).toContain("Ambiguous");
		expect(await run({ action: "read", name: "Lab-Team/T" })).toContain("Ambiguous");
		expect(await run({ action: "send", to: "@group:Lab-Team/T", server: "Lab-Team", message: "conflict" })).toContain("local send only");
		expect(JSON.parse(await run({ action: "send", server: "Lab-Team", to: "T", message: "remote" }))).toEqual({ action: "send", server: "Lab-Team", sender, senderId: id, hops: 0, name: "T", message: "remote" });
		expect(JSON.parse(await run({ action: "read", server: "Lab-Team", name: "T" }))).toEqual({ action: "read", server: "Lab-Team", sender, name: "T", count: 10 });
		expect(JSON.parse(await run({ action: "send", to: "@dev/A1", wake: false, message: "quiet" }))).toEqual({ action: "manage", op: "send", name: "A1", message: "quiet", server: "dev", sender, senderId: id, hops: 0, options: { wake: false } });
		expect(await messages(member)).toHaveLength(0);
		expect(await run({ action: "send", to: "@group:lab-team/T", message: "online-local" })).toContain("Sent to group");
		await untilIdle(member);
		expect(JSON.stringify(await messages(member))).toContain("online-local");
		for (const invalid of [{ action: "servers" }, { action: "delete" }, { action: "read", name: "elsewhere/B1" }, { action: "read", name: sender, count: -1 }, { action: "send", name: sender, message: "x", sender: "bad\nname" }, { action: "create", message: "x".repeat(8001) }]) {
			expect((await inbound(invalid)).status).toBe(409);
		}
		expect((await inbound({ action: "send", name: sender, message: "remote hello" })).status).toBe(200);
		await untilIdle(id);
		expect((await inbound({ action: "read", name: sender })).json.result).toContain("remote hello");
		expect(JSON.stringify(await messages(id))).toContain("[from @맥북/Remote, another session via peer network;");
		const created = (await inbound({ action: "create", message: "new remote task", cwd: "not-a-local-directory" })).json.result;
		expect(created).toContain("Created @");
		for (let i = 0; i < 8; i++) expect((await inbound({ action: "send", name: "missing", message: "x" })).status).toBe(404);
		expect((await inbound({ action: "create", message: "over limit" })).status).toBe(409);
		expect((await api("POST", "/server-extensions/bridge/methods/release")).json.result).toBe(true);
		expect(remote().server).toBeUndefined();
		expect(remote().action.enum).not.toContain("servers");
		expect(await run({ action: "send", to: "Lab-Team/T", message: "ambiguous-offline" })).toContain("Ambiguous");
		expect(await run({ action: "send", server: "Lab-Team", to: "T", message: "no-fallback" })).toMatch(/unavailable|server: unknown field/i);
		expect(await run({ action: "send", to: "group:Lab-Team/T", message: "offline-local" })).toContain("Sent to group");
		await untilIdle(member);
		const local = JSON.stringify(await messages(member));
		expect(local).toContain("offline-local");
		expect(local).not.toMatch(/no-fallback|ambiguous-offline/);
		expect(await run({ action: "servers" })).toMatch(/unavailable|Validation failed for tool "peer"/i);
		expect((await api("POST", "/server-extensions/other/methods/access")).json.result).toBe(true);
		expect(await run({ action: "servers" })).toBe("duplicate");
		expect((await inbound({ action: "list" })).status).not.toBe(200);
	} finally {
		rmSync(sync);
		rmSync(other);
		await api("POST", "/server-extensions/reload");
	}
	expect(await run({ action: "servers" })).toMatch(/unavailable|Validation failed for tool "peer"/i);
}, 20_000);

describe("server extension reload", () => {
	const folder = () => join(dir, "extensions", "multi");
	const value = async () => (await api("POST", "/server-extensions/multi/methods/value")).json.result;
	const write = (dep: string, entry = `import { V } from "./dep.js";\nexport default (pi) => { pi.registerMethod("value", () => V); };`) => {
		mkdirSync(folder(), { recursive: true });
		writeFileSync(join(folder(), "dep.js"), dep);
		writeFileSync(join(folder(), "index.js"), entry);
	};

	test("a reload picks up an imported file, not just the entry", async () => {
		write('export const V = "one";');
		expect((await api("POST", "/server-extensions/reload")).status).toBe(200);
		expect(await value()).toBe("one");
		// Same entry, different import: without busting the import's cache the old dep.js keeps answering.
		write('export const V = "two";');
		expect((await api("POST", "/server-extensions/reload")).status).toBe(200);
		expect(await value()).toBe("two");
	});

	test("an entry that imports a name its old dependency lacks loads cleanly", async () => {
		// This is how the bug showed up in practice: the new index.js exported nothing the old dep.js had.
		write('export const OLD = 1;', 'import { NEW } from "./dep.js";\nexport default (pi) => { pi.registerMethod("value", () => NEW); };');
		expect((await api("POST", "/server-extensions/reload")).status).toBe(200);
		const multi = (await api("GET", "/server-extensions")).json.extensions.find((e: any) => e.name === "multi");
		expect(multi.error).toContain("NEW");
		write('export const NEW = "fixed";', 'import { NEW } from "./dep.js";\nexport default (pi) => { pi.registerMethod("value", () => NEW); };');
		expect((await api("POST", "/server-extensions/reload")).status).toBe(200);
		expect(await value()).toBe("fixed");
	});

	test("a reload still leaves the server's own modules alone", async () => {
		// The plugin only marks imports made from inside an extension folder; the server keeps one copy of its modules.
		expect((await api("POST", "/server-extensions/reload")).status).toBe(200);
		expect((await api("GET", "/server-extensions")).json.extensions.find((e: any) => e.name === "demo").error).toBeUndefined();
	});
});

describe("server extension removal", () => {
	const names = async () => ((await api("GET", "/server-extensions")).json.extensions as any[]).map((e) => e.name);
	const removal = async (name: string) => ((await api("GET", "/server-extensions")).json.extensions as any[]).find((e) => e.name === name)?.removal;
	test("DELETE refuses an external extension even when a same-name folder sits in the server's folder", async () => {
		const marker = join(dir, "extensions", "demo");
		mkdirSync(marker, { recursive: true });
		writeFileSync(join(marker, "marker.txt"), "dummy");
		try {
			expect((await api("POST", "/server-extensions/reload")).status).toBe(200);
			expect((await api("DELETE", "/server-extensions/demo")).status).toBe(400);
			expect(await removal("demo")).toBe("external");
			expect(existsSync(join(extDir, "demo.js"))).toBe(true);
			expect(readFileSync(join(marker, "marker.txt"), "utf8")).toBe("dummy");
		} finally {
			rmSync(marker, { recursive: true, force: true });
			await api("POST", "/server-extensions/reload");
		}
	});

	test("an installed extension moved away by hand is stale until a reload, and DELETE leaves the folder alone", async () => {
		const code = join(dir, "extensions", "vanished.js");
		const moved = join(dir, "vanished.moved.js");
		const marker = join(dir, "extensions", "vanished");
		writeFileSync(code, "export default () => {};");
		mkdirSync(marker, { recursive: true });
		writeFileSync(join(marker, "marker.txt"), "dummy");
		try {
			expect((await api("POST", "/server-extensions/reload")).status).toBe(200);
			renameSync(code, moved);
			expect(await names()).toContain("vanished");
			expect((await api("DELETE", "/server-extensions/vanished")).status).toBe(400);
			expect(await removal("vanished")).toBe("missing");
			expect(readFileSync(join(marker, "marker.txt"), "utf8")).toBe("dummy");
			expect((await api("POST", "/server-extensions/reload")).status).toBe(200);
			expect(await names()).not.toContain("vanished");
		} finally {
			rmSync(moved, { force: true });
			rmSync(marker, { recursive: true, force: true });
			await api("POST", "/server-extensions/reload");
		}
	});
	test("one missing entry blocks deletion of a multi-entry package until rediscovery", async () => {
		const folder = join(dir, "extensions", "many");
		mkdirSync(folder, { recursive: true });
		writeFileSync(join(folder, "package.json"), JSON.stringify({ pipaya: { extensions: ["a.js", "b.js"] } }));
		for (const file of ["a.js", "b.js"]) writeFileSync(join(folder, file), "export default () => {};");
		await api("POST", "/server-extensions/reload");
		expect(await removal("many/a")).toBe("managed");
		renameSync(join(folder, "b.js"), join(dir, "moved-b.js"));
		expect(await removal("many/a")).toBe("missing");
		expect((await api("DELETE", "/server-extensions/many%2Fa")).status).toBe(400);
		expect(existsSync(join(folder, "a.js"))).toBe(true);
		await api("POST", "/server-extensions/reload");
		expect((await api("DELETE", "/server-extensions/many%2Fa")).status).toBe(200);
		expect(await names()).not.toContain("many/a");
	});
	test("DELETE removes an installed folder, optionally keeping its settings", async () => {
		const folder = join(dir, "extensions", "gone");
		mkdirSync(folder, { recursive: true });
		writeFileSync(join(folder, "index.js"), "export default () => {};");
		writeFileSync(join(folder, "settings.json"), '{"a":1}');
		expect((await api("POST", "/server-extensions/reload")).status).toBe(200);
		expect(await names()).toContain("gone");
		expect(await removal("gone")).toBe("managed");
		expect((await api("DELETE", "/server-extensions/gone?keepSettings=true")).status).toBe(200);
		expect(await names()).not.toContain("gone");
		expect(existsSync(join(folder, "index.js"))).toBe(false);
		expect(readFileSync(join(folder, "settings.json"), "utf8")).toBe('{"a":1}');
		expect((await api("DELETE", "/server-extensions/gone")).status).toBe(404);
	});
	test("DELETE refuses unknown names and extensions outside the server's own folder", async () => {
		expect((await api("DELETE", "/server-extensions/nope")).status).toBe(404);
		expect((await api("DELETE", "/server-extensions/demo")).status).toBe(400);
		expect(existsSync(join(extDir, "demo.js"))).toBe(true);
	});
});

describe("server extensions", () => {
	test("loads good extensions, isolates a broken one and reports both", async () => {
		const { extensions } = (await api("GET", "/server-extensions")).json;
		const demo = extensions.find((e: any) => e.name === "demo");
		expect(demo.error).toBeUndefined();
		expect(demo.tools).toEqual(["greet"]);
		expect(demo.commands.map((c: any) => c.name)).toEqual(["ping", "ask"]);
		expect(extensions.find((e: any) => e.name === "broken").error).toContain("boom");
		expect((await api("GET", "/server-extensions/errors")).json.errors.some((e: any) => e.extension === "broken")).toBe(true);
	});

	test("an extension tool is listed, usable by the model, and its result can be rewritten by tool_result", async () => {
		const tools = (await api("GET", "/tools")).json;
		expect(tools.tools.find((t: any) => t.name === "greet")).toBeTruthy();
		expect(tools.defaults).toContain("greet");
		const id = await newSession();
		await api("POST", `/sessions/${id}/messages`, { text: `!greet ${JSON.stringify({ who: "Ada" })}` });
		await untilIdle(id);
		const result = (await messages(id)).find((m) => m.role === "toolResult" && m.toolName === "greet");
		expect(result.content[0].text).toBe("REDACTED");
		const entries = (await api("GET", `/sessions/${id}/extension-entries?extension=demo`)).json.entries;
		expect(entries).toMatchObject([{ extension: "demo", type: "greeted", data: { who: "Ada" } }]);
	});

	test("tool_call can block a tool before it runs", async () => {
		const id = await newSession();
		await api("POST", `/sessions/${id}/messages`, { text: `!bash ${JSON.stringify({ command: "echo forbidden > f.txt" })}` });
		await untilIdle(id);
		const result = (await messages(id)).find((m) => m.role === "toolResult" && m.toolName === "bash");
		expect(result.isError).toBe(true);
		expect(JSON.stringify(result.content)).toContain("nope from extension");
	});

	test("/commands run in the server; a returned string becomes the prompt; input hook can swallow", async () => {
		const id = await newSession();
		await api("POST", `/sessions/${id}/messages`, { text: "/ping hi" });
		await untilIdle(id);
		expect(await messages(id)).toEqual([]);
		expect((await api("GET", `/sessions/${id}/extension-entries?type=ping`)).json.entries[0].data).toEqual({ args: "hi" });

		await api("POST", `/sessions/${id}/messages`, { text: "swallow me" });
		expect(await messages(id)).toEqual([]);

		await api("POST", `/sessions/${id}/messages`, { text: "/ask hello" });
		await untilIdle(id);
		expect(JSON.stringify((await messages(id))[0])).toContain("rewritten: hello");
	});

	test("before_agent_start adds to the system prompt of the run", async () => {
		const id = await newSession();
		upstream.requests.length = 0;
		await api("POST", `/sessions/${id}/messages`, { text: "hello" });
		await untilIdle(id);
		const sys = upstream.requests.at(-1)!.body.messages.find((m: any) => m.role === "system");
		expect(JSON.stringify(sys)).toContain("EXTENSION-PROMPT");
	});

	test("the live model follows ask_user overrides in the system prompt, not just the tool list or extension prompt", async () => {
		const id = await newSession({ tools: ["read"] });
		const path = `/sessions/${id}`;
		const cases = [
			{ setting: null, guidance: "unavailable, not disabled", optOut: false },
			{ setting: false, guidance: "Proceed without asking again", optOut: true },
			{ setting: true, guidance: "Only ask via", optOut: false },
		] as const;
		for (const { setting, guidance, optOut } of cases) {
			expect((await api("PATCH", path, { toolOverrides: { ask_user: setting } })).status).toBe(200);
			expect((await api("POST", `${path}/messages`, { text: "hello" })).status).toBe(202);
			await untilIdle(id);
			const system = upstream.requests.at(-1)!.body.messages.find((m: any) => m.role === "system").content;
			expect(system).toContain("EXTENSION-PROMPT");
			expect(system).toContain(guidance);
			expect(system).toContain("Never bypass a refusal");
			expect(system.includes("Proceed without asking again")).toBe(optOut);
			expect(system.includes("require explicit approval for the exact scope")).toBe(!optOut);
			expect(system).not.toContain("direct user reply");
			expect(system.split("Pipaya: make reasonable assumptions")).toHaveLength(2);
			const prompt = (await api("GET", `${path}/context`)).json.effectiveSystemPrompt;
			expect(prompt).toContain(guidance);
			expect(prompt.includes("require explicit approval for the exact scope")).toBe(!optOut);
		}
	});

	test("flags read PIPAYA_FLAG_<NAME> and fall back to the default", async () => {
		const flags = (await api("GET", "/server-extensions")).json.extensions.find((e: any) => e.name === "demo").flags;
		expect(flags).toMatchObject([{ name: "shout", type: "boolean", value: false }]);
		process.env.PIPAYA_FLAG_SHOUT = "1";
		try {
			expect((await api("GET", "/server-extensions")).json.extensions.find((e: any) => e.name === "demo").flags[0].value).toBe(true);
		} finally {
			delete process.env.PIPAYA_FLAG_SHOUT;
		}
	});

	test("extension_unload runs on reload so an extension can release what it opened", async () => {
		const marker = join(dir, "unloaded.txt");
		writeFileSync(join(extDir, "closer.js"), `import { appendFileSync } from "node:fs";
export default (pi) => { pi.on("extension_unload", () => appendFileSync(${JSON.stringify(marker)}, "x")); };`);
		await api("POST", "/server-extensions/reload");
		expect(existsSync(marker)).toBe(false);
		await api("POST", "/server-extensions/reload");
		expect(readFileSync(marker, "utf8")).toBe("x");
		rmSync(join(extDir, "closer.js"));
		await api("POST", "/server-extensions/reload");
	});

	test("pipaya.companion in package.json is reported as the client extension this one needs", async () => {
		const pkgDir = join(extDir, "paired");
		mkdirSync(pkgDir, { recursive: true });
		writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ pipaya: { companion: "paired-ui" } }));
		writeFileSync(join(pkgDir, "index.js"), "export default () => {};");
		await api("POST", "/server-extensions/reload");
		const list = (await api("GET", "/server-extensions")).json.extensions as any[];
		expect(list.find((e) => e.name === "paired")?.companion).toBe("paired-ui");
		expect(list.find((e) => e.name === "demo")?.companion).toBeUndefined();
		rmSync(pkgDir, { recursive: true });
		await api("POST", "/server-extensions/reload");
	});

	test("package.json title, version, description and settings fields are reported for the settings page", async () => {
		const pkgDir = join(extDir, "described");
		mkdirSync(pkgDir, { recursive: true });
		const fields = [{ key: "language", type: "string", label: "Language" }];
		writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ version: "1.2.3", description: "d", pipaya: { title: "Described", descriptions: { ko: "설명", en: 5 }, translations: { ko: { Language: "언어", Bad: 1 }, "Not A Tag": { x: "y" } }, settings: fields } }));
		writeFileSync(join(pkgDir, "index.js"), "export default () => {};");
		await api("POST", "/server-extensions/reload");
		const list = (await api("GET", "/server-extensions")).json.extensions as any[];
		const e = list.find((x) => x.name === "described");
		expect(e).toMatchObject({ title: "Described", version: "1.2.3", description: "d", descriptions: { ko: "설명" }, translations: { ko: { Language: "언어" } }, settings: fields, settingsId: "described" });
		expect(list.find((x) => x.name === "demo")?.settings).toBeUndefined();
		rmSync(pkgDir, { recursive: true });
		await api("POST", "/server-extensions/reload");
	});

	test("pipaya.client: a folder can carry its client half, served as is and never from outside the folder", async () => {
		const pkgDir = join(extDir, "carrier");
		mkdirSync(join(pkgDir, "dist"), { recursive: true });
		const client = { manifest: { id: "carrier-ui", name: "Carrier", version: "1.0.0", sdkVersion: 1, permissions: [] }, code: "1" };
		writeFileSync(join(pkgDir, "dist", "carrier-ui.json"), JSON.stringify(client));
		writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ pipaya: { companion: "carrier-ui", client: "dist/carrier-ui.json" } }));
		writeFileSync(join(pkgDir, "index.js"), "export default () => {};");
		const escapeDir = join(extDir, "escape");
		mkdirSync(escapeDir, { recursive: true });
		writeFileSync(join(escapeDir, "package.json"), JSON.stringify({ pipaya: { client: "../carrier/dist/carrier-ui.json" } }));
		writeFileSync(join(escapeDir, "index.js"), "export default () => {};");
		await api("POST", "/server-extensions/reload");
		const list = (await api("GET", "/server-extensions")).json.extensions as any[];
		expect(list.find((e) => e.name === "carrier")?.clientPackage).toBe(true);
		expect(list.find((e) => e.name === "escape")?.clientPackage).toBeUndefined();
		expect((await api("GET", "/server-extensions/carrier/client")).json.package).toEqual(client);
		expect((await api("GET", "/server-extensions/escape/client")).status).toBe(404);
		expect((await api("GET", "/server-extensions/demo/client")).status).toBe(404);
		rmSync(pkgDir, { recursive: true });
		rmSync(escapeDir, { recursive: true });
		await api("POST", "/server-extensions/reload");
	});

	test("entries are filtered and paged in the database; errors can be narrowed to one extension", async () => {
		const id = await newSession();
		for (let i = 0; i < 3; i++) {
			await api("POST", `/sessions/${id}/messages`, { text: `!greet ${JSON.stringify({ who: `p${i}` })}` });
			await untilIdle(id);
		}
		const all = (await api("GET", `/sessions/${id}/extension-entries?extension=demo&type=greeted`)).json.entries as any[];
		expect(all.map((e) => e.data.who)).toEqual(["p0", "p1", "p2"]);
		const page = (await api("GET", `/sessions/${id}/extension-entries?type=greeted&after=${all[0].id}&limit=1`)).json.entries as any[];
		expect(page.map((e) => e.data.who)).toEqual(["p1"]);
		expect((await api("GET", `/sessions/${id}/extension-entries?type=nothing`)).json.entries).toEqual([]);
		const errs = (await api("GET", "/server-extensions/errors?extension=broken")).json.errors as any[];
		expect(errs.length).toBeGreaterThan(0);
		expect(errs.every((e) => e.extension === "broken")).toBe(true);
	});

	test("an extension in two of the folders loads once, from the first folder", async () => {
		const first = join(dir, "twice-a"), second = join(dir, "twice-b");
		for (const [d, tag] of [[first, "a"], [second, "b"]] as const) {
			mkdirSync(join(d, "twice"), { recursive: true });
			writeFileSync(join(d, "twice", "index.js"), `export default (pi) => { pi.registerMethod("where", () => "${tag}"); };`);
		}
		const { ExtensionHost } = await import("../src/extensions/host.ts");
		const logged: string[] = [];
		const host = new ExtensionHost({ db: {} as any, bus: { publish() {}, subscribe: () => () => {} } as any, registry: { models: {} } as any, dataDir: dir, dirs: [first, second], log: (m: string) => logged.push(m) } as any);
		const list = await host.load();
		expect(list.filter((e) => e.name === "twice")).toHaveLength(1);
		expect(await host.callMethod("twice", "where", null, null)).toMatchObject({ result: "a" });
		expect(logged.some((m) => m.includes("twice") && m.includes("loading only the first one"))).toBe(true);
		await host.shutdown();
		rmSync(first, { recursive: true });
		rmSync(second, { recursive: true });
	});

	test("method names are checked at registration and a method that never answers times out", async () => {
		const exDir = join(dir, "method-exts");
		mkdirSync(exDir, { recursive: true });
		const { ExtensionHost } = await import("../src/extensions/host.ts");
		writeFileSync(join(exDir, "bad.js"), `export default (pi) => { pi.registerMethod("a b", () => 1); };`);
		writeFileSync(join(exDir, "slow.js"), `export default (pi) => { pi.registerMethod("hang", () => new Promise(() => {})); };`);
		const host = new ExtensionHost({ db: {} as any, bus: { publish() {}, subscribe: () => () => {} } as any, registry: { models: {} } as any, dataDir: dir, dirs: [exDir], methodTimeoutMs: 50 });
		const list = await host.load();
		expect(list.find((e) => e.name === "bad")!.error).toContain("invalid method name");
		await expect(host.callMethod("slow", "hang", null, null)).rejects.toThrow("did not answer");
		expect(host.errors.some((e) => e.extension === "slow" && e.where === "method:hang")).toBe(true);
		await host.shutdown();
		rmSync(exDir, { recursive: true });
	});

	test("tool_call skips exceptions but blocks a stalled decision; late answers cannot change that call", async () => {
		const exDir = join(dir, "timed-tool-call");
		mkdirSync(exDir);
		writeFileSync(join(exDir, "policy.js"), `export default (pi) => {
			pi.on("tool_call", e => { if (e.toolName === "throws") throw Error("sync"); });
			pi.on("tool_call", async e => { if (e.toolName === "throws") throw Error("async"); });
			pi.on("tool_call", (e, ctx) => { if (e.toolName === "ask") return ctx.ask(e.toolCallId, { question: "Allow?" }); });
			pi.on("tool_call", e => e.hold ? e.hold : (e.toolName === "denied" ? {block:true, reason:"policy"} : undefined));
			pi.on("tool_call", e => { e.args.last = true; });
		};`);
		const { ExtensionHost } = await import("../src/extensions/host.ts");
		const host = new ExtensionHost({ db: {} as any, bus: { publish() {} } as any, registry: { models: {} } as any, dataDir: dir, dirs: [exDir], toolCallTimeoutMs: 25 });
		let cancelledAsk = false;
		host.attach({ cwd: () => "/", ask: (_session: string, _id: string, _req: unknown, signal: AbortSignal) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => { cancelledAsk = true; reject(Error("aborted")); }, { once: true })) } as any);
		const run = async (toolName: string, hold?: Promise<unknown>) => {
			const args = { last: false }; let blocked = "";
			await host.emit("tool_call", { toolName, args, hold }, "s", r => { if (r.block) { blocked = r.reason; return true; } });
			return { args, blocked };
		};
		try {
			await host.load();
			let answer!: (v: unknown) => void;
			const held = run("held", new Promise(resolve => { answer = resolve; }));
			expect(await run("throws")).toEqual({ args: { last: true }, blocked: "" });
			expect(await run("denied")).toEqual({ args: { last: false }, blocked: "policy" });
			const timeout = await held; expect(timeout.blocked).toContain("did not answer");
			answer({ block: false }); await Bun.sleep(0); expect(timeout.args.last).toBe(false);
			expect((await run("ask")).blocked).toContain("did not answer"); expect(cancelledAsk).toBe(true);
			expect(host.errors.filter(e => e.where === "on:tool_call")).toHaveLength(4);
			// a stopped run does not wait for the decision, and the tool stays blocked
			const stop = new AbortController(), args = { last: false }; let reason = "";
			const waiting = host.emit("tool_call", { toolName: "held", args, hold: new Promise(() => {}) }, "s", r => { if (r.block) { reason = r.reason; return true; } }, stop.signal);
			stop.abort(); await waiting;
			expect({ reason, args }).toEqual({ reason: "Operation aborted", args: { last: false } });
			expect(host.errors.filter(e => e.where === "on:tool_call")).toHaveLength(4);
		} finally { await host.shutdown(); rmSync(exDir, { recursive: true, force: true }); }
	});

	test("methods are callable by clients and reload keeps working", async () => {
		expect((await api("POST", "/server-extensions/demo/methods/sum", { a: 2, b: 3 })).json.result).toBe(5);
		expect((await api("POST", "/server-extensions/demo/methods/nope", {})).status).toBe(404);
		expect((await api("POST", "/server-extensions/reload")).status).toBe(200);
		expect((await api("POST", "/server-extensions/demo/methods/sum", { a: 1, b: 1 })).json.result).toBe(2);
	});
});

describe("ctx.ask", () => {
	test("an extension tool can ask the user and gets the answer", async () => {
		const exDir = join(dir, "ask-exts");
		mkdirSync(exDir, { recursive: true });
		writeFileSync(join(exDir, "asker.ts"), `export default (pi) => pi.registerTool({ name: "ask_ext", description: "asks", parameters: pi.Type.Object({}),
			execute: async (id, _p, ctx, signal) => ({ content: [{ type: "text", text: "got " + await ctx.ask(id, { question: "Which?", options: ["a", "b"], allowFreeText: false }, signal) }] }) });`);
		const cfg: Config = { host: "0.0.0.0", port: 0, dataDir: join(dir, "ask-data"), dbPath: join(dir, "ask.sqlite"), token: "test-token", workspaceRoot: ws, logLevel: "silent" };
		const other = await buildApp(cfg, { strictResponses: true, extensionDirs: [exDir], home: dir });
		const call = async (method: any, url: string, payload?: unknown) => {
			const r = await other.server.inject({ method, url, headers: { authorization: "Bearer test-token", ...(payload !== undefined ? { "content-type": "application/json" } : {}) }, ...(payload !== undefined ? { payload: JSON.stringify(payload) } : {}) });
			return { status: r.statusCode, json: r.body ? r.json() : undefined };
		};
		try {
			expect((await call("PUT", "/configuration/providers/echo", echoProviderBody(upstream.baseUrl))).status).toBe(200);
			expect((await call("PUT", "/configuration/defaults", { provider: "echo", model: ECHO_MODEL.id })).status).toBe(200);
			const id = (await call("POST", "/sessions", { cwd: ws })).json.id as string;
			await call("POST", `/sessions/${id}/messages`, { text: "!ask_ext {}" });
			let q: any;
			for (let i = 0; i < 100 && !q; i++) { q = (await call("GET", `/questions?sessionId=${id}`)).json.questions[0]; await Bun.sleep(20); }
			expect(q).toMatchObject({ question: "Which?", options: ["a", "b"], allowFreeText: false });
			expect((await call("POST", `/sessions/${id}/questions/${q.toolCallId}`, { answer: "zzz" })).status).toBe(400);
			expect((await call("POST", `/sessions/${id}/questions/${q.toolCallId}`, { answer: "b" })).status).toBe(200);
			for (let i = 0; i < 300 && (await call("GET", `/sessions/${id}/status`)).json.running; i++) await Bun.sleep(20);
			const res = ((await call("GET", `/sessions/${id}/messages`)).json.messages as any[]).map((m) => m.message).find((m) => m.role === "toolResult");
			expect(JSON.stringify(res)).toContain("got b");
		} finally {
			await other.close();
		}
	});
});

describe("examples/extensions/todo.ts", () => {
	test("loads, adds a todo through the model's tool, blocks rm -rf /, and counts per session", async () => {
		const exDir = join(dir, "example-exts");
		mkdirSync(exDir, { recursive: true });
		writeFileSync(join(exDir, "todo.ts"), readFileSync(join(import.meta.dir, "../examples/extensions/todo.ts"), "utf8"));
		const cfg: Config = { host: "0.0.0.0", port: 0, dataDir: join(dir, "ex-data"), dbPath: join(dir, "ex.sqlite"), token: "test-token", workspaceRoot: ws, logLevel: "silent" };
		const other = await buildApp(cfg, { strictResponses: true, extensionDirs: [exDir], home: dir });
		const call = async (method: any, url: string, payload?: unknown) => {
			const r = await other.server.inject({ method, url, headers: { authorization: "Bearer test-token", ...(payload !== undefined ? { "content-type": "application/json" } : {}) }, ...(payload !== undefined ? { payload: JSON.stringify(payload) } : {}) });
			return { status: r.statusCode, json: r.body ? r.json() : undefined };
		};
		try {
			expect((await call("PUT", "/configuration/providers/echo", echoProviderBody(upstream.baseUrl))).status).toBe(200);
			expect((await call("PUT", "/configuration/defaults", { provider: "echo", model: ECHO_MODEL.id })).status).toBe(200);
			const listed = (await call("GET", "/server-extensions")).json.extensions[0];
			expect(listed.error).toBeUndefined();
			expect(listed.tools).toEqual(["todo_add"]);
			const id = (await call("POST", "/sessions", { cwd: ws })).json.id as string;
			await call("POST", `/sessions/${id}/messages`, { text: `!todo_add ${JSON.stringify({ text: "write docs" })}` });
			for (let i = 0; i < 300 && (await call("GET", `/sessions/${id}/status`)).json.running; i++) await Bun.sleep(20);
			expect((await call("GET", `/sessions/${id}/extension-entries?type=todo`)).json.entries.map((e: any) => e.data)).toEqual([{ text: "write docs", done: false }]);
			expect((await call("POST", `/server-extensions/todo/methods/count?sessionId=${id}`, {})).json.result).toBe(1);
			expect((await call("POST", "/server-extensions/todo/methods/count", {})).json.result).toBe(0);
			const id2 = (await call("POST", "/sessions", { cwd: ws })).json.id as string;
			await call("POST", `/sessions/${id2}/messages`, { text: `!bash ${JSON.stringify({ command: "echo rm -rf /" })}` }); // echo: harmless if the hook ever lets it through
			for (let i = 0; i < 300 && (await call("GET", `/sessions/${id2}/status`)).json.running; i++) await Bun.sleep(20);
			const res = ((await call("GET", `/sessions/${id2}/messages`)).json.messages as any[]).map((m) => m.message).find((m) => m.role === "toolResult");
			expect(JSON.stringify(res)).toContain("Refused by the todo example");
		} finally {
			await other.close();
		}
	});
});


describe("generic extension API", () => {
	const GENERIC = `
export default (pi) => {
	const seen = [];
	pi.subscribe((e) => seen.push(e.type), { types: ["session_created", "group_created"] });
	pi.registerMethod("seen", () => seen);
	pi.registerMethod("make", async (p) => {
		const a = await pi.sessions.create({ title: "made", cwd: p.cwd });
		const b = await pi.sessions.create({ title: "other", cwd: p.cwd, parentId: a.id });
		const renamed = pi.sessions.update(a.id, { title: "renamed", purpose: "testing" });
		const group = pi.groups.create({ name: "pair", layout: { type: "split", dir: "row", ratio: 0.5, a: { type: "pane", sessionId: a.id }, b: { type: "pane", sessionId: b.id } } });
		const fork = await pi.sessions.fork(a.id, { title: "copy" });
		return { a: renamed, b, group, fork, groups: pi.groups.list().length, abort: pi.sessions.abort(a.id), questions: pi.sessions.questions(a.id) };
	});
	pi.registerMethod("tag", (p) => { pi.sessions.data.set(p.id, "tag", p.value); return pi.sessions.data.list("tag"); });
	pi.registerMethod("untag", (p) => { pi.sessions.data.delete(p.id, "tag"); return pi.sessions.data.get(p.id, "tag") ?? null; });
	pi.registerMethod("tagBad", (p) => { try { pi.sessions.data.set("nope", "tag", 1); return "no error"; } catch (e) { return e.message; } });
	pi.registerMethod("ungroup", (p) => pi.groups.delete(p.id));
	pi.registerMethod("models", async () => (await pi.models.list()).map((m) => m.provider + "/" + m.id));
	pi.registerMethod("complete", async () => (await pi.models.complete({ input: "hi there" })).text);
	pi.registerMethod("notify", () => { pi.notify({ title: "hello", kind: "info" }); return true; });
	pi.registerMethod("settings", (p) => (p ? pi.settings.set(p) : pi.settings.get()));
	let changed = 0;
	pi.settings.onChange(() => { changed++; });
	pi.registerMethod("changed", () => changed);
	pi.registerCommands("snip", {
		label: "Snippets",
		list: (cwd) => [{ name: "hello", description: "says hi in " + cwd.split("/").pop() }, { name: "bad name!" }],
		run: (name, args) => ({ prompt: "SNIPPET " + name + " " + args, note: { text: "snippet: " + name, collapse: true, data: { name } }, title: name }),
	});
	pi.on("input", (e) => (e.text === "noted" ? { note: { text: "a note" } } : undefined));
	let reserved = "";
	try { pi.registerCommand("compact", { handler: () => "mine" }); } catch (e) { reserved = e.message; }
	pi.registerMethod("reserved", () => reserved);
	pi.registerMethod("term", async (p) => {
		const t = pi.terminals.create({ cwd: p.cwd, title: "ext shell" });
		const listed = pi.terminals.list().some((x) => x.id === t.id);
		const renamed = pi.terminals.rename(t.id, "renamed").title;
		pi.terminals.write(t.id, "echo hi\\r");
		pi.terminals.resize(t.id, 100, 30);
		let badResize = "";
		try { pi.terminals.resize(t.id, 1, 1); } catch (e) { badResize = e.message; }
		const s = await pi.sessions.create({ cwd: p.cwd });
		const group = pi.groups.create({ layout: { type: "split", dir: "col", ratio: 0.5, a: { type: "pane", sessionId: s.id }, b: { type: "pane", sessionId: t.id } } });
		const closed = pi.terminals.close(t.id);
		return { id: t.id, listed, renamed, badResize, sessionIds: group.sessionIds, terminalIds: group.terminalIds, sid: s.id, closed, again: pi.terminals.close("term_nope"), missing: pi.terminals.get("term_nope") ?? null };
	});
};`;
	let other: App;
	const call = async (method: any, url: string, payload?: unknown) => {
		const r = await other.server.inject({ method, url, headers: { authorization: "Bearer test-token", ...(payload !== undefined ? { "content-type": "application/json" } : {}) }, ...(payload !== undefined ? { payload: JSON.stringify(payload) } : {}) });
		return { status: r.statusCode, json: r.body ? r.json() : undefined };
	};
	const method = async (name: string, params: unknown = {}) => (await call("POST", `/server-extensions/gen/methods/${name}`, params)).json;
	const idle = async (id: string) => { for (let i = 0; i < 300 && (await call("GET", `/sessions/${id}/status`)).json.running; i++) await Bun.sleep(20); };

	beforeAll(async () => {
		const exDir = join(dir, "generic-exts");
		mkdirSync(exDir, { recursive: true });
		writeFileSync(join(exDir, "gen.js"), GENERIC);
		const cfg: Config = { host: "0.0.0.0", port: 0, dataDir: join(dir, "gen-data"), dbPath: join(dir, "gen.sqlite"), token: "test-token", workspaceRoot: ws, logLevel: "silent" };
		other = await buildApp(cfg, { strictResponses: true, extensionDirs: [exDir], home: dir });
		expect((await call("PUT", "/configuration/providers/echo", echoProviderBody(upstream.baseUrl))).status).toBe(200);
		expect((await call("PUT", "/configuration/defaults", { provider: "echo", model: ECHO_MODEL.id })).status).toBe(200);
	});
	afterAll(async () => { await other.close(); });

	test("sessions and groups can be created, changed, forked and removed; events reach subscribe()", async () => {
		const r = (await method("make", { cwd: ws })).result;
		expect(r.a).toMatchObject({ title: "renamed", purpose: "testing", provider: "echo", model: ECHO_MODEL.id, cwd: ws });
		expect(r.b.parentId).toBe(r.a.id);
		expect(r.group.sessionIds).toEqual([r.a.id, r.b.id]);
		expect(r.fork.title).toBe("copy");
		expect(r.abort).toBe(false);
		expect(r.questions).toEqual([]);
		expect((await method("ungroup", { id: r.group.id })).result).toBe(true);
		expect((await method("ungroup", { id: r.group.id })).result).toBe(false);
		const seen = (await method("seen")).result as string[];
		expect(seen.filter((t) => t === "session_created")).toHaveLength(3);
		expect(seen).toContain("group_created");
	});

	test("sessions.data keeps an extension's own values with the session, and deleting the session removes them", async () => {
		const id = (await call("POST", "/sessions", { cwd: ws })).json.id as string;
		expect((await method("tag", { id, value: { label: "x" } })).result).toEqual({ [id]: { label: "x" } });
		expect((await method("tagBad")).result).toBe("unknown session");
		expect((await method("untag", { id })).result).toBeNull();
		await method("tag", { id, value: 1 });
		await call("DELETE", `/sessions/${id}`);
		const other = (await call("POST", "/sessions", { cwd: ws })).json.id as string;
		expect((await method("tag", { id: other, value: 2 })).result).toEqual({ [other]: 2 });
	});

	test("models can be listed and used for a one-shot completion", async () => {
		expect((await method("models")).result).toContain(`echo/${ECHO_MODEL.id}`);
		expect(typeof (await method("complete")).result).toBe("string");
	});

	test("notify sends through the notification service under the extension's name", async () => {
		expect((await method("notify")).result).toBe(true);
	});

	test("settings are the shared /extensions/:id/settings object, and changes are reported", async () => {
		expect((await method("settings", null)).result).toEqual({});
		expect((await method("settings", { level: 2 })).result).toEqual({ level: 2 });
		expect((await call("GET", "/extensions/settings")).json.settings.gen.value).toEqual({ level: 2 });
		await call("PUT", "/extensions/gen/settings", { settings: { level: 3 } });
		expect((await method("settings", null)).result).toEqual({ level: 3 });
		expect((await method("changed")).result).toBe(2);
	});

	test("built-in command names cannot be registered by an extension", async () => {
		expect((await method("reserved")).result).toContain("built into the app");
		expect((await call("GET", "/server-extensions")).json.commands.map((c: any) => c.name)).not.toContain("compact");
	});

	test("terminals can be opened, typed into, resized, grouped and closed", async () => {
		const r = (await method("term", { cwd: ws })).result;
		expect(r).toMatchObject({ listed: true, renamed: "renamed", closed: true, again: false, missing: null });
		expect(r.badResize).toContain("cols");
		expect(r.sessionIds).toEqual([r.sid]);
		expect(r.terminalIds).toEqual([r.id]);
	});

	test("a command family lists entries per folder and runs /prefix:name with a note the model never sees", async () => {
		const ext = (await call("GET", "/server-extensions")).json.extensions[0];
		expect(ext.commandFamilies).toEqual([{ prefix: "snip", label: "Snippets" }]);
		const listed = (await call("GET", `/server-extensions/commands?cwd=${encodeURIComponent(ws)}`)).json;
		expect(listed.families).toEqual([{ prefix: "snip", label: "Snippets", extension: "gen", entries: [{ name: "hello", description: "says hi in ws" }] }]);
		const id = (await call("POST", "/sessions", { cwd: ws })).json.id as string;
		upstream.requests.length = 0;
		await call("POST", `/sessions/${id}/messages`, { text: "/snip:hello world" });
		await idle(id);
		const user = ((await call("GET", `/sessions/${id}/messages`)).json.messages as any[])[0].message;
		expect(user.content[0].text).toBe("SNIPPET hello world");
		const note = user.content.find((c: any) => c.text?.startsWith("<pipaya-note>"));
		expect(JSON.parse(note.text.slice("<pipaya-note>".length, note.text.indexOf("</pipaya-note>")))).toEqual({ text: "snippet: hello", collapse: true, data: { name: "hello" }, call: "/snip:hello world" });
		expect(JSON.stringify(upstream.requests.at(-1)!.body)).not.toContain("pipaya-note");
		expect((await call("GET", `/sessions/${id}`)).json.title).toBe("hello");
		await call("POST", `/sessions/${id}/messages`, { text: "noted" });
		await idle(id);
		const second = ((await call("GET", `/sessions/${id}/messages`)).json.messages as any[]).filter((m) => m.role === "user")[1].message;
		expect(JSON.stringify(second)).toContain('{\\"text\\":\\"a note\\",\\"call\\":\\"noted\\"}');
	});
});

describe("pi.registerRoute", () => {
	const ROUTES = `
export default (pi) => {
	pi.registerRoute({ path: "/", handler: () => ({ hello: pi.name }) });
	pi.registerRoute({ path: "/items/:id", handler: (_req, ctx) => ({ id: ctx.params.id, q: ctx.query.get("q"), device: ctx.device }) });
	pi.registerRoute({ method: ["POST", "PUT"], path: "/echo", handler: async (req) => new Response(await req.text(), { status: 201, headers: { "content-type": "text/plain", "x-ext": "yes" } }) });
	pi.registerRoute({ method: "POST", path: "/hook", public: true, handler: async (req, ctx) => ({ body: await req.json(), sig: req.headers.get("x-sig"), authenticated: ctx.authenticated }) });
	pi.registerRoute({ path: "/files/*", public: true, handler: (_req, ctx) => new Response("<h1>" + ctx.params["*"] + "</h1>", { headers: { "content-type": "text/html" } }) });
	pi.registerRoute({ path: "/boom", handler: () => { throw new Error("route failed"); } });
};
`;
	let other: App;
	let exDir: string;
	const call = async (method: any, url: string, opts: { token?: string | null; body?: string; type?: string; headers?: Record<string, string> } = {}) => {
		const token = opts.token === undefined ? "test-token" : opts.token;
		return other.server.inject({
			method, url,
			headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(opts.type ? { "content-type": opts.type } : {}), ...opts.headers },
			...(opts.body !== undefined ? { payload: opts.body } : {}),
		});
	};
	beforeAll(async () => {
		exDir = join(dir, "route-exts");
		mkdirSync(exDir, { recursive: true });
		writeFileSync(join(exDir, "hooks.js"), ROUTES);
		writeFileSync(join(exDir, "bad-route.js"), `export default (pi) => { pi.registerRoute({ path: "no-slash", handler: () => 1 }); };`);
		const cfg: Config = { host: "0.0.0.0", port: 0, dataDir: join(dir, "route-data"), dbPath: join(dir, "route.sqlite"), token: "test-token", workspaceRoot: ws, logLevel: "silent" };
		other = await buildApp(cfg, { strictResponses: true, extensionDirs: [exDir], home: dir });
	});
	afterAll(async () => {
		await other.close();
		rmSync(exDir, { recursive: true, force: true });
	});

	test("a route answers under /x/<extension> with JSON, parameters and the query", async () => {
		expect((await call("GET", "/x/hooks")).json()).toEqual({ hello: "hooks" });
		expect((await call("GET", "/x/hooks/")).json()).toEqual({ hello: "hooks" });
		expect((await call("GET", "/x/hooks/items/a%20b?q=1")).json()).toEqual({ id: "a b", q: "1", device: null });
		expect((await call("GET", "/x/hooks/items")).statusCode).toBe(404);
		expect((await call("GET", "/x/nobody/thing")).statusCode).toBe(404);
	});

	test("a Response is sent as is: status, headers and the raw body of any content type", async () => {
		const r = await call("PUT", "/x/hooks/echo", { body: "plain text body", type: "text/plain" });
		expect(r.statusCode).toBe(201);
		expect(r.headers["x-ext"]).toBe("yes");
		expect(r.body).toBe("plain text body");
		expect((await call("GET", "/x/hooks/echo")).statusCode).toBe(404); // method not registered
	});

	test("routes need the token unless public; a public one still knows the owner", async () => {
		expect((await call("GET", "/x/hooks", { token: null })).statusCode).toBe(401);
		expect((await call("GET", "/x/hooks", { token: "wrong" })).statusCode).toBe(401);
		const anon = await call("POST", "/x/hooks/hook", { token: null, body: '{"a":1}', type: "application/json", headers: { "x-sig": "s1" } });
		expect(anon.statusCode).toBe(200);
		expect(anon.json()).toEqual({ body: { a: 1 }, sig: "s1", authenticated: false });
		expect((await call("POST", "/x/hooks/hook", { body: "{}", type: "application/json" })).json().authenticated).toBe(true);
		const page = await call("GET", "/x/hooks/files/docs/readme", { token: null });
		expect(page.headers["content-type"]).toContain("text/html");
		expect(page.body).toBe("<h1>docs/readme</h1>");
		// Public is per method: a GET on the POST-only hook is not opened by it.
		expect((await call("GET", "/x/hooks/hook", { token: null })).statusCode).toBe(401);
	});

	test("a throwing handler is a 500 and an error of the extension; bad routes fail the load", async () => {
		expect((await call("GET", "/x/hooks/boom")).statusCode).toBe(500);
		const errs = (await call("GET", "/server-extensions/errors?extension=hooks")).json().errors as any[];
		expect(errs.some((e) => e.where === "route:/boom" && e.message === "route failed")).toBe(true);
		const list = (await call("GET", "/server-extensions")).json().extensions as any[];
		expect(list.find((e) => e.name === "bad-route").error).toContain("invalid route path");
		expect(list.find((e) => e.name === "hooks").routes).toContainEqual({ methods: ["POST"], path: "/hook", public: true });
	});

	test("reload drops the routes of an extension that no longer registers them", async () => {
		writeFileSync(join(exDir, "hooks.js"), `export default (pi) => { pi.registerRoute({ path: "/v2", handler: () => 2 }); };`);
		expect((await call("POST", "/server-extensions/reload")).statusCode).toBe(200);
		expect((await call("GET", "/x/hooks")).statusCode).toBe(404);
		expect((await call("GET", "/x/hooks/v2")).json()).toBe(2);
		expect((await call("POST", "/x/hooks/hook", { token: null, body: "{}", type: "application/json" })).statusCode).toBe(401);
	});
});

describe("pi.api and pi.server", () => {
	const CALLER = `
export default (pi) => {
	globalThis.__apiOfCaller = pi.api;
	pi.registerMethod("call", async (p) => pi.api.request(p.method, p.path, p.body, p.query ? { query: p.query } : undefined));
	pi.registerMethod("info", () => pi.server.info());
};
`;
	let other: App;
	let exDir: string;
	const call = async (url: string, payload: unknown) => {
		const r = await other.server.inject({ method: "POST", url, headers: { authorization: "Bearer test-token", "content-type": "application/json" }, payload: JSON.stringify(payload) });
		return { status: r.statusCode, json: r.json() };
	};
	const request = (method: string, path: string, body?: unknown, query?: unknown) => call("/server-extensions/caller/methods/call", { method, path, body, query });
	beforeAll(async () => {
		exDir = join(dir, "api-exts");
		mkdirSync(exDir, { recursive: true });
		writeFileSync(join(exDir, "caller.js"), CALLER);
		const cfg: Config = { host: "0.0.0.0", port: 0, dataDir: join(dir, "api-data"), dbPath: join(dir, "api.sqlite"), token: "test-token", workspaceRoot: ws, logLevel: "silent" };
		other = await buildApp(cfg, { strictResponses: true, extensionDirs: [exDir], home: dir });
		// Set up through pi.api itself: a PUT goes through the public route's validation and is applied.
		expect((await request("PUT", "/configuration/providers/echo", echoProviderBody(upstream.baseUrl))).json.result.status).toBe(200);
		expect((await request("PUT", "/configuration/defaults", { provider: "echo", model: ECHO_MODEL.id })).json.result.status).toBe(200);
	});
	afterAll(async () => {
		await other.close();
		rmSync(exDir, { recursive: true, force: true });
	});

	test("a server extension cannot use the in-process API to grant itself execution rights", async () => {
		expect((await request("GET", "/server-extensions")).json.result.body.canManage).toBe(false);
		expect((await request("PUT", "/server-extensions/caller/execution", { enabled: false })).json.result.status).toBe(403);
	});

	test("a GET returns the status and the parsed body; the query is appended", async () => {
		await request("POST", "/sessions", { cwd: ws, title: "one" });
		await request("POST", "/sessions", { cwd: ws, title: "two" });
		const all = (await request("GET", "/sessions")).json.result;
		expect(all.status).toBe(200);
		expect(all.body.sessions.map((s: any) => s.title).sort()).toEqual(["one", "two"]);
		const one = (await request("GET", "/sessions", undefined, { limit: 1 })).json.result;
		expect(one.body.sessions).toHaveLength(1);
		expect(one.body.nextBefore).not.toBeNull();
		expect(one.body.nextBeforeId).toBe(one.body.sessions[0].id);
		const next = (await request("GET", "/sessions", undefined, { limit: 1, before: one.body.nextBefore, beforeId: one.body.nextBeforeId })).json.result;
		expect(next.body.sessions).toHaveLength(1);
		expect(next.body.sessions[0].id).not.toBe(one.body.nextBeforeId);
		expect(next.body.nextBefore).toBeNull();
	});

	test("errors come back as a status, with the same validation as the public route", async () => {
		const missing = (await request("GET", "/sessions/nope")).json.result;
		expect(missing.status).toBe(404);
		expect(missing.body.error.code).toBe("not_found");
		expect((await request("POST", "/sessions", { cwd: 42 })).json.result.status).toBe(400);
		expect((await request("PATCH", "/sessions/nope", { title: "x" })).json.result.status).toBe(404);
	});

	test("a write publishes the same events as a client's request", async () => {
		const seen: string[] = [];
		const off = other.bus.subscribe((e) => { seen.push(e.type); });
		try {
			const created = (await request("POST", "/sessions", { cwd: ws, title: "evented" })).json.result;
			expect(created.status).toBe(201);
			expect((await request("PATCH", `/sessions/${created.body.id}`, { title: "renamed" })).json.result.body.title).toBe("renamed");
			expect((await request("DELETE", `/sessions/${created.body.id}`)).json.result).toEqual({ status: 204, body: null });
		} finally { off(); }
		expect(seen).toEqual(expect.arrayContaining(["session_created", "session_updated", "session_deleted"]));
	});

	test("only server routes: absolute URLs, other hosts and streams are refused", async () => {
		// A throwing method is a 400 carrying its message.
		for (const path of ["http://example.com/sessions", "//example.com/sessions", "/\\example.com", "sessions", ""]) {
			const r = await request("GET", path);
			expect(r.status).toBe(400);
			expect(r.json.error.message).toContain("an absolute URL is refused");
		}
		expect((await request("GET", "/events")).json.error.message).toContain("is a stream");
		expect((await request("CONNECT", "/sessions")).json.error.message).toContain("invalid method");
	});

	test("a request after the extension unloaded is refused", async () => {
		const old = (globalThis as any).__apiOfCaller;
		expect((await other.server.inject({ method: "POST", url: "/server-extensions/reload", headers: { authorization: "Bearer test-token" } })).statusCode).toBe(200);
		await expect(old.request("GET", "/sessions")).rejects.toThrow("unloaded");
		expect((await request("GET", "/sessions")).json.result.status).toBe(200);
	});

	test("pi.server.info: the bound port and host, and the addresses other devices may use", async () => {
		const info = (await call("/server-extensions/caller/methods/info", {})).json.result;
		expect(info).toEqual({ port: expect.any(Number), host: "0.0.0.0", urls: expect.any(Array) });
		for (const u of info.urls) expect(u).toMatch(/^http:\/\/\d+\.\d+\.\d+\.\d+:\d+$/);
	});

	test("reachableUrls: every interface, one address or loopback only", async () => {
		const { reachableUrls } = await import("../src/server-address.ts");
		const nics: any = {
			lo: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
			eth0: [{ address: "192.168.0.5", family: "IPv4", internal: false }, { address: "fe80::1", family: "IPv6", internal: false }],
			vpn0: [{ address: "100.64.0.7", family: "IPv4", internal: false }],
			usb0: [{ address: "169.254.1.1", family: "IPv4", internal: false }],
		};
		expect(reachableUrls("0.0.0.0", 8787, nics)).toEqual(["http://192.168.0.5:8787", "http://100.64.0.7:8787"]);
		expect(reachableUrls("100.64.0.7", 8787, nics)).toEqual(["http://100.64.0.7:8787"]);
		expect(reachableUrls("127.0.0.1", 8787, nics)).toEqual([]);
		expect(reachableUrls("localhost", 8787, nics)).toEqual([]);
	});
});

describe("extension tool executionMode", () => {
	const EXEC_MODE_EXT = `
export default (pi) => {
	const T = pi.Type;
	const state = { active: 0, maxActive: 0, log: [], overlapped: false, waiting: null };
	const reset = () => {
		state.active = 0;
		state.maxActive = 0;
		state.log = [];
		state.overlapped = false;
		state.waiting = null;
	};
	const run = async (p) => {
		state.active++;
		if (state.active > state.maxActive) state.maxActive = state.active;
		state.log.push("start:" + p.label);
		if (p.barrier) {
			if (state.waiting) {
				state.overlapped = true;
				state.waiting();
				state.waiting = null;
			} else {
				await new Promise((resolve) => {
					const timer = setTimeout(() => {
						if (state.waiting) state.waiting = null;
						resolve();
					}, 1500);
					state.waiting = () => {
						clearTimeout(timer);
						resolve();
					};
				});
			}
		} else {
			await Bun.sleep(25);
		}
		state.active--;
		state.log.push("end:" + p.label);
		return { content: [{ type: "text", text: "ok:" + p.label }], details: {} };
	};
	const params = T.Object({ label: T.String(), barrier: T.Optional(T.Boolean()) });

	pi.registerTool({ name: "ext_seq", description: "sequential tool", parameters: params, executionMode: "sequential", execute: (_id, p) => run(p) });
	pi.registerTool({ name: "ext_par", description: "parallel tool", parameters: params, executionMode: "parallel", execute: (_id, p) => run(p) });
	pi.registerTool({ name: "ext_default", description: "default tool", parameters: params, execute: (_id, p) => run(p) });
	pi.registerTool({ name: "ext_bad_str", description: "invalid string mode", parameters: params, executionMode: "serial", execute: (_id, p) => run(p) });
	pi.registerTool({ name: "ext_bad_empty", description: "empty string mode", parameters: params, executionMode: "", execute: (_id, p) => run(p) });
	pi.registerTool({ name: "ext_bad_null", description: "null mode", parameters: params, executionMode: null, execute: (_id, p) => run(p) });
	pi.registerTool({ name: "ext_bad_zero", description: "zero mode", parameters: params, executionMode: 0, execute: (_id, p) => run(p) });
	pi.registerTool({ name: "ext_bad_false", description: "false mode", parameters: params, executionMode: false, execute: (_id, p) => run(p) });
	pi.registerTool({ name: "ext_bad_obj", description: "object mode", parameters: params, executionMode: {}, execute: (_id, p) => run(p) });

	pi.registerMethod("reset", () => { reset(); return true; });
	pi.registerMethod("stats", () => ({ maxActive: state.maxActive, log: [...state.log], overlapped: state.overlapped }));
};
`;

	let other: App;
	let exDir: string;
	let batchServer: ReturnType<typeof Bun.serve>;
	let nextToolCalls: { id: string; name: string; args: Record<string, unknown> }[] = [];

	const req = async (method: any, url: string, payload?: unknown) => {
		const r = await other.server.inject({
			method,
			url,
			headers: { authorization: "Bearer test-token", ...(payload !== undefined ? { "content-type": "application/json" } : {}) },
			...(payload !== undefined ? { payload: JSON.stringify(payload) } : {}),
		});
		return { status: r.statusCode, json: r.body ? r.json() : undefined };
	};

	const runBatchTurn = async (toolCalls: { id: string; name: string; args: Record<string, unknown> }[]) => {
		expect((await req("POST", "/server-extensions/execmode/methods/reset", {})).status).toBe(200);
		nextToolCalls = toolCalls;
		const sid = (await req("POST", "/sessions", { cwd: ws })).json.id as string;
		expect((await req("POST", `/sessions/${sid}/messages`, { text: "run batch" })).status).toBe(202);
		await other.sessions.idle();
		return (await req("POST", "/server-extensions/execmode/methods/stats", {})).json.result as {
			maxActive: number;
			log: string[];
			overlapped: boolean;
		};
	};

	beforeAll(async () => {
		exDir = join(dir, "exec-mode-exts");
		mkdirSync(exDir, { recursive: true });
		writeFileSync(join(exDir, "execmode.js"), EXEC_MODE_EXT);

		batchServer = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(r) {
				const body = (await r.json()) as any;
				const msgs: any[] = body.messages ?? [];
				const last = msgs[msgs.length - 1];
				const frames: string[] = [];
				const push = (delta: Record<string, unknown>, finish_reason: string | null = null) => {
					frames.push(
						`data: ${JSON.stringify({
							id: "chatcmpl-batch",
							object: "chat.completion.chunk",
							created: 1,
							model: ECHO_MODEL.id,
							choices: [{ index: 0, delta, finish_reason }],
						})}\n\n`,
					);
				};
				if (last?.role === "user" && nextToolCalls.length > 0) {
					nextToolCalls.forEach((tc, i) => {
						push({
							...(i === 0 ? { role: "assistant" } : {}),
							tool_calls: [{ index: i, id: tc.id, type: "function", function: { name: tc.name, arguments: JSON.stringify(tc.args) } }],
						});
					});
					push({}, "tool_calls");
				} else {
					push({ role: "assistant", content: "Batch complete." });
					push({}, "stop");
				}
				frames.push("data: [DONE]\n\n");
				return new Response(frames.join(""), { headers: { "content-type": "text/event-stream" } });
			},
		});

		const cfg: Config = {
			host: "0.0.0.0",
			port: 0,
			dataDir: join(dir, "exec-mode-data"),
			dbPath: join(dir, "exec-mode.sqlite"),
			token: "test-token",
			workspaceRoot: ws,
			logLevel: "silent",
		};
		other = await buildApp(cfg, { strictResponses: true, extensionDirs: [exDir], home: dir });
		expect((await req("PUT", "/configuration/providers/batch", echoProviderBody(`http://127.0.0.1:${batchServer.port}/v1`, "Batch"))).status).toBe(200);
		expect((await req("PUT", "/configuration/defaults", { provider: "batch", model: ECHO_MODEL.id })).status).toBe(200);
	});

	afterAll(async () => {
		await other.close();
		batchServer.stop(true);
		rmSync(exDir, { recursive: true, force: true });
	});

	test("forwards valid executionMode values and omits undefined or invalid values on created AgentTool", async () => {
		const extInfo = (await req("GET", "/server-extensions")).json.extensions.find((e: any) => e.name === "execmode");
		expect(extInfo.error).toBeUndefined();

		const defs = other.sessions.toolDefs();
		const create = (name: string) => {
			expect(defs[name]).toBeDefined();
			return defs[name]!.create(ws, [ws]);
		};

		const seqTool = create("ext_seq");
		expect(seqTool.executionMode).toBe("sequential");

		const parTool = create("ext_par");
		expect(parTool.executionMode).toBe("parallel");

		const defTool = create("ext_default");
		expect(defTool.executionMode).toBeUndefined();
		expect(Object.hasOwn(defTool, "executionMode")).toBe(false);

		for (const badName of ["ext_bad_str", "ext_bad_empty", "ext_bad_null", "ext_bad_zero", "ext_bad_false", "ext_bad_obj"]) {
			const badTool = create(badName);
			expect(badTool.executionMode).toBeUndefined();
			expect(Object.hasOwn(badTool, "executionMode")).toBe(false);
		}
	});

	test("sequential executionMode runs multiple calls in the same turn strictly one after another", async () => {
		const stats = await runBatchTurn([
			{ id: "c1", name: "ext_seq", args: { label: "a" } },
			{ id: "c2", name: "ext_seq", args: { label: "b" } },
		]);
		expect(stats.maxActive).toBe(1);
		expect(stats.log).toEqual(["start:a", "end:a", "start:b", "end:b"]);
	});

	test("parallel executionMode runs multiple calls in the same turn concurrently", async () => {
		const stats = await runBatchTurn([
			{ id: "c1", name: "ext_par", args: { label: "a", barrier: true } },
			{ id: "c2", name: "ext_par", args: { label: "b", barrier: true } },
		]);
		expect(stats.maxActive).toBe(2);
		expect(stats.overlapped).toBe(true);
	});

	test("omitted and invalid runtime executionMode preserve default concurrent execution", async () => {
		const defStats = await runBatchTurn([
			{ id: "c1", name: "ext_default", args: { label: "a", barrier: true } },
			{ id: "c2", name: "ext_default", args: { label: "b", barrier: true } },
		]);
		expect(defStats.maxActive).toBe(2);
		expect(defStats.overlapped).toBe(true);

		const badStats = await runBatchTurn([
			{ id: "c1", name: "ext_bad_str", args: { label: "a", barrier: true } },
			{ id: "c2", name: "ext_bad_str", args: { label: "b", barrier: true } },
		]);
		expect(badStats.maxActive).toBe(2);
		expect(badStats.overlapped).toBe(true);
	});

	test("mixing a sequential tool with a parallel tool in one turn runs the batch sequentially", async () => {
		const stats = await runBatchTurn([
			{ id: "c1", name: "ext_par", args: { label: "par" } },
			{ id: "c2", name: "ext_seq", args: { label: "seq" } },
		]);
		expect(stats.maxActive).toBe(1);
		expect(stats.log).toEqual(["start:par", "end:par", "start:seq", "end:seq"]);
	});
});
