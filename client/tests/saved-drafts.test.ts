import { beforeEach, describe, expect, test } from "bun:test";
import { K } from "../src/lib/persist";
import { claimLegacyDraft, consumeDraft, draftStorageKey, freshDraft, forgetDraft, loadDraft, MAX_AGE_MS, MAX_CHARS, MAX_DRAFTS, pruneDrafts, resetDraftCache, saveDraft } from "../src/lib/composer/saved-drafts";

const store = new Map<string, string>();
let writes = 0;

beforeEach(() => {
	store.clear();
	writes = 0;
	(globalThis as any).localStorage = {
		getItem: (k: string) => store.get(k) ?? null,
		setItem: (k: string, v: string) => { writes++; store.set(k, v); },
		removeItem: (k: string) => void store.delete(k),
	};
	(globalThis as any).indexedDB = undefined;
	resetDraftCache();
});

describe("saved drafts", () => {
	test("survive a restart (a fresh cache reads storage)", () => {
		saveDraft("s1", "hello", { text: "quoted", who: "Claude" });
		saveDraft("", "new chat text", null);
		resetDraftCache();
		expect(loadDraft("s1")).toMatchObject({ text: "hello", reply: { text: "quoted", who: "Claude" } });
		expect(loadDraft("")?.text).toBe("new chat text");
		expect(loadDraft("other")).toBeNull();
	});

	test("a second window's draft survives a save from a stale cache", () => {
		saveDraft("a", "first", null);
		store.set(K.drafts, JSON.stringify({ b: { text: "other window", reply: null, at: Date.now() } }));
		saveDraft("a", "edited", null);
		expect(loadDraft("b")?.text).toBe("other window");
	});

	test("an empty input forgets the draft", () => {
		saveDraft("s1", "hello", null);
		saveDraft("s1", "   ", null);
		resetDraftCache();
		expect(loadDraft("s1")).toBeNull();
		saveDraft("s2", "x", null);
		forgetDraft("s2");
		resetDraftCache();
		expect(loadDraft("s2")).toBeNull();
	});

	test("a reply alone is kept", () => {
		saveDraft("s1", "", { text: "quoted" });
		resetDraftCache();
		expect(loadDraft("s1")?.reply?.text).toBe("quoted");
	});

	test("unchanged input does not write again", () => {
		saveDraft("s1", "hello", null);
		const n = writes;
		saveDraft("s1", "hello", null);
		forgetDraft("never-saved");
		expect(writes).toBe(n);
	});

	test("oversized text is not saved", () => {
		saveDraft("s1", "x".repeat(MAX_CHARS + 1), null);
		resetDraftCache();
		expect(loadDraft("s1")).toBeNull();
	});

	test("broken storage reads as empty", () => {
		store.set(K.drafts, "{not json");
		expect(loadDraft("s1")).toBeNull();
		saveDraft("s1", "ok", null);
		resetDraftCache();
		expect(loadDraft("s1")?.text).toBe("ok");
	});
});

describe("pruneDrafts", () => {
	const now = 1_000_000_000_000;
	test("drops stale, malformed and empty entries", () => {
		const out = pruneDrafts({
			fresh: { text: "a", reply: null, at: now - 1000 },
			stale: { text: "b", reply: null, at: now - MAX_AGE_MS - 1 },
			empty: { text: " ", reply: null, at: now },
			bad: { text: 3, at: now },
			badReply: { text: "c", reply: "x", at: now },
		}, now);
		expect(Object.keys(out)).toEqual(["fresh"]);
		expect(pruneDrafts(null, now)).toEqual({});
		expect(pruneDrafts("x", now)).toEqual({});
	});

	test("keeps only the most recent drafts", () => {
		const many = Object.fromEntries(Array.from({ length: MAX_DRAFTS + 5 }, (_, i) => [`s${i}`, { text: "t", reply: null, at: now - i }]));
		const out = pruneDrafts(many, now);
		expect(Object.keys(out).length).toBe(MAX_DRAFTS);
		expect(out.s0).toBeDefined();
		expect(out[`s${MAX_DRAFTS}`]).toBeUndefined();
	});
});

describe("saved drafts: keys and change events", () => {
	test("listDraftKeys and onSavedDraftChange", async () => {
		const { listDraftKeys, onSavedDraftChange } = await import("../src/lib/composer/saved-drafts");
		const seen: (string | null)[] = [];
		const off = onSavedDraftChange((k) => void seen.push(k));
		saveDraft("a", "x", null);
		saveDraft("a", "x", null); // unchanged: no event
		saveDraft("b", "  ", null); // nothing to keep: no event
		expect(listDraftKeys()).toEqual(["a"]);
		forgetDraft("a");
		resetDraftCache();
		off();
		saveDraft("c", "y", null);
		expect(seen).toEqual(["a", "a", null]);
	});
});

test("separate windows keep other sessions' pending models and reject stale completions", async () => {
	const { updateChoice } = await import("../src/lib/composer/next-connections");
	const choice = { provider: "test", model: "demo", thinkingLevel: "off" as const };
	const left = updateChoice({}, "one", { choice, requestId: "a" });
	const right = updateChoice({}, "two", { choice, requestId: "b" });
	expect(right.one.requestId).toBe("a");
	const latest = updateChoice(left, "one", { choice, requestId: "c" });
	expect(latest.two.requestId).toBe("b");
	expect(updateChoice(right, "one", undefined, "a")).toEqual(latest);
	expect(updateChoice(right, "one", { ...right.one, destination: "old" }, "a")).toEqual(latest);
	expect(updateChoice(right, "two", undefined, "b")).toEqual({ one: latest.one });
});


test("scope drafts by server, including new chat, without replicating ambiguous old text", () => {
	const a = draftStorageKey("a", "same"), b = draftStorageKey("b", "same");
	expect(draftStorageKey("a", null)).not.toBe(draftStorageKey("b", null));
	saveDraft("same", "old", null);
	claimLegacyDraft(a, "same", false);
	expect(loadDraft(a)).toBeNull();
	claimLegacyDraft(a, "same", true);
	claimLegacyDraft(b, "same", true);
	expect(loadDraft(a)?.text).toBe("old");
	expect(loadDraft(b)).toBeNull();
	expect(loadDraft("same")).toBeNull();
});

test("an ACK is scoped to a single revision, even when the text matches", () => {
	const key = draftStorageKey("srv", "s");
	saveDraft(key, "hi", null);
	const sent = loadDraft(key)!.revision;
	expect(sent).toBeTruthy();
	saveDraft(key, "hi", null);
	expect(freshDraft(key)?.revision).toBe(sent);
	saveDraft(key, "hi", null, "image:1,|");
	const newer = freshDraft(key)!;
	expect(newer.revision).not.toBe(sent);
	expect(consumeDraft(key, sent)).toBe(false);
	expect(loadDraft(key)).toEqual(newer);
	expect(consumeDraft(key, newer.revision)).toBe(true);
	expect(loadDraft(key)).toBeNull();
});

test("attachment-only changes also receive a revision and a stale cached ack cannot erase them", () => {
	const key = draftStorageKey("srv", "s");
	saveDraft(key, "", null, "|,file1");
	const original = loadDraft(key)!;
	store.set(K.drafts, JSON.stringify({ [key]: { ...original, revision: "edited", attachments: "|,file2" } }));
	expect(consumeDraft(key, original.revision)).toBe(false);
	expect(loadDraft(key)?.attachments).toBe("|,file2");
});
