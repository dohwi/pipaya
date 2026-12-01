import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { compileModule } from "svelte/compiler";
import ts from "typescript";
import { deleteMemoryDraft, forgetMemoryDraft, memoryDrafts, releaseMemoryDraft, setMemoryDraft } from "../src/lib/composer/memory-drafts";
import { forgetAttachments, saveAttachments, useAttachmentStore } from "../src/lib/composer/saved-attachments";
import { forgetDraft, MAX_CHARS, MAX_DRAFTS, resetDraftCache, saveDraft } from "../src/lib/composer/saved-drafts";

type DS = typeof import("../src/lib/composer/draft-state.svelte");
let ds: DS;

// Compile runes at load time so the tracker shares module instances with the plain-TS draft modules.
beforeAll(async () => {
	Bun.plugin({
		name: "svelte-runes-ts",
		setup(b) {
			b.onLoad({ filter: /\.svelte\.ts$/ }, async ({ path }) => {
				const source = ts.transpileModule(await Bun.file(path).text(), { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext } }).outputText;
				return { contents: compileModule(source, { filename: path, generate: "client" }).js.code, loader: "js" };
			});
		},
	});
	ds = await import("../src/lib/composer/draft-state.svelte");
});

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const image = { id: "i1", name: "dot.png", preview: `data:image/png;base64,${PNG}`, data: PNG, mimeType: "image/png" };
const mem = (o: Partial<{ text: string; reply: { text: string } | null; attachments: any[]; files: any[] }> = {}) => ({ text: "", reply: null, attachments: [], files: [], ...o });

const ls = new Map<string, string>();
let idb: Map<string, unknown>;
let failEntries = false;
let gate: Promise<void> | null = null;

beforeEach(() => {
	ls.clear();
	(globalThis as any).localStorage = { getItem: (k: string) => ls.get(k) ?? null, setItem: (k: string, v: string) => void ls.set(k, v), removeItem: (k: string) => void ls.delete(k) };
	idb = new Map();
	failEntries = false;
	gate = null;
	ds?.resetDraftState();
	resetDraftCache();
	for (const k of [...memoryDrafts.keys()]) releaseMemoryDraft(k);
	useAttachmentStore({
		get: async (k) => idb.get(k) ?? null,
		put: async (k, v) => void idb.set(k, structuredClone(v)),
		delete: async (k) => void idb.delete(k),
		entries: async () => {
			if (failEntries) throw new Error("idb");
			if (gate) await gate;
			return [...idb.entries()];
		},
	});
});
const tick = () => new Promise((r) => setTimeout(r, 0));

afterAll(() => {
	ds?.resetDraftState();
	resetDraftCache();
	for (const k of [...memoryDrafts.keys()]) releaseMemoryDraft(k);
});

describe("draft state", () => {
	test("saved text, reply; empty and whitespace do not count", () => {
		saveDraft("a", "hi", null);
		saveDraft("b", "  \n", null);
		saveDraft("c", "", { text: "q" });
		saveDraft("d", "", null);
		ds.initDraftState();
		expect([ds.hasDraft("a"), ds.hasDraft("b"), ds.hasDraft("c"), ds.hasDraft("d")]).toEqual([true, false, true, false]);
	});

	test("saveDraft/forgetDraft update at once", () => {
		ds.initDraftState();
		saveDraft("a", "x", null);
		expect(ds.hasDraft("a")).toBe(true);
		forgetDraft("a");
		expect(ds.hasDraft("a")).toBe(false);
	});

	test("attachment-only: hydrated from storage", async () => {
		await saveAttachments("a", [image], []);
		ds.initDraftState();
		await tick();
		expect(ds.hasDraft("a")).toBe(true);
	});

	test("hydration does not resurrect a key forgotten after the scan started", async () => {
		await saveAttachments("a", [image], []);
		let open!: () => void;
		gate = new Promise((r) => (open = r));
		ds.initDraftState();
		forgetAttachments("a");
		open();
		await tick();
		await tick();
		expect(ds.hasDraft("a")).toBe(false);
	});

	test("hydration keeps an attachment saved after the scan started", async () => {
		let open!: () => void;
		gate = new Promise((r) => (open = r));
		ds.initDraftState();
		await saveAttachments("a", [image], []);
		open();
		await tick();
		await tick();
		expect(ds.hasDraft("a")).toBe(true);
	});

	test("IDB error gives no attachment drafts", async () => {
		failEntries = true;
		saveDraft("t", "x", null);
		ds.initDraftState();
		await tick();
		expect(ds.hasDraft("t")).toBe(true);
		expect(ds.hasDraft("zzz")).toBe(false);
	});

	test("memory draft: non-empty rules and deleteMemoryDraft", () => {
		ds.initDraftState();
		setMemoryDraft("m", mem({ text: " " }));
		expect(ds.hasDraft("m")).toBe(false);
		setMemoryDraft("m", mem({ reply: { text: "q" } }));
		expect(ds.hasDraft("m")).toBe(true);
		deleteMemoryDraft("m");
		expect(ds.hasDraft("m")).toBe(false);
		setMemoryDraft("m", mem({ attachments: [image] }));
		expect(ds.hasDraft("m")).toBe(true);
		releaseMemoryDraft("m");
		expect(ds.hasDraft("m")).toBe(false);
	});

	test("long text counts live and in memory although it is not saved", () => {
		ds.initDraftState();
		const big = "x".repeat(MAX_CHARS + 1);
		saveDraft("L", big, null);
		expect(ds.hasDraft("L")).toBe(false);
		ds.setLiveDraft("L", true, false);
		expect(ds.hasDraft("L")).toBe(true);
		ds.clearLiveDraft("L");
		expect(ds.hasDraft("L")).toBe(false);
		setMemoryDraft("L", mem({ text: big }));
		expect(ds.hasDraft("L")).toBe(true);
	});

	test("live updates immediately and wins over stale saved text", () => {
		saveDraft("a", "old", null);
		ds.initDraftState();
		ds.setLiveDraft("a", false, false);
		expect(ds.hasDraft("a")).toBe(false);
		ds.setLiveDraft("a", true, false);
		expect(ds.hasDraft("a")).toBe(true);
	});

	test("null attachment state keeps the known stored one while loading", async () => {
		await saveAttachments("a", [image], []);
		ds.initDraftState();
		await tick();
		ds.setLiveDraft("a", false, null);
		expect(ds.hasDraft("a")).toBe(true);
		ds.setLiveDraft("a", false, false);
		expect(ds.hasDraft("a")).toBe(false);
	});

	test("clearSent: stored sources dropped, mid-send typing survives", () => {
		ds.initDraftState();
		saveDraft("a", "sent", null);
		setMemoryDraft("a", mem({ text: "sent" }));
		ds.setLiveDraft("a", true, false);
		// text === sentText: composer clears everything
		deleteMemoryDraft("a");
		forgetDraft("a");
		forgetAttachments("a");
		ds.setLiveDraft("a", false, false);
		expect(ds.hasDraft("a")).toBe(false);
		// text !== sentText: typed meanwhile, the live draft keeps it
		ds.setLiveDraft("a", true, false);
		forgetAttachments("a");
		expect(ds.hasDraft("a")).toBe(true);
	});

	test("deleted session: not resurrected by unmount", () => {
		ds.initDraftState();
		saveDraft("del", "x", null);
		ds.setLiveDraft("del", true, false);
		forgetDraft("del");
		forgetMemoryDraft("del");
		forgetAttachments("del");
		expect(ds.hasDraft("del")).toBe(false);
		ds.setLiveDraft("del", true, false);
		expect(ds.hasDraft("del")).toBe(false);
		setMemoryDraft("del", mem({ text: "stash on unmount" }));
		ds.clearLiveDraft("del");
		expect(ds.hasDraft("del")).toBe(false);
	});

	test("empty id is never a draft", () => {
		ds.initDraftState();
		ds.setLiveDraft("", true, true);
		expect(ds.hasDraft("")).toBe(false);
	});

	test("durable rehydrate: refresh reads the replaced storage", async () => {
		saveDraft("dur", "x", null);
		ds.initDraftState();
		expect(ds.hasDraft("dur")).toBe(true);
		ls.clear();
		ls.set("pipaya.composer.drafts", "{}");
		resetDraftCache();
		ds.refreshDraftState();
		expect(ds.hasDraft("dur")).toBe(false);
		await tick();
	});

	test("multiple live composers for one session do not clobber each other on unmount", () => {
		ds.initDraftState();
		ds.setLiveDraft("a", true, false, "main");
		ds.setLiveDraft("a", false, false, "peek");
		expect(ds.hasDraft("a")).toBe(true);
		ds.clearLiveDraft("a", "peek");
		expect(ds.hasDraft("a")).toBe(true);
		ds.clearLiveDraft("a", "main");
		expect(ds.hasDraft("a")).toBe(false);
	});

	test("MAX_DRAFTS eviction drops the evicted key from hasDraft", () => {
		const now = Date.now();
		const seed: Record<string, { text: string; reply: null; at: number }> = {};
		for (let i = 0; i < MAX_DRAFTS; i++) seed[`k${i}`] = { text: "hi", reply: null, at: now - (MAX_DRAFTS - i) * 1000 };
		ls.set("pipaya.composer.drafts", JSON.stringify(seed));
		resetDraftCache();
		ds.initDraftState();
		expect(ds.hasDraft("k0")).toBe(true);
		saveDraft("extra", "new", null);
		expect(ds.hasDraft("extra")).toBe(true);
		expect(ds.hasDraft("k0")).toBe(false);
	});
});
