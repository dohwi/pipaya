import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { openDb } from "../src/db.ts";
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
	// A pre-existing server keeps its original ID and icon across startup and edits.
	const db = openDb(join(root, "test.db"));
	db.query("INSERT INTO settings (key, data) VALUES ('mcp_servers', ?)").run(JSON.stringify([{ name: "my_search", enabled: false, transport: "http", url: "https://example.org" }]));
	db.close();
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
		const server = await app.server.inject({ method: "GET", url: "/tool-icons?scope=server", headers });
		expect(server.json().keys["skill:sample"]).toBeUndefined();
		expect(server.json().keys["mcp:my_search"]).toBeNumber();
		expect(updated("role:review")).toBe(png);
		expect(updated("role:project/review")).toBe(png);
		expect((await get(home))("role:review")).toBeUndefined();
	} finally {
		await app.close();
		rmSync(root, { recursive: true, force: true });
	}
});
