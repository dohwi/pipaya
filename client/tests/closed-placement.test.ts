import { expect, spyOn, test } from "bun:test";
import { Api } from "../src/lib/api";
import { capturePlacement, readPlacement, restoredOrder } from "../src/lib/closed-placement";
import type { DirBlock } from "../src/lib/nav";
import { ClosedSessionStack } from "../src/lib/closed-sessions";

const dirs = [{ path: "/w", tabs: [
	{ id: "a", kind: "session" }, { id: "g", kind: "group", members: [{ id: "b" }, { id: "c" }] }, { id: "d", kind: "session" },
] }] as DirBlock[];

test("captures same-pin neighbours and the group rather than the member's hidden tab", () => {
	const placement = capturePlacement(dirs, "c", (id) => id !== "d");
	expect(placement).toEqual({ folder: "/w", previous: "a", group: "g", dissolved: true, groupPinned: true });
	if (placement) placement.closedAt = 123;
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


test("a legacy server receives only a dedicated restore request, never a layout PATCH or group creation", async () => {
	const calls: { path: string; method?: string; body: unknown }[] = [];
	const fetch = spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
		calls.push({ path: String(input), method: init?.method, body: JSON.parse(String(init?.body)) });
		return Response.json({ error: { code: "not_found", message: "route not found" } }, { status: 404 });
	}) as typeof globalThis.fetch);
	try {
		const api = new Api({ baseUrl: "http://example.test", token: "test" });
		await expect(api.restoreGroupPane("g", "s", 123)).rejects.toMatchObject({ status: 404 });
		expect(calls).toEqual([{ path: "http://example.test/groups/g/restore", method: "POST", body: { sessionId: "s", closedAt: 123 } }]);
	} finally {
		fetch.mockRestore();
	}
});
