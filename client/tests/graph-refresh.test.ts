import { describe, expect, test } from "bun:test";
import type { DelegateRun } from "../src/lib/graph";
import { loadRunes } from "./compile-runes";

interface Reply { runs: DelegateRun[]; revision?: string }
type FakeApi = { delegates(since?: string): Promise<Reply> };
/** The real class read through the two private fields and `read()`; `follow()` is never called (no timers, no document). */
interface Feeding {
	runs: Record<string, DelegateRun[] | null>;
	apis: Map<string, FakeApi>;
	revisions: Map<string, string>;
	read(server: string): Promise<void>;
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
