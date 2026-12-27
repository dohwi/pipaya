import { describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { contextTokens } from "../src/compaction.ts";
import { buildApp } from "../src/app.ts";
import type { Config } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { FileIndexCache, rank, type Indexed } from "../src/routes/fs-routes.ts";
import { HISTORY_KEEP_MS, PRUNE_INTERVAL_MS, Scheduler, type SchedulerHost, type Timers } from "../src/scheduler.ts";
import { SessionStore, type SessionRecord } from "../src/store.ts";

const makeSession = (id: string, cwd = "/tmp/work", now = 1000): SessionRecord => ({
	id,
	title: "t",
	name: id,
	purpose: "",
	cwd,
	provider: "p",
	model: "m",
	thinkingLevel: "medium",
	systemPrompt: "",
	tools: [],
	parentId: null,
	closed: false,
	createdAt: now,
	updatedAt: now,
});

describe("SQLite hot-path indexes & query plans", () => {
	test("EXPLAIN QUERY PLAN uses the new indexes for events prune, usage, workdirs and extension_entries", () => {
		const db = openDb(":memory:");
		const plan = (sql: string) =>
			(db.query(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((r) => r.detail).join(" | ");

		expect(plan("DELETE FROM events WHERE ts < 100")).toContain("idx_events_ts");
		expect(plan("SELECT COUNT(*) FROM messages WHERE session_id = 's' AND role = 'toolResult'")).toContain("idx_messages_session_role_seq");
		expect(plan("SELECT cwd, COUNT(*) FROM sessions GROUP BY cwd")).toContain("idx_sessions_cwd");
		expect(plan("SELECT id FROM extension_entries WHERE session_id = 's' AND id > 0 ORDER BY id LIMIT 10")).toContain("idx_extension_entries_session_id");
	});
});

describe("SessionStore transactional writes & usage pre-filter", () => {
	test("appendMessage and replaceMessage update messages and session updated_at atomically", () => {
		const db = openDb(":memory:");
		const store = new SessionStore(db);
		store.create(makeSession("s1", "/work", 100));

		const msg1 = { role: "user", content: "hello", timestamp: 1 } as AgentMessage;
		store.appendMessage("s1", 0, msg1);
		const afterAppend = store.get("s1")!.updatedAt;
		expect(afterAppend).toBeGreaterThan(100);
		expect(store.messages("s1")).toHaveLength(1);

		// Duplicate (session_id, seq) fails inside the transaction and does not touch updated_at.
		db.query("UPDATE sessions SET updated_at = 200 WHERE id = 's1'").run();
		expect(() => store.appendMessage("s1", 0, msg1)).toThrow();
		expect(store.get("s1")!.updatedAt).toBe(200);

		const msg1Updated = { role: "user", content: "edited", timestamp: 2 } as AgentMessage;
		store.replaceMessage("s1", 0, msg1Updated);
		expect(store.get("s1")!.updatedAt).toBeGreaterThan(200);
		expect((store.messages("s1")[0]!.message as { content: string }).content).toBe("edited");
	});

	test("usage() sums assistant + delegate toolResult usage while skipping non-delegate toolResults", () => {
		const db = openDb(":memory:");
		const store = new SessionStore(db);
		store.create(makeSession("s1"));

		store.appendMessage("s1", 0, {
			role: "assistant",
			content: [{ type: "text", text: "ok" }],
			usage: { input: 100, output: 50, cacheRead: 10, cacheWrite: 5, totalTokens: 165, cost: { total: 0.01 } },
			timestamp: 1,
		} as unknown as AgentMessage);

		// Non-delegate toolResult that happens to carry a details.usage object must NOT be counted.
		store.appendMessage("s1", 1, {
			role: "toolResult",
			toolCallId: "t1",
			toolName: "bash",
			content: [{ type: "text", text: "done" }],
			details: { usage: { input: 999, output: 999, cacheRead: 0, cacheWrite: 0, totalTokens: 1998, cost: 9.99 } },
			isError: false,
			timestamp: 2,
		} as unknown as AgentMessage);

		// Delegate toolResult MUST be counted.
		store.appendMessage("s1", 2, {
			role: "toolResult",
			toolCallId: "t2",
			toolName: "delegate",
			content: [{ type: "text", text: "subagent answer" }],
			details: { usage: { input: 20, output: 10, cacheRead: 2, cacheWrite: 1, totalTokens: 33, cost: 0.002 } },
			isError: false,
			timestamp: 3,
		} as unknown as AgentMessage);

		const totals = store.usage("s1");
		expect(totals.turns).toBe(1);
		expect(totals.input).toBe(120);
		expect(totals.output).toBe(60);
		expect(totals.cacheRead).toBe(12);
		expect(totals.cacheWrite).toBe(6);
		expect(totals.totalTokens).toBe(198);
		expect(totals.cost).toBeCloseTo(0.012, 6);
	});

	test("ACP context gauges, including legacy records, are anchors but not billable tokens", () => {
		const db = openDb(":memory:"), store = new SessionStore(db);
		try {
			store.create(makeSession("cli"));
			const legacy = { role: "assistant", api: "acp", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 8000 }, content: [], timestamp: 1 } as unknown as AgentMessage;
			store.appendMessage("cli", 0, legacy);
			expect(contextTokens([legacy], 0)).toBe(8000);
			expect(store.usage("cli").totalTokens).toBe(0);
			const current = { ...legacy, usage: { totalTokens: 0 }, acpContextTokens: 9200 } as unknown as AgentMessage;
			store.appendMessage("cli", 1, current);
			expect(contextTokens([legacy, current], 0)).toBe(9200);
			expect(contextTokens([legacy, { ...current, acpContextTokens: 0 } as unknown as AgentMessage], 0)).toBe(0);
			expect(store.usage("cli").totalTokens).toBe(0);
			store.appendMessage("cli", 2, { role: "toolResult", toolName: "delegate", toolCallId: "d", details: { usage: { input: 20, output: 2, totalTokens: 22 } }, content: [], timestamp: 5, isError: false });
			expect(store.usage("cli").totalTokens).toBe(22);
		} finally { db.close(); }
	});

	test("replacing only a tool call's arguments keeps usage without rescanning the whole transcript", () => {
		const db = openDb(":memory:");
		const store = new SessionStore(db);
		try {
			store.create(makeSession("s1"));
			const assistant = (task: string) => ({
				role: "assistant",
				api: "acp",
				usage: { input: 100, output: 50, cacheRead: 10, cacheWrite: 5, totalTokens: 165, cost: { total: 0.01 } },
				content: [{ type: "text", text: "delegating" }, { type: "toolCall", id: "c1", name: "delegate", arguments: { role: "helper", task } }],
				timestamp: 2,
			} as unknown as AgentMessage);
			store.appendMessage("s1", 0, { role: "user", content: "go", timestamp: 1 } as AgentMessage);
			store.appendMessage("s1", 1, assistant("old task"));
			store.appendMessage("s1", 2, {
				role: "toolResult", toolName: "delegate", toolCallId: "c1",
				details: { usage: { input: 20, output: 10, totalTokens: 33, cost: 0.002 } }, content: [], isError: false, timestamp: 3,
			} as unknown as AgentMessage);
			const before = store.usage("s1"); // warm the committed prefix
			expect(before).toMatchObject({ turns: 1, totalTokens: 198 });

			const sum = spyOn(store as unknown as { sumUsage(id: string, after: number): unknown }, "sumUsage");
			try {
				// Same role, api and usage; only the tool call's arguments change, so nothing billable moved.
				store.replaceMessage("s1", 1, assistant("new task"));
				expect(store.usage("s1")).toEqual(before);
				expect(store.messages("s1")[1]!.message).toEqual(assistant("new task"));
				// A full rescan starts at -1; only the (empty) suffix may be read.
				expect(sum.mock.calls.filter(([, after]) => after === -1)).toHaveLength(0);
			} finally { sum.mockRestore(); }
		} finally { db.close(); }
	});

	test("api, usage and delegate result edits plus an outer rollback all match a full recomputation", () => {
		const db = openDb(":memory:");
		const store = new SessionStore(db);
		try {
			store.create(makeSession("s1"));
			// A fresh store has no cached prefix: its usage() is the full recomputation to compare against.
			const full = () => new SessionStore(db).usage("s1");
			const legacy = { role: "assistant", api: "acp", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 8000 }, content: [], timestamp: 1 } as unknown as AgentMessage;
			const billable = (n: number) => ({ role: "assistant", api: "acp", usage: { input: n, output: n, totalTokens: 2 * n, cost: { total: n / 100 } }, content: [], timestamp: 2 } as unknown as AgentMessage);
			const result = (n: number) => ({ role: "toolResult", toolName: "delegate", toolCallId: "c1", details: { usage: { input: n, output: n, totalTokens: 2 * n, cost: { total: n / 100 } } }, content: [], isError: false, timestamp: 3 } as unknown as AgentMessage);
			store.appendMessage("s1", 0, legacy);
			store.appendMessage("s1", 1, billable(10));
			store.appendMessage("s1", 2, result(5));
			expect(store.usage("s1").totalTokens).toBe(30); // the legacy acp gauge is an anchor, not a cost; this also warms the prefix

			// Same message, billable now: the api change alone must re-add its 8000 tokens.
			store.replaceMessage("s1", 0, { ...legacy, api: "openai-completions" } as unknown as AgentMessage);
			expect(store.usage("s1")).toEqual(full());
			expect(store.usage("s1").totalTokens).toBe(8030);

			store.replaceMessage("s1", 1, billable(40));
			expect(store.usage("s1")).toEqual(full());
			expect(store.usage("s1")).toMatchObject({ input: 45, output: 45, totalTokens: 8090, turns: 2 });

			store.replaceMessage("s1", 2, result(50));
			expect(store.usage("s1")).toEqual(full());
			expect(store.usage("s1")).toMatchObject({ input: 90, output: 90, totalTokens: 8180, turns: 2 });

			// An outer rollback must not leave the in-transaction snapshot behind.
			expect(() => db.transaction(() => {
				store.replaceMessage("s1", 1, billable(1000));
				store.appendMessage("s1", 3, billable(1));
				expect(store.usage("s1")).toMatchObject({ turns: 3, totalTokens: 10102 }); // uncommitted, so a full sum: 8000 + 2000 + 100 + 2
				throw Error("rollback");
			})()).toThrow("rollback");
			expect(store.usage("s1")).toEqual(full());
			expect(store.usage("s1").totalTokens).toBe(8180);
		} finally { db.close(); }
	});

	test("usage reuses only an intact committed prefix, even with sparse seqs, retries, forks and rollback", () => {
		const db = openDb(":memory:");
		const store = new SessionStore(db);
		const id = "source";
		const assistant = (n: number) => ({ role: "assistant", content: [], usage: { input: n, totalTokens: n, cost: { total: n / 10 } } } as unknown as AgentMessage);
		store.create(makeSession(id));
		store.create(makeSession("fork"));
		store.appendMessage(id, 0, assistant(1));
		store.usage(id).totalTokens = 999;
		store.appendMessage(id, 4, assistant(2));
		expect(store.usage(id)).toMatchObject({ turns: 2, totalTokens: 3 });
		store.appendMessage(id, 2, assistant(10));
		expect(store.usage(id).totalTokens).toBe(13);
		store.replaceMessage(id, 0, assistant(5));
		store.appendMessage(id, 5, { role: "toolResult", toolName: "delegate", toolCallId: "a", details: { usage: { totalTokens: 7 } }, content: [], timestamp: 1, isError: false });
		expect(store.usage(id).totalTokens).toBe(24);
		store.addCompaction(id, { uptoSeq: 2, summary: "summary", usage: { totalTokens: 3 }, tokensBefore: 15 });
		expect(store.usage(id).totalTokens).toBe(27);
		store.deleteLastMessage(id);
		store.appendMessage(id, 5, assistant(1));
		expect(store.usage(id).totalTokens).toBe(21);
		expect(() => db.transaction(() => {
			store.appendMessage(id, 6, assistant(99));
			expect(store.usage(id).totalTokens).toBe(120);
			throw Error("rollback");
		})()).toThrow("rollback");
		expect(store.usage(id).totalTokens).toBe(21);
		expect(store.usage("fork").turns).toBe(0);
		store.copyMessages(id, "fork", 2);
		expect(store.usage("fork").totalTokens).toBe(18);
		store.truncateFrom(id, 2);
		expect(store.usage(id)).toMatchObject({ turns: 1, totalTokens: 5, cost: 0.5 });
		store.delete(id);
		store.create(makeSession(id));
		store.appendMessage(id, 0, assistant(6));
		expect(store.usage(id).totalTokens).toBe(6);
		db.close();
	});
});

describe("Scheduler.list() throttled pruning", () => {
	test("list() avoids write-lock prune inside the throttle window while still hiding expired history", async () => {
		const db = openDb(":memory:");
		const store = new SessionStore(db);
		store.create(makeSession("s1"));

		let now = 1_700_000_000_000;
		const host: SchedulerHost = {
			session: (id) => (id === "s1" ? { closed: false } : undefined),
			isRunning: () => false,
			send: async () => {},
		};
		const timers: Timers = { set: () => 1, clear: () => {} };
		const scheduler = new Scheduler(db, host, { now: () => now, timers });
		scheduler.start();

		const task = scheduler.create({ sessionId: "s1", prompt: "once", kind: "once", runAt: now + 60_000 });
		now += 60_000;
		await scheduler.tick();
		expect(scheduler.get(task.id).lastStatus).toBe("ok");

		// Jump to exactly HISTORY_KEEP_MS: triggers one throttled prune, task still kept.
		now += HISTORY_KEEP_MS;
		expect(scheduler.list().map((t) => t.id)).toContain(task.id);

		// 1ms later (well inside PRUNE_INTERVAL_MS): list() hides the expired row without physically deleting it yet.
		now += 1;
		expect(scheduler.list().map((t) => t.id)).toEqual([]);
		expect(scheduler.find(task.id)).toBeDefined();

		// Once PRUNE_INTERVAL_MS passes, list() runs prune() and deletes the row from SQLite.
		now += PRUNE_INTERVAL_MS;
		expect(scheduler.list().map((t) => t.id)).toEqual([]);
		expect(scheduler.find(task.id)).toBeUndefined();
		scheduler.stop();
	});
});

describe("fs-routes ranking & FileIndexCache", () => {
	const item = (path: string, dir: boolean): Indexed => {
		const lower = path.toLowerCase();
		const trimmed = dir ? lower.slice(0, -1) : lower;
		const slash = trimmed.lastIndexOf("/");
		return {
			path,
			dir,
			lower,
			name: slash === -1 ? trimmed : trimmed.slice(slash + 1),
			depth: lower.split("/").length,
		};
	};

	test("rank() uses precomputed name and depth accurately across all match tiers", () => {
		const rootFile = item("README.md", false);
		const rootDir = item("src/", true);
		const nestedFile = item("src/components/Composer.svelte", false);

		// Empty query: shallow first
		expect(rank(rootFile, "")).toBe(0);
		expect(rank(rootDir, "")).toBe(0.5);
		expect(rank(nestedFile, "")).toBe(2);

		// Query match tiers
		expect(rank(rootDir, "src")).toBe(0); // exact match (with trailing /)
		expect(rank(nestedFile, "src/comp")).toBe(1); // path prefix
		expect(rank(nestedFile, "composer")).toBe(2); // basename prefix
		expect(rank(nestedFile, "poser")).toBe(3); // basename substring
		expect(rank(nestedFile, "ents/comp")).toBe(4); // path substring
		expect(rank(nestedFile, "cmps")).toBe(5); // subsequence
		expect(rank(nestedFile, "zzzz")).toBe(99); // no match
	});

	test("FileIndexCache evicts expired entries before LRU and preserves recently accessed active roots", async () => {
		let now = 1000;
		const cache = new FileIndexCache<string[]>(5000, 3, () => now);
		const p = (v: string) => Promise.resolve([v]);

		const pa = cache.set("/a", p("a"));
		await pa;
		now = 2000;
		const pb = cache.set("/b", p("b"));
		await pb;
		now = 3000;
		const pc = cache.set("/c", p("c"));
		await pc;

		// Access /a to refresh its LRU position; now /b is least recently used.
		now = 3500;
		expect(cache.get("/a")).toBe(pa);

		// Inserting /d evicts /b (LRU), keeping /a and /c (no stampede clear).
		const pd = cache.set("/d", p("d"));
		await pd;
		expect(cache.size).toBe(3);
		expect(cache.has("/b")).toBe(false);
		expect(cache.has("/a")).toBe(true);
		expect(cache.has("/c")).toBe(true);
		expect(cache.has("/d")).toBe(true);

		// Advance time so /a (at=1000) expires while /c (at=3000) and /d (at=3500) are still fresh.
		now = 6500;
		const pe = cache.set("/e", p("e"));
		await pe;
		expect(cache.size).toBe(3);
		expect(cache.has("/a")).toBe(false);
		expect(cache.has("/c")).toBe(true);
		expect(cache.has("/d")).toBe(true);
		expect(cache.has("/e")).toBe(true);
	});

	test("GET /fs/dirs lists subdirectories asynchronously, follows dir symlinks, and skips broken symlinks", async () => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), "pipaya-fs-dirs-")));
		const target = join(dir, "real-target");
		const root = join(dir, "browse");
		mkdirSync(target, { recursive: true });
		mkdirSync(join(root, "alpha"), { recursive: true });
		mkdirSync(join(root, ".hidden"), { recursive: true });
		writeFileSync(join(root, "plain.txt"), "hi");
		symlinkSync(target, join(root, "link-dir"));
		symlinkSync(join(dir, "does-not-exist"), join(root, "broken-link"));

		const token = "fs-dirs-async-test-token-0123456789";
		const app = await buildApp({ host: "0.0.0.0", port: 0, dataDir: dir, dbPath: join(dir, "db.sqlite"), token, workspaceRoot: dir, logLevel: "silent" });
		try {
			const res = await app.server.inject({ method: "GET", url: `/fs/dirs?path=${encodeURIComponent(root)}`, headers: { authorization: `Bearer ${token}` } });
			expect(res.statusCode).toBe(200);
			const body = res.json() as { entries: { name: string }[]; truncated: boolean };
			expect(body.entries.map((e) => e.name)).toEqual(["alpha", "link-dir"]);
			expect(body.truncated).toBe(false);

			const withHidden = await app.server.inject({ method: "GET", url: `/fs/dirs?path=${encodeURIComponent(root)}&hidden=true`, headers: { authorization: `Bearer ${token}` } });
			expect((withHidden.json() as { entries: { name: string }[] }).entries.map((e) => e.name)).toEqual([".hidden", "alpha", "link-dir"]);
		} finally {
			await app.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("WebSocket replay buffer cap & multi-client broadcast", () => {
	test("closes a replaying socket with 1013 when live events overflow maxReplayBuffer and releases its subscription", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pipaya-ws-buf-"));
		const token = "ws-buf-test-token-0123456789abcdef";
		const cfg: Config = { host: "127.0.0.1", port: 0, dataDir: dir, dbPath: join(dir, "db.sqlite"), token, workspaceRoot: dir, logLevel: "silent" };
		const app = await buildApp(cfg, { websocket: { maxReplayBuffer: 3 } });
		try {
			const addr = await app.server.listen({ host: "0.0.0.0", port: 0 });
			const port = Number(new URL(addr).port);
			// Seed >500 events so async replay yields on setImmediate while replaying = true.
			const first = app.bus.publish(null, "ping", { n: 0 }).id;
			for (let i = 1; i <= 600; i++) app.bus.publish(null, "ping", { n: i });

			const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`);
			await new Promise((r, j) => ((ws.onopen = r), (ws.onerror = j)));
			const closePromise = new Promise<{ code: number; reason: string }>((resolve) => {
				ws.addEventListener("close", (e) => resolve({ code: e.code, reason: e.reason }), { once: true });
			});

			const beforeSubs = app.bus.subscriberCount;
			// Burst live events right after the socket subscribes: the microtask runs once the first replay batch has been
			// sent and replay is waiting on setImmediate, so the burst always lands while replaying. (Polling for the
			// subscription instead let the replay finish first on a slow runner, and then nothing overflowed.)
			const subscribe = app.bus.subscribe.bind(app.bus);
			app.bus.subscribe = ((...args: Parameters<typeof subscribe>) => {
				const off = subscribe(...args);
				app.bus.subscribe = subscribe;
				queueMicrotask(() => {
					for (let i = 0; i < 10; i++) app.bus.publish(null, "ping", { live: i }, { ephemeral: true });
				});
				return off;
			}) as typeof subscribe;
			ws.send(JSON.stringify({ id: 1, op: "subscribe", after: first - 1 }));

			const closed = await closePromise;
			expect(closed.code).toBe(1013);
			expect(closed.reason).toBe("replay buffer overflow");
			for (let i = 0; i < 50 && app.bus.subscriberCount !== beforeSubs; i++) await Bun.sleep(10);
			expect(app.bus.subscriberCount).toBe(beforeSubs);
		} finally {
			await app.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
