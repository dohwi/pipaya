import { describe, expect, test } from "bun:test";
import { markSyncDirty, seedSyncKey, ServerSettingsSync, type StoredSetting, type SyncApi, type SyncKey } from "../src/lib/server-settings";

/** An in-memory server with the same last-write-wins rule as server/src/client-settings.ts */
function fakeServer() {
	const data = new Map<string, StoredSetting>();
	const writes: { key: string; value: unknown; at: number; origin: string }[] = [];
	const state = { down: false };
	const api: SyncApi = {
		async clientSettings() {
			if (state.down) throw new Error("down");
			return { settings: Object.fromEntries(data) };
		},
		async clientSetting(key) {
			if (state.down) throw new Error("down");
			const v = data.get(key);
			if (!v) throw Object.assign(new Error("404"), { status: 404 });
			return v;
		},
		async putClientSetting(key, value, at, origin, _signal, extra) {
			if (state.down) throw new Error("down");
			writes.push({ key, value, at, origin });
			const cur = data.get(key);
			const incomingObj = key === "sidebar" && extra?.mergeProjectNames && value && typeof value === "object" && !Array.isArray(value)
				? (value as Record<string, unknown>)
				: null;
			const curObj = incomingObj && cur?.value && typeof cur.value === "object" && !Array.isArray(cur.value)
				? (cur.value as Record<string, unknown>)
				: null;
			if (cur && cur.updatedAt > at) {
				if (incomingObj && curObj) {
					const incNames = (incomingObj.projectNames ?? {}) as Record<string, string>;
					const curNames = (curObj.projectNames ?? {}) as Record<string, string>;
					const merged = { ...incNames, ...curNames };
					if (Object.keys(merged).length > Object.keys(curNames).length) {
						const nextVal = { ...curObj, projectNames: merged };
						const nextAt = Math.max(cur.updatedAt, at) + 1;
						data.set(key, { value: nextVal, updatedAt: nextAt });
						return { value: nextVal, updatedAt: nextAt, applied: true };
					}
				}
				return { ...cur, applied: false };
			}
			let nextVal = value;
			if (incomingObj && curObj && curObj.projectNames && typeof curObj.projectNames === "object") {
				const curNames = curObj.projectNames as Record<string, string>;
				const incNames = (incomingObj.projectNames ?? {}) as Record<string, string>;
				nextVal = { ...incomingObj, projectNames: { ...curNames, ...incNames } };
			}
			data.set(key, { value: nextVal, updatedAt: at });
			return { value: nextVal, updatedAt: at, applied: true };
		},
	};
	return { data, writes, state, api };
}

function device(server: ReturnType<typeof fakeServer>, origin: string, clock: { t: number }, initial: { favModels?: unknown; extensions?: unknown } = {}) {
	const local: Record<string, unknown> = { ...initial };
	const storage = new Map<string, string>();
	const sync = new ServerSettingsSync({
		api: server.api,
		origin,
		storage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => void storage.set(k, v) },
		storageKey: "meta",
		now: () => clock.t,
		debounceMs: 10,
		adapters: {
			favModels: { read: () => local.favModels, apply: (v) => void (local.favModels = v) },
			extensions: { read: () => local.extensions, apply: (v) => void (local.extensions = v) },
		},
	});
	return { local, sync, storage, edit: (key: SyncKey, value: unknown) => { local[key] = value; sync.changed(key); } };
}
const tick = (ms = 40) => new Promise((r) => setTimeout(r, ms));

describe("server settings sync", () => {
	test("first contact: a device's existing settings become the server's value", async () => {
		const s = fakeServer();
		const a = device(s, "A", { t: 100 }, { favModels: ["x"] });
		await a.sync.pull();
		expect(s.data.get("favModels")?.value).toEqual(["x"]);
	});

	test("first contact with nothing local uploads nothing and adopts the server's value", async () => {
		const s = fakeServer();
		s.data.set("favModels", { value: ["srv"], updatedAt: 50 });
		const b = device(s, "B", { t: 100 });
		await b.sync.pull();
		expect(b.local.favModels).toEqual(["srv"]);
		expect(s.writes).toHaveLength(0);
	});

	test("an edit uploads after the debounce, once, and the other device receives it", async () => {
		const s = fakeServer();
		const clock = { t: 1000 };
		const a = device(s, "A", clock);
		const b = device(s, "B", clock);
		await a.sync.pull();
		await b.sync.pull();
		a.edit("favModels", ["m1"]);
		a.edit("favModels", ["m1", "m2"]); // quick second edit coalesces into one upload
		await tick();
		expect(s.writes.filter((w) => w.key === "favModels")).toHaveLength(1);
		await b.sync.onEvent({ key: "favModels", updatedAt: 1000, origin: "A" });
		expect(b.local.favModels).toEqual(["m1", "m2"]);
		// B applying it must not bounce back to the server
		await tick();
		expect(s.writes.filter((w) => w.key === "favModels")).toHaveLength(1);
	});

	test("a device ignores the echo of its own write", async () => {
		const s = fakeServer();
		const a = device(s, "A", { t: 1 });
		await a.sync.pull();
		a.edit("favModels", ["only"]);
		await tick();
		await a.sync.onEvent({ key: "favModels", updatedAt: 1, origin: "A" });
		expect(a.local.favModels).toEqual(["only"]);
	});

	test("last write wins: an older offline edit loses to a newer change from another device", async () => {
		const s = fakeServer();
		const clock = { t: 1000 };
		const a = device(s, "A", clock);
		const b = device(s, "B", clock);
		await a.sync.pull();
		await b.sync.pull();
		s.state.down = true; // B goes offline and edits at t=1100
		clock.t = 1100;
		b.edit("favModels", ["from-b"]);
		await tick();
		s.state.down = false;
		s.data.set("favModels", { value: ["from-a"], updatedAt: 1200 }); // A edited later
		await b.sync.pull();
		expect(b.local.favModels).toEqual(["from-a"]);
		expect(s.data.get("favModels")?.value).toEqual(["from-a"]);
	});

	test("an offline edit that is the newest is uploaded on reconnect, and survives a restart", async () => {
		const s = fakeServer();
		const clock = { t: 1000 };
		const a = device(s, "A", clock);
		await a.sync.pull();
		s.state.down = true;
		clock.t = 2000;
		a.edit("favModels", ["offline"]);
		await tick();
		expect(s.data.get("favModels")?.value).not.toEqual(["offline"]);
		// "restart": a new engine over the same storage still knows the edit is unconfirmed
		const again = new ServerSettingsSync({
			api: s.api, origin: "A", storage: { getItem: (k) => a.storage.get(k) ?? null, setItem: (k, v) => void a.storage.set(k, v) }, storageKey: "meta", now: () => clock.t, debounceMs: 10,
			adapters: { favModels: { read: () => a.local.favModels, apply: (v) => void (a.local.favModels = v) } },
		});
		s.state.down = false;
		await again.pull();
		expect(s.data.get("favModels")).toEqual({ value: ["offline"], updatedAt: 2000 });
	});

	test("a failed pull leaves the local copy alone and throws", async () => {
		const s = fakeServer();
		const a = device(s, "A", { t: 1 }, { favModels: ["keep"] });
		s.state.down = true;
		await expect(a.sync.pull()).rejects.toThrow();
		expect(a.local.favModels).toEqual(["keep"]);
	});

	test("an edit made while an upload is in flight is not lost", async () => {
		const s = fakeServer();
		const clock = { t: 10 };
		const a = device(s, "A", clock);
		await a.sync.pull();
		const put = s.api.putClientSetting;
		s.api.putClientSetting = async (...args) => { await tick(30); return put(...args); };
		a.edit("favModels", ["one"]);
		await tick(20); // upload of "one" is now in flight
		clock.t = 20;
		a.edit("favModels", ["one", "two"]);
		await tick(150);
		expect(s.data.get("favModels")?.value).toEqual(["one", "two"]);
	});

	test("a change that turns out to be nothing does not hide another device's real change", async () => {
		const s = fakeServer();
		const clock = { t: 1000 };
		const a = device(s, "A", clock);
		const b = device(s, "B", clock);
		await a.sync.pull();
		await b.sync.pull();
		a.edit("extensions", ["pkg"]);
		await tick();
		await b.sync.onEvent({ key: "extensions", updatedAt: 1000, origin: "A" });
		clock.t = 5000;
		b.sync.changed("extensions"); // e.g. only switched an extension on: the shared list is the same
		await tick();
		expect(s.writes.filter((w) => w.key === "extensions")).toHaveLength(1);
		clock.t = 2000; // A then edits (its clock is earlier than B's no-op)
		a.edit("extensions", ["pkg", "more"]);
		await tick();
		await b.sync.onEvent({ key: "extensions", updatedAt: 2000, origin: "A" });
		expect(b.local.extensions).toEqual(["pkg", "more"]);
	});

	test("keys without an adapter and unknown keys are ignored", async () => {
		const s = fakeServer();
		const a = device(s, "A", { t: 1 });
		await a.sync.onEvent({ key: "theme", updatedAt: 5, origin: "B" });
		await a.sync.onEvent({ key: 7 });
		expect(a.local).toEqual({});
	});

	test("falls back on 400 when an older server rejects unknown fields (e.g. projectNames) while keeping local data", async () => {
		const s = fakeServer();
		const origPut = s.api.putClientSetting;
		let rejected400 = 0;
		s.api.putClientSetting = async (key, value, at, origin, signal) => {
			if (key === "sidebar" && value && typeof value === "object" && "projectNames" in (value as Record<string, unknown>)) {
				rejected400++;
				const err = Object.assign(new Error("unknown property projectNames"), { status: 400 });
				throw err;
			}
			return origPut(key, value, at, origin, signal);
		};

		let legacy = false;
		let localProjectNames: Record<string, string> = { "/repo": "My Repo" };
		let localPinned: string[] = ["/repo"];
		const readSidebar = () => ({
			pinnedDirs: localPinned,
			...(legacy ? {} : { projectNames: localProjectNames }),
		});
		const sync = new ServerSettingsSync({
			api: s.api,
			adapters: {
				sidebar: {
					read: readSidebar,
					apply: (v) => {
						const o = (v ?? {}) as Record<string, unknown>;
						localPinned = (o.pinnedDirs as string[]) ?? [];
						if (o.projectNames !== undefined) {
							legacy = false;
							localProjectNames = o.projectNames as Record<string, string>;
						}
					},
					fallback: (v, err) => {
						const msg = err instanceof Error ? err.message.toLowerCase() : "";
						if (err !== undefined && !msg.includes("projectnames")) return undefined;
						const rec = v as Record<string, unknown>;
						if (!("projectNames" in rec)) return undefined;
						legacy = true;
						const { projectNames: _, ...rest } = rec;
						return rest;
					},
				},
			},
			storage: (() => {
				const m = new Map<string, string>();
				return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); } };
			})(),
			storageKey: "meta:legacy",
			origin: "A",
			now: () => 1000,
			debounceMs: 5,
		});

		await sync.pull();
		expect(rejected400).toBe(1);
		expect(s.data.get("sidebar")?.value).toEqual({ pinnedDirs: ["/repo"] });
		expect(localProjectNames).toEqual({ "/repo": "My Repo" });

		// Subsequent edits sync without hitting 400 again
		localPinned = ["/repo", "/other"];
		sync.changed("sidebar");
		await tick();
		expect(rejected400).toBe(1);
		expect(s.data.get("sidebar")?.value).toEqual({ pinnedDirs: ["/repo", "/other"] });

		// Re-pulling from the older server preserves local projectNames
		await sync.pull();
		expect(localProjectNames).toEqual({ "/repo": "My Repo" });
	});

	test("onFallbackAccepted fires only when the 400 fallback retry actually succeeds", async () => {
		const s = fakeServer();
		let failAll = true;
		const origPut = s.api.putClientSetting;
		s.api.putClientSetting = async (key, value, at, origin, signal) => {
			if (failAll) throw Object.assign(new Error("sidebar has an unknown field"), { status: 400 });
			if (key === "sidebar" && value && typeof value === "object" && "projectNames" in (value as Record<string, unknown>)) {
				throw Object.assign(new Error("sidebar has an unknown field"), { status: 400 });
			}
			return origPut(key, value, at, origin, signal);
		};
		let acceptedCount = 0;
		const makeSync = (storageKey: string) =>
			new ServerSettingsSync({
				api: s.api,
				adapters: {
					sidebar: {
						read: () => ({ pinnedDirs: ["/repo"], projectNames: { "/repo": "Repo" } }),
						apply: () => {},
						fallback: (v) => {
							const { projectNames: _, ...rest } = v as Record<string, unknown>;
							return rest;
						},
						onFallbackAccepted: () => { acceptedCount++; },
					},
				},
				storage: (() => {
					const m = new Map<string, string>();
					return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); } };
				})(),
				storageKey,
				origin: "A",
				now: () => 1000,
				debounceMs: 5,
			});

		// Retry also fails -> onFallbackAccepted MUST NOT be called.
		await makeSync("meta:fail").pull();
		expect(acceptedCount).toBe(0);

		// Retry succeeds -> onFallbackAccepted fires once.
		failAll = false;
		await makeSync("meta:ok").pull();
		expect(acceptedCount).toBe(1);
	});

	test("a rejected older PUT (applied: false) never discards a newer local edit made while it was in flight", async () => {
		const s = fakeServer();
		const clock = { t: 10 };
		const a = device(s, "A", clock);
		await a.sync.pull();
		// Another device already wrote at t=20 on the server
		s.data.set("favModels", { value: ["remote-20"], updatedAt: 20 });

		const gate = Promise.withResolvers<void>();
		const origPut = s.api.putClientSetting;
		let call = 0;
		s.api.putClientSetting = async (key, value, at, origin, signal) => {
			call++;
			if (call === 1) await gate.promise;
			return origPut(key, value, at, origin, signal);
		};

		// First local edit at t=10 (will be rejected by server's t=20)
		a.edit("favModels", ["local-10"]);
		await tick(25); // PUT #1 is now in flight
		expect(call).toBe(1);

		// While PUT #1 is in flight, user edits again at t=30
		clock.t = 30;
		a.edit("favModels", ["local-30"]);
		gate.resolve(); // PUT #1 resolves with applied: false (remote-20)
		await tick(60);

		// Newer local edit must survive and win on the server
		expect(a.local.favModels).toEqual(["local-30"]);
		expect(s.data.get("favModels")).toEqual({ value: ["local-30"], updatedAt: 30 });
	});

	test("a rejected older PUT never inflates an older second local edit above the remote timestamp", async () => {
		const s = fakeServer();
		const clock = { t: 10 };
		const a = device(s, "A", clock);
		await a.sync.pull();
		// Another device already wrote at t=20 on the server
		s.data.set("favModels", { value: ["remote-20"], updatedAt: 20 });

		const gate = Promise.withResolvers<void>();
		const origPut = s.api.putClientSetting;
		let call = 0;
		s.api.putClientSetting = async (key, value, at, origin, signal) => {
			call++;
			if (call === 1) await gate.promise;
			return origPut(key, value, at, origin, signal);
		};

		// First local edit at t=10
		a.edit("favModels", ["local-10"]);
		await tick(25);
		expect(call).toBe(1);

		// Second local edit at t=15 (still OLDER than remote's t=20!)
		clock.t = 15;
		a.edit("favModels", ["local-15"]);
		gate.resolve();
		await tick(60);

		// Remote t=20 must win — local t=15 must NOT be inflated to t=20
		expect(a.local.favModels).toEqual(["remote-20"]);
		expect(s.data.get("favModels")).toEqual({ value: ["remote-20"], updatedAt: 20 });
	});

	test("a late PUT response (applied or rejected) never downgrades a newer SSE onEvent that already converged", async () => {
		const s = fakeServer();
		const clock = { t: 10 };
		const a = device(s, "A", clock);
		await a.sync.pull();

		const gate = Promise.withResolvers<void>();
		const origPut = s.api.putClientSetting;
		s.api.putClientSetting = async (key, value, at, origin, signal) => {
			const res = await origPut(key, value, at, origin, signal);
			await gate.promise;
			return res;
		};

		a.edit("favModels", ["local-10"]);
		await tick(25); // PUT(at=10) succeeded on server, response delayed

		// Device B writes at t=30 and SSE delivers it before A's PUT response returns
		s.data.set("favModels", { value: ["remote-30"], updatedAt: 30 });
		await a.sync.onEvent({ key: "favModels", updatedAt: 30, origin: "B" });
		expect(a.local.favModels).toEqual(["remote-30"]);

		// Now A's stale PUT(at=10) response returns: it must NOT downgrade local/known/meta
		gate.resolve();
		await tick(40);
		expect(a.local.favModels).toEqual(["remote-30"]);

		// Editing back to ["local-10"] at t=40 must still upload (proving `known` wasn't reverted to ["local-10"])
		s.api.putClientSetting = origPut;
		clock.t = 40;
		a.edit("favModels", ["local-10"]);
		await tick(40);
		expect(s.data.get("favModels")).toEqual({ value: ["local-10"], updatedAt: 40 });
	});

	test("tie-timestamp SSE from another device applies cleanly, and warm reconnect() flushes offline dirty edits or retries failed initial pull", async () => {
		const s = fakeServer();
		const clock = { t: 100 };
		const a = device(s, "A", clock);
		await a.sync.pull();
		a.edit("favModels", ["a-100"]);
		await tick(40);
		expect(s.data.get("favModels")).toEqual({ value: ["a-100"], updatedAt: 100 });

		// Device B writes at the exact same millisecond t=100 (server accepts ties)
		s.data.set("favModels", { value: ["b-100"], updatedAt: 100 });
		await a.sync.onEvent({ key: "favModels", updatedAt: 100, origin: "B" });
		expect(a.local.favModels).toEqual(["b-100"]);

		// Offline edit fails its debounced PUT, then warm reconnect() flushes it without needing a full pull
		s.state.down = true;
		clock.t = 120;
		a.edit("favModels", ["a-120"]);
		await tick(40);
		expect(s.data.get("favModels")).toEqual({ value: ["b-100"], updatedAt: 100 });
		s.state.down = false;
		await a.sync.reconnect();
		expect(s.data.get("favModels")).toEqual({ value: ["a-120"], updatedAt: 120 });

		// When initial pull failed on a fresh device, reconnect() retries pull()
		s.state.down = true;
		const b = device(s, "B", { t: 50 });
		await b.sync.pull().catch(() => {});
		s.state.down = false;
		await b.sync.reconnect();
		expect(b.local.favModels).toEqual(["a-120"]);
	});

	test("pull passes only configured adapter keys to clientSettings so sidebar-only sync skips large unrelated keys", async () => {
		const s = fakeServer();
		s.data.set("extensions", { value: { huge: true }, updatedAt: 10 });
		s.data.set("sidebar", { value: { pinnedDirs: ["/a"] }, updatedAt: 20 });
		const askedKeys: (readonly SyncKey[] | undefined)[] = [];
		const api: SyncApi = {
			clientSettings: async (_signal, keys) => {
				askedKeys.push(keys);
				if (!keys?.length) return s.api.clientSettings();
				const out: Record<string, StoredSetting> = {};
				for (const k of keys) {
					const hit = s.data.get(k);
					if (hit) out[k] = hit;
				}
				return { settings: out };
			},
			clientSetting: (key) => s.api.clientSetting(key),
			putClientSetting: (...args) => s.api.putClientSetting(...args),
		};
		let local: unknown;
		const bag = new Map<string, string>();
		const sync = new ServerSettingsSync({
			api,
			origin: "A",
			storage: { getItem: (k) => bag.get(k) ?? null, setItem: (k, v) => void bag.set(k, v) },
			storageKey: "meta:single",
			now: () => 50,
			debounceMs: 5,
			adapters: { sidebar: { read: () => local, apply: (v) => { local = v; } } },
		});
		await sync.pull();
		expect(askedKeys).toEqual([["sidebar"]]);
		expect(local).toEqual({ pinnedDirs: ["/a"] });
	});

	test("slow initial pull never reverts a local edit that already succeeded via PUT while GET was in flight", async () => {
		const s = fakeServer();
		s.data.set("favModels", { value: ["old-10"], updatedAt: 10 });
		const gate = Promise.withResolvers<void>();
		const origList = s.api.clientSettings;
		s.api.clientSettings = async (signal) => {
			const snap = await origList(signal);
			await gate.promise;
			return snap;
		};
		const a = device(s, "A", { t: 20 });
		const pulling = a.sync.pull();
		// User edits and PUT succeeds at t=20 before the slow initial GET finishes
		a.edit("favModels", ["new-20"]);
		await tick(40);
		expect(s.data.get("favModels")).toEqual({ value: ["new-20"], updatedAt: 20 });

		// Stale GET(old-10) now resolves: must NOT roll local back to old-10
		gate.resolve();
		await pulling;
		expect(a.local.favModels).toEqual(["new-20"]);
	});

	test("skipped older SSE still refreshes known so reverting locally back to pre-remote value uploads, and failed SSE GET recovers on warm reconnect()", async () => {
		const s = fakeServer();
		s.data.set("favModels", { value: ["X"], updatedAt: 10 });
		const clock = { t: 20 };
		const a = device(s, "A", clock);
		await a.sync.pull();

		// Device B writes Y@20 on server
		s.data.set("favModels", { value: ["Y"], updatedAt: 20 });
		// Device A edits X -> Z@22 -> X@23 before B's SSE GET finishes
		const getGate = Promise.withResolvers<void>();
		const origGet = s.api.clientSetting;
		let hold = true;
		s.api.clientSetting = async (key, signal) => {
			if (hold) {
				hold = false;
				await getGate.promise;
			}
			return origGet(key, signal);
		};
		const ev = a.sync.onEvent({ key: "favModels", updatedAt: 20, origin: "B" });
		clock.t = 22;
		a.edit("favModels", ["Z"]);
		clock.t = 23;
		a.edit("favModels", ["X"]);
		getGate.resolve();
		await ev;
		await tick(40);
		// Because known updated to "Y", A's revert to "X"@23 MUST upload and win over "Y"@20
		expect(s.data.get("favModels")).toEqual({ value: ["X"], updatedAt: 23 });

		// Now an SSE GET fails transiently; warm reconnect() must refetch that missed key
		s.data.set("favModels", { value: ["B-30"], updatedAt: 30 });
		s.api.clientSetting = async () => { throw new Error("net"); };
		await a.sync.onEvent({ key: "favModels", updatedAt: 30, origin: "B" });
		expect(a.local.favModels).toEqual(["X"]);
		s.api.clientSetting = origGet;
		await a.sync.reconnect();
		expect(a.local.favModels).toEqual(["B-30"]);
	});

	test("same-ms tie SSE arriving during an in-flight local PUT triggers re-verification so client converges with server winner, and onPulled fires on warm reconnect recovery", async () => {
		const s = fakeServer();
		const clock = { t: 100 };
		let pulledCalls = 0;
		const bag = new Map<string, string>();
		let local: unknown;
		const sync = new ServerSettingsSync({
			api: s.api,
			origin: "A",
			storage: { getItem: (k) => bag.get(k) ?? null, setItem: (k, v) => void bag.set(k, v) },
			storageKey: "meta:tie",
			now: () => clock.t,
			debounceMs: 5,
			onPulled: () => { pulledCalls++; },
			adapters: { favModels: { read: () => local, apply: (v) => { local = v; } } },
		});

		// Initial pull fails, then warm reconnect() recovers and fires onPulled
		s.state.down = true;
		await sync.pull().catch(() => {});
		expect(pulledCalls).toBe(0);
		s.state.down = false;
		await sync.reconnect();
		expect(pulledCalls).toBe(1);

		// Gate A's PUT(at=100) response while B overwrites at the exact same ms t=100
		const putGate = Promise.withResolvers<void>();
		const origPut = s.api.putClientSetting;
		s.api.putClientSetting = async (key, value, at, origin, signal) => {
			const res = await origPut(key, value, at, origin, signal);
			await putGate.promise;
			return res;
		};
		local = ["A-100"];
		sync.changed("favModels");
		await tick(20); // PUT succeeded on server, response held
		s.data.set("favModels", { value: ["B-100"], updatedAt: 100 });
		await sync.onEvent({ key: "favModels", updatedAt: 100, origin: "B" });
		putGate.resolve();
		await tick(40);
		// Client must have re-fetched the authoritative tie winner B-100
		expect(local).toEqual(["B-100"]);
	});

	test("slow SSE GET reading pre-PUT value at same ms never reverts a successful local PUT, and failed SSE during pull keeps needsRefetch armed", async () => {
		const s = fakeServer();
		s.data.set("favModels", { value: ["Y"], updatedAt: 100 });
		const clock = { t: 100 };
		let appliedCount = 0;
		const bag = new Map<string, string>();
		let local: unknown = ["init"];
		const sync = new ServerSettingsSync({
			api: s.api,
			origin: "A",
			storage: { getItem: (k) => bag.get(k) ?? null, setItem: (k, v) => void bag.set(k, v) },
			storageKey: "meta:slowget",
			now: () => clock.t,
			debounceMs: 5,
			onApplied: () => { appliedCount++; },
			adapters: { favModels: { read: () => local, apply: (v) => { local = v; } } },
		});
		await sync.pull();
		expect(local).toEqual(["Y"]);

		// Delay B's SSE GET response after it already read Y@100
		const getGate = Promise.withResolvers<void>();
		const origGet = s.api.clientSetting;
		let delayOnce = true;
		s.api.clientSetting = async (key, signal) => {
			const snap = await origGet(key, signal);
			if (delayOnce) {
				delayOnce = false;
				await getGate.promise;
			}
			return snap;
		};
		const ev = sync.onEvent({ key: "favModels", updatedAt: 100, origin: "B" });
		// While GET(Y@100) is delayed, A writes X@100 and succeeds cleanly
		local = ["X"];
		sync.changed("favModels");
		await tick(40);
		expect(s.data.get("favModels")).toEqual({ value: ["X"], updatedAt: 100 });

		// Now stale GET(Y@100) arrives: must re-fetch and keep authoritative X@100 (NOT revert to Y!)
		getGate.resolve();
		await ev;
		await tick(30);
		expect(local).toEqual(["X"]);

		// Now test failed SSE during slow pull keeping needsRefetch armed + onApplied firing on warm reconnect refetch
		const s2 = fakeServer();
		s2.data.set("favModels", { value: ["old-10"], updatedAt: 10 });
		const pullGate = Promise.withResolvers<void>();
		const origList2 = s2.api.clientSettings;
		const origGet2 = s2.api.clientSetting;
		s2.api.clientSettings = async (signal, keys) => {
			const snap = await origList2(signal, keys);
			await pullGate.promise;
			return snap;
		};
		let failGet = true;
		s2.api.clientSetting = async (key, signal) => {
			if (failGet) throw new Error("net");
			return origGet2(key, signal);
		};
		let local2: unknown;
		let applied2 = 0;
		const bag2 = new Map<string, string>();
		let syncedOnPull: ReadonlySet<SyncKey> = new Set();
		const sync2 = new ServerSettingsSync({
			api: s2.api,
			origin: "A",
			storage: { getItem: (k) => bag2.get(k) ?? null, setItem: (k, v) => void bag2.set(k, v) },
			storageKey: "meta:pullfail",
			now: () => 50,
			debounceMs: 5,
			onPulled: (keys) => { syncedOnPull = keys; },
			onApplied: () => { applied2++; },
			adapters: { favModels: { read: () => local2, apply: (v) => { local2 = v; } } },
		});
		const pulling2 = sync2.pull();
		s2.data.set("favModels", { value: ["new-20"], updatedAt: 20 });
		await sync2.onEvent({ key: "favModels", updatedAt: 20, origin: "B" }); // GET fails -> sets needsRefetch
		pullGate.resolve();
		await pulling2;
		// Pull must NOT have overwritten with old-10, cleared needsRefetch, or reported favModels as synced
		expect(local2).toBeUndefined();
		expect(syncedOnPull.has("favModels")).toBe(false);
		failGet = false;
		await sync2.reconnect();
		expect(local2).toEqual(["new-20"]);
		expect(applied2).toBe(1);
		expect(appliedCount).toBeGreaterThanOrEqual(1);
	});

	test("beforeDirtyPush merges legacy remote projectNames before a winning dirty offline edit overwrites the server", async () => {
		const s = fakeServer();
		s.data.set("sidebar", { value: { projects: [], projectNames: { "/r1": "Alpha" } }, updatedAt: 100 });
		const bag = new Map<string, string>();
		bag.set("meta:legacy-dirty", JSON.stringify({ sidebar: { at: 200, dirty: true, base: 50 } }));
		let legacy = true;
		const localNames: Record<string, string> = { "/r2": "Beta" };
		const sync = new ServerSettingsSync({
			api: s.api,
			origin: "B",
			storage: { getItem: (k) => bag.get(k) ?? null, setItem: (k, v) => void bag.set(k, v) },
			storageKey: "meta:legacy-dirty",
			now: () => 250,
			debounceMs: 5,
			adapters: {
				sidebar: {
					read: () => ({
						projects: [{ id: "p1", name: "Offline", dirs: ["/a", "/b"] }],
						...(legacy ? {} : { projectNames: { ...localNames } }),
					}),
					apply: () => {},
					beforeDirtyPush: (remote) => {
						legacy = false;
						const r = (remote as { projectNames?: Record<string, string> }).projectNames ?? {};
						Object.assign(localNames, r);
					},
				},
			},
		});
		await sync.pull();
		expect(s.data.get("sidebar")).toEqual({
			value: {
				projects: [{ id: "p1", name: "Offline", dirs: ["/a", "/b"] }],
				projectNames: { "/r2": "Beta", "/r1": "Alpha" },
			},
			updatedAt: 200,
		});
	});

	test("deferPush prevents an early local edit from outrunning initial pull before legacy projectNames merge, and two concurrent legacy migrations keep both names", async () => {
		// Part 1: early local edit while initial pull is slow
		const s = fakeServer();
		s.data.set("sidebar", { value: { projects: [], projectNames: { "/r1": "Alpha" } }, updatedAt: 100 });
		const pullGate = Promise.withResolvers<void>();
		const origList = s.api.clientSettings;
		s.api.clientSettings = async (signal, keys) => {
			const snap = await origList(signal, keys);
			await pullGate.promise;
			return snap;
		};
		let legacy = true;
		let mergeFlag = false;
		const localNames: Record<string, string> = { "/r2": "Beta" };
		let localProjects: unknown[] = [];
		const bag = new Map<string, string>();
		const sync = new ServerSettingsSync({
			api: s.api,
			origin: "B",
			storage: { getItem: (k) => bag.get(k) ?? null, setItem: (k, v) => void bag.set(k, v) },
			storageKey: "meta:defer",
			now: () => 200,
			debounceMs: 5,
			adapters: {
				sidebar: {
					read: () => ({
						projects: localProjects,
						...(legacy ? {} : { projectNames: { ...localNames } }),
					}),
					apply: () => {},
					deferPush: () => legacy,
					beforeDirtyPush: (remote) => {
						legacy = false;
						mergeFlag = true;
						const r = (remote as { projectNames?: Record<string, string> } | undefined)?.projectNames ?? {};
						Object.assign(localNames, r);
					},
					putExtra: () => (mergeFlag ? { mergeProjectNames: true } : undefined),
					onPutSettled: () => { mergeFlag = false; },
				},
			},
		});
		const pulling = sync.pull();
		// User edits before initial pull resolves; debounce timer fires while pull is still pending
		localProjects = [{ id: "p1", name: "Early", dirs: ["/a", "/b"] }];
		sync.changed("sidebar");
		await tick(30);
		// Must NOT have sent a premature legacy PUT that wipes Alpha
		expect(s.writes.length).toBe(0);
		expect((s.data.get("sidebar")?.value as { projectNames?: unknown } | undefined)?.projectNames).toEqual({ "/r1": "Alpha" });

		// Once initial pull resolves, beforeDirtyPush merges Alpha + Beta and pushes with mergeProjectNames
		pullGate.resolve();
		await pulling;
		expect(s.writes.length).toBe(1);
		expect(s.data.get("sidebar")).toEqual({
			value: {
				projects: [{ id: "p1", name: "Early", dirs: ["/a", "/b"] }],
				projectNames: { "/r2": "Beta", "/r1": "Alpha" },
			},
			updatedAt: 200,
		});

		// Part 2: two legacy devices A (Alpha) and B (Beta) both read the same pre-upgrade sidebar and migrate concurrently
		const s2 = fakeServer();
		s2.data.set("sidebar", { value: { projects: [] }, updatedAt: 100 });
		const makeLegacyDev = (origin: string, nameKey: string, nameVal: string, at: number) => {
			let devLegacy = true;
			let devMerge = false;
			let state: Record<string, unknown> = { projects: [] };
			let names: Record<string, string> = { [nameKey]: nameVal };
			const b = new Map<string, string>();
			const eng = new ServerSettingsSync({
				api: s2.api,
				origin,
				storage: { getItem: (k) => b.get(k) ?? null, setItem: (k, v) => void b.set(k, v) },
				storageKey: `meta:${origin}`,
				now: () => at,
				debounceMs: 5,
				onPulled: (keys) => {
					if (keys.has("sidebar") && devLegacy) {
						devLegacy = false;
						devMerge = true;
						eng.changed("sidebar");
					}
				},
				adapters: {
					sidebar: {
						read: () => ({ ...state, ...(devLegacy ? {} : { projectNames: { ...names } }) }),
						apply: (v) => {
							const o = v as Record<string, unknown>;
							state = { ...o };
							if (o.projectNames && typeof o.projectNames === "object") names = { ...(o.projectNames as Record<string, string>) };
						},
						deferPush: () => devLegacy,
						putExtra: () => (devMerge ? { mergeProjectNames: true } : undefined),
						onPutSettled: () => { devMerge = false; },
					},
				},
			});
			return { eng, getNames: () => names };
		};
		const devA = makeLegacyDev("A", "/r1", "Alpha", 200);
		const devB = makeLegacyDev("B", "/r2", "Beta", 205);
		// Both pull the same empty-projectNames snapshot before either PUT completes
		await Promise.all([devA.eng.pull(), devB.eng.pull()]);
		await tick(40);
		// Server holds BOTH names, and B already received merged names from its PUT response
		expect((s2.data.get("sidebar")?.value as { projectNames?: unknown } | undefined)?.projectNames).toEqual({ "/r1": "Alpha", "/r2": "Beta" });
		expect(devB.getNames()).toEqual({ "/r1": "Alpha", "/r2": "Beta" });
		// A receives B's SSE and converges to BOTH names too
		await devA.eng.onEvent({ key: "sidebar", updatedAt: s2.data.get("sidebar")!.updatedAt, origin: "B" });
		expect(devA.getNames()).toEqual({ "/r1": "Alpha", "/r2": "Beta" });
	});

	test("per-key deferPush stays armed after pull() skips a key on failed SSE GET until refetchKey() actually reads remote state", async () => {
		const s = fakeServer();
		s.data.set("sidebar", { value: { projects: [], projectNames: { "/r1": "Alpha" } }, updatedAt: 100 });
		const pullGate = Promise.withResolvers<void>();
		const origList = s.api.clientSettings;
		const origGet = s.api.clientSetting;
		s.api.clientSettings = async (signal, keys) => {
			const snap = await origList(signal, keys);
			await pullGate.promise;
			return snap;
		};
		let failGet = true;
		s.api.clientSetting = async (key, signal) => {
			if (failGet) throw new Error("net");
			return origGet(key, signal);
		};
		let legacy = true;
		let mergeFlag = false;
		const names: Record<string, string> = { "/r2": "Beta" };
		let projects: unknown[] = [];
		const bag = new Map<string, string>();
		const sync = new ServerSettingsSync({
			api: s.api,
			origin: "B",
			storage: { getItem: (k) => bag.get(k) ?? null, setItem: (k, v) => void bag.set(k, v) },
			storageKey: "meta:perkey-defer",
			now: () => 250,
			debounceMs: 5,
			adapters: {
				sidebar: {
					read: () => ({ projects, ...(legacy ? {} : { projectNames: { ...names } }) }),
					apply: () => {},
					deferPush: () => legacy,
					beforeDirtyPush: (remote) => {
						legacy = false;
						mergeFlag = true;
						const r = (remote as { projectNames?: Record<string, string> } | undefined)?.projectNames ?? {};
						Object.assign(names, r);
					},
					putExtra: () => (mergeFlag ? { mergeProjectNames: true } : undefined),
					onPutSettled: () => { mergeFlag = false; },
				},
			},
		});
		const pulling = sync.pull();
		// SSE GET fails during pull -> pull skips "sidebar"
		await sync.onEvent({ key: "sidebar", updatedAt: 100, origin: "A" });
		pullGate.resolve();
		await pulling;

		// User edits and both timer and flush() run BEFORE refetch succeeds: MUST NOT push legacy payload!
		projects = [{ id: "p1", name: "Offline", dirs: ["/a", "/b"] }];
		sync.changed("sidebar");
		await tick(25);
		await sync.flush();
		expect(s.writes.length).toBe(0);
		expect((s.data.get("sidebar")?.value as { projectNames?: unknown } | undefined)?.projectNames).toEqual({ "/r1": "Alpha" });

		// Once refetch succeeds on reconnect(), beforeDirtyPush merges Alpha + Beta and pushes both
		failGet = false;
		await sync.reconnect();
		expect(s.writes.length).toBe(1);
		expect(s.data.get("sidebar")).toEqual({
			value: {
				projects: [{ id: "p1", name: "Offline", dirs: ["/a", "/b"] }],
				projectNames: { "/r2": "Beta", "/r1": "Alpha" },
			},
			updatedAt: 250,
		});
	});

	test("a slow initial pull does not overwrite a newer SSE onEvent that arrived while pull was in flight", async () => {
		const s = fakeServer();
		s.data.set("favModels", { value: ["v10"], updatedAt: 10 });
		const gate = Promise.withResolvers<void>();
		const origList = s.api.clientSettings;
		s.api.clientSettings = async (signal) => {
			const snap = await origList(signal);
			await gate.promise;
			return snap;
		};
		const a = device(s, "A", { t: 100 });
		const pulling = a.sync.pull();
		// While initial GET is waiting, a newer write lands and SSE delivers it
		s.data.set("favModels", { value: ["v20"], updatedAt: 20 });
		await a.sync.onEvent({ key: "favModels", updatedAt: 20, origin: "B" });
		expect(a.local.favModels).toEqual(["v20"]);

		// Now the stale initial pull finishes: it must NOT revert to v10
		gate.resolve();
		await pulling;
		expect(a.local.favModels).toEqual(["v20"]);
	});

	test("markSyncDirty and seedSyncKey preserve offline edits on an inactive server until its sync connects", async () => {
		const s = fakeServer();
		s.data.set("sidebar", { value: { projects: [] }, updatedAt: 50 });
		const bag = new Map<string, string>();
		const storage = { getItem: (k: string) => bag.get(k) ?? null, setItem: (k: string, v: string) => void bag.set(k, v) };
		// Legacy storage had an older base, then an offline edit happens on an inactive server at t=100
		bag.set("pipaya.settings-sync.srvB", JSON.stringify({ sidebar: { at: 50, dirty: false, base: 50 } }));
		seedSyncKey(storage, "pipaya.settings-sync.srvB", "pipaya.sidebar-sync.srvB", "sidebar");
		markSyncDirty(storage, "pipaya.sidebar-sync.srvB", "sidebar", 100);

		let localSidebar: unknown = { projects: [{ id: "p1", name: "B-Proj", dirs: ["/a", "/b"] }] };
		const sync = new ServerSettingsSync({
			api: s.api,
			origin: "A",
			storage,
			storageKey: "pipaya.sidebar-sync.srvB",
			now: () => 120,
			debounceMs: 5,
			adapters: {
				sidebar: { read: () => localSidebar, apply: (v) => { localSidebar = v; } },
			},
		});
		await sync.pull();
		expect(s.data.get("sidebar")).toEqual({ value: { projects: [{ id: "p1", name: "B-Proj", dirs: ["/a", "/b"] }] }, updatedAt: 100 });
	});
});

for (const first of ["pull", "event"]) {
	test(`joining a portable group via ${first} adopts the server before any upload`, async () => {
		const s = fakeServer();
		let local: unknown = "local";
		s.data.set("prefVoice", { value: "shared", updatedAt: 100 });
		const sync = new ServerSettingsSync({
			api: s.api, origin: "joining", now: () => 200,
			storageKey: "meta", storage: { getItem: () => null, setItem: () => {} },
			adapters: { prefVoice: { read: () => local, apply: (v) => { local = v; }, deferPush: () => true } },
		});
		sync.changed("prefVoice");
		await sync.flush();
		if (first === "event") await sync.onEvent({ key: "prefVoice", updatedAt: 100, origin: "other" });
		else await sync.pull();
		expect(local).toBe("shared");
		expect(s.writes).toHaveLength(0);
		local = "edited";
		sync.changed("prefVoice");
		await sync.flush();
		expect(s.data.get("prefVoice")?.value).toBe("edited");
		sync.dispose();
	});
}
