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
			if (!v) throw new Error("404");
			return v;
		},
		async putClientSetting(key, value, at, origin) {
			if (state.down) throw new Error("down");
			writes.push({ key, value, at, origin });
			const cur = data.get(key);
			if (cur && cur.updatedAt > at) return { ...cur, applied: false };
			data.set(key, { value, updatedAt: at });
			return { value, updatedAt: at, applied: true };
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
