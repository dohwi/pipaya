import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { compileModule } from "svelte/compiler";
import ts from "typescript";
import type { Api } from "../src/lib/api";
import type * as UpdatesModule from "../src/lib/extension-updates.svelte";
import { DEFAULT_MARKETPLACE_URL, fetchCatalog } from "../src/lib/extensions/marketplace";

let updates: typeof UpdatesModule;
let dir: string;
const realFetch = globalThis.fetch;
const storageDescriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
const storage = new Map<string, string>();
const installStorage = () => {
	Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
		getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value),
	} });
};

beforeAll(async () => {
	await mkdir(resolve("../tmp"), { recursive: true });
	dir = await mkdtemp(resolve("../tmp/market-auto-"));
	const build = await Bun.build({
		entrypoints: [resolve("src/lib/extension-updates.svelte.ts")], target: "bun",
		plugins: [{ name: "runes", setup(builder) {
			builder.onLoad({ filter: /\.svelte\.ts$/ }, async ({ path }) => {
				const source = ts.transpileModule(await Bun.file(path).text(), { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;
				return { contents: compileModule(source, { filename: path, generate: "client" }).js.code, loader: "js" };
			});
		} }],
	});
	const path = join(dir, "updates.mjs");
	await writeFile(path, await build.outputs[0]!.text());
	updates = await import(path);
});
afterEach(() => {
	globalThis.fetch = realFetch;
	if (storageDescriptor) Object.defineProperty(globalThis, "localStorage", storageDescriptor);
	else Reflect.deleteProperty(globalThis, "localStorage");
	storage.clear();
});
afterAll(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

const catalog = () => Response.json({ name: "Official", extensions: [{
	id: "demo", name: "Official Demo", version: "2.0.0", kind: "client", source: { type: "url", url: "https://example.com/pkg.json" },
}] });

test("auto check defaults on; the device remembers an opt-out and the explicit fetch still works", async () => {
	installStorage();
	const { ExtensionUpdates, OFFICIAL_MARKET_AUTO_CHECK_KEY } = updates;
	const current = new ExtensionUpdates();
	expect(current.autoCheck).toBe(true);
	current.setAutoCheck(false);
	expect(storage.get(OFFICIAL_MARKET_AUTO_CHECK_KEY)).toBe("false");
	const reopened = new ExtensionUpdates();
	expect(reopened.autoCheck).toBe(false);
	let serverReads = 0;
	const urls: string[] = [];
	globalThis.fetch = (async (url: RequestInfo | URL) => { urls.push(String(url)); return catalog(); }) as typeof fetch;
	const api = { serverExtensions: async () => { serverReads++; return { extensions: [] }; } } as unknown as Api;
	await reopened.refresh({ server: api }, true);
	expect(serverReads).toBe(0);
	expect(urls).toEqual([]);
	expect((await fetchCatalog(DEFAULT_MARKETPLACE_URL)).name).toBe("Official");
	expect(urls).toEqual([DEFAULT_MARKETPLACE_URL]);
	reopened.setAutoCheck(true);
	current.applyStoredAutoCheck();
	expect(current.autoCheck).toBe(true);
	await current.refresh({ server: api });
	expect(serverReads).toBe(1);
	expect(urls).toEqual([DEFAULT_MARKETPLACE_URL, DEFAULT_MARKETPLACE_URL]);
	expect(current.clientName("demo")).toBe("Official Demo");
	current.setAutoCheck(false);
	expect(current.clientName("demo")).toBeUndefined();
});

test("disabling cancels a pending catalog and discards a late response even after re-enabling", async () => {
	installStorage();
	const current = new updates.ExtensionUpdates();
	let finish!: (res: Response) => void;
	let signal: AbortSignal | null | undefined;
	globalThis.fetch = ((_url: RequestInfo | URL, init?: RequestInit) => {
		signal = init?.signal;
		return new Promise<Response>((resolve) => { finish = resolve; });
	}) as typeof fetch;
	const pending = current.refresh({});
	await Promise.resolve();
	expect(signal?.aborted).toBe(false);
	current.setAutoCheck(false);
	expect(signal?.aborted).toBe(true);
	current.setAutoCheck(true);
	finish(catalog());
	await pending;
	expect(current.clientName("demo")).toBeUndefined();
});

test("a server-list read that started before opt-out cannot trigger an official lookup later", async () => {
	installStorage();
	const current = new updates.ExtensionUpdates();
	let finish!: (r: { extensions: never[] }) => void;
	const api = { serverExtensions: () => new Promise((resolve) => { finish = resolve; }) } as unknown as Api;
	let lookups = 0;
	globalThis.fetch = (async () => { lookups++; return catalog(); }) as typeof fetch;
	const pending = current.refresh({ server: api });
	current.setAutoCheck(false);
	current.setAutoCheck(true);
	finish({ extensions: [] });
	await pending;
	expect(lookups).toBe(0);
});

test("manual catalog refresh still honors the device preview opt-in with automatic checks off", async () => {
	installStorage();
	const current = new updates.ExtensionUpdates();
	current.setAutoCheck(false);
	current.setPreview("client", "demo", true);
	const stable = { id: "demo", name: "Demo", version: "2.0.0", kind: "client", source: { type: "url", url: "https://example.com/demo.json" } };
	const preview = { ...stable, version: "2.1.0-canary.1", source: { ...stable.source, url: "https://example.com/preview.json", sha256: "a".repeat(64) } };
	const urls: string[] = [];
	globalThis.fetch = (async (url: RequestInfo | URL) => {
		urls.push(String(url));
		return Response.json({ name: "Official", extensions: [stable], previews: [preview] });
	}) as typeof fetch;
	await current.refresh({}, true);
	expect(urls).toEqual([]);
	await current.loadCatalog(true);
	expect(current.catalog?.extensions[0]?.source).toMatchObject(preview.source);
	current.setPreview("client", "demo", false);
	expect(current.catalog?.extensions[0]?.source).toMatchObject(stable.source);
	await current.refresh({}, true);
	expect(urls.length).toBe(1);
	expect(urls[0]).toStartWith(`${DEFAULT_MARKETPLACE_URL}?refresh=`);
});


test("turning off background checks keeps the visible official catalog until the last viewer leaves", async () => {
	installStorage();
	const current = new updates.ExtensionUpdates();
	const leave = current.viewCatalog();
	const second = current.viewCatalog();
	let finish!: (res: Response) => void;
	let calls = 0;
	globalThis.fetch = (async () => { calls++; return new Promise<Response>(resolve => { finish = resolve; }); }) as typeof fetch;
	const pending = current.loadCatalog(true);
	current.setAutoCheck(false);
	finish(catalog());
	await pending;
	expect(current.clientName("demo")).toBe("Official Demo");
	current.setAutoCheck(true);
	current.setAutoCheck(false);
	leave();
	expect(current.clientName("demo")).toBe("Official Demo");
	await current.refresh({}, true);
	expect(calls).toBe(1);
	second();
	expect(current.clientName("demo")).toBeUndefined();
});
