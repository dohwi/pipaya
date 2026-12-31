import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp, type App } from "../src/app.ts";
import type { Config } from "../src/config.ts";
import { OMITTED_IMAGE_NOTE } from "../src/image-guard.ts";
import { ECHO_MODEL, ECHO_PNG, echoProviderBody, startEchoUpstream, type EchoUpstream } from "./support/openai-upstream.ts";

// A provider that refuses a request for its size (413) or picture count (400) used to end the run for good: every later
// request carried the same pictures. Old pictures are now left out of the request, oldest first, while history keeps them.
const VISION = { ...ECHO_MODEL, id: "vision-model", vision: true };

/** How many pictures the fixture accepts in one request (Infinity = any), and how it refuses more. */
let maxImages = Infinity;
let refusal: () => Response = () => new Response("Request Entity Too Large", { status: 413 });
/** When set, any chat request it returns true for is refused too (a body too large until compaction). */
let compactedGate: ((body: any) => boolean) | undefined;

let app: App;
let dir: string;
let ws: string;
let upstream: EchoUpstream;
const api = async (method: any, url: string, payload?: unknown) => {
	const r = await app.server.inject({
		method, url,
		headers: { authorization: "Bearer test-token", ...(payload !== undefined ? { "content-type": "application/json" } : {}) },
		...(payload !== undefined ? { payload: JSON.stringify(payload) } : {}),
	});
	return { status: r.statusCode, json: r.body ? r.json() : undefined };
};
const idle = async (id: string) => {
	for (let i = 0; i < 500; i++) { if (!(await api("GET", `/sessions/${id}/status`)).json.running) return; await Bun.sleep(20); }
	throw new Error("never idle");
};
const imagesIn = (body: any) => (body?.messages ?? []).flatMap((m: any) => (Array.isArray(m.content) ? m.content : [])).filter((p: any) => p?.type === "image_url").length;
const textIn = (body: any) => JSON.stringify(body?.messages ?? []);
const image = { type: "image", data: ECHO_PNG, mimeType: "image/png" };
const send = async (id: string, text: string, withImage = true) => {
	expect((await api("POST", `/sessions/${id}/messages`, { text, ...(withImage ? { images: [image] } : {}) })).status).toBe(202);
	await idle(id);
};
const stored = async (id: string) => ((await api("GET", `/sessions/${id}/messages`)).json.messages as Array<{ message: any }>).map((r) => r.message);
const storedImages = (messages: any[]) => messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((c: any) => c?.type === "image").length;

beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), "pipaya-imglimit-"));
	ws = join(dir, "ws");
	mkdirSync(ws, { recursive: true });
	upstream = startEchoUpstream((body) => (imagesIn(body) > maxImages || compactedGate?.(body) ? refusal() : undefined));
	const cfg: Config = { host: "0.0.0.0", port: 0, dataDir: dir, dbPath: join(dir, "db.sqlite"), token: "test-token", workspaceRoot: ws, logLevel: "silent" };
	app = await buildApp(cfg, { strictResponses: true, home: dir });
	expect((await api("PUT", "/configuration/providers/up", { ...echoProviderBody(upstream.baseUrl), models: [VISION] })).status).toBe(200);
	expect((await api("PUT", "/configuration/defaults", { provider: "up", model: VISION.id })).status).toBe(200);
});
afterAll(async () => {
	await app.close();
	upstream.stop();
	rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
	maxImages = Infinity;
	refusal = () => new Response("Request Entity Too Large", { status: 413 });
});

/** Three turns with one picture each, accepted while the provider had no limit. */
async function sessionWithPictures(n = 3): Promise<string> {
	const id = (await api("POST", "/sessions", { cwd: ws })).json.id as string;
	for (let i = 1; i <= n; i++) await send(id, `picture ${i}`);
	return id;
}

test("a 413 leaves the oldest pictures out of the request, keeps the new attachment, and the run succeeds", async () => {
	const id = await sessionWithPictures();
	maxImages = 2;
	const from = upstream.requests.length;
	await send(id, "picture 4");

	const tries = upstream.requests.slice(from).map((r) => r.body);
	expect(tries.map(imagesIn)).toEqual([4, 2]); // refused once, then half of the 3 old pictures (2) left out
	const last = tries[tries.length - 1];
	expect(textIn(last)).toContain(OMITTED_IMAGE_NOTE);
	// The newest message still carries its own picture.
	const lastUser = [...last.messages].reverse().find((m: any) => m.role === "user");
	expect(lastUser.content.some((p: any) => p.type === "image_url")).toBe(true);

	const history = await stored(id);
	expect(storedImages(history)).toBe(4); // nothing deleted from history
	expect(history.some((m) => m.role === "assistant" && m.stopReason === "error")).toBe(false); // the refused reply is gone
	expect(history[history.length - 1]).toMatchObject({ role: "assistant", stopReason: "stop" });
	expect(history.filter((m) => m.role === "assistant")).toHaveLength(4);

	// The next turn does not fail first: the same pictures stay out of the request.
	const next = upstream.requests.length;
	await send(id, "no picture this time", false);
	expect(upstream.requests.slice(next).map((r) => imagesIn(r.body))).toEqual([2]);
});

test("a truncated attachment stays in history but never reaches the provider, even on the next turn", async () => {
	const id = (await api("POST", "/sessions", { cwd: ws })).json.id;
	const from = upstream.requests.length;
	const cut = { ...image, data: image.data.slice(0, -20) };
	expect((await api("POST", `/sessions/${id}/messages`, { text: "these two", images: [cut, image] })).status).toBe(202);
	await idle(id);
	await send(id, "continue", false);
	const requests = upstream.requests.slice(from).map((r) => r.body);
	expect(requests.map(imagesIn)).toEqual([1, 1]);
	for (const request of requests) {
		expect(textIn(request)).toContain(image.data);
		expect(textIn(request)).toContain("truncated");
	}
	expect(storedImages(await stored(id))).toBe(2);
});

test("an upstream image EOF that escaped local checks can recover without losing the new attachment", async () => {
	const id = await sessionWithPictures(1);
	maxImages = 1;
	refusal = () => Response.json({ message: "input_image image_url could not parse image: unexpected end of file", type: "invalid_request_error", param: null, code: null }, { status: 400 });
	const from = upstream.requests.length;
	await send(id, "new picture");
	expect(upstream.requests.slice(from).map((r) => imagesIn(r.body))).toEqual([2, 1]);
	const history = await stored(id);
	expect(history.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
	expect(storedImages(history)).toBe(2);
});

test("an explicit picture-count 400 also recovers, leaving all old pictures out in the second step", async () => {
	const id = await sessionWithPictures();
	maxImages = 1;
	refusal = () => Response.json({ error: { message: "Too many images in request. Max is 1.", type: "invalid_request_error" } }, { status: 400 });
	const from = upstream.requests.length;
	await send(id, "picture 4");
	expect(upstream.requests.slice(from).map((r) => imagesIn(r.body))).toEqual([4, 2, 1]);
	const history = await stored(id);
	expect(history[history.length - 1]).toMatchObject({ role: "assistant", stopReason: "stop" });
	expect(storedImages(history)).toBe(4);
});

test("when leaving pictures out cannot help, the original error stands after a bounded number of tries", async () => {
	const id = await sessionWithPictures(2);
	maxImages = 0; // even the new attachment alone is refused
	refusal = () => Response.json({ error: { message: "Too many images in request. Max is 0.", type: "invalid_request_error" } }, { status: 400 });
	const from = upstream.requests.length;
	await send(id, "picture 3");
	expect(upstream.requests.slice(from).map((r) => imagesIn(r.body))).toEqual([3, 2, 1]); // two steps, then it gives up

	const history = await stored(id);
	expect(history[history.length - 1]).toMatchObject({ role: "assistant", stopReason: "error" });
	expect(history[history.length - 1].errorMessage).toContain("Too many images");
	expect(history.filter((m) => m.role === "assistant" && m.stopReason === "error")).toHaveLength(1);
	expect(storedImages(history)).toBe(3);

	// Leaving them out did not help, so the pictures go back into later requests.
	maxImages = Infinity;
	const next = upstream.requests.length;
	await send(id, "again", false);
	expect(upstream.requests.slice(next).map((r) => imagesIn(r.body))).toEqual([3]);
});

test("with no older picture to leave out, the refusal is not retried", async () => {
	const id = (await api("POST", "/sessions", { cwd: ws })).json.id as string;
	maxImages = 0;
	refusal = () => Response.json({ error: { message: "Too many images in request. Max is 0.", type: "invalid_request_error" } }, { status: 400 });
	const from = upstream.requests.length;
	await send(id, "only my own picture");
	expect(upstream.requests.length - from).toBe(1);
	const history = await stored(id);
	expect(history[history.length - 1]).toMatchObject({ role: "assistant", stopReason: "error" });
});

test("an unrelated 400 is neither retried nor changes the pictures sent", async () => {
	const id = await sessionWithPictures(2);
	maxImages = 0;
	refusal = () => Response.json({ error: { message: "Invalid value for 'temperature'", type: "invalid_request_error" } }, { status: 400 });
	const from = upstream.requests.length;
	await send(id, "picture 3");
	expect(upstream.requests.slice(from).map((r) => imagesIn(r.body))).toEqual([3]);
});

test("a 413 that persists after every old picture is out gets the one overflow compaction", async () => {
	expect((await api("PUT", "/compaction", { auto: true, model: null, thresholdPercent: 95 })).status).toBe(200);
	try {
		const id = await sessionWithPictures(2);
		// The body itself is too large: refused, whatever the pictures, until the transcript was compacted.
		const lastText = (body: any) => JSON.stringify(body?.messages?.at(-1)?.content ?? "");
		compactedGate = (body) => lastText(body).includes("too big") && !textIn(body).includes("was compacted");
		const from = upstream.requests.length;
		await send(id, "too big");
		const turn = upstream.requests.slice(from).map((r) => r.body).filter((b) => lastText(b).includes("too big"));
		expect(turn.slice(0, 3).map(imagesIn)).toEqual([3, 2, 1]); // the picture steps come first (the new attachment stays)
		const events = app.bus.history({ sessionId: id, after: 0, limit: 500 });
		expect(events.filter((e) => e.type === "compaction_finished")).toHaveLength(1);
		expect((events.filter((e) => e.type === "run_finished").at(-1)!.data as any).status).toBe("ok");
		const history = await stored(id);
		expect(history[history.length - 1]).toMatchObject({ role: "assistant", stopReason: "stop" });
	} finally {
		compactedGate = undefined;
		await api("PUT", "/compaction", { auto: false, model: null });
	}
});

test("a picture-count 400 that persists keeps the original error and does not compact", async () => {
	expect((await api("PUT", "/compaction", { auto: true, model: null, thresholdPercent: 95 })).status).toBe(200);
	try {
		const id = await sessionWithPictures(2);
		maxImages = 0;
		refusal = () => Response.json({ error: { message: "Invalid request: number of images exceeds the limit of 20", type: "invalid_request_error" } }, { status: 400 });
		await send(id, "picture 3");
		const types = app.bus.history({ sessionId: id, after: 0, limit: 500 }).map((e) => e.type);
		expect(types).not.toContain("compaction_started");
		const history = await stored(id);
		expect(history[history.length - 1].errorMessage).toContain("number of images exceeds the limit");
	} finally {
		await api("PUT", "/compaction", { auto: false, model: null });
	}
});

test("a different error on the resend ends the turn with it and puts the pictures back for later requests", async () => {
	const id = await sessionWithPictures(2);
	let n = 0;
	const big = () => new Response("Request Entity Too Large", { status: 413 });
	const other = () => Response.json({ error: { message: "Invalid value for 'temperature'", type: "invalid_request_error" } }, { status: 400 });
	refusal = () => (++n === 1 ? big() : other());
	compactedGate = (body) => JSON.stringify(body?.messages?.at(-1)?.content ?? "").includes("picture 3");
	try {
		const from = upstream.requests.length;
		await send(id, "picture 3");
		expect(upstream.requests.slice(from).map((r) => imagesIn(r.body))).toEqual([3, 2]); // one step, then a non-picture error
		const history = await stored(id);
		expect(history[history.length - 1].errorMessage).toContain("temperature");
		expect(history.filter((m) => m.role === "assistant" && m.stopReason === "error")).toHaveLength(1);
	} finally {
		compactedGate = undefined;
	}
	const next = upstream.requests.length;
	await send(id, "again", false);
	expect(upstream.requests.slice(next).map((r) => imagesIn(r.body))).toEqual([3]);
});
