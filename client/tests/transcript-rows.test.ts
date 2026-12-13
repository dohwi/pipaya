import { expect, test } from "bun:test";
import { transcriptRows } from "../src/lib/transcript-rows";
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
