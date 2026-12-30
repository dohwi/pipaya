import { DelegateLimits } from "../src/subagents.ts";
import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { buildTools, delegateBatch } from "../src/tools.ts";

const ok = (t: string) => ({ content: [{ type: "text", text: t }] });

test("a batch runs its subagents at the same time, never wider than the limit, answers in order", async () => {
	let running = 0, peak = 0;
	const inputs = Array.from({ length: 5 }, (_, i) => ({ role: "explore", task: `t${i}` }));
	const t0 = performance.now();
	const out = await delegateBatch(inputs, async (input, i) => {
		running++; peak = Math.max(peak, running);
		await Bun.sleep(i === 0 ? 120 : 60);
		running--;
		return ok(`answer ${input.task}`);
	}, 3);
	const ms = performance.now() - t0;
	expect(peak).toBe(3);
	// sequential would be 360 ms; three lanes finish in about two rounds
	expect(ms).toBeLessThan(250);
	const text = out.content[0]!.text;
	expect(text.indexOf("[1/5]")).toBeLessThan(text.indexOf("[2/5]"));
	expect(text.indexOf("answer t4")).toBeGreaterThan(text.indexOf("answer t3"));
});

test("a failure is reported in its own block; all failing is an error", async () => {
	const out = await delegateBatch([{ role: "a", task: "x" }, { role: "b", task: "y", model: "p/m" }], async (input) => {
		if (input.role === "b") throw new Error("boom");
		return ok("fine");
	});
	expect(out.content[0]!.text).toContain("[2/2] b (p/m)\nfailed: boom");
	expect(out.content[0]!.text).toContain("fine");
	await expect(delegateBatch([{ role: "a", task: "x" }], async () => { throw new Error("nope"); })).rejects.toThrow("failed: nope");
});

test("a batch card reports the summed usage and turns, like one subagent, for the session totals", async () => {
	const u = (n: number) => ({ input: n, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: n + 1, cost: 0.5 });
	const out = await delegateBatch([{ role: "a", task: "x" }, { role: "b", task: "y" }, { role: "c", task: "z" }], async (input) => {
		if (input.role === "c") throw new Error("down");
		return { content: [{ type: "text", text: "ok" }], details: { role: input.role, model: `p/${input.role}`, turns: 2, usage: u(input.role === "a" ? 10 : 20) } };
	});
	expect(out.details).toMatchObject({ role: "a", model: "p/a", turns: 4, usage: { input: 30, output: 2, totalTokens: 32, cost: 1 } });
	expect((out.details as { batch: unknown[] }).batch).toHaveLength(3);
});

test("a failed first task keeps the other task's usage but never takes its role or model", async () => {
	const other = { role: "b", model: "p/b", turns: 2, usage: { totalTokens: 11 } };
	const out = await delegateBatch([{ role: "a", task: "x" }, { role: "b", task: "y" }], async (input) => {
		if (input.role === "a") throw new Error("boom");
		return { ...ok("fine"), details: other };
	});
	expect(out.details).not.toHaveProperty("model");
	expect(out.details).not.toHaveProperty("role");
	expect(out.details).toMatchObject({ turns: 2, usage: { totalTokens: 11 }, batch: [{ error: true }, other] });
});

test("out-of-order batch progress only advertises the first task's model and effort", async () => {
	const updates: unknown[] = [];
	const first = Promise.withResolvers<void>(), second = Promise.withResolvers<void>();
	const tool = buildTools(["delegate"], tmpdir(), [], {
		delegateWidth: () => 2,
		delegate: async (_id, { role }, _signal, progress) => {
			if (role === "a") {
				await second.promise;
				progress("read", "p/a", "high");
				first.resolve();
			} else {
				progress("search", "p/b", "low");
				second.resolve();
				await first.promise;
				progress("check", "p/b", "low");
			}
			return { content: [{ type: "text", text: "done" }], details: { role, model: `p/${role}` } };
		},
	})[0]!;
	const out = await tool.execute("c", { role: "a", task: "one", more: [{ role: "b", task: "two" }] }, undefined, r => { updates.push([r.details?.model, r.details?.thinking]); });
	expect(updates).toEqual([[undefined, undefined], ["p/a", "high"], ["p/a", "high"]]);
	expect(out.details).toMatchObject({ role: "a", model: "p/a" });
});

test("a full session makes a batch entry wait for a slot and take it; two waiters never share one slot", async () => {
	const limits = new DelegateLimits({ calls: 12, running: 2 });
	const a = limits.acquire("s"), b = limits.acquire("s");
	const got: (() => void)[] = [];
	const w1 = limits.slot("s", 2).then((r) => { got.push(r); return r; });
	const w2 = limits.slot("s", 2).then((r) => { got.push(r); return r; });
	await Bun.sleep(30);
	expect(got).toHaveLength(0);
	a();
	await Bun.sleep(30);
	// one slot came free: exactly one waiter took it
	expect(got).toHaveLength(1);
	// that waiter's subagent counts its call without a second slot (still full: a plain acquire is refused)
	const own = limits.acquire("s", { calls: 12, running: 2 }, got[0]);
	expect(() => limits.acquire("s", { calls: 12, running: 2 })).toThrow("at the same time");
	own();
	b();
	await Promise.all([w1, w2]);
	expect(got).toHaveLength(2);
	// the second waiter's slot plus one free one: an ordinary acquire fits, then the session is full
	const plain = limits.acquire("s", { calls: 12, running: 2 });
	expect(() => limits.acquire("s", { calls: 12, running: 2 })).toThrow("at the same time");
	plain(); got[1]!();
	limits.acquire("s", { calls: 12, running: 2 })();
});

test("the wait for a slot ends with the deadline or an abort", async () => {
	const limits = new DelegateLimits({ calls: 12, running: 1 });
	const a = limits.acquire("s");
	await expect(limits.slot("s", 1, undefined, 80)).rejects.toThrow("no subagent slot came free");
	const ac = new AbortController();
	const stuck = limits.slot("s", 1, ac.signal);
	ac.abort();
	await expect(stuck).rejects.toBeDefined();
	a();
});

test("a slot a subagent took over stays taken until that subagent settles, even if the batch lets go first", async () => {
	const limits = new DelegateLimits({ calls: 12, running: 1 });
	const slot = await limits.slot("s", 1);
	const own = limits.acquire("s", { calls: 12, running: 1 }, slot);
	// the batch gives up on this lane (its deadline) and releases what it holds: the subagent still runs
	slot();
	expect(() => limits.acquire("s", { calls: 12, running: 1 })).toThrow("at the same time");
	own();
	limits.acquire("s", { calls: 12, running: 1 })();
});

test("a lane refused by the per-run limit gives its waited-for slot back", async () => {
	const limits = new DelegateLimits({ calls: 1, running: 2 });
	limits.acquire("s")();
	const slot = await limits.slot("s", 2);
	expect(() => limits.acquire("s", { calls: 1, running: 2 }, slot)).toThrow("delegate calls per run");
	slot();
	limits.forget("s");
});

test("delegate speed is per task: omission inherits normally, auto clears, never copy the first override", async () => {
	const tiers: (string | null | undefined)[] = [];
	const tool = buildTools(["delegate"], tmpdir(), [], {
		delegate: async (_id, input) => {
			tiers.push(input.serviceTier);
			return { content: [{ type: "text", text: "done" }], details: {} };
		},
	})[0]!;
	await tool.execute("c", { role: "a", task: "one", serviceTier: "priority", more: [
		{ task: "two" }, { task: "three", serviceTier: "auto" }, { task: "four", serviceTier: "default" },
	] });
	expect(tiers).toEqual(["priority", undefined, null, "default"]);
});
