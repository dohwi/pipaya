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
