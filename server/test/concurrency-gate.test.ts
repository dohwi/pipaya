import { describe, expect, test } from "bun:test";
import { createAssistantMessageEventStream, type AssistantMessage, type AssistantMessageEventStream, type MutableModels, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { conditionalStream, gateModels, givingWay, inBackground, onQueue, Semaphores, GATE_ON_QUEUE, GATE_PRIORITY, type QueueNotice } from "../src/concurrency-gate.ts";

const tick = () => new Promise((r) => setTimeout(r, 0));
const flush = async () => { for (let i = 0; i < 10; i++) await tick(); };

function reply(text = "ok"): AssistantMessage {
	return { role: "assistant", content: [{ type: "text", text }], api: "openai-completions", provider: "p", model: "m", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: 0 } as AssistantMessage;
}

/** A fake registry: each call waits until the test settles it; records the options each call reached the provider with. */
function fakeModels(limits: Record<string, { providerMaxConcurrent?: number; maxConcurrent?: number }>) {
	const calls: { model: string; options: any; stream: AssistantMessageEventStream; finish: (text?: string) => void; fail: (msg: string) => void }[] = [];
	let mode: "normal" | "throw" | "hang" = "normal";
	const getModel = (provider: string, id: string) => ({ provider, id, api: "openai-completions", ...limits[`${provider}/${id}`] });
	const base = {
		getModel,
		streamSimple: (model: any, _ctx: any, options: any) => {
			if (mode === "throw") throw new Error("boom");
			const stream = createAssistantMessageEventStream();
			const entry = {
				model: `${model.provider}/${model.id}`, options, stream,
				finish: (text?: string) => { const m = reply(text); stream.push({ type: "done", reason: "stop", message: m }); stream.end(m); },
				fail: (msg: string) => { const m = { ...reply(), stopReason: "error", errorMessage: msg } as AssistantMessage; stream.push({ type: "error", reason: "error", error: m }); stream.end(m); },
			};
			calls.push(entry);
			return stream;
		},
		generateImages: async (model: any) => ({ api: "x", provider: model.provider, model: model.id, output: [], stopReason: "stop", timestamp: 0 }),
		setProvider() {},
	} as unknown as MutableModels;
	return { base, calls, setMode: (m: typeof mode) => (mode = m), limits };
}

const model = (provider: string, id: string) => ({ provider, id, api: "openai-completions" }) as any;
const ctx = { messages: [] } as any;
const noOpts = (): SimpleStreamOptions => ({});

describe("Semaphores", () => {
	test("unset, zero, negative or fractional limit = unlimited", async () => {
		const s = new Semaphores();
		for (const lim of [undefined, 0, -1, 1.5, Number.NaN] as const) {
			const limit = () => (typeof lim === "number" && Number.isInteger(lim) && lim > 0 ? lim : undefined);
			const rel = await Promise.all(Array.from({ length: 5 }, () => s.acquire("k", limit, "foreground")));
			expect(s.state("k").active).toBe(5);
			for (const r of rel) r();
			expect(s.state("k")).toEqual({ active: 0, waiting: 0 });
		}
	});

	test("release is idempotent", async () => {
		const s = new Semaphores();
		const r = await s.acquire("k", () => 1, "foreground");
		r(); r();
		expect(s.state("k").active).toBe(0);
		const r2 = await s.acquire("k", () => 1, "foreground");
		expect(s.state("k").active).toBe(1);
		r2();
	});

	test("foreground goes ahead of waiting background, FIFO otherwise", async () => {
		const s = new Semaphores();
		const order: string[] = [];
		const first = await s.acquire("k", () => 1, "foreground");
		const wait = (name: string, p: "foreground" | "background") => s.acquire("k", () => 1, p).then((r) => { order.push(name); r(); });
		const all = [wait("bg1", "background"), wait("bg2", "background"), wait("fg1", "foreground"), wait("fg2", "foreground")];
		first();
		await Promise.all(all);
		expect(order).toEqual(["fg1", "fg2", "bg1", "bg2"]);
	});

	test("an optional call never waits, and gives its slot to any call that has to wait", async () => {
		const s = new Semaphores();
		const asked: string[] = [];
		const optional = (name: string, ends = true) => {
			let release: (() => void) | undefined;
			const giveWay = (noSlot: boolean) => { asked.push(noSlot ? `${name}: no slot` : name); if (ends) release?.(); return ends; };
			return s.acquire("k", () => 2, "foreground", undefined, undefined, giveWay).then((r) => (release = r));
		};
		const kept = await optional("kept", false);
		await optional("ends");
		expect(() => s.acquire("k", () => 2, "foreground", undefined, undefined, () => { asked.push("late: no slot"); return true; })).toThrow("no free slot");
		const helper = await s.acquire("k", () => 2, "background");
		expect(asked).toEqual(["late: no slot", "kept", "ends"]);
		helper();
		kept();
		expect(s.state("k")).toEqual({ active: 0, waiting: 0 });
	});

	test("an optional call gives way to a helper that keeps a chat waiting in another pool", async () => {
		const f = fakeModels({ "p/a": { providerMaxConcurrent: 2 }, "p/b": { providerMaxConcurrent: 2, maxConcurrent: 1 } });
		const gated = gateModels(f.base);
		const optional = gated.completeSimple(model("p", "a"), ctx, givingWay(noOpts(), () => { f.calls[0]!.fail("gave way"); return true; }));
		const long = gated.completeSimple(model("p", "a"), ctx, noOpts());
		await flush();
		// The title holds the only slot of model b and waits for the connection; the chat waits behind it.
		const title = gated.completeSimple(model("p", "b"), ctx, inBackground(noOpts()));
		const chat = gated.completeSimple(model("p", "b"), ctx, noOpts());
		await flush();
		expect(f.calls.map((c) => c.model)).toEqual(["p/a", "p/a", "p/b"]);
		f.calls[2]!.finish("title");
		await title;
		await flush();
		f.calls[3]!.finish("chat");
		expect((await chat).content).toEqual([{ type: "text", text: "chat" }]);
		f.calls[1]!.finish();
		await Promise.all([optional, long]);
	});

	test("the option of an optional call does not reach the provider", async () => {
		const f = fakeModels({ "p/m": { providerMaxConcurrent: 1 } });
		const done = gateModels(f.base).completeSimple(model("p", "m"), ctx, givingWay({ maxTokens: 5 }, () => true));
		await flush();
		expect(Object.getOwnPropertySymbols(f.calls[0]!.options)).toHaveLength(0);
		f.calls[0]!.finish();
		expect((await done).stopReason).toBe("stop");
	});

	test("abort while queued rejects, leaves the line and frees nothing it did not hold", async () => {
		const s = new Semaphores();
		const held = await s.acquire("k", () => 1, "foreground");
		const ac = new AbortController();
		const p = s.acquire("k", () => 1, "foreground", ac.signal);
		expect(s.state("k").waiting).toBe(1);
		ac.abort();
		await expect(p).rejects.toBeDefined();
		expect(s.state("k")).toEqual({ active: 1, waiting: 0 });
		held();
		expect(s.state("k")).toEqual({ active: 0, waiting: 0 });
	});

	test("already-aborted signal throws without queueing", () => {
		const s = new Semaphores();
		const ac = new AbortController();
		ac.abort();
		expect(() => s.acquire("k", () => 1, "foreground", ac.signal)).toThrow();
		expect(s.state("k")).toEqual({ active: 0, waiting: 0 });
	});

	test("raising the limit lets more waiters in on the next release", async () => {
		const s = new Semaphores();
		let limit = 1;
		const a = await s.acquire("k", () => limit, "foreground");
		let granted = 0;
		const waiting = [s.acquire("k", () => limit, "foreground"), s.acquire("k", () => limit, "foreground")].map((p) => p.then((r) => { granted++; return r; }));
		limit = 3;
		a();
		const rs = await Promise.all(waiting);
		expect(granted).toBe(2);
		for (const r of rs) r();
	});
});

describe("gateModels", () => {
	test("no limit: calls go straight through and hooks are stripped", async () => {
		const f = fakeModels({});
		const g = gateModels(f.base);
		const s = g.streamSimple(model("p", "m"), ctx, inBackground({ maxTokens: 5 }));
		await flush();
		expect(f.calls).toHaveLength(1);
		expect(f.calls[0]!.options.maxTokens).toBe(5);
		expect(GATE_PRIORITY in f.calls[0]!.options).toBe(false);
		expect(GATE_ON_QUEUE in f.calls[0]!.options).toBe(false);
		f.calls[0]!.finish("hi");
		expect((await s.result()).content).toEqual([{ type: "text", text: "hi" }]);
	});

	test("provider limit 2: the third call waits and starts when one ends", async () => {
		const f = fakeModels({ "p/a": { providerMaxConcurrent: 2 }, "p/b": { providerMaxConcurrent: 2 } });
		const g = gateModels(f.base);
		const notes: QueueNotice[] = [];
		const s1 = g.streamSimple(model("p", "a"), ctx, {});
		const s2 = g.streamSimple(model("p", "b"), ctx, {});
		const s3 = g.streamSimple(model("p", "a"), ctx, onQueue(noOpts(), (n) => notes.push(n)));
		await flush();
		expect(f.calls).toHaveLength(2);
		expect(notes).toEqual([{ queued: true, active: 2, limit: 2, scope: "provider" }]);
		f.calls[1]!.finish();
		await s2.result();
		await flush();
		expect(f.calls).toHaveLength(3);
		expect(notes.at(-1)).toEqual({ queued: false, active: 2, limit: 2, scope: "provider" });
		f.calls[0]!.finish(); f.calls[2]!.finish();
		await Promise.all([s1.result(), s3.result()]);
	});

	test("another provider is not held up", async () => {
		const f = fakeModels({ "p/a": { providerMaxConcurrent: 1 } });
		const g = gateModels(f.base);
		g.streamSimple(model("p", "a"), ctx, {});
		g.streamSimple(model("p", "a"), ctx, {});
		g.streamSimple(model("q", "a"), ctx, {});
		await flush();
		expect(f.calls.map((c) => c.model).sort()).toEqual(["p/a", "q/a"]);
	});

	test("model limit inside the provider limit", async () => {
		const f = fakeModels({ "p/a": { providerMaxConcurrent: 3, maxConcurrent: 1 }, "p/b": { providerMaxConcurrent: 3 } });
		const g = gateModels(f.base);
		const notes: QueueNotice[] = [];
		g.streamSimple(model("p", "a"), ctx, {});
		g.streamSimple(model("p", "a"), ctx, onQueue(noOpts(), (n) => notes.push(n)));
		g.streamSimple(model("p", "b"), ctx, {});
		g.streamSimple(model("p", "b"), ctx, {});
		await flush();
		expect(f.calls.map((c) => c.model).sort()).toEqual(["p/a", "p/b", "p/b"]);
		expect(notes[0]!.scope).toBe("model");
		f.calls.find((c) => c.model === "p/a")!.finish();
		await flush();
		// the second p/a now needs a provider slot, but p/b holds 2 of 3: it runs
		expect(f.calls.map((c) => c.model).sort()).toEqual(["p/a", "p/a", "p/b", "p/b"]);
	});

	test("an upstream error releases the slot", async () => {
		const f = fakeModels({ "p/a": { providerMaxConcurrent: 1 } });
		const g = gateModels(f.base);
		const s1 = g.streamSimple(model("p", "a"), ctx, {});
		g.streamSimple(model("p", "a"), ctx, {});
		await flush();
		f.calls[0]!.fail("429 too many");
		expect((await s1.result()).stopReason).toBe("error");
		await flush();
		expect(f.calls).toHaveLength(2);
	});

	test("a throwing dispatch predicate is called once, settles with an error, and releases both slots", async () => {
		const f = fakeModels({ "p/a": { providerMaxConcurrent: 1, maxConcurrent: 1 } });
		const sems = new Semaphores();
		const g = gateModels(f.base, sems);
		let checks = 0;
		const stream = await conditionalStream(g)(model("p", "a"), ctx, noOpts(), () => {
			checks++;
			throw new Error("dispatch predicate failed");
		});
		expect(await stream?.result()).toMatchObject({ stopReason: "error", errorMessage: "dispatch predicate failed" });
		expect(checks).toBe(1);
		expect(f.calls).toHaveLength(0);
		expect(sems.state("m:p/a")).toEqual({ active: 0, waiting: 0 });
		expect(sems.state("p:p")).toEqual({ active: 0, waiting: 0 });
	});

	test("a provider that throws synchronously releases the slot and reports an error", async () => {
		const f = fakeModels({ "p/a": { providerMaxConcurrent: 1 } });
		const g = gateModels(f.base);
		f.setMode("throw");
		const r = await g.streamSimple(model("p", "a"), ctx, {}).result();
		expect(r.stopReason).toBe("error");
		expect(r.errorMessage).toBe("boom");
		f.setMode("normal");
		g.streamSimple(model("p", "a"), ctx, {});
		await flush();
		expect(f.calls).toHaveLength(1);
	});

	test("a stream that never settles frees its slot a grace period after the abort", async () => {
		const f = fakeModels({ "p/a": { providerMaxConcurrent: 1 } });
		const g = gateModels(f.base, new Semaphores(), 40);
		const ac = new AbortController();
		g.streamSimple(model("p", "a"), ctx, { signal: ac.signal }); // the fake ignores the signal: never ends
		g.streamSimple(model("p", "a"), ctx, {});
		await flush();
		expect(f.calls).toHaveLength(1);
		ac.abort();
		await flush();
		expect(f.calls).toHaveLength(1); // still winding down: the next one waits
		await Bun.sleep(60);
		await flush();
		expect(f.calls).toHaveLength(2);
	});

	test("an aborted stream that ends within the grace period frees its slot right away", async () => {
		const f = fakeModels({ "p/a": { providerMaxConcurrent: 1 } });
		const g = gateModels(f.base, new Semaphores(), 10_000);
		const ac = new AbortController();
		g.streamSimple(model("p", "a"), ctx, { signal: ac.signal });
		g.streamSimple(model("p", "a"), ctx, {});
		await flush();
		ac.abort();
		f.calls[0]!.fail("aborted");
		await flush();
		expect(f.calls).toHaveLength(2);
	});

	test("bound methods are stable", () => {
		const g = gateModels(fakeModels({}).base);
		expect(g.getModel).toBe(g.getModel);
	});

	test("abort while queued ends the stream as aborted and never calls the provider", async () => {
		const f = fakeModels({ "p/a": { providerMaxConcurrent: 1 } });
		const g = gateModels(f.base);
		const notes: QueueNotice[] = [];
		g.streamSimple(model("p", "a"), ctx, {});
		const ac = new AbortController();
		const s = g.streamSimple(model("p", "a"), ctx, onQueue({ signal: ac.signal }, (n) => notes.push(n)));
		await flush();
		ac.abort();
		const r = await s.result();
		expect(r.stopReason).toBe("aborted");
		expect(f.calls).toHaveLength(1);
		expect(notes.map((n) => n.queued)).toEqual([true, false]);
	});

	test("completeSimple and generateImages are gated too", async () => {
		const f = fakeModels({ "p/a": { providerMaxConcurrent: 1 } });
		const g = gateModels(f.base);
		const c = g.completeSimple(model("p", "a"), ctx, {});
		let imageDone = false;
		const img = g.generateImages(model("p", "a"), { input: [] } as any, {}).then((r) => { imageDone = true; return r; });
		await flush();
		expect(imageDone).toBe(false);
		f.calls[0]!.finish();
		await c;
		expect((await img).stopReason).toBe("stop");
	});

	test("a throwing queue observer does not break the call", async () => {
		const f = fakeModels({ "p/a": { providerMaxConcurrent: 1 } });
		const g = gateModels(f.base);
		g.streamSimple(model("p", "a"), ctx, {});
		const s = g.streamSimple(model("p", "a"), ctx, onQueue(noOpts(), () => { throw new Error("observer"); }));
		await flush();
		f.calls[0]!.finish();
		await flush();
		f.calls[1]!.finish("second");
		expect((await s.result()).stopReason).toBe("stop");
	});

	test("concurrent sessions sharing a connection never exceed the limit", async () => {
		const f = fakeModels({ "p/a": { providerMaxConcurrent: 2 } });
		const g = gateModels(f.base);
		let running = 0, peak = 0;
		const sessions = Array.from({ length: 8 }, async (_, i) => {
			const s = g.streamSimple(model("p", "a"), ctx, i % 2 ? inBackground(noOpts()) : {});
			return s.result();
		});
		// settle whatever runs, one at a time, until all 8 are through
		for (let done = 0; done < 8; done++) {
			await flush();
			running = f.calls.filter((c) => !(c as any).ended).length;
			peak = Math.max(peak, running);
			const open = f.calls.find((c) => !(c as any).ended)!;
			(open as any).ended = true;
			open.finish();
		}
		await Promise.all(sessions);
		expect(f.calls).toHaveLength(8);
		expect(peak).toBe(2);
	});

	test("other members pass through to the real object", () => {
		const f = fakeModels({ "p/a": { maxConcurrent: 4 } });
		const g = gateModels(f.base);
		expect((g.getModel("p", "a") as any).maxConcurrent).toBe(4);
	});

	test("assigning a request method overrides it; assigning the original back restores the gate", async () => {
		const f = fakeModels({ "p/a": { providerMaxConcurrent: 1 } });
		const g = gateModels(f.base);
		const original = g.completeSimple;
		g.completeSimple = (async () => reply("stub")) as any;
		expect(((await g.completeSimple(model("p", "a"), ctx, {})).content[0] as any).text).toBe("stub");
		g.completeSimple = original;
		expect(g.completeSimple).toBe(original);
	});
});
