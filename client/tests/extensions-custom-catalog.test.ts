import { afterEach, expect, test } from "bun:test";
import { fetchCustomCatalog, MAX_CATALOG_BYTES } from "../src/lib/extensions/marketplace";

const target = "https://catalog.example/index.json";
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
const load = (url = target) => fetchCustomCatalog(url, new AbortController().signal);
const mock = (fn: (url: string, init?: RequestInit) => Response | Promise<Response>) => {
	globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => fn(String(url), init)) as typeof fetch;
};

const entry = (id: string, homepage: string, extra = {}) => ({
	id, kind: "client", name: id, version: "1.0.0", homepage, description: "Demo", ...extra,
	source: { type: "url", url: `https://catalog.example/${id}.json`, sha256: "a".repeat(64) },
});

test("a custom load only contacts the requested URL and returns display data, never package or companion locators", async () => {
	const seen: string[] = [];
	const ctrl = new AbortController();
	mock((url, init) => {
		seen.push(url);
		expect(init).toEqual({ signal: ctrl.signal, cache: "no-store", mode: "cors", redirect: "error", credentials: "omit", referrerPolicy: "no-referrer" });
		return Response.json({ name: "Demo", extensions: [
			entry("demo", "https://publisher.example/project", { kind: "server", companion: "companion", replacedBy: "companion", deprecated: "retired" }),
			entry("companion", "https://private.local/home"),
			entry("credentials", "https://user:secret@publisher.example/project"),
			entry("query", "https://publisher.example/project?secret=value"),
			entry("fragment", "https://publisher.example/project#auth"),
			entry("script", "javascript:alert(1)"),
		] });
	});
	const result = await fetchCustomCatalog(` ${target} `, ctrl.signal);
	expect(seen).toEqual([target]);
	expect(result.origin).toBe("https://catalog.example");
	expect(result.entries).toHaveLength(6);
	const demo = result.entries.find(({ id }) => id === "demo");
	expect(demo).toEqual({ id: "demo", kind: "server", name: "demo", version: "1.0.0", description: "Demo", descriptions: undefined, homepage: "https://publisher.example/project" });
	expect(result.entries.filter((e) => e.homepage).map((e) => e.id)).toEqual(["demo"]);
});

test("rejects unsafe and private addresses before any request", async () => {
	const seen: string[] = [];
	mock((url) => { seen.push(url); return Response.json({ name: "Unexpected", extensions: [] }); });
	for (const invalid of [
		"", "garbage", "//catalog.example/feed", "https:catalog.example/feed", "http://catalog.example/feed", "https://user:secret@catalog.example/feed",
		"https://@catalog.example/feed", "https://catalog.example/feed?", "https://catalog.example/feed?key=secret", "https://catalog.example/feed#",
		"https://catalog.example/#token", "https://catalog.example\\feed", "https://catalog.example/feed\tJSON", `${target}${"a".repeat(2048)}`,
		"https://127.0.0.1/index.json", "https://2130706433/index.json", "https://[::1]/index.json", "https://[::ffff:127.0.0.1]/index.json",
		"https://[fe80::1]/index.json", "https://router.local/index.json", "https://localhost./index.json", "https://printer/index.json",
		"https://example.ts.net/index.json", "https://192.168.1.1/index.json", "https://100.85.0.1/index.json",
	]) await expect(load(invalid)).rejects.toThrow();
	expect(seen).toEqual([]);
});

test("fails closed without a fallback on CORS/network, redirects, HTTP, invalid JSON or excess bytes", async () => {
	const attempts: ((url: string) => Response)[] = [
		() => { throw Error("sensitive URL details should not be surfaced"); },
		() => Response.redirect("https://other.example/catalog.json"),
		() => Object.defineProperty(Response.json({ name: "Untrusted", extensions: [] }), "redirected", { value: true }),
		() => Object.defineProperty(Response.json({ name: "Untrusted", extensions: [] }), "url", { value: "https://other.example/catalog.json" }),
		() => new Response("missing", { status: 404 }),
		() => new Response("not JSON"),
		() => new Response(new Uint8Array([0xff, 0xfe])),
		() => Response.json({ name: "Invalid" }),
		() => new Response("small", { headers: { "content-length": String(MAX_CATALOG_BYTES + 1) } }),
		() => new Response(new ReadableStream({ start: (c) => { c.enqueue(new Uint8Array(MAX_CATALOG_BYTES + 1)); c.close(); } })),
	];
	for (const response of attempts) {
		const seen: string[] = [];
		mock((url) => { seen.push(url); return response(url); });
		const failure = await load().then(() => null, (cause: unknown) => cause);
		expect(failure).toBeInstanceOf(Error);
		expect(String(failure)).not.toContain("sensitive URL details");
		expect(seen).toEqual([target]);
	}
});
