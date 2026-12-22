import { expect, test } from "bun:test";
import { capturePlacement, readPlacement, restoredOrder } from "../src/lib/closed-placement";
import type { DirBlock } from "../src/lib/nav";
import { ClosedSessionStack } from "../src/lib/closed-sessions";

const dirs = [{ path: "/w", tabs: [
	{ id: "a", kind: "session" }, { id: "g", kind: "group", members: [{ id: "b" }, { id: "c" }] }, { id: "d", kind: "session" },
] }] as DirBlock[];

test("captures same-pin neighbours and the group rather than the member's hidden tab", () => {
	const placement = capturePlacement(dirs, "c", (id) => id !== "d");
	expect(placement).toEqual({ folder: "/w", previous: "a", group: "g", groupPinned: true });
	let json = "";
	const storage = { getItem: () => json, setItem: (_key: string, s: string) => { json = s; } };
	new ClosedSessionStack({ storage }).push({ server: "s", session: "c", placement });
	expect(new ClosedSessionStack({ storage }).pop()?.placement).toEqual(placement);
	expect(readPlacement({ folder: null, groupPinned: true })).toBeUndefined();
});

test("preserves other tabs, including new tabs and edits to both anchors", () => {
	const place = { folder: "/w", previous: "a", next: "d" };
	expect(restoredOrder(["a", "new", "d", "g"], "g", place)).toEqual(["a", "new", "g", "d"]);
	expect(restoredOrder(["g", "a", "new"], "g", place)).toEqual(["a", "g", "new"]);
	expect(restoredOrder(["d", "a", "g"], "g", place)).toBeUndefined();
	expect(restoredOrder(["new", "g"], "g", place)).toBeUndefined();
	expect(restoredOrder(["a", "g", "d"], "g", place)).toBeUndefined();
});
