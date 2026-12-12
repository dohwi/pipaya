import { expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { buildApp } from "../src/app.ts";
import { openDb } from "../src/db.ts";
import { SessionStore } from "../src/store.ts";
import { echoProviderBody, ECHO_MODEL } from "./support/openai-upstream.ts";

test("detail metrics skip unchanged history scans, but never reuse live, stale or rolled-back metrics", async () => {
	const tmp = resolve(import.meta.dir, "../../tmp");
	mkdirSync(tmp, { recursive: true });
	const root = mkdtempSync(join(tmp, "detail-test-"));
	const cfg = { host: "127.0.0.1", port: 0, dataDir: root, workspaceRoot: root, dbPath: join(root, "test.db"), token: "test-only", logLevel: "silent" };
	const app = await buildApp(cfg, { home: root, builtinSkills: false, extensionDirs: [] });
	const headers = { authorization: `Bearer ${cfg.token}` };
	const sessions = app.sessions;
	const store = sessions["store"];
	const db = openDb(cfg.dbPath);
	const other = new SessionStore(db);
	const projection = spyOn(store, "messages");
	const usage = spyOn(store, "usage");
	try {
		const setup = await app.server.inject({ method: "PUT", url: "/configuration/providers/echo", headers, payload: echoProviderBody("http://127.0.0.1:1/v1") });
		expect(setup.statusCode).toBe(200);
		const id = "test", record = { id, name: id, title: id, cwd: root, purpose: "", provider: "echo", model: ECHO_MODEL.id, thinkingLevel: "medium" as const, systemPrompt: "", tools: [], parentId: null, closed: false, createdAt: 1, updatedAt: 1 };
		store.create(record);
		const get = async () => {
			const r = await app.server.inject({ method: "GET", url: `/sessions/${id}`, headers });
			expect(r.statusCode).toBe(200);
			return r.json();
		};
		const user = (content: string) => ({ role: "user" as const, content, timestamp: 1 });
		expect((await get()).context.tokens).toBe(0);
		const scans = [projection.mock.calls.length, usage.mock.calls.length];
		expect((await get()).context.tokens).toBe(0);
		expect([projection.mock.calls.length, usage.mock.calls.length]).toEqual(scans);
		store.appendMessage(id, 0, user("1234"));
		expect((await get()).context.tokens).toBe(1);
		other.replaceMessage(id, 0, user("12345")); // same seq, different connection
		expect((await get()).context.tokens).toBe(2);
		expect(() => store.database.transaction(() => {
			store.deleteLastMessage(id);
			expect(sessions.detailMetrics(record).context?.tokens).toBe(0);
			throw Error("rollback");
		})()).toThrow("rollback");
		expect((await get()).context.tokens).toBe(2);
		store.addCompaction(id, { uptoSeq: 0, summary: "replaced", tokensBefore: 2, usage: { totalTokens: 7 } });
		const compacted = await get();
		expect(compacted.context.tokens).toBeNull();
		expect(compacted.usage.totalTokens).toBe(7);
		store.truncateFrom(id, 0);
		const rewound = await get();
		expect(rewound.context.tokens).toBe(0);
		expect(rewound.usage.totalTokens).toBe(0);
		const live = sessions["ensureLive"](record);
		const system = live.agent.state.messages.filter(m => m.role === "system");
		const base = sessions.contextUsage(id)!.tokens!;
		expect(base).toBeGreaterThan(0);
		live.agent.state.messages = [...system, user("12345")];
		expect((await get()).context.tokens).toBe(base + 2);
		live.agent.state.messages = system;
		expect((await get()).context.tokens).toBe(base);
		sessions["dispose"](id);
		expect((await get()).context.tokens).toBe(0);
		// No valid anchor in the newest 16: recover the earlier anchor plus all trailing estimates.
		const assistant = { role: "assistant" as const, content: [], api: "openai-completions" as const, model: record.model, provider: record.provider,
			usage: { input: 9, output: 1, totalTokens: 0, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			timestamp: 10, stopReason: "stop" as const };
		store.appendMessage(id, 0, assistant);
		for (let seq = 1; seq <= 18; seq++) store.appendMessage(id, seq, user("x"));
		store.appendMessage(id, 19, { ...assistant, stopReason: "aborted" });
		expect((await get()).context.tokens).toBe(28);
		store.addCompaction(id, { uptoSeq: 0, summary: "hidden", tokensBefore: 28, usage: null });
		expect((await get()).context.tokens).toBeNull();
		store.appendMessage(id, 20, { ...assistant, timestamp: Date.now() + 1 });
		const before = projection.mock.calls.length;
		expect((await get()).context.tokens).toBe(10);
		expect(projection.mock.calls.slice(before)).toEqual([[id, expect.objectContaining({ after: 0, tail: 16 })]]);
		// A model disappearing must omit context; its window is not part of cached history.
		expect(sessions.detailMetrics({ ...record, model: "unknown" }).context).toBeUndefined();
		expect(sessions.detailMetrics(record).context?.contextWindow).toBe(ECHO_MODEL.contextWindow);
		// Fill the cache without intervening writes, then confirm its FIFO bound by counting cold reads.
		const ids = Array.from({ length: 129 }, (_, i) => `other${i}`);
		for (const key of ids) store.create({ ...record, id: key, name: key });
		for (const key of ids) sessions.detailMetrics(store.get(key)!);
		const count = usage.mock.calls.length;
		sessions.detailMetrics(store.get(ids[1]!)!);
		expect(usage.mock.calls.length).toBe(count);
		sessions.detailMetrics(store.get(ids[0]!)!);
		expect(usage.mock.calls.length).toBe(count + 1);
	} finally {
		projection.mockRestore(); usage.mockRestore();
		db.close(); await app.close(); rmSync(root, { recursive: true, force: true });
	}
});
