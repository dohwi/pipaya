import { expect, test } from "bun:test";
import { transcriptRows, workdirNames } from "../src/lib/transcript-rows";
import type { AssistantItem, ChatItem, UserItem } from "../src/lib/types";

const user = (n: number): UserItem => ({ kind: "user", seq: n, key: `u${n}`, text: "", images: [], ts: n + 1 });
const reply = (n: number): AssistantItem => ({ kind: "assistant", seq: n, key: `a${n}`, blocks: [], streaming: false, stopReason: "stop", ts: n + 1 });
const hide = () => false;

test("100 added to 1,000: only the existing first row receives new keyed-each input", () => {
	const derive = transcriptRows();
	const all = Array.from({ length: 1100 }, (_, i) => i % 2 ? reply(i) : user(i));
	const before = derive(all.slice(100), hide);
	const after = derive(all, hide);
	expect(after.map(r => r.key)).toEqual(all.map(i => i.key));
	expect(before.filter((r, i) => after[i + 100] !== r)).toHaveLength(1);
	expect(after[100]!.previousTs).toBe(100);
	expect(after[100]!.span).toBe(before[0]!.span);
});

test("turns cross prepend boundaries and unrendered entries, but not visible entries", () => {
	const derive = transcriptRows();
	const a = reply(1), b = reply(3);
	const items: ChatItem[] = [a, { kind: "entry", id: 2, key: "e", extension: "ext", entryType: "test", ts: 2, data: {} }, b, user(4)];
	derive(items.slice(2), hide);
	const merged = derive(items, hide);
	expect(merged.map(r => r.key)).toEqual([a.key, "u4"]);
	expect(merged[0]!.unit).toEqual({ kind: "turn", items: [a, b] });
	expect(derive(items, () => true).map(r => r.key)).toEqual([a.key, "e", b.key, "u4"]);
});

test("replay, removal, same-key session replacement and an in-place timestamp correction", () => {
	const derive = transcriptRows();
	const first = user(0), copy = user(0), a = reply(1);
	const before = derive([first, copy, a], hide);
	expect(before.map(r => r.key)).toEqual([first.key, a.key]);
	expect(before[0]!.unit).toEqual({ kind: "user", item: first });
	first.ts = 99;
	expect(derive([first, a], hide)[1]!.previousTs).toBe(99);
	const replaced = derive([copy], hide);
	expect(replaced).toHaveLength(1);
	expect(replaced[0]!.last).toBe(true);
	expect(replaced[0]!.unit.kind === "user" && replaced[0]!.unit.item === copy).toBe(true);
	expect(derive([], hide)).toEqual([]);
});

test("the model is left to the last answer of a run by the same model", () => {
	const derive = transcriptRows();
	const by = (n: number, model: string): AssistantItem => ({ ...reply(n), provider: "p", model });
	const items: ChatItem[] = [user(0), by(1, "a"), user(2), by(3, "a"), user(4), by(5, "b")];
	const named = (rows: ReturnType<typeof derive>) => rows.filter(r => r.unit.kind === "turn" && !r.sameModel).map(r => r.key);
	const before = derive(items, hide);
	expect(named(before)).toEqual(["a3", "a5"]);
	// a new answer by the same model takes the name over; the rows further up stay as they were
	const after = derive([...items, user(6), by(7, "b")], hide);
	expect(named(after)).toEqual(["a3", "a7"]);
	expect(after[1]).toBe(before[1]!);
});

test("while an answer is written the one before it keeps the model's name", () => {
	const derive = transcriptRows();
	const by = (n: number): AssistantItem => ({ ...reply(n), provider: "p", model: "a" });
	const items: ChatItem[] = [user(0), by(1), user(2), by(3)];
	const named = (rows: ReturnType<typeof derive>) => rows.filter(r => r.unit.kind === "turn" && !r.sameModel).map(r => r.key);
	expect(named(derive(items, hide, true))).toEqual(["a1", "a3"]);
	expect(named(derive(items, hide, false))).toEqual(["a3"]);
});

test("a growing answer leaves the rows above its prompt untouched", () => {
	const derive = transcriptRows();
	const items: ChatItem[] = [user(0), reply(1), user(2), reply(3)];
	const before = derive(items, hide, true);
	const grown = { ...(items[3] as AssistantItem), blocks: [{ type: "text", text: "x" } as const] };
	const after = derive([...items.slice(0, 3), grown], hide, true);
	expect(after[0]).toBe(before[0]!);
	expect(after[1]).toBe(before[1]!);
	// the prompt's span holds the answer that grew, so only its own row changes with it
	expect(after[2]).not.toBe(before[2]!);
	expect(after[3]!.previousTs).toBe(before[3]!.previousTs);
	expect(after[3]!.unit.kind === "turn" && after[3]!.unit.items[0]).toBe(grown);
});

test("an account switch ends the run even when the model stays the same", () => {
	const derive = transcriptRows();
	const by = (n: number): AssistantItem => ({ ...reply(n), provider: "p", model: "a" });
	const items: ChatItem[] = [user(0), by(1), { ...user(2), switched: { from: "x", to: "y", reason: "limit" } }, by(3)];
	expect(derive(items, hide).filter(r => r.unit.kind === "turn" && !r.sameModel).map(r => r.key)).toEqual(["a1", "a3"]);
});

const move = { id: 1, seq: 2, from: "/home", to: "/work", at: 5, back: false };

test("moves split assistant turns across invisible tool results, not prompt spans", () => {
	const derive = transcriptRows();
	const items = [user(0), reply(1), reply(3)];
	const rows = derive(items, hide, false, [move]);
	expect(rows.map(r => r.key)).toEqual(["u0", "a1", "wd1", "a3"]);
	expect(rows[0]?.span).toHaveLength(4);
	expect(derive(items, hide, false, [move])[2]).toBe(rows[2]);
});

test("multiple moves between prompts keep their order, the preceding reply keeps its controls", () => {
	const changes = [move, { ...move, id: 2, back: true, from: move.to, to: move.from }];
	const derive = transcriptRows();
	const rows = derive([user(0), reply(1)], hide, false, changes);
	expect(rows.map(r => r.key)).toEqual(["u0", "a1", "wd1", "wd2"]);
	expect(rows[1]?.last).toBe(true);
	expect(derive([user(0), reply(1)], hide, true, changes)[1]?.last).toBe(true);
	expect(derive([user(0), reply(1), user(2)], hide, false, changes).map(r => r.key)).toEqual(["u0", "a1", "wd1", "wd2", "u2"]);
	expect(workdirNames("/a/app", "/b/app")).toEqual({ from: "a/app", to: "b/app" });
	expect(workdirNames("/", "C:\\work\\project")).toEqual({ from: "/", to: "project" });
});

test("settings and moves share a boundary without colliding, including across hidden tool results", () => {
	const derive = transcriptRows();
	const settings = { id: move.id, seq: move.seq, at: 6, changes: [{ key: "sound", before: true, after: false }] };
	const rows = derive([user(0), reply(1), reply(3)], hide, false, [move, settings]);
	expect(rows.map(r => r.key)).toEqual(["u0", "a1", "wd1", "prefs1", "a3"]);
	expect(rows[0]?.span).toHaveLength(5);
	expect(rows[4]?.last).toBe(true);
});

test("appending a running step reuses settled rows and honors in-place edits, switches and markers", () => {
	const derive = transcriptRows();
	const items: ChatItem[] = [user(0), reply(1), user(2), reply(3)];
	let last = derive(items, hide, true);
	for (let i = 4; i < 10; i++) {
		items.push(reply(i));
		const rows = derive(items, hide, true);
		expect(rows).toEqual(transcriptRows()(items, hide, true));
		expect(rows[0]).toBe(last[0]!);
		expect(rows[1]).toBe(last[1]!);
		last = rows;
	}
	items[0]!.ts++;
	items.push(reply(10));
	expect(derive(items, hide, true)).toEqual(transcriptRows()(items, hide, true));
	const change = { id: 1, seq: 11, at: 11, from: "a", to: "b", back: false };
	items.push(reply(11));
	expect(derive(items, hide, true, [change])).toEqual(transcriptRows()(items, hide, true, [change]));
	expect(derive(items, hide, false)).toEqual(transcriptRows()(items, hide, false));
});
