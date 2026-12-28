import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ACP_BRIDGE_TOOLS } from "../src/acp/bridge.ts";
import { buildTools } from "../src/tools.ts";
import { buildApp } from "../src/app.ts";
import { ECHO_MODEL, echoProviderBody, startEchoUpstream } from "./support/openai-upstream.ts";

describe("sidebar tool", () => {
	let app: Awaited<ReturnType<typeof buildApp>>, base = "", dir = "", ws = "", upstream: ReturnType<typeof startEchoUpstream>;
	const api = async (method: string, path: string, body?: unknown) => {
		const res = await fetch(base + path, { method, headers: { authorization: "Bearer t", ...(body !== undefined ? { "content-type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
		const text = await res.text();
		return { status: res.status, json: text ? JSON.parse(text) : undefined };
	};
	const idle = async (id: string) => { for (let i = 0; i < 400; i++) { if (!(await api("GET", `/sessions/${id}/status`)).json.running) return; await Bun.sleep(25); } };
	const call = async (id: string, args: unknown) => {
		await api("POST", `/sessions/${id}/messages`, { text: `!sidebar ${JSON.stringify(args)}` });
		await idle(id);
		const msgs = (await api("GET", `/sessions/${id}/messages`)).json.messages as { message: { role: string; content: { type: string; text?: string }[]; isError?: boolean } }[];
		const last = msgs.filter((m) => m.message.role === "toolResult").at(-1)!.message;
		return { text: last.content.map((c) => c.text ?? "").join(""), error: !!last.isError };
	};
	const stored = async () => (await api("GET", "/client-settings/sidebar")).json?.value as Record<string, any> | undefined;
	let a = "", b = "", c = "";

	beforeAll(async () => {
		dir = mkdtempSync(join(tmpdir(), "pipaya-sidebar-tool-"));
		ws = join(dir, "ws");
		a = join(ws, "a");
		b = join(ws, "b");
		c = join(ws, "c");
		for (const d of [a, b, c]) mkdirSync(d, { recursive: true });
		upstream = startEchoUpstream();
		app = await buildApp({ host: "0.0.0.0", port: 0, dataDir: dir, dbPath: join(dir, "t.db"), token: "t", workspaceRoot: ws, logLevel: "silent" }, { strictResponses: true, extensionDirs: [], home: join(dir, "home") });
		await app.server.listen({ host: "0.0.0.0", port: 0 });
		base = `http://127.0.0.1:${(app.server.server.address() as { port: number }).port}`;
		await api("PUT", "/configuration/providers/echo", echoProviderBody(upstream.baseUrl));
		await api("PUT", "/configuration/defaults", { provider: "echo", model: ECHO_MODEL.id });
	});
	afterAll(async () => {
		await app?.close();
		upstream?.stop();
		rmSync(dir, { recursive: true, force: true });
	});

	test("is offered to every session and listed as toggleable", async () => {
		const info = (await api("GET", "/configuration")).json.tools;
		expect(info.toggleable).toContain("sidebar");
	});

	test("native and CLI agents get the same peer project rules", () => {
		const native = new Map(buildTools(["peer", "sidebar"], ws).map((t) => [t.name, t.description]));
		for (const tools of [native, ACP_BRIDGE_TOOLS]) {
			expect(tools.get("peer")).toContain("pipaya-peer");
			expect(tools.get("peer")).toContain("separate:true");
			expect(tools.get("peer")).toContain("sidebar");
			expect(tools.get("sidebar")).toContain("already listed under your session");
			expect(tools.get("sidebar")).toContain("user request");
		}
	});

	test("rejoining a worker leaves the parent project and other folder choices intact", async () => {
		const project = { id: "parent", name: "Parent", dirs: [a, b], workdir: b };
		const original = { projects: [project], pinnedDirs: [a], ungrouped: [ws] };
		await api("PUT", "/client-settings/sidebar", { value: original });
		const id = (await api("POST", "/sessions", { cwd: b })).json.id as string;
		expect((await call(id, { action: "group", project: project.id, dirs: [c] })).error).toBe(false);
		expect((await stored())!.projects[0].dirs).toEqual([a, b, c]);
		expect((await call(id, { action: "rejoin", dirs: [c] })).error).toBe(false);
		expect(await stored()).toEqual(original);
	});

	test("groups folders into a project, keeps other fields, and tells clients", async () => {
		await api("PUT", "/client-settings/sidebar", { value: { pinnedTabs: ["x"], dirNames: { [c]: "C" } } });
		const id = (await api("POST", "/sessions", { cwd: ws })).json.id as string;
		const seen: unknown[] = [];
		const off = app.bus.subscribe((e) => { if (e.type === "client_settings_updated") seen.push(e.data); });
		const r = await call(id, { action: "group", dirs: [a, "b"], name: "Both" });
		off();
		expect(r.error).toBe(false);
		expect(r.text).toContain('Made project "Both"');
		const v = await stored();
		expect(v!.projects).toHaveLength(1);
		expect(v!.projects[0]).toMatchObject({ name: "Both", dirs: [a, b] });
		expect(v!.pinnedTabs).toEqual(["x"]);
		expect(v!.dirNames).toEqual({ [c]: "C" });
		expect(seen).toEqual([expect.objectContaining({ key: "sidebar", origin: "agent" })]);

		// join by name, rename, workdir, show
		expect((await call(id, { action: "group", dirs: [c], project: "both" })).error).toBe(false);
		expect((await stored())!.projects[0].dirs).toEqual([a, b, c]);
		const pid = (await stored())!.projects[0].id as string;
		expect((await call(id, { action: "rename", project: pid, name: "Renamed" })).error).toBe(false);
		expect((await call(id, { action: "set_workdir", project: "Renamed", path: b })).error).toBe(false);
		expect((await stored())!.projects[0]).toEqual({ id: pid, name: "Renamed", dirs: [a, b, c], workdir: b });
		const shown = await call(id, { action: "show" });
		expect(shown.text).toContain(`Renamed [id ${pid}]`);

		// ungroup down to one folder dissolves the project
		await call(id, { action: "ungroup", dirs: [b, c] });
		expect((await stored())!.projects).toEqual([]);
		expect((await stored())!.ungrouped).toEqual([b, c]);
		await call(id, { action: "rejoin", dirs: [b] });
		expect((await stored())!.ungrouped).toEqual([c]);
	});

	test("rejects bad input without writing", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws })).json.id as string;
		const before = await stored();
		expect((await call(id, { action: "group", dirs: [a] })).error).toBe(true); // one folder, no project
		expect((await call(id, { action: "group", dirs: [a, join(ws, "missing")] })).error).toBe(true);
		expect((await call(id, { action: "dissolve", project: "nope" })).error).toBe(true);
		expect((await call(id, { action: "rename", name: "x" })).error).toBe(true);
		expect((await call(id, { action: "set_workdir" })).error).toBe(true);
		expect(await stored()).toEqual(before);
	});

	test("pins, orders, names folders and dissolves", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws })).json.id as string;
		await call(id, { action: "pin", dirs: [a, b] });
		await call(id, { action: "pin", dirs: [a] });
		expect((await stored())!.pinnedDirs).toEqual([b, a]);
		await call(id, { action: "unpin", dirs: [b] });
		expect((await stored())!.pinnedDirs).toEqual([a]);
		await call(id, { action: "order", dirs: [c, a] });
		await call(id, { action: "order", dirs: [b] });
		expect((await stored())!.dirOrder).toEqual([b, c, a]);
		await call(id, { action: "rename", dir: a, name: "Alpha" });
		expect((await stored())!.dirNames[a]).toBe("Alpha");
		await call(id, { action: "rename", dir: a, name: "" });
		expect((await stored())!.dirNames[a]).toBeUndefined();
		await call(id, { action: "group", dirs: [a, b] });
		const name = (await stored())!.projects[0].name;
		expect(name).toBe("a");
		expect((await call(id, { action: "dissolve", project: name })).error).toBe(false);
		expect((await stored())!.projects).toEqual([]);
	});

	test("a folder outside the workspace is refused when the server confines sessions", async () => {
		const d2 = mkdtempSync(join(tmpdir(), "pipaya-sidebar-tool-r-"));
		const ws2 = join(d2, "ws");
		mkdirSync(join(ws2, "in"), { recursive: true });
		const app2 = await buildApp({ host: "0.0.0.0", port: 0, dataDir: d2, dbPath: join(d2, "t.db"), token: "t", workspaceRoot: ws2, restrictWorkspace: true, logLevel: "silent" }, { strictResponses: true, extensionDirs: [], home: join(d2, "home") });
		try {
			await app2.server.listen({ host: "0.0.0.0", port: 0 });
			const prev = base;
			base = `http://127.0.0.1:${(app2.server.server.address() as { port: number }).port}`;
			await api("PUT", "/configuration/providers/echo", echoProviderBody(upstream.baseUrl));
			await api("PUT", "/configuration/defaults", { provider: "echo", model: ECHO_MODEL.id });
			const id = (await api("POST", "/sessions", { cwd: ws2 })).json.id as string;
			const r = await call(id, { action: "pin", dirs: [a] });
			expect(r.error).toBe(true);
			expect(r.text).toContain("outside the workspace");
			expect((await call(id, { action: "pin", dirs: [join(ws2, "in")] })).error).toBe(false);
			base = prev;
		} finally {
			await app2.close();
			rmSync(d2, { recursive: true, force: true });
		}
	});
});
