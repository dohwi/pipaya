import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpAgent } from "../src/acp/agent.ts";
import { openDb } from "../src/db.ts";
import { SessionStore } from "../src/store.ts";

const sessionId = "chat";
async function withAgent(path: string, run: (agent: AcpAgent, store: SessionStore, db: ReturnType<typeof openDb>) => Promise<void>) {
	const db = openDb(path);
	const agent = new AcpAgent({
		sessionId, cwd: import.meta.dir, kind: "agy",
		launch: { command: process.execPath, args: [join(import.meta.dir, "fixtures/fake-acp-agent.ts")], env: {} },
		model: { api: "acp", provider: "acp-agy", id: "agy1", name: "AGY 1", baseUrl: "", reasoning: false, input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, maxTokens: 1000, contextWindow: 2000 },
		messages: [], mcpServers: [], askPermission: async () => null,
	});
	try {
		await run(agent, new SessionStore(db), db);
	} finally {
		db.close();
		await agent.dispose();
	}
}

for (const policy of ["ask", "deny", "once"] as const) {
	const expected = policy === "once" ? "ask" : policy;
	test(`CLI ${policy} restores as explicit ${expected} after reopening SQLite`, async () => {
		const dir = mkdtempSync(join(tmpdir(), "pipaya-cli-restriction-"));
		const path = join(dir, "sessions.db");
		try {
			await withAgent(path, async (agent, store) => {
				await agent.prompt("say hello");
				agent.setCliApproval(policy, value => store.setCliRestriction(sessionId, value));
				expect(agent.cliApproval).toBe(policy);
				expect(agent.explicitAsk).toBe(policy === "ask");
			});

			await withAgent(path, async (restored, store, db) => {
				const restriction = store.cliRestriction(sessionId);
				expect(restriction).toBe(expected);
				// The reader fails closed to Deny for unknown values; verify the stored value too.
				expect(db.query("SELECT data FROM settings WHERE key = ?").get(`cli_restriction:${sessionId}`))
					.toEqual({ data: JSON.stringify(expected) });
				if (restriction) restored.restoreCliRestriction(restriction);
				await restored.prompt("say hello");
				expect(restored.cliApproval).toBe(expected);
				expect(restored.explicitAsk).toBe(expected === "ask");
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
}

for (const policy of ["ask", "deny"] as const) {
	test(`a failed CLI grant leaves ${policy} intact in memory and SQLite`, async () => {
		await withAgent(":memory:", async (agent, store, db) => {
			await agent.prompt("say hello");
			const persist = (value: "ask" | "deny") => store.setCliRestriction(sessionId, value);
			agent.setCliApproval(policy, persist);
			db.exec("PRAGMA query_only = ON");
			expect(() => agent.setCliApproval("once", persist)).toThrow(/readonly/i);
			expect(agent.cliApproval).toBe(policy);
			expect(agent.explicitAsk).toBe(policy === "ask");
			expect(store.cliRestriction(sessionId)).toBe(policy);
		});
	});
}
