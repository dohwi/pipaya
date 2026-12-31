import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp, type App } from "../src/app.ts";
import type { Config } from "../src/config.ts";
import type { SettingsSection } from "../src/server-settings-tool.ts";
import { DevicePrefsStore, PENDING_TTL_MS, REPORT_TTL_MS } from "../src/device-prefs.ts";
import { devicePrefsTool } from "../src/device-prefs-tool.ts";
import { devicePrefChangeProblem } from "../src/shared/device-prefs.ts";
import { DEFAULT_TOOLS, TOGGLEABLE_TOOLS } from "../src/tools.ts";
import { ACP_BRIDGE_TOOLS } from "../src/acp/bridge.ts";
import { ECHO_MODEL, echoProviderBody } from "./support/openai-upstream.ts";

const report = (over: Record<string, unknown> = {}) => ({
	values: { theme: "system", language: "system", uiScale: 100 },
	keybindings: [
		{ id: "newChat", combo: "Mod+N", default: "Mod+N", label: "New chat" },
		{ id: "stop", combo: "Escape", default: "Escape", fixed: true },
	],
	languages: ["system", "ko", "en"],
	...over,
});

describe("change validation", () => {
	test("accepts known values, partial objects and shortcut forms", () => {
		expect(devicePrefChangeProblem({ values: { theme: "dark", uiScale: 120, terminal: { fontSize: 15 }, footer: { hidden: ["cost"], speed: "both" }, language: "en", launchDefault: { provider: "acp/claude", profile: "p1" } } })).toBeNull();
		expect(devicePrefChangeProblem({ keybindings: { newChat: "Mod+Shift+K", toggleSidebar: "Mod+B+V", openGraph: "", settings: null } })).toBeNull();
		expect(devicePrefChangeProblem({ values: { sound: false, volume: 0, limitAlert: 0 } })).toBeNull(); // falsy values are values
	});
	test("refuses unknown keys, bad values and empty changes with a reason", () => {
		expect(devicePrefChangeProblem({})).toContain("nothing to change");
		expect(devicePrefChangeProblem({ values: { colour: "red" } as never })).toContain("unknown preference colour");
		expect(devicePrefChangeProblem({ values: { theme: "blue" } })).toContain("theme must be one of");
		expect(devicePrefChangeProblem({ values: { uiScale: 500 } })).toContain("50 to 200");
		expect(devicePrefChangeProblem({ values: { uiScale: Number.NaN } })).toContain("50 to 200");
		expect(devicePrefChangeProblem({ values: { sound: "yes" } })).toContain("true or false");
		expect(devicePrefChangeProblem({ values: { terminal: { fontSize: 99 } } })).toContain("terminal.fontSize");
		expect(devicePrefChangeProblem({ values: { terminal: { colour: 1 } } })).toContain("no field colour");
		expect(devicePrefChangeProblem({ values: { language: "Klingon" } })).toContain("language tag");
		expect(devicePrefChangeProblem({ values: { launchDefault: { provider: "" } } })).toContain("launchDefault");
		expect(devicePrefChangeProblem({ keybindings: { newChat: "ctrl+k" } })).toContain("combo");
		expect(devicePrefChangeProblem({ keybindings: { newChat: "Mod+A+B+C+D" } })).toContain("combo");
		expect(devicePrefChangeProblem({ keybindings: { "bad id": "Mod+K" } })).toContain("not an action id");
	});
});

describe("store", () => {
	test("late confirmation records only requested, applied changes; no-op, skipped and repeated acks leave no mark", async () => {
		const s = new DevicePrefsStore();
		s.report("d", report());
		const log: unknown[] = [];
		const request = () => s.request("d", { values: { theme: "dark", sound: false, terminal: { fontSize: 16 } } }, "agent", false, ds => log.push(ds));
		const first = request();
		const ack = { applied: ["theme", "sound", "terminal", "volume"], skipped: [{ key: "sound", reason: "unsupported" }], changes: [
			{ key: "theme", before: "light", after: "dark" }, { key: "sound", before: true, after: false },
			{ key: "terminal", before: "untrusted", after: "text" }, { key: "volume", before: 10, after: 20 },
		] };
		expect(await s.waitFor(first.id, 1)).toBeNull();
		expect(s.acknowledge("other", first.id, ack)).toBe(false);
		expect(log).toEqual([]);
		expect(s.acknowledge("d", first.id, ack)).toBe(true);
		expect(s.acknowledge("d", first.id, ack)).toBe(false);
		s.acknowledge("d", request().id, { ...ack, changes: [] });
		s.acknowledge("d", request().id, { ...ack, changes: [{ key: "theme", before: "no", after: "dark" }] });
		s.acknowledge("d", request().id, { applied: ["theme"], skipped: [] }); // legacy client
		expect(log).toEqual([[ack.changes[0], { key: "terminal" }], [{ key: "theme" }]]);
	});
	test("queues for a reported device, rejects fixed/unknown actions and languages it lacks", () => {
		const s = new DevicePrefsStore();
		expect(() => s.request("d1", { values: { theme: "dark" } }, "t")).toThrow("not found");
		s.report("d1", report());
		expect(() => s.request("d1", { keybindings: { stop: "Mod+K" } }, "t")).toThrow("fixed");
		expect(() => s.request("d1", { keybindings: { nope: "Mod+K" } }, "t")).toThrow("no shortcut action");
		expect(() => s.request("d1", { values: { language: "ja" } }, "t")).toThrow("no language");
		const c = s.request("d1", { values: { theme: "dark" } }, "t");
		expect(s.pendingFor("d1").map((p) => p.id)).toEqual([c.id]);
		expect(s.pendingFor("d2")).toEqual([]);
	});

	test("a newer change replaces an unpicked one, and its waiter gets null", async () => {
		const s = new DevicePrefsStore();
		s.report("d1", report());
		const a = s.request("d1", { values: { theme: "dark" } }, "t");
		const waiting = s.waitFor(a.id, 5_000);
		const b = s.request("d1", { values: { theme: "light" } }, "t");
		expect(await waiting).toBeNull();
		expect(s.pendingFor("d1").map((p) => p.id)).toEqual([b.id]);
	});

	test("acknowledge resolves waiters once; another device or unknown id is refused", async () => {
		const s = new DevicePrefsStore();
		s.report("d1", report());
		const c = s.request("d1", { values: { theme: "dark" } }, "t");
		const w1 = s.waitFor(c.id, 5_000);
		const w2 = s.waitFor(c.id, 5_000);
		expect(s.acknowledge("d2", c.id, { applied: ["theme"], skipped: [] })).toBe(false);
		expect(s.acknowledge("d1", c.id, { applied: ["theme"], skipped: [] })).toBe(true);
		expect(s.acknowledge("d1", c.id, { applied: ["theme"], skipped: [] })).toBe(false);
		expect((await w1)?.applied).toEqual(["theme"]);
		expect((await w2)?.applied).toEqual(["theme"]);
		expect((await s.waitFor(c.id, 10))?.applied).toEqual(["theme"]); // already done
		expect(await s.waitFor("nope", 10)).toBeNull();
	});

	test("wait times out and abort ends it", async () => {
		const s = new DevicePrefsStore();
		s.report("d1", report());
		const c = s.request("d1", { values: { theme: "dark" } }, "t");
		expect(await s.waitFor(c.id, 20)).toBeNull();
		const ac = new AbortController();
		const w = s.waitFor(c.id, 5_000, ac.signal);
		ac.abort();
		expect(await w).toBeNull();
	});

	test("an expired report drops its pending delivery before the device is reused", async () => {
		let now = 0;
		const s = new DevicePrefsStore(() => now);
		s.report("device", report(), "first");
		expect(s.canAccess("device", "second")).toBe(false);
		now = REPORT_TTL_MS - 1;
		const change = s.request("device", { values: { theme: "dark" } }, "agent");
		const result = s.waitFor(change.id, 1_000);
		now += 2;
		expect(s.canAccess("device", "second")).toBe(true);
		s.report("device", report(), "second");
		expect(s.pendingFor("device")).toEqual([]);
		expect(await result).toBeNull();
	});

	test("a list only includes the caller's reports at the expiry boundary", () => {
		let now = 0;
		const s = new DevicePrefsStore(() => now++);
		s.report("first", report(), "a");
		s.report("second", report(), "b");
		now = REPORT_TTL_MS + 1;
		expect(s.list("b").map((d) => d.deviceId)).toEqual(["second"]);
		expect(s.list("a")).toEqual([]);
	});

	test("reports and changes expire", () => {
		let now = 1_000_000;
		const s = new DevicePrefsStore(() => now);
		s.report("d1", report());
		const change = s.request("d1", { values: { theme: "dark" } }, "t");
		now += PENDING_TTL_MS + 1;
		expect(s.acknowledge("d1", change.id, { applied: [], skipped: [] })).toBe(false);
		expect(s.pendingFor("d1")).toEqual([]);
		now += REPORT_TTL_MS;
		expect(s.list()).toEqual([]);
	});
});

describe("which device", () => {
	test("in front first, then open, then closed; the tool will not guess between two open ones", async () => {
		const now = 1_000_000;
		const presence: Record<string, { live: boolean; focused: boolean; at: number }> = {
			phone: { live: true, focused: false, at: now },
			pc: { live: true, focused: true, at: now - 5_000 },
			old: { live: false, focused: false, at: now - 60_000 },
		};
		const s = new DevicePrefsStore(() => now, (id) => presence[id]);
		for (const id of ["old", "pc", "phone"]) s.report(id, report());
		expect(s.list().map((d) => [d.deviceId, d.live, d.focused])).toEqual([["pc", true, true], ["phone", true, false], ["old", false, false]]);
		const tool = devicePrefsTool.create("/", [], { devicePrefs: { list: () => s.list(), get: (id) => s.get(id), request: (id, c) => s.request(id, c, "a"), waitFor: async () => null } });
		const run = async (p: Record<string, unknown>) => ((await tool.execute("c", p as never)).content[0] as { text: string }).text;
		expect(await run({ action: "show" })).toContain("Device pc");
		expect(await run({ action: "devices" })).toContain("pc · open, in front");
		presence.pc = { live: true, focused: false, at: now - 5_000 };
		await expect(tool.execute("c", { action: "show" } as never)).rejects.toThrow("several devices");
		expect(await run({ action: "show", device: "phone" })).toContain("Device phone");
		presence.pc = { live: false, focused: false, at: now - 60_000 };
		presence.phone = { live: false, focused: false, at: now - 60_000 };
		await expect(tool.execute("c", { action: "show" } as never)).rejects.toThrow("open pipaya");
		// a set that is not confirmed says the device will pick it up later
		presence.phone = { live: true, focused: true, at: now };
		expect(await run({ action: "set", values: { theme: "dark" } })).toContain("did not confirm");
	});
});

describe("tool", () => {
	test("is toggleable, built in, and offered to agent CLI sessions (with sidebar)", () => {
		expect(TOGGLEABLE_TOOLS).toContain("app_settings");
		expect(DEFAULT_TOOLS).toContain("app_settings");
		expect(ACP_BRIDGE_TOOLS.has("app_settings")).toBe(true);
		expect(ACP_BRIDGE_TOOLS.has("sidebar")).toBe(true);
	});

	test("devices / show / set end to end against a device that applies", async () => {
		const s = new DevicePrefsStore();
		const tool = devicePrefsTool.create("/", [], {
			devicePrefs: {
				list: () => s.list(),
				get: (id) => s.get(id),
				request: (id, change) => {
					const e = s.request(id, change, "agent");
					// the device answers at once
					queueMicrotask(() => s.acknowledge(id, e.id, { applied: Object.keys(change.values ?? {}), skipped: [{ key: "keybindings.newChat", reason: "test" }] }));
					return e;
				},
				waitFor: (id, ms, sig) => s.waitFor(id, ms, sig),
				describe: () => "MacBook · macOS",
			},
		});
		const run = async (p: Record<string, unknown>) => ((await tool.execute("c", p as never)).content[0] as { text: string }).text;
		expect(await run({ action: "devices" })).toContain("No device");
		await expect(tool.execute("c", { action: "show" } as never)).rejects.toThrow("open pipaya");
		s.report("d1", report());
		// The schema travels on every request. Detailed set syntax only belongs in the show result.
		expect(Buffer.byteLength(tool.description)).toBeLessThan(500);
		expect(tool.description).toContain("show before set");
		expect(tool.description).not.toContain("KeyboardEvent.code");
		const devices = await run({ action: "devices" });
		expect(devices).toContain("d1 (MacBook · macOS)");
		expect(devices).not.toContain("set values");
		const shown = await run({ action: "show" });
		expect(shown).toContain("theme: \"system\"");
		expect(shown).toContain("newChat: Mod+N [Mod+N] — New chat");
		expect(shown).toContain("stop: Escape [Escape] fixed");
		for (const hint of ["true/false: sound", "uiScale 50-200", "fontSize 8-32", "speed latest|average|both", "launchDefault", "KeyboardEvent.code", '"" unbinds, null restores']) {
			expect(shown).toContain(hint);
		}
		const set = await run({ action: "set", values: { theme: "dark" }, keybindings: { newChat: "Mod+Shift+K" } });
		expect(set).toContain("applied: theme");
		expect(set).not.toContain("set values");
		expect(set).toContain("skipped keybindings.newChat: test");
		await expect(tool.execute("c", { action: "set", values: { theme: "blue" } } as never)).rejects.toThrow("theme must be one of");
		await expect(tool.execute("c", { action: "show", device: "zz" } as never)).rejects.toThrow("no device \"zz\"");
	});

	test("without ops it says so", async () => {
		const tool = devicePrefsTool.create("/", [], {});
		await expect(tool.execute("c", { action: "devices" } as never)).rejects.toThrow("cannot be changed");
	});
});

describe("routes", () => {
	let app: App;
	let dir: string;
	const api = async (method: string, url: string, payload?: unknown) => {
		const r = await app.server.inject({
			method: method as "GET",
			url,
			headers: { authorization: "Bearer test-token", ...(payload !== undefined ? { "content-type": "application/json" } : {}) },
			...(payload !== undefined ? { payload: JSON.stringify(payload) } : {}),
		});
		return { status: r.statusCode, json: r.body ? r.json() : undefined };
	};
	beforeAll(async () => {
		dir = mkdtempSync(join(tmpdir(), "pipaya-device-prefs-"));
		const cfg: Config = { host: "127.0.0.1", port: 0, dataDir: dir, dbPath: join(dir, "db.sqlite"), token: "test-token", workspaceRoot: join(dir, "ws"), logLevel: "silent" };
		app = await buildApp(cfg, { strictResponses: true });
	});
	for (const section of ["system", "compaction"] as const) {
		test(`a ${section} patch can keep a missing model but cannot select one`, async () => {
			const run = app.sessions.serverSettings!;
			const provider = `patch-${section}`;
			const path = `/configuration/providers/${provider}`;
			const body = echoProviderBody("http://127.0.0.1:1/v1");
			const model = { provider, model: ECHO_MODEL.id, thinkingLevel: "low" };
			const before = await run(section) as { auto?: boolean };
			const patch = section === "system" ? { refreshEvery: 7 } : { auto: !before.auto };
			expect((await api("PUT", path, body)).status).toBe(200);
			try {
				await run(section, { model });
				expect((await api("PUT", path, { ...body, models: [{ ...ECHO_MODEL, id: "replacement" }] })).status).toBe(200);
				await expect(run(section, { model })).rejects.toThrow("unknown model");
				expect(await run(section, patch)).toEqual({ ...before, model, ...patch });
				expect(await run(section, { model: null })).toEqual({ ...before, ...patch });
			} finally { await run(section, before); }
		});
	}
	test("server settings are scoped, validated, live and independent of open devices", async () => {
		const tool = (await import("../src/server-settings-tool.ts")).serverSettingsTool.create("/", [], { serverSettings: app.sessions.serverSettings });
		const run = async (section: string, values?: object) => JSON.parse(((await tool.execute("t", { action: values ? "set" : "show", section, ...(values ? { values } : {}) })).content[0] as { text: string }).text);
		const events: unknown[] = [];
		const off = app.bus.subscribe(e => { if (e.type === "configuration_updated") events.push(e.data); });
		try {
			const cur = await run("compaction");
			expect(cur.prompt).toBeUndefined();
			expect(cur.link).toBe("pipaya://settings/compaction");
			expect(await run("compaction", { auto: !cur.auto })).toEqual({ ...cur, auto: !cur.auto });
			expect((await api("GET", "/compaction")).json.settings.auto).toBe(!cur.auto);
			expect(events).toContainEqual({ scope: "compaction" });
			await run("compaction", { auto: cur.auto });
			for (const section of ["cli", "defaults", "endpoint", "system", "fallback", "image", "roles", "workdir", "tools"]) expect(await run(section)).toBeDefined();
			for (const section of ["system", "compaction", "tools", "guard", "cli", "defaults"]) await expect(run(section, { disabled: true })).rejects.toThrow();
			await expect(run("compaction", { thresholdPercent: 3 })).rejects.toThrow();
			expect(await run("compaction")).toEqual(cur);
		} finally { off(); }
	});
	test("server settings an agent may change apply like the Settings screen", async () => {
		const run = app.sessions.serverSettings! as (section: SettingsSection, values?: Record<string, unknown>) => Promise<any>;
		expect(await run("delegate", { maxConcurrent: 2 })).toMatchObject({ maxConcurrent: 2, policy: "defined" });
		expect((await api("GET", "/configuration")).json.tools.delegate.maxConcurrent).toBe(2);
		expect(await run("notifications", { escalateMinutes: 10 })).toMatchObject({ escalateMinutes: 10, quietPeers: true });
		expect((await api("GET", "/client-settings/notificationPolicy")).json.value).toEqual({ escalateMinutes: 10, quietPeers: true });
		expect((await run("cliCompaction", { claude: { thresholdPercent: 70 } })).claude).toEqual({ auto: true, thresholdPercent: 70, tokenLimit: null });
		expect((await run("failover", { codex: { enabled: true } })).codex).toEqual({ enabled: true, onSignedOut: false });
		expect((await run("skills", { name: "pipaya-peer", enabled: false })).skills).toContainEqual({ name: "pipaya-peer", scope: "builtin", enabled: false });
		await run("skills", { name: "pipaya-peer", enabled: true });
		for (const [section, values] of [["notifications", { escalateMinutes: 4 }], ["delegate", { policy: "any" }], ["delegate", { maxCalls: -1 }], ["cliCompaction", { agy: { auto: false } }],
			["subagents", { name: "no-such-role", enabled: false }], ["skills", { name: "no-such-skill", enabled: false }]] as const) await expect(run(section, values)).rejects.toThrow();
	});
	test("an agent cannot loosen the guard or make the server delete more; the refusal links to Settings", async () => {
		const run = app.sessions.serverSettings! as (section: SettingsSection, values?: Record<string, unknown>) => Promise<any>;
		expect((await run("guard", { remoteExec: true })).remoteExec).toBe(true);
		await expect(run("guard", { remoteExec: false })).rejects.toThrow("pipaya://settings/guard");
		await expect(run("guard", { forcePush: true, wipe: false })).rejects.toThrow("pipaya://settings/guard");
		await expect(run("retention", { enabled: true })).rejects.toThrow("pipaya://settings/retention");
		// while it is off nothing is deleted, so the numbers are free to change; turning it on stays with the user
		expect(await run("retention", { days: 60 })).toMatchObject({ enabled: false, days: 60 });
		await api("PUT", "/retention", { enabled: true, days: 60, onlyClosed: true });
		await expect(run("retention", { days: 5 })).rejects.toThrow("left to the user");
		await expect(run("retention", { onlyClosed: false })).rejects.toThrow("left to the user");
		expect(await run("retention", { days: 90 })).toMatchObject({ enabled: true, days: 90, onlyClosed: true });
		expect(await run("retention", { enabled: false })).toMatchObject({ enabled: false });
		const { historyDays } = await run("schedules");
		await run("schedules", { historyDays: 0 });
		await expect(run("schedules", { historyDays: 30 })).rejects.toThrow("pipaya://settings/schedules");
		await api("PUT", "/schedules/settings", { historyDays });
	});
	test("voice settings leave the address and keys out, and only the switch keeps the connection check", async () => {
		const run = app.sessions.serverSettings! as (section: SettingsSection, values?: Record<string, unknown>) => Promise<any>;
		await api("PUT", "/voice", { settings: { enabled: false, baseUrl: "https://stt.private.example", path: "", model: "a", language: "" } });
		const db = new Database(join(dir, "db.sqlite"), { strict: true });
		db.query("INSERT INTO settings (key, data) VALUES ('voice_input_test', $d)").run({ d: JSON.stringify({ ok: true, at: 1, reason: null }) });
		db.close();
		const on = await run("voice", { enabled: true });
		expect(on).toMatchObject({ enabled: true, model: "a", addressSet: true, credential: "missing", connectionChecked: true });
		expect(JSON.stringify(on)).not.toContain("stt.private");
		expect(await run("voice", { realtime: { keywords: ["Pipaya"] } })).toMatchObject({ connectionChecked: null, realtime: { keywords: ["Pipaya"] } });
		expect((await api("GET", "/voice")).json.settings.baseUrl).toBe("https://stt.private.example");
		for (const bad of [{ baseUrl: "https://x.example" }, { apiKey: "k" }, { realtime: { url: "wss://x.example" } }]) await expect(run("voice", bad)).rejects.toThrow();
	});
	afterAll(async () => {
		await app.close();
		rmSync(dir, { recursive: true, force: true });
	});

	test("report, request (event to the device), fetch, ack, wait", async () => {
		expect((await api("POST", "/device-prefs/d1/changes", { values: { theme: "dark" } })).status).toBe(404);
		expect((await api("PUT", "/device-prefs/d1", report())).json).toEqual({ pending: [] });
		expect((await api("GET", "/device-prefs")).json.devices.map((d: { deviceId: string }) => d.deviceId)).toEqual(["d1"]);
		expect((await api("POST", "/device-prefs/d1/changes", { values: { theme: "blue" } })).status).toBe(400);
		const seen: unknown[] = [];
		const off = app.bus.subscribe((e) => { if (e.type === "device_prefs_requested") seen.push(e.data); });
		const waiting = api("POST", "/device-prefs/d1/changes?wait=5", { values: { theme: "dark" } });
		await Bun.sleep(20);
		const { pending } = (await api("GET", "/device-prefs/d1/changes")).json;
		expect(pending).toHaveLength(1);
		expect(seen).toEqual([{ deviceId: "d1", id: pending[0].id }]);
		expect((await api("POST", `/device-prefs/d1/changes/${pending[0].id}/ack`, { applied: ["theme"], skipped: [] })).json).toEqual({ ok: true });
		const done = await waiting;
		expect(done.status).toBe(200);
		expect(done.json.result.applied).toEqual(["theme"]);
		off();
	});

	test("app_settings commits a session marker with the ack, not the request or an unrelated API change", async () => {
		await api("PUT", "/configuration/providers/echo", echoProviderBody("http://127.0.0.1:1/v1"));
		const session = await app.sessions.create({ provider: "echo", model: ECHO_MODEL.id });
		const path = `/sessions/${session.id}`;
		const device = "/device-prefs/marker";
		await api("PUT", device, report());
		const tool = devicePrefsTool.create("/", [], app.sessions["toolContext"](session.id));
		const seen: unknown[] = [];
		const off = app.bus.subscribe(e => { if (e.type === "app_settings_changed") seen.push({ sessionId: e.sessionId, data: e.data }); });
		try {
			const run = tool.execute("change", { action: "set", device: "marker", values: { theme: "dark" } });
			const { pending } = (await api("GET", `${device}/changes`)).json;
			expect(pending).toMatchObject([{ trackChanges: true, by: "agent" }]);
			expect((await api("GET", path)).json.settingsChanges).toBeUndefined();
			const changes = [{ key: "theme", before: "system", after: "dark" }];
			const ack = { applied: ["theme"], skipped: [], changes };
			expect((await api("POST", `${device}/changes/${pending[0].id}/ack`, ack)).json).toEqual({ ok: true });
			await run;
			const manual = (await api("POST", `${device}/changes`, { values: { theme: "dark" } })).json.change;
			await api("POST", `${device}/changes/${manual.id}/ack`, ack);
			const markers = (await api("GET", `${path}?view=chat`)).json.settingsChanges;
			expect(markers).toMatchObject([{ seq: 0, changes }]);
			expect(seen).toEqual([{ sessionId: session.id, data: markers[0] }]);
			expect((await api("GET", `${path}/messages`)).json.messages).toEqual([]);
		} finally { off(); }
	});

	test("a changed report is announced once, and a quiet change says so to the device", async () => {
		const seen: unknown[] = [];
		const off = app.bus.subscribe((e) => { if (e.type === "device_prefs_reported") seen.push(e.data); });
		await api("PUT", "/device-prefs/d3", report());
		await api("PUT", "/device-prefs/d3", report());
		expect(seen).toEqual([{ deviceId: "d3" }]);
		await api("PUT", "/device-prefs/d3", report({ values: { theme: "dark" } }));
		expect(seen).toHaveLength(2);
		off();
		expect((await api("POST", "/device-prefs/d3/changes", { values: { cliRunningEnter: "queue" }, quiet: true })).status).toBe(200);
		expect((await api("GET", "/device-prefs/d3/changes")).json.pending[0]).toMatchObject({ quiet: true, values: { cliRunningEnter: "queue" } });
	});

	test("reports alone queue nothing; quiet requests defer to existing changes and expire on timeout", async () => {
		const path = "/device-prefs/d4";
		await api("PUT", path, report());
		await api("PUT", "/device-prefs/d5", report({ values: { theme: "light" } }));
		expect((await api("GET", `${path}/changes`)).json.pending).toEqual([]);
		const body = { values: { theme: "dark" }, quiet: true };
		expect((await api("POST", `${path}/changes?wait=1`, body)).json.result).toBeNull();
		expect((await api("GET", `${path}/changes`)).json.pending).toEqual([]);
		const first = (await api("POST", `${path}/changes`, { values: { volume: 20 } })).json.change;
		expect((await api("POST", `${path}/changes`, body)).status).toBe(409);
		expect((await api("GET", `${path}/changes`)).json.pending).toEqual([first]);
	});

	test("the tool is in a new session's tool list", async () => {
		const tools = (await api("GET", "/tools")).json;
		expect(JSON.stringify(tools)).toContain("app_settings");
	});
});

describe("agent commands know where the server is", () => {
	test("bash and agent CLIs get PIPAYA_URL and the token file path, never the token", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pipaya-self-addr-"));
		const cfg: Config = { host: "0.0.0.0", port: 0, dataDir: dir, dbPath: join(dir, "db.sqlite"), token: "test-token-that-is-long-enough-1234", workspaceRoot: join(dir, "ws"), logLevel: "silent" };
		const app = await buildApp(cfg);
		try {
			await app.server.listen({ host: "127.0.0.1", port: 0 });
			const port = (app.server.server.address() as { port: number }).port;
			const { selfAddressEnv } = await import("../src/self-address.ts");
			const { agentEnv, AGENT_SPECS } = await import("../src/acp/profiles.ts");
			const env = selfAddressEnv();
			expect(env.PIPAYA_URL).toBe(`http://127.0.0.1:${port}`);
			expect(env.PIPAYA_TOKEN_FILE).toBe(join(dir, "token"));
			expect(Object.values(env).join(" ")).not.toContain(cfg.token);
			const cli = agentEnv(AGENT_SPECS.claude, "/p/c", { PATH: "/bin" });
			expect(cli.PIPAYA_URL).toBe(env.PIPAYA_URL);
			const { buildTools } = await import("../src/tools.ts");
			const [bash] = buildTools(["bash"], dir);
			const out = await bash!.execute("c", { command: "echo \"$PIPAYA_URL|$PIPAYA_TOKEN_FILE|${PIPAYA_TOKEN:-none}\"" } as never);
			expect((out.content[0] as { text: string }).text.trim()).toBe(`http://127.0.0.1:${port}|${join(dir, "token")}|none`);
		} finally {
			await app.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
