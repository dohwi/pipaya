import { describe, expect, test } from "bun:test";
import { applyQueueEvent, keyedQueued, orderQueued, queuedShown } from "../src/lib/queue";

describe("queue", () => {
	test("queue changes edit in place, move to the other delivery mode, and reject stale rows", () => {
		const mode = "follow_up" as const;
		const items = [{ mode, text: "one" }, { mode, text: "two" }];
		const edit = applyQueueEvent(items, "queue_changed", { mode, text: "one", replacement: "edited" });
		expect(edit[0]?.text).toBe("edited");
		expect(items[0]?.text).toBe("one");
		const swap = applyQueueEvent(edit, "queue_changed", { mode, text: "edited", swap: "two" });
		expect(swap[0]?.text).toBe("two");
		const moved = applyQueueEvent(swap, "queue_changed", { mode, text: "two", target: "steer" });
		expect(orderQueued(moved)[0]).toEqual({ mode: "steer", text: "two", n: 1 });
		expect(applyQueueEvent(moved, "queue_changed", { mode, text: "two", replacement: "bad" })).toBe(moved);
	});
	test("steers come first, each mode numbered from 1", () => {
		const q = orderQueued([{ mode: "follow_up", text: "a" }, { mode: "steer", text: "b" }, { mode: "follow_up", text: "c" }]);
		expect(q.map((x) => `${x.mode}${x.n}:${x.text}`)).toEqual(["steer1:b", "follow_up1:a", "follow_up2:c"]);
	});

	test("queuedShown drops the blocks the server adds for the model", () => {
		const hint = "<pipaya-hint>The user mentioned other sessions:\n- @미나 · idle</pipaya-hint>";
		expect(queuedShown(`@미나 봐 줘${hint}`)).toBe("@미나 봐 줘");
		expect(queuedShown(`요약해 줘<pipaya-schedule>sent by a scheduled task</pipaya-schedule>`)).toBe("요약해 줘");
		expect(queuedShown("그대로 <b>태그</b>")).toBe("그대로 <b>태그</b>");
	});
});

describe("queue row keys", () => {
	test("a row keeps its key when the one before it leaves", () => {
		const before = keyedQueued([{ mode: "follow_up", text: "first" }, { mode: "follow_up", text: "second" }]);
		const after = keyedQueued([{ mode: "follow_up", text: "second" }]);
		// keyed by what the row is, not by its number: the survivor is not re-created (its text would slide nowhere and its
		// exit would never play)
		expect(after[0]?.key).toBe(before[1]?.key);
		expect(after[0]?.n).toBe(1);
	});
	test("identical messages get distinct keys, in delivery order", () => {
		const rows = keyedQueued([{ mode: "follow_up", text: "same" }, { mode: "steer", text: "same" }, { mode: "follow_up", text: "same" }]);
		expect(new Set(rows.map((r) => r.key)).size).toBe(3);
		expect(rows.map((r) => `${r.mode}${r.n}`)).toEqual(["steer1", "follow_up1", "follow_up2"]);
		// a later message does not change the keys of the rows already there
		const more = keyedQueued([{ mode: "follow_up", text: "same" }, { mode: "steer", text: "same" }, { mode: "follow_up", text: "same" }, { mode: "follow_up", text: "later" }]);
		expect(more.slice(0, 3).map((r) => r.key)).toEqual(rows.map((r) => r.key));
	});
	test("a deferred message is its own row", () => {
		const rows = keyedQueued([{ mode: "follow_up", text: "x" }, { mode: "follow_up", text: "x", deferred: true }]);
		expect(rows[0]?.key).not.toBe(rows[1]?.key);
	});
});
