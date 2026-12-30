import { afterEach, describe, expect, test } from "bun:test";
import {
	GRAPH_PINS_KEY,
	graphSessionPinKey,
	moveGraphPin,
	onGraphPinForgotten,
	readGraphPins,
	resetGraphPin,
	type GraphPins,
} from "../src/lib/graph-pins";

const g = globalThis as Record<string, unknown>;
let restore: unknown;

function makeStorage(initial: GraphPins = {}) {
	const map = new Map<string, string>();
	if (Object.keys(initial).length) map.set(GRAPH_PINS_KEY, JSON.stringify(initial));
	const storage = {
		getItem: (k: string) => map.get(k) ?? null,
		setItem: (k: string, v: string) => {
			map.set(k, String(v));
		},
		removeItem: (k: string) => {
			map.delete(k);
		},
	};
	restore = g.localStorage;
	g.localStorage = storage;
	return { map, storage };
}

afterEach(() => {
	g.localStorage = restore;
});

describe("resetGraphPin", () => {
	test("drops only the named card whatever its kind, keeping the other cards", () => {
		const s1 = graphSessionPinKey("srv1", "chat1");
		const role = "r:srv1/system";
		const { map } = makeStorage({
			[s1]: { x: 10, y: 20 },
			[role]: { x: -30, y: 40 },
			"v:srv1": { x: 50, y: 60 },
			"m:srv1/anthropic/mod": { x: 70, y: 80 },
			"t:tool": { x: 90, y: 100 },
		});
		const snapshot = readGraphPins();

		const next = resetGraphPin(s1, snapshot);

		expect(next).toEqual({ [role]: { x: -30, y: 40 }, "v:srv1": { x: 50, y: 60 }, "m:srv1/anthropic/mod": { x: 70, y: 80 }, "t:tool": { x: 90, y: 100 } });
		expect(readGraphPins()).toEqual(next);
		expect(JSON.parse(map.get(GRAPH_PINS_KEY)!)).toEqual(next);
		expect(Object.hasOwn(snapshot, s1)).toBe(true); // the caller's snapshot is not mutated
	});

	test("clearing the last pin removes the storage key instead of saving an empty map", () => {
		const only = "v:srv1";
		const { map } = makeStorage({ [only]: { x: 1, y: 2 } });

		expect(resetGraphPin(only, readGraphPins())).toEqual({});
		expect(map.has(GRAPH_PINS_KEY)).toBe(false);
		expect(readGraphPins()).toEqual({});
	});

	test("a stale graph resets from saved positions, so another window's work survives", () => {
		const stale = graphSessionPinKey("srv1", "stale");
		const moved = graphSessionPinKey("srv1", "moved");
		const dropped = graphSessionPinKey("srv1", "dropped");
		const { map } = makeStorage({ [stale]: { x: 1, y: 1 }, [moved]: { x: 2, y: 2 }, [dropped]: { x: 3, y: 3 } });
		// taken when this graph window opened
		const snapshot = readGraphPins();
		// another window moved one card and forgot another afterwards
		map.set(GRAPH_PINS_KEY, JSON.stringify({ [stale]: { x: 1, y: 1 }, [moved]: { x: 20, y: 22 } }));

		const next = resetGraphPin(stale, snapshot);

		expect(next).toEqual({ [moved]: { x: 20, y: 22 } });
		expect(readGraphPins()).toEqual({ [moved]: { x: 20, y: 22 } });
		// a card removed in the other window is not resurrected from this window's snapshot
		expect(Object.hasOwn(next, dropped)).toBe(false);
	});

	test("a drag and a reset in a stale window reconcile against the same latest positions", () => {
		const stale = graphSessionPinKey("srv1", "stale");
		const added = graphSessionPinKey("srv1", "added");
		const snapshot: GraphPins = {}; // as read when this graph window opened, before any pin
		makeStorage({ [stale]: { x: 5, y: 5 } });

		moveGraphPin(added, { x: 9, y: 9 }, snapshot);
		expect(resetGraphPin(stale, snapshot)).toEqual({ [added]: { x: 9, y: 9 } });
		expect(readGraphPins()).toEqual({ [added]: { x: 9, y: 9 } });
	});

	test("notifies same-window graph listeners once, and only when a pin was removed", () => {
		const key = graphSessionPinKey("srv1", "chat1");
		makeStorage({ [key]: { x: 1, y: 2 }, "v:srv1": { x: 3, y: 4 } });
		const heard: string[] = [];
		const off = onGraphPinForgotten((k) => heard.push(k));
		try {
			resetGraphPin(key, {});
			expect(heard).toEqual([key]);

			// absent card: no write, no notification
			resetGraphPin(key, readGraphPins());
			expect(heard).toEqual([key]);
			expect(readGraphPins()).toEqual({ "v:srv1": { x: 3, y: 4 } });

			off();
			resetGraphPin("v:srv1", readGraphPins());
			expect(heard).toEqual([key]);
		} finally {
			off();
		}
	});

	test("falls back to the given positions when storage is unavailable", () => {
		restore = g.localStorage;
		g.localStorage = {
			getItem: () => {
				throw new Error("blocked");
			},
			setItem: () => {
				throw new Error("blocked");
			},
			removeItem: () => {
				throw new Error("blocked");
			},
		};
		const fallback = { "s:srv1/a": { x: 1, y: 2 }, "s:srv1/b": { x: 3, y: 4 } };

		const next = resetGraphPin("s:srv1/a", fallback);

		expect(next).toEqual({ "s:srv1/b": { x: 3, y: 4 } });
		expect(Object.hasOwn(fallback, "s:srv1/a")).toBe(true);
		expect(() => resetGraphPin("s:srv1/missing", fallback)).not.toThrow();
		expect(resetGraphPin("s:srv1/missing", fallback)).toEqual(fallback);
	});
});
