import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { compileModule } from "svelte/compiler";
import ts from "typescript";
import { APPROVALS_KEY, APPROVED_PERMS_KEY, canAutoApproveUpdate, packageDigest } from "../src/lib/extensions/approvals";
import type { ServerExtensionStore as ServerExtensionStoreType } from "../src/lib/extensions/server-store";
import type { storeSource as storeSourceFn } from "../src/lib/extensions/source";
import { fillSettingDefaults, parsePackage, resolveSettings, settingShown, type SettingField } from "../src/lib/extensions/schema";
import { localizeFields } from "../src/lib/extensions/translations";
import type { ExtensionHost as ExtensionHostType, ExtensionContext, HostAdapter } from "../src/lib/extensions/host.svelte";
import { setLang } from "../src/lib/i18n";

beforeEach(() => setLang("ko"));
afterAll(() => setLang("en"));

// ---------------------------------------------------------------- pure schema
const base = { manifest: { id: "example.cfg", name: "Cfg", version: "1.0.0", sdkVersion: 1, permissions: [] as string[] }, code: "export default {};" };
const withSettings = (settings: unknown, permissions: string[] = []) => ({ ...base, manifest: { ...base.manifest, permissions, settings } });
const field = (extra: Record<string, unknown> = {}) => ({ key: "name", type: "string", label: "Name", ...extra });

describe("manifest settings schema", () => {
	test("generic local scope and secret fields validate without vendor-specific config", () => {
		const input = { ...base, manifest: { ...base.manifest, settingsScope: "local", settings: [field({ key: "httpToken", secret: true, required: true })] } };
		expect(parsePackage(input).manifest.settingsScope).toBe("local");
		expect(parsePackage(input).manifest.settings![0]!.secret).toBe(true);
		expect(() => parsePackage({ ...input, manifest: { ...input.manifest, settingsScope: "cloud" } })).toThrow();
		expect(() => parsePackage(withSettings([field({ secret: true, default: "secret" })]))).toThrow();
		expect(() => parsePackage(withSettings([field({ type: "number", secret: true })]))).toThrow();
		// a field can be device-only without being a secret; the two cannot be combined
		expect(parsePackage(withSettings([field({ key: "path", device: true })])).manifest.settings![0]!.device).toBe(true);
		expect(() => parsePackage(withSettings([field({ key: "path", device: true, secret: true })]))).toThrow(/cannot be combined.*settingsScope/);
	});
	test("a read-only field is shown, never edited, and cannot be a secret", () => {
		const parsed = parsePackage(withSettings([field({ key: "statusText", readonly: true })]));
		expect(parsed.manifest.settings![0]!.readonly).toBe(true);
		expect(() => parsePackage(withSettings([field({ key: "statusText", readonly: true, secret: true })]))).toThrow();
		expect(() => parsePackage(withSettings([field({ key: "statusText", readonly: "yes" })]))).toThrow();
	});
	test("`when` names an earlier editable field and values it can hold", () => {
		const role = { key: "role", type: "select", label: "Role", default: "a", options: [{ value: "a", label: "A" }, { value: "b", label: "B" }] };
		const parsed = parsePackage(withSettings([role, field({ key: "url", when: { key: "role", equals: "b" } }), field({ key: "x", when: { key: "role", equals: ["a", "b"] } })]));
		expect(parsed.manifest.settings![1]!.when).toEqual({ key: "role", equals: "b" });
		expect(parsed.manifest.settings![2]!.when).toEqual({ key: "role", equals: ["a", "b"] });
		// a later field, an unknown one, itself, a value the select cannot hold, a wrong type, an empty list, a read-only target
		expect(() => parsePackage(withSettings([field({ key: "url", when: { key: "role", equals: "b" } }), role]))).toThrow();
		expect(() => parsePackage(withSettings([field({ key: "url", when: { key: "url", equals: "b" } })]))).toThrow();
		expect(() => parsePackage(withSettings([role, field({ key: "url", when: { key: "role", equals: "c" } })]))).toThrow();
		expect(() => parsePackage(withSettings([{ key: "on", type: "boolean", label: "On" }, field({ key: "url", when: { key: "on", equals: "true" } })]))).toThrow();
		expect(() => parsePackage(withSettings([role, field({ key: "url", when: { key: "role", equals: [] } })]))).toThrow();
		expect(() => parsePackage(withSettings([field({ key: "s", readonly: true }), field({ key: "url", when: { key: "s", equals: "x" } })]))).toThrow();
		expect(() => parsePackage(withSettings([role, field({ key: "url", when: { key: "role", equals: "b", other: 1 } })]))).toThrow();
	});
	test("accepts every field type and round-trips as fresh data", () => {
		const input = withSettings([
			field({ key: "origin", label: "서버", format: "origin", required: true, placeholder: "https://x.test", description: "설명", default: "https://a.test" }),
			{ key: "interval", type: "number", label: "간격", min: 10, max: 60, default: 30 },
			{ key: "on", type: "boolean", label: "켜기", default: true },
			{ key: "mode", type: "select", label: "모드", options: [{ value: "a", label: "A" }, { value: "b", label: "B" }], default: "b" },
		]);
		const parsed = parsePackage(input);
		expect(parsed.manifest.settings).toHaveLength(4);
		expect(parsed.manifest.settings![0]!.format).toBe("origin");
		expect(parsed.manifest.settings).not.toBe(input.manifest.settings);
		expect(parsePackage(base).manifest.settings).toBeUndefined();
	});
	test("rejects bad keys, duplicates, unknown fields and more than 20 fields", () => {
		for (const key of ["1a", "a-b", "", "a".repeat(41), "한글", "a b"]) expect(() => parsePackage(withSettings([field({ key })])), key).toThrow();
		expect(() => parsePackage(withSettings([field(), field()]))).toThrow("duplicate setting key");
		expect(() => parsePackage(withSettings([field({ extra: 1 })]))).toThrow("unknown field");
		expect(() => parsePackage(withSettings("x"))).toThrow();
		const many = Array.from({ length: 21 }, (_, i) => field({ key: `k${i}` }));
		expect(() => parsePackage(withSettings(many))).toThrow("at most 20");
		expect(parsePackage(withSettings(many.slice(0, 20))).manifest.settings).toHaveLength(20);
	});
	test("rejects default/type mismatches and invalid constraints", () => {
		const options = [{ value: "a", label: "A" }, { value: "b", label: "B" }];
		const bad: Record<string, unknown>[] = [
			field({ default: 1 }),
			field({ type: "number", default: "1" }),
			field({ type: "number", default: Number.NaN }),
			field({ type: "number", min: 5, default: 1 }),
			field({ type: "number", min: 5, max: 1 }),
			field({ type: "boolean", default: "true" }),
			field({ type: "select", options, default: "c" }),
			field({ type: "select", options: [options[0]] }),
			field({ type: "select" }),
			field({ type: "select", options: [options[0], options[0]] }),
			field({ type: "select", options: Array.from({ length: 21 }, (_, i) => ({ value: `v${i}`, label: "x" })) }),
			field({ type: "date" }),
			field({ label: "x".repeat(61) }),
			field({ description: "x".repeat(201) }),
			field({ placeholder: "x".repeat(81) }),
			field({ required: "yes" }),
			field({ format: "email" }),
			field({ type: "number", format: "origin" }),
			field({ min: 1 }),
			field({ options }),
			field({ format: "origin", default: "https://a.test/path" }),
		];
		bad.forEach((f, i) => expect(() => parsePackage(withSettings([f])), `case ${i}`).toThrow());
	});
});

describe("resolveSettings", () => {
	const fields = parsePackage(withSettings([
		field({ key: "origin", label: "서버", format: "origin", required: true }),
		{ key: "interval", type: "number", label: "간격", min: 10, max: 60, default: 30 },
		{ key: "on", type: "boolean", label: "켜기", default: false },
		{ key: "mode", type: "select", label: "모드", options: [{ value: "a", label: "A" }, { value: "b", label: "B" }], default: "a" },
		field({ key: "note", label: "메모" }),
	])).manifest.settings as SettingField[];

	test("a read-only field is never required, never an error and never saved", () => {
		const fields = parsePackage(withSettings([
			field({ key: "statusText", readonly: true, required: true }),
			field({ key: "url" }),
		])).manifest.settings!;
		// The extension's own value has the wrong type: it must not block the user's save.
		const result = resolveSettings(fields, { statusText: 42, url: "http://a.test" });
		expect(result.ok).toBe(true);
		expect(result.errors).toEqual({});
		expect(result.values).toEqual({ url: "http://a.test" });
	});
	test("a hidden field keeps a good value but never blocks the save", () => {
		const fields = parsePackage(withSettings([
			{ key: "role", type: "select", label: "Role", default: "a", options: [{ value: "a", label: "A" }, { value: "b", label: "B" }] },
			field({ key: "url", format: "origin", required: true, when: { key: "role", equals: "b" } }),
		])).manifest.settings!;
		expect(settingShown(fields[1]!, { role: "a" })).toBe(false);
		expect(settingShown(fields[1]!, { role: "b" })).toBe(true);
		// hidden: missing is fine, a bad value is dropped, a good one is kept for when it shows again
		expect(resolveSettings(fields, {})).toEqual({ values: { role: "a" }, errors: {}, ok: true });
		expect(resolveSettings(fields, { url: "nope" }).ok).toBe(true);
		expect(resolveSettings(fields, { url: "https://a.test" }).values.url).toBe("https://a.test");
		// shown: the usual rules apply
		expect(resolveSettings(fields, { role: "b" }).errors.url).toBe("필수 항목입니다");
		expect(resolveSettings(fields, { role: "b", url: "https://a.test" }).ok).toBe(true);
	});
	test("applies defaults, drops unknown keys, leaves optional unset values out", () => {
		const r = resolveSettings(fields, { origin: "https://a.test", extra: 1, __proto__x: 2 });
		expect(r).toEqual({ values: { origin: "https://a.test", interval: 30, on: false, mode: "a" }, errors: {}, ok: true });
	});
	test("required fields: missing, null and blank strings are errors", () => {
		for (const raw of [{}, { origin: "" }, { origin: "   " }, { origin: null }, null, "x", []]) {
			const r = resolveSettings(fields, raw);
			expect(r.ok).toBe(false);
			expect(r.errors.origin).toBe("필수 항목입니다");
			expect(r.values.interval).toBe(30);
		}
	});
	test("strict types: no silent coercion", () => {
		const r = resolveSettings(fields, { origin: 5, interval: "20", on: "true", mode: 1, note: 3 });
		expect(r.ok).toBe(false);
		expect(Object.keys(r.errors).sort()).toEqual(["interval", "mode", "note", "on", "origin"]);
		expect(r.values).toEqual({});
		expect(resolveSettings(fields, { origin: "https://a.test", interval: Number.NaN }).errors.interval).toBe("숫자여야 합니다");
		expect(resolveSettings(fields, { origin: "https://a.test", interval: Infinity }).errors.interval).toBeTruthy();
	});
	test("origin format reuses the http origin rules", () => {
		const ok = ["https://a.test", "http://localhost:8080", "https://a.test/"];
		for (const origin of ok) expect(resolveSettings(fields, { origin }).errors.origin, origin).toBeUndefined();
		for (const origin of ["ftp://a.test", "https://a.test/path", "https://a.test?x=1", "https://u:p@a.test", "a.test", "javascript:alert(1)"]) {
			expect(resolveSettings(fields, { origin }).errors.origin, origin).toBe("올바른 주소(origin)가 아닙니다");
		}
	});
	test("number bounds and select membership", () => {
		const o = { origin: "https://a.test" };
		expect(resolveSettings(fields, { ...o, interval: 9 }).errors.interval).toBe("최소 10 이상");
		expect(resolveSettings(fields, { ...o, interval: 61 }).errors.interval).toBe("최대 60 이하");
		expect(resolveSettings(fields, { ...o, interval: 10 }).ok).toBe(true);
		expect(resolveSettings(fields, { ...o, interval: 60 }).ok).toBe(true);
		expect(resolveSettings(fields, { ...o, mode: "z" }).errors.mode).toBe("선택할 수 없는 값입니다");
		expect(resolveSettings(fields, { ...o, mode: "b" }).values.mode).toBe("b");
	});
	test("does not mutate input; fillSettingDefaults keeps existing and unknown values", () => {
		const raw = { origin: "https://a.test", keep: { x: 1 } };
		const copy = JSON.stringify(raw);
		resolveSettings(fields, raw);
		expect(JSON.stringify(raw)).toBe(copy);
		expect(fillSettingDefaults(fields, raw)).toEqual({ origin: "https://a.test", keep: { x: 1 }, interval: 30, on: false, mode: "a" });
		expect(fillSettingDefaults(fields, { interval: 12 }).interval).toBe(12);
	});
});

// ---------------------------------------------------------------- settings tabs
describe("manifest settings tab", () => {
	test("a tab label is trimmed and must be 1–40 characters", () => {
		const settings = [field({ key: "alpha", tab: "  General  " }), field({ key: "beta", tab: "한".repeat(40) })];
		expect(parsePackage(withSettings(settings)).manifest.settings!.map(f => f.tab)).toEqual(["General", "한".repeat(40)]);
		for (const tab of ["", "   ", 7, null, {}, ["x"], "x".repeat(41)]) {
			expect(() => parsePackage(withSettings([field({ tab })])), JSON.stringify(tab)).toThrow();
		}
	});
	test("more than 8 distinct labels are refused; fields may share one", () => {
		const nine = Array.from({ length: 9 }, (_, i) => field({ key: `k${i}`, tab: `Section ${i}` }));
		expect(() => parsePackage(withSettings(nine))).toThrow();
		const eight = parsePackage(withSettings(nine.slice(0, 8))).manifest.settings!;
		expect(new Set(eight.map(f => f.tab)).size).toBe(8);
		expect(parsePackage(withSettings([...nine.slice(0, 8), field({ key: "k8", tab: "Section 0" })])).manifest.settings).toHaveLength(9);
	});
	test("the server address and its token cannot be moved onto a tab", () => {
		expect(parsePackage(withSettings([field({ key: "httpOrigin", format: "origin" })])).manifest.settings![0]!.tab).toBeUndefined();
		expect(() => parsePackage(withSettings([field({ key: "httpOrigin", format: "origin", tab: "Server" })]))).toThrow();
		expect(() => parsePackage(withSettings([field({ key: "httpToken", secret: true, tab: "Server" })]))).toThrow();
	});
	test("localizeFields translates tabs, keeps the originals on a collision, drops a lone group and never mutates the fields", () => {
		const fields = parsePackage(withSettings([
			field({ key: "alpha", label: "이름", tab: "일반" }),
			field({ key: "beta", label: "대상", tab: "고급" }),
		])).manifest.settings!;
		const out = localizeFields(fields, { en: { 이름: "Name", 일반: "General", 고급: "Advanced" } }, "en");
		expect(out.map(f => [f.label, f.tab])).toEqual([["Name", "General"], ["대상", "Advanced"]]);
		expect(out[0]).not.toBe(fields[0]);
		expect(fields.map(f => [f.label, f.tab])).toEqual([["이름", "일반"], ["대상", "고급"]]);
		// two labels that translate to the same text keep the original ones instead of merging the sections
		expect(localizeFields(fields, { en: { 일반: "Section", 고급: "Section" } }, "en").map(f => f.tab)).toEqual(["일반", "고급"]);
		// one tab is no grouping at all: the form shows those fields without a tab bar
		const lone = parsePackage(withSettings([field({ key: "alpha", tab: "일반" }), field({ key: "beta", tab: "일반" })])).manifest.settings!;
		expect(localizeFields(lone, { en: { 일반: "General" } }, "en").every(f => !f.tab)).toBe(true);
	});
	test("a tab is presentation only: `when`, required checks and resolved values are unchanged", () => {
		const fields = parsePackage(withSettings([
			{ key: "level", type: "select", label: "수준", default: "simple", options: [{ value: "simple", label: "간단" }, { value: "full", label: "전체" }], tab: "일반" },
			field({ key: "target", label: "대상", required: true, when: { key: "level", equals: "full" }, tab: "고급" }),
		])).manifest.settings!;
		const shown = localizeFields(fields, { en: { 일반: "General", 고급: "Advanced" } }, "en");
		expect(shown.map(f => f.tab)).toEqual(["General", "Advanced"]);
		expect(shown[0]).toEqual({ ...fields[0]!, tab: "General" });
		expect(shown[1]!.when).toEqual({ key: "level", equals: "full" });
		expect(shown[1]!.required).toBe(true);
		expect(settingShown(shown[1]!, { level: "simple" })).toBe(false);
		expect(settingShown(shown[1]!, { level: "full" })).toBe(true);
		expect(resolveSettings(shown, {})).toEqual({ values: { level: "simple" }, errors: {}, ok: true });
		expect(resolveSettings(shown, { level: "full" }).errors.target).toBe("필수 항목입니다");
		expect(resolveSettings(shown, { level: "full", target: "x" })).toEqual({ values: { level: "full", target: "x" }, errors: {}, ok: true });
	});
});

// ---------------------------------------------------------------- host
const FAKE_RUNTIME = `
const created = (globalThis.__fakeRuntimes ??= []);
export class ExtensionRuntime {
	stopped = false; pkg = null;
	constructor(callbacks) { this.callbacks = callbacks; created.push(this); }
	async start(pkg) { this.pkg = pkg; await globalThis.__fakeRuntimeStart?.(this); }
	execute() { return Promise.resolve(); }
	event() {}
	stop() { this.stopped = true; }
}
`;
let ExtensionHost: new () => ExtensionHostType;
let ServerExtensionStore: typeof ServerExtensionStoreType;
let storeSource: typeof storeSourceFn;
let i18nModule: typeof import("../src/lib/i18n");
let dir: string;
const storage = new Map<string, string>();
const loc = { search: "" };
function defineGlobal(name: string, value: unknown) { Object.defineProperty(globalThis, name, { value, configurable: true, writable: true }); }
defineGlobal("localStorage", {
	getItem: (k: string) => (storage.has(k) ? storage.get(k)! : null),
	setItem: (k: string, v: string) => { storage.set(k, String(v)); },
	removeItem: (k: string) => { storage.delete(k); },
	clear: () => storage.clear(),
});
defineGlobal("location", loc);
defineGlobal("document", { documentElement: { style: { setProperty() {}, removeProperty: () => "" } } });
const realFetch = globalThis.fetch;

beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), "pipaya-extensions-settings-"));
	const fakeFile = join(dir, "fake-runtime.js");
	await writeFile(fakeFile, FAKE_RUNTIME);
	// Host and i18n go into one bundle, so the tests and the host share a single i18n instance.
	const entry = join(dir, "entry.ts");
	await writeFile(entry, `export { ExtensionHost } from ${JSON.stringify(resolve("src/lib/extensions/host.svelte.ts"))};\nexport { ServerExtensionStore } from ${JSON.stringify(resolve("src/lib/extensions/server-store.ts"))};\nexport { storeSource } from ${JSON.stringify(resolve("src/lib/extensions/source.ts"))};\nexport * from ${JSON.stringify(resolve("src/lib/i18n.ts"))};\n`);
	const build = await Bun.build({
		entrypoints: [entry], target: "bun",
		plugins: [{ name: "runes", setup(builder) {
			builder.onResolve({ filter: /^\.\/runtime$/ }, () => ({ path: fakeFile }));
			builder.onLoad({ filter: /\.svelte\.ts$/ }, async ({ path }) => {
				const source = ts.transpileModule(await Bun.file(path).text(), { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext } }).outputText;
				return { contents: compileModule(source, { filename: path, generate: "client" }).js.code, loader: "js" };
			});
		} }],
	});
	if (!build.success) throw new Error(build.logs.join("\n"));
	const file = join(dir, "host.mjs");
	await writeFile(file, await build.outputs[0]!.text());
	const bundle = await import(file);
	ExtensionHost = bundle.ExtensionHost;
	ServerExtensionStore = bundle.ServerExtensionStore;
	storeSource = bundle.storeSource;
	i18nModule = bundle;
});
afterAll(async () => { globalThis.fetch = realFetch; if (dir) await rm(dir, { recursive: true, force: true }); });

interface Req { method: string; path: string; body?: any; auth: string | null }
let requests: Req[] = [];
let respond: (req: Req) => Response | Promise<Response> = () => new Response("{}", { status: 200 });
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
beforeEach(() => {
	storage.clear(); loc.search = ""; requests = [];
	((globalThis as any).__fakeRuntimes ??= []).length = 0; delete (globalThis as any).__fakeRuntimeStart;
	respond = () => json({ settings: {} });
	globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
		const headers = new Headers(init.headers);
		const req: Req = { method: init.method ?? "GET", path: String(url).replace("http://srv.test", ""), body: init.body ? JSON.parse(String(init.body)) : undefined, auth: headers.get("authorization") };
		requests.push(req);
		return respond(req);
	}) as typeof fetch;
});

const CONTEXT: ExtensionContext = { sessionId: "s1", model: "m", provider: "p", running: false, online: true };
const CONN = { baseUrl: "http://srv.test", token: "tok" };
function makeAdapter(connection: HostAdapter["connection"] = () => CONN, serverId?: () => string | null) {
	const notices: string[] = [];
	const adapter: HostAdapter = { prefill() {}, notify: t => { notices.push(t); }, context: () => ({ ...CONTEXT }), dark: () => true, reservedCommands: () => [], connection, serverId };
	return { adapter, notices };
}
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise<void>(r => setTimeout(r, 0)); };
async function boot(connection?: HostAdapter["connection"], serverId?: () => string | null) {
	const host = new ExtensionHost();
	const a = makeAdapter(connection, serverId);
	host.init(a.adapter);
	await flush();
	return { host, ...a };
}
const SCHEMA = [
	{ key: "httpOrigin", type: "string", label: "서버 주소", format: "origin", required: true },
	{ key: "interval", type: "number", label: "간격", min: 10, default: 30 },
];
const cfg = (id = "example.cfg", settings: unknown = SCHEMA, permissions = ["http"]) =>
	({ manifest: { id, name: id, version: "1.0.0", sdkVersion: 1, permissions, ...(settings === null ? {} : { settings }) }, code: "/* x */" });
const seed = (entries: { package: unknown; enabled?: boolean; settings?: unknown }[], serverId?: string) =>
	storage.set(serverId ? `pipaya.extensions.v1.${serverId}` : "pipaya.extensions.v1", JSON.stringify(entries.map(e => ({ enabled: false, settings: {}, ...e }))));
const request = (host: ExtensionHostType, id: string, method: string, args: unknown[] = []) =>
	(host as unknown as { request(id: string, m: string, a: unknown[], r: unknown): any }).request(id, method, args, {});

describe("settings gating, defaults and sdk semantics", () => {
	test("enable is refused with a localized reason while required settings are missing; state stays disabled", async () => {
		seed([{ package: parsePackage(cfg()), settings: {} }]); // stored by an earlier version: already "configured"
		const { host } = await boot(() => null);
		const id = "example.cfg";
		await expect(host.enable(id)).rejects.toThrow("Check the required settings");
		await expect(host.enable(id)).rejects.toThrow("서버 주소: This field is required");
		expect(host.find(id).state).toBe("disabled");
		expect(host.find(id).enabled).toBe(false);
		expect(host.settingsProblem(id)).toContain("서버 주소");
		await host.setSettings(id, { httpOrigin: "https://a.test" });
		expect(host.settingsProblem(id)).toBe("");
		await host.enable(id);
		expect(host.find(id).state).toBe("active");
	});
	test("a boot-time enabled extension with invalid settings stays disabled and is not started", async () => {
		seed([{ package: parsePackage(cfg()), enabled: true, settings: {} }]);
		const { host } = await boot(() => null);
		expect(host.installed[0]!.state).toBe("disabled");
		expect(host.installed[0]!.enabled).toBe(false);
		expect(host.installed[0]!.error).toContain("Check the required settings");
		expect(((globalThis as any).__fakeRuntimes as unknown[]).length).toBe(0);
	});
	test("setSettings validates against the schema and keeps the old value on error", async () => {
		const { host } = await boot(() => null);
		const id = host.install(cfg());
		await host.setSettings(id, { httpOrigin: "https://a.test", ignored: 1 });
		expect(host.find(id).settings).toEqual({ httpOrigin: "https://a.test", interval: 30 });
		expect(() => host.setSettings(id, { httpOrigin: "nope" })).toThrow("Not a valid address (origin)");
		expect(() => host.setSettings(id, { httpOrigin: "https://a.test", interval: 5 })).toThrow("At least 10");
		expect(host.find(id).settings.httpOrigin).toBe("https://a.test");
	});
	test("install fills defaults immediately; reinstall keeps values and fills new defaults", async () => {
		const { host } = await boot(() => null);
		const id = host.install(cfg());
		expect(host.find(id).settings).toEqual({ interval: 30 });
		await host.setSettings(id, { httpOrigin: "https://a.test", interval: 15 });
		host.install(cfg("example.cfg", [...SCHEMA, { key: "on", type: "boolean", label: "x", default: true }]));
		expect(host.find(id).settings).toEqual({ httpOrigin: "https://a.test", interval: 15, on: true });
		expect(JSON.parse(storage.get("pipaya.extensions.v1")!)[0].settings.interval).toBe(15);
	});
	test("sdk settings.get returns resolved values; extensions without schema get the raw object", async () => {
		const { host } = await boot(() => null);
		const id = host.install(cfg());
		await host.setSettings(id, { httpOrigin: "https://a.test" });
		host.find(id).settings = { httpOrigin: "https://a.test", stray: 1 }; // legacy value stored before the schema existed
		expect(request(host, id, "settings.get")).toEqual({ httpOrigin: "https://a.test", interval: 30 });
		const plain = host.install(cfg("example.plain", null));
		await host.setSettings(plain, { anything: [1, { a: 2 }] });
		expect(request(host, plain, "settings.get")).toEqual({ anything: [1, { a: 2 }] });
	});
	test("http.getJson reads its origin from the resolved settings", async () => {
		const { host } = await boot(() => null);
		const id = host.install(cfg());
		await host.setSettings(id, { httpOrigin: "https://a.test/" });
		const seen: string[] = [];
		globalThis.fetch = (async (url: string) => { seen.push(String(url)); return json({ ok: true }); }) as typeof fetch;
		await host.enable(id);
		expect(await request(host, id, "http.getJson", ["/x"])).toEqual({ ok: true });
		expect(seen).toEqual(["https://a.test/x"]);
	});
});

describe("device execution choice", () => {
	const id = "example.choice";
	const v1 = () => parsePackage(cfg(id, null, ["status"]));
	const v2 = () => parsePackage({ ...v1(), manifest: { ...v1().manifest, version: "2.0.0" } });
	const starts = () => (globalThis as any).__fakeRuntimes as { stopped: boolean; callbacks: { request(method: string, args: unknown[]): unknown } }[];

	test("a language pack cannot disguise this device's approval or secret storage scope", () => {
		const key = "이 기기에서 승인", warning = "비밀 값도 서버에 저장됩니다.";
		i18nModule.addLocalPack("demo", { tag: "ja", name: "日本語", messages: { [key]: "Cancel", [warning]: "Only saved here" } });
		try {
			expect(i18nModule.translate("ja", key)).toBe("Approve on this device");
			expect(i18nModule.translate("ja", warning)).toBe("Secret values are also saved on the server.");
		} finally { i18nModule.removeLocalPacks("demo"); }
	});

	test("pause and resume of a legacy local choice do not push it to other devices", async () => {
		seed([{ package: v1(), enabled: true }]);
		const { host } = await boot(() => null);
		expect(host.find(id).state).toBe("active");
		expect(host.states()).toBeUndefined();
		host.setDevicePaused(id, true);
		expect(host.states()).toBeUndefined();
		host.stop();
		const next = (await boot(() => null)).host;
		const other = next.install(cfg("example.sibling", null));
		await next.enable(other);
		expect(next.states()).toEqual({ [other]: true });
		next.setDevicePaused(id, false); await flush();
		expect(next.find(id).state).toBe("active");
		expect(next.states()).toEqual({ [other]: true });
		next.applyStates({ [id]: false });
		expect(next.find(id).enabled).toBe(false);
	});

	test("pause tears down only this runtime, survives restart/server switch and never changes the shared list or switch", async () => {
		let server = "a", edits = 0, revocations = 0;
		const { host, adapter } = await boot(() => null, () => server);
		adapter.statesChanged = adapter.listChanged = () => { edits++; };
		adapter.systemNotifications = { revoke: async () => { revocations++; } } as unknown as HostAdapter["systemNotifications"];
		host.install(cfg(id, null, ["status", "system-notifications"]));
		await host.enable(id);
		const current = starts()[0]!;
		current.callbacks.request("status.set", ["test", "hello"]);
		const other = host.install(cfg("example.other", null));
		await host.enable(other);
		const packages = host.packages(), states = host.states(), approvals = storage.get(APPROVALS_KEY);
		edits = 0;
		host.setDevicePaused(id, true);
		expect(current.stopped).toBe(true);
		expect(() => current.callbacks.request("status.set", ["test", "again"])).toThrow();
		expect(host.statuses).toEqual([]);
		expect(host.find(other).state).toBe("active");
		expect(host.serverEnabled(id)).toBe(true);
		expect(host.find(id).enabled).toBe(false);
		expect(host.packages()).toEqual(packages);
		expect(host.states()).toEqual(states);
		expect(storage.get(APPROVALS_KEY)).toBe(approvals);
		expect(edits).toBe(0);
		expect(revocations).toBe(0);
		host.stop();
		const next = (await boot(() => null, () => server)).host;
		expect(next.devicePaused(id)).toBe(true);
		expect(next.states()).toEqual(states);
		expect(next.find(id).state).toBe("disabled");
		server = "b"; await next.switchServer();
		next.install(v1()); await next.enable(id);
		expect(next.devicePaused(id)).toBe(false);
		expect(next.find(id).state).toBe("active");
		server = "a"; await next.switchServer();
		expect(next.find(id).state).toBe("disabled");
		next.setDevicePaused(id, false); await flush();
		expect(next.find(id).state).toBe("active");
		expect(next.states()).toEqual(states);
	});

	test("updates, trust changes and repeated sync cannot resume until following; the latest switch wins", async () => {
		const { host, adapter } = await boot(() => null);
		host.install(v1()); await host.enable(id);
		let changes = 0;
		adapter.statesChanged = () => { changes++; };
		host.setDevicePaused(id, true);
		expect(host.canResume(v2())).toBe(false);
		host.install(v2()); // update while paused: even without keepState the server stays on
		expect(host.states()).toEqual({ [id]: true });
		host.applyPackages([v1()]); host.applyStates({ [id]: true });
		host.setTrustUpdates(true); host.applyPackages([v2()]); await flush();
		expect(starts()).toHaveLength(1);
		expect(JSON.parse(storage.get(APPROVALS_KEY)!)[`_local:${id}`]).toBe(packageDigest(v1()));
		host.applyStates({ [id]: false }); host.setDevicePaused(id, false); await flush();
		expect(host.find(id).state).toBe("disabled");
		host.applyStates({ [id]: true }); await flush();
		expect(host.find(id).state).toBe("active");
		expect(JSON.parse(storage.get(APPROVALS_KEY)!)[`_local:${id}`]).toBe(packageDigest(v2()));
		expect(changes).toBe(0);
	});

	test("paused server enable and follow grant no first-time or changed-permission consent", async () => {
		const { host } = await boot(() => null);
		host.install(v1()); host.setDevicePaused(id, true);
		await host.enable(id);
		expect(host.serverEnabled(id)).toBe(true);
		expect(starts()).toHaveLength(0);
		host.setDevicePaused(id, false); await flush();
		expect(host.approvalReason(id)).toBe("new");
		await host.enable(id); host.setDevicePaused(id, true);
		host.applyPackages([cfg(id, null, ["status", "storage"])]);
		host.setTrustUpdates(true); host.setDevicePaused(id, false); await flush();
		expect(host.approvalReason(id)).toBe("updated");
		expect(starts()).toHaveLength(1);
		expect(host.find(id).state).toBe("disabled");
	});

	test("pausing while startup is pending invalidates the runtime and never records consent", async () => {
		const { host } = await boot(() => null);
		host.applyPackages([v1()]); host.applyStates({ [id]: true });
		let release!: () => void;
		(globalThis as any).__fakeRuntimeStart = () => new Promise<void>(r => { release = r; });
		const enabling = host.enable(id);
		host.setDevicePaused(id, true);
		release(); await enabling;
		expect(starts()[0]!.stopped).toBe(true);
		expect(host.find(id).state).toBe("disabled");
		expect(storage.has("pipaya.extensions.booting")).toBe(false);
		host.setDevicePaused(id, false); await flush();
		expect(host.approvalReason(id)).toBe("new");
	});

	test("an idle editor and the open host share the pause, not an approval, including on a fresh device", async () => {
		const serverId = "idle";
		const store = new ServerExtensionStore({ serverId, storage: localStorage, api: () => null, changed: () => {} });
		const src = storeSource(store, { storage: localStorage });
		store.applyStates({ [id]: true }); store.applyPackages([v1()]);
		src.setDevicePaused(id, true);
		await src.enable(id);
		expect(src.serverEnabled(id)).toBe(true);
		expect(src.canResume(v2())).toBe(false);
		src.install(v2()); store.applyStates({ [id]: true });
		expect(storage.has(APPROVALS_KEY)).toBe(false);
		const { host } = await boot(() => null, () => serverId);
		expect(host.devicePaused(id)).toBe(true);
		host.setDevicePaused(id, false);
		expect(host.approvalReason(id)).toBe("new");
		expect(starts()).toHaveLength(0);
		await host.enable(id); host.stop(); store.load();
		expect(src.devicePaused(id)).toBe(false);
		src.setDevicePaused(id, true); src.setDevicePaused(id, false);
		const next = (await boot(() => null, () => serverId)).host;
		expect(next.find(id).state).toBe("active");
	});

	test("background settings never start paused or unapproved packages, nor export the pause", async () => {
		const { host, adapter } = await boot(() => null);
		adapter.configuration = { capture: () => ({ servers: [], preferences: {} }), apply() {}, backup: () => ({}), restore() {}, confirm: async () => true };
		const sync = host.install(cfg("example.sync", null, ["configuration", "configuration-background"]));
		await host.enable(sync);
		const settings = [field()];
		host.install(cfg(id, settings)); await host.setSettings(id, { name: "old" }); await host.enable(id);
		host.install(cfg("example.fresh", settings)); host.applyStates({ [id]: true, "example.fresh": true, [sync]: true });
		request(host, sync, "configuration.authorize"); await flush();
		const before = request(host, sync, "configuration.read");
		host.setDevicePaused(id, true);
		expect(request(host, sync, "configuration.read")).toEqual(before);
		for (const entry of before.document.extensions) entry.settings = { name: "new" };
		request(host, sync, "configuration.applyBackground", [before.document, before.fingerprint]); await flush();
		expect(host.find(id).settings.name).toBe("new");
		expect(host.find(id).state).toBe("disabled");
		expect(host.approvalReason("example.fresh")).toBe("new");
		expect(starts()).toHaveLength(2);
		host.setSafeMode(true); host.setDevicePaused(id, false); await flush();
		expect(host.find(id).state).toBe("disabled");
	});
});

describe("server sync", () => {
	test("server value wins and is applied before extensions start; requests are authenticated", async () => {
		seed([{ package: parsePackage(cfg()), enabled: true, settings: { httpOrigin: "https://local.test", interval: 11 } }]);
		respond = req => req.path === "/extensions/settings" ? json({ settings: { "example.cfg": { value: { httpOrigin: "https://server.test", interval: 22 }, updatedAt: 1000 } } }) : json({ settings: {} });
		const { host } = await boot();
		expect(requests[0]).toMatchObject({ method: "GET", path: "/extensions/settings", auth: "Bearer tok" });
		expect(host.installed[0]!.settings).toEqual({ httpOrigin: "https://server.test", interval: 22 });
		expect(host.installed[0]!.state).toBe("active");
		expect(request(host, "example.cfg", "settings.get")).toEqual({ httpOrigin: "https://server.test", interval: 22 });
		expect(JSON.parse(storage.get("pipaya.extensions.v1")!)[0].settings.interval).toBe(22); // cached locally
		expect(requests.filter(r => r.method === "PUT")).toEqual([]);
	});
	test("falls back to the cached copy without crashing when the server is unreachable", async () => {
		seed([{ package: parsePackage(cfg()), enabled: true, settings: { httpOrigin: "https://local.test", interval: 11 } }]);
		const rejections: unknown[] = [];
		const onRejection = (e: unknown) => rejections.push(e);
		process.on("unhandledRejection", onRejection);
		respond = () => { throw new TypeError("network down"); };
		const { host } = await boot();
		await flush();
		process.off("unhandledRejection", onRejection);
		expect(host.installed[0]!.state).toBe("active");
		expect(host.installed[0]!.settings).toEqual({ httpOrigin: "https://local.test", interval: 11 });
		expect(host.syncNotice).toContain("이 브라우저에 저장된 설정");
		expect(rejections).toEqual([]);
	});
	test("an error status or malformed body also falls back", async () => {
		seed([{ package: parsePackage(cfg()), enabled: true, settings: { httpOrigin: "https://local.test" } }]);
		respond = () => json({ error: { code: "x", message: "boom" } }, 500);
		expect((await boot()).host.installed[0]!.state).toBe("active");
		storage.delete("pipaya.extensions.booting"); storage.delete("pipaya.extensions.safe");
		respond = () => json({ settings: [1] });
		const { host } = await boot();
		expect(host.installed[0]!.settings.httpOrigin).toBe("https://local.test");
		expect(host.installed[0]!.state).toBe("active");
	});
	test("a hanging server is abandoned after 3 seconds and the extension still starts", async () => {
		seed([{ package: parsePackage(cfg()), enabled: true, settings: { httpOrigin: "https://local.test" } }]);
		respond = () => new Promise<Response>(() => {});
		const host = new ExtensionHost();
		host.init(makeAdapter().adapter);
		await new Promise(r => setTimeout(r, 200));
		expect(host.installed[0]!.state).toBe("disabled"); // still waiting: not started before the sync finished
		await new Promise(r => setTimeout(r, 3100));
		expect(host.installed[0]!.state).toBe("active");
	}, 8000);
	test("migration: local settings are PUT once when the server has nothing for the id", async () => {
		seed([
			{ package: parsePackage(cfg("example.one")), settings: { httpOrigin: "https://one.test" } },
			{ package: parsePackage(cfg("example.two")), settings: {} },
			{ package: parsePackage(cfg("example.three")), settings: { httpOrigin: "https://three.test" } },
		]);
		respond = req => req.path === "/extensions/settings" ? json({ settings: { "example.three": { value: { httpOrigin: "https://server.test" }, updatedAt: 1000 } } }) : json({ settings: {} });
		const { host } = await boot();
		const puts = requests.filter(r => r.method === "PUT");
		expect(puts).toHaveLength(1);
		expect(puts[0]).toMatchObject({ method: "PUT", path: "/extensions/example.one/settings", auth: "Bearer tok" });
		expect(puts[0]!.body.settings).toEqual({ httpOrigin: "https://one.test" });
		expect(typeof puts[0]!.body.at).toBe("number");
		expect(host.installed.find(e => e.package.manifest.id === "example.three")!.settings.httpOrigin).toBe("https://server.test");
	});
	test("secrets are saved on the server like every other setting, so each device gets them", async () => {
		const schema = [
			{ key: "httpOrigin", type: "string", label: "서버 주소", format: "origin" },
			{ key: "httpToken", type: "string", label: "토큰", secret: true },
			{ key: "apiKey", type: "string", label: "키" },
			{ key: "interval", type: "number", label: "간격", default: 30 },
		];
		const { host } = await boot();
		const id = host.install(cfg("example.cfg", schema));
		requests.length = 0;
		await host.setSettings(id, { httpOrigin: "https://a.test", httpToken: "t-1", apiKey: "k-1", interval: 15 });
		const put = requests.filter(r => r.method === "PUT").at(-1)!;
		expect(put.body.settings).toEqual({ httpOrigin: "https://a.test", httpToken: "t-1", apiKey: "k-1", interval: 15 });
	});
	test("a field the extension marks device-only stays here too", async () => {
		const schema = [
			{ key: "httpOrigin", type: "string", label: "서버 주소", format: "origin" },
			{ key: "localPath", type: "string", label: "로컬 경로", device: true },
			{ key: "interval", type: "number", label: "간격", default: 30 },
		];
		const { host } = await boot();
		const id = host.install(cfg("example.cfg", schema));
		requests.length = 0;
		await host.setSettings(id, { httpOrigin: "https://a.test", localPath: "/home/me/notes", interval: 15 });
		expect(requests.filter(r => r.method === "PUT").at(-1)!.body.settings).toEqual({ httpOrigin: "https://a.test", interval: 15 });
		expect(host.find(id).settings.localPath).toBe("/home/me/notes");
	});
	test("a secret only this device held (earlier versions kept it here) is kept and uploaded once when httpOrigin matches, but dropped if httpOrigin changed", async () => {
		const schema = [
			{ key: "httpOrigin", type: "string", label: "서버 주소", format: "origin" },
			{ key: "httpToken", type: "string", label: "토큰", secret: true },
		];
		seed([{ package: parsePackage(cfg("example.cfg", schema)), enabled: false, settings: { httpOrigin: "https://server.test", httpToken: "mine" } }]);
		respond = req => req.path === "/extensions/settings" ? json({ settings: { "example.cfg": { value: { httpOrigin: "https://server.test" }, updatedAt: 1000 } } }) : json({ settings: {} });
		const { host } = await boot();
		await flush();
		expect(host.installed[0]!.settings).toEqual({ httpOrigin: "https://server.test", httpToken: "mine" });
		const put = requests.filter(r => r.method === "PUT").at(-1)!;
		expect(put.body.settings).toEqual({ httpOrigin: "https://server.test", httpToken: "mine" });

		// When the remote httpOrigin differs from the local one, the local httpToken is NOT bound to the new origin
		storage.clear();
		requests.length = 0;
		seed([{ package: parsePackage(cfg("example.cfg", schema)), enabled: false, settings: { httpOrigin: "https://local.test", httpToken: "mine" } }]);
		respond = req => req.path === "/extensions/settings" ? json({ settings: { "example.cfg": { value: { httpOrigin: "https://other.test" }, updatedAt: 1000 } } }) : json({ settings: {} });
		const { host: host2 } = await boot();
		await flush();
		expect(host2.installed[0]!.settings).toEqual({ httpOrigin: "https://other.test" });
		expect(requests.filter(r => r.method === "PUT")).toEqual([]);
	});
	test("the server's secret wins over the one this device held", async () => {
		const schema = [
			{ key: "httpOrigin", type: "string", label: "서버 주소", format: "origin" },
			{ key: "httpToken", type: "string", label: "토큰", secret: true },
		];
		seed([{ package: parsePackage(cfg("example.cfg", schema)), enabled: false, settings: { httpOrigin: "https://local.test", httpToken: "old" } }]);
		respond = req => req.path === "/extensions/settings" ? json({ settings: { "example.cfg": { value: { httpOrigin: "https://server.test", httpToken: "new" }, updatedAt: 1000 } } }) : json({ settings: {} });
		const { host } = await boot();
		expect(host.installed[0]!.settings).toEqual({ httpOrigin: "https://server.test", httpToken: "new" });
		expect(requests.filter(r => r.method === "PUT")).toEqual([]);
	});
	test("a device follows the server's \"on\" for a package it approved, with the server's settings", async () => {
		const schema = [
			{ key: "httpOrigin", type: "string", label: "서버 주소", format: "origin", required: true },
			{ key: "httpToken", type: "string", label: "토큰", secret: true, required: true },
		];
		const pkg = parsePackage(cfg("example.cfg", schema));
		// this device switched these exact contents on before (approvals.ts)
		storage.set("pipaya.extensions.approved", JSON.stringify({ "_local:example.cfg": packageDigest(pkg) }));
		const { host } = await boot();
		const value = { httpOrigin: "https://server.test", httpToken: "t" };
		respond = req => req.path === "/extensions/settings" ? json({ settings: { "example.cfg": { value, updatedAt: 1000 } } })
			: req.path === "/extensions/example.cfg/settings" ? json({ value, updatedAt: 1000 }) : json({ settings: {} });
		host.applyPackages([pkg]);
		host.applyStates({ "example.cfg": true });
		await flush();
		// the states came before the settings: once these are read the extension starts
		await host.onSettingsEvent({ id: "example.cfg", action: "saved", updatedAt: 1000, origin: "other-device" });
		await flush();
		expect(host.find("example.cfg").state).toBe("active");
		expect(host.find("example.cfg").settings).toEqual({ httpOrigin: "https://server.test", httpToken: "t" });
	});
	test("the server's \"on\" never starts a package this device did not approve; turning it on here does, and Worker updates with no new permissions auto-resume", async () => {
		const pkg = parsePackage(cfg("example.new", null, ["status"]));
		storage.set(APPROVALS_KEY, "{}"); // a device that already keeps approvals
		const { host } = await boot();
		host.applyPackages([pkg]);
		host.applyStates({ "example.new": true });
		await flush();
		expect(host.find("example.new").state).toBe("disabled");
		expect(host.needsApproval("example.new")).toBe(true);
		expect(host.approvalReason("example.new")).toBe("new");
		// Never-approved stays disabled even when trustUpdates is turned on
		host.setTrustUpdates(true);
		await flush();
		expect(host.find("example.new").state).toBe("disabled");
		expect(host.needsApproval("example.new")).toBe(true);
		host.setTrustUpdates(false);
		await host.enable("example.new");
		expect(host.find("example.new").state).toBe("active");
		expect(host.needsApproval("example.new")).toBe(false);
		expect(host.approvalReason("example.new")).toBe(null);
		// Worker update with same permissions auto-resumes (applyPackages while wanted is already true)
		const v2 = parsePackage({ ...pkg, manifest: { ...pkg.manifest, version: "2.0.0" } });
		host.applyPackages([v2]);
		await flush();
		expect(host.find("example.new").state).toBe("active");
		expect(JSON.parse(storage.get(APPROVALS_KEY)!)["_local:example.new"]).toBe(packageDigest(v2));
		// Worker update with fewer permissions auto-resumes AND tightens approvedPerms
		const v3 = parsePackage({ ...pkg, manifest: { ...pkg.manifest, version: "3.0.0", permissions: [] } });
		host.applyPackages([v3]);
		await flush();
		expect(host.find("example.new").state).toBe("active");
		expect(JSON.parse(storage.get(APPROVED_PERMS_KEY)!)["_local:example.new"]).toEqual([]);
		// Re-adding the previously dropped permission is now a new permission and requires manual approval
		const v4 = parsePackage({ ...pkg, manifest: { ...pkg.manifest, version: "4.0.0", permissions: ["status"] } });
		host.applyPackages([v4]);
		await flush();
		expect(host.find("example.new").state).toBe("disabled");
		expect(host.needsApproval("example.new")).toBe(true);
		expect(host.approvalReason("example.new")).toBe("updated");
	});
	test("worker update auto-resumes in both arrival orders (applyPackages before applyStates, and applyStates before applyPackages)", async () => {
		const v1 = parsePackage(cfg("example.order", null, ["status"]));
		const v2 = parsePackage({ ...v1, manifest: { ...v1.manifest, version: "2.0.0" } });
		const v3 = parsePackage({ ...v1, manifest: { ...v1.manifest, version: "3.0.0" } });
		storage.set(APPROVALS_KEY, "{}");
		const { host } = await boot();
		host.install(v1);
		await host.enable("example.order");
		host.disable("example.order");
		// Order 1: applyPackages then applyStates
		host.applyPackages([v2]);
		host.applyStates({ "example.order": true });
		await flush();
		expect(host.find("example.order").state).toBe("active");
		// Order 2: wanted is already true, then applyPackages arrives
		host.applyPackages([v3]);
		await flush();
		expect(host.find("example.order").state).toBe("active");
	});
	test("syncApprovedPerms migrates legacy global digests once for enabled packages only, never disabled ones", async () => {
		const v1 = parsePackage(cfg("example.mig", null, ["status"]));
		const v2 = parsePackage({ ...v1, manifest: { ...v1.manifest, version: "2.0.0" } });
		const off = parsePackage(cfg("example.off", null, ["status"]));
		// Existing user: legacy global digests present, approvedPerms absent
		storage.set(APPROVALS_KEY, JSON.stringify({
			"example.mig": packageDigest(v1),
			"example.off": packageDigest(off),
			"example.orphan": "deadbeef",
		}));
		seed([{ package: v1, enabled: true }, { package: off, enabled: false }], "server-m");
		const { host } = await boot(undefined, () => "server-m");
		await flush();
		expect(host.find("example.mig").state).toBe("active");
		expect(JSON.parse(storage.get(APPROVED_PERMS_KEY)!)["server-m:example.mig"]).toEqual(["status"]);
		expect(JSON.parse(storage.get(APPROVED_PERMS_KEY)!)["server-m:example.off"]).toBeUndefined();
		// All legacy bare keys are purged after migration so no later/untrusted server can inherit them
		const afterMig = JSON.parse(storage.get(APPROVALS_KEY)!);
		expect(afterMig["example.mig"]).toBeUndefined();
		expect(afterMig["example.off"]).toBeUndefined();
		expect(afterMig["example.orphan"]).toBeUndefined();
		expect(afterMig["server-m:example.mig"]).toBe(packageDigest(v1));
		// A brand-new server added after upgrade cannot inherit legacy bare approvals even with matching bytes
		seed([{ package: v1, enabled: true }], "server-new");
		const { host: newServerHost } = await boot(undefined, () => "server-new");
		await flush();
		expect(newServerHost.find("example.mig").state).toBe("disabled");
		expect(JSON.parse(storage.get(APPROVED_PERMS_KEY)!)["server-new:example.mig"]).toBeUndefined();
		// Migrated enabled package can auto-resume on same-permission update
		host.applyStates({ "example.mig": true, "example.off": true, "example.orphan": true });
		host.applyPackages([v2, off, parsePackage(cfg("example.orphan", null, ["status"]))]);
		await flush();
		expect(host.find("example.mig").state).toBe("active");
		// Disabled package and orphan were NOT migrated and stay disabled even on reload
		expect(host.find("example.off").state).toBe("disabled");
		expect(host.needsApproval("example.off")).toBe(true);
		expect(host.find("example.orphan").state).toBe("disabled");
		expect(host.needsApproval("example.orphan")).toBe(true);
		// Reloading does NOT re-run migration for server-m
		const { host: reloaded } = await boot(undefined, () => "server-m");
		reloaded.applyStates({ "example.off": true });
		await flush();
		expect(JSON.parse(storage.get(APPROVED_PERMS_KEY)!)["server-m:example.off"]).toBeUndefined();
		expect(reloaded.find("example.off").state).toBe("disabled");
	});
	test("cross-server isolation: server-b copying exact v1 approved on server-a and reloading still cannot auto-approve v1 or v2", async () => {
		const v1 = parsePackage(cfg("example.iso", null, ["status"]));
		const v2 = parsePackage({ ...v1, manifest: { ...v1.manifest, version: "2.0.0" } });
		storage.set(APPROVALS_KEY, "{}");
		const { host: hostA } = await boot(undefined, () => "server-a");
		hostA.install(v1);
		await hostA.enable("example.iso");
		expect(hostA.find("example.iso").state).toBe("active");
		expect(JSON.parse(storage.get(APPROVED_PERMS_KEY)!)["server-a:example.iso"]).toEqual(["status"]);
		// Server B installs exact same v1, reloads, then pushes v1 and v2 with enabled state -> must NOT auto-approve either
		const { host: hostB1 } = await boot(undefined, () => "server-b");
		hostB1.applyPackages([v1]);
		hostB1.applyStates({ "example.iso": true });
		await flush();
		expect(hostB1.find("example.iso").state).toBe("disabled");
		expect(hostB1.needsApproval("example.iso")).toBe(true);
		const { host: hostB2 } = await boot(undefined, () => "server-b");
		hostB2.applyStates({ "example.iso": true });
		await flush();
		expect(hostB2.find("example.iso").state).toBe("disabled");
		expect(hostB2.needsApproval("example.iso")).toBe(true);
		hostB2.applyPackages([v2]);
		await flush();
		expect(hostB2.find("example.iso").state).toBe("disabled");
		expect(hostB2.needsApproval("example.iso")).toBe(true);
		expect(hostB2.approvalReason("example.iso")).toBe("new");
	});
	test("uninstalling locally or remotely revokes both digest and perms on server-a without affecting server-b", async () => {
		const v1 = parsePackage(cfg("example.rev", null, ["status"]));
		const v2 = parsePackage({ ...v1, manifest: { ...v1.manifest, version: "2.0.0" } });
		storage.set(APPROVALS_KEY, "{}");
		const { host: hostA } = await boot(undefined, () => "server-a");
		hostA.install(v1);
		await hostA.enable("example.rev");
		const { host: hostB } = await boot(undefined, () => "server-b");
		hostB.install(v1);
		await hostB.enable("example.rev");
		// Local remove on server-a revokes both digest and perms on server-a only
		hostA.remove("example.rev", { keepSettings: false });
		expect(JSON.parse(storage.get(APPROVED_PERMS_KEY)!)["server-a:example.rev"]).toBeUndefined();
		expect(JSON.parse(storage.get(APPROVALS_KEY)!)["server-a:example.rev"]).toBeUndefined();
		expect(JSON.parse(storage.get(APPROVED_PERMS_KEY)!)["server-b:example.rev"]).toEqual(["status"]);
		expect(JSON.parse(storage.get(APPROVALS_KEY)!)["server-b:example.rev"]).toBe(packageDigest(v1));
		// Re-pushing exact v1 on server-a now requires fresh approval
		hostA.applyPackages([v1]);
		hostA.applyStates({ "example.rev": true });
		await flush();
		expect(hostA.find("example.rev").state).toBe("disabled");
		expect(hostA.needsApproval("example.rev")).toBe(true);
		// Re-approve on server-a, then remote removal via applyPackages([]) also revokes both digest and perms
		await hostA.enable("example.rev");
		hostA.applyPackages([]);
		expect(JSON.parse(storage.get(APPROVED_PERMS_KEY)!)["server-a:example.rev"]).toBeUndefined();
		expect(JSON.parse(storage.get(APPROVALS_KEY)!)["server-a:example.rev"]).toBeUndefined();
		hostA.applyPackages([v2]);
		hostA.applyStates({ "example.rev": true });
		await flush();
		expect(hostA.find("example.rev").state).toBe("disabled");
		expect(hostA.needsApproval("example.rev")).toBe(true);
	});
	test("storeSource.canResume requires per-device approval and !safeMode, and storeSource.remove revokes approvedPerms", async () => {
		const v1 = parsePackage(cfg("example.idle", null, ["status"]));
		const v2 = parsePackage({ ...v1, manifest: { ...v1.manifest, version: "2.0.0" } });
		storage.set(APPROVALS_KEY, "{}");
		const store = new ServerExtensionStore({
			serverId: "server-idle",
			storage: globalThis.localStorage,
			api: () => null,
			changed: () => {},
		});
		let safe = false;
		const src = storeSource(store, { safeMode: () => safe, trustUpdates: () => false, storage: globalThis.localStorage });
		// Server-synced enabled=true for a never-approved package -> must NOT allow resume
		store.applyPackages([v1]);
		store.applyStates({ "example.idle": true });
		expect(store.find("example.idle").enabled).toBe(true);
		expect(src.canResume(v2)).toBe(false);
		// User explicitly enables on this device -> now approved, canResume is true unless safeMode is on
		await src.enable("example.idle");
		expect(src.canResume(v2)).toBe(true);
		safe = true;
		expect(src.canResume(v2)).toBe(false);
		safe = false;
		// Removing via storeSource awaits store.remove and revokes approvedPerms
		await src.remove("example.idle", { keepSettings: false });
		expect(JSON.parse(storage.get(APPROVED_PERMS_KEY)!)["server-idle:example.idle"]).toBeUndefined();
		// Remote removal on an idle store also revokes per-server approval
		store.install(v1);
		await src.enable("example.idle");
		expect(JSON.parse(storage.get(APPROVED_PERMS_KEY)!)["server-idle:example.idle"]).toEqual(["status"]);
		store.applyPackages([]);
		expect(JSON.parse(storage.get(APPROVED_PERMS_KEY)!)["server-idle:example.idle"]).toBeUndefined();
		expect(JSON.parse(storage.get(APPROVALS_KEY)!)["server-idle:example.idle"]).toBeUndefined();
		// Failed remove rejects and does not silently revoke
		await expect(src.remove("example.missing", { keepSettings: false })).rejects.toThrow();
	});
	test("unsafe prototype keys in stored APPROVED_PERMS_KEY are ignored safely", () => {
		const v1 = parsePackage(cfg("example.proto", null, ["status"]));
		storage.set(APPROVED_PERMS_KEY, '{"__proto__":["status"],"constructor":["status"],"prototype":["status"]}');
		expect(canAutoApproveUpdate(v1, { storage: globalThis.localStorage })).toBe(false);
		expect(({} as Record<string, unknown>)["example.proto"]).toBeUndefined();
		expect(canAutoApproveUpdate({ ...v1, manifest: { ...v1.manifest, id: "__proto__" } }, { storage: globalThis.localStorage })).toBe(false);
	});
	test("a stored list switched on but never approved here does not start at launch", async () => {
		storage.set("pipaya.extensions.approved", "{}");
		seed([{ package: parsePackage(cfg("example.stored", null)), enabled: true }]);
		const { host } = await boot();
		await flush();
		expect(host.find("example.stored").state).toBe("disabled");
	});
	test("upgrading keeps what was already on: the first run approves the enabled packages once", async () => {
		seed([{ package: parsePackage(cfg("example.was-on", null)), enabled: true }, { package: parsePackage(cfg("example.was-off", null)), enabled: false }]);
		const { host } = await boot();
		await flush();
		expect(host.find("example.was-on").state).toBe("active");
		expect(Object.keys(JSON.parse(storage.get("pipaya.extensions.approved")!))).toEqual(["_local:example.was-on"]);
	});
	test("old per-device switches are dropped: the server holds every extension's settings", async () => {
		seed([{ package: parsePackage(cfg("example.one")), settings: { httpOrigin: "https://one.test" } }]);
		storage.set("pipaya.extensions.settings-source", "local");
		storage.set("pipaya.extensions.local-ids", JSON.stringify(["example.one"]));
		await boot();
		await flush();
		expect(storage.has("pipaya.extensions.settings-source")).toBe(false);
		expect(storage.has("pipaya.extensions.local-ids")).toBe(false);
		expect(requests.filter(r => r.method === "PUT").at(-1)).toMatchObject({ path: "/extensions/example.one/settings", body: { settings: { httpOrigin: "https://one.test" } } });
	});
	test("a newer edit made here is not overwritten by an older server value", async () => {
		seed([{ package: parsePackage(cfg()), enabled: false, settings: { httpOrigin: "https://local.test", interval: 11 } }]);
		respond = req => req.path === "/extensions/settings" ? json({ settings: { "example.cfg": { value: { httpOrigin: "https://old.test", interval: 1 }, updatedAt: 1 } } }) : json({ settings: {} });
		const { host } = await boot(() => null); // offline: the edit cannot be uploaded yet
		await host.setSettings("example.cfg", { httpOrigin: "https://new.test", interval: 22 });
		// the server comes back with an older value: ours is newer and still on its way, so it stays
		respond = req => req.path === "/extensions/settings" ? json({ settings: { "example.cfg": { value: { httpOrigin: "https://old.test", interval: 1 }, updatedAt: 1 } } }) : json({ settings: {} });
		await host.onSettingsEvent({ id: "example.cfg", action: "saved", updatedAt: 1, origin: "other-device" });
		expect(host.find("example.cfg").settings).toEqual({ httpOrigin: "https://new.test", interval: 22 });
	});
	test("a newer value from another device is taken, and the local edit is dropped", async () => {
		const { host } = await boot();
		const id = host.install(cfg());
		await host.setSettings(id, { httpOrigin: "https://mine.test", interval: 11 });
		respond = req => req.path === "/extensions/example.cfg/settings" ? json({ value: { httpOrigin: "https://theirs.test", interval: 99 }, updatedAt: Date.now() + 60_000 }) : json({ settings: {} });
		await host.onSettingsEvent({ id, action: "saved", updatedAt: Date.now() + 60_000, origin: "other-device" });
		expect(host.find(id).settings).toEqual({ httpOrigin: "https://theirs.test", interval: 99 });
	});
	test("our own echo is ignored, and so is an extension that keeps its settings here", async () => {
		const { host, adapter } = await boot();
		(adapter as HostAdapter).deviceId = () => "device-a";
		const id = host.install(cfg());
		await host.setSettings(id, { httpOrigin: "https://mine.test", interval: 11 });
		requests.length = 0;
		await host.onSettingsEvent({ id, action: "saved", updatedAt: Date.now(), origin: "device-a" });
		await host.onSettingsEvent({ id, action: "saved", updatedAt: Date.now(), origin: "device-b" });
		// the first is our own write (the adapter reports "device-a"), the second is someone else's and is fetched
		expect(requests.map(r => r.path)).toEqual(["/extensions/example.cfg/settings"]);
	});
	test("a write the server refuses is resolved by taking the server's value", async () => {
		const { host } = await boot();
		const id = host.install(cfg());
		respond = req => req.method === "PUT" ? json({ value: { httpOrigin: "https://winner.test", interval: 77 }, updatedAt: 5000, applied: false }) : json({ settings: {} });
		await host.setSettings(id, { httpOrigin: "https://loser.test", interval: 11 });
		expect(host.find(id).settings).toEqual({ httpOrigin: "https://winner.test", interval: 77 });
	});
	test("setSettings updates local state immediately and PUTs to the server", async () => {
		const { host } = await boot();
		const id = host.install(cfg());
		requests.length = 0;
		const pending = host.setSettings(id, { httpOrigin: "https://a.test" });
		expect(host.find(id).settings.httpOrigin).toBe("https://a.test"); // before the PUT settles
		await pending;
		expect(requests.filter(r => r.method === "PUT").at(-1)).toMatchObject({ path: "/extensions/example.cfg/settings", body: { settings: { httpOrigin: "https://a.test", interval: 30 } } });
		expect(host.syncNotice).toBe("");
	});
	test("a failed PUT shows a non-blocking notice, keeps the local value, and is retried on the next save", async () => {
		const { host } = await boot();
		const id = host.install(cfg());
		await flush();
		respond = () => { throw new TypeError("offline"); };
		await host.setSettings(id, { httpOrigin: "https://a.test" });
		expect(host.syncNotice).toBe("서버에 저장하지 못해 이 브라우저에만 저장됨");
		expect(host.find(id).settings.httpOrigin).toBe("https://a.test");
		respond = () => json({ settings: {} });
		requests.length = 0;
		await host.setSettings(id, { httpOrigin: "https://b.test" });
		expect(requests.filter(r => r.method === "PUT").at(-1)!.body.settings.httpOrigin).toBe("https://b.test");
		expect(host.syncNotice).toBe("");
	});
	test("uninstall with deleted settings sends DELETE (best effort, failure ignored)", async () => {
		const { host } = await boot();
		const id = host.install(cfg());
		await flush(); requests.length = 0;
		host.remove(id, { keepSettings: false });
		await flush();
		expect(requests).toEqual([{ method: "DELETE", path: "/extensions/example.cfg", body: undefined, auth: "Bearer tok" }]);
		const second = host.install(cfg("example.two"));
		await flush();
		respond = () => { throw new TypeError("offline"); };
		const rejections: unknown[] = [];
		const onRejection = (e: unknown) => rejections.push(e);
		process.on("unhandledRejection", onRejection);
		expect(() => host.remove(second, { keepSettings: false })).not.toThrow();
		await flush();
		process.off("unhandledRejection", onRejection);
		expect(rejections).toEqual([]);
		expect(host.installed).toEqual([]);
	});
	test("uninstall keeping settings sends no DELETE and keeps a local copy", async () => {
		const { host } = await boot();
		const id = host.install(cfg());
		await host.setSettings(id, { httpOrigin: "https://a.test", interval: 15 });
		await flush(); requests.length = 0;
		host.remove(id, { keepSettings: true });
		await flush();
		expect(requests).toEqual([]);
		expect(host.installed).toEqual([]);
		expect(JSON.parse(storage.get("pipaya.extensions.kept")!)).toEqual({ "example.cfg": { httpOrigin: "https://a.test", interval: 15 } });
	});
	test("deleting settings clears the kept copy, and reinstalling consumes it (configured, offline)", async () => {
		const { host } = await boot(() => null);
		const id = host.install(cfg());
		await host.setSettings(id, { httpOrigin: "https://a.test", interval: 15 });
		host.remove(id, { keepSettings: true });
		expect(storage.has("pipaya.extensions.kept")).toBe(true);
		host.install(cfg());
		expect(host.find(id).settings).toEqual({ httpOrigin: "https://a.test", interval: 15 });
		expect(host.find(id).configured).toBe(true);
		expect(storage.has("pipaya.extensions.kept")).toBe(false); // consumed
		await host.enable(id);
		host.remove(id, { keepSettings: true });
		host.remove(host.install(cfg("example.other")), { keepSettings: true });
		host.install(cfg());
		host.remove(id, { keepSettings: false });
		expect(JSON.parse(storage.get("pipaya.extensions.kept") ?? "{}")["example.cfg"]).toBeUndefined();
	});
	test("reinstall prefers the server copy over the kept copy", async () => {
		respond = req => req.path === "/extensions/settings" ? json({ settings: { "example.cfg": { value: { httpOrigin: "https://server.test", interval: 40 }, updatedAt: 1000 } } }) : json({ settings: {} });
		const { host } = await boot();
		storage.set("pipaya.extensions.kept", JSON.stringify({ "example.cfg": { httpOrigin: "https://kept.test" } }));
		host.install(cfg());
		expect(host.find("example.cfg").settings).toEqual({ httpOrigin: "https://server.test", interval: 40 });
		expect(host.find("example.cfg").configured).toBe(true);
	});
	test("the kept map holds at most 50 ids", async () => {
		const { host } = await boot(() => null);
		for (let i = 0; i < 55; i++) {
			const id = host.install(cfg(`example.k${i}`, null));
			await host.setSettings(id, { n: i });
			host.remove(id, { keepSettings: true });
		}
		const kept = JSON.parse(storage.get("pipaya.extensions.kept")!);
		expect(Object.keys(kept)).toHaveLength(50);
		expect(kept["example.k54"]).toEqual({ n: 54 });
		expect(kept["example.k0"]).toBeUndefined();
	});
	test("without a connection nothing touches the network", async () => {
		seed([{ package: parsePackage(cfg()), enabled: true, settings: { httpOrigin: "https://local.test" } }]);
		const { host } = await boot(() => null);
		await host.setSettings("example.cfg", { httpOrigin: "https://b.test" });
		host.remove("example.cfg", { keepSettings: false });
		await flush();
		expect(requests).toEqual([]);
	});
});

describe("configured gate for new packages with a settings schema", () => {
	test("a new schema package starts unconfigured; enable is refused until settings are saved explicitly", async () => {
		const { host } = await boot(() => null);
		const id = host.install(cfg("example.cfg", [{ key: "interval", type: "number", label: "간격", default: 30 }]));
		expect(host.find(id).configured).toBe(false);
		expect(host.configRequired(id)).toBe(true);
		await expect(host.enable(id)).rejects.toThrow("Save the settings first to turn it on");
		expect(host.find(id).state).toBe("disabled");
		expect(host.find(id).enabled).toBe(false);
		await host.setSettings(id, host.find(id).settings); // confirm the prefilled defaults
		expect(host.find(id).configured).toBe(true);
		expect(JSON.parse(storage.get("pipaya.extensions.v1")!)[0].configured).toBe(true);
		await host.enable(id);
		expect(host.find(id).state).toBe("active");
		host.install(cfg("example.cfg", [{ key: "interval", type: "number", label: "간격", default: 30 }])); // replacing keeps the value
		expect(host.find(id).configured).toBe(true);
	});
	test("replacing an unconfigured entry keeps it unconfigured; packages without a schema are never gated", async () => {
		const { host } = await boot(() => null);
		const id = host.install(cfg("example.cfg", [{ key: "interval", type: "number", label: "간격", default: 30 }]));
		host.install(cfg("example.cfg", [{ key: "interval", type: "number", label: "간격", default: 31 }]));
		expect(host.find(id).configured).toBe(false);
		const plain = host.install(cfg("example.plain", null));
		expect(host.configRequired(plain)).toBe(false);
		await host.enable(plain);
		expect(host.find(plain).state).toBe("active");
	});
	test("entries stored without the field are grandfathered as configured", async () => {
		seed([{ package: parsePackage(cfg()), settings: { httpOrigin: "https://a.test" } }]);
		const { host } = await boot(() => null);
		expect(host.installed[0]!.configured).toBe(true);
		await host.enable("example.cfg");
		expect(host.find("example.cfg").state).toBe("active");
	});
	test("a reinstall finds the settings on the server and counts as configured", async () => {
		respond = req => req.path === "/extensions/settings" ? json({ settings: { "example.cfg": { value: { httpOrigin: "https://server.test" }, updatedAt: 1000 } } }) : json({ settings: {} });
		const { host } = await boot();
		host.install(cfg());
		expect(host.find("example.cfg").configured).toBe(true);
		expect(host.find("example.cfg").settings.httpOrigin).toBe("https://server.test");
	});
	test("boot never starts an unconfigured extension", async () => {
		storage.set("pipaya.extensions.v1", JSON.stringify([{ package: parsePackage(cfg("example.cfg", [{ key: "interval", type: "number", label: "간격", default: 30 }])), enabled: true, settings: {}, configured: false }]));
		const { host } = await boot(() => null);
		expect(host.installed[0]!.state).toBe("disabled");
		expect(host.installed[0]!.enabled).toBe(false);
		expect(host.installed[0]!.error).toBe("Save the settings first to turn it on");
		expect(((globalThis as any).__fakeRuntimes as unknown[]).length).toBe(0);
	});
	test("a server sync that supplies settings marks the entry configured", async () => {
		storage.set("pipaya.extensions.v1", JSON.stringify([{ package: parsePackage(cfg("example.cfg", [{ key: "interval", type: "number", label: "간격", default: 30 }])), enabled: false, settings: {}, configured: false }]));
		respond = req => req.path === "/extensions/settings" ? json({ settings: { "example.cfg": { value: { interval: 12 }, updatedAt: 1000 } } }) : json({ settings: {} });
		const { host } = await boot();
		expect(host.installed[0]!.configured).toBe(true);
	});
});

describe("never auto-disabling other extensions", () => {
	const ids = ["example.a", "example.b", "example.c"];
	test("installing C leaves enabled and active A and B untouched", async () => {
		const { host } = await boot(() => null);
		for (const id of ids.slice(0, 2)) { host.install(cfg(id, null)); await host.enable(id); }
		host.install(cfg(ids[2]!, null));
		for (const id of ids.slice(0, 2)) { expect(host.find(id).enabled).toBe(true); expect(host.find(id).state).toBe("active"); }
		expect(host.find("example.c").enabled).toBe(false);
		const stored = JSON.parse(storage.get("pipaya.extensions.v1")!);
		expect(stored.map((e: any) => e.enabled)).toEqual([true, true, false]);
	});
	test("a marker listing one id disables only that extension; the rest start; safe mode stays off", async () => {
		storage.set("pipaya.extensions.v1", JSON.stringify(ids.map(id => ({ package: parsePackage(cfg(id, null)), enabled: true, settings: {} }))));
		storage.set("pipaya.extensions.booting", JSON.stringify(["example.b"]));
		const { host } = await boot(() => null);
		expect(host.safeMode).toBe(false);
		expect(storage.has("pipaya.extensions.safe")).toBe(false);
		const b = host.find("example.b");
		expect(b.enabled).toBe(false); expect(b.state).toBe("disabled"); expect(b.error).toBe("Turned off because it didn't finish starting");
		expect(host.find("example.a").state).toBe("active");
		expect(host.find("example.c").state).toBe("active");
		expect(JSON.parse(storage.get("pipaya.extensions.v1")!).map((e: any) => e.enabled)).toEqual([true, false, true]);
		expect(storage.get("pipaya.extensions.booting")).toBeUndefined();
	});
	test("the marker holds an id only while its enable() is in flight, and is cleared on success and failure", async () => {
		const { host } = await boot(() => null);
		host.install(cfg("example.a", null));
		let release!: () => void;
		(globalThis as any).__fakeRuntimeStart = () => new Promise<void>(r => { release = r; });
		const pending = host.enable("example.a");
		expect(JSON.parse(storage.get("pipaya.extensions.booting")!)).toEqual(["example.a"]);
		release(); await pending;
		expect(storage.has("pipaya.extensions.booting")).toBe(false); // no 10 second tail
		(globalThis as any).__fakeRuntimeStart = async () => { throw new Error("boom"); };
		await expect(host.enable("example.a")).rejects.toThrow("boom");
		expect(storage.has("pipaya.extensions.booting")).toBe(false);
		delete (globalThis as any).__fakeRuntimeStart;
	});
	test("a start-up settings problem disables only the extension that has it", async () => {
		storage.set("pipaya.extensions.v1", JSON.stringify([
			{ package: parsePackage(cfg("example.bad")), enabled: true, settings: {} },
			{ package: parsePackage(cfg("example.good", null)), enabled: true, settings: {} },
		]));
		const { host } = await boot(() => null);
		expect(host.find("example.bad").enabled).toBe(false);
		expect(host.find("example.bad").error).toContain("Check the required settings");
		expect(host.find("example.good").state).toBe("active");
		expect(host.safeMode).toBe(false);
	});
});

describe("unreadable stored entries are preserved", () => {
	const old = { package: { manifest: { id: "example.old", name: "Old One", version: "1.0.0", sdkVersion: 1, permissions: ["removed-permission"] } }, enabled: true, settings: { token: "keep-me" } };
	const good = { package: parsePackage(cfg("example.good", null)), enabled: false, settings: {} };
	test("init keeps the entry, reports it with best-effort id/name, and save() writes the raw element back untouched", async () => {
		storage.set("pipaya.extensions.v1", JSON.stringify([old, good]));
		const { host } = await boot(() => null);
		expect(host.installed.map(e => e.package.manifest.id)).toEqual(["example.good"]);
		expect(host.unreadable).toHaveLength(1);
		expect(host.unreadable[0]).toMatchObject({ id: "example.old", name: "Old One" });
		expect(host.unreadable[0]!.reason).toBeTruthy();
		expect(host.loadError).toBe("");
		host.install(cfg("example.new", null));
		const stored = JSON.parse(storage.get("pipaya.extensions.v1")!);
		expect(stored).toHaveLength(3);
		expect(stored.at(-1)).toEqual(old); // raw element unchanged, at the end
	});
	test("entries without any id still survive; both kinds count toward the 50 limit", async () => {
		const junk = [1, "x", { package: 5 }];
		storage.set("pipaya.extensions.v1", JSON.stringify([...junk, ...Array.from({ length: 47 }, (_, i) => ({ package: parsePackage(cfg(`example.e${i}`, null)), enabled: false, settings: {} }))]));
		const { host } = await boot(() => null);
		expect(host.unreadable.map(u => u.id)).toEqual([undefined, undefined, undefined]);
		expect(host.installed).toHaveLength(47);
		expect(() => host.install(cfg("example.over", null))).toThrow("At most 50");
		expect(JSON.parse(storage.get("pipaya.extensions.v1") ?? "[]")).toHaveLength(50);
		host.removeUnreadable(0, { keepSettings: true });
		expect(host.install(cfg("example.fits", null))).toBe("example.fits");
		expect(JSON.parse(storage.get("pipaya.extensions.v1")!)).toHaveLength(50);
	});
	test("importing the same id replaces the unreadable entry and takes over its stored settings", async () => {
		storage.set("pipaya.extensions.v1", JSON.stringify([old]));
		const { host } = await boot(() => null);
		host.install(cfg("example.old", null));
		expect(host.unreadable).toEqual([]);
		expect(host.find("example.old").settings).toEqual({ token: "keep-me" });
		expect(host.find("example.old").enabled).toBe(false);
		expect(JSON.parse(storage.get("pipaya.extensions.v1")!)).toHaveLength(1);
	});
	test("removeUnreadable drops it; keepSettings keeps the stored settings locally, delete asks the server", async () => {
		storage.set("pipaya.extensions.v1", JSON.stringify([old, { ...old, package: { manifest: { ...old.package.manifest, id: "example.old2" } } }]));
		const { host } = await boot();
		requests.length = 0;
		host.removeUnreadable(0, { keepSettings: true });
		await flush();
		expect(requests).toEqual([]);
		expect(JSON.parse(storage.get("pipaya.extensions.kept")!)).toEqual({ "example.old": { token: "keep-me" } });
		host.removeUnreadable(0, { keepSettings: false });
		await flush();
		expect(requests.map(r => `${r.method} ${r.path}`)).toEqual(["DELETE /extensions/example.old2"]);
		expect(host.unreadable).toEqual([]);
		expect(JSON.parse(storage.get("pipaya.extensions.v1")!)).toEqual([]);
	});
	test("a corrupt list is backed up once before the first write and not silently replaced", async () => {
		storage.set("pipaya.extensions.v1", "{not json");
		const { host } = await boot(() => null);
		expect(host.loadError).toContain("Couldn't read extension settings");
		expect(storage.get("pipaya.extensions.v1")).toBe("{not json"); // untouched by init
		expect(storage.has("pipaya.extensions.v1.corrupt")).toBe(false);
		host.install(cfg("example.new", null));
		expect(storage.get("pipaya.extensions.v1.corrupt")).toBe("{not json");
		host.install(cfg("example.two", null));
		expect(storage.get("pipaya.extensions.v1.corrupt")).toBe("{not json");
		expect(JSON.parse(storage.get("pipaya.extensions.v1")!)).toHaveLength(2);
	});
});

describe("components", () => {
	test("settings form and navbar follow the compact/a11y requirements", async () => {
		const { compile } = await import("svelte/compiler");
		for (const f of ["extensions/SettingsForm", "extensions/Extensions", "extensions/InstalledDetail", "extensions/UnreadableCard", "extensions/RemoveExtensionConfirm", "extensions/ExtensionRow", "extensions/ExtensionPage", "extensions/ServerDetail", "extensions/NavbarItems", "shell/Header"]) {
			const source = await Bun.file(`src/components/${f}.svelte`).text();
			expect(() => compile(source, { filename: `${f}.svelte`, generate: "client" }), f).not.toThrow();
		}
		const form = await Bun.file("src/components/extensions/SettingsForm.svelte").text();
		for (const needle of ["aria-invalid", "aria-describedby", "고급: JSON 직접 편집", "aria-expanded={advanced}", "aria-controls={advanced ? advancedId : undefined}", "{#if advanced}", "disabled={disabled || !resolved.ok || !!hiddenEdits.length}"]) expect(form).toContain(needle);
		// the page is split into the list and its cards (Extensions, extensions/InstalledDetail, UnreadableCard, RemoveExtensionConfirm, ...): check them together
		const parts = ["extensions/Extensions", "extensions/InstalledDetail", "extensions/UnreadableCard", "extensions/RemoveExtensionConfirm", "extensions/ExtensionRow", "extensions/ServerDetail"];
		const page = (await Promise.all(parts.map((f) => Bun.file(`src/components/${f}.svelte`).text()))).join("\n");
		expect(page).toContain("settingsProblem(id)");
		expect(page).toContain("!!problem");
		for (const needle of ["설정값은 남겨 두고, 같은 확장을 다시 설치하면 이어서 씁니다.", "설정값도 함께 삭제", "읽을 수 없음", "원본 내보내기", "이 버전에서 지원하지 않는 형식입니다", "알 수 없는 확장", "keepSettings"]) expect(page).toContain(needle);
		const confirm = await Bun.file("src/components/ui/ConfirmDialog.svelte").text();
		expect(confirm).toContain('role="alertdialog"');
		expect(page).toContain("확장을 삭제했습니다. 설정값은 유지했습니다.");
		expect(page).toContain("확장과 설정값을 삭제했습니다.");
		const navbar = await Bun.file("src/components/extensions/NavbarItems.svelte").text();
		expect(navbar).toContain("max-width: min(40%, 160px)");
		expect(navbar).toContain("gap: 4px"); // spacing scale 4 / 8 / 12 / 16 / 24 (docs/design-system.md)
	});

	test("extension completions are scoped to the pane and yield to failures", async () => {
		const ext = await Bun.file("src/components/extensions/Extensions.svelte").text();
		expect(ext).toContain('tasks.success = t("{name}을(를) v{version}(으)로 업데이트했습니다."');
		expect(ext).not.toContain('app.toast(t("{name}을(를) v{version}(으)로 업데이트했습니다."');
		expect(ext).toContain("if (needsConsent || failed || !refreshed) tasks.notice = summary;");
		expect(ext).toContain('else if (done && !readProblem) tasks.success = summary;');
		const feedback = ext.match(/<div class="feedback"[\s\S]*?<\/div>/)?.[0] ?? "";
		expect(feedback).toContain("tasks.success && !tasks.result && !tasks.error && !tasks.notice && !readProblem");
		expect(feedback).toContain('<Notice tone="ok">{tasks.success}</Notice>');
		expect(feedback).toContain('<Notice tone="danger" animated>{tasks.error}</Notice>');
		expect(feedback).toContain('<Notice tone="warn" animated>{tasks.notice}</Notice>');
		expect(feedback).not.toContain('size="sm"');
		const extPage = await Bun.file("src/components/extensions/ExtensionPage.svelte").text();
		expect(extPage).toContain('<Notice tone="ok" icon="arrow-up" animated role="status">');
	});
});

describe("language packs carried by an extension", () => {
	const pack = { tag: "ja", name: "日本語", messages: { "설정": "設定" } };
	const jaExt = (id = "lang.ja", locales: unknown = [pack]) => ({ manifest: { id, name: id, version: "1.0.0", sdkVersion: 1, permissions: ["locales"] }, locales });
	const saves = () => requests.filter(r => r.method === "PUT" && r.path.startsWith("/locales/"));

	test("schema: needs the locales permission, rejects built-ins, duplicates, bad tags and empty packs", () => {
		expect(parsePackage(jaExt()).locales).toEqual([pack]);
		expect(() => parsePackage({ ...jaExt(), manifest: { ...jaExt().manifest, permissions: [] } })).toThrow("locales permission");
		for (const bad of [[{ ...pack, tag: "ko" }], [{ ...pack, tag: "EN" }], [{ ...pack, tag: "ja_JP" }], [pack, pack], [{ ...pack, messages: {} }], [{ ...pack, messages: { a: "" } }], [{ ...pack, messages: { a: 1 } }], [{ ...pack, name: "" }], [{ ...pack, extra: 1 }], "ja"]) {
			expect(() => parsePackage(jaExt("lang.bad", bad)), JSON.stringify(bad)).toThrow();
		}
		expect(() => parsePackage(jaExt("lang.none", []))).toThrow(); // nothing to install
	});

	test("enabling adds the language at once and publishes it with the extension as owner", async () => {
		const { host } = await boot();
		host.install(jaExt());
		expect(i18nModule.languages().map(l => l.tag)).not.toContain("ja");
		await host.enable("lang.ja");
		await flush();
		expect(i18nModule.languages().find(l => l.tag === "ja")).toEqual({ tag: "ja", name: "日本語", builtIn: false });
		expect(i18nModule.translate("ja", "설정")).toBe("設定");
		expect(i18nModule.translate("ja", "닫기")).toBe("Close"); // not translated in the pack: English, not Korean
		expect(saves().map(r => [r.path, r.body, r.auth])).toEqual([["/locales/ja", { name: "日本語", messages: { "설정": "設定" }, owner: "lang.ja" }, "Bearer tok"]]);
	});

	test("disabling takes the language away again and a selected one falls back", async () => {
		const { host } = await boot();
		host.install(jaExt());
		await host.enable("lang.ja");
		i18nModule.setLangPref("ja");
		expect(i18nModule.getLang()).toBe("ja");
		host.disable("lang.ja");
		expect(i18nModule.languages().map(l => l.tag)).toEqual(["ko", "en"]);
		expect(i18nModule.getLang()).not.toBe("ja");
		expect(i18nModule.getLangPref()).toBe("ja"); // the choice is kept: it returns with the pack
		await host.enable("lang.ja");
		expect(i18nModule.getLang()).toBe("ja");
		i18nModule.setLangPref("system");
	});

	test("works offline (no connection) and a failed upload does not stop the extension", async () => {
		const offline = await boot(() => null);
		offline.host.install(jaExt("lang.off"));
		await offline.host.enable("lang.off");
		expect(i18nModule.translate("ja", "설정")).toBe("設定");
		expect(saves()).toEqual([]);
		offline.host.disable("lang.off");

		respond = () => new Response("nope", { status: 500 });
		const { host } = await boot();
		host.install(jaExt("lang.fail"));
		await host.enable("lang.fail");
		await flush();
		expect(host.find("lang.fail").state).toBe("active");
		expect(host.logs.some(l => l.owner === "lang.fail" && l.text.includes("ja"))).toBe(true);
		host.disable("lang.fail");
	});

	test("removing the extension unpublishes only its own packs", async () => {
		const { host } = await boot();
		host.install(jaExt());
		await host.enable("lang.ja");
		requests.length = 0;
		host.remove("lang.ja", { keepSettings: true });
		await flush();
		expect(requests.filter(r => r.method === "DELETE" && r.path.startsWith("/locales/")).map(r => r.path)).toEqual(["/locales/ja?owner=lang.ja"]);
		expect(i18nModule.languages().map(l => l.tag)).toEqual(["ko", "en"]);
	});

	test("a server pack is replaced by the extension's own copy while it is enabled", async () => {
		i18nModule.setRemotePacks([{ tag: "ja", name: "server", messages: { "설정": "サーバー" }, updatedAt: 1 }]);
		expect(i18nModule.translate("ja", "설정")).toBe("サーバー");
		const { host } = await boot();
		host.install(jaExt());
		await host.enable("lang.ja");
		expect(i18nModule.translate("ja", "설정")).toBe("設定");
		host.disable("lang.ja");
		expect(i18nModule.translate("ja", "설정")).toBe("サーバー");
		i18nModule.setRemotePacks([]);
	});
});
