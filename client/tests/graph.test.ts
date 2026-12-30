import { describe, expect, test } from "bun:test";
import { ROW_GAP, COL_GAP, ROLE_STALE_MS, allRoleCards, buildGraph, endpointKey, isVisibleDelegateRun, modelCardId, providerCardId, roleCardId, staleRoles, quietCards, CARD_W_MAX, isMouseWheel, springStep, coastStep, COAST_TAU, CARD_H, CARD_H_LIVE, edgeLength, edgePath, edgePoint, edgeTip, neighborCard, sparkPlan, fitGraph, fitView, focusCards, FIT_MIN, FIT_PAD, growthPlan, leavePlan, modelName, related, type DelegateRun, type GraphServer } from "../src/lib/graph";
import type { Activity } from "../src/lib/activity";
import type { Session } from "../src/lib/types";

const pid = (p = "p") => providerCardId(endpointKey(p));
const mid = (p = "p", m = "m") => modelCardId(endpointKey(p), m);

const session = (id: string, over: Partial<Session> = {}): Session =>
	({ id, title: id, name: id, purpose: "", cwd: "/w", provider: "p", model: "m", thinkingLevel: "off", systemPrompt: "", tools: [], parentId: null, closed: false, createdAt: 1, updatedAt: 1, ...over }) as Session;
const run = (sessionId: string, role: string, over: Partial<DelegateRun> = {}): DelegateRun =>
	({ sessionId, callId: `${sessionId}-${role}-${Math.random()}`, role, free: false, asked: null, model: "p/m", at: 1, doneAt: 2, running: false, error: false, turns: 1, tokens: 10, ...over });
const server = (id: string, sessions: Session[], over: Partial<GraphServer> & { states?: Record<string, Activity> } = {}): GraphServer => ({
	id,
	name: id,
	host: `${id}.local`,
	online: true,
	sessions,
	activity: (sid) => over.states?.[sid] ?? "idle",
	queued: () => 0,
	runs: [],
	...over,
});

describe("buildGraph", () => {
	test("providers, models and a role's models read by the names the owner gave them; ids stay the keys", () => {
		const names: Record<string, string> = { "p/m": "Fast model", "p/sub": "Helper model" };
		const g = buildGraph([server("a", [session("s1"), session("s2", { model: "m2" })], {
			runs: [run("s1", "explore", { model: "p/sub" }), run("s1", "explore", { model: "q/raw" })],
			modelName: (provider, id) => names[`${provider}/${id}`] ?? id,
			providerName: (id) => (id === "p" ? "My Proxy" : id),
		})], { showPastRoles: true });
		expect(g.cards.get(pid("p"))!.label).toBe("p");
		expect(g.cards.get(pid("p"))!.name).toBe("My Proxy");
		expect(g.cards.get(mid("p", "m"))!.name).toBe("Fast model");
		expect(g.cards.get(mid("p", "m2"))!.name).toBe("m2"); // no name given: the id
		expect(g.cards.get(roleCardId("a", "explore", "p/sub"))!.model!.name).toBe("Helper model");
		expect(g.cards.get(roleCardId("a", "explore", "q/raw"))!.model!.name).toBe("raw");
		expect(g.cards.get("v:a")!.name).toBe("a");
	});

	test("server → provider → model → chat, with counts on every hub", () => {
		const g = buildGraph([server("a", [session("s1"), session("s2", { model: "m2" }), session("s3", { provider: "q" })])]);
		const kinds = (k: string) => [...g.cards.values()].filter((c) => c.kind === k).map((c) => c.id).sort();
		expect(kinds("server")).toEqual(["v:a"]);
		expect(kinds("provider")).toEqual([pid("p"), pid("q")].sort());
		expect(kinds("model")).toEqual([mid("p", "m"), mid("p", "m2"), mid("q", "m")].sort());
		expect(g.cards.get("v:a")!.count).toBe(3);
		expect(g.cards.get(pid("p"))!.count).toBe(2);
		expect([g.cards.get("v:a")!.col, g.cards.get(pid("p"))!.col, g.cards.get(mid("p", "m"))!.col, g.cards.get("s:a/s1")!.col]).toEqual([0, 1, 2, 3]);
		// a hub aligns horizontally with its topmost child (top-aligned spine)
		const v = g.cards.get("v:a")!, p = g.cards.get(pid("p"))!, m1 = g.cards.get(mid("p", "m"))!, m2 = g.cards.get(mid("p", "m2"))!;
		expect(p.y).toBe(m1.y);
		expect(v.y).toBe(p.y);
		expect(m2.y).toBeGreaterThan(m1.y);
	});

	test("active top-aligned spine: working server, provider, model, chat and subagent line up across the top", () => {
		const g = buildGraph([
			server("local", [session("l1"), session("l2"), session("l3")]),
			server("ubuntu", [
				session("u_idle1", { model: "big", updatedAt: 10 }),
				session("u_idle2", { model: "big", updatedAt: 9 }),
				session("u_idle3", { model: "big", updatedAt: 8 }),
				session("u_work", { provider: "q", model: "fast", updatedAt: 5 }),
			], {
				states: { u_work: "working" },
				runs: [
					run("u_idle1", "explore", { model: "p/m", at: 10 }),
					run("u_work", "runner", { model: "q/fast", at: 5, running: true, doneAt: null }),
				],
			}),
		], { showPastRoles: true });
		const srv = g.cards.get("v:ubuntu")!;
		const idleSrv = g.cards.get("v:local")!;
		const prov = g.cards.get(pid("q"))!;
		const idleProv = g.cards.get(pid("p"))!;
		const mod = g.cards.get(mid("q", "fast"))!;
		const chat = g.cards.get("s:ubuntu/u_work")!;
		const sub = g.cards.get(roleCardId("ubuntu", "runner", "q/fast"))!;
		const idleSub = g.cards.get(roleCardId("ubuntu", "explore", "p/m"))!;

		// entire active flow sits on one horizontal spine at the top
		expect(srv.y).toBe(chat.y);
		expect(prov.y).toBe(chat.y);
		expect(mod.y).toBe(chat.y);
		expect(sub.y).toBe(chat.y);

		// idle items deepen below the active spine
		expect(idleSrv.y).toBeGreaterThan(srv.y);
		expect(idleProv.y).toBeGreaterThan(prov.y);
		expect(idleSub.y).toBeGreaterThan(sub.y);

		// no two cards in the same column overlap
		const byCol = new Map<number, typeof srv[]>();
		for (const c of g.cards.values()) byCol.set(c.col, [...(byCol.get(c.col) ?? []), c]);
		for (const list of byCol.values()) {
			list.sort((a, b) => a.y - b.y);
			for (let i = 1; i < list.length; i++) {
				const prev = list[i - 1]!, cur = list[i]!;
				expect(prev.y + prev.h / 2 + ROW_GAP).toBeLessThanOrEqual(cur.y - cur.h / 2);
			}
		}
	});

	test("an idle parent chat with a working same-model branched child rises above idle siblings together with its child", () => {
		const g = buildGraph([server("a", [
			session("idle1", { updatedAt: 10 }),
			session("parent", { updatedAt: 1 }),
			session("child", { parentId: "parent", updatedAt: 2 }),
		], { states: { child: "working" } })]);
		const parent = g.cards.get("s:a/parent")!;
		const child = g.cards.get("s:a/child")!;
		const idle1 = g.cards.get("s:a/idle1")!;
		expect(child.col).toBe(parent.col + 1);
		// child sits on its own row right below parent so Model → child never crosses parent
		expect(child.y).toBe(parent.y + parent.h / 2 + ROW_GAP + child.h / 2);
		expect(parent.y).toBeLessThan(idle1.y);
		expect(child.y).toBeLessThan(idle1.y);
	});

	test("an empty or unreachable server still shows; closed chats do not", () => {
		const g = buildGraph([server("a", [session("s1", { closed: true })], { online: false })]);
		expect([...g.cards.keys()]).toEqual(["v:a"]);
		expect(g.cards.get("v:a")).toMatchObject({ online: false, count: 0 });
		expect(buildGraph([]).cards.size).toBe(0);
	});

	test("a branched chat sits right of its parent with both a model tree edge and a spawn edge; closed or self parent leaves only the model edge", () => {
		const g = buildGraph([server("a", [session("root"), session("kid", { parentId: "root" }), session("orphan", { parentId: "gone" }), session("self", { parentId: "self" })])]);
		expect(g.cards.get("s:a/kid")!.col).toBe(g.cards.get("s:a/root")!.col + 1);
		const kidEdges = g.edges.filter((e) => e.to === "s:a/kid");
		expect(kidEdges.find((e) => e.kind === "tree")).toMatchObject({ kind: "tree", from: mid("p", "m"), to: "s:a/kid" });
		expect(kidEdges.find((e) => e.kind === "spawn")).toMatchObject({ kind: "spawn", from: "s:a/root", to: "s:a/kid" });
		expect(g.edges.filter((e) => e.to === "s:a/orphan").map((e) => [e.kind, e.from])).toEqual([["tree", mid("p", "m")]]);
		expect(g.edges.filter((e) => e.to === "s:a/self").map((e) => [e.kind, e.from])).toEqual([["tree", mid("p", "m")]]);
	});

	test("cross-model and cross-provider child sessions attach to their own model/provider while keeping parent → child spawn edges", () => {
		const g = buildGraph([server("a", [
			session("orch", { provider: "p1", model: "neon", updatedAt: 10 }),
			session("w1", { provider: "p1", model: "opus", parentId: "orch", updatedAt: 9 }),
			session("w2", { provider: "p2", model: "astra", parentId: "orch", updatedAt: 8 }),
		], { states: { w1: "working", w2: "working" } })]);

		// model and provider counts reflect actual sessions on each model without double counting
		expect(g.cards.get(mid("p1", "neon"))!.count).toBe(1);
		expect(g.cards.get(mid("p1", "opus"))!.count).toBe(1);
		expect(g.cards.get(mid("p2", "astra"))!.count).toBe(1);
		expect(g.cards.get(pid("p1"))!.count).toBe(2);
		expect(g.cards.get(pid("p2"))!.count).toBe(1);
		expect(g.cards.get("v:a")!.count).toBe(3);

		// only the models and providers actually running active sessions light up
		expect(g.cards.get(mid("p1", "neon"))!.live).toBe(false);
		expect(g.cards.get(mid("p1", "opus"))!.live).toBe(true);
		expect(g.cards.get(mid("p2", "astra"))!.live).toBe(true);
		expect(g.edges.find((e) => e.from === "v:a" && e.to === pid("p1"))!.live).toBe(true);
		expect(g.edges.find((e) => e.from === "v:a" && e.to === pid("p2"))!.live).toBe(true);

		// both Model → B (tree) and A → B (spawn) edges exist, with child in col 4; spawn edges stay quiet (`live: false`) at rest
		const orch = g.cards.get("s:a/orch")!, w1 = g.cards.get("s:a/w1")!, w2 = g.cards.get("s:a/w2")!;
		expect([orch.col, w1.col, w2.col]).toEqual([3, 4, 4]);
		expect(g.edges.find((e) => e.kind === "tree" && e.to === "s:a/w1")).toMatchObject({ from: mid("p1", "opus"), live: true });
		expect(g.edges.find((e) => e.kind === "spawn" && e.to === "s:a/w1")).toMatchObject({ from: "s:a/orch", live: false });
		expect(g.edges.find((e) => e.kind === "tree" && e.to === "s:a/w2")).toMatchObject({ from: mid("p2", "astra"), live: true });
		expect(g.edges.find((e) => e.kind === "spawn" && e.to === "s:a/w2")).toMatchObject({ from: "s:a/orch", live: false });

		// active cross-model models align straight with their child and are not quiet
		const opus = g.cards.get(mid("p1", "opus"))!;
		expect(opus.y).toBe(w1.y);
		const q = quietCards(g, 0);
		expect(q.has(mid("p1", "opus"))).toBe(false);
		expect(q.has(mid("p2", "astra"))).toBe(false);
		expect(q.has(mid("p1", "neon"))).toBe(true);

		// no card in col 3 occupies the same vertical band as col 4 child rows
		for (const kid of [w1, w2]) {
			const overlap = [...g.cards.values()].some(
				(c) => c.col === 3 && Math.abs(c.y - kid.y) < (c.h + kid.h) / 2,
			);
			expect(overlap).toBe(false);
		}
	});

	test("cross-provider spawn only lights the child's provider when parent is idle on another provider", () => {
		const g = buildGraph([server("a", [
			session("orch", { provider: "p1", model: "m1" }),
			session("kid", { provider: "p2", model: "m2", parentId: "orch" }),
		], { states: { kid: "working" } })]);
		expect(g.edges.find((e) => e.from === "v:a" && e.to === pid("p1"))!.live).toBe(false);
		expect(g.edges.find((e) => e.from === "v:a" && e.to === pid("p2"))!.live).toBe(true);
		expect(g.cards.get(pid("p1"))!.live).toBe(false);
		expect(g.cards.get(pid("p2"))!.live).toBe(true);
	});

	test("multi-level spawn chains step columns cleanly and cyclic parentId data is broken safely", () => {
		const g = buildGraph([server("a", [
			session("a1", { model: "m1" }),
			session("b1", { model: "m2", parentId: "a1" }),
			session("c1", { model: "m3", parentId: "b1" }),
			session("cyc1", { model: "m1", parentId: "cyc2" }),
			session("cyc2", { model: "m1", parentId: "cyc1" }),
		])]);
		expect([g.cards.get("s:a/a1")!.col, g.cards.get("s:a/b1")!.col, g.cards.get("s:a/c1")!.col]).toEqual([3, 4, 5]);
		// every session still has its model tree edge
		for (const id of ["a1", "b1", "c1", "cyc1", "cyc2"]) {
			expect(g.edges.some((e) => e.kind === "tree" && e.to === `s:a/${id}`)).toBe(true);
		}
		// cycle produces at most one spawn edge (no loop)
		const cycSpawns = g.edges.filter((e) => e.kind === "spawn" && (e.to === "s:a/cyc1" || e.to === "s:a/cyc2"));
		expect(cycSpawns).toHaveLength(1);
	});

	test("model aligns with its topmost working child even when an idle root session exists on the same model", () => {
		const g = buildGraph([server("a", [
			session("orch", { model: "m1" }),
			session("idleRoot", { model: "m2", updatedAt: 10 }),
			session("activeKid", { model: "m2", parentId: "orch", updatedAt: 5 }),
		], { states: { activeKid: "working" } })]);
		const m2 = g.cards.get(mid("p", "m2"))!;
		const activeKid = g.cards.get("s:a/activeKid")!;
		const idleRoot = g.cards.get("s:a/idleRoot")!;
		expect(activeKid.col).toBe(4);
		expect(idleRoot.col).toBe(3);
		expect(activeKid.y).toBeLessThan(idleRoot.y);
		expect(m2.y).toBe(activeKid.y);
	});

	test("a parent session with cross-model children never wraps into a later lane, keeping spawn edges left-to-right", () => {
		const leaves = Array.from({ length: 8 }, (_, i) => session(`l${i}`, { model: "m1", updatedAt: 20 - i }));
		const g = buildGraph([server("a", [
			session("orch", { model: "m1", updatedAt: 1 }),
			session("kid", { model: "m2", parentId: "orch", updatedAt: 2 }),
			...leaves,
		])], { lanes: 2 });
		const orch = g.cards.get("s:a/orch")!;
		const kid = g.cards.get("s:a/kid")!;
		expect(orch.col).toBe(3);
		expect(orch.lane).toBeUndefined();
		expect(kid.col).toBe(4);
	});

	test("chats that want the user come first; a working chat is taller and lights its line to the server", () => {
		const states: Record<string, Activity> = { idle: "idle", ask: "asking", work: "working", fail: "failed" };
		const g = buildGraph([server("a", [session("idle"), session("ask"), session("work"), session("fail")], { states })]);
		const ys = ["ask", "fail", "work", "idle"].map((id) => g.cards.get(`s:a/${id}`)!.y);
		expect([...ys].sort((x, y) => x - y)).toEqual(ys);
		expect(g.cards.get("s:a/work")!.h).toBe(CARD_H_LIVE);
		expect(g.cards.get("s:a/idle")!.h).toBe(CARD_H);
		expect(["v:a", pid("p"), mid("p", "m")].every((id) => g.cards.get(id)!.live)).toBe(true);
		expect(g.edges.find((e) => e.to === "s:a/work")!.live).toBe(true);
		expect(g.edges.find((e) => e.to === "s:a/ask")!.live).toBe(false);
		expect(g.edges.find((e) => e.to === "s:a/ask")!.held).toBe(true);
		expect(g.edges.find((e) => e.to === "s:a/idle")!.live).toBe(false);
	});

	test("an asking-only branch sets held (not live) all the way to the server while staying bright and focused", () => {
		const g = buildGraph([server("a", [session("ask", { model: "m1" }), session("idle", { model: "m2" })], { states: { ask: "asking" } })]);
		expect(g.cards.get("v:a")!.live).toBe(false);
		expect(g.cards.get(pid("p"))!.live).toBe(false);
		expect(g.cards.get(mid("p", "m1"))!.live).toBe(false);
		for (const to of [pid("p"), mid("p", "m1"), "s:a/ask"]) {
			const e = g.edges.find((x) => x.kind === "tree" && x.to === to)!;
			expect(e.live).toBe(false);
			expect(e.held).toBe(true);
		}
		expect(g.edges.find((x) => x.kind === "tree" && x.to === mid("p", "m2"))!.held).toBeUndefined();
		expect(focusCards(g)).toEqual(["s:a/ask"]);
		const q = quietCards(g, 0);
		expect(q.has("s:a/ask")).toBe(false);
		expect(q.has(mid("p", "m1"))).toBe(false);
		expect(q.has(mid("p", "m2"))).toBe(true);
	});

	test("activeOnly keeps unread completions without marking them live until read", () => {
		const states: Record<string, Activity> = { result: "done", closed: "done" };
		const srv = server("a", [session("result"), session("closed", { closed: true })], { states });
		const g = fitGraph([srv], { activeOnly: true }, 1280, 720);
		expect(g.cards.get("s:a/result")?.activity).toBe("done");
		expect(g.cards.has("s:a/closed")).toBe(false);
		expect(focusCards(g)).toEqual([]);
		states.result = "idle";
		expect(buildGraph([srv], { activeOnly: true }).cards.size).toBe(0);
	});

	test("activeOnly filters out idle sessions/models/servers while preserving open spawn ancestors and running-delegate callers", () => {
		const srvActive = server(
			"a",
			[
				session("orch", { model: "m1", updatedAt: 10 }),
				session("kid", { model: "m2", parentId: "orch", updatedAt: 9 }),
				session("idleOnly", { model: "m3", updatedAt: 8 }),
				session("delCaller", { model: "m4", updatedAt: 7 }),
			],
			{
				states: { kid: "working" },
				runs: [
					run("idleOnly", "explore", { running: false }),
					run("delCaller", "runner", { running: true, doneAt: null }),
				],
			},
		);
		const srvIdle = server("b", [session("rest", { model: "m9" })]);
		const g = buildGraph([srvActive, srvIdle], { activeOnly: true });
		expect(g.cards.has("v:a")).toBe(true);
		expect(g.cards.has("v:b")).toBe(false);
		expect(g.cards.has("s:a/orch")).toBe(true);
		expect(g.cards.has("s:a/kid")).toBe(true);
		expect(g.cards.has("s:a/delCaller")).toBe(true);
		expect(g.cards.has("s:a/idleOnly")).toBe(false);
		expect(g.cards.has(mid("p", "m3"))).toBe(false);
		expect(g.cards.has(roleCardId("a", "explore", "p/m"))).toBe(false);
		expect(g.cards.has(roleCardId("a", "runner", "p/m"))).toBe(true);

		// When nothing is active anywhere, both buildGraph and fitGraph return an empty graph cleanly
		const empty = fitGraph([srvIdle], { activeOnly: true }, 1280, 720);
		expect(empty.cards.size).toBe(0);
	});

	test("default subagent visibility: only running subagents appear; finished and cut-off runs hide until showPastRoles is enabled", () => {
		const runs: DelegateRun[] = [
			run("s1", "liveRole", { model: "p/m", at: 1_000, doneAt: null, running: true }),
			run("s1", "justFinished", { model: "p/m", at: 900, doneAt: 1_000, running: false }),
			run("s1", "oldFinished", { model: "p/m", at: 100, doneAt: 200, running: false }),
			run("s1", "cutOff", { model: "p/m", at: 500, doneAt: null, running: false }), // restart-interrupted: hidden
		];
		const g = buildGraph([server("a", [session("s1")], { runs })]);
		expect(g.cards.has(roleCardId("a", "liveRole", "p/m"))).toBe(true);
		expect(g.cards.has(roleCardId("a", "justFinished", "p/m"))).toBe(false);
		expect(g.cards.has(roleCardId("a", "oldFinished", "p/m"))).toBe(false);
		expect(g.cards.has(roleCardId("a", "cutOff", "p/m"))).toBe(false);

		expect(isVisibleDelegateRun(run("s1", "zero", { doneAt: 0, running: false }), {})).toBe(false);
		expect(isVisibleDelegateRun(run("s1", "zero", { doneAt: 0, running: false }), { showPastRoles: true })).toBe(true);
		expect(isVisibleDelegateRun(run("s1", "live", { doneAt: null, running: true }), {})).toBe(true);

		// showPastRoles restores finished and cut-off subagents
		const full = buildGraph([server("a", [session("s1")], { runs })], { showPastRoles: true });
		expect(full.cards.has(roleCardId("a", "justFinished", "p/m"))).toBe(true);
		expect(full.cards.has(roleCardId("a", "oldFinished", "p/m"))).toBe(true);
		expect(full.cards.has(roleCardId("a", "cutOff", "p/m"))).toBe(true);
	});

	test("activeOnly strictly shows running subagents even when caller is working or showPastRoles is true", () => {
		const srv = server("a", [session("work")], {
			states: { work: "working" },
			runs: [
				run("work", "runningRole", { at: 1_000, doneAt: null, running: true }),
				run("work", "justFinished", { at: 900, doneAt: 950, running: false }),
				run("work", "oldRole", { at: 100, doneAt: 200, running: false }),
			],
		});
		const g = buildGraph([srv], { activeOnly: true, showPastRoles: true });
		expect(g.cards.has(roleCardId("a", "runningRole", "p/m"))).toBe(true);
		expect(g.cards.has(roleCardId("a", "justFinished", "p/m"))).toBe(false);
		expect(g.cards.has(roleCardId("a", "oldRole", "p/m"))).toBe(false);
	});

	test("visible role keeps total open-session call count while drawing delegate edges only for visible runs", () => {
		const srv = server("a", [session("oldCaller"), session("newCaller")], {
			runs: [
				run("oldCaller", "explore", { at: 100, doneAt: 200 }),
				run("oldCaller", "explore", { at: 300, doneAt: 400 }),
				run("newCaller", "explore", { at: 500, doneAt: null, running: true }),
			],
		});
		const rid = roleCardId("a", "explore", "p/m");
		const g = buildGraph([srv]);
		expect(g.cards.get(rid)!.count).toBe(3);
		expect(g.cards.get(rid)!.running).toBe(1);
		const del = g.edges.filter((e) => e.kind === "delegate" && e.to === rid);
		expect(del.map((e) => [e.from, e.weight, e.live])).toEqual([["s:a/newCaller", 1, true]]);

		// With showPastRoles, both callers' edges appear
		const full = buildGraph([srv], { showPastRoles: true });
		const fullDel = full.edges.filter((e) => e.kind === "delegate" && e.to === rid);
		expect(fullDel.map((e) => [e.from, e.weight, e.live]).sort()).toEqual([
			["s:a/newCaller", 1, true],
			["s:a/oldCaller", 2, false],
		]);
	});

	test("allRoleCards includes all open-session roles (running, finished, cut-off) and excludes closed sessions", () => {
		const srv = server(
			"a",
			[session("open"), session("gone", { closed: true })],
			{
				runs: [
					run("open", "running", { at: 900, doneAt: null, running: true }),
					run("open", "finished", { at: 500, doneAt: 600 }),
					run("open", "cut", { at: 300, doneAt: null, running: false }),
					run("gone", "closedRole", { at: 800, doneAt: 850 }),
				],
			},
		);
		const roles = allRoleCards([srv]);
		expect(roles.has(roleCardId("a", "running", "p/m"))).toBe(true);
		expect(roles.has(roleCardId("a", "finished", "p/m"))).toBe(true);
		expect(roles.has(roleCardId("a", "cut", "p/m"))).toBe(true);
		expect(roles.has(roleCardId("a", "closedRole", "p/m"))).toBe(false);
	});

	test("activeOnly preserves deep ancestor chains in linear time and tolerates parent cycles", () => {
		const sessions = Array.from({ length: 300 }, (_, i) =>
			session(`s${i}`, { model: "m1", parentId: i === 0 ? null : `s${i - 1}`, updatedAt: i }),
		);
		// Add a 2-node cycle on an active branch to verify cycle safety
		sessions.push(session("cycA", { model: "m1", parentId: "cycB", updatedAt: 400 }));
		sessions.push(session("cycB", { model: "m1", parentId: "cycA", updatedAt: 401 }));
		const states: Record<string, "working"> = { s299: "working", cycA: "working" };
		const g = buildGraph([server("a", sessions, { states })], { activeOnly: true });
		expect(g.cards.has("s:a/s0")).toBe(true);
		expect(g.cards.has("s:a/s299")).toBe(true);
		expect(g.cards.has("s:a/cycA")).toBe(true);
		expect(g.cards.has("s:a/cycB")).toBe(true);
	});

	test("idle subagent role groups sort by caller barycenter (meanY) while live groups stay on top", () => {
		const g = buildGraph([server(
			"a",
			[
				session("s1", { updatedAt: 40 }),
				session("s2", { updatedAt: 30 }),
				session("s3", { updatedAt: 20 }),
				session("s4", { updatedAt: 10 }),
			],
			{
				runs: [
					// rTop is called by s1 (top) and s2 (2nd) -> lower meanY
					run("s1", "rTop", { at: 1 }),
					run("s2", "rTop", { at: 1 }),
					// rBottom is called by s1 (top) and s4 (bottom) -> higher meanY even though topY ties with rTop
					run("s1", "rBottom", { at: 10 }),
					run("s4", "rBottom", { at: 10 }),
					// rLive is running from s4 (bottom) -> still rises above idle groups
					run("s4", "rLive", { at: 2, running: true, doneAt: null }),
				],
			},
		)], { showPastRoles: true });
		const yLive = g.cards.get(roleCardId("a", "rLive", "p/m"))!.y;
		const yTop = g.cards.get(roleCardId("a", "rTop", "p/m"))!.y;
		const yBottom = g.cards.get(roleCardId("a", "rBottom", "p/m"))!.y;
		expect(yLive).toBeLessThan(yTop);
		expect(yTop).toBeLessThan(yBottom);
	});

	test("peer groups attach to session cards and highlight same-server group mates on hover without leaking models", () => {
		const g = buildGraph([
			server("a", [session("s1", { model: "m1" }), session("s2", { model: "m2" }), session("s3", { model: "m3" })], {
				groups: [{ name: "squad", members: ["s1", "s2"] }],
			}),
			server("b", [session("sb1", { model: "m1" })], {
				groups: [{ name: "squad", members: ["sb1"] }],
			}),
		]);
		expect(g.cards.get("s:a/s1")!.group).toBe("squad");
		expect(g.cards.get("s:a/s2")!.group).toBe("squad");
		expect(g.cards.get("s:a/s3")!.group).toBeUndefined();
		const rel = related(g, "s:a/s1");
		expect(rel.has("s:a/s2")).toBe(true);
		expect(rel.has(mid("p", "m1"))).toBe(true);
		expect(rel.has(mid("p", "m2"))).toBe(false);
		expect(rel.has("s:a/s3")).toBe(false);
		expect(rel.has("s:b/sb1")).toBe(false);
	});

	test("subagents: one card per role and model per server, free, asked and running counted; one edge per chat and card", () => {
		const runs = [
			run("s1", "explore", { model: "p/old", at: 1 }),
			run("s1", "explore", { model: "p/new", at: 5, asked: "p/new" }),
			run("s2", "explore", { model: "p/new", at: 3, running: true, doneAt: null }),
			run("s2", "adhoc", { free: true }),
			run("closed", "explore"),
		];
		const g = buildGraph([server("a", [session("s1"), session("s2")], { runs })], { showPastRoles: true });
		const r = g.cards.get(roleCardId("a", "explore", "p/new"))!;
		const old = g.cards.get(roleCardId("a", "explore", "p/old"))!;
		expect(r).toMatchObject({ kind: "subagent", label: "explore", count: 2, running: 1, asked: 1, free: false, live: true, last: 5 });
		expect(r.model).toMatchObject({ model: "p/new", name: "new" });
		expect(old).toMatchObject({ count: 1, running: 0, live: false });
		const adhoc = g.cards.get(roleCardId("a", "adhoc", "p/m"))!;
		expect(adhoc.free).toBe(true);
		// a running card says who called it, and grows by the live line like a working chat
		expect(r.calls).toEqual([{ sessionId: "s2", who: "@s2", at: 3 }]);
		expect(r.h).toBe(CARD_H_LIVE);
		expect(adhoc.h).toBe(CARD_H);
		const del = g.edges.filter((e) => e.kind === "delegate");
		expect(del.map((e) => [e.from, e.to, e.weight, e.live]).sort()).toEqual([
			["s:a/s1", old.id, 1, false],
			["s:a/s1", r.id, 1, false],
			["s:a/s2", adhoc.id, 1, false],
			["s:a/s2", r.id, 1, true],
		].sort());
		// one role's cards stand together, the model used last on top
		expect(old.y - r.y).toBe(r.h / 2 + ROW_GAP + old.h / 2);
		// the subagents form the last column, without overlapping
		const roles = [...g.cards.values()].filter((c) => c.kind === "subagent").sort((x, y) => x.y - y.y);
		expect(roles.every((c) => c.col === g.cols.length - 1)).toBe(true);
		expect(roles[1]!.y - roles[0]!.y).toBeGreaterThanOrEqual(CARD_H);
	});

	test("staleRoles: a role's card on a model it moved off fades after a while; its newest card and a running one never do", () => {
		const now = 10 * ROLE_STALE_MS;
		const runs = [
			run("s1", "explore", { model: "p/old", at: now - 2 * ROLE_STALE_MS }),
			run("s1", "explore", { model: "p/new", at: now - 3 * ROLE_STALE_MS }),
			run("s1", "explore", { model: "p/newer", at: now - ROLE_STALE_MS / 2 }),
			run("s1", "runner", { model: "p/a", at: now - 5 * ROLE_STALE_MS, running: true, doneAt: null }),
			run("s1", "runner", { model: "p/b", at: now - 4 * ROLE_STALE_MS }),
			run("s1", "lone", { model: "p/a", at: now - 9 * ROLE_STALE_MS }),
		];
		const g = buildGraph([server("a", [session("s1")], { runs })], { showPastRoles: true });
		expect([...staleRoles(g, now)].sort()).toEqual([roleCardId("a", "explore", "p/new"), roleCardId("a", "explore", "p/old")].sort());
		// within the hour a moved-off model still counts as in use
		expect(staleRoles(g, now - ROLE_STALE_MS).has(roleCardId("a", "explore", "p/old"))).toBe(false);
	});

	test("a server without the delegate route shows its chats and no subagents", () => {
		const g = buildGraph([server("a", [session("s1")], { runs: null })]);
		expect([...g.cards.values()].some((c) => c.kind === "subagent")).toBe(false);
	});

	test("quietCards: idle chats, hubs with only idle chats and every card of an offline server step back", () => {
		const states: Record<string, Activity> = { busy: "working", ask: "asking", done: "done", rest: "idle", kid: "idle" };
		const g = buildGraph([
			server("a", [session("busy"), session("ask", { model: "m2" }), session("done", { model: "m3" }), session("rest", { model: "m4" }), session("kid", { model: "m4", parentId: "rest" })], { states }),
			server("off", [session("x", { provider: "off-p" })], { online: false, states: { x: "working" } }),
		]);
		const q = quietCards(g, 0);
		// at rest: the idle chats and the model with nothing but idle chats under it
		expect(["s:a/rest", "s:a/kid", mid("p", "m4")].every((id) => q.has(id))).toBe(true);
		// in use: what works, asks or has something new, the hubs above them and the online server
		expect(["s:a/busy", "s:a/ask", "s:a/done", mid("p", "m"), mid("p", "m2"), mid("p", "m3"), pid("p"), "v:a"].some((id) => q.has(id))).toBe(false);
		// a role steps back when it runs nothing and only resting chats call it
		const r = buildGraph([server("a", [session("busy"), session("rest")], { states, runs: [run("rest", "explore"), run("rest", "runner"), run("busy", "runner"), run("rest", "ui", { running: true, doneAt: null })] })], { showPastRoles: true });
		const rq = quietCards(r, 0);
		expect([roleCardId("a", "explore", "p/m"), roleCardId("a", "runner", "p/m"), roleCardId("a", "ui", "p/m")].map((id) => rq.has(id))).toEqual([true, false, false]);
		// an offline server's cards all step back, even a chat it last saw working
		expect(["v:off", pid("off-p"), mid("off-p", "m"), "s:off/x"].every((id) => q.has(id))).toBe(true);
	});

	test("servers cluster tightly on the left and merge identical built-in providers and custom endpoints", () => {
		const g = buildGraph([
			server("a", [session("s1"), session("s2", { provider: "c1", model: "gpt" })], {
				endpoint: (id) => (id === "c1" ? { id, name: "Proxy A", baseUrl: "https://Proxy.Local/v1/", api: "openai-completions" } : undefined),
				states: { s1: "working" },
			}),
			server("b", [session("s1"), session("s2", { provider: "c2", model: "gpt" }), session("s3", { provider: "other", model: "m3" })], {
				endpoint: (id) =>
					id === "c2"
						? { id, name: "Proxy B", baseUrl: "https://proxy.local/v1", api: "openai-completions" }
						: id === "other"
							? { id, name: "Other", baseUrl: "https://other.local/v1", api: "openai-completions" }
							: undefined,
			}),
		]);
		// servers sit stacked together at col 0 with ROW_GAP between them
		const va = g.cards.get("v:a")!, vb = g.cards.get("v:b")!;
		expect([va.col, vb.col]).toEqual([0, 0]);
		expect(vb.y - va.y).toBe(CARD_H + ROW_GAP);
		expect(va.count).toBe(2);
		expect(vb.count).toBe(3);

		// built-in `p` and identical custom endpoint (`c1` & `c2` normalized URL + API) merged across servers
		const sharedBuiltin = g.cards.get(pid("p"))!;
		expect(sharedBuiltin.servers).toEqual(["a", "b"]);
		expect(sharedBuiltin.count).toBe(2);
		const epKey = endpointKey("c1", { id: "c1", baseUrl: "https://proxy.local/v1", api: "openai-completions" });
		const sharedCustom = g.cards.get(providerCardId(epKey))!;
		expect(sharedCustom.servers).toEqual(["a", "b"]);
		expect(sharedCustom.ep?.byServer).toEqual({ a: "c1", b: "c2" });
		expect(sharedCustom.count).toBe(2);
		expect(g.cards.get(modelCardId(epKey, "gpt"))!.servers).toEqual(["a", "b"]);

		// only server A's edge into shared `p` lights up while server B is idle
		expect(g.edges.find((e) => e.from === "v:a" && e.to === pid("p"))!.live).toBe(true);
		expect(g.edges.find((e) => e.from === "v:b" && e.to === pid("p"))!.live).toBe(false);
		expect(va.live).toBe(true);
		expect(vb.live).toBe(false);
	});

	test("endpoints with the same id on two servers stay separate if their URLs or API formats differ", () => {
		const g = buildGraph([
			server("a", [session("s1", { provider: "proxy" })], {
				endpoint: () => ({ id: "proxy", baseUrl: "http://10.0.0.1:8080/v1", api: "openai-completions" }),
			}),
			server("b", [session("s1", { provider: "proxy" })], {
				endpoint: () => ({ id: "proxy", baseUrl: "http://10.0.0.2:8080/v1", api: "openai-completions" }),
			}),
		]);
		const providers = [...g.cards.values()].filter((c) => c.kind === "provider");
		expect(providers).toHaveLength(2);
	});

	test("one width per column: a measured long name widens its whole column, up to CARD_W_MAX", () => {
		const g = buildGraph([server("a", [session("s1", { model: "a-very-long-model-id" }), session("s2")])], { widths: (c) => (c.label.length > 10 ? 300 : 0) });
		expect(g.cards.get(mid("p", "a-very-long-model-id"))!.w).toBe(300);
		expect(g.cards.get(mid("p", "m"))!.w).toBe(300);
		const wide = buildGraph([server("a", [session("s1")])], { widths: () => 999 });
		expect(wide.cards.get("v:a")!.w).toBe(CARD_W_MAX);
	});

	test("a shared model counts only working chats, even with identical ids on two servers", () => {
		const g = buildGraph([
			server("a", [session("one"), session("two"), session("other", { model: "x" })], { states: { one: "working", two: "asking", other: "working" } }),
			server("b", [session("one"), session("two")], { states: { one: "working", two: "idle" } }),
		]);
		expect(g.cards.get(mid())).toMatchObject({ count: 4, workingCount: 2 });
		expect(g.cards.get(mid("p", "x"))).toMatchObject({ count: 1, workingCount: 1 });
	});

	test("live changes preserve the initial server, provider, model and chat order, not stale activity", () => {
		const inputs = (swap: boolean) => [
			server("a", [session("a1"), session("a2"), session("a3", { model: "other" })], {
				states: swap ? { a1: "working", a2: "asking", a3: "asking" } : { a1: "asking", a2: "working", a3: "working" },
			}),
			server("b", [session("b1", { provider: "other" })], { states: { b1: swap ? "asking" : "working" } }),
		];
		const first = fitGraph(inputs(false), {}, 1440, 900);
		const next = fitGraph(inputs(true), { previous: first }, 1440, 900);
		for (const [id, { x, y }] of first.cards) expect(next.cards.get(id), id).toMatchObject({ x, y });
		expect(next.cards.get("s:a/a2")!.activity).toBe("asking");
		expect(next.cards.get(mid("p", "other"))!.workingCount).toBe(0);
		expect(fitGraph(inputs(true), {}, 1440, 900).cards.get("s:a/a2")!.y).toBeLessThan(next.cards.get("s:a/a2")!.y);
	});

	test("a live update keeps wrapped lanes and leaves another chat's manual pin untouched", () => {
		const items = Array.from({ length: 20 }, (_, i) => session(String(i)));
		const first = fitGraph([server("a", items)], {}, 1440, 900);
		expect(first.compact).toBe(true);
		const pins = { "s:a/2": { x: 900, y: 920 } };
		const updated = fitGraph([server("a", [...items].reverse(), { states: { "17": "working" } })], { previous: first, pins }, 1440, 900);
		for (const [id, c] of first.cards) expect(updated.cards.get(id)!.col, id).toBe(c.col);
		expect(updated.cards.get("s:a/2")).toMatchObject(pins["s:a/2"]);
		expect(updated.cards.get("s:a/17")!.h).toBeGreaterThan(first.cards.get("s:a/17")!.h);
	});

	test("a shared provider stays level on refresh and returns to the top row after clearing its pin", () => {
		const layout = (pins: Record<string, { x: number; y: number }>) => fitGraph(
			["a", "b"].map((id) => server(id, [session("live"), session("idle")], { states: { live: "working" } })),
			{ pins }, 1440, 900,
		);
		const pins = {};
		const initial = layout(pins);
		const { x, y } = initial.cards.get(pid())!;
		expect(y).toBe(initial.cards.get("v:a")!.y);
		expect(y).toBe(initial.cards.get(mid())!.y);
		expect(layout(pins).cards.get(pid())).toMatchObject({ x, y });
		const moved = layout({ [pid()]: { x, y: y + 150 } });
		expect(moved.cards.get(pid())!.y).toBe(y + 150);
		expect(moved.cards.get(mid())!.y).toBe(y);
		expect(layout({}).cards.get(pid())).toMatchObject({ x, y });
		expect(pins).toEqual({});
	});

	test("a pinned card stays where it was put", () => {
		const g = buildGraph([server("a", [session("s1")])], { pins: { "s:a/s1": { x: 5, y: 6 } } });
		expect([g.cards.get("s:a/s1")!.x, g.cards.get("s:a/s1")!.y]).toEqual([5, 6]);
	});

	test("a working chat over one branch pushes its neighbours away instead of covering them", () => {
		const sessions = [session("a", { updatedAt: 9 }), session("b", { parentId: "a", updatedAt: 8 }), session("c", { updatedAt: 7 }), session("d", { updatedAt: 6 })];
		const g = buildGraph([server("v", sessions, { states: { a: "working" } })]);
		const chats = [...g.cards.values()].filter((c) => c.kind === "session");
		for (const x of chats)
			for (const y of chats) {
				if (x === y || x.col !== y.col) continue;
				expect(x.y + x.h / 2 + ROW_GAP <= y.y - y.h / 2 || y.y + y.h / 2 + ROW_GAP <= x.y - x.h / 2).toBe(true);
			}
		const a = g.cards.get("s:v/a")!, b = g.cards.get("s:v/b")!;
		expect(a.h).toBe(CARD_H_LIVE);
		expect(b.y).toBe(a.y + a.h / 2 + ROW_GAP + b.h / 2);
		expect(a.y - a.h / 2).toBe(0);
	});
});

describe("helpers", () => {
	test("isMouseWheel: a wheel zooms, two fingers on a trackpad scroll", () => {
		const w = (deltaY: number, o: { deltaX?: number; deltaMode?: number; wheelDeltaY?: number } = {}) => isMouseWheel({ deltaMode: 0, deltaX: 0, deltaY, ...o });
		// Chrome / Safari with a mouse: whole 120 steps that are not -3× the pixel delta
		expect([w(100, { wheelDeltaY: -120 }), w(-100, { wheelDeltaY: 120 }), w(4, { wheelDeltaY: -120 })]).toEqual([true, true, true]);
		// a trackpad: wheelDeltaY is -3× deltaY, often sideways too
		expect([w(4, { wheelDeltaY: -12 }), w(40, { wheelDeltaY: -120 }), w(3, { deltaX: 2, wheelDeltaY: -9 })]).toEqual([false, false, false]);
		// Firefox: a wheel counts in lines; without the legacy delta a big whole step is a wheel
		expect([w(3, { deltaMode: 1 }), w(102), w(7), w(55.5)]).toEqual([true, true, false, false]);
	});
	test("modelName drops the provider", () => {
		expect([modelName("p/m"), modelName("p/org/m"), modelName("m")]).toEqual(["m", "org/m", "m"]);
	});
	test("related: tracks paths accurately across merged providers without spilling into other servers", () => {
		const g = buildGraph([
			server("a", [session("s1"), session("s2"), session("kid", { parentId: "s1" })], { runs: [run("s1", "explore")] }),
			server("b", [session("sb1")]),
		], { showPastRoles: true });
		const r = related(g, "s:a/s1");
		expect(["v:a", pid("p"), mid("p", "m"), "s:a/kid", roleCardId("a", "explore", "p/m")].every((id) => r.has(id))).toBe(true);
		expect(r.has("s:a/s2")).toBe(false);
		expect(r.has("v:b")).toBe(false);
		expect(r.has("s:b/sb1")).toBe(false);
		// from the role's side: its callers and their line up to its server only
		const rr = related(g, roleCardId("a", "explore", "p/m"));
		expect(rr.has("v:a")).toBe(true);
		expect(rr.has("v:b")).toBe(false);
		// from the server side: only that server's own chats
		const rs = related(g, "v:a");
		expect(rs.has("s:a/s1") && rs.has(pid("p")) && !rs.has("s:b/sb1") && !rs.has("v:b")).toBe(true);
		// from the merged provider side: both servers and all chats under it
		const rp = related(g, pid("p"));
		expect(["v:a", "v:b", "s:a/s1", "s:b/sb1"].every((id) => rp.has(id))).toBe(true);
	});
	test("related: cross-model spawn highlights each session's own model and its spawn link without leaking the other session's model", () => {
		const g = buildGraph([server("a", [
			session("orch", { model: "neon" }),
			session("w1", { model: "opus", parentId: "orch" }),
			session("w2", { model: "astra", parentId: "orch" }),
		])]);
		const rw1 = related(g, "s:a/w1");
		expect(["v:a", pid("p"), mid("p", "opus"), "s:a/w1", "s:a/orch"].every((id) => rw1.has(id))).toBe(true);
		expect(rw1.has(mid("p", "neon"))).toBe(false);
		expect(rw1.has(mid("p", "astra"))).toBe(false);
		expect(rw1.has("s:a/w2")).toBe(false);
		const rOrch = related(g, "s:a/orch");
		expect(["v:a", pid("p"), mid("p", "neon"), "s:a/orch", "s:a/w1", "s:a/w2"].every((id) => rOrch.has(id))).toBe(true);
		expect(rOrch.has(mid("p", "opus"))).toBe(false);
		expect(rOrch.has(mid("p", "astra"))).toBe(false);
		const rOpus = related(g, mid("p", "opus"));
		expect(["v:a", pid("p"), mid("p", "opus"), "s:a/w1"].every((id) => rOpus.has(id))).toBe(true);
		expect(rOpus.has("s:a/orch")).toBe(false);
	});
	test("edgePath elbow keeps its vertical spine in the first gap when skipping empty column(s) to a deeper child session", () => {
		const g = buildGraph([server("a", [
			session("root", { model: "m1", updatedAt: 10 }),
			session("kid", { model: "m1", parentId: "root", updatedAt: 9 }),
		])]);
		const mod = g.cards.get(mid("p", "m1"))!;
		const kid = g.cards.get("s:a/kid")!;
		const d = edgePath(mod, kid, 1, "elbow");
		const expectedSpineX = mod.x + mod.w / 2 + COL_GAP / 2;
		expect(d).toContain(`${expectedSpineX} `);
		expect(d).toEndWith(`L${kid.x - kid.w / 2} ${kid.y}`);
	});
	test("growthPlan roots a spawned child from its model tree edge even across models", () => {
		const T = { lead: 80, draw: 380 };
		const g = buildGraph([server("a", [
			session("orch", { model: "neon" }),
			session("kid", { model: "opus", parentId: "orch" }),
		])]);
		const plan = growthPlan(g, () => undefined, () => false, 1000, T);
		const opusAt = plan.cards.get(mid("p", "opus"))!;
		const orchAt = plan.cards.get("s:a/orch")!;
		const kidAt = plan.cards.get("s:a/kid")!;
		const treeEdge = g.edges.find((e) => e.kind === "tree" && e.to === "s:a/kid")!;
		const spawnEdge = g.edges.find((e) => e.kind === "spawn" && e.to === "s:a/kid")!;
		expect(plan.edges.get(treeEdge.id)).toBe(opusAt + T.lead);
		expect(kidAt).toBe(opusAt + T.lead + T.draw);
		expect(plan.edges.get(spawnEdge.id)).toBe(orchAt + T.lead);
	});
	test("model mixing wrapped lanes and a spawn cluster keeps bus lines and cards overlap-free", () => {
		const leaves = Array.from({ length: 8 }, (_, i) => session(`l${i}`, { model: "m1", updatedAt: 20 - i }));
		const g = buildGraph([server("a", [
			session("root", { model: "m1", updatedAt: 30 }),
			session("kid", { model: "m1", parentId: "root", updatedAt: 29 }),
			...leaves,
		], { states: { root: "working" } })], { lanes: 2 });
		const sessions = [...g.cards.values()].filter((c) => c.kind === "session");
		for (const x of sessions) {
			for (const y of sessions) {
				if (x === y || x.col !== y.col) continue;
				expect(x.y + x.h / 2 + ROW_GAP <= y.y - y.h / 2 || y.y + y.h / 2 + ROW_GAP <= x.y - x.h / 2).toBe(true);
			}
		}
		const wrappedLane1 = sessions.filter((c) => c.lane === 1);
		expect(wrappedLane1.length).toBeGreaterThan(0);
		for (const c of wrappedLane1) expect(c.bus).toBeDefined();
	});
	test("edgePoint evaluates start, midpoint, end for forward, reverse, and same-column links", () => {
		const g = buildGraph([server("a", [
			session("a1", { model: "m1", updatedAt: 10 }),
			session("a2", { model: "m1", updatedAt: 9 }),
			session("b1", { model: "m1", parentId: "a1", updatedAt: 8 }),
		])]);
		const a1 = g.cards.get("s:a/a1")!, a2 = g.cards.get("s:a/a2")!, b1 = g.cards.get("s:a/b1")!;
		// forward A -> B
		const f0 = edgePoint(a1, b1, 0, "direct");
		const f1 = edgePoint(a1, b1, 1, "direct");
		const fm = edgePoint(a1, b1, 0.5, "direct");
		expect(f0).toEqual({ x: a1.x + a1.w / 2, y: a1.y });
		expect(f1).toEqual({ x: b1.x - b1.w / 2 - 2, y: b1.y });
		expect(fm.x).toBeGreaterThan(f0.x);
		expect(fm.x).toBeLessThan(f1.x);
		// reverse B -> A
		const r0 = edgePoint(b1, a1, 0, "direct");
		const r1 = edgePoint(b1, a1, 1, "direct");
		expect(r0).toEqual({ x: b1.x - b1.w / 2, y: b1.y });
		expect(r1).toEqual({ x: a1.x + a1.w / 2 + 2, y: a1.y });
		// same-column return A1 -> A2
		const c0 = edgePoint(a1, a2, 0, "direct");
		const c1 = edgePoint(a1, a2, 1, "direct");
		expect(c0.y).toBe(a1.y);
		expect(c1.y).toBe(a2.y);
		// out-of-range clamping
		expect(edgePoint(a1, b1, -1, "direct")).toEqual(f0);
		expect(edgePoint(a1, b1, 2, "direct")).toEqual(f1);
	});
	test("neighborCard navigates up/down within a column and left/right across connected or adjacent columns", () => {
		expect(neighborCard(buildGraph([]), null, "right")).toBeNull();
		const g = buildGraph([server("a", [
			session("s1", { model: "m1", updatedAt: 20 }),
			session("s2", { model: "m1", updatedAt: 10 }),
			session("kid", { model: "m2", parentId: "s1", updatedAt: 15 }),
		], { states: { kid: "working" } })]);
		// null starting card picks focus card first
		expect(neighborCard(g, null, "down")).toBe("s:a/kid");
		// up/down inside col 3
		expect(neighborCard(g, "s:a/s1", "down")).toBe("s:a/s2");
		expect(neighborCard(g, "s:a/s1", "up")).toBe("s:a/s1");
		expect(neighborCard(g, "s:a/s2", "up")).toBe("s:a/s1");
		// right from s1 follows its spawn edge to kid in col 4; left from kid prefers s1 (col 3) over m2 (col 2)
		expect(neighborCard(g, "s:a/s1", "right")).toBe("s:a/kid");
		expect(neighborCard(g, "s:a/kid", "left")).toBe("s:a/s1");
		// right from m2 jumps directly across empty col 3 to its child kid in col 4
		expect(neighborCard(g, mid("p", "m2"), "right")).toBe("s:a/kid");
	});
	test("direct links and their moving packets share a vertical spine between short turns", () => {
		const a = { x: 0, y: 0, w: 100 } as never;
		const b = { x: 300, y: 200, w: 100 } as never;
		const same = { x: 0, y: 200, w: 100 } as never;
		for (const [from, to] of [[a, b], [b, a], [a, same]] as const) {
			const mid = edgePoint(from, to, 0.5);
			expect(mid.x).toBe(edgePoint(from, to, 0.4).x);
			expect(mid.x).toBe(edgePoint(from, to, 0.6).x);
			expect(edgePath(from, to, 0.5)).toEndWith(`L${mid.x} ${Math.round(mid.y * 100) / 100}`);
			expect(edgePath(from, to).match(/C/g)).toHaveLength(2);
		}
		expect(edgePath(a, { x: 300, y: 0, w: 100 } as never)).toBe("M50 0L248 0");
	});
	test("dragging endpoints together keeps a drawable zero-length link", () => {
		const a = { x: 0, y: 0, w: 100 } as never, b = { x: -2, y: 0, w: 100 } as never;
		for (const style of ["direct", "elbow"] as const) {
			expect(edgeLength(a, b, style)).toBe(0);
			for (const t of [0, 0.5, 1]) {
				expect(edgePath(a, b, t, style)).toBe("M50 0L50 0");
				expect(edgePoint(a, b, t, style)).toEqual({ x: 50, y: 0 });
			}
		}
	});
	test("a delegate skipping a column turns just before the subagent", () => {
		const a = { x: 0, y: 0, w: 100, col: 3 } as never;
		const b = { x: 400, y: 200, w: 100, col: 5, kind: "subagent" } as never;
		expect(edgePoint(a, b, 0.8).x).toBe(332);
	});
	test("edgePath goes from the right edge to the left edge, or loops back out of the right side", () => {
		const a = { x: 0, y: 0, w: 100 } as never, b = { x: 300, y: 50, w: 100 } as never, same = { x: 0, y: 100, w: 100 } as never;
		expect(edgePath(a, b)).toStartWith("M50 0L");
		expect(edgePath(a, b)).toEndWith("248 50");
		expect(edgePath(a, same)).toEndWith("52 100");
		// the structure runs square through the middle of the gap, meeting the card's border
		const el = edgePath(a, b, 1, "elbow");
		expect(el).toStartWith("M50 0L");
		expect(el).toEndWith("L250 50");
		expect(el).toContain("150"); // the spine at the gap's middle (50 … 250)
		// two cards almost level: a soft step, never a hook past the ends
		const lv = edgePath(a, { x: 300, y: 3, w: 100 } as never, 1, "elbow");
		const xs = [...lv.matchAll(/-?[\d.]+ -?[\d.]+/g)].map((m) => +m[0].split(" ")[0]!);
		expect(Math.min(...xs)).toBeGreaterThanOrEqual(50);
		expect(Math.max(...xs)).toBeLessThanOrEqual(250);
	});
	test("fitView: centred in the view, never below 50%, never above 100%; nothing to show keeps 100%", () => {
		const g = buildGraph([server("a", [session("s1")])]);
		const big = fitView(g, 4000, 3000);
		expect(big.k).toBe(1);
		// the graph's middle lands on the view's middle, both ways
		expect(big.x + (g.width / 2) * big.k).toBeCloseTo(2000, 5);
		expect(big.y + (g.height / 2) * big.k).toBeCloseTo(1500, 5);
		expect(fitView(g, 300, 300).k).toBe(FIT_MIN);
		// too wide even at the floor: it starts at the left, the servers first
		expect(fitView(g, 300, 300).x).toBe(FIT_PAD.x);
		expect(fitView(buildGraph([]), 800, 600)).toEqual({ k: 1, x: FIT_PAD.x, y: FIT_PAD.y });
	});
	test("fitView: a height-limited graph keeps the pad at the bottom", () => {
		const g = buildGraph([server("a", Array.from({ length: 10 }, (_, i) => session(`s${i}`)))]);
		const h = 800;
		const v = fitView(g, 4000, h);
		expect(v.k).toBeGreaterThan(FIT_MIN);
		expect(v.k).toBeLessThan(1);
		const bottom = Math.max(...[...g.cards.values()].map((c) => v.y + (c.y + c.h / 2) * v.k));
		expect(h - bottom).toBeGreaterThanOrEqual(FIT_PAD.y - 0.001);
	});
	test("fitView: a graph that does not fit opens on the chats at work, never past its own ends", () => {
		const many = Array.from({ length: 40 }, (_, i) => session(`s${i}`));
		const g = buildGraph([server("a", many, { states: { s30: "working", s31: "asking" } })]);
		const focus = focusCards(g);
		expect(focus.sort()).toEqual(["s:a/s30", "s:a/s31"].sort());
		const w = 800, h = 600;
		const v = fitView(g, w, h, FIT_PAD, focus);
		expect(v.k).toBe(FIT_MIN);
		// both working chats are on screen, their middle on the view's middle (down) or as near as the graph's ends allow
		for (const id of focus) {
			const c = g.cards.get(id)!;
			expect(v.y + (c.y - c.h / 2) * v.k).toBeGreaterThanOrEqual(0);
			expect(v.y + (c.y + c.h / 2) * v.k).toBeLessThanOrEqual(h);
			expect(v.x + (c.x - c.w / 2) * v.k).toBeGreaterThanOrEqual(0);
			expect(v.x + (c.x + c.w / 2) * v.k).toBeLessThanOrEqual(w);
		}
		// nothing at work: as before (centred on the middle down, the servers first across)
		expect(fitView(g, w, h, FIT_PAD, [])).toEqual(fitView(g, w, h));
		// the first chat at work: the graph's top stays at the pad, not pulled down past it
		const top = buildGraph([server("a", many, { states: { s0: "working" } })]);
		expect(fitView(top, w, h, FIT_PAD, focusCards(top)).y).toBeCloseTo(FIT_PAD.y - Math.min(...[...top.cards.values()].map((c) => c.y - c.h / 2)) * FIT_MIN, 5);
		// a graph that fits keeps the whole of it centred, whatever is at work
		const small = buildGraph([server("a", [session("s1"), session("s2")], { states: { s2: "working" } })]);
		expect(fitView(small, 4000, 3000, FIT_PAD, focusCards(small))).toEqual(fitView(small, 4000, 3000));
	});
	test("fitView: too wide and too tall with nothing at work opens on the servers, not on an empty middle", () => {
		// one model holds nearly all the chats, so the server sits far from the graph's middle
		const g = buildGraph([server("a", [session("first"), ...Array.from({ length: 40 }, (_, i) => session(`s${i}`, { model: "m2" }))])]);
		const w = 390, h = 800;
		const v = fitView(g, w, h, FIT_PAD, focusCards(g));
		expect(v.k).toBe(FIT_MIN);
		const c = [...g.cards.values()].find((x) => x.kind === "server")!;
		expect(v.x + (c.x - c.w / 2) * v.k).toBeGreaterThanOrEqual(0);
		expect(v.y + (c.y - c.h / 2) * v.k).toBeGreaterThanOrEqual(0);
		expect(v.y + (c.y + c.h / 2) * v.k).toBeLessThanOrEqual(h);
	});
	test("edgeTip: where a call's chevron sits and which way it points", () => {
		const a = { x: 0, y: 0, w: 100 } as never, b = { x: 300, y: 50, w: 100 } as never;
		expect(edgeTip(a, b)).toEqual({ x: 248, y: 50, dir: 1 });
		expect(edgeTip(b, a)).toEqual({ x: 52, y: 0, dir: -1 });
	});
});

describe("coastStep", () => {
	test("one 100 ms frame matches ten 10 ms frames", () => {
		const [distance, next] = coastStep(500, 0.1);
		let x = 0, v = 500;
		for (let i = 0; i < 10; i++) {
			const [dx, speed] = coastStep(v, 0.01);
			x += dx;
			v = speed;
		}
		expect(Math.abs(x - distance)).toBeLessThan(1e-9);
		expect(Math.abs(v - next)).toBeLessThan(1e-9);
	});
	test("total distance approaches initial velocity times the decay constant", () => {
		const [distance] = coastStep(500, 30 * COAST_TAU);
		expect(Math.abs(distance - 500 * COAST_TAU)).toBeLessThan(1e-9);
	});
	test("at rest, it stays still", () => {
		expect(coastStep(0, 0.1)).toEqual([0, 0]);
	});
	test("negative velocity reverses both distance and velocity", () => {
		const [distance, next] = coastStep(500, 0.1);
		expect(coastStep(-500, 0.1)).toEqual([-distance, -next]);
	});
});

describe("springStep", () => {
	const run = (from: number, to: number, seconds: number, dt = 1 / 60) => {
		let [x, v] = [from, 0];
		const path: number[] = [];
		for (let t = 0; t < seconds; t += dt) {
			[x, v] = springStep(x, v, to, dt);
			path.push(x);
		}
		return { x, v, path };
	};
	test("settles on the target in about half a second, never past it", () => {
		const { x, path } = run(0, 100, 0.7);
		expect(Math.abs(x - 100)).toBeLessThan(0.5);
		expect(path.every((p) => p <= 100)).toBe(true);
		// it eases: each frame moves it closer, never back
		expect(path.every((p, i) => i === 0 || p >= path[i - 1]!)).toBe(true);
	});
	test("one long frame lands where many small frames do (exact, not stepped)", () => {
		const fine = run(0, 100, 0.2, 1 / 240).x;
		const [coarse] = springStep(0, 0, 100, 0.2);
		expect(Math.abs(fine - coarse)).toBeLessThan(0.5);
	});
	test("at the target and still, it stays", () => {
		expect(springStep(42, 0, 42, 0.1)).toEqual([42, 0]);
	});
});

describe("growth", () => {
	const T = { lead: 80, draw: 380 };
	const g1 = buildGraph([server("v", [session("a", { provider: "cliproxy", model: "opus" })], { states: { a: "working" } })]);
	test("on an empty screen a branch grows column by column, each card as its line reaches it", () => {
		const p = growthPlan(g1, () => undefined, () => false, 1000, T);
		const at = (id: string) => p.cards.get(id)!;
		expect(at("v:v")).toBe(1000);
		expect(at(pid("cliproxy"))).toBe(1000 + 80 + 380);
		expect(at(mid("cliproxy", "opus"))).toBe(at(pid("cliproxy")) + 80 + 380);
		expect(at("s:v/a")).toBe(at(mid("cliproxy", "opus")) + 80 + 380);
		// every line starts a moment after the card it leaves, and ends as the next one appears
		for (const e of g1.edges) expect(p.edges.get(e.id)! + T.draw).toBe(at(e.to));
	});
	test("a new chat on a known model grows only from there", () => {
		const g2 = buildGraph([server("v", [session("a", { provider: "cliproxy", model: "opus" }), session("b", { provider: "cliproxy", model: "opus" })], { states: { a: "working" } })]);
		const p = growthPlan(g2, (id) => (g1.cards.has(id) ? 0 : undefined), (id) => g1.edges.some((e) => e.id === id), 5000, T);
		expect([...p.cards.keys()]).toEqual(["s:v/b"]);
		expect([...p.edges.keys()]).toEqual(["t:s:v/b"]);
		expect(p.edges.get("t:s:v/b")).toBe(5000);
		expect(p.cards.get("s:v/b")).toBe(5000 + 380);
	});
	test("leaving runs right to left: the line pulls back after the card at its end has faded", () => {
		const L = { fade: 200, retract: 260 };
		const gone = new Set([mid("cliproxy", "opus"), "s:v/a"]);
		const edges = g1.edges.filter((e) => gone.has(e.to));
		const p = leavePlan(gone, edges, 0, L);
		expect(p.cards.get("s:v/a")).toBe(0);
		expect(p.edges.get("t:s:v/a")).toBe(200);
		expect(p.cards.get(mid("cliproxy", "opus"))).toBe(200 + 260);
		expect(p.edges.get(`t:${mid("cliproxy", "opus")}`)).toBe(200 + 260 + 200);
	});
	test("a cut-short link starts where the whole one does and ends on it", () => {
		const a = g1.cards.get("v:v")!, b = g1.cards.get(pid("cliproxy"))!;
		const full = edgePath(a, b), half = edgePath(a, b, 0.5), none = edgePath(a, b, 0);
		expect(half.split("L")[0]).toBe(full.split("L")[0]);
		expect(half).not.toBe(full);
		const end = (d: string) => d.split(/[MLC ]/).slice(-2).map(Number);
		expect(end(none)).toEqual([a.x + a.w / 2, a.y]);
		expect(edgePath(a, b, 1)).toBe(full);
	});
});

describe("many chats", () => {
	const many = (n: number, over: Partial<GraphServer> = {}) => server("a", Array.from({ length: n }, (_, i) => session(`s${i}`, { updatedAt: 100 - i })), over);
	test("a short list stays one column", () => {
		const g = buildGraph([many(5)], { lanes: 4 });
		expect(new Set([...g.cards.values()].filter((c) => c.kind === "session").map((c) => c.col))).toEqual(new Set([3]));
	});
	test("many chats under one model wrap into columns, filled top to bottom, rows lined up", () => {
		const g = buildGraph([many(12)], { lanes: 3 });
		const chats = [...g.cards.values()].filter((c) => c.kind === "session");
		expect(new Set(chats.map((c) => c.col))).toEqual(new Set([3, 4, 5]));
		// the first column keeps the order: the newest four, top to bottom
		const first = chats.filter((c) => c.col === 3).sort((x, y) => x.y - y.y).map((c) => c.id);
		expect(first).toEqual(["s:a/s0", "s:a/s1", "s:a/s2", "s:a/s3"]);
		// the same row is the same height across columns, and nothing overlaps
		const row = (id: string) => g.cards.get(id)!.y;
		expect(row("s:a/s4")).toBe(row("s:a/s0"));
		expect(row("s:a/s8")).toBe(row("s:a/s0"));
		// later columns are reached along a bus above the block; the first column directly
		expect(g.cards.get("s:a/s0")!.bus).toBeUndefined();
		const b = g.cards.get("s:a/s5")!.bus!;
		expect(g.cards.get("s:a/s5")!.y + b.dy).toBeLessThan(Math.min(...chats.map((c) => c.y - c.h / 2)));
		// a wrapped block is far shorter than a single column
		expect(g.height).toBeLessThan(buildGraph([many(12)], { lanes: 1 }).height / 2);
	});
	test("a chat that calls subagents goes to the last column, nearest them", () => {
		const g = buildGraph([many(9, { runs: [run("s0", "explore")] })], { lanes: 3, showPastRoles: true });
		const chats = [...g.cards.values()].filter((c) => c.kind === "session");
		expect(g.cards.get("s:a/s0")!.col).toBe(Math.max(...chats.map((c) => c.col)));
	});
	test("fitGraph wraps only when that shows the graph larger", () => {
		const cols = (g: ReturnType<typeof buildGraph>) => new Set([...g.cards.values()].filter((c) => c.kind === "session").map((c) => c.col)).size;
		// a wide, short view and many chats: wrapped
		expect(cols(fitGraph([many(30)], {}, 1600, 800))).toBeGreaterThan(1);
		// a few chats fit anyway: one column
		expect(cols(fitGraph([many(6)], {}, 1600, 800))).toBe(1);
		// a narrow view gains nothing from going wider
		expect(cols(fitGraph([many(30)], {}, 400, 2000))).toBe(1);
		// never wider than the view at the floor: everything on the right stays in view
		for (const [w, h] of [[1152, 847], [820, 1127], [1600, 800]] as const) {
			const g = fitGraph([many(30)], {}, w, h);
			expect(g.width * FIT_MIN).toBeLessThanOrEqual(w - FIT_PAD.x * 2);
		}
	});
	test("a routed line ends level on its card, from the bus, without crossing its column", () => {
		const g = buildGraph([many(12)], { lanes: 3 });
		const m = g.cards.get(mid("p", "m"))!, c = g.cards.get("s:a/s9")!;
		const d = edgePath(m, c, 1, "elbow");
		expect(d).toEndWith(`L${c.x - c.w / 2} ${c.y}`);
		expect(d).toContain(` ${c.y + c.bus!.dy}`);
	});
});

describe("sparks", () => {
	test("an even speed: a longer line takes longer and carries more sparks, within bounds", () => {
		const short = sparkPlan(120, false), long = sparkPlan(520, false);
		expect(long.dur).toBeGreaterThan(short.dur);
		expect(long.n).toBeGreaterThan(short.n);
		expect(sparkPlan(5000, false)).toEqual({ n: 4, dur: 5.0 });
		expect(sparkPlan(10, false)).toEqual({ n: 1, dur: 1.9 });
		// a call is quicker than work on the structure, and always shows at least two
		expect(sparkPlan(300, true).dur).toBeLessThan(sparkPlan(300, false).dur);
		expect(sparkPlan(10, true).n).toBe(2);
	});
	test("durations are rounded: a card easing a few px does not change them", () => {
		expect(sparkPlan(299, false)).toEqual(sparkPlan(302, false));
	});
	test("edgeLength matches the drawn line", () => {
		const a = { x: 0, y: 0, w: 100 } as never, b = { x: 300, y: 0, w: 100 } as never;
		expect(edgeLength(a, b, "elbow")).toBeCloseTo(200, 3);
	});
});

describe("fitGraph widths", () => {
	const srv = (n: number): GraphServer => ({
		id: "a", name: "a", host: "a.local", online: true, activity: () => "idle", queued: () => 0, runs: null,
		sessions: Array.from({ length: n }, (_, i) => ({ id: `s${i}`, title: `s${i}`, name: `s${i}`, purpose: "", cwd: "/w", provider: "p", model: `m${i}`, thinkingLevel: "off", systemPrompt: "", tools: [], parentId: null, closed: false, createdAt: 1, updatedAt: 1 }) as never),
	});
	test("long names widen columns only as far as the whole graph still fits the view at the smallest zoom", () => {
		const wide = () => 999;
		const roomy = fitGraph([srv(1)], { widths: wide }, 5000, 900);
		expect(roomy.cards.get("v:a")!.w).toBe(CARD_W_MAX);
		// server, provider, model, chat: 4 columns of 400 + 3 gaps = 1792 at 100%, 896 at 50%: too wide for an 800 view
		const g = fitGraph([srv(1)], { widths: wide }, 800, 900);
		expect(g.width * FIT_MIN).toBeLessThanOrEqual(800 - FIT_PAD.x * 2);
		expect(g.cards.get("v:a")!.w).toBeLessThan(CARD_W_MAX);
		expect(g.cards.get("v:a")!.w).toBeGreaterThanOrEqual(272);
	});
	test("a view too narrow for the plain widths keeps the full room (it pans anyway)", () => {
		const g = fitGraph([srv(1)], { widths: () => 999 }, 390, 844);
		expect(g.cards.get("v:a")!.w).toBe(CARD_W_MAX);
	});
	test("measures each card width at most once across maxW narrowing and lane wrapping", () => {
		const counts = new Map<string, number>();
		const widths = (c: { id: string }) => {
			counts.set(c.id, (counts.get(c.id) ?? 0) + 1);
			return 380;
		};
		const s: GraphServer = {
			id: "a", name: "a", host: "a.local", online: true, activity: () => "idle", queued: () => 0, runs: null,
			sessions: Array.from({ length: 18 }, (_, i) => ({ id: `s${i}`, title: `s${i}`, name: `s${i}`, purpose: "", cwd: "/w", provider: "p", model: "m0", thinkingLevel: "off", systemPrompt: "", tools: [], parentId: null, closed: false, createdAt: 1, updatedAt: i }) as never),
		};
		const g = fitGraph([s], { widths }, 900, 500);
		expect(g.cards.size).toBeGreaterThan(18);
		for (const [id, n] of counts) expect([id, n]).toEqual([id, 1]);
	});
	test("maxW narrowing with pinned cards preserves pin coordinates and matches buildGraph widths", () => {
		const pins = { "s:a/s0": { x: 1250, y: 120 } };
		const wide = () => 999;
		const g = fitGraph([srv(1)], { widths: wide, pins }, 760, 900);
		expect(g.cards.get("s:a/s0")!.x).toBe(1250);
		expect(g.cards.get("s:a/s0")!.y).toBe(120);
		const colW = g.cards.get("v:a")!.w;
		expect(colW).toBeLessThan(CARD_W_MAX);
		const ref = buildGraph([srv(1)], { widths: wide, pins, lanes: 1, maxW: colW });
		expect(g.width).toBe(ref.width);
		for (const [id, c] of g.cards) {
			expect(c.w).toBe(ref.cards.get(id)!.w);
			expect(c.x).toBe(ref.cards.get(id)!.x);
		}
	});
});

describe("fitting a mixed graph", () => {
	// 34 chats across three servers, including forks, working chats and a running delegate.
	const fixture = () => {
		const leaves = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => session(`${prefix}${i}`));
		const roots = [1, 1, 4, 1].flatMap((n, i) => [
			session(`root${i}`),
			...Array.from({ length: n }, (_, j) => session(`child${i}-${j}`, { parentId: `root${i}` })),
		]);
		return [
			server("alpha", [...roots, ...leaves("leaf", 11)], {
				states: {
					root0: "working", root1: "working", root2: "working", "child2-0": "working", "child2-1": "working",
					"child3-0": "working", leaf0: "working", leaf1: "working", leaf2: "working", leaf3: "working",
				},
				runs: [run("root1", "runner", { running: true, doneAt: null })],
			}),
			server("beta", [
				...leaves("b", 3), session("orch", { model: "m2" }), session("worker", { model: "m2", parentId: "orch" }), session("solo", { model: "m2" }),
			], { states: { orch: "working" } }),
			server("gamma", [...leaves("c", 3), ...leaves("d", 3).map((s) => ({ ...s, model: "m3" }))]),
		];
	};
	for (const [w, h, min] of [[1440, 855, 0.65], [1120, 720, 0.55], [820, 1135, FIT_MIN]] as const) {
		test(`fits all cards and routes at ${w} even with long names`, () => {
			const g = fitGraph(fixture(), { widths: () => CARD_W_MAX }, w, h);
			const v = fitView(g, w, h, undefined, focusCards(g));
			expect(v.k).toBeGreaterThanOrEqual(min);
			const cards = [...g.cards.values()];
			expect(cards).toHaveLength(42);
			expect(cards.filter((c) => c.kind === "session")).toHaveLength(34);
			expect(g.cards.get(roleCardId("alpha", "runner", "p/m"))?.running).toBe(1);
			for (const c of cards) {
				expect(v.x + (c.x - c.w / 2) * v.k).toBeGreaterThanOrEqual(0);
				expect(v.x + (c.x + c.w / 2) * v.k).toBeLessThanOrEqual(w);
				expect(v.y + (c.y - c.h / 2) * v.k).toBeGreaterThanOrEqual(0);
				expect(v.y + (c.y + c.h / 2) * v.k).toBeLessThanOrEqual(h);
				const overlap = cards.find((b) => b !== c && Math.abs(c.x - b.x) < (c.w + b.w) / 2 && Math.abs(c.y - b.y) < (c.h + b.h) / 2);
				expect(overlap, c.id).toBeUndefined();
				if (c.bus) {
					expect(v.y + (c.y + c.bus.dy) * v.k).toBeGreaterThanOrEqual(0);
					expect(c.x + c.bus.sx).toBeGreaterThan(g.cols[c.col - 1]!.x + g.cols[c.col - 1]!.w);
					expect(c.x + c.bus.sx).toBeLessThan(c.x - c.w / 2);
				}
				if (c.kind === "session") expect(g.edges.filter((e) => e.kind === "tree" && e.to === c.id)).toHaveLength(1);
			}
			expect(g.edges.filter((e) => e.kind === "spawn")).toHaveLength(8);
			for (const e of g.edges) expect(g.cards.get(e.from)!.x, e.id).toBeLessThan(g.cards.get(e.to)!.x);
		});
	}

	test("deep cross-model forks reuse existing columns even when 50% would be slightly too wide", () => {
		const data = fixture();
		data[0]!.sessions.push(session("nested", { parentId: "child2-0", model: "m2" }), session("deep", { parentId: "nested" }));
		const g = fitGraph(data, {}, 1120, 720);
		const plain = buildGraph(data);
		expect(g.width).toBeLessThanOrEqual(plain.width);
		expect(g.height).toBeLessThan(plain.height / 2);
		const child = g.cards.get("s:alpha/child2-0")!, nested = g.cards.get("s:alpha/nested")!, deep = g.cards.get("s:alpha/deep")!;
		expect(nested.parent).toBe(mid("p", "m2"));
		expect([child.col, nested.col, deep.col]).toEqual([4, 5, 6]);
	});

	test("a pinned chat stays fixed when wrapping and narrowing, without its old bus", () => {
		const id = "s:alpha/child2-0";
		const pin = { x: 1080, y: 1320 };
		const g = fitGraph(fixture(), { widths: () => CARD_W_MAX, pins: { [id]: pin } }, 1280, 835);
		expect(g.compact).toBe(true);
		expect(g.cards.get(id)).toMatchObject(pin);
		const pinned = g.cards.get(id)!, model = g.cards.get(pinned.parent!)!;
		expect(pinned.bus).toBeUndefined();
		const spine = (model.x + model.w / 2 + g.cols[model.col + 1]!.x) / 2;
		expect(edgePath(model, pinned, 1, "elbow")).toContain(`${spine} `);
	});
});
