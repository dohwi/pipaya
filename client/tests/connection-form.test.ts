import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { ALL_LEVELS, applyMatch, isMissingRow, mergeDiscovered, connectionPayload, isLastLevel, collectModels, formFromProvider, headerError, ctxLabel, newForm, newRow, shownLevels, slug, snapshot, toggleLevel, type Form, type Row } from "../src/lib/connection-form";
import { setLang } from "../src/lib/i18n";
import type { CatalogModel, CustomProvider } from "../src/lib/types";

beforeEach(() => setLang("ko"));
afterAll(() => setLang("en"));

const filled = (over: Partial<Form> = {}): Form => ({ ...newForm(), name: "Proxy", id: "proxy", baseUrl: "http://x/v1", ...over });
const row = (over = {}) => ({ ...newRow(), id: "m1", ...over });
const none = () => undefined;

describe("connection id", () => {
	test("slug lowercases, starts with a letter and drops trailing dashes", () => {
		expect(slug("My Proxy!")).toBe("my-proxy");
		expect(slug("123 abc")).toBe("abc");
		expect(slug("a--")).toBe("a");
		expect(slug("x".repeat(100))).toHaveLength(64);
	});
	test("header checks name, id and address in that order", () => {
		expect(headerError(filled())).toBeNull();
		expect(headerError(filled({ name: " " }))).toContain("이름");
		expect(headerError(filled({ id: "9bad" }))).toContain("ID");
		expect(headerError(filled({ baseUrl: "" }))).toContain("Endpoint");
	});
});

describe("manual upstream import", () => {
	test("keep tuned and disabled rows, update availability, don't drop manual IDs, and allow deleting everything", () => {
		const f = filled({ isNew: false, modelRevision: "version", rows: [row({ upstreamId: "m1", disabled: true, name: "Tuned", unavailable: true }),
			row({ id: "gone", upstreamId: "gone" }), row({ id: "manual" }), newRow()] });
		const payload = () => {
			const res = collectModels(f, true, none, false);
			if ("error" in res) throw new Error(res.error);
			return connectionPayload(f, res.out);
		};
		expect(mergeDiscovered(f, [{ id: "m1", name: "Server" }, { id: "new" }, { id: "new" }], none)).toEqual({ added: 1, gone: 1, skipped: 0 });
		expect(payload()).toMatchObject({ missingModels: ["gone"], models: [
			{ id: "m1", disabled: true, name: "Tuned", fromUpstream: true }, { id: "gone", fromUpstream: true }, { id: "manual" }, { id: "new", fromUpstream: true },
		] });
		f.rows[1]!.id = "renamed";
		expect(payload().models[1]).not.toHaveProperty("fromUpstream");
		expect(payload().missingModels).toEqual([]);
		expect(isMissingRow(f.rows[1]!)).toBe(false);
		mergeDiscovered(f, [{ id: "m1" }, { id: "new" }], none);
		expect(payload().missingModels).toEqual([]);
		f.rows[1]!.id = "gone";
		expect(isMissingRow(f.rows[1]!)).toBe(true);
		expect(payload().missingModels).toEqual(["gone"]);
		f.baseUrl += "/another";
		expect(payload().missingModels).toBeUndefined();
		f.rows = [];
		expect(payload().models).toEqual([]);
	});
	test("discovery does not require a new server unless it must persist availability", () => {
		for (const isNew of [true, false]) {
			const form = filled({ isNew, rows: [row({ upstreamId: "m1" })] });
			mergeDiscovered(form, [{ id: "m1" }], none);
			expect(connectionPayload(form, [])).not.toHaveProperty("missingModels");
			mergeDiscovered(form, [], none);
			expect(connectionPayload(form, []).missingModels).toEqual(["m1"]);
		}
		const old = formFromProvider({ ...connectionPayload(filled(), []), id: "p", configured: true, hasStoredKey: false, keys: [],
			models: [{ id: "m1", fromUpstream: true, unavailable: true, contextWindow: 8192, maxTokens: 1024, reasoning: false, vision: false }] });
		mergeDiscovered(old, [{ id: "m1" }], none);
		expect(connectionPayload(old, []).missingModels).toEqual([]);
		old.rows = [];
		expect(connectionPayload(old, [])).not.toHaveProperty("missingModels");
	});
	test("only existing connections send back the revision the editor opened", () => {
		const original = { ...filled(), modelRevision: "version", rows: [] };
		expect(connectionPayload(original, [])).not.toHaveProperty("modelRevision");
		const p: CustomProvider = { ...connectionPayload(original, []), id: "p", models: [], keys: [], configured: true, hasStoredKey: false, modelRevision: "version" };
		expect(connectionPayload(formFromProvider(p), []).modelRevision).toBe("version");
		delete p.modelRevision;
		expect(connectionPayload(formFromProvider(p), [])).not.toHaveProperty("modelRevision");
	});
	test("import fills available slots but never builds an unsavable 101-row draft", () => {
		const f = filled({ rows: [row({ id: "manual" })] });
		expect(mergeDiscovered(f, Array.from({ length: 100 }, (_, i) => ({ id: `model-${i}` })), none)).toEqual({ added: 99, gone: 0, skipped: 1 });
		expect(f.rows).toHaveLength(100);
	});
});

describe("collecting models", () => {
	test("a valid row becomes a payload with trimmed fields", () => {
		const f = filled({ rows: [row({ name: " Nice ", id: " m1 " })] });
		const res = collectModels(f, true, none, false);
		expect(res).toEqual({ out: [{ id: "m1", name: "Nice", contextWindow: 128000, maxTokens: 8192, reasoning: false, vision: false }] });
	});
	test("catalogId follows the match, and 'manual' is only recorded once the catalog loaded", () => {
		const f = filled({ rows: [row()] });
		expect((collectModels(f, true, () => "a/b", false) as any).out[0].catalogId).toBe("a/b");
		expect((collectModels(f, true, none, true) as any).out[0].catalogId).toBeNull();
		expect("catalogId" in (collectModels(f, true, none, false) as any).out[0]).toBe(false);
	});
	test("thinking levels are kept in canonical order and only when reasoning", () => {
		const f = filled({ rows: [row({ reasoning: true, thinkingLevels: ["high", "low"] }), row({ id: "m2", reasoning: false, thinkingLevels: ["low"] })] });
		const out = (collectModels(f, true, none, false) as any).out;
		expect(out[0].thinkingLevels).toEqual(["low", "high"]);
		expect("thinkingLevels" in out[1]).toBe(false);
	});
	test("strict reports the model to fix; lenient skips a blank one", () => {
		const f = filled({ rows: [row(), newRow()] });
		expect(collectModels(f, true, none, false)).toMatchObject({ at: 1 });
		expect((collectModels(f, false, none, false) as any).out).toHaveLength(1);
	});
	test("limits are validated", () => {
		const bad = (over: object) => collectModels(filled({ rows: [row(over)] }), true, none, false);
		expect(bad({ contextWindow: "100" })).toHaveProperty("error");
		expect(bad({ maxTokens: "0" })).toHaveProperty("error");
		expect(bad({ contextWindow: "1000", maxTokens: "2000" })).toHaveProperty("error");
		expect(bad({ contextWindow: "1.5" })).toHaveProperty("error");
	});
	test("duplicate ids are rejected", () => {
		expect(collectModels(filled({ rows: [row(), row()] }), true, none, false)).toHaveProperty("error");
	});
});

describe("catalog match and editing", () => {
	const c = { id: "a/b", name: "b", contextWindow: 1000, maxTokens: 5000, reasoning: true, vision: true } as CatalogModel;
	test("a match fills limits (output capped by context) and capabilities", () => {
		const r = row({ thinkingLevels: ["low"] });
		applyMatch(r, c);
		expect(r).toMatchObject({ catalogId: "a/b", contextWindow: "1000", maxTokens: "1000", reasoning: true, vision: true, thinkingLevels: [] });
		applyMatch(r, null);
		expect(r.catalogId).toBeNull();
	});
	test("an edited provider round-trips and is clean until changed", () => {
		const p = { id: "p", name: "P", baseUrl: "http://x", api: "openai-completions", authRequired: false, models: [{ id: "m", contextWindow: 4096, maxTokens: 512, reasoning: false, vision: false }] } as unknown as CustomProvider;
		const f = formFromProvider(p);
		const before = snapshot(f);
		expect(f.isNew).toBe(false);
		expect(f.rows[0]).toMatchObject({ id: "m", contextWindow: "4096", name: "" });
		expect(snapshot(f)).toBe(before);
		f.rows[0]!.vision = true;
		expect(snapshot(f)).not.toBe(before);
	});
	test("model meta summarises context and capabilities", () => {
		expect(ctxLabel(row({ contextWindow: "128000", reasoning: true }))).toBe("128k");
		expect(ctxLabel(row({ contextWindow: "abc" }))).toBe("");
	});
});

describe("a model's starting strength", () => {
	test("is sent only for a reasoning chat model", () => {
		const f = filled({ rows: [row({ reasoning: true, defaultThinkingLevel: "high" }), row({ id: "m2", reasoning: false, defaultThinkingLevel: "low" }), row({ id: "m3", reasoning: true, imageGeneration: true, defaultThinkingLevel: "low" })] });
		const out = (collectModels(f, true, none, true) as any).out;
		expect(out.map((m: any) => m.defaultThinkingLevel)).toEqual(["high", undefined, undefined]);
	});
	test("is dropped when the model's own strengths do not include it", () => {
		const f = filled({ rows: [row({ reasoning: true, thinkingLevels: ["low", "high"] as any, defaultThinkingLevel: "max" })] });
		expect("defaultThinkingLevel" in (collectModels(f, true, none, true) as any).out[0]).toBe(false);
	});
	test("survives a round trip through the dialog's form", () => {
		const p = { id: "p", name: "P", baseUrl: "http://x", api: "openai-completions", authRequired: false, models: [{ id: "m", contextWindow: 4096, maxTokens: 512, reasoning: true, vision: false, defaultThinkingLevel: "low" }] } as unknown as CustomProvider;
		expect(formFromProvider(p).rows[0]!.defaultThinkingLevel).toBe("low");
	});
	test("is dropped when a match is picked whose catalog does not offer it", () => {
		const r = row({ reasoning: true, defaultThinkingLevel: "minimal" as const });
		applyMatch(r, { id: "a/b", name: "b", contextWindow: 1000, maxTokens: 500, reasoning: true, vision: true, image: false, levels: ["low", "high"] } as CatalogModel);
		expect(r.defaultThinkingLevel).toBeUndefined();
	});
});

describe("image generation models", () => {
	const img: CatalogModel = { id: "google/gemini-3.1-flash-image", name: "Gemini Image", contextWindow: 65536, maxTokens: 32768, reasoning: false, vision: true, image: true, levels: [] };
	test("matching an image model in the catalog turns image generation on, and a text model turns it off", () => {
		const r = row({ reasoning: true });
		applyMatch(r, img);
		expect(r.imageGeneration).toBe(true);
		expect(r.reasoning).toBe(false);
		applyMatch(r, { ...img, image: false });
		expect(r.imageGeneration).toBe(false);
	});
	test("the payload carries the flag and never reasoning", () => {
		const out = collectModels(filled({ rows: [row({ imageGeneration: true, reasoning: true, thinkingLevels: ["low"] })] }), true, none, true);
		expect("out" in out && out.out[0]).toMatchObject({ imageGeneration: true, reasoning: false });
		expect("out" in out && "thinkingLevels" in out.out[0]!).toBe(false);
	});
	test("the image API override round-trips, auto omits it, and text models never send it", () => {
		const f = filled({ rows: [row({ imageGeneration: true, imageApi: "openai-images" }), row({ id: "auto", imageGeneration: true }), row({ id: "text", imageApi: "openrouter-images" })] });
		const result = collectModels(f, true, none, false);
		if (!("out" in result)) throw new Error("invalid fixture");
		expect(result.out.map((m) => m.imageApi)).toEqual(["openai-images", undefined, undefined]);
		const restored = formFromProvider({ ...f, models: result.out, configured: true, hasStoredKey: false });
		expect(restored.rows[0]?.imageApi).toBe("openai-images");
	});
	test("a text model's payload has no flag", () => {
		const out = collectModels(filled({ rows: [row()] }), true, none, true);
		expect("out" in out && "imageGeneration" in out.out[0]!).toBe(false);
	});
});

describe("reasoning strengths of a matched model", () => {
	const c = { id: "anthropic/claude-haiku-5.5", name: "Haiku 5.5", contextWindow: 1e6, maxTokens: 1e5, reasoning: true, vision: true, image: false, levels: ["low", "medium", "high", "xhigh", "max"] } as CatalogModel;
	test("no own list: the matched catalog's strengths are shown", () => {
		expect(shownLevels(row(), c)).toEqual(["low", "medium", "high", "xhigh", "max"]);
		expect(shownLevels(row(), null)).toEqual([]);
	});
	test("the own list wins over the catalog, in canonical order", () => {
		expect(shownLevels(row({ thinkingLevels: ["high", "low"] }), c)).toEqual(["low", "high"]);
	});
	test("narrowing a matched model records the owner's own list", () => {
		const r = row();
		toggleLevel(r, c, "xhigh");
		expect(r.thinkingLevels).toEqual(["low", "medium", "high", "max"]);
		toggleLevel(r, c, "max");
		expect(r.thinkingLevels).toEqual(["low", "medium", "high"]);
	});
	test("picking the catalog's levels again means 'follow the catalog' (an empty list)", () => {
		const r = row({ thinkingLevels: ["low", "medium", "high", "max"] });
		toggleLevel(r, c, "xhigh");
		expect(r.thinkingLevels).toEqual([]);
	});
	test("switching a level off drops a default that lives on it", () => {
		const r = row({ defaultThinkingLevel: "max" as const });
		toggleLevel(r, c, "max");
		expect(r.defaultThinkingLevel).toBeUndefined();
		const kept = row({ defaultThinkingLevel: "high" as const });
		toggleLevel(kept, c, "max");
		expect(kept.defaultThinkingLevel).toBe("high");
	});
	test("a matched model keeps its last strength: it cannot be switched off into 'everything back on'", () => {
		const r = row({ thinkingLevels: ["high"] as any });
		expect(isLastLevel(r, c, "high")).toBe(true);
		expect(isLastLevel(r, c, "low")).toBe(false);
		toggleLevel(r, c, "high");
		expect(r.thinkingLevels).toEqual(["high"]);
		expect(isLastLevel(row({ thinkingLevels: ["high"] as any }), null, "high")).toBe(false);
	});
	test("an unmatched model keeps today's behaviour: on/off, and empty when none is left", () => {
		const r = row();
		toggleLevel(r, null, "max");
		expect(r.thinkingLevels).toEqual(["max"]);
		toggleLevel(r, null, "max");
		expect(r.thinkingLevels).toEqual([]);
	});
});

describe("thinking levels", () => {
	test("every strength the server accepts is offered on the chips, weakest first", () => {
		// The server pins this list to pi-ai's own set (server/test/thinking.test.ts); a new level there lands here.
		expect(ALL_LEVELS).toEqual(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
	});
});

test("new-chat speed round-trips only for direct OpenRouter text models, independent of thinking", () => {
	const f = filled({ baseUrl: "https://openrouter.ai/api/v1", rows: [row({ defaultServiceTier: "default", reasoning: false })] });
	const render = () => (collectModels(f, true, none, false) as { out: CustomProvider["models"] }).out;
	expect(render()[0]?.defaultServiceTier).toBe("default");
	expect(formFromProvider({ ...f, models: render() } as unknown as CustomProvider).rows[0]?.defaultServiceTier).toBe("default");
	f.rows[0]!.imageGeneration = true;
	expect(render()[0]).not.toHaveProperty("defaultServiceTier");
	f.rows[0]!.imageGeneration = false; f.baseUrl = "https://openrouter.ai.proxy.invalid/api/v1";
	expect(render()[0]).not.toHaveProperty("defaultServiceTier");
});

test("a proxy model's speeds round-trip only on an OpenAI-format connection that is not OpenRouter", () => {
	const f = filled({ baseUrl: "http://127.0.0.1:8317/v1", rows: [row({ serviceTiers: ["priority"], defaultServiceTier: "priority" })] });
	const render = () => (collectModels(f, true, none, false) as { out: CustomProvider["models"] }).out[0];
	expect(render()).toMatchObject({ serviceTiers: ["priority"], defaultServiceTier: "priority" });
	expect(formFromProvider({ ...f, models: [render()] } as unknown as CustomProvider).rows[0]).toMatchObject({ serviceTiers: ["priority"], defaultServiceTier: "priority" });
	// a starting speed the model does not list would never be reachable
	f.rows[0]!.defaultServiceTier = "ultrafast";
	expect(render()).not.toHaveProperty("defaultServiceTier");
	f.rows[0]!.defaultServiceTier = "default";
	expect(render()?.defaultServiceTier).toBe("default");
	f.api = "anthropic-messages";
	expect(render()).not.toHaveProperty("serviceTiers");
	expect(render()).not.toHaveProperty("defaultServiceTier");
	f.api = "openai-completions"; f.baseUrl = "https://openrouter.ai/api/v1";
	expect(render()).not.toHaveProperty("serviceTiers");
	f.baseUrl = "http://127.0.0.1:8317/v1"; f.rows[0]!.imageGeneration = true;
	expect(render()).not.toHaveProperty("serviceTiers");
});

test("a matched proxy model follows the catalog's speeds until a list of its own, and an empty list means none", () => {
	const f = filled({ baseUrl: "http://127.0.0.1:8317/v1", rows: [row({ defaultServiceTier: "priority" })] });
	const matched = () => "openai/gpt-x";
	const render = (hit: (r: Row) => string | undefined = matched) => (collectModels(f, true, hit, true) as { out: CustomProvider["models"] }).out[0];
	// following the catalog: no list is sent, the starting speed is kept for the server to check against the catalog
	expect(render()).toMatchObject({ catalogId: "openai/gpt-x", defaultServiceTier: "priority" });
	expect(render()).not.toHaveProperty("serviceTiers");
	// without a match and a list there is nothing to follow
	expect(render(none)).not.toHaveProperty("defaultServiceTier");
	f.rows[0]!.serviceTiers = [];
	expect(render()).toMatchObject({ serviceTiers: [] });
	expect(render()).not.toHaveProperty("defaultServiceTier");
	expect(formFromProvider({ ...f, models: [render()] } as unknown as CustomProvider).rows[0]?.serviceTiers).toEqual([]);
});

describe("request limits (maxConcurrent)", () => {
	test("parseLimit: empty = none, 1..64 whole numbers ok, anything else invalid", async () => {
		const { parseLimit, MAX_CONCURRENT } = await import("../src/lib/connection-form");
		expect(parseLimit("")).toBeUndefined();
		expect(parseLimit("  ")).toBeUndefined();
		expect(parseLimit("1")).toBe(1);
		expect(parseLimit(" 2 ")).toBe(2);
		expect(parseLimit(String(MAX_CONCURRENT))).toBe(MAX_CONCURRENT);
		for (const bad of ["0", "-1", "1.5", "65", "abc", "1e1", "0x2"]) expect(parseLimit(bad)).toBeNull();
	});
	test("an invalid connection limit is a header error; empty or valid is fine", () => {
		expect(headerError(filled({ maxConcurrent: "" }))).toBeNull();
		expect(headerError(filled({ maxConcurrent: "2" }))).toBeNull();
		expect(headerError(filled({ maxConcurrent: "0" }))).toContain("동시 요청 수");
	});
	test("a model limit is sent only when set, and an invalid one points at its row", () => {
		const f = filled({ rows: [row({ maxConcurrent: "1" }), row({ id: "m2" })] });
		const out = (collectModels(f, true, none, false) as any).out;
		expect(out[0].maxConcurrent).toBe(1);
		expect("maxConcurrent" in out[1]).toBe(false);
		expect(collectModels(filled({ rows: [row(), row({ id: "m2", maxConcurrent: "0" })] }), true, none, false)).toMatchObject({ at: 1 });
	});
	test("round-trips through formFromProvider and makes the form dirty", () => {
		const p = { id: "p", name: "P", baseUrl: "http://x/v1", api: "openai-completions", authRequired: false, maxConcurrent: 2, configured: true, hasStoredKey: false,
			models: [{ id: "m", contextWindow: 1000, maxTokens: 100, reasoning: false, vision: false, maxConcurrent: 1 }] } as CustomProvider;
		const f = formFromProvider(p);
		expect(f.maxConcurrent).toBe("2");
		expect(f.keyRoundRobin).toBe(false);
		expect(formFromProvider({ ...p, keyRoundRobin: true }).keyRoundRobin).toBe(true);
		expect(f.rows[0]!.maxConcurrent).toBe("1");
		expect(formFromProvider({ ...p, maxConcurrent: undefined }).maxConcurrent).toBe("");
		const before = snapshot(f);
		f.maxConcurrent = "3";
		expect(snapshot(f)).not.toBe(before);
	});
});

describe("a model's own compaction settings", () => {
	test("only set fields are sent, an empty or image model's are dropped, and they round-trip", () => {
		const own = { auto: false, thresholdPercent: 60, model: { provider: "p", model: "light" } };
		const f = filled({ rows: [row({ compaction: own }), row({ id: "m2", compaction: { keepRecentTokens: undefined } }), row({ id: "img", imageGeneration: true, compaction: { auto: true } })] });
		const out = (collectModels(f, true, none, false) as any).out;
		expect(out[0].compaction).toEqual(own);
		expect("compaction" in out[1]).toBe(false);
		expect("compaction" in out[2]).toBe(false);
		const p = { id: "p", name: "P", baseUrl: "http://x/v1", api: "openai-completions", authRequired: false, configured: true, hasStoredKey: false,
			models: [{ id: "m", contextWindow: 1000, maxTokens: 100, reasoning: false, vision: false, compaction: own }] } as CustomProvider;
		const back = formFromProvider(p);
		expect(back.rows[0]!.compaction).toEqual(own);
		expect(back.rows[0]!.compaction).not.toBe(own); // a copy: editing the form never changes the loaded provider
		const before = snapshot(back);
		back.rows[0]!.compaction = { ...own, thresholdPercent: 70 };
		expect(snapshot(back)).not.toBe(before);
	});
});

describe("connection keys and proxy", () => {
	const provider = (over: Partial<CustomProvider> = {}): CustomProvider => ({ id: "p", name: "P", baseUrl: "http://x/v1", api: "openai-completions", authRequired: true, models: [], configured: true, hasStoredKey: true, ...over });
	test("an older server without keys gives an empty list", async () => {
		const f = formFromProvider(provider());
		expect(f.keys).toEqual([]);
		expect(f.proxy).toBe("");
	});
	test("saved keys keep id, hint, cool-down and the masked proxy; the payload never carries a secret it did not get", async () => {
		const { keysPayload } = await import("../src/lib/connection-form");
		const f = formFromProvider(provider({ proxy: "http://u:********@h:1", keys: [{ id: "primary", hint: "…abcd", primary: true }, { id: "k1", label: "B", hint: "…efgh", proxy: "http://h:2", coolingUntil: 5 }] }));
		expect(f.proxy).toBe("http://u:********@h:1");
		expect(f.keys.map((k) => [k.id, k.label, k.hint, k.coolingUntil])).toEqual([["primary", "", "…abcd", undefined], ["k1", "B", "…efgh", 5]]);
		expect(keysPayload(f)).toEqual([{ id: "primary", proxy: "" }, { id: "k1", label: "B", proxy: "http://h:2" }]);
	});
	test("a saved secret shows as dots plus its known ending", async () => {
		const { savedSecretMask } = await import("../src/lib/connection-form");
		expect(savedSecretMask("…9181")).toBe("••••••••9181");
		expect(savedSecretMask("…")).toBe("••••••••"); // a short key has no ending to show
		expect(savedSecretMask()).toBe("••••••••");
	});
	test("per-key limits follow the key id, mark edits and clear explicitly", async () => {
		const { keysPayload, keysError, moveKey, newKeyRow } = await import("../src/lib/connection-form");
		const f = formFromProvider(provider({ keys: [{ id: "primary", hint: "…abcd", maxConcurrent: 3 }, { id: "b", hint: "…efgh", maxConcurrent: 5 }] }));
		expect(f.keys.map(k => k.maxConcurrent)).toEqual(["3", "5"]);
		f.baseUrl = "https://new.example.test";
		f.keys[0]!.key = "replacement";
		expect(keysPayload(f)[0]).toMatchObject({ id: "primary", key: "replacement", maxConcurrent: 3 });
		moveKey(f, 1, -1);
		const before = snapshot(f);
		f.keys[0]!.maxConcurrent = "";
		expect(snapshot(f)).not.toBe(before);
		f.keys[1]!.maxConcurrent = "2";
		f.keys.push({ ...newKeyRow(), key: "fixture", maxConcurrent: "64" });
		expect(keysPayload(f).map(k => [k.id, k.maxConcurrent])).toEqual([["b", null], ["primary", 2], [undefined, 64]]);
		for (const bad of ["0", "65", "1.5", "-1"]) {
			f.keys[1]!.maxConcurrent = bad;
			expect(keysError(f)).toContain("2번째");
		}
	});
	test("a new primary cap goes with its key only when authentication is on", async () => {
		const { initialKey, keysError } = await import("../src/lib/connection-form");
		const f = filled({ authRequired: true, primaryLimit: "3" });
		expect(keysError(f)).toContain("1번째");
		f.apiKey = "fixture";
		expect(initialKey(f)).toEqual({ id: "primary", key: "fixture", maxConcurrent: 3 });
		f.primaryLimit = "65";
		expect(keysError(f)).toContain("1번째");
		f.authRequired = false;
		expect(initialKey(f)).toBeUndefined();
		expect(keysError(f)).toBeNull();
	});
	test("only creation is guarded and older servers reject the new fields without an unsafe retry", async () => {
		const { connectionPayload, unsupportedKeySettings } = await import("../src/lib/connection-form");
		const fresh = filled({ authRequired: true, apiKey: "fixture", primaryLimit: "5", maxConcurrent: "9" });
		expect(connectionPayload(fresh, [])).toMatchObject({ createOnly: true, maxConcurrent: 9, keys: [{ id: "primary", key: "fixture", maxConcurrent: 5 }] });
		fresh.authRequired = false;
		expect(connectionPayload(fresh, [])).not.toHaveProperty("keys");
		const edit = formFromProvider(provider({ keys: [{ id: "primary", hint: "…abcd" }] }));
		expect(connectionPayload(edit, [])).not.toHaveProperty("createOnly");
		expect(connectionPayload(edit, [])).not.toHaveProperty("keyRoundRobin");
		const rotating = formFromProvider(provider({ keyRoundRobin: true }));
		rotating.keyRoundRobin = false;
		expect(connectionPayload(rotating, []).keyRoundRobin).toBe(false);
		expect(connectionPayload(edit, []).keys).toEqual([{ id: "primary", proxy: "" }]);
		expect(unsupportedKeySettings("body/createOnly schema is false; body must not have additional properties")).toBe(true);
		expect(unsupportedKeySettings("body/missingModels schema is false")).toBe(true);
		expect(unsupportedKeySettings("body/keys/1/maxConcurrent schema is false")).toBe(true);
		expect(unsupportedKeySettings("body/keys/1/maxConcurrent must be integer")).toBe(false);
	});
	test("moving keys stays in range", async () => {
		const { moveKey, newKeyRow } = await import("../src/lib/connection-form");
		const f = filled({ keys: [{ ...newKeyRow(), label: "a" }, { ...newKeyRow(), label: "b" }, { ...newKeyRow(), label: "c" }] });
		moveKey(f, 0, -1);
		moveKey(f, 2, 1);
		expect(f.keys.map((k) => k.label)).toEqual(["a", "b", "c"]);
		moveKey(f, 2, -1);
		moveKey(f, 0, 1);
		expect(f.keys.map((k) => k.label)).toEqual(["c", "a", "b"]);
	});
	test("proxy and key checks", async () => {
		const { keysError, proxyError, newKeyRow } = await import("../src/lib/connection-form");
		expect(proxyError("")).toBeNull();
		expect(proxyError("  ")).toBeNull();
		expect(proxyError("http://user:pass@host:8080")).toBeNull();
		expect(proxyError("https://[::1]:3128")).toBeNull();
		expect(proxyError("http://u:********@h:1")).toBeNull();
		expect(proxyError("socks5://h:1")).toContain("http");
		expect(proxyError("host:8080")).toContain("형식");
		expect(proxyError("http://h:1/path")).toContain("형식");
		expect(keysError(filled({ keys: [{ ...newKeyRow() }] }))).toContain("1번째");
		expect(keysError(filled({ keys: [{ ...newKeyRow(), id: "k1" }] }))).toBeNull(); // a saved key needs no secret
		expect(keysError(filled({ keys: [{ ...newKeyRow(), key: "sk", proxy: "ftp://h" }] }))).toContain("1번째 API 키");
		expect(keysError(filled({ proxy: "socks5://h:1" }))).toContain("http");
	});
	test("editing a key or the proxy makes the form dirty; a cool-down does not", () => {
		const f = formFromProvider(provider({ keys: [{ id: "k1", hint: "…efgh" }] }));
		const before = snapshot(f);
		f.keys[0]!.coolingUntil = 99;
		expect(snapshot(f)).toBe(before);
		f.keys[0]!.label = "x";
		expect(snapshot(f)).not.toBe(before);
		const g = formFromProvider(provider());
		const b2 = snapshot(g);
		g.proxy = "http://h:1";
		expect(snapshot(g)).not.toBe(b2);
	});
});
