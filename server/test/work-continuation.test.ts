import { expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { buildApp } from "../src/app.ts";
import { interruptedAssistantMessage } from "../src/session-helpers.ts";
import { echoProviderBody, ECHO_MODEL, startEchoUpstream } from "./support/openai-upstream.ts";

test("work status resumes only the displayed failure, including read chats and CLI quota stops", async () => {
	const tmp = resolve(import.meta.dir, "../../tmp");
	mkdirSync(tmp, { recursive: true });
	const root = mkdtempSync(join(tmp, "continue-"));
	const cfg = { host: "127.0.0.1", port: 0, dataDir: root, workspaceRoot: root, dbPath: join(root, "test.db"), token: "test-only", logLevel: "silent" };
	const app = await buildApp(cfg, { home: root, builtinSkills: false, extensionDirs: [] });
	const upstream = startEchoUpstream();
	const headers = { authorization: `Bearer ${cfg.token}` };
	const store = app.sessions["store"];
	try {
		const setup = await app.server.inject({ method: "PUT", url: "/configuration/providers/echo", headers, payload: echoProviderBody(upstream.baseUrl) });
		expect(setup.statusCode).toBe(200);
		for (const id of ["limit", "transient", "auth", "exhausted", "paused", "closed", "scheduled", "peer", "cli", "waiting"]) {
			const cli = id === "cli" || id === "waiting";
			const record = { id, name: id, title: id, cwd: root, purpose: "", provider: cli ? "acp-codex" : "echo", model: cli ? "test" : ECHO_MODEL.id,
				thinkingLevel: "medium" as const, systemPrompt: "", tools: [], parentId: null, closed: id === "closed", scheduled: id === "scheduled", createdAt: 1, updatedAt: 1 };
			store.create(record);
			if (id === "closed") store.update(id, { closed: true });
			store.appendMessage(id, 0, { role: "user", content: "hello", timestamp: 1 });
			const error = cli ? "plan exhausted" : id === "auth" ? "401 invalid api key" : id === "transient" ? "503 Service Unavailable" : "429 rate limit";
			const reply = interruptedAssistantMessage(record, error);
			if (cli) Object.assign(reply, { pipayaLimit: { ranTools: true, resetsAt: Date.now() + (id === "waiting" ? 60000 : -1) } });
			store.appendMessage(id, 1, reply);
			app.bus.publish(id, "run_finished", { status: id === "paused" ? "aborted" : "error", origin: id === "peer" ? "peer" : "user", error });
		}
		const list = await app.server.inject({ method: "GET", url: "/continuations", headers });
		expect(list.statusCode).toBe(200);
		const rows: { id: string; revision: number; reason: string }[] = list.json();
		expect(Object.fromEntries(rows.map(r => [r.id, r.reason]))).toEqual({ limit: "limit", exhausted: "limit", transient: "transient", cli: "limit" });
		const resume = (id: string) => app.server.inject({ method: "POST", url: `/sessions/${id}/continue`, headers, payload: { revision: rows.find(r => r.id === id)!.revision } });
		const goals = app.sessions["goals"]!;
		goals.put("exhausted", { objective: "test", tokenBudget: 1 });
		goals.cancelPending("exhausted");
		goals["db"].query("UPDATE session_goals SET status = 'usage_limited', tokens_used = 1 WHERE session_id = 'exhausted'").run();
		expect((await resume("exhausted")).statusCode).toBe(409);
		expect(goals.get("exhausted")?.status).toBe("budget_limited");
		store.bumpHistoryRevision("transient");
		expect((await resume("transient")).statusCode).toBe(409);
		const send = spyOn(app.sessions, "send").mockResolvedValue({ accepted: "prompt" });
		try {
			expect((await resume("cli")).statusCode).toBe(202);
			expect(send.mock.calls[0]?.[1].text).toContain("do not repeat");
		} finally { send.mockRestore(); }
		expect((await resume("limit")).statusCode).toBe(202);
		expect((await resume("limit")).statusCode).toBe(409);
	} finally {
		await app.close(); upstream.stop(); rmSync(root, { recursive: true, force: true });
	}
});
