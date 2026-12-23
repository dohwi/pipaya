import { describe, expect, test } from "bun:test";
import { CLOSED_SESSIONS_STORAGE_KEY, ClosedSessionStack, reopenLastClosedSession, type ClosedSessionEntry } from "../src/lib/closed-sessions";
import { appTakesKey } from "../src/lib/terminal";
import { DEFAULT_BINDINGS } from "../src/lib/keys";

function memoryStorage(initial?: Record<string, string>) {
	const map = new Map<string, string>(Object.entries(initial ?? {}));
	return {
		map,
		getItem(k: string) {
			return map.get(k) ?? null;
		},
		setItem(k: string, v: string) {
			map.set(k, v);
		},
	};
}

describe("ClosedSessionStack", () => {
	test("pops closed sessions one by one in LIFO order", () => {
		const stack = new ClosedSessionStack({ storage: null });
		stack.push({ server: "s1", session: "a" });
		stack.push({ server: "s1", session: "b" });
		stack.push({ server: "s2", session: "c" });

		expect(stack.size).toBe(3);
		expect(stack.pop()).toEqual({ server: "s2", session: "c" });
		expect(stack.pop()).toEqual({ server: "s1", session: "b" });
		expect(stack.pop()).toEqual({ server: "s1", session: "a" });
		expect(stack.pop()).toBeNull();
		expect(stack.size).toBe(0);
	});

	test("ignores empty server/session ids and max <= 0", () => {
		const stack = new ClosedSessionStack({ storage: null });
		stack.push({ server: "", session: "a" });
		stack.push({ server: "s1", session: "" });
		expect(stack.size).toBe(0);
		expect(stack.remove("", "a")).toBe(false);
		expect(stack.remove("s1", "")).toBe(false);
		expect(stack.forgetServer("")).toBe(false);

		const zero = new ClosedSessionStack({ storage: null, max: 0 });
		zero.push({ server: "s1", session: "a" });
		expect(zero.size).toBe(0);
		expect(zero.pop()).toBeNull();
	});

	test("deduplicates re-closed entries by moving them to the top and enforces max", () => {
		const stack = new ClosedSessionStack({ storage: null, max: 3 });
		stack.push({ server: "s1", session: "a" });
		stack.push({ server: "s1", session: "b" });
		stack.push({ server: "s1", session: "c" });
		// Re-closing `a` moves it to the top without duplicating.
		stack.push({ server: "s1", session: "a" });
		expect(stack.entries()).toEqual([
			{ server: "s1", session: "b" },
			{ server: "s1", session: "c" },
			{ server: "s1", session: "a" },
		]);
		// Pushing a 4th drops the oldest (`b`).
		stack.push({ server: "s1", session: "d" });
		expect(stack.entries()).toEqual([
			{ server: "s1", session: "c" },
			{ server: "s1", session: "a" },
			{ server: "s1", session: "d" },
		]);
	});

	test("pop(usable) discards unusable entries and returns the next usable one", () => {
		const storage = memoryStorage();
		const stack = new ClosedSessionStack({ storage });
		stack.push({ server: "s1", session: "valid" });
		stack.push({ server: "s1", session: "already-open" });
		stack.push({ server: "gone", session: "x" });

		const picked = stack.pop((e) => e.server === "s1" && e.session !== "already-open");
		expect(picked).toEqual({ server: "s1", session: "valid" });
		expect(stack.size).toBe(0);
		expect(JSON.parse(storage.getItem(CLOSED_SESSIONS_STORAGE_KEY)!)).toEqual([]);
	});

	test("remove and forgetServer only drop matching entries", () => {
		const stack = new ClosedSessionStack({ storage: null });
		stack.push({ server: "s1", session: "shared-id" });
		stack.push({ server: "s2", session: "shared-id" });
		stack.push({ server: "s2", session: "other" });

		expect(stack.remove("s1", "missing")).toBe(false);
		expect(stack.remove("s1", "shared-id")).toBe(true);
		expect(stack.has("s1", "shared-id")).toBe(false);
		expect(stack.has("s2", "shared-id")).toBe(true);

		expect(stack.forgetServer("unknown")).toBe(false);
		expect(stack.forgetServer("s2")).toBe(true);
		expect(stack.size).toBe(0);
	});

	test("persists to storage and hydrates cleanly across reloads", () => {
		const storage = memoryStorage();
		const first = new ClosedSessionStack({ storage });
		first.push({ server: "s1", session: "a" });
		first.push({ server: "s2", session: "b" });
		first.push({ server: "s1", session: "c" });

		const second = new ClosedSessionStack({ storage });
		expect(second.entries()).toEqual([
			{ server: "s1", session: "a" },
			{ server: "s2", session: "b" },
			{ server: "s1", session: "c" },
		]);

		second.clear();
		const third = new ClosedSessionStack({ storage });
		expect(third.size).toBe(0);
	});

	test("handles corrupt storage data and throwing storage safely", () => {
		const badJson = memoryStorage({ [CLOSED_SESSIONS_STORAGE_KEY]: "{not-json" });
		expect(new ClosedSessionStack({ storage: badJson }).size).toBe(0);

		const nonArray = memoryStorage({ [CLOSED_SESSIONS_STORAGE_KEY]: '{"server":"s1","session":"a"}' });
		expect(new ClosedSessionStack({ storage: nonArray }).size).toBe(0);

		const mixed = memoryStorage({
			[CLOSED_SESSIONS_STORAGE_KEY]: JSON.stringify([
				null,
				{ server: "", session: "a" },
				{ server: "s1", session: 123 },
				{ server: "s1", session: "a" },
				{ server: "s1", session: "b" },
				{ server: "s1", session: "a" },
				{ server: "s1", session: "c" },
			]),
		});
		const hydrated = new ClosedSessionStack({ storage: mixed, max: 2 });
		expect(hydrated.entries()).toEqual([
			{ server: "s1", session: "a" },
			{ server: "s1", session: "c" },
		]);

		const broken = {
			getItem() {
				throw new Error("SecurityError");
			},
			setItem() {
				throw new Error("QuotaExceededError");
			},
		};
		const safe = new ClosedSessionStack({ storage: broken });
		safe.push({ server: "s1", session: "a" });
		expect(safe.pop()).toEqual({ server: "s1", session: "a" });
	});
});

test("retains the prior pin across hydration and a transient restore", () => {
	const state = new Map<string, string>();
	const storage = { getItem: (key: string) => state.get(key) ?? null, setItem: (key: string, value: string) => { state.set(key, value); } };
	const entry = { server: "s", session: "chat", pinned: true } as const;
	new ClosedSessionStack({ storage }).push(entry);
	const restored = new ClosedSessionStack({ storage });
	expect(restored.get("s", "chat")).toEqual(entry);
	restored.restore(restored.pop()!);
	expect(restored.pop()).toEqual(entry);
});

describe("reopenLastClosedSession", () => {
	test("reopens closed sessions one by one across servers in LIFO order", async () => {
		const stack = new ClosedSessionStack({ storage: null });
		stack.push({ server: "s1", session: "a" });
		stack.push({ server: "s2", session: "b" });

		const opened: ClosedSessionEntry[] = [];
		const openSet = new Set<string>();
		let emptyCount = 0;

		const deps = {
			hasServer: (s: string) => s === "s1" || s === "s2",
			isOpen: (s: string, id: string) => openSet.has(`${s}:${id}`),
			reopen: async (e: ClosedSessionEntry) => e,
			isNotFound: () => false,
			onReopened: (e: ClosedSessionEntry) => {
				openSet.add(`${e.server}:${e.session}`);
				opened.push(e);
			},
			onError: () => {
				throw new Error("unexpected error");
			},
			onEmpty: () => {
				emptyCount++;
			},
		};

		expect(await reopenLastClosedSession(stack, deps)).toBe(true);
		expect(await reopenLastClosedSession(stack, deps)).toBe(true);
		expect(await reopenLastClosedSession(stack, deps)).toBe(false);
		expect(opened).toEqual([
			{ server: "s2", session: "b" },
			{ server: "s1", session: "a" },
		]);
		expect(emptyCount).toBe(1);
	});

	test("skips removed servers, already-open sessions, and 404 permanently deleted sessions", async () => {
		const stack = new ClosedSessionStack({ storage: null });
		stack.push({ server: "s1", session: "good" });
		stack.push({ server: "s1", session: "deleted-404" });
		stack.push({ server: "s1", session: "already-open" });
		stack.push({ server: "removed-srv", session: "x" });

		const calls: string[] = [];
		const notFound: string[] = [];
		const reopened: string[] = [];

		const ok = await reopenLastClosedSession(stack, {
			hasServer: (s) => s === "s1",
			isOpen: (_s, id) => id === "already-open",
			reopen: async (e) => {
				calls.push(e.session);
				if (e.session === "deleted-404") throw { status: 404 };
				return e.session;
			},
			isNotFound: (err) => (err as { status?: number })?.status === 404,
			onNotFound: (e) => notFound.push(e.session),
			onReopened: (_e, res) => {
				reopened.push(res);
			},
			onError: () => {
				throw new Error("unexpected error");
			},
			onEmpty: () => {
				throw new Error("unexpected empty");
			},
		});

		expect(ok).toBe(true);
		expect(calls).toEqual(["deleted-404", "good"]);
		expect(notFound).toEqual(["deleted-404"]);
		expect(reopened).toEqual(["good"]);
		expect(stack.size).toBe(0);
	});

	test("calls onEmpty when all remaining entries return 404", async () => {
		const stack = new ClosedSessionStack({ storage: null });
		stack.push({ server: "s1", session: "gone-1" });
		stack.push({ server: "s1", session: "gone-2" });

		let empty = 0;
		const notFound: string[] = [];
		const ok = await reopenLastClosedSession(stack, {
			hasServer: () => true,
			isOpen: () => false,
			reopen: async () => {
				throw { status: 404 };
			},
			isNotFound: (err) => (err as { status?: number })?.status === 404,
			onNotFound: (e) => notFound.push(e.session),
			onReopened: () => {},
			onError: () => {
				throw new Error("unexpected error");
			},
			onEmpty: () => {
				empty++;
			},
		});

		expect(ok).toBe(false);
		expect(notFound).toEqual(["gone-2", "gone-1"]);
		expect(empty).toBe(1);
		expect(stack.size).toBe(0);
	});

	test("restores the entry on transient errors and does not skip to older sessions", async () => {
		const stack = new ClosedSessionStack({ storage: null });
		stack.push({ server: "s1", session: "older" });
		stack.push({ server: "s1", session: "latest" });

		const errors: string[] = [];
		const ok = await reopenLastClosedSession(stack, {
			hasServer: () => true,
			isOpen: () => false,
			reopen: async () => {
				throw { status: 409, message: "max sessions" };
			},
			isNotFound: (err) => (err as { status?: number })?.status === 404,
			onReopened: () => {},
			onError: (e) => errors.push(e.session),
			onEmpty: () => {},
		});

		expect(ok).toBe(false);
		expect(errors).toEqual(["latest"]);
		expect(stack.entries()).toEqual([
			{ server: "s1", session: "older" },
			{ server: "s1", session: "latest" },
		]);
	});

	test("does not restore entry on error if session opened or server disappeared mid-flight", async () => {
		const stack = new ClosedSessionStack({ storage: null });
		stack.push({ server: "s1", session: "latest" });

		let serverPresent = true;
		const ok = await reopenLastClosedSession(stack, {
			hasServer: () => serverPresent,
			isOpen: () => false,
			reopen: async () => {
				serverPresent = false;
				throw new Error("network");
			},
			isNotFound: () => false,
			onReopened: () => {},
			onError: () => {},
			onEmpty: () => {},
		});

		expect(ok).toBe(false);
		expect(stack.size).toBe(0);
	});

	test("aborts cleanly without calling onReopened if server disappears mid-flight after reopen resolves", async () => {
		const stack = new ClosedSessionStack({ storage: null });
		stack.push({ server: "s1", session: "a" });

		let serverPresent = true;
		let reopenedCalled = false;
		const ok = await reopenLastClosedSession(stack, {
			hasServer: () => serverPresent,
			isOpen: () => false,
			reopen: async (e) => {
				serverPresent = false;
				return e;
			},
			isNotFound: () => false,
			onReopened: () => {
				reopenedCalled = true;
			},
			onError: () => {},
			onEmpty: () => {},
		});

		expect(ok).toBe(false);
		expect(reopenedCalled).toBe(false);
		expect(stack.size).toBe(0);
	});

	test("does not put session back on closed stack if onReopened throws after server unclosed it", async () => {
		const stack = new ClosedSessionStack({ storage: null });
		stack.push({ server: "s1", session: "a" });

		await expect(
			reopenLastClosedSession(stack, {
				hasServer: () => true,
				isOpen: () => false,
				reopen: async (e) => e,
				isNotFound: () => false,
				onReopened: () => {
					throw new Error("ui failure");
				},
				onError: () => {},
				onEmpty: () => {},
			}),
		).rejects.toThrow("ui failure");
		expect(stack.size).toBe(0);
	});

	test("preserves LIFO position when another session is closed while a failing reopen is in flight", async () => {
		const stack = new ClosedSessionStack({ storage: null });
		stack.push({ server: "s1", session: "a" });
		stack.push({ server: "s1", session: "b" });

		const ok = await reopenLastClosedSession(stack, {
			hasServer: () => true,
			isOpen: () => false,
			reopen: async () => {
				// User closes `c` while reopening `b` is still in flight and then fails.
				stack.push({ server: "s1", session: "c" });
				throw new Error("offline");
			},
			isNotFound: () => false,
			onReopened: () => {},
			onError: () => {},
			onEmpty: () => {},
		});

		expect(ok).toBe(false);
		expect(stack.entries()).toEqual([
			{ server: "s1", session: "a" },
			{ server: "s1", session: "b" },
			{ server: "s1", session: "c" },
		]);
	});

	test("serialized rapid reopens preserve strict LIFO order without racing", async () => {
		const stack = new ClosedSessionStack({ storage: null });
		stack.push({ server: "s1", session: "first" });
		stack.push({ server: "s1", session: "second" });

		const opened: string[] = [];
		let queue: Promise<void> = Promise.resolve();
		const trigger = () => {
			const run = queue.then(() =>
				reopenLastClosedSession(stack, {
					hasServer: () => true,
					isOpen: (_s, id) => opened.includes(id),
					reopen: async (e) => {
						await new Promise((r) => setTimeout(r, e.session === "second" ? 20 : 1));
						return e.session;
					},
					isNotFound: () => false,
					onReopened: (_e, id) => {
						opened.push(id);
					},
					onError: () => {},
					onEmpty: () => {},
				}),
			);
			queue = run.then(
				() => {},
				() => {},
			);
			return run;
		};

		const [r1, r2] = await Promise.all([trigger(), trigger()]);
		expect([r1, r2]).toEqual([true, true]);
		expect(opened).toEqual(["second", "first"]);
		expect(stack.size).toBe(0);
	});

	test("default Mod+Shift+T shortcut reaches the app even when a terminal pane is focused", () => {
		const key = { code: "KeyT", ctrlKey: true, metaKey: false, altKey: false, shiftKey: true };
		expect(DEFAULT_BINDINGS.reopenSession).toBe("Mod+Shift+T");
		expect(appTakesKey(key, DEFAULT_BINDINGS, false)).toBe(true);
	});
});
