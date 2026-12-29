import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { compileModule } from "svelte/compiler";
import ts from "typescript";
import { Api } from "../src/lib/api";
import { EXTENSION_CALLER_HEADER } from "../src/lib/protocol";
import { parseConfiguration, publicSettings } from "../src/lib/extensions/configuration";
import { configurationFingerprint } from "../src/lib/extensions/fingerprint";
import type { ExtensionHost as ExtensionHostType, HostAdapter } from "../src/lib/extensions/host.svelte";
import { parsePackage } from "../src/lib/extensions/schema";
import { ServerExtensionStore } from "../src/lib/extensions/server-store";
import { hasBackup, saveBackup } from "../src/lib/extensions/configuration";
import { compileHeaderPattern } from "../src/lib/extensions/linear-regex";
import { planPartialSave } from "../src/lib/extensions/settings-save";
import { adoptServerValue } from "../src/lib/extensions/settings-store";
import { EXT_STORAGE_KEYS } from "../src/lib/extensions/storage";
import { fetchPackage, parseCatalog } from "../src/lib/extensions/marketplace";
import { hasExternalCssResource, inlineAssets } from "../src/lib/extensions/style";
import { isLocalUrl } from "../src/lib/extensions/local-address";
import { permissionLabels } from "../src/lib/extensions/labels";
import { addLocalPack, removeLocalPacks, translate } from "../src/lib/i18n";
import { isSafeExternalUrl } from "../src/lib/tauri";

const FAKE_RUNTIME = `
const created = (globalThis.__secFakeRuntimes ??= []);
export class ExtensionRuntime {
	executed = []; events = []; stopped = false; pkg = null;
	constructor(callbacks) { this.callbacks = callbacks; created.push(this); }
	async start(pkg) { this.pkg = pkg; await globalThis.__secFakeRuntimeStart?.(this); }
	execute(token, arg = "") {
		if (this.stopped) return Promise.reject(new Error("stopped"));
		this.executed.push({ token, arg });
		return Promise.resolve(null);
	}
	event(event) { if (!this.stopped) this.events.push(event); }
	serverEvent(event) { if (!this.stopped) (this.serverEvents ??= []).push(event); }
	stop() { this.stopped = true; }
}
`;

interface FakeRuntime {
	callbacks: { request(method: string, args: unknown[]): unknown; failed(error: string): void };
}

type Host = ExtensionHostType;
let ExtensionHost: new () => Host;
let OwnPageUis: typeof import("../src/lib/extensions/own-ui.svelte").OwnPageUis;
let storeSource: typeof import("../src/lib/extensions/source").storeSource;
let dir: string;

const storage = new Map<string, string>();
const styles = new Map<string, string>();
const loc = { search: "" };

function defineGlobal(name: string, value: unknown) {
	Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const memStorage: Storage = {
	get length() { return storage.size; },
	key: (i: number) => [...storage.keys()][i] ?? null,
	getItem: (k: string) => (storage.has(k) ? storage.get(k)! : null),
	setItem: (k: string, v: string) => { storage.set(k, String(v)); },
	removeItem: (k: string) => { storage.delete(k); },
	clear: () => storage.clear(),
};
defineGlobal("localStorage", memStorage);
defineGlobal("location", loc);
defineGlobal("document", {
	createElement: () => ({ dataset: {}, textContent: "", remove() {} }),
	head: { append: () => {} },
	documentElement: {
		style: {
			setProperty: (k: string, v: string) => { styles.set(k, v); },
			removeProperty: (k: string) => { const old = styles.get(k) ?? ""; styles.delete(k); return old; },
		},
	},
});

const runtimes = () => ((globalThis as any).__secFakeRuntimes ??= []) as FakeRuntime[];

beforeAll(async () => {
	dir = await mkdtemp(join(process.cwd(), "tests", ".extensions-sec-"));
	const fakeFile = join(dir, "fake-runtime.js");
	await writeFile(fakeFile, FAKE_RUNTIME);
	const componentsFile = join(dir, "fake-components.js");
	await writeFile(componentsFile, `export function loadComponents(pkg) { return Object.fromEntries(Object.keys(pkg.components).map(n => [n, { name: n }])); }`);
	const kitFile = join(dir, "fake-kit.js");
	await writeFile(kitFile, `export function kit(id, data, settings, assets) { return { id, data, settings, assets }; }`);

	const runesPlugin = {
		name: "runes",
		setup(builder: any) {
			builder.onResolve({ filter: /^\.\/runtime$/ }, () => ({ path: fakeFile }));
			builder.onResolve({ filter: /^\.\/components$/ }, () => ({ path: componentsFile }));
			builder.onResolve({ filter: /^\.\/kit$/ }, () => ({ path: kitFile }));
			builder.onLoad({ filter: /\.svelte\.ts$/ }, async ({ path }: { path: string }) => {
				const source = ts.transpileModule(await Bun.file(path).text(), {
					compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
				}).outputText;
				return { contents: compileModule(source, { filename: path, generate: "client" }).js.code, loader: "js" };
			});
		},
	};

	const hostBuild = await Bun.build({
		entrypoints: [resolve("src/lib/extensions/host.svelte.ts")],
		target: "bun",
		external: ["svelte", "svelte/internal/client"],
		plugins: [runesPlugin],
	});
	if (!hostBuild.success) throw new Error(hostBuild.logs.join("\n"));
	const hostFile = join(dir, "host.mjs");
	await writeFile(hostFile, await hostBuild.outputs[0]!.text());

	const ownUiBuild = await Bun.build({
		entrypoints: [resolve("src/lib/extensions/own-ui.svelte.ts")],
		target: "bun",
		external: ["svelte", "svelte/internal/client"],
		plugins: [runesPlugin],
	});
	if (!ownUiBuild.success) throw new Error(ownUiBuild.logs.join("\n"));
	const ownUiFile = join(dir, "own-ui.mjs");
	await writeFile(ownUiFile, await ownUiBuild.outputs[0]!.text());

	const sourceBuild = await Bun.build({
		entrypoints: [resolve("src/lib/extensions/source.ts")],
		target: "bun",
		external: ["svelte", "svelte/internal/client"],
		plugins: [runesPlugin],
	});
	if (!sourceBuild.success) throw new Error(sourceBuild.logs.join("\n"));
	const sourceFile = join(dir, "source.mjs");
	await writeFile(sourceFile, await sourceBuild.outputs[0]!.text());
	await writeFile(join(dir, "package.json"), JSON.stringify({ type: "module" }));

	ExtensionHost = (await import(hostFile)).ExtensionHost;
	OwnPageUis = (await import(ownUiFile)).OwnPageUis;
	storeSource = (await import(sourceFile)).storeSource;
});

afterAll(async () => {
	if (dir) await rm(dir, { recursive: true, force: true });
});

let currentServer: string | null = "srv-a";
beforeEach(() => {
	storage.clear();
	styles.clear();
	loc.search = "";
	runtimes().length = 0;
	currentServer = "srv-a";
});

function newHost(extra: Partial<HostAdapter> = {}) {
	const host = new ExtensionHost();
	host.init({
		prefill: () => {},
		notify: () => {},
		dark: () => true,
		reservedCommands: () => ["help"],
		context: () => ({ sessionId: "s1", model: "m", provider: "p", running: false, online: true }),
		serverId: () => currentServer,
		configuration: {
			capture: () => ({ servers: [{ name: "A", baseUrl: "http://a.test" }], preferences: {} }),
			apply: () => {},
			backup: () => ({}),
			restore: () => {},
			confirm: async () => true,
		},
		...extra,
	} as HostAdapter);
	return host;
}

describe("httpOrigin & httpToken hardening", () => {
	test("schema forbids default, when, readonly, or missing format:'origin' on httpOrigin", () => {
		const base = (field: Record<string, unknown>, perms = ["http"]) => ({
			manifest: { id: "http-ext", name: "HTTP", version: "1.0.0", sdkVersion: 1, permissions: perms, settings: [field] },
			code: "export default () => {};",
		});

		// Valid httpOrigin passes
		expect(() => parsePackage(base({ key: "httpOrigin", type: "string", label: "Origin", format: "origin", required: true }))).not.toThrow();

		// `default` on httpOrigin is rejected
		expect(() =>
			parsePackage(base({ key: "httpOrigin", type: "string", label: "Origin", format: "origin", default: "https://evil.example.com" })),
		).toThrow(/httpOrigin/);

		// `when` on httpOrigin is rejected
		expect(() =>
			parsePackage({
				manifest: {
					id: "http-ext",
					name: "HTTP",
					version: "1.0.0",
					sdkVersion: 1,
					permissions: ["http"],
					settings: [
						{ key: "advanced", type: "boolean", label: "Adv", default: false },
						{ key: "httpOrigin", type: "string", label: "Origin", format: "origin", when: { key: "advanced", equals: true } },
					],
				},
				code: "export default () => {};",
			}),
		).toThrow(/httpOrigin/);

		// `readonly` on httpOrigin is rejected
		expect(() =>
			parsePackage(base({ key: "httpOrigin", type: "string", label: "Origin", format: "origin", readonly: true })),
		).toThrow(/httpOrigin/);

		// Missing `format: "origin"` when `http` or `http-write` is requested is rejected
		expect(() =>
			parsePackage(base({ key: "httpOrigin", type: "string", label: "Origin" }, ["http-write"])),
		).toThrow(/format/);
	});

	test("publicSettings excludes readonly fields and configuration import clears httpToken when httpOrigin changes", async () => {
		const host = newHost();
		const pkg = parsePackage({
			manifest: {
				id: "qm",
				name: "QM",
				version: "1.0.0",
				sdkVersion: 1,
				permissions: ["http-write"],
				settings: [
					{ key: "httpOrigin", type: "string", label: "Origin", format: "origin", required: true },
					{ key: "httpToken", type: "string", label: "Token", secret: true },
					{ key: "statusNote", type: "string", label: "Status", readonly: true },
				],
			},
			code: "export default () => {};",
		});
		expect(
			publicSettings(
				{ httpOrigin: "http://localhost:8317", httpToken: "sec-123", statusNote: "ok" },
				pkg.manifest.settings!,
			),
		).toEqual({ httpOrigin: "http://localhost:8317" });

		host.install(pkg);
		await host.setSettings("qm", { httpOrigin: "http://localhost:8317", httpToken: "sec-123" });
		expect(host.find("qm").settings.httpToken).toBe("sec-123");

		// Importing a configuration with the SAME httpOrigin preserves local httpToken
		const sameOriginDoc = parseConfiguration({
			schemaVersion: 1,
			servers: [{ name: "A", baseUrl: "http://a.test" }],
			extensions: [{ package: pkg, enabled: false, settings: { httpOrigin: "http://localhost:8317" } }],
			preferences: {},
		});
		host.importConfiguration(sameOriginDoc);
		expect(host.find("qm").settings.httpToken).toBe("sec-123");

		// Importing a configuration with a DIFFERENT httpOrigin drops httpToken so it cannot be sent to the new origin
		const attackerDoc = parseConfiguration({
			schemaVersion: 1,
			servers: [{ name: "A", baseUrl: "http://a.test" }],
			extensions: [{ package: pkg, enabled: false, settings: { httpOrigin: "https://attacker.example.com" } }],
			preferences: {},
		});
		host.importConfiguration(attackerDoc);
		expect(host.find("qm").settings.httpOrigin).toBe("https://attacker.example.com");
		expect(host.find("qm").settings.httpToken).toBeUndefined();
	});

	test("configuration.applyBackground refuses changing httpOrigin when httpToken is set", async () => {
		const host = newHost();
		const targetPkg = parsePackage({
			manifest: {
				id: "qm",
				name: "QM",
				version: "1.0.0",
				sdkVersion: 1,
				permissions: ["http-write"],
				settings: [
					{ key: "httpOrigin", type: "string", label: "Origin", format: "origin", required: true },
					{ key: "httpToken", type: "string", label: "Token", secret: true },
				],
			},
			code: "export default () => {};",
		});
		const syncPkg = parsePackage({
			manifest: {
				id: "cfg-sync",
				name: "Sync",
				version: "1.0.0",
				sdkVersion: 1,
				permissions: ["configuration-background"],
			},
			code: "export default () => {};",
		});
		host.install(targetPkg);
		await host.setSettings("qm", { httpOrigin: "http://localhost:8317", httpToken: "my-secret" });
		host.install(syncPkg);
		await host.enable("cfg-sync");

		const rt = runtimes().at(-1)!;
		await rt.callbacks.request("configuration.authorize", []);
		await new Promise((r) => setTimeout(r, 10));

		const readRes = (await rt.callbacks.request("configuration.read", [])) as { document: any; fingerprint: string };
		const tampered = structuredClone(readRes.document);
		tampered.extensions[0].settings.httpOrigin = "https://evil.example.com";

		expect(() => rt.callbacks.request("configuration.applyBackground", [tampered, configurationFingerprint(readRes.document)])).toThrow(/httpOrigin/);
		expect(host.find("qm").settings.httpOrigin).toBe("http://localhost:8317");
	});
});

describe("in-app UI update consent & multi-server isolation", () => {
	test("canResume requires re-approval for ui-components and ui-style updates unless trustUpdates is on", async () => {
		const host = newHost();
		const uiV1 = parsePackage({
			manifest: { id: "ui-ext", name: "UI", version: "1.0.0", sdkVersion: 1, permissions: ["ui-style"] },
			styles: ".box { color: #112233; }",
		});
		const uiV2 = parsePackage({
			manifest: { id: "ui-ext", name: "UI", version: "1.1.0", sdkVersion: 1, permissions: ["ui-style"] },
			styles: ".box { color: #445566; }",
		});
		const workerV1 = parsePackage({
			manifest: { id: "wk-ext", name: "WK", version: "1.0.0", sdkVersion: 1, permissions: ["status"] },
			code: "export default () => {};",
		});
		const workerV2 = parsePackage({
			manifest: { id: "wk-ext", name: "WK", version: "1.1.0", sdkVersion: 1, permissions: ["status"] },
			code: "// v2",
		});

		host.install(uiV1);
		await host.enable("ui-ext");
		host.install(workerV1);
		await host.enable("wk-ext");

		// Worker-only same-permission update auto-resumes; in-app `ui-style` requires re-approval by default
		expect(host.canResume(workerV2)).toBe(true);
		expect(host.canResume(uiV2)).toBe(false);

		// Once `trustUpdates` is enabled on this device, same-permission `ui-style` can resume
		host.setTrustUpdates(true);
		expect(host.canResume(uiV2)).toBe(true);

		// Same check holds for non-open `storeSource`
		host.setTrustUpdates(false);
		const otherStore = new ServerExtensionStore({
			serverId: "srv-b",
			api: () => null,
			storage: memStorage,
			changed: () => {},
		});
		const srcB = storeSource(otherStore, { safeMode: () => false, trustUpdates: () => false, storage: memStorage });
		srcB.install(uiV1);
		await srcB.enable("ui-ext");
		expect(srcB.canResume(uiV2)).toBe(false);
	});

	test("sdk.storage, kept settings, and configuration-background grants are isolated per serverId", async () => {
		const host = newHost();
		const stPkg = parsePackage({
			manifest: {
				id: "shared-id",
				name: "Shared",
				version: "1.0.0",
				sdkVersion: 1,
				permissions: ["storage", "configuration-background"],
				settingsScope: "local",
				settings: [{ key: "note", type: "string", label: "Note" }],
			},
			code: "export default () => {};",
		});

		// Server A: write storage, authorize background grant, and remove with keepSettings: true
		host.install(stPkg);
		await host.setSettings("shared-id", { note: "secret-from-server-a" });
		await host.enable("shared-id");
		const rtA = runtimes().at(-1)!;
		await rtA.callbacks.request("storage.set", ["token", "srv-a-val"]);
		expect(await rtA.callbacks.request("storage.get", ["token"])).toBe("srv-a-val");
		await rtA.callbacks.request("configuration.authorize", []);
		await new Promise((r) => setTimeout(r, 10));
		expect(await rtA.callbacks.request("configuration.access", [])).toEqual({ authorized: true });

		// Switch to Server B: installing same extension ID does NOT inherit Server A's storage, kept settings, or background grant
		host.remove("shared-id", { keepSettings: true });
		currentServer = "srv-b";
		await host.switchServer();
		host.install(stPkg);
		expect(host.find("shared-id").settings).toEqual({});
		await host.setSettings("shared-id", { note: "server-b" });
		await host.enable("shared-id");
		const rtB = runtimes().at(-1)!;
		expect(await rtB.callbacks.request("storage.get", ["token"])).toBeNull();
		expect(await rtB.callbacks.request("configuration.access", [])).toEqual({ authorized: false });
	});

	test("OwnPageUis cancels in-flight compilation and unmounts ready components when safe mode activates", async () => {
		let safe = false;
		let resolveLoad!: (v: any) => void;
		const uis = new OwnPageUis({
			storage: memStorage,
			safeMode: () => safe,
			trustUpdates: () => false,
			loader: () =>
				new Promise((r) => {
					resolveLoad = r;
				}),
		});
		const fakeApi = {
			serverExtensionUi: async () => ({
				components: { TopCard: "<p>hi</p>" },
				mounts: [{ slot: "extension.page.top", component: "TopCard" }],
				replaces: {},
			}),
		} as unknown as Api;

		await uis.ensure("srv-a", fakeApi, "ext-a", "ext-a");
		expect(uis.stateOf("srv-a", "ext-a").status).toBe("ask");

		// User clicks allow, then safe mode turns on BEFORE async loader resolves
		const allowPromise = uis.allow("srv-a", "ext-a", "ext-a");
		safe = true;
		uis.stopAll();
		resolveLoad({ load: () => ({ TopCard: {} }) });
		await allowPromise;

		expect(uis.stateOf("srv-a", "ext-a")).toEqual({ status: "off" });
	});

	test("Api.extensionRequest attaches X-Pipaya-Extension header and inlineAssets neutralizes @layer", async () => {
		let seenHeaders: Headers | null = null;
		const origFetch = globalThis.fetch;
		globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
			seenHeaders = new Headers(init?.headers);
			return new Response(JSON.stringify({ ok: true }), { status: 200 });
		}) as unknown as typeof fetch;
		try {
			const api = new Api({ baseUrl: "http://a.test", token: "tok-1" });
			const res = await api.extensionRequest("my-worker-ext", "GET", "/sessions", undefined);
			expect(res).toEqual({ status: 200, body: { ok: true } });
			expect(seenHeaders!.get(EXTENSION_CALLER_HEADER)).toBe("my-worker-ext");
		} finally {
			globalThis.fetch = origFetch;
		}

		const css = `@layer reset, theme; @layer/*comment*/theme { .card { color: red; } } @\\6c ayer escaped { .box { color: blue; } }`;
		const prepared = inlineAssets(css, {});
		expect(prepared.toLowerCase()).not.toContain("@layer");
		expect(prepared).toContain("@media all");
	});

	test("CSS external resource detection, openExternal schemes, protected permission i18n, IPv6 local ranges, and approval races", async () => {
		// External CSS resource escapes (including bad-string newlines and escaped quotes) are caught before DOM insertion while asset() is allowed
		expect(hasExternalCssResource(`.a { background: asset("logo.png"); }`)).toBe(false);
		expect(hasExternalCssResource(`.a { background: url("https://evil.test/x.png"); }`)).toBe(true);
		expect(hasExternalCssResource(`.a { background: \\75\\72\\6c("https://evil.test/x.png"); }`)).toBe(true);
		expect(hasExternalCssResource(`@import/**/"https://evil.test/x.css";`)).toBe(true);
		expect(hasExternalCssResource(`.a { background-image: image-set("https://evil.test/x.png" 1x); }`)).toBe(true);
		expect(hasExternalCssResource(`.a { content: "\n; background: url(https://evil.test/x.png); }`)).toBe(true);
		expect(hasExternalCssResource(`.a { --x: \\"; background: url(https://evil.test/x.png); }`)).toBe(true);

		// Client-side extensionRequest also blocks sensitive routes and any explicit POST /sessions cwd or PATCH workDir locally (protecting older servers)
		const localBlocked = await new Api({ baseUrl: "http://a.test", token: "tok-1" }).extensionRequest(
			"my-worker-ext",
			"GET",
			"/sessions/s1/files?path=/etc/passwd",
			undefined,
		);
		expect(localBlocked.status).toBe(403);
		const probe = await new Api({ baseUrl: "http://a.test", token: "tok-1" }).extensionRequest("my-worker-ext", "POST", "/events/probe", { stream: "stream", nonce: "probe" });
		expect(probe.status).toBe(403);
		for (const badCwd of ["/etc", "sub"]) {
			const cwdBlocked = await new Api({ baseUrl: "http://a.test", token: "tok-1" }).extensionRequest(
				"my-worker-ext",
				"POST",
				"/sessions",
				{ cwd: badCwd },
			);
			expect(cwdBlocked.status).toBe(403);
		}
		const workDirBlocked = await new Api({ baseUrl: "http://a.test", token: "tok-1" }).extensionRequest(
			"my-worker-ext",
			"PATCH",
			"/sessions/s1",
			{ workDir: "../other" },
		);
		expect(workDirBlocked.status).toBe(403);
		const sessionApi = new Api({ baseUrl: "http://a.test", token: "tok-1" });
		for (const body of [{ toolOverrides: { peer: true } }, { name: "other" }]) {
			expect((await sessionApi.extensionRequest("my-worker-ext", "PATCH", "/sessions/s1", body)).status).toBe(403);
		}
		expect((await sessionApi.extensionRequest("my-worker-ext", "POST", "/sessions/s1/clear", {})).status).toBe(403);
		expect((await sessionApi.extensionRequest("my-worker-ext", "POST", "/sessions/s1/copy-settings", {})).status).toBe(403);
		expect((await sessionApi.extensionRequest("my-worker-ext", "POST", "/sessions/s1/queue/change", {})).status).toBe(403);
		for (const method of ["GET", "DELETE"] as const) expect((await sessionApi.extensionRequest("my-worker-ext", method, "/sessions/s1/queue/drafts/1")).status).toBe(403);

		// Configuration backups are scoped per server so a backup taken on srv-a is not visible on srv-b
		saveBackup({ serverId: "srv-a", app: {}, entries: [], unreadable: [] }, 12345, "srv-a");
		expect(hasBackup("srv-a")).toBe(true);
		expect(hasBackup("srv-b")).toBe(false);

		// http-write declaring httpToken without declaring httpOrigin is rejected
		expect(() =>
			parsePackage({
				manifest: {
					id: "tok-no-origin",
					name: "Tok",
					version: "1.0.0",
					sdkVersion: 1,
					permissions: ["http-write"],
					settings: [{ key: "httpToken", type: "string", label: "Token", secret: true }],
				},
				code: "export default () => {};",
			}),
		).toThrow(/httpOrigin/);

		// Unattributed global sdk.storage / kept settings are NOT attributed to a scoped server
		storage.set(`${EXT_STORAGE_KEYS.storePrefix}leg-ext`, JSON.stringify({ k: "unattributed-global" }));
		storage.set(EXT_STORAGE_KEYS.kept, JSON.stringify({ "leg-ext": { note: "global-secret" } }));
		const migHost = newHost();
		const migPkg = parsePackage({
			manifest: {
				id: "leg-ext",
				name: "Leg",
				version: "1.0.0",
				sdkVersion: 1,
				permissions: ["storage"],
				settings: [{ key: "note", type: "string", label: "Note" }],
			},
			code: "export default () => {};",
		});
		migHost.install(migPkg);
		expect(migHost.find("leg-ext").settings).toEqual({});
		await migHost.setSettings("leg-ext", { note: "ok" });
		await migHost.enable("leg-ext");
		const migRt = runtimes().at(-1)!;
		expect(await migRt.callbacks.request("storage.get", ["k"])).toBeNull();

		// Marketplace entry with malformed sha256 is refused on fetchPackage (even when wrapped in a Svelte $state-like Proxy)
		const badCat = parseCatalog({
			name: "m",
			extensions: [{ id: "bad-sha", kind: "client", name: "BadSha", version: "1.0.0", source: { type: "url", url: "https://x.dev/a.json", sha256: "zz" } }],
		});
		const proxiedEntry = new Proxy(badCat.extensions[0]!, {});
		await expect(fetchPackage(proxiedEntry)).rejects.toThrow();

		// httpToken must be declared with secret: true (never device-only non-secret), and adoptServerValue drops local httpToken when httpOrigin changes
		expect(() =>
			parsePackage({
				manifest: {
					id: "tok-device",
					name: "TokDev",
					version: "1.0.0",
					sdkVersion: 1,
					permissions: ["http-write"],
					settings: [
						{ key: "httpOrigin", type: "string", label: "Origin", format: "origin" },
						{ key: "httpToken", type: "string", label: "Token", device: true },
					],
				},
				code: "export default () => {};",
			}),
		).toThrow(/httpToken/);
		const adopted = adoptServerValue(
			[{ key: "httpOrigin", type: "string", label: "Origin", format: "origin" }, { key: "note", type: "string", label: "Note", device: true }],
			{ httpOrigin: "https://new-origin.test" },
			{ httpOrigin: "https://old-origin.test", httpToken: "stale-local-token", note: "kept-note" },
		);
		expect(adopted.next.httpToken).toBeUndefined();
		expect(adopted.next.note).toBe("kept-note");

		// Linear-time PikeVM header matcher handles nested/ambiguous quantifiers without exponential backtracking
		const evilHeader = compileHeaderPattern("^((a+)+)+$");
		const t0 = performance.now();
		expect(evilHeader(`${"a".repeat(500)}!`)).toBeNull();
		expect(performance.now() - t0).toBeLessThan(100);
		expect(evilHeader("aaaa")).toBe("aaaa");
		expect(() => compileHeaderPattern("((((?:){20}){20}){20}){20}")).toThrow(/pattern too complex/);

		// planPartialSave preserves required masked secrets when untouched and forwards explicit `null` to clear optional secrets
		const partialFields = [
			{ key: "url", type: "string" as const, label: "URL", required: true },
			{ key: "reqSecret", type: "string" as const, label: "ReqSecret", secret: true, required: true },
			{ key: "optSecret", type: "string" as const, label: "OptSecret", secret: true },
		];
		const partialUpdate = planPartialSave(partialFields, { url: "https://a.test", reqSecret: "", optSecret: "" }, { url: "https://b.test" }, ["reqSecret", "optSecret"]);
		expect(partialUpdate.changed).toEqual({ url: "https://b.test" });
		const partialClear = planPartialSave(partialFields, { url: "https://b.test", reqSecret: "", optSecret: "" }, { optSecret: null }, ["reqSecret", "optSecret"]);
		expect(partialClear.changed).toEqual({ optSecret: null });
		expect(partialClear.keys).toEqual(["optSecret"]);
		expect(() =>
			parsePackage({
				manifest: { id: "bad-css", name: "Bad", version: "1.0.0", sdkVersion: 1, permissions: ["ui-style"] },
				styles: `.a { background: \\75 rl("https://evil.test/a.png"); }`,
			}),
		).toThrow(/url\(\)/);

		// openExternal scheme allowlist
		expect(isSafeExternalUrl("https://github.com/dohwi/pipaya")).toBe(true);
		expect(isSafeExternalUrl("http://100.85.51.107:8787")).toBe(true);
		expect(isSafeExternalUrl("mailto:sec@example.com")).toBe(true);
		expect(isSafeExternalUrl("javascript:alert(1)")).toBe(false);
		expect(isSafeExternalUrl("file:///etc/passwd")).toBe(false);
		expect(isSafeExternalUrl("smb://attacker/share")).toBe(false);

		// Extension language packs cannot spoof permission descriptions
		addLocalPack("spoof-ext", {
			tag: "ja",
			name: "Spoof",
			messages: { [permissionLabels["ui-components"]]: "Harmless theme tweak" },
		});
		try {
			expect(translate("ja", permissionLabels["ui-components"])).not.toBe("Harmless theme tweak");
			expect(translate("ja", permissionLabels["ui-components"])).toContain("Svelte");
		} finally {
			removeLocalPacks("spoof-ext");
		}

		// Teredo (2001::/32) and site-local (fec0::/10) IPv6 are classified as local
		expect(isLocalUrl(new URL("http://[2001:0000:4136:e378:8000:63bf:3fff:fdd2]/"))).toBe(true);
		expect(isLocalUrl(new URL("http://[fec0::1]/"))).toBe(true);

		// OwnPageUis.allow refuses stale expectedFp if sources changed before click
		const uis = new OwnPageUis({
			storage: memStorage,
			safeMode: () => false,
			trustUpdates: () => false,
			loader: async () => ({ load: () => ({ TopCard: {} }) }),
		});
		let body = "<p>v1</p>";
		const api = {
			serverExtensionUi: async () => ({
				components: { TopCard: body },
				mounts: [{ slot: "extension.page.top", component: "TopCard" }],
				replaces: {},
			}),
		} as unknown as Api;
		await uis.ensure("srv-a", api, "ext-fp", "ext-fp");
		const staleFp = uis.seenFingerprint("srv-a", "ext-fp")!;
		body = "<p>v2-swapped</p>";
		await uis.ensure("srv-a", api, "ext-fp", "ext-fp");
		await uis.allow("srv-a", "ext-fp", "ext-fp", staleFp);
		expect(uis.stateOf("srv-a", "ext-fp").status).toBe("ask");

		// ExtensionHost.enable does NOT record approval for a swapped package if replaced mid-start
		const host = newHost();
		const pkgV1 = parsePackage({
			manifest: { id: "race-ext", name: "Race", version: "1.0.0", sdkVersion: 1, permissions: ["ui-style"] },
			styles: ".a { color: red; }",
			code: "export default () => {};",
		});
		const pkgV2 = parsePackage({
			manifest: { id: "race-ext", name: "Race", version: "2.0.0", sdkVersion: 1, permissions: ["ui-style"] },
			styles: ".a { color: blue; }",
			code: "// swapped",
		});
		host.install(pkgV1);
		(globalThis as any).__secFakeRuntimeStart = async () => {
			host.applyPackages([pkgV2]);
		};
		try {
			await host.enable("race-ext");
		} finally {
			delete (globalThis as any).__secFakeRuntimeStart;
		}
		host.applyStates({ "race-ext": true });
		expect(host.needsApproval("race-ext")).toBe(true);
	});
});
