import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { openDb } from "../src/db.ts";
import { DelegateGraph } from "../src/delegate-graph.ts";
import { SessionStore } from "../src/store.ts";

const call = (role: string) => ({ role: "assistant", content: [{ type: "toolCall", id: "a", name: "delegate", arguments: { role } }] } as unknown as AgentMessage);
const result = { role: "toolResult", toolName: "delegate", toolCallId: "a", details: { model: "echo/test" }, content: [] } as unknown as AgentMessage;

test("idle graph polls read no history, while role files, live state and committed graph writes remain visible", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "delegate-graph-"));
	const db = openDb(join(cwd, "test.db")), store = new SessionStore(db), graph = new DelegateGraph();
	let live = true;
	const read = (since?: string) => graph.read(store.delegateCalls(), cwd, [], "defined", () => live,
		async (provider, model) => ({ provider, model }), since);
	try {
		store.create({ id: "s", name: "s", title: "s", purpose: "", cwd, provider: "echo", model: "local", thinkingLevel: "medium", systemPrompt: "", tools: [], parentId: null, closed: false, createdAt: 1, updatedAt: 1 });
		store.appendMessage("s", 0, call("unit"));
		expect((await read()).runs[0]?.running).toBe(true);
		live = false;
		expect((await read()).runs[0]?.running).toBe(false);
		store.appendMessage("s", 1, result);
		const first = await read();
		expect(first.revision).toBeTruthy();
		expect(first.runs[0]).toMatchObject({ model: "echo/test", free: true });
		const cached = store.delegateCalls();
		store.appendMessage("s", 2, { role: "user", content: "hello", timestamp: 1 });
		expect(store.delegateCalls()).toBe(cached);
		expect(await read(first.revision)).toEqual({ runs: [], revision: first.revision });
		expect((await read()).runs).toEqual(first.runs);
		const roles = join(cwd, ".agents", "subagents");
		mkdirSync(roles, { recursive: true });
		writeFileSync(join(roles, "unit.md"), "---\ndescription: unit\n---\nAnswer briefly.");
		expect((await read(first.revision)).runs[0]?.free).toBe(false);
		expect(() => db.transaction(() => {
			store.replaceMessage("s", 0, call("reverted"));
			expect(store.delegateCalls()[0]?.role).toBe("reverted");
			throw Error("rollback");
		})()).toThrow("rollback");
		expect(store.delegateCalls()).toBe(cached);
		store.replaceMessage("s", 0, call("new"));
		expect(store.delegateCalls()[0]?.role).toBe("new");
		store.update("s", { closed: true });
		expect(store.delegateCalls()).toHaveLength(0);
		store.update("s", { closed: false });
		expect(store.delegateCalls()).toHaveLength(1);
		const other = openDb(join(cwd, "test.db"));
		try { other.query("UPDATE sessions SET model = 'remote' WHERE id = 's'").run(); } finally { other.close(); }
		expect(store.delegateCalls()[0]?.sessionModel).toBe("remote");
		store.truncateFrom("s", 1);
		expect(store.delegateCalls()[0]?.doneAt).toBeNull();
		store.delete("s");
		expect(store.delegateCalls()).toHaveLength(0);
	} finally { db.close(); rmSync(cwd, { recursive: true, force: true }); }
});
