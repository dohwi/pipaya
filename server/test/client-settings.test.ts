import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp, type App } from "../src/app.ts";
import type { Config } from "../src/config.ts";
import { SERVER_SCOPED_KEYS } from "../src/client-settings.ts";

let app: App;
let dir: string;
const api = async (method: any, url: string, payload?: unknown, auth = true) => {
	const r = await app.server.inject({
		method,
		url,
		headers: { ...(auth ? { authorization: "Bearer test-token" } : {}), ...(payload !== undefined ? { "content-type": "application/json" } : {}) },
		...(payload !== undefined ? { payload: JSON.stringify(payload) } : {}),
	});
	return { status: r.statusCode, json: r.body ? r.json() : undefined };
};

beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), "pipaya-client-settings-"));
	const cfg: Config = { host: "0.0.0.0", port: 0, dataDir: dir, dbPath: join(dir, "db.sqlite"), token: "test-token", workspaceRoot: join(dir, "ws"), logLevel: "silent" };
	app = await buildApp(cfg, { strictResponses: true });
});
afterAll(async () => {
	await app.close();
	rmSync(dir, { recursive: true, force: true });
});

const events = () => app.bus.history({ after: 0, limit: 500 }).filter((e) => e.type === "client_settings_updated");

describe("client settings (server scoped)", () => {
	test("needs the token", async () => {
		expect((await api("GET", "/client-settings", undefined, false)).status).toBe(401);
	});

	test("only server-scoped keys are accepted: device preferences are refused", async () => {
		for (const key of ["theme", "keys", "volume", "servers", "token"]) {
			expect((await api("PUT", `/client-settings/${key}`, { value: 1 })).status).toBe(400);
		}
		expect(SERVER_SCOPED_KEYS).not.toContain("theme" as never);
	});

	test("empty until written; 404 for a single missing key", async () => {
		expect((await api("GET", "/client-settings")).json).toEqual({ settings: {} });
		expect((await api("GET", "/client-settings/favModels")).status).toBe(404);
	});

	test("save, read back and announce with the writer's origin", async () => {
		const put = await api("PUT", "/client-settings/favModels", { value: ["p\u0000m"], at: 1000, origin: "dev-a" });
		expect(put.status).toBe(200);
		expect(put.json).toEqual({ value: ["p\u0000m"], updatedAt: 1000, applied: true });
		expect((await api("GET", "/client-settings/favModels")).json).toEqual({ value: ["p\u0000m"], updatedAt: 1000 });
		const ev = events().at(-1)!;
		expect(ev.data).toEqual({ key: "favModels", updatedAt: 1000, origin: "dev-a" });
		expect(ev.sessionId).toBeNull();
	});

	test("last write wins: an older write is not applied and gets the stored value back", async () => {
		const before = events().length;
		const stale = await api("PUT", "/client-settings/favModels", { value: ["old"], at: 500 });
		expect(stale.json).toEqual({ value: ["p\u0000m"], updatedAt: 1000, applied: false });
		expect(events().length).toBe(before);
		const newer = await api("PUT", "/client-settings/favModels", { value: ["new"], at: 2000 });
		expect(newer.json.applied).toBe(true);
		const same = await api("PUT", "/client-settings/favModels", { value: ["new"], at: 2000 });
		expect(same.json.applied).toBe(true);
		expect((await api("GET", "/client-settings/favModels")).json.value).toEqual(["new"]);
	});

	test("a device clock in the future cannot pin a key", async () => {
		const res = await api("PUT", "/client-settings/extensions", { value: [], at: Date.now() + 10 * 24 * 3600_000 });
		expect(res.json.updatedAt).toBeLessThanOrEqual(Date.now());
		expect((await api("PUT", "/client-settings/extensions", { value: [1] })).json.applied).toBe(true);
	});

	test("list returns every stored key", async () => {
		const list = (await api("GET", "/client-settings")).json.settings;
		expect(Object.keys(list).sort()).toEqual(["extensions", "favModels"]);
	});

	test("favorite directories must be a list of strings", async () => {
		expect((await api("PUT", "/client-settings/favDirs", { value: ["/home/a", "/srv/b"] })).status).toBe(200);
		expect((await api("PUT", "/client-settings/favDirs", { value: "/home/a" })).status).toBe(400);
		expect((await api("PUT", "/client-settings/favDirs", { value: [1] })).status).toBe(400);
	});

	test("favorite skills must be a list of strings", async () => {
		expect((await api("PUT", "/client-settings/favSkills", { value: ["review", "debug"] })).status).toBe(200);
		expect((await api("PUT", "/client-settings/favSkills", { value: "review" })).status).toBe(400);
		expect((await api("PUT", "/client-settings/favSkills", { value: [1] })).status).toBe(400);
	});

	test("the notification policy is checked, because the server acts on it", async () => {
		expect((await api("PUT", "/client-settings/notificationPolicy", { value: { escalateMinutes: 5 } })).status).toBe(200);
		for (const value of [{ escalateMinutes: 4 }, { escalateMinutes: "5" }, { escalateMinutes: -1 }, { escalateMinutes: 5, extra: 1 }, [], "5", null]) {
			expect((await api("PUT", "/client-settings/notificationPolicy", { value })).status).toBe(400);
		}
		expect((await api("GET", "/client-settings/notificationPolicy")).json.value).toEqual({ escalateMinutes: 5 });
		expect((await api("PUT", "/client-settings/notificationPolicy", { value: { escalateMinutes: 5, quietPeers: false } })).status).toBe(200);
		expect((await api("PUT", "/client-settings/notificationPolicy", { value: { quietPeers: true } })).status).toBe(200);
		expect((await api("PUT", "/client-settings/notificationPolicy", { value: { escalateMinutes: 5, quietPeers: "yes" } })).status).toBe(400);
	});

	test("oversized values are refused", async () => {
		expect((await api("PUT", "/client-settings/favModels", { value: "x".repeat(200_000) })).status).toBe(413);
		// extensions carry code, so they may be far larger than a favourites list (up to 50 entries)
		expect((await api("PUT", "/client-settings/extensions", { value: ["x".repeat(2_000_000)] })).status).toBe(200);
		expect((await api("PUT", "/client-settings/extensions", { value: Array.from({ length: 51 }, (_, i) => i) })).status).toBe(400);
	});
});

describe("sidebar setting", () => {
	test("accepts pins, names and order; rejects other shapes", async () => {
		const ok = {
			pinnedDirs: ["/a"],
			pinnedTabs: ["g1"],
			dirOrder: ["/a"],
			tabOrder: ["g1"],
			dirNames: { "/a": "A" },
			projectNames: { "/a": "Proj" },
			groupDir: { g1: "/a" },
			projects: [
				{ id: "p1", name: "회사", dirs: ["/a", "/b"] },
				{ id: "p2", name: "모노레포", dirs: ["/m/a", "/m/b"], workdir: "/m" },
			],
			ungrouped: ["/c"],
		};
		expect((await api("PUT", "/client-settings/sidebar", { value: ok })).status).toBe(200);
		for (const value of [
			[],
			"x",
			{ pinnedDirs: "/a" },
			{ dirNames: { "/a": 1 } },
			{ projectNames: { "/a": 1 } },
			{ projectNames: [] },
			{ projectNames: "x" },
			{ width: 3 },
			{ projects: [{ id: "p", name: "x", dirs: "/a" }] },
			{ projects: [{ id: "p", name: "x", dirs: ["/a", "/b"], workdir: 123 }] },
			{ projects: [{ id: "p", name: "x", dirs: ["/a", "/b"], workdir: null }] },
			{ projects: "x" },
			{ ungrouped: [1] },
		])
			expect((await api("PUT", "/client-settings/sidebar", { value })).status).toBe(400);
	});

	test("GET /client-settings?keys=... filters returned settings without 404 on missing keys", async () => {
		expect((await api("PUT", "/client-settings/favModels", { value: ["m1"] })).status).toBe(200);
		expect((await api("PUT", "/client-settings/sidebar", { value: { pinnedDirs: ["/a"] } })).status).toBe(200);
		const onlySidebar = await api("GET", "/client-settings?keys=sidebar");
		expect(onlySidebar.status).toBe(200);
		expect(Object.keys(onlySidebar.json.settings)).toEqual(["sidebar"]);
		const missing = await api("GET", "/client-settings?keys=extensionStates");
		expect(missing.status).toBe(200);
		expect(missing.json.settings).toEqual({});
		// Unknown keys from future clients are silently ignored so forward-compatible pulls never 400
		const future = await api("GET", "/client-settings?keys=sidebar,futureClientKey");
		expect(future.status).toBe(200);
		expect(Object.keys(future.json.settings)).toEqual(["sidebar"]);
	});

	test("PUT /client-settings/sidebar with mergeProjectNames unions concurrent legacy migrations without losing either device's names", async () => {
		// Device A migrates /r1: "Alpha"
		const rA = await api("PUT", "/client-settings/sidebar", {
			value: { projects: [{ id: "pA", name: "A", dirs: ["/a", "/b"] }], projectNames: { "/r1": "Alpha" } },
			mergeProjectNames: true,
		});
		expect(rA.status).toBe(200);
		expect(rA.json.applied).toBe(true);

		// Device B migrates /r2: "Beta" at >= tA -> keeps both Alpha and Beta
		const rB = await api("PUT", "/client-settings/sidebar", {
			value: { projects: [{ id: "pB", name: "B", dirs: ["/c", "/d"] }], projectNames: { "/r2": "Beta" } },
			mergeProjectNames: true,
		});
		expect(rB.status).toBe(200);
		expect(rB.json.applied).toBe(true);
		expect(rB.json.value.projectNames).toEqual({ "/r1": "Alpha", "/r2": "Beta" });
		expect(rB.json.value.projects).toEqual([{ id: "pB", name: "B", dirs: ["/c", "/d"] }]);

		// Device C migrates /r3: "Gamma" with an OLDER timestamp -> keeps B's newer projects AND adds Gamma!
		const rC = await api("PUT", "/client-settings/sidebar", {
			value: { projects: [], projectNames: { "/r3": "Gamma", "/r1": "StaleAlpha" } },
			at: rB.json.updatedAt - 50,
			mergeProjectNames: true,
		});
		expect(rC.status).toBe(200);
		expect(rC.json.applied).toBe(true);
		expect(rC.json.value.projects).toEqual([{ id: "pB", name: "B", dirs: ["/c", "/d"] }]);
		expect(rC.json.value.projectNames).toEqual({ "/r1": "Alpha", "/r2": "Beta", "/r3": "Gamma" });
	});
});

describe("opt-in portable preferences", () => {
	test("first writer seeds atomically, then normal edits work", async () => {
		const url = "/client-settings/prefShortcuts";
		const value = { bindings: { voiceInput: "Mod+Shift+V" }, nativeInputKeys: true };
		const reset = { bindings: {}, nativeInputKeys: false };
		expect((await api("PUT", url, { value, createOnly: true })).json.applied).toBe(true);
		const n = events().length;
		expect((await api("PUT", url, { value: reset, createOnly: true })).json).toMatchObject({ applied: false, value });
		expect(events()).toHaveLength(n);
		expect((await api("PUT", url, { value: reset })).json.applied).toBe(true);
		expect((await api("GET", url)).json.value).toEqual(reset);
	});
	test("rejects local-only data and malformed groups", async () => {
		const voice = { voiceDuckLevel: 20, voiceDuckMedia: true, voiceKeyInInputs: false };
		for (const extra of [{ terminal: {} }, { uiScale: 100 }, { apiKey: "" }, { voiceDuckLevel: 81 }, { voiceKeyInInputs: 1 }]) {
			expect((await api("PUT", "/client-settings/prefVoice", { value: { ...voice, ...extra } })).status).toBe(400);
		}
		for (const bindings of [{ voiceInput: null }, { voiceInput: "bad/path" }, []]) {
			expect((await api("PUT", "/client-settings/prefShortcuts", { value: { bindings, nativeInputKeys: true } })).status).toBe(400);
		}
	});
});
