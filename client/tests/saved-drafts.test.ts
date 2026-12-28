import { beforeEach, describe, expect, test } from "bun:test";
import { draftReadable, flushDrafts, flushUpdateDrafts, registerDraftWriter, verifyDraftWrite } from "../src/lib/composer/draft-flush";
import { deleteMemoryDraft, setMemoryDraft } from "../src/lib/composer/memory-drafts";
import { loadAttachments, saveAttachments, useAttachmentStore } from "../src/lib/composer/saved-attachments";
import { K } from "../src/lib/persist";
import { claimLegacyDraft, consumeDraft, draftStorageKey, freshDraft, forgetDraft, loadDraft, MAX_AGE_MS, MAX_CHARS, MAX_DRAFTS, pruneDrafts, resetDraftCache, saveDraft } from "../src/lib/composer/saved-drafts";

const store = new Map<string, string>();
const blobs = new Map<string, unknown>();
const file = { id: "f", name: "note.txt", data: "YWJj", size: 3, mimeType: "text/plain" };
let writes = 0;

beforeEach(() => {
	store.clear();
	blobs.clear();
	useAttachmentStore({
		get: async k => blobs.get(k) ?? null,
		put: async (k, v) => { blobs.set(k, structuredClone(v)); },
		delete: async k => { blobs.delete(k); },
		entries: async () => [...blobs],
	});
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
		expect(saveDraft("moved", "same", null, "", "rev")).toBe(true);
		expect(freshDraft("moved")?.revision).toBe("rev");
		saveDraft("moved", "", null);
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


const servers = (...ids: string[]) => store.set(K.servers, JSON.stringify(ids.map(id => ({ id }))));
const claim = (server = "a", id = "s") => claimLegacyDraft(server, id, () => true);
const key = draftStorageKey("a", "s");

test("multi-server legacy drafts remain recoverable but never join new text or return after ACK", async () => {
	servers("a", "b");
	saveDraft("s", "old #file1", null);
	await saveAttachments("s", [], [file]);
	expect(await claim()).toBe(false);
	saveDraft(key, "new", null);
	servers("a");
	expect(await claim()).toBe(false);
	expect(freshDraft(key)?.attachments).toBeUndefined();
	expect(consumeDraft(key, freshDraft(key)?.revision)).toBe(true);
	expect(await claim()).toBe(false);
	expect(freshDraft(key)).toBeNull();
	expect(freshDraft("s")?.text).toBe("old #file1");
	expect((await loadAttachments("s"))?.files[0]?.data).toBe(file.data);
});

test("a scoped draft already exists on first upgrade: archive legacy without merging or resurrecting", async () => {
	servers("a");
	saveDraft("s", "old", null);
	await saveAttachments("s", [], [file]);
	saveDraft(key, "new", null);
	expect(await claim()).toBe(false);
	expect(freshDraft(key)?.attachments).toBeUndefined();
	forgetDraft(key);
	expect(await claim()).toBe(false);
	expect(freshDraft(key)).toBeNull();
	expect(JSON.parse(store.get(K.drafts)!).s.text).toBe("old");
	expect(blobs.has("s")).toBe(true);
});

test("a sole server claims text/reply, file-only or both once and keeps rollback data", async () => {
	servers("a");
	for (const [id, text, files] of [["", "new chat", false], ["s", "note", true], ["file", "", true]] as const) {
		const scoped = draftStorageKey("a", id);
		if (text) saveDraft(id, text, { text: "quoted" });
		if (files) await saveAttachments(id, [], [file]);
		expect(await claim("a", id)).toBe(true);
		const saved = freshDraft(scoped)!;
		expect(saved.text).toBe(text);
		expect(saved.attachments).toBe(files ? "|,f" : undefined);
		expect(await draftReadable(scoped, saved.revision, text, saved.reply, files ? "|,f" : "|")).toBe(true);
		if (files) {
			saveDraft(scoped, "edited", null, "|,f");
			expect(freshDraft(scoped)?.legacyFiles).toBe(id);
			saveDraft(scoped, "edited", null);
			expect(freshDraft(scoped)?.legacyFiles).toBeUndefined();
			expect(blobs.has(id)).toBe(true);
		}
		forgetDraft(scoped);
		expect(await claim("a", id)).toBe(false);
		expect(loadDraft(id)).toBeNull();
	}
	servers("b");
	expect(await claim("b")).toBe(false);
});

test("a quota error or unreadable IDB never migrates just one half", async () => {
	servers("a");
	saveDraft("s", "old", null);
	await saveAttachments("s", [], [file]);
	const original = store.get(K.drafts);
	const put = localStorage.setItem;
	localStorage.setItem = (k, v) => { if (k === K.drafts) throw new Error("quota"); put(k, v); };
	expect(await claim()).toBe(false);
	expect(store.get(K.drafts)).toBe(original);
	expect(loadDraft(key)).toBeNull();
	localStorage.setItem = put;
	useAttachmentStore({ get: async () => { throw new Error("read"); }, put: async () => {}, delete: async () => {}, entries: async () => [] });
	expect(await claim()).toBe(false);
	expect(store.get(K.drafts)).toBe(original);
	expect(blobs.has("s")).toBe(true);
});

test("oversized and quota-failed writes retain the prior revision and prevent an inactive handoff", async () => {
	const original = "x".repeat(MAX_CHARS);
	expect(saveDraft(key, original, null)).toBe(true);
	const rev = freshDraft(key)!.revision;
	expect(saveDraft(key, original + "!", null)).toBe(false);
	expect(await draftReadable(key, rev, original, null, "|")).toBe(true);
	localStorage.setItem = () => { throw new Error("quota"); };
	expect(saveDraft(key, "new", null)).toBe(false);
	expect(consumeDraft(key, rev)).toBe(false);
	expect(freshDraft(key)?.text).toBe(original);
	setMemoryDraft(key, { text: "new", reply: null, attachments: [], files: [], revision: rev });
	try { expect(await flushDrafts(key)).toBe(false); } finally { deleteMemoryDraft(key); }
});

test("handoff verifies the exact attachment signature and reply, not just a completed write", async () => {
	saveDraft(key, "body", { text: "quote" }, "|,f");
	const saved = freshDraft(key)!;
	expect(await flushDrafts(key)).toBe(false);
	await saveAttachments(key, [], [{ ...file, id: "old" }]);
	expect(await flushDrafts(key)).toBe(false);
	await saveAttachments(key, [], [file]);
	expect(await draftReadable(key, saved.revision, "body", null, "|,f")).toBe(false);
	expect(await flushDrafts(key)).toBe(true);
});

test("updates verify mounted writers and inactive attachments without restoring stale drafts", async () => {
	const unregister = registerDraftWriter(() => "other", async () => false);
	try { expect(await flushUpdateDrafts()).toBe(false); } finally { unregister(); }
	saveDraft(key, "body", null, "|,f");
	setMemoryDraft(key, { revision: freshDraft(key)!.revision, text: "body", reply: null, attachments: [], files: [file] });
	try {
		expect(await flushUpdateDrafts()).toBe(false);
		await saveAttachments(key, [], [file]);
		expect(await flushUpdateDrafts()).toBe(true);
		saveDraft(key, "newer", null);
		expect(await flushUpdateDrafts()).toBe(true);
		expect(freshDraft(key)?.text).toBe("newer");
	} finally { deleteMemoryDraft(key); }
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


test("legacy text aging before the attachment cannot resurrect the sent file, even without a restart", async () => {
	servers("a");
	const originalNow = Date.now;
	const start = originalNow();
	try {
		Date.now = () => start;
		saveDraft("s", "old #file1", null);
		Date.now = () => start + 20_000;
		await saveAttachments("s", [], [file]);
		expect(await claim()).toBe(true);
		expect(consumeDraft(key, freshDraft(key)?.revision)).toBe(true);
		for (const delta of [10_000, 21_000]) {
			Date.now = () => start + MAX_AGE_MS + delta;
			expect(blobs.has("s")).toBe(true);
			expect(await claim()).toBe(false);
			expect(freshDraft(key)).toBeNull();
		}
	} finally { Date.now = originalNow; }
});

test("cancelling a restore before the read finishes leaves a single-server draft available", async () => {
	servers("a");
	saveDraft("s", "old", null);
	expect(await claimLegacyDraft("a", "s", () => false)).toBe(false);
	expect(await claim()).toBe(true);
	expect(freshDraft(key)?.text).toBe("old");
});


test("folder drafts isolate text, reply, attachments and send acknowledgements; real session keys stay stable", () => {
	const root = draftStorageKey("srv", null);
	const a = draftStorageKey("srv", null, "a");
	const b = draftStorageKey("srv", null, "b");
	expect(root).toBe(draftStorageKey("srv", ""));
	expect(draftStorageKey("srv", "id", "a")).toBe(draftStorageKey("srv", "id", "b"));
	saveDraft(root, "root", null);
	saveDraft(a, "task", { text: "reply" }, "|,f");
	expect(freshDraft(b)).toBeNull();
	expect(freshDraft(draftStorageKey("other", null, "a"))).toBeNull();
	saveDraft(b, "task", null);
	expect(consumeDraft(b, freshDraft(b)?.revision)).toBe(true);
	expect(freshDraft(a)).toMatchObject({ text: "task", reply: { text: "reply" }, attachments: "|,f" });
	expect(freshDraft(root)?.text).toBe("root");
});


test("a window handoff rejects a changed editor on either side of the disk read", async () => {
	const blank = { key: "never-saved", revision: undefined, text: "", reply: null, signature: "|", files: Promise.resolve(true) };
	expect(await verifyDraftWrite(blank, () => false)).toBe(false);
	let calls = 0;
	expect(await verifyDraftWrite(blank, () => ++calls === 1)).toBe(false);
	expect(calls).toBe(2);
	expect(await verifyDraftWrite({ ...blank, files: Promise.resolve(false) }, () => true)).toBe(false);
	expect(await verifyDraftWrite(blank, () => true)).toBe(true);
});
