import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "../src/app.ts";

const invalid = ["", "A", "team_tools", "team.tools", "a b", " a", "a ", "a--b", "-a", "a-", "한글", "../x"];

test("ordinary create routes require exact catalog IDs; lists, edits and lookups retain legacy keys", async () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pipaya-catalog-")));
	const dir = join(root, ".agents", "subagents");
	mkdirSync(dir, { recursive: true });
	const legacy = join(dir, "QA_Review.v1.md");
	writeFileSync(legacy, "Original");
	const cfg = { host: "0.0.0.0", port: 0, dataDir: root, dbPath: join(root, "app.db"), token: "catalog-test", workspaceRoot: root, logLevel: "silent" } as const;
	const app = await buildApp(cfg, { strictResponses: true, home: root, builtinSkills: false, extensionDirs: [] });
	const request = (method: "POST" | "PUT" | "DELETE", url: string, payload?: object) => app.server.inject({
		method, url, payload, headers: { authorization: `Bearer ${cfg.token}` },
	});
	const role = { scope: "global", description: "QA 팀", tools: ["read"], maxTurns: 3, prompt: "Updated" };
	try {
		for (const [path, max, body, status] of [
			["/configuration/subagents", 40, role, 200],
			["/templates", 64, { scope: "global", body: "Prompt" }, 200],
			["/skills", 64, { description: "Test", manualOnly: true, body: "Test" }, 201],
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
