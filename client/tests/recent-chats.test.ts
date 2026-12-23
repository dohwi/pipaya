import { expect, test } from "bun:test";
import { readRecentChats } from "../src/lib/recent-chats";
import { DEFAULT_BINDINGS, actionFor } from "../src/lib/keys";

test("MRU is bounded, scoped to the server, and ignores invalid mirrors", () => {
	const a = { server: "dev", id: "a", at: 42 };
	const b = { ...a, server: "prod" };
	expect(readRecentChats({})).toEqual([]);
	expect(readRecentChats([null, a, b, { ...a, at: 0 }, { ...a, id: "c", at: Infinity }])).toEqual([a, b]);
	expect(readRecentChats(Array.from({ length: 60 }, (_, i) => ({ ...a, id: String(i) })))).toHaveLength(50);
});

test("recent chats and work status have independent defaults without replacing existing navigation", () => {
	for (const id of ["recentChats", "workStatus", "findChat", "reopenSession"] as const) {
		expect(actionFor(DEFAULT_BINDINGS[id], DEFAULT_BINDINGS)).toBe(id);
	}
});
