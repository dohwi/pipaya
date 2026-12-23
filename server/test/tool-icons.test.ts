import { expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildApp } from "../src/app.ts";
import { EXTENSION_CALLER_HEADER } from "../src/auth-policy.ts";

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
