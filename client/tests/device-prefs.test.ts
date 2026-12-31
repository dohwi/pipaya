import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Window } from "happy-dom";
import { isExtensionForbiddenClientPath } from "../src/lib/api";
import { compileModule } from "svelte/compiler";
import ts from "typescript";
import { applyDevicePrefChange, buildReport } from "../src/lib/device-prefs";
import { getLangPref, setLangPref } from "../src/lib/i18n";
import type { LaunchDefault } from "../src/lib/session-launch";
import { ACCENT_COLORS, COMBO, DEVICE_PREF_KEYS, FOOTER_ITEM_IDS, devicePrefChangeProblem } from "@shared/device-prefs";
import { ACTIONS, DEFAULT_BINDINGS } from "../src/lib/keys";
import { FOOTER_ITEMS } from "../src/lib/footer-prefs";
import { MAX_SCALE, MIN_SCALE } from "../src/lib/ui-scale";
import { TERMINAL_LIMITS } from "../src/lib/terminal-prefs";

const mem = new Map<string, string>();
const storage = {
	get length() { return mem.size; },
	clear: () => mem.clear(),
	getItem: (k: string) => mem.get(k) ?? null,
	setItem: (k: string, v: string) => void mem.set(k, String(v)),
	removeItem: (k: string) => void mem.delete(k),
	key: (i: number) => [...mem.keys()][i] ?? null,
} as Storage;
const g = globalThis as Record<string, unknown>;
g.localStorage = storage;
g.sessionStorage ??= storage;

// The real Preferences (a rune class) compiled by Svelte, so applying goes through the Settings screen's own setters.
async function loadRunes(name: string) {
	const build = await Bun.build({
		entrypoints: [resolve(`src/lib/${name}.svelte.ts`)], target: "bun",
		plugins: [{ name: "runes", setup(builder) {
			builder.onLoad({ filter: /\.svelte\.ts$/ }, async ({ path }) => {
				const source = ts.transpileModule(await Bun.file(path).text(), { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext } }).outputText;
				return { contents: compileModule(source, { filename: path, generate: "client" }).js.code, loader: "js" };
			});
		} }],
	});
	if (!build.success) throw new Error(build.logs.join("\n"));
	const file = join(dir, `${name}.mjs`);
	await writeFile(file, await build.outputs[0]!.text());
	return import(file);
}

let dir = "";
let saved: Record<string, unknown> = {};
let Preferences: typeof import("../src/lib/prefs.svelte").Preferences;
beforeAll(async () => {
	// Other test files may leave a bare stand-in behind: these globals are set for this file and put back after it.
	const win = new Window();
	saved = { document: g.document, matchMedia: g.matchMedia, requestAnimationFrame: g.requestAnimationFrame };
	g.document = win.document;
	g.matchMedia = () => ({ matches: false, addEventListener() {} });
	// Flush nested theme callbacks before afterAll restores the browser globals.
	g.requestAnimationFrame = (fn: () => void) => { fn(); return 1; };
	dir = await mkdtemp(join(tmpdir(), "pipaya-device-prefs-"));
	({ Preferences } = await loadRunes("prefs"));
});
afterAll(async () => {
	Object.assign(g, saved);
	if (dir) await rm(dir, { recursive: true, force: true });
});

function host() {
	const prefs = new Preferences();
	let launch: LaunchDefault = "server";
	return {
		prefs,
		launchDefault: () => launch,
		setLaunchDefault: (_: string, v: LaunchDefault) => { launch = v; },
		get launch() { return launch; },
	};
}

describe("the shared list matches the app", () => {
	test("every default shortcut is a combo the server accepts", () => {
		for (const a of ACTIONS) if (a.default) expect(COMBO.test(a.default)).toBe(true);
	});
	test("footer items, zoom and terminal limits are the same on both sides", () => {
		expect([...FOOTER_ITEM_IDS]).toEqual([...FOOTER_ITEMS]);
		expect(devicePrefChangeProblem({ values: { uiScale: MIN_SCALE } })).toBeNull();
		expect(devicePrefChangeProblem({ values: { uiScale: MAX_SCALE } })).toBeNull();
		expect(devicePrefChangeProblem({ values: { uiScale: MAX_SCALE + 1 } })).not.toBeNull();
		expect(devicePrefChangeProblem({ values: { terminal: { fontSize: TERMINAL_LIMITS.fontSize.max, scrollback: TERMINAL_LIMITS.scrollback.max, lineHeight: TERMINAL_LIMITS.lineHeight.min } } })).toBeNull();
	});
	test("the report carries every key the server knows, and every action", () => {
		const r = buildReport(host(), "s1");
		expect(Object.keys(r.values).sort()).toEqual([...DEVICE_PREF_KEYS].sort());
		expect(r.values.accentColor).toBe("blue");
		expect(r.keybindings.map((k) => k.id)).toEqual(ACTIONS.map((a) => a.id));
		expect(r.keybindings.find((k) => k.id === "stop")?.fixed).toBe(true);
		expect(r.keybindings.find((k) => k.id === "newChat")?.label).toBe("New chat");
		expect(r.languages).toContain("en");
	});
});

describe("applying a change", () => {
	beforeEach(() => mem.clear());

	test("CLI defaults to steer on first read and reload; an explicit queue preference still wins", () => {
		const prefs = new Preferences();
		expect(prefs.captureFull().cliRunningEnter).toBe("steer");
		expect(applyDevicePrefChange(host(), "s1", { values: { cliRunningEnter: "queue" } }).applied).toEqual(["cliRunningEnter"]);
		expect(new Preferences().captureFull()).toMatchObject({ cliRunningEnter: "queue", runningEnter: "steer" });
		mem.delete("pipaya.input.cliRunningEnter");
		prefs.reload();
		expect(prefs.captureFull().cliRunningEnter).toBe("steer");
	});

	test("values land through the same setters, falsy ones included", () => {
		const h = host();
		const r = applyDevicePrefChange(h, "s1", { values: { theme: "light", sound: false, volume: 0, uiScale: 120, limitAlert: 0, sendKey: "mod-enter" } });
		expect(r.skipped).toEqual([]);
		expect(h.prefs.theme).toBe("light");
		expect(h.prefs.soundOn).toBe(false);
		expect(h.prefs.soundVolume).toBe(0);
		expect(h.prefs.uiScale).toBe(120);
		expect(h.prefs.limitAlert).toBe(0);
		expect(h.prefs.sendKey).toBe("mod-enter");
		expect(JSON.parse(mem.get("pipaya.uiscale")!)).toBe(120);
		// a fresh Preferences reads what was stored
		expect(new Preferences().sendKey).toBe("mod-enter");
	});

	test("terminal and footer change only the named fields", () => {
		const h = host();
		const before = { ...h.prefs.terminal };
		applyDevicePrefChange(h, "s1", { values: { terminal: { fontSize: 16 }, footer: { hidden: ["cost"] } } });
		expect(h.prefs.terminal).toEqual({ ...before, fontSize: 16 });
		expect(h.prefs.footer.hidden).toEqual(["cost"]);
		expect(h.prefs.footer.order.length).toBe(FOOTER_ITEMS.length);
	});

	test("shortcuts: set, unbind, default, taken from another, fixed and unknown skipped", () => {
		const h = host();
		const r = applyDevicePrefChange(h, "s1", { keybindings: { newChat: "Mod+Shift+K", findChat: "", settings: "Mod+N", stop: "Mod+K", nope: "Mod+L" } });
		expect(h.prefs.bindings.newChat).toBe("Mod+Shift+K");
		expect(h.prefs.bindings.findChat).toBe("");
		expect(h.prefs.bindings.settings).toBe("Mod+N");
		expect(r.skipped.map((s) => s.key).sort()).toEqual(["keybindings.nope", "keybindings.stop"]);
		const r2 = applyDevicePrefChange(h, "s1", { keybindings: { newChat: null, toggleWorkExpand: "Escape" } });
		expect(h.prefs.bindings.newChat).toBe(DEFAULT_BINDINGS.newChat);
		// Mod+N went back to newChat, so settings lost it
		expect(h.prefs.bindings.settings).toBe("");
		expect(r2.skipped[0]?.key).toBe("keybindings.toggleWorkExpand");
		expect(JSON.parse(mem.get("pipaya.keys")!).findChat).toBe("");
	});

	test("language, launch default; bad and unknown values are skipped, the rest applied", () => {
		const h = host();
		const r = applyDevicePrefChange(h, "s1", { values: { language: "en", launchDefault: { provider: "openai" }, theme: "blue", colour: "red" } as never });
		expect(getLangPref()).toBe("en");
		expect(h.launch).toEqual({ provider: "openai" });
		expect(r.applied.sort()).toEqual(["language", "launchDefault"]);
		expect(r.skipped.map((s) => s.key).sort()).toEqual(["colour", "theme"]);
		expect(applyDevicePrefChange(h, "s1", { values: { language: "ja" } }).skipped[0]?.reason).toContain("no language");
		setLangPref("system");
	});
});

describe("what an agent's change really changed (trackChanges)", () => {
	beforeEach(() => mem.clear());

	test("without it the ack stays the old wire: no changes key at all", () => {
		const r = applyDevicePrefChange(host(), "s1", { values: { theme: "dark" } });
		expect(Object.keys(r).sort()).toEqual(["applied", "skipped"]);
		expect("changes" in r).toBe(false);
		expect(applyDevicePrefChange(host(), "s1", { values: { theme: "dark" } }, false)).not.toHaveProperty("changes");
	});

	test("scalars carry the real before and after, in the request's order", () => {
		const h = host();
		h.prefs.applyFull({ theme: "light", sound: true, volume: 100 });
		const r = applyDevicePrefChange(h, "s1", { values: { theme: "dark", sound: false, volume: 0, uiScale: 120, limitAlert: 30, sendKey: "mod-enter", accentColor: "teal" } }, true);
		expect(r.skipped).toEqual([]);
		expect(r.applied).toEqual(["theme", "sound", "volume", "uiScale", "limitAlert", "sendKey", "accentColor"]);
		expect(r.changes).toEqual([
			{ key: "theme", before: "light", after: "dark" },
			{ key: "sound", before: true, after: false },
			{ key: "volume", before: 100, after: 0 },
			{ key: "uiScale", before: 100, after: 120 },
			{ key: "limitAlert", before: 10, after: 30 },
			{ key: "sendKey", before: "enter", after: "mod-enter" },
			{ key: "accentColor", before: "blue", after: "teal" },
		]);
	});

	test("language is a scalar too", () => {
		setLangPref("system");
		const r = applyDevicePrefChange(host(), "s1", { values: { language: "en" } }, true);
		expect(r.changes).toEqual([{ key: "language", before: "system", after: "en" }]);
		setLangPref("system");
	});

	test("objects, launch default and shortcuts name the key alone; skipped and unchanged stay out", () => {
		const h = host();
		const r = applyDevicePrefChange(h, "s1", {
			values: { terminal: { fontSize: 16 }, footer: { hidden: ["cost"] }, launchDefault: { provider: "openai" }, theme: "system", colour: "red" } as never,
			keybindings: { newChat: "Mod+Shift+K", findChat: DEFAULT_BINDINGS.findChat, stop: "Mod+L", nope: "Mod+U" },
		}, true);
		expect(r.applied).toEqual(["terminal", "footer", "launchDefault", "theme", "keybindings.newChat", "keybindings.findChat"]);
		expect(r.skipped.map((s) => s.key).sort()).toEqual(["colour", "keybindings.nope", "keybindings.stop"]);
		expect(r.changes).toEqual([{ key: "terminal" }, { key: "footer" }, { key: "launchDefault" }, { key: "keybindings.newChat" }]);
	});

	test("nothing really changed: an empty list, invalid values and values already set", () => {
		const h = host();
		h.prefs.applyFull({ theme: "dark" });
		const r = applyDevicePrefChange(h, "s1", { values: { theme: "dark", volume: 201 }, keybindings: { newChat: DEFAULT_BINDINGS.newChat } }, true);
		expect(r.applied).toEqual(["theme", "keybindings.newChat"]);
		expect(r.skipped.map((s) => s.key)).toEqual(["volume"]);
		expect(r.changes).toEqual([]);
	});

	test("a shortcut that displaced another names only the requested key", () => {
		const h = host();
		expect(h.prefs.bindings.newChat).toBe("Mod+N");
		const r = applyDevicePrefChange(h, "s1", { keybindings: { findChat: "Mod+N" } }, true);
		expect(h.prefs.bindings.newChat).toBe("");
		expect(r.applied).toEqual(["keybindings.findChat (taken from newChat)"]);
		expect(r.changes).toEqual([{ key: "keybindings.findChat" }]);
	});
});

describe("accent colour", () => {
	beforeEach(() => mem.clear());
	// The root element is what the CSS reads (data-accent-color); it belongs to the page, not to storage.
	const accentAttr = () => (g.document as Window["document"]).documentElement.dataset.accentColor;

	test("every colour the app offers is accepted, and nothing else is", () => {
		expect(ACCENT_COLORS).toContain("blue");
		for (const c of ACCENT_COLORS) expect(devicePrefChangeProblem({ values: { accentColor: c } })).toBeNull();
		for (const bad of ["rainbow", "Blue", "#fff", "#abcdef00", "#gg0000", "", 1, null, {}, ["teal"]]) {
			expect(devicePrefChangeProblem({ values: { accentColor: bad } })).not.toBeNull();
		}
	});

	test("a change recolours at once, stores JSON and survives a reload", () => {
		const h = host();
		const r = applyDevicePrefChange(h, "s1", { values: { accentColor: "teal" } });
		expect(r.applied).toEqual(["accentColor"]);
		expect(r.skipped).toEqual([]);
		expect(h.prefs.accentColor).toBe("teal");
		expect(accentAttr()).toBe("teal");
		expect(JSON.parse(mem.get("pipaya.accentColor")!)).toBe("teal");
		expect(new Preferences().accentColor).toBe("teal");
		h.prefs.reload();
		expect(h.prefs.accentColor).toBe("teal");
		expect(accentAttr()).toBe("teal");
	});

	test("a colour this version does not know is skipped and the current one kept", () => {
		const h = host();
		h.prefs.setAccentColor("rose");
		const r = applyDevicePrefChange(h, "s1", { values: { accentColor: "rainbow" } });
		expect(r.applied).toEqual([]);
		expect(r.skipped.map((s) => s.key)).toEqual(["accentColor"]);
		expect(r.skipped[0]?.reason).toContain("accentColor");
		expect(h.prefs.accentColor).toBe("rose");
		expect(accentAttr()).toBe("rose");
	});

	test("custom RGB persists, adapts for contrast and clears on preset selection", () => {
		const h = host();
		const style = (g.document as Window["document"]).documentElement.style;
		for (const hex of ["#aB12F0", "#ffffff", "#000000"]) {
			expect(applyDevicePrefChange(h, "s1", { values: { accentColor: hex } }).applied).toEqual(["accentColor"]);
			expect(new Preferences().accentColor).toBe(hex);
			expect(accentAttr()).toBe(hex);
		}
		expect(style.getPropertyValue("--custom-primary-light")).toBe("#000000");
		expect(style.getPropertyValue("--custom-primary-dark")).toStartWith("rgb(");
		h.prefs.setAccentColor("rose");
		expect(style.getPropertyValue("--custom-primary-dark")).toBe("");
	});

	test("old, malformed or missing stored values are blue", () => {
		for (const raw of ['"#ff000"', '"dark"', '{"name":"teal"}', '"TEAL"', "null", "true", "{"]) {
			mem.set("pipaya.accentColor", raw);
			expect(new Preferences().accentColor).toBe("blue");
		}
		mem.delete("pipaya.accentColor");
		const p = new Preferences();
		expect(p.accentColor).toBe("blue");
		p.init();
		expect(accentAttr()).toBe("blue");
	});

	test("the setter repaints even when storage refuses the write", () => {
		const p = new Preferences();
		const real = g.localStorage;
		try {
			g.localStorage = { getItem: () => null, setItem: () => { throw new Error("quota"); }, removeItem() {}, clear() {}, key: () => null, length: 0 };
			p.setAccentColor("green");
			expect(p.accentColor).toBe("green");
			expect(accentAttr()).toBe("green");
		} finally { g.localStorage = real; }
	});

	test("a partial apply changes only what it names", () => {
		const p = new Preferences();
		p.setAccentColor("violet");
		p.applyFull({ theme: "dark" });
		expect(p.accentColor).toBe("violet");
		expect(p.theme).toBe("dark");
		p.applyFull({ accentColor: "blue" });
		expect(p.accentColor).toBe("blue");
		expect(p.theme).toBe("dark");
		expect(JSON.parse(mem.get("pipaya.accentColor")!)).toBe("blue");
	});

	test("a backup carries the colour and restoring it puts it back", () => {
		const p = new Preferences();
		p.setAccentColor("green");
		const full = p.captureFull();
		expect(full.accentColor).toBe("green");
		mem.delete("pipaya.accentColor");
		const restored = new Preferences();
		expect(restored.accentColor).toBe("blue");
		restored.applyFull(full);
		expect(restored.accentColor).toBe("green");
		expect(accentAttr()).toBe("green");
		expect(JSON.parse(mem.get("pipaya.accentColor")!)).toBe("green");
		// A backup written before the accent colour existed has none: the current choice stays.
		restored.applyFull({ theme: "light" });
		expect(restored.accentColor).toBe("green");
	});
});

test("device preferences are handled by the app, not the extension bridge", () => {
	for (const path of ["/device-prefs", "/device-prefs/phone", "/device-prefs/phone/changes", "/device-prefs/phone/changes/one/ack"]) {
		for (const method of ["GET", "POST", "PUT"]) expect(isExtensionForbiddenClientPath(method, path)).toBe(true);
	}
});

test("detached links cannot apply a response; repeated delivery acknowledges the original result quietly", async () => {
	mem.clear();
	mem.set("pipaya.preference-sharing", JSON.stringify({ id: "s1", baseUrl: "old", keys: ["prefDisplay"] }));
	const { DevicePrefsLink } = await loadRunes("device-prefs");
	const h = host(), notices: string[] = [], acks: unknown[] = [];
	h.prefs.applyFull({ theme: "light" });
	const link = new DevicePrefsLink(h, () => "this-device", (text: string) => notices.push(text));
	const pending = [{ id: "c", values: { theme: "dark", volume: 201 }, quiet: true, trackChanges: true }];
	const api = {
		reportDevicePrefs: async () => ({ pending: [] }),
		pendingDevicePrefs: async () => ({ pending }),
		ackDevicePrefs: async (_: string, _id: string, result: unknown) => { acks.push(result); },
	};
	try {
		link.attach("s1", api);
		link.onEvent("s1", { deviceId: "this-device" });
		link.detach("s1");
		link.attach("s1", api);
		await Bun.sleep(0);
		expect(h.prefs.theme).toBe("light");
		expect(acks).toHaveLength(0);
		link.onEvent("s1", { deviceId: "this-device" });
		await Bun.sleep(0);
		expect(h.prefs.theme).toBe("dark");
		h.prefs.applyFull({ theme: "light" });
		link.onEvent("s1", { deviceId: "this-device" });
		await Bun.sleep(0);
		expect(h.prefs.theme).toBe("light");
		expect(acks).toHaveLength(2);
		expect(acks[0]).toMatchObject({ changes: [{ key: "theme", before: "light", after: "dark" }], applied: ["theme"], skipped: [{ key: "volume" }] });
		expect(acks[1]).toEqual(acks[0]);
		pending[0] = { id: "same", values: { theme: "light", volume: 201 }, quiet: false, trackChanges: true };
		link.onEvent("s1", { deviceId: "this-device" });
		await Bun.sleep(0);
		expect(acks[2]).toMatchObject({ applied: ["theme"], changes: [] });
		expect(notices).toEqual([]);
	} finally { link.dispose(); mem.clear(); }
});
