import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp, type App } from "../src/app.ts";
import type { Config } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { HttpError } from "../src/errors.ts";
import { CONTINUATION_PROMPT, GoalManager, type GoalHost, type GoalTimers } from "../src/goals.ts";
import { MAX_GOAL_CHECKPOINT, MAX_GOAL_OBJECTIVE } from "../src/shared/goals.ts";

const T0 = 1_700_000_000_000;

function fakeClock() {
	let now = T0;
	let seq = 0;
	const pending = new Map<number, { at: number; fn: () => void }>();
	const timers: GoalTimers = {
		set: (fn, ms) => {
			const id = ++seq;
			pending.set(id, { at: now + ms, fn });
			return id as unknown as ReturnType<typeof setTimeout>;
		},
		clear: (h) => {
			pending.delete(h as unknown as number);
		},
	};
	return {
		now: () => now,
		timers,
		pending,
		advance(ms: number) {
			const end = now + ms;
			for (;;) {
				const next = [...pending.entries()].filter(([, p]) => p.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
				if (!next) break;
				pending.delete(next[0]);
				now = Math.max(now, next[1].at);
				next[1].fn();
			}
			now = end;
		},
	};
}

function setup(opts: { sessions?: Record<string, { closed: boolean }>; running?: string[] } = {}) {
	const db = openDb(":memory:");
	const clock = fakeClock();
	const sessions: Record<string, { id: string; closed: boolean }> = {};
	for (const [id, v] of Object.entries(opts.sessions ?? { s1: { closed: false } })) {
		sessions[id] = { id, closed: v.closed };
		db.query(
			"INSERT INTO sessions (id, title, cwd, provider, model, thinking_level, system_prompt, tools, parent_id, created_at, updated_at, closed, purpose) VALUES (?, 't', '/', 'p', 'm', 'off', '', '[]', NULL, 1, 1, ?, '')",
		).run(id, v.closed ? 1 : 0);
	}
	const running = new Set(opts.running ?? []);
	const tokens = new Map<string, number>();
	const sent: { id: string; text: string; origin: string }[] = [];
	const steered: { id: string; text: string }[] = [];
	const changes: { sessionId: string; action: string }[] = [];
	const host: GoalHost = {
		session: (id) => sessions[id],
		isRunning: (id) => running.has(id),
		tokens: (id) => tokens.get(id) ?? 0,
		send: async (id, input) => {
			sent.push({ id, text: input.text, origin: input.origin });
		},
		steer: (id, text) => {
			if (!running.has(id)) return false;
			steered.push({ id, text });
			return true;
		},
	};
	const goals = new GoalManager(db, host, {
		now: clock.now,
		timers: clock.timers,
		continueDelayMs: 250,
		onChange: (c) => changes.push(c),
	});
	return { db, clock, sessions, running, tokens, sent, steered, changes, goals, host };
}

describe("GoalManager", () => {
	test("validates objective and tokenBudget, and rejects unknown sessions", () => {
		const { goals } = setup();
		expect(() => goals.put("missing", { objective: "do work" })).toThrow(HttpError);
		expect(() => goals.put("s1", { objective: "   " })).toThrow(HttpError);
		expect(() => goals.put("s1", { objective: "a".repeat(MAX_GOAL_OBJECTIVE + 1) })).toThrow(HttpError);
		expect(() => goals.put("s1", { objective: "ok", tokenBudget: 0 })).toThrow(HttpError);
		expect(() => goals.put("s1", { objective: "ok", tokenBudget: -10 })).toThrow(HttpError);
	});

	test("native and CLI goal notes preserve escaped scope, status rules and budget", () => {
		const { goals } = setup();
		goals.put("s1", { objective: "x <y> & z", tokenBudget: 5000 });
		for (const managesContext of [true, false]) {
			const note = goals.systemNote("s1", { managesContext })!;
			expect(note).toContain("<goal_objective>x &lt;y&gt; &amp; z</goal_objective>");
			expect(note).toContain("remaining: 5,000");
			expect(note).toContain("every requirement against direct evidence");
			expect(note).toContain("at least 3 consecutive goal turns without progress");
			expect(note).toContain("paused only on explicit user request");
			expect(note.includes("Context may compact")).toBe(!managesContext);
		}
	});

	test("putting an active goal schedules continuation when idle; editing preserves usage and replacing resets it", () => {
		const { goals, clock, tokens, sent, running } = setup();
		const created = goals.put("s1", { objective: "Ship tests", tokenBudget: null });
		expect(created.status).toBe("active");
		expect(created.tokenBudget).toBeNull();
		expect(created.tokensUsed).toBe(0);

		clock.advance(300);
		expect(sent).toEqual([{ id: "s1", text: CONTINUATION_PROMPT, origin: "goal" }]);

		// Simulate a run that consumes 12_000 tokens over 15s.
		running.add("s1");
		goals.onRunStarted("s1");
		tokens.set("s1", 12_000);
		clock.advance(15_000);
		goals.onMessageEnd("s1", { role: "assistant", hasToolCalls: true });
		running.delete("s1");
		goals.onRunFinished("s1", { status: "ok", origin: "goal" });

		const after = goals.get("s1")!;
		expect(after.tokensUsed).toBe(12_000);
		expect(after.timeUsedSeconds).toBe(15);

		// In-place edit keeps usage and goalId.
		const edited = goals.put("s1", { objective: "Ship unit + e2e tests", tokenBudget: 500_000 });
		expect(edited.goalId).toBe(created.goalId);
		expect(edited.tokensUsed).toBe(12_000);
		expect(edited.tokenBudget).toBe(500_000);

		// Replace starts fresh with a new goalId and zero usage.
		const replaced = goals.put("s1", { objective: "Fresh goal", replace: true });
		expect(replaced.goalId).not.toBe(created.goalId);
		expect(replaced.tokensUsed).toBe(0);
		expect(replaced.timeUsedSeconds).toBe(0);
	});

	test("token budget stops mid-turn, steers wrap-up once, blocks resume until raised, and revives when raised", () => {
		const { goals, clock, tokens, running, steered, sent } = setup();
		goals.put("s1", { objective: "Refactor", tokenBudget: 10_000 });
		goals.cancelPending("s1");

		running.add("s1");
		goals.onRunStarted("s1");
		tokens.set("s1", 10_500);
		clock.advance(5_000);
		goals.onMessageEnd("s1", { role: "assistant", hasToolCalls: true });

		expect(goals.get("s1")!.status).toBe("budget_limited");
		expect(steered).toHaveLength(1);
		expect(goals.systemNote("s1")).toContain("Budget Reached");

		// Second message in the same turn does not duplicate the steering warning.
		tokens.set("s1", 11_000);
		goals.onMessageEnd("s1", { role: "assistant", text: "wrapping up" });
		expect(steered).toHaveLength(1);

		running.delete("s1");
		goals.onRunFinished("s1", { status: "ok", origin: "goal" });
		clock.advance(1000);
		expect(sent).toHaveLength(0);

		// Trying to resume without raising budget stays budget_limited.
		expect(goals.patch("s1", { status: "active" }).status).toBe("budget_limited");

		// Raising budget above tokensUsed automatically revives to active and schedules continuation.
		const revived = goals.patch("s1", { tokenBudget: 50_000 });
		expect(revived.status).toBe("active");
		clock.advance(300);
		expect(sent).toHaveLength(1);
	});

	test("manual abort pauses; usage limit sets usage_limited; generic error sets blocked; 3 empty turns auto-block", () => {
		const { goals, running, clock, sent } = setup();
		goals.put("s1", { objective: "Work" });
		goals.cancelPending("s1");

		// Manual stop -> paused
		running.add("s1");
		goals.onRunStarted("s1");
		running.delete("s1");
		goals.onRunFinished("s1", { status: "aborted", cause: "user", origin: "goal" });
		expect(goals.get("s1")!.status).toBe("paused");

		// Resume, then hit provider 429 -> usage_limited
		goals.patch("s1", { status: "active" });
		goals.cancelPending("s1");
		running.add("s1");
		goals.onRunStarted("s1");
		running.delete("s1");
		goals.onRunFinished("s1", { status: "error", error: "HTTP 429 rate limit exceeded", origin: "goal" });
		expect(goals.get("s1")!.status).toBe("usage_limited");

		// Resume, then hit generic error -> blocked
		goals.patch("s1", { status: "active" });
		goals.cancelPending("s1");
		running.add("s1");
		goals.onRunStarted("s1");
		running.delete("s1");
		goals.onRunFinished("s1", { status: "error", error: "upstream connection reset", origin: "goal" });
		expect(goals.get("s1")!.status).toBe("blocked");

		// Resume, then 3 empty automatic continuations -> blocked
		goals.patch("s1", { status: "active" });
		goals.cancelPending("s1");
		for (let i = 0; i < 3; i++) {
			running.add("s1");
			goals.onRunStarted("s1");
			running.delete("s1");
			goals.onRunFinished("s1", { status: "ok", origin: "goal" });
			goals.cancelPending("s1");
		}
		expect(goals.get("s1")!.status).toBe("blocked");
		clock.advance(1000);
		expect(sent).toHaveLength(0);
	});

	test("agentCreate refuses while unfinished goal exists; agentUpdate marks complete and stops continuation", () => {
		const { goals, clock, sent } = setup();
		goals.agentCreate("s1", "First objective");
		expect(() => goals.agentCreate("s1", "Second objective")).toThrow();

		const done = goals.agentUpdate("s1", "complete");
		expect(done.status).toBe("complete");
		clock.advance(1000);
		expect(sent).toHaveLength(0);

		// Once complete, agentCreate may start a new goal.
		const next = goals.agentCreate("s1", "Second objective", 250_000);
		expect(next.status).toBe("active");
		expect(next.tokenBudget).toBe(250_000);
	});

	test("closing a session pauses its active goal and cancels pending continuation", () => {
		const { goals, clock, sent, sessions } = setup();
		goals.put("s1", { objective: "Background task" });
		sessions.s1!.closed = true;
		goals.onSessionClosed("s1");
		expect(goals.get("s1")!.status).toBe("paused");
		clock.advance(1000);
		expect(sent).toHaveLength(0);
	});

	test("recoverOnBoot pauses active goals left across restart while leaving other statuses intact", () => {
		const { goals, db, sessions } = setup();
		db.query("INSERT INTO sessions (id, title, cwd, provider, model, thinking_level, system_prompt, tools, parent_id, created_at, updated_at, closed, purpose) VALUES ('s2', 't2', '/', 'p', 'm', 'off', '', '[]', NULL, 1, 1, 0, '')").run();
		db.query("INSERT INTO sessions (id, title, cwd, provider, model, thinking_level, system_prompt, tools, parent_id, created_at, updated_at, closed, purpose) VALUES ('s3', 't3', '/', 'p', 'm', 'off', '', '[]', NULL, 1, 1, 0, '')").run();
		sessions.s2 = { id: "s2", closed: false };
		sessions.s3 = { id: "s3", closed: false };

		goals.put("s1", { objective: "Active goal" });
		goals.put("s2", { objective: "Complete goal" });
		goals.agentUpdate("s2", "complete");
		goals.put("s3", { objective: "Blocked goal" });
		goals.agentUpdate("s3", "blocked");
		goals.cancelPending("s1");

		const changed: string[] = [];
		const restarted = new GoalManager(
			db,
			{ session: (id) => sessions[id], isRunning: () => false, tokens: () => 0, send: async () => {}, steer: () => false },
			{ onChange: (c) => changed.push(`${c.sessionId}:${c.action}`) },
		);
		expect(restarted.recoverOnBoot()).toBe(1);
		expect(restarted.get("s1")!.status).toBe("paused");
		expect(restarted.get("s2")!.status).toBe("complete");
		expect(restarted.get("s3")!.status).toBe("blocked");
		expect(changed).toEqual(["s1:updated"]);
		expect(restarted.recoverOnBoot()).toBe(0);
	});

	test("checkpoint stores trimmed progress and nextStep, and rejects blank or overlong values", () => {
		const { goals } = setup();
		goals.put("s1", { objective: "Ship checkpoints" });
		goals.cancelPending("s1");

		goals.checkpoint("s1", "  read goals.ts  ", "  wire the route  ");
		expect(goals.get("s1")!).toMatchObject({ progress: "read goals.ts", nextStep: "wire the route" });

		expect(() => goals.checkpoint("s1", "   ", "next")).toThrow(HttpError);
		expect(() => goals.checkpoint("s1", "progress", "   ")).toThrow(HttpError);
		expect(() => goals.checkpoint("s1", "a".repeat(MAX_GOAL_CHECKPOINT + 1), "next")).toThrow(HttpError);
		expect(() => goals.checkpoint("s1", "progress", "b".repeat(MAX_GOAL_CHECKPOINT + 1))).toThrow(HttpError);
		// A rejected checkpoint leaves the stored one untouched.
		expect(goals.get("s1")!).toMatchObject({ progress: "read goals.ts", nextStep: "wire the route" });

		// Exactly the maximum is accepted (the limit is counted after trimming).
		goals.checkpoint("s1", ` ${"a".repeat(MAX_GOAL_CHECKPOINT)} `, ` ${"b".repeat(MAX_GOAL_CHECKPOINT)} `);
		expect(goals.get("s1")!).toMatchObject({
			progress: "a".repeat(MAX_GOAL_CHECKPOINT),
			nextStep: "b".repeat(MAX_GOAL_CHECKPOINT),
		});
	});

	test("systemNote escapes checkpoint progress and nextStep for CLI and native runs", () => {
		const { goals } = setup();
		goals.put("s1", { objective: "Escape notes" });
		goals.cancelPending("s1");
		goals.checkpoint("s1", "moved <parser> & tests", "next: <review> & merge");
		for (const managesContext of [true, false]) {
			const note = goals.systemNote("s1", { managesContext })!;
			expect(note).toContain("moved &lt;parser&gt; &amp; tests");
			expect(note).toContain("next: &lt;review&gt; &amp; merge");
			expect(note).not.toContain("moved <parser> & tests");
			expect(note).not.toContain("next: <review> & merge");
		}
	});

	test("checkpoints survive pause, resume, recoverOnBoot and budget-only edits", () => {
		const { goals, db, sessions, clock } = setup();
		goals.put("s1", { objective: "Keep notes", tokenBudget: 10_000 });
		goals.cancelPending("s1");
		goals.checkpoint("s1", "wrote parser", "wire routes");

		goals.patch("s1", { status: "paused" });
		expect(goals.get("s1")!).toMatchObject({ status: "paused", progress: "wrote parser", nextStep: "wire routes" });

		goals.patch("s1", { status: "active" });
		goals.patch("s1", { tokenBudget: 20_000 });
		goals.cancelPending("s1");
		expect(goals.get("s1")!).toMatchObject({ tokenBudget: 20_000, progress: "wrote parser", nextStep: "wire routes" });

		const restarted = new GoalManager(
			db,
			{ session: (id) => sessions[id], isRunning: () => false, tokens: () => 0, send: async () => {}, steer: () => false },
			{ now: clock.now, timers: clock.timers },
		);
		expect(restarted.recoverOnBoot()).toBe(1);
		expect(restarted.get("s1")!).toMatchObject({ status: "paused", progress: "wrote parser", nextStep: "wire routes" });
	});

	test("checkpoint is rejected while paused and accepted again after resume", () => {
		const { goals } = setup();
		goals.put("s1", { objective: "Paused goal" });
		goals.cancelPending("s1");
		goals.patch("s1", { status: "paused" });

		expect(() => goals.checkpoint("s1", "progress", "next")).toThrow(HttpError);
		expect(goals.get("s1")!.status).toBe("paused");
		expect(goals.get("s1")!.progress).toBeUndefined();
		expect(goals.get("s1")!.nextStep).toBeUndefined();

		goals.patch("s1", { status: "active" });
		goals.cancelPending("s1");
		goals.checkpoint("s1", "progress", "next");
		expect(goals.get("s1")!).toMatchObject({ status: "active", progress: "progress", nextStep: "next" });
	});

	test("editing the objective or replacing the goal clears the checkpoint", () => {
		const { goals } = setup();
		goals.put("s1", { objective: "First" });
		goals.cancelPending("s1");
		goals.checkpoint("s1", "half done", "finish it");

		const edited = goals.put("s1", { objective: "First, rescoped" });
		expect(edited.objective).toBe("First, rescoped");
		expect(goals.get("s1")!.progress).toBeUndefined();
		expect(goals.get("s1")!.nextStep).toBeUndefined();

		goals.cancelPending("s1");
		goals.checkpoint("s1", "half done", "finish it");
		const replaced = goals.put("s1", { objective: "Replacement", replace: true });
		expect(replaced.status).toBe("active");
		expect(goals.get("s1")!.progress).toBeUndefined();
		expect(goals.get("s1")!.nextStep).toBeUndefined();
	});

	test("a revised objective cannot be completed or checkpointed by the old run", () => {
		const { goals, running } = setup();
		goals.put("s1", { objective: "First" });
		running.add("s1");
		goals.onRunStarted("s1");
		goals.checkpoint("s1", "A", "B");
		expect(goals.patch("s1", { objective: "Second" }).progress).toBeUndefined();
		expect(() => goals.checkpoint("s1", "stale", "notes")).toThrow(HttpError);
		expect(() => goals.agentUpdate("s1", "complete")).toThrow(HttpError);
		goals.onRunFinished("s1", { status: "ok", origin: "goal" });
		goals.onRunStarted("s1");
		expect(goals.checkpoint("s1", "new", "next").progress).toBe("new");
	});

	for (const change of ["clear", "blocked"] as const) {
		test(`a ${change} goal cannot be overwritten by its old run after replacing the tracker`, () => {
			const { goals, running } = setup();
			goals.put("s1", { objective: "First" });
			running.add("s1");
			goals.onRunStarted("s1");
			if (change === "clear") {
				goals.clear("s1");
				goals.put("s1", { objective: "Second" });
			} else {
				goals.agentUpdate("s1", "blocked");
				goals.patch("s1", { objective: "Second", status: "active" });
			}
			expect(() => goals.checkpoint("s1", "old", "note")).toThrow(HttpError);
			expect(() => goals.agentUpdate("s1", "complete")).toThrow(HttpError);
			expect(goals.get("s1")).toMatchObject({ objective: "Second", status: "active" });
		});
	}

	for (const action of ["clear", "edit", "pause", "shutdown", "stop"] as const) {
		test(`a continuation waiting for compaction is invalidated by ${action}`, async () => {
			const { goals, clock, host } = setup();
			const pending: (() => void)[] = [];
			const accepted: string[] = [];
			host.send = async (id, input) => {
				await new Promise<void>(resolve => pending.push(resolve));
				input.onAccepted();
				accepted.push(id);
			};
			goals.put("s1", { objective: "First" });
			clock.advance(500);
			if (action === "clear") goals.clear("s1");
			if (action === "edit") goals.patch("s1", { objective: "Second" });
			if (action === "pause") goals.patch("s1", { status: "paused" });
			if (action === "shutdown") goals.stop();
			if (action === "stop") {
				expect(goals.stopPending("s1")).toBe(true);
				expect(goals.get("s1")?.status).toBe("paused");
			}
			clock.advance(500);
			pending.shift()!();
			await Promise.resolve();
			await Promise.resolve();
			expect(accepted).toEqual([]);
			if (action === "edit") {
				expect(goals.get("s1")?.status).toBe("active");
				pending.shift()!();
				await Promise.resolve();
				expect(accepted).toEqual(["s1"]);
			}
		});
	}

	test("clear prevents an old run recreating a goal until the next run", () => {
		const { goals, running } = setup();
		goals.put("s1", { objective: "First" });
		running.add("s1");
		goals.onRunStarted("s1");
		goals.clear("s1");
		expect(() => goals.agentCreate("s1", "Old")).toThrow(HttpError);
		expect(goals.get("s1")).toBeNull();
		goals.onRunFinished("s1", { status: "ok", origin: "user" });
		goals.onRunStarted("s1");
		goals.agentCreate("s1", "New");
		expect(goals.checkpoint("s1", "first", "second").progress).toBe("first");
	});

	for (const mode of ["complete", "edit", "replace"] as const) {
		test(`a stale run cannot charge, write to or block a user revision: ${mode}`, () => {
			const { goals, running, tokens, sent, clock } = setup();
			goals.put("s1", { objective: "First" });
			running.add("s1");
			goals.onRunStarted("s1");
			if (mode === "complete") goals.agentUpdate("s1", "complete");
			goals.put("s1", { objective: "Second", tokenBudget: 100, replace: mode === "replace" });
			expect(() => goals.agentUpdate("s1", "complete")).toThrow(HttpError);
			expect(() => goals.checkpoint("s1", "old", "old")).toThrow(HttpError);
			tokens.set("s1", 200);
			goals.onMessageEnd("s1", { role: "assistant", hasToolCalls: true });
			running.delete("s1");
			goals.onRunFinished("s1", mode === "edit" ? { status: "error", origin: "goal" } : { status: "aborted", cause: "limit", error: "cycle", origin: "goal" });
			expect(goals.get("s1")).toMatchObject({ status: "active", tokensUsed: 0 });
			clock.advance(500);
			expect(sent).toHaveLength(1);
		});
	}

	for (const reset of ["different", "user", "tool", "checkpoint"] as const) {
		test(`three identical automatic replies stop continuation; ${reset} resets the streak`, () => {
			const { goals, clock, running, sent } = setup();
			goals.put("s1", { objective: "Loop guard" });
			const run = (text: string, origin: "goal" | "user" = "goal", hasToolCalls = false) => {
				running.add("s1");
				goals.onRunStarted("s1");
				if (reset === "checkpoint") goals.checkpoint("s1", text, "Next");
				goals.onMessageEnd("s1", { role: "assistant", text, hasToolCalls });
				running.delete("s1");
				goals.onRunFinished("s1", { status: "ok", origin });
			};
			run("Same");
			run("Same");
			run(reset === "different" || reset === "checkpoint" ? "Different" : "Same", reset === "user" ? "user" : "goal", reset === "tool");
			if (reset === "checkpoint") run("Same"); // changed note, then three identical notes
			run("Same");
			run("Same");
			expect(goals.get("s1")!.status).toBe("active");
			run("Same");
			expect(goals.get("s1")).toMatchObject({ status: "blocked", stopReason: "repeated" });
			expect(clock.pending.size).toBe(0);
			clock.advance(1000);
			expect(sent).toHaveLength(0);
			expect(goals.patch("s1", { status: "active" }).stopReason).toBeUndefined();
		});
	}
});

describe("goals HTTP routes and lifecycle", () => {
	let dir: string;
	let app: App;
	const token = "goal-test-token";
	const auth = { authorization: `Bearer ${token}` };

	beforeAll(async () => {
		dir = mkdtempSync(join(tmpdir(), "pipaya-goals-"));
		const ws = join(dir, "workspace");
		mkdirSync(ws, { recursive: true });
		const cfg: Config = {
			host: "127.0.0.1",
			port: 0,
			dataDir: dir,
			dbPath: join(dir, "db.sqlite"),
			workspaceRoot: ws,
			token,
			logLevel: "silent",
		};
		app = await buildApp(cfg, { home: dir, strictResponses: true, selfUpdate: { env: { PIPAYA_SELF_UPDATE: "0" } } });
		await app.server.inject({
			method: "PUT",
			url: "/configuration/providers/fake",
			headers: auth,
			payload: {
				name: "fake",
				baseUrl: "http://127.0.0.1:9/v1",
				api: "openai-completions",
				authRequired: false,
				models: [{ id: "m1", contextWindow: 100_000, maxTokens: 4_000, reasoning: false, vision: false }],
			},
		});
	});

	afterAll(async () => {
		await app?.close();
		rmSync(dir, { recursive: true, force: true });
	});

	test("PUT / PATCH / GET / DELETE /sessions/:id/goal + session deletion cascade + goals_updated events", async () => {
		const events: { type: string; data: unknown }[] = [];
		const unsub = app.bus.subscribe((e) => {
			if (e.type === "goals_updated") events.push({ type: e.type, data: e.data });
		});

		const created = await app.server.inject({ method: "POST", url: "/sessions", headers: auth, payload: { cwd: "." } });
		expect(created.statusCode).toBe(201);
		const sid = created.json().id as string;

		// Initially empty
		const list0 = await app.server.inject({ method: "GET", url: "/goals", headers: auth });
		expect(list0.statusCode).toBe(200);
		expect(list0.json().goals).toEqual([]);

		// Put goal (pause right after so no fake upstream call is attempted)
		const put = await app.server.inject({
			method: "PUT",
			url: `/sessions/${sid}/goal`,
			headers: auth,
			payload: { objective: "Fix all lint errors", tokenBudget: 500_000 },
		});
		expect(put.statusCode).toBe(200);
		expect(put.json().objective).toBe("Fix all lint errors");
		expect(put.json().tokenBudget).toBe(500_000);
		expect(put.json().status).toBe("active");

		const blocker = async () => (await app.server.inject({ method: "GET", url: "/server/update", headers: auth })).json().restartBlocker;
		expect(await blocker()).toBe("goal");
		// Patch -> paused
		const patched = await app.server.inject({
			method: "PATCH",
			url: `/sessions/${sid}/goal`,
			headers: auth,
			payload: { status: "paused", tokenBudget: null },
		});
		expect(patched.statusCode).toBe(200);
		expect(patched.json().status).toBe("paused");
		expect(patched.json().tokenBudget).toBeNull();
		expect(await blocker()).toBeNull();

		const sessions = app.sessions;
		for (const [begin, end] of [
			[() => sessions["rewinding"].add(sid), () => sessions["rewinding"].delete(sid)],
			[() => sessions["terminalImports"].set(sid, Promise.resolve()), () => sessions["terminalImports"].delete(sid)],
			[() => sessions["deriving"].set(sid, 1), () => sessions["deriving"].delete(sid)],
		] as const) {
			begin();
			try { expect(await blocker()).toBe("work"); } finally { end(); }
			expect(await blocker()).toBeNull();
		}

		// GET /goals?sessionId=...
		const list1 = await app.server.inject({ method: "GET", url: `/goals?sessionId=${sid}`, headers: auth });
		expect(list1.json().goals).toHaveLength(1);

		// DELETE /sessions/:id/goal
		const del = await app.server.inject({ method: "DELETE", url: `/sessions/${sid}/goal`, headers: auth });
		expect(del.statusCode).toBe(200);
		expect(del.json()).toEqual({ ok: true });

		const list2 = await app.server.inject({ method: "GET", url: "/goals", headers: auth });
		expect(list2.json().goals).toEqual([]);

		expect(events.map((e) => (e.data as { action: string }).action)).toEqual(["set", "updated", "cleared"]);
		unsub();
	});

	test("restarting the server pauses active goals on boot so none remain silently stalled", async () => {
		const restartDir = mkdtempSync(join(tmpdir(), "pipaya-goals-restart-"));
		const ws = join(restartDir, "workspace");
		mkdirSync(ws, { recursive: true });
		const cfg: Config = {
			host: "127.0.0.1",
			port: 0,
			dataDir: restartDir,
			dbPath: join(restartDir, "db.sqlite"),
			workspaceRoot: ws,
			token,
			logLevel: "silent",
		};
		let a1: App | undefined;
		let a2: App | undefined;
		try {
			a1 = await buildApp(cfg, { home: restartDir, strictResponses: true });
			await a1.server.inject({
				method: "PUT",
				url: "/configuration/providers/fake",
				headers: auth,
				payload: {
					name: "fake",
					baseUrl: "http://127.0.0.1:9/v1",
					api: "openai-completions",
					authRequired: false,
					models: [{ id: "m1", contextWindow: 100_000, maxTokens: 4_000, reasoning: false, vision: false }],
				},
			});
			const s = await a1.server.inject({ method: "POST", url: "/sessions", headers: auth, payload: { cwd: "." } });
			expect(s.statusCode).toBe(201);
			const sid = s.json().id as string;
			const put = await a1.server.inject({ method: "PUT", url: `/sessions/${sid}/goal`, headers: auth, payload: { objective: "Survive reboot cleanly" } });
			expect(put.statusCode).toBe(200);
			expect(put.json().status).toBe("active");
			await a1.close();
			a1 = undefined;

			a2 = await buildApp(cfg, { home: restartDir, strictResponses: true });
			const after = await a2.server.inject({ method: "GET", url: `/goals?sessionId=${sid}`, headers: auth });
			expect(after.statusCode).toBe(200);
			expect(after.json().goals).toHaveLength(1);
			expect(after.json().goals[0].status).toBe("paused");
		} finally {
			await a1?.close();
			await a2?.close();
			rmSync(restartDir, { recursive: true, force: true });
		}
	});
});
