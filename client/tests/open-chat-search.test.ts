import { expect, test } from "bun:test";
import { openChatSearch } from "../src/lib/open-chat-search";
import type { Session } from "../src/lib/types";

type Deps = Parameters<typeof openChatSearch>[0];
type Page = Awaited<ReturnType<Deps["searchTranscript"]>>;

const hit = (seq: number) => ({ seq, role: "user" as const, snippet: `s${seq}` });
const page = (seqs: number[], before: number | null = null): Page => ({ hits: seqs.map(hit), before });
const session = (id: string, updatedAt = 0) => ({ id, title: id, name: id, purpose: "", cwd: "/w", provider: "p",
	model: "m", systemPrompt: "", tools: [], parentId: null, closed: false, createdAt: 0, updatedAt }) as unknown as Session;
const deps = (searchTranscript: Deps["searchTranscript"], listSessions?: Deps["listSessions"]): Deps =>
	({ searchTranscript, listSessions: listSessions ?? (async () => ({ sessions: [], nextBefore: null })) });

test("finds a match behind an empty 512-message page and deduplicates the next 30-hit page", async () => {
	const seen: number[] = [];
	const search = openChatSearch(deps(async (_, q, _role, before) => {
		expect(q).toBe("한 글💡");
		if (before === undefined) return page([], 514);
		if (before === 514) return page(Array.from({ length: 30 }, (_, i) => 513 - i), 484);
		return page([484, 0]);
	}), [session("a")], true, "한 글💡", new AbortController().signal);
	const result = await search((_, fresh) => seen.push(...fresh.map(r => r.seq)));
	expect(seen).toEqual([...Array.from({ length: 30 }, (_, i) => 513 - i), 0]);
	expect(result).toEqual({ incomplete: false, more: false });
});

test("a stalled page cursor never loops or pretends the search completed", async () => {
	const read = openChatSearch(deps(async () => page([], 52)), [session("a")], true, "x", new AbortController().signal);
	expect(await read(() => {})).toEqual({ incomplete: true, more: false });
});

test("pages a 201-session directory by beforeId and searches no session twice", async () => {
	const rows = Array.from({ length: 201 }, (_, i) => session(`s${i}`));
	const list: unknown[][] = [];
	const searched: string[] = [];
	const api = deps(
		async id => { searched.push(id); return page([]); },
		async (...args) => {
			list.push(args);
			return args[2] === undefined
				? { sessions: rows.slice(0, 200), nextBefore: 500, nextBeforeId: "s199" }
				: { sessions: [rows[200], rows[199]], nextBefore: null };
		},
	);
	const result = await openChatSearch(api, [], false, "q", new AbortController().signal)(() => {});
	expect(list).toEqual([[200, false, undefined, undefined], [200, false, 500, "s199"]]);
	expect(searched).toHaveLength(201);
	expect(new Set(searched).size).toBe(201);
	expect(result).toEqual({ incomplete: false, more: false });
});

test("an abort in the middle of a batch drops every page", async () => {
	const ctrl = new AbortController();
	const seen: string[] = [];
	const api = deps(async () => { ctrl.abort(); return page([7]); });
	const result = await openChatSearch(api, [session("a", 2), session("b", 1)], true, "q", ctrl.signal)(
		(s, fresh) => seen.push(`${s.id}:${fresh.length}`),
	);
	expect(seen).toEqual([]);
	expect(result.more).toBe(false);
});

test("a bounded pass keeps both cursors and a resume continues from them", async () => {
	const cursors: (number | undefined)[] = [], seen: number[] = [];
	const api = deps(async (_id, _q, _role, before) => {
		cursors.push(before);
		return before === undefined ? page([5], 4) : before === 4 ? page([], 2) : page([1], null);
	});
	const search = openChatSearch(api, [session("a")], true, "q", new AbortController().signal);
	const read = () => search((_s, fresh) => seen.push(...fresh.map(r => r.seq)), 1);
	expect(await read()).toEqual({ incomplete: true, more: true });
	expect(await read()).toEqual({ incomplete: true, more: true });
	expect(await read()).toEqual({ incomplete: false, more: false });
	expect(cursors).toEqual([undefined, 4, 2]);
	expect(seen).toEqual([5, 1]);
});

test("stops at 200 hits and reports a partial failure", async () => {
	const pages = new Map<string, Page>([["b", page(Array.from({ length: 199 }, (_, i) => i + 1))], ["c", page([1, 2, 3, 4, 5])]]);
	const seen: [string, number][] = [];
	const api = deps(async id => {
		if (id === "a") throw new Error("gone");
		return pages.get(id) ?? page([]);
	});
	const result = await openChatSearch(api, [session("a", 3), session("b", 2), session("c", 1)], true, "q", new AbortController().signal)(
		(s, fresh) => seen.push([s.id, fresh.length]),
	);
	expect(seen).toEqual([["b", 199], ["c", 1]]);
	expect(result).toEqual({ incomplete: true, more: false });
});

test("the live directory fills sessions moved ahead of a pagination cursor", async () => {
	const seen: string[] = [];
	let latest = [session("first")];
	const api = deps(async id => { seen.push(id); return page([]); }, async (_limit, _closed, before) => {
		if (before === undefined) return { sessions: latest, nextBefore: 20, nextBeforeId: "first" };
		latest = [session("moved"), ...latest, { ...session("closed"), closed: true }];
		return { sessions: [], nextBefore: null };
	});
	const read = openChatSearch(api, latest, false, "x", new AbortController().signal, () => latest);
	expect(await read(() => {})).toEqual({ incomplete: false, more: false });
	expect(seen).toEqual(["first", "moved"]);
});

test("a session that arrives on SSE during the pass is searched once, right before completion", async () => {
	let latest = [session("a")];
	const searched: string[] = [];
	const api = deps(async id => {
		searched.push(id);
		if (id === "a") latest = [session("arrived", 9), ...latest];
		return page([]);
	});
	const result = await openChatSearch(api, [session("a")], true, "q", new AbortController().signal, () => latest)(() => {});
	expect(searched).toEqual(["a", "arrived"]);
	expect(result).toEqual({ incomplete: false, more: false });
});

test("a directory that fails falls back to the newest live sessions and reports the gap", async () => {
	const rows = [session("old", 1), session("newest", 30), session("mid", 20), { ...session("closed", 40), closed: true }];
	const seen: string[] = [];
	const api = deps(async id => { seen.push(id); return page([]); }, async () => { throw new Error("down"); });
	const result = await openChatSearch(api, rows, false, "q", new AbortController().signal, () => rows)(() => {});
	expect(seen).toEqual(["newest", "mid", "old"]);
	expect(result).toEqual({ incomplete: true, more: false });
});

test("sessions added to the live list mid-pass are merged without duplicates", async () => {
	let latest = [session("a")];
	const seen: string[] = [];
	const api = deps(async id => {
		seen.push(id);
		if (id === "a") latest = [session("new"), ...latest, session("a", 5)];
		return page([]);
	}, async () => ({ sessions: [session("a")], nextBefore: null }));
	const result = await openChatSearch(api, [], false, "q", new AbortController().signal, () => latest)(() => {});
	expect(seen).toEqual(["a", "new"]);
	expect(result).toEqual({ incomplete: false, more: false });
});

test("a directory that keeps growing still ends a budgeted pass and a resume picks up the rest", async () => {
	let latest = [session("seed")];
	const searched: string[] = [];
	const api = deps(async id => {
		searched.push(id);
		latest = [session(`n${searched.length}`), ...latest];
		return page([]);
	});
	const search = openChatSearch(api, latest, true, "q", new AbortController().signal, () => latest);
	const read = () => search(() => {}, 4);
	// Every search appends a chat to the live list, so the merge never settles: the budget still ends the pass.
	expect(await read()).toEqual({ incomplete: true, more: true });
	expect(searched).toEqual(["seed", "n1", "n2", "n3"]);
	expect(await read()).toEqual({ incomplete: true, more: true });
	expect(searched).toHaveLength(8);
	expect(searched).toContain("seed");
	expect(new Set(searched).size).toBe(searched.length);
});

test("a budget that runs out exactly as the queue drains still offers the live additions", async () => {
	let latest = [session("a")];
	const searched: string[] = [];
	const api = deps(async id => {
		searched.push(id);
		if (id === "a") latest = [session("b"), ...latest];
		return page([]);
	});
	const read = openChatSearch(api, latest, true, "q", new AbortController().signal, () => latest);
	expect(await read(() => {}, 1)).toEqual({ incomplete: true, more: true });
	expect(await read(() => {}, 1)).toEqual({ incomplete: false, more: false });
	expect(searched).toEqual(["a", "b"]);
});

test("thousands of live sessions are searched newest first, two at a time, and capped at 200 hits", async () => {
	const rows = Array.from({ length: 3_000 }, (_, i) => session(`s${i}`, i));
	let active = 0, peak = 0;
	const searched: string[] = [];
	const api = deps(async id => {
		active++;
		peak = Math.max(peak, active);
		await Promise.resolve();
		active--;
		searched.push(id);
		return page([1]);
	});
	let delivered = 0;
	const result = await openChatSearch(api, [], false, "q", new AbortController().signal, () => rows)(
		(_s, fresh) => { delivered += fresh.length; },
	);
	expect(peak).toBe(2);
	expect(new Set(searched).size).toBe(searched.length);
	expect(searched).toHaveLength(200);
	expect(new Set(searched)).toEqual(new Set(Array.from({ length: 200 }, (_, i) => `s${2_999 - i}`)));
	expect(delivered).toBe(200);
	// The cap ends the pass with thousands of chats still queued, so it is reported as partial.
	expect(result).toEqual({ incomplete: true, more: false });
});

test("the last page at exactly 200 hits cannot hide an unsearched live arrival", async () => {
	let latest = [session("a")];
	const api = deps(async (_id, _q, _role, before = 200) => {
		const next = Math.max(0, before - 30);
		if (!next) latest = [session("b"), ...latest];
		return page(Array.from({ length: before - next }, (_, i) => before - i - 1), next || null);
	});
	const read = openChatSearch(api, latest, true, "q", new AbortController().signal, () => latest);
	let count = 0;
	expect(await read((_, hits) => { count += hits.length; })).toEqual({ incomplete: true, more: false });
	expect(count).toBe(200);
});
