import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { DelegateRun } from "../src/lib/graph";
import { loadRunes } from "./compile-runes";

interface Reply { runs: DelegateRun[]; revision?: string }
type FakeApi = { delegates(since?: string): Promise<Reply> };
/** The real class read through its private fields, `read()` and `follow()` (the second suite fakes the document and the timers). */
interface Feeding {
	runs: Record<string, DelegateRun[] | null>;
	apis: Map<string, FakeApi>;
	revisions: Map<string, string>;
	busy: Set<string>;
	timers: Map<string, unknown>;
	again: Set<string>;
	read(server: string): Promise<void>;
	follow(servers: Map<string, { api: unknown; data: unknown }>): () => void;
	onEvent(server: string, type: string, data: unknown): void;
}
const { GraphRuns } = await loadRunes<{ GraphRuns: new () => Feeding }>("graph-runs.svelte");
const run = (callId: string): DelegateRun => ({ sessionId: "s1", callId, role: "worker", free: false, asked: null, model: "p/m", at: 1, doneAt: 2, running: false, error: false, turns: 1, tokens: 1 });
const feed = (seen: (string | undefined)[], reply: (since?: string) => Reply | Promise<Reply>): FakeApi =>
	({ delegates: (since?: string) => { seen.push(since); return Promise.resolve(reply(since)); } });
const setup = (apis: Record<string, FakeApi>, revisions: Record<string, string> = {}) =>
	Object.assign(new GraphRuns(), { apis: new Map(Object.entries(apis)), revisions: new Map(Object.entries(revisions)) });
describe("graph runs feed", () => {
	test("the same revision keeps the runs on screen, even when the answer comes back empty", async () => {
		const seen: (string | undefined)[] = [];
		let reply: Reply = { runs: [run("c1")], revision: "r1" };
		const g = setup({ a: feed(seen, () => reply) });
		await g.read("a");
		const shown = g.runs.a;
		reply = { runs: [], revision: "r1" }; // "nothing changed", said as an empty list
		await g.read("a");
		expect(seen).toEqual([undefined, "r1"]); // the next read asks from the revision it was told
		expect(g.runs.a).toBe(shown);
		expect(shown).toEqual([run("c1")]);
	});
	test("a new revision with an empty answer clears that server's runs", async () => {
		let reply: Reply = { runs: [run("c1")], revision: "r1" };
		const g = setup({ a: feed([], () => reply) });
		await g.read("a");
		reply = { runs: [], revision: "r2" }; await g.read("a");
		expect(g.runs.a).toEqual([]); expect(g.revisions.get("a")).toBe("r2");
	});
	test("a server from before revisions still feeds runs, dropping the stale revision", async () => {
		const seen: (string | undefined)[] = [];
		let reply: Reply = { runs: [run("c1")] };
		const g = setup({ old: feed(seen, () => reply) }, { old: "r1" });
		await g.read("old");
		expect(g.runs.old).toEqual([run("c1")]);
		expect(g.revisions.has("old")).toBe(false);
		reply = { runs: [run("c2")] };
		await g.read("old");
		expect(seen).toEqual(["r1", undefined]); // nothing to compare, so the answer is never dropped
		expect(g.runs.old).toEqual([run("c2")]);
	});
	test("each server asks from its own revision; one server's revision never leaks into another", async () => {
		const seen: (string | undefined)[] = [];
		const api = (id: string) => { let n = 0; return feed(seen, () => { n += 1; return { runs: [run(`${id}${n}`)], revision: `${id}${n}` }; }); };
		const g = setup({ a: api("a"), b: api("b") });
		for (const id of ["a", "b", "a", "b"]) await g.read(id);
		expect(seen).toEqual([undefined, undefined, "a1", "b1"]);
		expect(g.runs.a?.map((r) => r.callId)).toEqual(["a2"]);
		expect(g.runs.b?.map((r) => r.callId)).toEqual(["b2"]);
	});
	test("an answer that arrives after the app switched to another api is ignored", async () => {
		const pending = Promise.withResolvers<Reply>();
		const g = setup({ a: feed([], () => pending.promise) });
		const reading = g.read("a");
		g.apis = new Map([["a", feed([], () => ({ runs: [] }))]]); // same server id, another live api
		pending.resolve({ runs: [run("stale")], revision: "r1" });
		await reading;
		expect(g.runs.a).toBeUndefined(); // the replaced api's runs never reach the graph
		expect(g.revisions.has("a")).toBe(false);
	});
});

const link = (running: Record<string, boolean> = {}) => ({ running, queued: {} as Record<string, unknown> });
const subscription = (api: FakeApi, data = link()) => {
	const captured: AbortSignal[] = [];
	const source = { scoped(signal: AbortSignal) { captured.push(signal); return { ...api }; } };
	return { servers: new Map([["s", { api: source, data }]]), captured };
};

describe("graph subscription lifetime", () => {
	const events = new EventTarget();
	const tick = () => Bun.sleep(0);
	let saved: PropertyDescriptor | undefined;
	beforeEach(() => {
		saved = Object.getOwnPropertyDescriptor(globalThis, "document");
		Object.defineProperty(globalThis, "document", { configurable: true, value: events });
	});
	afterEach(() => {
		if (saved) Object.defineProperty(globalThis, "document", saved);
		else Reflect.deleteProperty(globalThis, "document");
	});

	test("100 follow/stop cycles leave no live subscribers, timers or unfinished requests", async () => {
		const graph = new GraphRuns();
		const seen: (string | undefined)[] = [];
		const { servers, captured } = subscription(feed(seen, () => ({ runs: [], revision: "r1" })));
		let stale = () => {};
		for (let i = 0; i < 100; i++) {
			const stop = graph.follow(servers);
			graph.onEvent("s", "run_finished", {});
			stale();
			stale = stop;
		}
		await tick();
		expect(captured.filter(s => !s.aborted)).toHaveLength(1);
		events.dispatchEvent(new Event("visibilitychange"));
		await tick();
		expect(seen).toHaveLength(101);
		expect(seen.at(-1)).toBe("r1");
		stale(); stale();
		events.dispatchEvent(new Event("visibilitychange"));
		expect(captured.every(s => s.aborted)).toBe(true);
		expect(seen).toHaveLength(101);
		expect(graph.busy.size + graph.again.size + graph.timers.size + graph.revisions.size).toBe(0);
	});

	test("a late read from the very same server cannot overwrite or block its replacement", async () => {
		const old = Promise.withResolvers<Reply>();
		const seen: (string | undefined)[] = [];
		const { servers } = subscription(feed(seen, () => seen.length === 1 ? old.promise : { runs: [run("new")], revision: "r2" }));
		const graph = new GraphRuns();
		graph.follow(servers);
		const stop = graph.follow(servers);
		try {
			await tick();
			expect(graph.runs.s).toEqual([run("new")]);
			old.resolve({ runs: [run("stale")], revision: "old" });
			await tick();
			expect(graph.revisions.get("s")).toBe("r2");
			expect(graph.runs.s).toEqual([run("new")]);
		} finally { stop(); }
	});

	test("status backfill limits concurrent reads, skips stopped sessions and cancels the backlog", async () => {
		const data = link(Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`c${i}`, true])));
		const reply = { status: { queuedMessages: [{ mode: "steer", text: "waiting" }] } };
		const waits: ReturnType<typeof Promise.withResolvers<typeof reply>>[] = [];
		const api = { delegates: async () => ({ runs: [] }), getSession: () => {
			const r = Promise.withResolvers<typeof reply>(); waits.push(r); return r.promise;
		} };
		const stop = new GraphRuns().follow(subscription(api, data).servers);
		try {
			expect(waits).toHaveLength(4);
			data.running.c1 = false;
			waits[0]!.resolve(reply); waits[1]!.resolve(reply);
			await tick();
			expect(waits).toHaveLength(6);
		} finally { stop(); }
		for (const wait of waits) wait.resolve(reply);
		await tick();
		expect(data.queued).toEqual({ c0: reply.status.queuedMessages });
		expect(waits).toHaveLength(6);
	});
});
