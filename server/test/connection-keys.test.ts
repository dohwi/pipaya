import { describe, expect, test } from "bun:test";
import { createAssistantMessageEventStream, type AssistantMessage, type AssistantMessageEvent, type Model, type ProviderStreams, type StreamOptions } from "@earendil-works/pi-ai";
import { COOLDOWN_MS, Cooldowns, KeyCapacity, retryAfterMs, withKeyFailover, type KeySlot } from "../src/connection-keys.ts";
import { gateModels, onQueue, givingWay } from "../src/concurrency-gate.ts";
import { classifyRefusal } from "../src/refusal.ts";
import { classifyUpstreamError, DEFAULT_UPSTREAM_RETRY, withUpstreamRetry } from "../src/upstream-retry.ts";

const model = { id: "m", name: "m", api: "openai-completions", provider: "c", baseUrl: "http://x", input: ["text"], reasoning: false, contextWindow: 1000, maxTokens: 100, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } as unknown as Model<any>;
const msg = (over: Partial<AssistantMessage> = {}): AssistantMessage => ({ role: "assistant", content: [], api: "openai-completions", provider: "c", model: "m", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: 0, ...over } as AssistantMessage);

type Script = (key: string | undefined, opts: StreamOptions | undefined) => Promise<AssistantMessageEvent[]> | AssistantMessageEvent[];

/** A fake API whose answer per key is scripted; records which keys it was called with. */
function fakeApi(script: Script, status?: (key: string | undefined) => number | undefined) {
	const calls: { key?: string; fetch?: unknown }[] = [];
	const go = (_m: Model<any>, _c: unknown, o?: StreamOptions) => {
		calls.push({ key: o?.apiKey, fetch: o?.fetch });
		const s = createAssistantMessageEventStream();
		void (async () => {
			const st = status?.(o?.apiKey);
			if (st) await o?.onResponse?.({ status: st, headers: st === 429 ? { "retry-after": "5" } : {} }, model);
			for (const e of await script(o?.apiKey, o)) s.push(e);
			s.end();
		})();
		return s;
	};
	return { api: { stream: go, streamSimple: go } as ProviderStreams, calls };
}
const ok = (text = "OK"): AssistantMessageEvent[] => {
	const partial = msg({ content: [{ type: "text", text }] });
	return [{ type: "start", partial: msg() }, { type: "text_start", contentIndex: 0, partial }, { type: "text_delta", contentIndex: 0, delta: text, partial }, { type: "text_end", contentIndex: 0, content: text, partial }, { type: "done", reason: "stop", message: partial }];
};
const fail = (errorMessage: string): AssistantMessageEvent[] => [{ type: "start", partial: msg() }, { type: "error", reason: "error", error: msg({ stopReason: "error", errorMessage }) }];
const slots = (...ids: string[]): KeySlot[] => ids.map((id) => ({ id, key: `sk-${id}-0000000000` }));
const collect = async (s: AsyncIterable<AssistantMessageEvent>) => { const out: AssistantMessageEvent[] = []; for await (const e of s) out.push(e); return out; };

function source(list: KeySlot[], cd = new Cooldowns(), proxies: Record<string, string> = {}, connectionProxy?: string) {
	const marked: string[] = [];
	return { src: { scope: "c", slots: async () => list, proxyFor: (s: KeySlot | undefined) => (s ? proxies[s.id] : undefined) ?? connectionProxy, cooldowns: cd, onCooldown: (s: KeySlot) => marked.push(s.id) }, marked, cd };
}

describe("classifyRefusal", () => {
	test("rate limits, quotas and rejected keys", () => {
		expect(classifyRefusal("429 Too Many Requests")).toBe("rate");
		expect(classifyRefusal("Rate limit reached for gpt-4")).toBe("rate");
		expect(classifyRefusal("anything", 429)).toBe("rate");
		expect(classifyRefusal("429 You exceeded your current quota (insufficient_quota)")).toBe("quota");
		expect(classifyRefusal("RESOURCE_EXHAUSTED: Quota exceeded")).toBe("quota");
		expect(classifyRefusal("401 Incorrect API key provided")).toBe("auth");
		expect(classifyRefusal("x", 403)).toBe("auth");
		expect(classifyRefusal("invalid x-api-key")).toBe("auth");
	});
	test("a known HTTP status wins over the error text", () => {
		// the request text (echoed by a 400 or a failed 200 stream) may mention anything
		expect(classifyRefusal("400 bad request: user asked about rate limit and 429 quota exceeded", 400)).toBeUndefined();
		expect(classifyRefusal("invalid api key mentioned in prompt", 200)).toBeUndefined();
		expect(classifyRefusal("500 Internal Server Error: rate limit", 500)).toBeUndefined();
		expect(classifyRefusal("insufficient_quota", 429)).toBe("quota");
		expect(classifyRefusal("payment required", 402)).toBe("quota");
		expect(classifyRefusal("forbidden", 403)).toBe("auth");
	});
	test("other failures do not switch keys", () => {
		expect(classifyRefusal("500 Internal Server Error")).toBeUndefined();
		expect(classifyRefusal("400 context_length_exceeded")).toBeUndefined();
		expect(classifyRefusal("ECONNRESET")).toBeUndefined();
		expect(classifyRefusal(undefined)).toBeUndefined();
		expect(classifyRefusal("")).toBeUndefined();
	});
});

describe("retryAfterMs", () => {
	test("seconds, ms, a date, junk and nothing", () => {
		expect(retryAfterMs({ "Retry-After": "7" })).toBe(7000);
		expect(retryAfterMs({ "retry-after-ms": "250" })).toBe(250);
		expect(retryAfterMs({ "retry-after": new Date(1_000_000 + 30_000).toUTCString() }, 1_000_000)).toBe(30_000);
		expect(retryAfterMs({ "retry-after": "soon" })).toBeUndefined();
		expect(retryAfterMs({ "retry-after": "0" })).toBeUndefined();
		expect(retryAfterMs(undefined)).toBeUndefined();
		expect(retryAfterMs({ "retry-after": "999999999" })).toBe(24 * 60 * 60_000);
	});
});

describe("Cooldowns", () => {
	test("expire, and concurrent marks land on one cool-down", () => {
		let now = 1000;
		const cd = new Cooldowns(() => now);
		expect(cd.mark("c", "a", 100)).toBe(true);
		expect(cd.mark("c", "a", 50)).toBe(false); // second failure at the same time: not a new cool-down, end unchanged
		expect(cd.get("c", "a")).toBe(1100);
		now = 1100;
		expect(cd.get("c", "a")).toBeUndefined();
		cd.mark("c", "a", 10); cd.mark("d", "a", 10);
		cd.clear("c");
		expect(cd.get("c", "a")).toBeUndefined();
		expect(cd.get("d", "a")).toBe(1110);
	});
});

describe("withKeyFailover", () => {
	test("rotation spans models, skips cooling keys and does not need a per-key limit", async () => {
		const { api, calls } = fakeApi(() => ok());
		const list = slots("a", "b", "c");
		const { src, cd } = source(list);
		let rotate = true;
		const pool = { ...src, capacity: new KeyCapacity(), roundRobin: () => rotate };
		const start = (id: string) => withKeyFailover(api, pool).streamSimple({ ...model, id }, { messages: [] } as any, {}).result();
		await Promise.all([start("m"), start("n"), start("m")]);
		cd.mark("c", "a", 60_000);
		await start("n");
		cd.clear("c");
		await start("m");
		rotate = false;
		await start("m");
		await start("m");
		expect(calls.map(c => c.key)).toEqual([0,1,2,1,2,0,0].map(i => list[i]!.key));
	});

	test("two keys with two and four slots run six calls across models; the seventh takes the first free slot", async () => {
		const pending: (() => void)[] = [];
		const { api, calls } = fakeApi(async () => {
			await new Promise<void>(resolve => pending.push(resolve));
			return ok();
		});
		const list = slots("a", "b").map((s, i) => ({ ...s, maxConcurrent: i ? 4 : 2 }));
		const src = { ...source(list).src, capacity: new KeyCapacity() };
		const start = (id: string, signal?: AbortSignal) => withKeyFailover(api, src).streamSimple({ ...model, id }, { messages: [] } as any, { signal }).result();
		const runs = Array.from({ length: 7 }, (_, i) => start(String(i)));
		const stop = new AbortController();
		const cancelled = start("cancel", stop.signal);
		await Bun.sleep(0);
		expect(calls.map(c => c.key)).toEqual([0,0,1,1,1,1].map(i => list[i]!.key));
		stop.abort();
		expect((await cancelled).stopReason).toBe("aborted");
		pending[4]!();
		await Bun.sleep(0);
		expect(calls[6]?.key).toBe(list[1]!.key);
		pending.forEach(done => done());
		await Promise.all(runs);
		expect(calls.length).toBe(7);
	});

	test.each([2, 3])("when slot read %i fails after refusal, preserve the original error and release capacity", async (failAt) => {
		const list = slots("a", "b").map(s => ({ ...s, maxConcurrent: 1 }));
		const { src, marked } = source(list);
		const capacity = new KeyCapacity();
		let reads = 0;
		const { api, calls } = fakeApi(() => fail("401 Incorrect API key provided"));
		const pool = { ...src, capacity, slots: async () => {
			if (++reads === failAt) throw new Error("storage unavailable");
			return list;
		} };
		const result = await withKeyFailover(api, pool).streamSimple(model, { messages: [] } as any, {}).result();
		expect(result.errorMessage).toBe("401 Incorrect API key provided");
		expect(calls).toHaveLength(1);
		expect(reads).toBe(failAt);
		expect(marked).toEqual(failAt === 2 ? [] : ["a"]);
		await Bun.sleep(0); // The output stream resolves before the forwarding loop exits its finally.
		const release = capacity.take("c", "a", 1);
		expect(release).toBeDefined();
		release?.();
	});

	test.each([2, 3])("an abort wins even if slot read %i fails during a retry", async (failAt) => {
		const list = slots("a", "b").map(s => ({ ...s, maxConcurrent: 1 }));
		const capacity = new KeyCapacity(), controller = new AbortController();
		let reads = 0;
		const { api, calls } = fakeApi(() => fail("429 Too Many Requests"));
		const pool = { ...source(list).src, capacity, slots: async () => {
			if (++reads === failAt) { controller.abort(); throw new Error("storage unavailable"); }
			return list;
		} };
		const result = await withKeyFailover(api, pool).streamSimple(model, { messages: [] } as any, { signal: controller.signal }).result();
		expect(result.stopReason).toBe("aborted");
		expect(calls).toHaveLength(1);
		expect(reads).toBe(failAt);
		const release = capacity.take("c", "a", 1);
		expect(release).toBeDefined();
		release?.();
	});

	test("a late refusal does not cool down the replacement in the same slot", async () => {
		const list = slots("a", "b");
		const { src, marked, cd } = source(list);
		const old = list[0]!.key;
		const { api, calls } = fakeApi(key => {
			if (key !== old) return ok();
			list[0] = { ...list[0]!, key: "replacement-fixture" };
			return fail("401 Incorrect API key provided");
		});
		const run = () => withKeyFailover(api, src).streamSimple(model, { messages: [] } as any, {}).result();
		expect((await run()).stopReason).toBe("stop");
		expect(marked).toEqual([]);
		expect(cd.get("c", "a")).toBeUndefined();
		expect((await run()).stopReason).toBe("stop");
		expect(calls.map(c => c.key)).toEqual([old, list[1]!.key, list[0]!.key]);
	});

	test("retries respect the current cap and a live increase wakes a queued request", async () => {
		const capacity = new KeyCapacity();
		const release = capacity.take("c", "b", 1)!;
		const list = slots("a", "b");
		const { api, calls } = fakeApi(key => {
			if (key !== list[0]!.key) return ok();
			list[1] = { ...list[1]!, maxConcurrent: 1 };
			return fail("429 Too Many Requests");
		});
		const src = { ...source(list).src, capacity, slots: async () => list.slice() };
		const result = withKeyFailover(api, src).streamSimple(model, { messages: [] } as any, {}).result();
		await Bun.sleep(0);
		expect(calls).toHaveLength(1);
		list[1] = { ...list[1]!, maxConcurrent: 2 };
		capacity.wake("c");
		expect((await result).stopReason).toBe("stop");
		expect(calls.map(c => c.key)).toEqual(list.map(s => s.key));
		release();
	});

	test("round robin skips a saturated key and uses the unlimited one", async () => {
		const capacity = new KeyCapacity();
		const release = capacity.take("c", "a", 1)!;
		const [a, b] = slots("a", "b");
		const { api, calls } = fakeApi(() => ok());
		const src = { ...source([{ ...a!, maxConcurrent: 1 }, b!]).src, capacity, roundRobin: () => true };
		const run = () => withKeyFailover(api, src).streamSimple(model, { messages: [] } as any, {}).result();
		await Promise.all([run(), run(), run()]);
		release();
		await run();
		expect(calls.map(c => c.key)).toEqual([b!.key, b!.key, b!.key, a!.key]);
	});

	test("key waits report queue state, skip optional work and wake at cooldown expiry", async () => {
		const { api, calls } = fakeApi(() => ok());
		const capacity = new KeyCapacity();
		const release = capacity.take("c", "a", 1)!;
		const { src, cd } = source(slots("a", "b").map(s => ({ ...s, maxConcurrent: 1 })));
		const wrapped = withKeyFailover(api, { ...src, capacity });
		const gate = gateModels({ ...wrapped, getModel: () => model } as any);
		const notices: boolean[] = [];
		const context = { messages: [] } as any;
		cd.mark("c", "b", 60_000);
		let skipped = false;
		await gate.streamSimple(model, context, givingWay({ maxTokens: 10 }, noSlot => (skipped = noSlot))).result();
		expect(skipped).toBe(true);
		cd.clear("c", "b");
		cd.mark("c", "b", 100);
		await gate.streamSimple(model, context, onQueue({ maxTokens: 10 }, n => notices.push(n.queued))).result();
		expect(notices).toEqual([true, false]);
		expect(calls.map(c => c.key)).toEqual([slots("b")[0]!.key]);
		release();
	});

	test("a queued request checks the connection again after a settings change", async () => {
		const { api, calls } = fakeApi(() => ok());
		const capacity = new KeyCapacity();
		const release = capacity.take("c", "a", 1)!;
		let allowed = true;
		const src = { ...source(slots("a").map(s => ({ ...s, maxConcurrent: 1 }))).src, capacity, allows: () => allowed };
		const waiting = withKeyFailover(api, src).streamSimple(model, { messages: [] } as any, {}).result();
		await Bun.sleep(0);
		allowed = false;
		capacity.wake("c");
		expect((await waiting).stopReason).toBe("error");
		expect(calls).toHaveLength(0);
		release();
	});

	test("no keys: one keyless attempt, nothing marked", async () => {
		const { api, calls } = fakeApi(() => ok());
		const { src, marked } = source([]);
		const r = await withKeyFailover(api, src).streamSimple(model, { messages: [] } as any, {}).result();
		expect(r.stopReason).toBe("stop");
		expect(calls).toEqual([{ key: undefined, fetch: undefined }]);
		expect(marked).toEqual([]);
	});

	test("one key: used as before, a refusal surfaces and does not pause it", async () => {
		const { api, calls } = fakeApi(() => fail("429 rate limit"), () => 429);
		const { src, marked, cd } = source(slots("a"));
		const r = await withKeyFailover(api, src).streamSimple(model, { messages: [] } as any, {}).result();
		expect(r.stopReason).toBe("error");
		expect(r.errorMessage).toContain("429");
		expect(calls.map((c) => c.key)).toEqual(["sk-a-0000000000"]);
		expect(marked).toEqual([]);
		expect(cd.get("c", "a")).toBeUndefined();
	});

	test("first key rate-limited before output: second key answers, first cools for Retry-After", async () => {
		const { api, calls } = fakeApi((key) => (key === "sk-a-0000000000" ? fail("429 Too Many Requests") : ok("from b")), (key) => (key === "sk-a-0000000000" ? 429 : 200));
		const { src, marked, cd } = source(slots("a", "b"));
		const before = Date.now();
		const events = await collect(withKeyFailover(api, src).streamSimple(model, { messages: [] } as any, {}));
		expect(calls.map((c) => c.key)).toEqual(["sk-a-0000000000", "sk-b-0000000000"]);
		expect(events.filter((e) => e.type === "start")).toHaveLength(1); // the refused attempt's start never reached the consumer
		expect(events.some((e) => e.type === "error")).toBe(false);
		expect((events.at(-1) as any).message.content[0].text).toBe("from b");
		expect(marked).toEqual(["a"]);
		const until = cd.get("c", "a")!;
		expect(until - before).toBeGreaterThanOrEqual(4900);
		expect(until - before).toBeLessThan(6000);
		// the next request skips the cooling key
		await withKeyFailover(api, src).streamSimple(model, { messages: [] } as any, {}).result();
		expect(calls.at(-1)!.key).toBe("sk-b-0000000000");
	});

	test("quota and auth refusals use their own cool-downs", async () => {
		const { api } = fakeApi((key) => (key === "sk-a-0000000000" ? fail("insufficient_quota") : key === "sk-b-0000000000" ? fail("401 invalid api key") : ok()));
		const { src, cd } = source(slots("a", "b", "c"));
		const t0 = Date.now();
		const r = await withKeyFailover(api, src).streamSimple(model, { messages: [] } as any, {}).result();
		expect(r.stopReason).toBe("stop");
		expect(cd.get("c", "a")! - t0).toBeGreaterThanOrEqual(COOLDOWN_MS.quota - 1000);
		expect(cd.get("c", "b")! - t0).toBeGreaterThanOrEqual(COOLDOWN_MS.auth - 1000);
		expect(cd.get("c", "b")! - t0).toBeLessThan(COOLDOWN_MS.quota);
	});

	test("an error after output started is passed on, never switched", async () => {
		const partial = msg({ content: [{ type: "text", text: "hal" }] });
		const { api, calls } = fakeApi(() => [{ type: "start", partial: msg() }, { type: "text_start", contentIndex: 0, partial }, { type: "text_delta", contentIndex: 0, delta: "hal", partial }, { type: "error", reason: "error", error: msg({ stopReason: "error", errorMessage: "429 rate limit" }) }]);
		const { src, marked } = source(slots("a", "b"));
		const events = await collect(withKeyFailover(api, src).streamSimple(model, { messages: [] } as any, {}));
		expect(calls).toHaveLength(1);
		expect(events.map((e) => e.type)).toEqual(["start", "text_start", "text_delta", "error"]);
		expect(marked).toEqual([]);
	});

	test("a non-refusal error before output is not switched", async () => {
		const { api, calls } = fakeApi(() => fail("500 upstream broke"));
		const { src } = source(slots("a", "b"));
		const r = await withKeyFailover(api, src).streamSimple(model, { messages: [] } as any, {}).result();
		expect(r.errorMessage).toBe("500 upstream broke");
		expect(calls).toHaveLength(1);
	});

	test("every key refuses: the last error surfaces and all are cooling", async () => {
		const { api, calls } = fakeApi(() => fail("429 rate limit"), () => 429);
		const { src, cd } = source(slots("a", "b"));
		const r = await withKeyFailover(api, src).streamSimple(model, { messages: [] } as any, {}).result();
		expect(r.stopReason).toBe("error");
		expect(calls).toHaveLength(2);
		expect(cd.get("c", "a")).toBeDefined();
		expect(cd.get("c", "b")).toBeDefined();
		// all cooling: an immediate error, no request, no hang
		const again = await withKeyFailover(api, src).streamSimple(model, { messages: [] } as any, {}).result();
		expect(again.stopReason).toBe("error");
		expect(again.errorMessage).toContain("cooling down");
		expect(calls).toHaveLength(2);
	});

	test("abort while switching stops before the next key", async () => {
		const ac = new AbortController();
		const { api, calls } = fakeApi(async (key) => {
			if (key === "sk-a-0000000000") { ac.abort(); return fail("429 rate limit"); }
			return ok();
		});
		const { src } = source(slots("a", "b"));
		const r = await withKeyFailover(api, src).streamSimple(model, { messages: [] } as any, { signal: ac.signal }).result();
		expect(calls).toHaveLength(1);
		expect(r.stopReason === "aborted" || r.stopReason === "error").toBe(true);
	});

	test("concurrent calls refused on the same key mark it once", async () => {
		const { api, calls } = fakeApi(async (key) => { await Bun.sleep(5); return key === "sk-a-0000000000" ? fail("429 rate limit") : ok(); });
		const { src, marked } = source(slots("a", "b"));
		const w = withKeyFailover(api, src);
		const rs = await Promise.all([1, 2, 3].map(() => w.streamSimple(model, { messages: [] } as any, {}).result()));
		expect(rs.every((r) => r.stopReason === "stop")).toBe(true);
		expect(marked).toEqual(["a"]);
		expect(calls.filter((c) => c.key === "sk-b-0000000000")).toHaveLength(3);
	});

	test("proxies: the key's own wins over the connection's; no proxy leaves fetch alone", async () => {
		const seen: unknown[] = [];
		const base = (async (_u: unknown, init?: { proxy?: unknown }) => { seen.push(init?.proxy ?? "none"); return new Response("x"); }) as unknown as typeof fetch;
		const { api, calls } = fakeApi(async (_k, o) => { await o?.fetch?.("http://x"); return ok(); });
		const { src } = source(slots("a", "b"), new Cooldowns(), { a: "http://own:1" }, "http://conn:2");
		const w = withKeyFailover(api, src);
		await w.streamSimple(model, { messages: [] } as any, { fetch: base }).result();
		src.cooldowns.mark("c", "a", 60_000);
		await w.streamSimple(model, { messages: [] } as any, { fetch: base }).result();
		expect(seen).toEqual(["http://own:1", "http://conn:2"].map(url => ({ url, respectNoProxy: false })));
		const { api: api2, calls: calls2 } = fakeApi(() => ok());
		await withKeyFailover(api2, source(slots("a")).src).streamSimple(model, { messages: [] } as any, {}).result();
		expect(calls2[0]!.fetch).toBeUndefined();
		expect(calls).toHaveLength(2);
	});

	test("a 200 stream whose error text echoes 'rate limit' does not switch", async () => {
		const { api, calls } = fakeApi(() => fail("stream failed: the user wrote 'rate limit 429 invalid api key'"), () => 200);
		const { src, marked } = source(slots("a", "b"));
		const r = await withKeyFailover(api, src).streamSimple(model, { messages: [] } as any, {}).result();
		expect(r.stopReason).toBe("error");
		expect(calls).toHaveLength(1);
		expect(marked).toEqual([]);
	});

	test("a model whose address is not the connection's: nothing is sent, no key, no proxy", async () => {
		const { api, calls } = fakeApi(() => ok());
		const { src } = source(slots("a"), new Cooldowns(), {}, "http://conn:2");
		const r = await withKeyFailover(api, { ...src, allows: (m) => m.baseUrl === "http://new" }).streamSimple(model, { messages: [] } as any, {}).result();
		expect(r.stopReason).toBe("error");
		expect(r.errorMessage).toContain("address changed");
		expect(calls).toHaveLength(0);
		const { withKeyImages } = await import("../src/connection-keys.ts");
		let imageCalls = 0;
		const images = withKeyImages({ generateImages: async () => { imageCalls++; return {} as any; } }, { ...src, allows: () => false });
		await expect(images.generateImages(model as any, { input: [] } as any, {})).rejects.toThrow("address changed");
		expect(imageCalls).toBe(0);
	});

	test("the caller's onResponse still runs", async () => {
		const { api } = fakeApi(() => ok(), () => 500);
		const got: number[] = [];
		await withKeyFailover(api, source(slots("a")).src).streamSimple(model, { messages: [] } as any, { onResponse: (r) => { got.push(r.status); } }).result();
		expect(got).toEqual([500]);
	});
});

describe("every key cooling down", () => {
	const cooling = (cd: Cooldowns, ms: number) => {
		cd.mark("c", "a", ms);
		cd.mark("c", "b", ms);
	};
	const pausedError = async (cd: Cooldowns) => {
		const { api, calls } = fakeApi(() => ok());
		const r = await withKeyFailover(api, source(slots("a", "b"), cd).src).streamSimple(model, { messages: [] } as any, {}).result();
		expect(calls).toHaveLength(0);
		expect(r.stopReason).toBe("error");
		expect(r.errorMessage).toContain("rate limit");
		expect(r.errorMessage).toContain("cooling down");
		return r;
	};

	test("the error keeps 'rate limit', the time the first key is free and that time as a field", async () => {
		const cd = new Cooldowns();
		cooling(cd, 30 * 60_000);
		const r = await pausedError(cd);
		// USAGE_LIMIT_RE in goals.ts still reads a usage limit rather than a plain block.
		expect(/rate[\s_-]?limit/i.test(r.errorMessage ?? "")).toBe(true);
		const soonest = Math.min(cd.get("c", "a")!, cd.get("c", "b")!);
		expect(r.errorMessage).toContain(`${new Date(soonest).toISOString().slice(11, 16)} UTC`);
		// The same time travels as a field, which is what the retry decision reads.
		expect((r as unknown as Record<string, unknown>).keysFreeAt).toBe(soonest);
	});

	test("a pause longer than the retry backoff covers is permanent; a 60 s rate limit is still retried", async () => {
		const long = new Cooldowns();
		cooling(long, COOLDOWN_MS.quota);
		expect(classifyUpstreamError(await pausedError(long))).toBe("permanent");

		const auth = new Cooldowns();
		cooling(auth, COOLDOWN_MS.auth);
		expect(classifyUpstreamError(await pausedError(auth))).toBe("permanent");

		// 60 s of a rate-limit pause ends within the 90 s of backoff DEFAULT_UPSTREAM_RETRY waits out.
		const short = new Cooldowns();
		cooling(short, COOLDOWN_MS.rate);
		expect(classifyUpstreamError(await pausedError(short))).toBe("transient");

		// A provider's own text that merely mentions a cool-down is classified as before.
		const plain = msg({ stopReason: "error", errorMessage: "Every API key of this connection is cooling down (the first is free again at 12:34 UTC)." });
		expect(classifyUpstreamError(plain)).toBe("unknown");
	});
});

describe("every key cooling down through the retry wrapper", () => {
	// The real policy's 90 s of backoff, with a sleep that returns at once, so the waits can be read back.
	const run = async (cd: Cooldowns) => {
		const slots: KeySlot[] = ["a", "b"].map((id) => ({ id, key: `sk-${id}-0000000000` }));
		const failover = withKeyFailover({ stream: () => { throw new Error("no request expected"); }, streamSimple: () => { throw new Error("no request expected"); } } as any,
			{ scope: "c", slots: async () => slots, proxyFor: () => undefined, cooldowns: cd });
		const waits: number[] = [];
		const retried = withUpstreamRetry(((m: any, c: any, o: any) => failover.streamSimple(m, c, o)) as any,
			{ ...DEFAULT_UPSTREAM_RETRY, sleep: async (ms: number) => { waits.push(ms); } });
		const result = await (await (retried as any)(model, { messages: [] }, {})).result();
		return { result, waits };
	};

	test("a cool-down of 10 or 30 minutes is not waited out", async () => {
		for (const ms of [COOLDOWN_MS.auth, COOLDOWN_MS.quota, 24 * 60 * 60_000]) {
			const cd = new Cooldowns();
			cd.mark("c", "a", ms);
			cd.mark("c", "b", ms);
			const { result, waits } = await run(cd);
			expect([ms, waits]).toEqual([ms, []]);
			expect(result.stopReason).toBe("error");
			expect(result.errorMessage).toContain("rate limit");
		}
	});

	test("a 60 s rate-limit pause still gets the retries, so the key is free when they are over", async () => {
		const cd = new Cooldowns();
		cd.mark("c", "a", COOLDOWN_MS.rate);
		cd.mark("c", "b", COOLDOWN_MS.rate);
		const { waits } = await run(cd);
		expect(waits.length).toBeGreaterThan(0);
	});
});
