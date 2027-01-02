import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { closeSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as photon from "@silvia-odwyer/photon-node";
import { buildApp, type App } from "../src/app.ts";
import type { Config } from "../src/config.ts";
import { imageTool } from "../src/image-generation.ts";
import { sniffImage } from "../src/image-file.ts";
import { previewToFit } from "../src/image-resize-core.ts";
import { stripOversizedToolResultImages, stripToolMessageImages, stripToolResultImages } from "../src/tool-images.ts";
import { MAX_FILE_BYTES } from "../src/uploads.ts";
import { ECHO_MODEL, ECHO_PNG, echoProviderBody, startEchoUpstream, type EchoUpstream } from "./support/openai-upstream.ts";

const IMG = { id: "img-model", name: "Img", contextWindow: 65536, maxTokens: 32768, reasoning: false, vision: true, imageGeneration: true };

function noisePng(w: number, h: number, alpha = 255): Buffer {
	const px = new Uint8Array(w * h * 4);
	let x = 12345;
	for (let i = 0; i < px.length; i += 4) {
		x = (Math.imul(x, 1103515245) + 12345) >>> 0;
		px[i] = x >>> 8; px[i + 1] = x >>> 16; px[i + 2] = x >>> 24;
		px[i + 3] = i === 0 ? alpha : 255;
	}
	const img = new photon.PhotonImage(px, w, h);
	try {
		return Buffer.from(img.get_bytes());
	} finally {
		img.free();
	}
}

describe("stripToolMessageImages", () => {
	test("strips image blocks only from toolResult messages without mutating originals", () => {
		const user = { role: "user", content: [{ type: "text", text: "hi" }, { type: "image", data: "AAA", mimeType: "image/png" }] };
		expect(stripToolMessageImages(user)).toBe(user);

		const textOnlyTool = { role: "toolResult", toolCallId: "1", toolName: "bash", content: [{ type: "text", text: "ok" }] };
		expect(stripToolMessageImages(textOnlyTool)).toBe(textOnlyTool);

		const imgTool = {
			role: "toolResult",
			toolCallId: "2",
			toolName: "generate_image",
			content: [{ type: "text", text: "Saved x.png" }, { type: "image", data: "BBB", mimeType: "image/png" }],
		};
		const stripped = stripToolMessageImages(imgTool);
		expect(stripped).not.toBe(imgTool);
		expect(stripped.content).toEqual([{ type: "text", text: "Saved x.png" }]);
		expect(imgTool.content).toHaveLength(2);

		const res = { content: [{ type: "text", text: "Saved" }, { type: "image", data: "CCC", mimeType: "image/png" }], details: {} };
		expect(stripToolResultImages(res).content).toEqual([{ type: "text", text: "Saved" }]);

		const mixed = {
			content: [
				{ type: "text", text: "Saved" },
				{ type: "image", data: "SMALL", mimeType: "image/png" },
				{ type: "image", data: "X".repeat(100), mimeType: "image/png" },
			],
		};
		expect(stripOversizedToolResultImages(mixed, 20).content).toEqual([
			{ type: "text", text: "Saved" },
			{ type: "image", data: "SMALL", mimeType: "image/png" },
		]);
		expect(mixed.content).toHaveLength(3);
	});
});

describe("previewToFit", () => {
	test("downscales opaque large PNGs to smaller JPEGs and preserves PNG for transparent images", async () => {
		const opaque = noisePng(600, 600, 255);
		expect(opaque.byteLength).toBeGreaterThan(100 * 1024);
		const jpegPreview = await previewToFit(opaque, 300);
		expect(jpegPreview).not.toBeNull();
		expect(jpegPreview!.mimeType).toBe("image/jpeg");
		expect(jpegPreview!.bytes.byteLength).toBeLessThan(opaque.byteLength / 3);

		const transparent = noisePng(600, 600, 0);
		const pngPreview = await previewToFit(transparent, 300);
		expect(pngPreview).not.toBeNull();
		expect(pngPreview!.mimeType).toBe("image/png");
		expect(pngPreview!.bytes.byteLength).toBeLessThan(transparent.byteLength);
	});
});

describe("fast session messages, events and cached file previews", () => {
	let app: App;
	let dir: string;
	let ws: string;
	let upstream: EchoUpstream;

	const call = async (method: any, url: string, payload?: unknown, headers: Record<string, string> = {}) => {
		const r = await app.server.inject({
			method, url,
			headers: { authorization: "Bearer test-token", ...(payload !== undefined ? { "content-type": "application/json" } : {}), ...headers },
			...(payload !== undefined ? { payload: JSON.stringify(payload) } : {}),
		});
		return { status: r.statusCode, headers: r.headers, body: r.rawPayload, json: r.body && String(r.headers["content-type"] ?? "").includes("json") ? r.json() : undefined };
	};
	const idle = async (id: string) => {
		for (let i = 0; i < 300; i++) {
			if (!(await call("GET", `/sessions/${id}/status`)).json.running) return;
			await Bun.sleep(20);
		}
		throw new Error("never idle");
	};

	beforeAll(async () => {
		dir = mkdtempSync(join(tmpdir(), "pipaya-fastload-"));
		ws = join(dir, "ws");
		mkdirSync(ws, { recursive: true });
		upstream = startEchoUpstream();
		const cfg: Config = { host: "0.0.0.0", port: 0, dataDir: dir, dbPath: join(dir, "db.sqlite"), token: "test-token", workspaceRoot: ws, logLevel: "silent" };
		app = await buildApp(cfg, { strictResponses: true, home: dir });
		expect((await call("PUT", "/configuration/providers/up", { ...echoProviderBody(upstream.baseUrl), models: [{ ...ECHO_MODEL, vision: true }, IMG] })).status).toBe(200);
		expect((await call("PUT", "/configuration/defaults", { provider: "up", model: ECHO_MODEL.id })).status).toBe(200);
		expect((await call("PUT", "/image-model", { model: { provider: "up", model: IMG.id } })).status).toBe(200);
	});
	afterAll(async () => {
		await app.close();
		upstream.stop();
		rmSync(dir, { recursive: true, force: true });
	});

	test("generated originals stay byte-exact on disk; inline previews share a call budget", async () => {
		const large = noisePng(1280, 180);
		const oversized = Buffer.from(large);
		oversized.writeUInt32BE(100_000, 16);
		const png = large.toString("base64");
		const output = [oversized.toString("base64"), ECHO_PNG, png, png, png, png].map(data => ({ type: "image" as const, mimeType: "image/png", data }));
		const registry = { models: { generateImages: async () => ({ output, stopReason: "stop" }) } };
		const settings = { resolve: () => ({ ...IMG, provider: "mock", baseUrl: "https://example.org" }) };
		const tool = imageTool(registry as any, settings as any).create(ws);
		const result = await tool.execute("preview", { prompt: "test" });
		const paths = (result.details as { paths: string[] }).paths;
		expect(paths).toHaveLength(output.length);
		const saved = result.content[0]!;
		if (saved.type !== "text") throw new Error("missing paths");
		for (const [i, path] of paths.entries()) {
			expect(path.endsWith(".png")).toBe(true);
			expect(saved.text).toContain(`Saved ${path}`);
			expect(readFileSync(join(ws, path)).toString("base64")).toBe(output[i]!.data);
		}
		expect(saved.text).toContain(`Saved ${paths[0]} (preview omitted)`);
		expect(result.content[1]).toEqual(output[1]);
		const preview = result.content[2]!;
		if (preview.type !== "image") throw new Error("missing preview");
		expect(preview.mimeType).toBe("image/jpeg");
		expect(sniffImage(Buffer.from(preview.data, "base64"))?.width).toBe(1024);
		const total = result.content.reduce((n, c) => n + (c.type === "image" ? c.data.length : 0), 0);
		expect(total).toBeLessThanOrEqual(512 * 1024);
		expect(total + preview.data.length).toBeGreaterThan(512 * 1024);
		expect(saved.text).toContain(`Saved ${paths.at(-1)} (preview omitted)`);
	});

	test("omitToolImages strips toolResult images while keeping user images and default API behavior; persisted events exclude toolResult images", async () => {
		const id = (await call("POST", "/sessions", { cwd: ws })).json.id as string;
		const liveSeen: any[] = [];
		const off = app.bus.subscribe((e) => liveSeen.push(e), id);
		try {
		const post1 = await call("POST", `/sessions/${id}/messages`, {
			text: "user photo",
			images: [{ type: "image", data: ECHO_PNG, mimeType: "image/png" }],
		});
		expect(post1.status).toBe(202);
		await idle(id);
		const post2 = await call("POST", `/sessions/${id}/messages`, {
			text: '!generate_image {"prompt":"hello"}',
		});
		expect(post2.status).toBe(202);
		await idle(id);
	} finally {
		off();
	}

	// Live subscriber still got tool_execution_end with the image for live WorkBox preview.
	const liveEnd = liveSeen.find((e) => e.type === "tool_execution_end");
	expect(liveEnd?.data?.result?.content?.some((c: any) => c.type === "image")).toBe(true);

		// Persisted events (used on SSE reconnect/replay) omit bulky base64 toolResult images.
		const persisted = app.bus.history({ sessionId: id, after: 0, limit: 100 });
		const persistedEnd = persisted.find((e) => e.type === "tool_execution_end");
		expect((persistedEnd?.data as any)?.result?.content?.some((c: any) => c.type === "image")).toBe(false);
		const persistedMsgEnd = persisted.find((e) => e.type === "message_end" && (e.data as any)?.message?.role === "toolResult");
		expect((persistedMsgEnd?.data as any)?.message?.content?.some((c: any) => c.type === "image")).toBe(false);
		const persistedMsgStart = persisted.find((e) => e.type === "message_start" && (e.data as any)?.message?.role === "toolResult");
		expect((persistedMsgStart?.data as any)?.message).toEqual({ role: "toolResult" });
		const persistedTurnEnd = persisted.find((e) => e.type === "turn_end");
		expect((persistedTurnEnd?.data as any)?.toolResults?.some((tr: any) => tr.content?.some((c: any) => c.type === "image"))).toBe(false);
		expect((persistedTurnEnd?.data as any)?.toolResults).toEqual([]);
		expect((persistedTurnEnd?.data as any)?.message).toBeUndefined();

		// Default GET /messages keeps toolResult images for backwards compatibility.
		const full = (await call("GET", `/sessions/${id}/messages`)).json.messages as any[];
		expect(full.find((m) => m.role === "toolResult").message.content.some((c: any) => c.type === "image")).toBe(true);

		// UI client query `omitToolImages=true` strips toolResult images but preserves user-attached images.
		const slimRes = await call("GET", `/sessions/${id}/messages?omitToolImages=true`);
		expect(slimRes.status).toBe(200);
		const slim = slimRes.json.messages as any[];
		expect(slim.find((m) => m.role === "user").message.content.some((c: any) => c.type === "image")).toBe(true);
		expect(slim.find((m) => m.role === "toolResult").message.content.some((c: any) => c.type === "image")).toBe(false);
	});

	test("attached thumbnails share work by content and size, never by a reused message number", async () => {
		const id = (await call("POST", "/sessions", { cwd: ws })).json.id as string;
		const store = app.sessions["store"];
		const image = (raw: Buffer) => ({ role: "user" as const, timestamp: 1, content: [{ type: "image" as const, mimeType: "image/png", data: raw.toString("base64") }] });
		const first = noisePng(640, 320);
		store.appendMessage(id, 0, image(first));
		const path = `/sessions/${id}/messages/0/images/0`;
		const tile = (max: number, etag?: string) => call("GET", `${path}?max=${max}`, undefined, etag ? { "if-none-match": etag } : {});
		const [a, b] = await Promise.all([tile(160), tile(160)]);
		expect(a.status).toBe(200);
		expect(sniffImage(a.body)).toMatchObject({ width: 160, height: 80 });
		expect(b.body.equals(a.body)).toBe(true);
		const etag = String(a.headers.etag);
		expect((await tile(160, etag)).status).toBe(304);
		expect(sniffImage((await tile(320, etag)).body)).toMatchObject({ width: 320, height: 160 });
		expect((await call("GET", path)).body.equals(first)).toBe(true);
		store.replaceMessage(id, 0, image(noisePng(320, 640)));
		expect(sniffImage((await tile(160, etag)).body)).toMatchObject({ width: 80, height: 160 });
		store.deleteLastMessage(id);
		expect((await tile(160, etag)).status).toBe(404);
	});

	test("file route serves ETag/304 and downscaled preview with ?max= while keeping small/svg files unchanged", async () => {
		const id = (await call("POST", "/sessions", { cwd: ws })).json.id as string;
		const big = noisePng(600, 600, 255);
		const small = Buffer.from(ECHO_PNG, "base64");
		const svg = Buffer.from("<svg xmlns='http://www.w3.org/2000/svg' width='10' height='10'></svg>");
		writeFileSync(join(ws, "big.png"), big);
		writeFileSync(join(ws, "small.png"), small);
		writeFileSync(join(ws, "icon.svg"), svg);

		// Original + ETag + 304 + no-cache (always revalidate, never serve stale for max-age)
		const orig = await call("GET", `/sessions/${id}/files?path=big.png`, undefined, { origin: "http://localhost:1420" });
		expect(orig.status).toBe(200);
		expect(orig.body.byteLength).toBe(big.byteLength);
		const origEtag = String(orig.headers.etag);
		expect(origEtag).toBeTruthy();
		expect(String(orig.headers["cache-control"])).toBe("private, no-cache");
		expect(String(orig.headers["access-control-expose-headers"] ?? "").toLowerCase()).toContain("etag");

		const notMod = await call("GET", `/sessions/${id}/files?path=big.png`, undefined, { "if-none-match": origEtag });
		expect(notMod.status).toBe(304);
		expect(String(notMod.headers["cache-control"])).toBe("private, no-cache");

		// Downscaled preview (concurrent requests share work and shrink big.png)
		const [p1, p2] = await Promise.all([
			call("GET", `/sessions/${id}/files?path=big.png&max=300`),
			call("GET", `/sessions/${id}/files?path=big.png&max=300`),
		]);
		expect(p1.status).toBe(200);
		expect(p2.status).toBe(200);
		expect(p1.headers["content-type"]).toBe("image/jpeg");
		expect(p1.body.byteLength).toBeLessThan(big.byteLength / 3);
		expect(p1.headers.etag).not.toBe(origEtag);

		const pNotMod = await call("GET", `/sessions/${id}/files?path=big.png&max=300`, undefined, { "if-none-match": String(p1.headers.etag) });
		expect(pNotMod.status).toBe(304);

		// Small PNG and SVG are returned unmodified even with ?max=
		const smallRes = await call("GET", `/sessions/${id}/files?path=small.png&max=300`);
		expect(smallRes.status).toBe(200);
		expect(smallRes.body.byteLength).toBe(small.byteLength);

		const download = await call("GET", `/sessions/${id}/files?path=big.png&max=300&download=1`);
		expect(download.body.equals(big)).toBe(true);
		expect(download.headers.etag).toBe(origEtag);
		const svgRes = await call("GET", `/sessions/${id}/files?path=icon.svg&max=300`);
		expect(svgRes.status).toBe(200);
		expect(svgRes.headers["content-type"]).toBe("image/svg+xml");
		expect(svgRes.body.byteLength).toBe(svg.byteLength);

		// Large (>4 MB) unshrinkable raw fallback does not blow away existing cached previews
		const hugeRaw = Buffer.alloc(5 * 1024 * 1024, 0xaa);
		writeFileSync(join(ws, "corrupt.png"), hugeRaw);
		const corruptRes = await call("GET", `/sessions/${id}/files?path=corrupt.png&max=300`);
		expect(corruptRes.status).toBe(200);
		expect(corruptRes.body.byteLength).toBe(hugeRaw.byteLength);
		const stillCached = await call("GET", `/sessions/${id}/files?path=big.png&max=300`, undefined, { "if-none-match": String(p1.headers.etag) });
		expect(stillCached.status).toBe(304);

		// Overwriting the file at the same path busts both the ETag and the resized preview cache immediately,
		// even if the replacement preserves the original mtime via atomic rename.
		const origStat = statSync(join(ws, "big.png"));
		const updated = noisePng(600, 600, 128);
		const tmpPath = join(ws, "big.png.tmp");
		writeFileSync(tmpPath, updated);
		utimesSync(tmpPath, origStat.atime, origStat.mtime);
		renameSync(tmpPath, join(ws, "big.png"));

		const origUpdated = await call("GET", `/sessions/${id}/files?path=big.png`, undefined, { "if-none-match": origEtag });
		expect(origUpdated.status).toBe(200);
		expect(origUpdated.headers.etag).not.toBe(origEtag);
		expect(origUpdated.body.equals(updated)).toBe(true);

		const previewUpdated = await call("GET", `/sessions/${id}/files?path=big.png&max=300`, undefined, { "if-none-match": String(p1.headers.etag) });
		expect(previewUpdated.status).toBe(200);
		expect(previewUpdated.headers.etag).not.toBe(p1.headers.etag);
		expect(previewUpdated.headers["content-type"]).toBe("image/png");
		expect(previewUpdated.body.equals(p1.body)).toBe(false);
	});

	test("file route supports Accept-Ranges, 206 Partial Content slices, and 416 for unsatisfiable ranges", async () => {
		const id = (await call("POST", "/sessions", { cwd: ws })).json.id as string;
		const data = Buffer.from("0123456789abcdefghij");
		writeFileSync(join(ws, "clip.bin"), data);

		const full = await call("GET", `/sessions/${id}/files?path=clip.bin`);
		expect(full.status).toBe(200);
		expect(full.headers["accept-ranges"]).toBe("bytes");
		expect(full.body.toString()).toBe("0123456789abcdefghij");

		const mid = await call("GET", `/sessions/${id}/files?path=clip.bin`, undefined, { range: "bytes=4-9" });
		expect(mid.status).toBe(206);
		expect(mid.headers["content-range"]).toBe("bytes 4-9/20");
		expect(mid.headers["content-length"]).toBe("6");
		expect(mid.body.toString()).toBe("456789");

		const tail = await call("GET", `/sessions/${id}/files?path=clip.bin`, undefined, { range: "bytes=-5" });
		expect(tail.status).toBe(206);
		expect(tail.headers["content-range"]).toBe("bytes 15-19/20");
		expect(tail.body.toString()).toBe("fghij");

		const open = await call("GET", `/sessions/${id}/files?path=clip.bin`, undefined, { range: "bytes=17-" });
		expect(open.status).toBe(206);
		expect(open.headers["content-range"]).toBe("bytes 17-19/20");
		expect(open.body.toString()).toBe("hij");

		const oob = await call("GET", `/sessions/${id}/files?path=clip.bin`, undefined, { range: "bytes=100-200" });
		expect(oob.status).toBe(416);
		expect(oob.headers["content-range"]).toBe("bytes */20");
	});

	test("download=1 streams an over-cap file by range while previews stay 413, max never resizes a download, and content-range is CORS-exposed", async () => {
		const id = (await call("POST", "/sessions", { cwd: ws })).json.id as string;
		// A sparse file just over the preview cap: bytes only exist at both ends, so nothing is allocated or read whole.
		const size = MAX_FILE_BYTES + 8192;
		const head = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("oversized-head")]);
		const tail = Buffer.from("oversized-tail-0123456789abcdef");
		const fd = openSync(join(ws, "huge.png"), "w");
		try {
			ftruncateSync(fd, size);
			writeSync(fd, head, 0, head.length, 0);
			writeSync(fd, tail, 0, tail.length, size - tail.length);
		} finally {
			closeSync(fd);
		}

		// Previews keep refusing a file over MAX_FILE_BYTES, and a Range header must not turn a preview into a stream.
		// Every probe of the over-cap file carries a Range so a regression answers with a few bytes, never the whole file.
		for (const query of ["", "&max=300"]) {
			const rangedPreview = await call("GET", `/sessions/${id}/files?path=huge.png${query}`, undefined, { range: "bytes=0-15" });
			expect(rangedPreview.status).toBe(413);
			expect(rangedPreview.json.error.code).toBe("too_large");
			// ...and without the download flag it stays a preview refusal rather than a slice.
			expect(rangedPreview.headers["content-range"]).toBeUndefined();
			expect(rangedPreview.headers["content-disposition"]).toBeUndefined();
		}

		// An authenticated download streams exactly the requested slice, tagged like the original but never like a preview.
		const headRes = await call("GET", `/sessions/${id}/files?path=huge.png&download=1`, undefined, {
			range: `bytes=0-${head.length - 1}`,
			origin: "http://localhost:1420",
		});
		expect(headRes.status).toBe(206);
		expect(headRes.body.equals(head)).toBe(true);
		expect(headRes.headers["content-type"]).toBe("image/png");
		expect(headRes.headers["content-range"]).toBe(`bytes 0-${head.length - 1}/${size}`);
		expect(headRes.headers["content-length"]).toBe(String(head.length));
		expect(headRes.headers["accept-ranges"]).toBe("bytes");
		expect(String(headRes.headers.etag ?? "")).toBeTruthy();
		expect(String(headRes.headers.etag)).not.toContain("-m300");
		expect(String(headRes.headers["content-disposition"] ?? "").toLowerCase().startsWith("attachment")).toBe(true);
		expect(String(headRes.headers["access-control-expose-headers"] ?? "").toLowerCase()).toContain("content-range");

		// `max` cannot take over a download: the same file comes back raw, with the original MIME and length.
		const tailStart = size - tail.length;
		const tailRes = await call("GET", `/sessions/${id}/files?path=huge.png&download=1&max=300`, undefined, { range: `bytes=${tailStart}-` });
		expect(tailRes.status).toBe(206);
		expect(tailRes.body.equals(tail)).toBe(true);
		expect(tailRes.headers["content-type"]).toBe("image/png");
		expect(tailRes.headers["content-range"]).toBe(`bytes ${tailStart}-${size - 1}/${size}`);
		expect(tailRes.headers["content-length"]).toBe(String(tail.length));
		expect(tailRes.headers.etag).toBe(headRes.headers.etag);

		const oobDownload = await call("GET", `/sessions/${id}/files?path=huge.png&download=1`, undefined, { range: `bytes=${size}-${size + 99}` });
		expect(oobDownload.status).toBe(416);
		expect(oobDownload.headers["content-range"]).toBe(`bytes */${size}`);
		expect(oobDownload.headers["accept-ranges"]).toBe("bytes");

		// Downloads are as private as previews: no token, no bytes, whether or not the Range would be satisfiable.
		for (const url of [`/sessions/${id}/files?path=huge.png&download=1`, `/sessions/${id}/files?path=huge.png`]) {
			const anon = await app.server.inject({ method: "GET", url, headers: { range: "bytes=0-15" } });
			expect(anon.statusCode).toBe(401);
		}
		expect((await app.server.inject({ method: "GET", url: `/sessions/${id}/files?path=huge.png&download=1`, headers: { authorization: "Bearer nope" } })).statusCode).toBe(401);
	});
});
