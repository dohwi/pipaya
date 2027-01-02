import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { Api } from "../src/lib/api";

let server: ReturnType<typeof Bun.serve>;
let etag = '"v1"';
let body = "image-v1";
let seenIfNoneMatch: (string | null)[] = [];

beforeAll(() => {
	server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: (req) => {
			const query = new URL(req.url).searchParams;
			if (query.has("snapshot")) return new Response(query.get("snapshot"));
			if (query.has("location")) return new Response(body, { status: query.get("path") === "/home/large" ? 413 : 200, headers: { "x-pipaya-file-path": encodeURIComponent(query.get("path")!) } });
			if (query.get("path") === "denied") return Response.json({ error: { message: "denied" } }, { status: 403 });
			if (req.headers.has("range") && query.get("path") === "dir/a #b") {
				return new Response(req.headers.get("range"), { status: 206 });
			}
			const inm = req.headers.get("if-none-match");
			seenIfNoneMatch.push(inm);
			if (inm && inm === etag) {
				return new Response(null, {
					status: 304,
					headers: { etag, "cache-control": "private, no-cache" },
				});
			}
			return new Response(body, {
				status: 200,
				headers: {
					"content-type": "image/png",
					etag,
					"cache-control": "private, no-cache",
				},
			});
		},
	});
});
afterAll(() => server.stop(true));

describe("Api.fetchFile and fetchFileChecked", () => {
	test("sends cache: no-cache by default, uses If-None-Match + cache: no-store for revalidation, and surfaces new bytes on overwrite", async () => {
		seenIfNoneMatch = [];
		etag = '"v1"';
		body = "image-v1";
		const cacheModes: (RequestCache | undefined)[] = [];
		const origFetch = globalThis.fetch;
		const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(((input: RequestInfo | URL, init?: RequestInit) => {
			cacheModes.push(init?.cache);
			return origFetch(input, init);
		}) as typeof fetch);

		try {
			const api = new Api({ baseUrl: `http://127.0.0.1:${server.port}`, token: "t" });

			// First checked fetch (no ETag -> cache: no-cache)
			const r1 = await api.fetchFileChecked("s1", "out/shot.png", undefined, { max: 1280 });
			expect(r1.status).toBe("ok");
			if (r1.status !== "ok") throw new Error("expected ok");
			expect(r1.etag).toBe('"v1"');
			expect(await r1.blob.text()).toBe("image-v1");

			// Empty/whitespace ifNoneMatch is ignored (falsy edge case)
			const rEmpty = await api.fetchFileChecked("s1", "out/shot.png", undefined, { ifNoneMatch: "   " });
			expect(rEmpty.status).toBe("ok");

			// Revalidate unchanged file -> 304 not_modified with cache: no-store
			const r304 = await api.fetchFileChecked("s1", "out/shot.png", undefined, { max: 1280, ifNoneMatch: r1.etag });
			expect(r304).toEqual({ status: "not_modified", etag: '"v1"' });

			// Overwrite file on server -> same If-None-Match now gets 200 with updated bytes and new ETag
			etag = '"v2"';
			body = "image-v2";
			const r2 = await api.fetchFileChecked("s1", "out/shot.png", undefined, { max: 1280, ifNoneMatch: r1.etag });
			expect(r2.status).toBe("ok");
			if (r2.status !== "ok") throw new Error("expected ok");
			expect(r2.etag).toBe('"v2"');
			expect(await r2.blob.text()).toBe("image-v2");

			// Plain fetchFile also sends cache: no-cache and returns latest bytes
			const blob = await api.fetchFile("s1", "out/shot.png");
			expect(await blob.text()).toBe("image-v2");

			expect(seenIfNoneMatch).toEqual([null, null, '"v1"', '"v1"', null]);
			expect(cacheModes).toEqual(["no-cache", "no-cache", "no-store", "no-store", "no-cache"]);
		} finally {
			fetchSpy.mockRestore();
		}
	});
});

test("message images carry their version independently of preview size", async () => {
	const api = new Api({ baseUrl: `http://127.0.0.1:${server.port}`, token: "t" });
	for (const max of [480, undefined]) {
		const result = await api.fetchFileChecked("s", "same.png", undefined, { snapshot: "4-123", max });
		expect(result.status === "ok" && await result.blob.text()).toBe("4-123");
	}
});

test("optional file locations accept absolute local paths only", async () => {
	const api = new Api({ baseUrl: `http://127.0.0.1:${server.port}`, token: "t" });
	for (const path of ["C:\\설치 파일.cmd", "/home/a #1", "relative", "//host/a", "\\\\host\\file", "file:///etc", "/a\0b"]) {
		const result = await api.fetchFileChecked("s", path, undefined, { location: true });
		expect(result.status === "ok" && result.localPath).toBe(path.startsWith("C:") || path.startsWith("/home") ? path : undefined);
	}
});

test("chat preview probes cover the viewer prefix plus one byte, not a full response from a legacy server", async () => {
	const api = new Api({ baseUrl: `http://127.0.0.1:${server.port}`, token: "t" });
	const { signal } = new AbortController();
	expect(await (await api.fileSample("s", "dir/a #b", signal)).blob?.text()).toBe("bytes=0-1600007");
	expect((await api.fileSample("s", "ignored", signal)).blob).toBeNull();
	expect((await api.fileSample("s", "/home/user/a", signal, false, true)).localPath).toBe("/home/user/a");
	expect(await api.fileSample("s", "/home/large", signal, false, true)).toEqual({ localPath: "/home/large", tooLarge: true, blob: null });
	await expect(api.fileSample("s", "denied", signal)).rejects.toThrow("denied");
});

test("explicit downloads authenticate ranges, preserve names, and reject shifted or incomplete bytes", async () => {
	const api = new Api({ baseUrl: "http://example.invalid", token: "fixture" });
	const signal = new AbortController().signal;
	const start = 4 * 1024 * 1024;
	let range = `bytes ${start}-${start + 1}/${start + 2}`;
	let body = "ok";
	const spy = spyOn(globalThis, "fetch").mockImplementation((async (url: RequestInfo | URL, init?: RequestInit) => {
		const headers = new Headers(init?.headers);
		expect(headers.get("authorization")).toBe("Bearer fixture");
		expect(headers.get("range")).toBe(`bytes=${start}-${start * 2 - 1}`);
		expect(String(url)).toBe("http://example.invalid/sessions/a%2Fb/files?path=a+%23b&download=1");
		return new Response(body, { status: 206, headers: { etag: '"v1"', "content-range": range } });
	}) as typeof fetch);
	const read = () => api.downloadPart("a/b", "a #b", start, signal);
	try {
		expect(await (await read()).blob.text()).toBe("ok");
		body = "o";
		await expect(read()).rejects.toThrow();
		range = "bytes 0-0/1";
		await expect(read()).rejects.toThrow();
	} finally { spy.mockRestore(); }
});
