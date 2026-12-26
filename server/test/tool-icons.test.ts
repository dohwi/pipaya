import { expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { buildApp } from "../src/app.ts";
import { EXTENSION_CALLER_HEADER } from "../src/auth-policy.ts";
import { flattenPath, shapeTile } from "../src/icon-tile.ts";
import { serverSettingsTool } from "../src/server-settings-tool.ts";
import { ICON_SHAPE_NAMES, ICON_SHAPES } from "../src/shared/icon-shapes.ts";
import { sniffImage } from "../src/shared/image-header.ts";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
test("icon files follow installed definitions, active roles and workspace boundaries", async () => {
	const root = mkdtempSync(join(tmpdir(), "pipaya-icons-"));
	const home = join(root, "home"), workspaceRoot = join(root, "work");
	const put = (path: string, data: string | Buffer = Buffer.from(png, "base64")) => {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, data);
	};
	put(join(home, ".agents/subagents/review.md"), "Review");
	put(join(home, ".agents/subagents/review.png"));
	// Same filename in both layouts: use the layout, not the role name, to choose the artwork.
	put(join(home, ".agents/subagents/SUBAGENT.md"), "Global");
	put(join(home, ".agents/subagents/SUBAGENT.png"));
	put(join(workspaceRoot, ".agents/subagents/SUBAGENT/SUBAGENT.md"), "Project");
	put(join(workspaceRoot, ".agents/subagents/SUBAGENT/icon.png"));
	put(join(workspaceRoot, ".agents/subagents/review/SUBAGENT.md"), "Project review");
	put(join(workspaceRoot, ".agents/skills/sample/SKILL.md"), "---\nname: sample\ndescription: Sample\n---\nBody");
	put(join(workspaceRoot, ".agents/skills/sample/icon.png"));
	put(join(root, "icons/mcp/my_search.png"));
	put(join(root, "icons/client/paper.png"));
	put(join(root, "icons/tools/bash.png"));
	put(join(root, "icons/tools/read.png"), "invalid");
	put(join(root, "icons/tools/grep.png"), Buffer.alloc(65537));
	const big = Buffer.from(png, "base64"); big.writeUInt32BE(513, 16);
	put(join(root, "icons/tools/write.png"), big);
	if (process.platform !== "win32") symlinkSync(join(root, "icons/tools/bash.png"), join(root, "icons/tools/edit.png"));
	put(join(root, "extensions/demo/index.ts"), "export default function () {}");
	put(join(root, "extensions/demo/icon.png"));
	const app = await buildApp({ host: "0.0.0.0", port: 0, dataDir: root, dbPath: join(root, "test.db"), token: "test-icons", workspaceRoot, restrictWorkspace: true, logLevel: "silent" }, { strictResponses: true, home, builtinSkills: false });
	try {
		const headers = { authorization: "Bearer test-icons" };
		const get = async (cwd = workspaceRoot) => {
			const res = await app.server.inject({ method: "GET", url: `/tool-icons?cwd=${encodeURIComponent(cwd)}`, headers });
			expect(res.statusCode).toBe(200);
			const { keys, images } = res.json();
			return (key: string) => images[keys[key]];
		};
		expect((await app.server.inject({ method: "GET", url: "/tool-icons" })).statusCode).toBe(401);
		expect((await app.server.inject({ method: "GET", url: "/tool-icons", headers: { ...headers, [EXTENSION_CALLER_HEADER]: "demo" } })).statusCode).toBe(403);
		expect((await app.server.inject({ method: "PUT", url: "/mcp", headers, payload: { servers: [{ name: "my_search", enabled: false, transport: "http", url: "https://example.org" }] } })).statusCode).toBe(200);
		const initial = await get();
		expect(initial("role:global/SUBAGENT")).toBe(png);
		expect(initial("role:project/SUBAGENT")).toBe(png);
		expect(initial("role:SUBAGENT")).toBe(png);
		for (const key of ["skill:sample", "role:global/review", "tool:bash", "server:demo", "mcp:my_search", "client:paper"]) expect(initial(key)).toBe(png);
		for (const key of ["role:review", "role:project/review", "tool:read", "tool:edit", "tool:grep", "tool:write"]) expect(initial(key)).toBeUndefined();
		put(join(workspaceRoot, ".agents/subagents/review/icon.png"));
		put(join(home, ".agents/skills/sample/SKILL.md"), "---\nname: another\ndescription: Also sample\n---\nBody");
		const updated = await get();
		expect(updated("skill-dir:sample")).toBeUndefined();
		expect(updated("path:.agents/skills/sample/SKILL.md")).toBe(png);
		// Sync writes icons without reloading the installed definitions.
		const replacement = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==";
		for (const path of ["icons/mcp/my_search.png", "icons/client/paper.png", "icons/tools/bash.png", "extensions/demo/icon.png"]) {
			put(join(root, path), Buffer.from(replacement, "base64"));
		}
		const project = await get();
		const server = await app.server.inject({ method: "GET", url: "/tool-icons?scope=server", headers });
		expect(server.json().keys["skill:sample"]).toBeUndefined();
		expect(server.headers["cache-control"]).toContain("no-store");
		const { keys, images } = server.json();
		for (const key of ["mcp:my_search", "client:paper", "tool:bash", "server:demo"]) {
			expect(project(key)).toBe(replacement);
			expect(images[keys[key]]).toBe(replacement);
		}
		rmSync(join(root, "icons/mcp/my_search.png"));
		expect((await get())("mcp:my_search")).toBeUndefined();
		expect(updated("role:review")).toBe(png);
		expect(updated("role:project/review")).toBe(png);
		expect((await get(home))("role:review")).toBeUndefined();
	} finally {
		await app.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test("the app saves and removes the icon file of an installed item, and nothing else", async () => {
	const root = mkdtempSync(join(tmpdir(), "pipaya-icon-put-"));
	const home = join(root, "home"), workspaceRoot = join(root, "work"), outside = join(root, "outside");
	const text = (path: string, data: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, data); };
	text(join(home, ".agents/skills/notes/SKILL.md"), "---\nname: notes\ndescription: Notes\n---\nBody");
	text(join(workspaceRoot, ".agents/skills/local/SKILL.md"), "---\nname: local\ndescription: Local\n---\nBody");
	text(join(home, ".agents/subagents/review/SUBAGENT.md"), "Review");
	text(join(home, ".agents/subagents/flat.md"), "Flat");
	text(join(outside, ".agents/subagents/far/SUBAGENT.md"), "Far");
	text(join(outside, "target.png"), "keep me");
	const app = await buildApp({ host: "0.0.0.0", port: 0, dataDir: root, dbPath: join(root, "test.db"), token: "test-icons", workspaceRoot, restrictWorkspace: true, logLevel: "silent" }, { strictResponses: true, home });
	const headers = { authorization: "Bearer test-icons" };
	const put = async (payload: Record<string, unknown>, extra = {}) => (await app.server.inject({ method: "PUT", url: "/tool-icons", headers: { ...headers, ...extra }, payload })).statusCode;
	let told = 0;
	app.bus.subscribe((e) => { if (e.type === "tool_icons_updated") told++; });
	try {
		await app.server.inject({ method: "PUT", url: "/mcp", headers, payload: { servers: [{ name: "search", enabled: false, transport: "http", url: "https://example.org" }] } });
		const files = {
			"mcp search": join(root, "icons/mcp/search.png"),
			"skill notes": join(home, ".agents/skills/notes/icon.png"),
			"skill local": join(workspaceRoot, ".agents/skills/local/icon.png"),
			"role global/review": join(home, ".agents/subagents/review/icon.png"),
			"role global/flat": join(home, ".agents/subagents/flat.png"),
		};
		for (const [key, file] of Object.entries(files)) {
			const [kind, id] = key.split(" ");
			expect(await put({ kind, id, cwd: workspaceRoot, data: png })).toBe(200);
			expect(readFileSync(file).toString("base64")).toBe(png);
			const { keys } = (await app.server.inject({ method: "GET", url: `/tool-icons?cwd=${encodeURIComponent(workspaceRoot)}`, headers })).json();
			expect(keys[`${kind}:${id}`]).toBeNumber();
			expect(await put({ kind, id, cwd: workspaceRoot, data: null })).toBe(200);
			expect(existsSync(file)).toBe(false);
			expect(await put({ kind, id, cwd: workspaceRoot, data: null })).toBe(200); // already automatic
		}
		expect(told).toBeGreaterThanOrEqual(15);

		const big = Buffer.from(png, "base64"); big.writeUInt32BE(513, 16);
		for (const data of ["", "not base64!", Buffer.from("<svg/>".repeat(20)).toString("base64"), big.toString("base64"), "A".repeat(90_000)]) expect(await put({ kind: "mcp", id: "search", data })).toBe(400);
		expect(await put({ kind: "tool", id: "bash", data: png })).toBe(400);
		for (const [kind, id] of [["mcp", "none"], ["mcp", "../search"], ["skill", "../notes"], ["role", "review"], ["role", "global/../review"]]) expect(await put({ kind, id, data: png })).toBe(404);
		expect(await put({ kind: "skill", id: "pipaya-usage", data: png })).toBe(409);
		expect(await put({ kind: "role", id: "project/far", cwd: outside, data: png })).toBe(400);
		expect(await put({ kind: "mcp", id: "search", data: png }, { [EXTENSION_CALLER_HEADER]: "demo" })).toBe(403);
		expect((await app.server.inject({ method: "PUT", url: "/tool-icons", payload: { kind: "mcp", id: "search", data: png } })).statusCode).toBe(401);
		expect(existsSync(files["mcp search"])).toBe(false);

		if (process.platform !== "win32") {
			// a link is replaced, never written through
			symlinkSync(join(outside, "target.png"), files["mcp search"]);
			expect(await put({ kind: "mcp", id: "search", data: png })).toBe(200);
			expect(lstatSync(files["mcp search"]).isSymbolicLink()).toBe(false);
			expect(readFileSync(join(outside, "target.png"), "utf8")).toBe("keep me");
		}
		expect(readdirSync(join(root, "icons/mcp")).filter((f) => f.endsWith(".tmp"))).toEqual([]);
	} finally {
		await app.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test("every built-in shape is drawn inside its tile as a small PNG", () => {
	for (const name of ICON_SHAPE_NAMES) {
		const lines = flattenPath(ICON_SHAPES[name].path);
		expect(lines.length).toBeGreaterThan(1);
		for (const v of lines.flat(2)) expect(v >= 0.9 && v <= 23.1).toBe(true); // also fails on NaN
		const tile = shapeTile(name, "x");
		expect(sniffImage(tile)).toMatchObject({ width: 128, height: 128 });
		expect(tile.length).toBeLessThan(16_384);
	}
	// arc flags without separators, relative pairs after a move, and a full circle back to its start
	expect(flattenPath("m1 1 2 0a1 1 0 012 0").at(-1)![1]).toEqual([5, 1]);
	const circle = flattenPath("M2 12a10 10 0 1 0 20 0a10 10 0 1 0 -20 0z").flat();
	expect(Math.max(...circle.map((p) => p[1]))).toBeCloseTo(22, 1);
	expect(Math.min(...circle.map((p) => p[1]))).toBeCloseTo(2, 1);
	expect(shapeTile("star", "a", "red")).toEqual(shapeTile("star", "b", "red"));
	expect(shapeTile("star", "a", "red")).not.toEqual(shapeTile("star", "a", "blue"));
});

test("an agent chooses icons with server_settings, only for listed items and pictures it may read", async () => {
	const root = mkdtempSync(join(tmpdir(), "pipaya-icon-agent-"));
	const home = join(root, "home"), ws = join(root, "work"), here = join(ws, "shop");
	// Isolate the fixture from skills installed in ancestors of the test temp directory.
	mkdirSync(join(ws, ".git"), { recursive: true });
	const text = (path: string, data: string | Buffer) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, data); };
	text(join(home, ".agents/skills/notes/SKILL.md"), "---\nname: notes\ndescription: Notes\n---\nBody");
	text(join(here, ".agents/skills/local/SKILL.md"), "---\nname: local\ndescription: Local\n---\nBody");
	text(join(here, ".agents/subagents/review/SUBAGENT.md"), "Review");
	text(join(here, "logo.png"), Buffer.from(png, "base64"));
	text(join(here, "evil.svg"), "<svg xmlns='http://www.w3.org/2000/svg'/>");
	text(join(root, "secret.png"), Buffer.from(png, "base64"));
	const app = await buildApp({ host: "0.0.0.0", port: 0, dataDir: root, dbPath: join(root, "test.db"), token: "t", workspaceRoot: ws, logLevel: "silent" }, { strictResponses: true, home });
	const sidebar = { pictureAllowed: (at: string, real: string) => at === here && real.startsWith(`${realpathSync(here)}${sep}`) } as any;
	const tool = serverSettingsTool.create(here, [], { serverSettings: app.sessions.serverSettings, sidebar });
	const run = async (args: unknown) => JSON.parse(((await tool.execute("1", args as never)).content[0] as { text: string }).text);
	const set = (values: unknown) => run({ action: "set", section: "icons", values });
	const custom = (r: any) => r.items.filter((i: any) => i.custom).map((i: any) => `${i.kind} ${i.id}`);
	let told = 0;
	app.bus.subscribe((e) => { if (e.type === "tool_icons_updated") told++; });
	try {
		await app.server.inject({ method: "PUT", url: "/mcp", headers: { authorization: "Bearer t" }, payload: { servers: [{ name: "search", enabled: false, transport: "http", url: "https://example.org" }] } });
		const shown = await run({ action: "show", section: "icons" });
		expect(shown.items.map((i: any) => `${i.kind} ${i.id}`).sort()).toEqual(["mcp search", "role project/review", "skill local", "skill notes"]);
		expect(custom(shown)).toEqual([]);
		expect(shown.shapes).toContain("rocket");
		expect(shown).not.toHaveProperty("link");

		expect(custom(await set({ kind: "mcp", id: "search", shape: "globe", color: "blue" }))).toEqual(["mcp search"]);
		expect(readFileSync(join(root, "icons/mcp/search.png"))).toEqual(shapeTile("globe", "search", "blue"));
		await set({ kind: "role", id: "project/review", shape: "bug" });
		expect(readFileSync(join(here, ".agents/subagents/review/icon.png"))).toEqual(shapeTile("bug", "review"));
		await set({ kind: "skill", id: "local", image: "logo.png" });
		expect(sniffImage(readFileSync(join(here, ".agents/skills/local/icon.png")))).toMatchObject({ mimeType: "image/png" });
		expect(told).toBe(3);
		expect(custom(await set({ kind: "mcp", id: "search", auto: true }))).not.toContain("mcp search");

		const target = { kind: "skill", id: "notes" };
		for (const bad of [
			target, { ...target, color: "red" }, { ...target, shape: "nope" }, { ...target, shape: "constructor" }, { ...target, shape: "star", color: "nope" },
			{ ...target, shape: "star", image: "logo.png" }, { ...target, shape: "star", auto: true }, { ...target, image: "logo.png", color: "red" }, { ...target, auto: false },
			{ ...target, image: "../../secret.png" }, { ...target, image: join(root, "secret.png") }, { ...target, image: "evil.svg" }, { ...target, image: "none.png" }, { ...target, image: "." },
			{ kind: "skill", id: "pipaya-usage", shape: "star" }, { kind: "skill", id: "missing", shape: "star" }, { kind: "role", id: "review", shape: "star" }, { kind: "tool", id: "bash", shape: "star" },
		]) await expect(set(bad)).rejects.toThrow();
		expect(existsSync(join(home, ".agents/skills/notes/icon.png"))).toBe(false);
	} finally {
		await app.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test("a picture that only fits as JPEG still becomes a PNG icon", async () => {
	const { resizeToFit } = await import("../src/image-resize-core.ts");
	const { PhotonImage } = await import("@silvia-odwyer/photon-node");
	const noise = new Uint8Array(200 * 200 * 4).map((_, i) => (i % 4 === 3 ? 255 : (i * 7919 + (i >> 3) * 104729) % 256));
	const source = new PhotonImage(noise, 200, 200).get_bytes();
	const limits = { maxWidth: 128, maxHeight: 128, maxBytes: 30_000 };
	expect((await resizeToFit(source, limits))!.mimeType).toBe("image/jpeg");
	const icon = (await resizeToFit(source, { ...limits, pngOnly: true }))!;
	expect(icon.mimeType).toBe("image/png");
	expect(icon.data.length).toBeLessThan(30_000);
});
