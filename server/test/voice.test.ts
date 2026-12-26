import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isAdminOnlyRoute, isExtensionForbiddenRoute } from "../src/auth-policy.ts";
import { buildApp, type App } from "../src/app.ts";
import type { Config } from "../src/config.ts";
import { SILENCE_WAV, upstreamDetail } from "../src/routes/voice-routes.ts";
import { leavingPost, within } from "./support/leaving-client.ts";
import { VoiceSettings, MAX_AUDIO_BYTES, endpointOf, parseBase, parsePath, usesLanguagesList } from "../src/voice-input.ts";

/** A stand-in transcription server: records what it got and answers what the test asks for. */
interface FakeStt {
	url: string;
	requests: { path: string; authorization: string | null; fields: Record<string, string>; file: { name: string; type: string; size: number } | null }[];
	/** `stall`: never finish the answer, before its headers or in the middle of its body. */
	answer: { status: number; body: string; contentType?: string; stall?: "headers" | "body" };
	/** The caller closed the connection of a stalled answer. */
	hungUp: boolean;
	stop(): void;
}

function startFakeStt(): FakeStt {
	const state: FakeStt = { url: "", requests: [], answer: { status: 200, body: JSON.stringify({ text: "hello there" }) }, hungUp: false, stop() {} };
	const server = Bun.serve({
		port: 0,
		fetch: async (req) => {
			const form = await req.formData().catch(() => null);
			const file = form?.get("file");
			const fields: Record<string, string> = {};
			if (form) for (const [k, v] of form.entries()) if (typeof v === "string") fields[k] = v;
			state.requests.push({
				path: new URL(req.url).pathname,
				authorization: req.headers.get("authorization"),
				fields,
				file: file instanceof File ? { name: file.name, type: file.type, size: file.size } : null,
			});
			const { stall } = state.answer;
			if (stall) {
				const left = new Promise<void>((resolve) => req.signal.addEventListener("abort", () => { state.hungUp = true; resolve(); }));
				if (stall === "headers") await left;
				else return new Response(new ReadableStream({
					start: (c) => c.enqueue(new TextEncoder().encode('{"text":')),
					cancel: () => { state.hungUp = true; },
				}), { headers: { "content-type": "application/json" } });
			}
			return new Response(state.answer.body, { status: state.answer.status, headers: { "content-type": state.answer.contentType ?? "application/json" } });
		},
	});
	state.url = `http://127.0.0.1:${server.port}`;
	state.stop = () => server.stop(true);
	return state;
}

let app: App;
let dir: string;
let stt: FakeStt;
let base = "";
const token = "test-token";
/**
 * A real socket rather than `inject`: the multipart upload is a FormData body, which the inject helper cannot send
 * (the runtime's parser needs a real request stream). JSON routes go the same way, so one path is tested.
 */
const api = async (method: any, url: string, payload?: unknown, auth = true) => {
	const multipart = typeof FormData !== "undefined" && payload instanceof FormData;
	const response = await fetch(`${base}${url}`, {
		method,
		headers: { ...(auth ? { authorization: `Bearer ${token}` } : {}), ...(payload !== undefined && !multipart ? { "content-type": "application/json" } : {}) },
		...(payload === undefined ? {} : { body: multipart ? (payload as FormData) : JSON.stringify(payload) }),
	});
	const text = await response.text();
	return { status: response.status, json: text ? (() => { try { return JSON.parse(text); } catch { return text; } })() : undefined };
};
const settings = (patch: Partial<Record<string, unknown>> = {}) => ({ enabled: true, baseUrl: stt.url, path: "/stt", model: "whisper-1", language: "", ...patch });
/** A WebM header followed by filler: what a browser's recording starts with, so the bytes are recognized. */
const webmOf = (size: number, fill = 0) => { const b = new Uint8Array(Math.max(size, 16)); b.set([0x1a, 0x45, 0xdf, 0xa3]); if (fill) b.fill(fill, 4); return b; };
const multipart = (bytes: Uint8Array, type = "audio/webm", extra: Record<string, string> = {}) => {
	const form = new FormData();
	form.append("file", new File([bytes], "voice.webm", { type }));
	for (const [k, v] of Object.entries(extra)) form.append(k, v);
	return form;
};

beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), "pipaya-voice-"));
	stt = startFakeStt();
	const cfg: Config = { host: "0.0.0.0", port: 0, dataDir: dir, dbPath: join(dir, "db.sqlite"), token, workspaceRoot: join(dir, "ws"), logLevel: "silent" };
	app = await buildApp(cfg, { strictResponses: true });
	await app.server.listen({ host: "127.0.0.1", port: 0 });
	const address = app.server.server.address();
	base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
});
afterAll(async () => {
	await app.close();
	stt.stop();
	rmSync(dir, { recursive: true, force: true });
});

describe("voice settings", () => {
	test("the routes need the token", async () => {
		expect((await api("GET", "/voice", undefined, false)).status).toBe(401);
		expect((await api("PUT", "/voice", { settings: settings() }, false)).status).toBe(401);
		expect((await api("POST", "/voice/test", undefined, false)).status).toBe(401);
	});
	test("starts off and unset, and never returns the key", async () => {
		const { status, json } = await api("GET", "/voice");
		expect(status).toBe(200);
		expect(json.settings).toEqual({
			enabled: false, baseUrl: "", path: "", model: "", language: "", mode: "file",
			realtime: { url: "", model: "gpt-realtime-2.1", transcribeModel: "gpt-live-transcribe", keywords: [], prompt: "" },
		});
		expect(json.hasKey).toBe(false);
		expect(json.endpoint).toBeNull();
		// no test has run: every device reads "untested" from the server, not from its own storage
		expect(json.test).toEqual({ ok: null, at: null, reason: null });
		expect(JSON.stringify(json)).not.toContain(token);
	});
	test("saves the address, path, model and language; a key is stored but only reported as present", async () => {
		const { status, json } = await api("PUT", "/voice", { settings: settings({ language: "ko" }), apiKey: "sk-test-123" });
		expect(status).toBe(200);
		expect(json.settings.baseUrl).toBe(stt.url);
		expect(json.settings.path).toBe("/stt");
		expect(json.hasKey).toBe(true);
		expect(json.endpoint).toBe(`${stt.url}/stt`);
		expect(JSON.stringify(json)).not.toContain("sk-test-123");
		// the default path is stored as empty ("use the default")
		const saved = await api("PUT", "/voice", { settings: settings({ path: "/v1/audio/transcriptions" }) });
		expect(saved.json.settings.path).toBe("");
		expect(saved.json.endpoint).toBe(`${stt.url}/v1/audio/transcriptions`);
	});
	test("refuses a bad address, a path that is not one, and keeps the stored key when none is sent", async () => {
		for (const baseUrl of ["ftp://x", "https://user:pw@x", "https://x/?q=1", "https://x/sub", "not a url"]) {
			expect((await api("PUT", "/voice", { settings: settings({ baseUrl }) })).status).toBe(400);
		}
		for (const path of ["stt", "//x", "/a/../b", "/a b", "https://x/y"]) {
			expect((await api("PUT", "/voice", { settings: settings({ path }) })).status).toBe(400);
		}
		const kept = await api("PUT", "/voice", { settings: settings({ path: "/stt" }) });
		expect(kept.json.hasKey).toBe(true);
		const cleared = await api("PUT", "/voice", { settings: settings({ path: "/stt" }), apiKey: "" });
		expect(cleared.json.hasKey).toBe(false);
		await api("PUT", "/voice", { settings: settings({ path: "/stt" }), apiKey: "sk-test-123" });
	});
	test("a saved setting forgets the old test, so no device keeps showing a microphone that no longer works", async () => {
		stt.answer = { status: 200, body: JSON.stringify({ text: "" }) };
		expect((await api("POST", "/voice/test")).status).toBe(200);
		expect((await api("GET", "/voice")).json.test.ok).toBe(true);
		const saved = await api("PUT", "/voice", { settings: settings({ path: "/stt", model: "whisper-1" }) });
		expect(saved.json.test).toEqual({ ok: null, at: null, reason: null });
	});
});

describe("POST /voice/transcribe", () => {
	test("relays the recording and answers its text", async () => {
		stt.requests.length = 0;
		stt.answer = { status: 200, body: JSON.stringify({ text: " 안녕하세요 " }) };
		await api("PUT", "/voice", { settings: settings({ language: "ko" }) });
		const r = await api("POST", "/voice/transcribe", multipart(webmOf(1200, 7)));
		expect(r.status).toBe(200);
		expect(r.json).toEqual({ text: "안녕하세요" });
		const sent = stt.requests[0]!;
		expect(sent.path).toBe("/stt");
		expect(sent.authorization).toBe("Bearer sk-test-123");
		expect(sent.fields.model).toBe("whisper-1");
		expect(sent.fields.language).toBe("ko"); // the saved hint
		// the fake server re-reads the forwarded upload with the same parser, which labels the WebM container as video
		expect(sent.file).toEqual({ name: "voice.webm", type: "video/webm", size: 1200 });
	});
	test("a language in the request wins; gpt-transcribe sends languages[] instead", async () => {
		stt.requests.length = 0;
		await api("POST", "/voice/transcribe", multipart(webmOf(1200), "audio/webm", { language: "ja" }));
		expect(stt.requests[0]!.fields.language).toBe("ja"); // sent with the recording, not from the settings
		await api("PUT", "/voice", { settings: settings({ model: "gpt-transcribe", language: "ja" }) });
		stt.requests.length = 0;
		await api("POST", "/voice/transcribe", multipart(webmOf(1200)));
		expect(stt.requests[0]!.fields["languages[]"]).toBe("ja");
		expect(stt.requests[0]!.fields.language).toBeUndefined();
		await api("PUT", "/voice", { settings: settings({ path: "/stt" }) });
	});
	test("upstream failures become the client's error kinds", async () => {
		for (const [upstream, status, code] of [[401, 502, "bad_key"], [403, 502, "bad_key"], [404, 502, "not_found"], [413, 413, "too_large"], [429, 429, "rate_limited"], [500, 502, "upstream_error"], [503, 502, "upstream_error"], [504, 504, "timeout"]] as const) {
			stt.answer = { status: upstream, body: JSON.stringify({ error: "nope" }) };
			const r = await api("POST", "/voice/transcribe", multipart(webmOf(1200)));
			expect({ upstream, status: r.status, code: r.json.error.code }).toEqual({ upstream, status, code });
		}
		stt.answer = { status: 200, body: "<html>not json</html>", contentType: "text/html" };
		const bad = await api("POST", "/voice/transcribe", multipart(webmOf(1200)));
		expect(bad.json.error.code).toBe("bad_response");
		stt.answer = { status: 200, body: JSON.stringify({ nope: 1 }) };
		expect((await api("POST", "/voice/transcribe", multipart(webmOf(1200)))).json.error.code).toBe("bad_response");
		stt.answer = { status: 200, body: JSON.stringify({ text: "ok" }) };
	});
	test("the upstream's own reason travels with the error, without the key", async () => {
		// OpenAI and the CLIProxyAPI plugins: {error: {message}}
		stt.answer = { status: 400, body: JSON.stringify({ error: { message: "model must be one of gpt-transcribe", type: "invalid_request_error", code: "model_not_supported" } }) };
		const openai = await api("POST", "/voice/transcribe", multipart(webmOf(1200)));
		expect(openai.json.error).toMatchObject({ code: "upstream_error", detail: "model must be one of gpt-transcribe" });
		// Mistral: {message} or {detail}; an echoed key is blanked out
		stt.answer = { status: 401, body: JSON.stringify({ message: "Unauthorized key sk-test-123" }) };
		expect((await api("POST", "/voice/transcribe", multipart(webmOf(1200)))).json.error).toMatchObject({ code: "bad_key", detail: "Unauthorized key …" });
		stt.answer = { status: 422, body: JSON.stringify({ detail: [{ msg: "bad" }] }) };
		expect((await api("POST", "/voice/transcribe", multipart(webmOf(1200)))).json.error.detail).toBeUndefined();
		stt.answer = { status: 502, body: "<html>bad gateway</html>", contentType: "text/html" };
		expect((await api("POST", "/voice/transcribe", multipart(webmOf(1200)))).json.error.detail).toBeUndefined();
		stt.answer = { status: 200, body: JSON.stringify({ text: "ok" }) };
	});
	test("refuses what is not an audio upload, and an oversized one before it is sent", async () => {
		stt.requests.length = 0;
		expect((await api("POST", "/voice/transcribe", { hi: 1 })).json.error.code).toBe("invalid_request");
		expect((await api("POST", "/voice/transcribe", multipart(new Uint8Array(0)))).status).toBe(400);
		// (the runtime's parser keeps a zero-byte part, so this is the "empty audio" refusal, not a missing file)
		// A part whose type the parser drops is judged by its bytes: random bytes are not a recording container.
		const notAudio = await api("POST", "/voice/transcribe", multipart(new Uint8Array(100).fill(9), "application/octet-stream"));
		expect({ status: notAudio.status, body: notAudio.json }).toEqual({ status: 400, body: { error: { code: "invalid_request", message: "the file is not audio" } } });
		// A real WebM header is accepted even when the parser guessed the type from the file name.
		expect((await api("POST", "/voice/transcribe", multipart(webmOf(1200), "application/octet-stream"))).status).toBe(200);
		stt.requests.length = 0;
		// over the audio cap but under the route's body limit: refused by the size check, before anything is sent
		const tooBig = await api("POST", "/voice/transcribe", multipart(webmOf(MAX_AUDIO_BYTES + 1)));
		expect(tooBig.status).toBe(413);
		expect(tooBig.json.error.code).toBe("too_large");
		expect(stt.requests).toHaveLength(0);
	});
	test("an unset address or key is refused before anything is sent", async () => {
		await api("PUT", "/voice", { settings: { enabled: true, baseUrl: "", path: "", model: "", language: "" }, apiKey: "" });
		const r = await api("POST", "/voice/transcribe", multipart(webmOf(1200)));
		expect(r.json.error.code).toBe("not_configured");
		await api("PUT", "/voice", { settings: settings({ path: "/stt" }), apiKey: "sk-test-123" });
	});
});

describe("POST /voice/test", () => {
	test("sends a short WAV and reports the answer", async () => {
		stt.requests.length = 0;
		stt.answer = { status: 200, body: JSON.stringify({ text: "" }) };
		const r = await api("POST", "/voice/test");
		expect(r.status).toBe(200);
		expect(r.json).toEqual({ text: "", status: 200 });
		expect(stt.requests[0]!.file).toEqual({ name: "test.wav", type: "audio/x-wav", size: SILENCE_WAV.length });
	});
	test("keeps the result on the server, so every device reads the same answer", async () => {
		stt.answer = { status: 200, body: JSON.stringify({ text: "" }) };
		await api("POST", "/voice/test");
		const passed = (await api("GET", "/voice")).json.test;
		expect(passed.ok).toBe(true);
		expect(passed.reason).toBeNull();
		expect(typeof passed.at).toBe("number");
		// a failing test is stored too, with the kind the client explains (a sentence would be in one language only)
		stt.answer = { status: 401, body: JSON.stringify({ error: "bad key" }) };
		await api("POST", "/voice/test");
		expect((await api("GET", "/voice")).json.test).toMatchObject({ ok: false, reason: "bad_key" });
		stt.answer = { status: 200, body: JSON.stringify({ text: "ok" }) };
		await api("POST", "/voice/test");
	});
	test("a wrong key or path is the specific error, not a silent success", async () => {
		stt.answer = { status: 401, body: JSON.stringify({ error: "bad key" }) };
		expect((await api("POST", "/voice/test")).json.error.code).toBe("bad_key");
		stt.answer = { status: 404, body: JSON.stringify({ error: "no route" }) };
		expect((await api("POST", "/voice/test")).json.error.code).toBe("not_found");
		stt.answer = { status: 200, body: JSON.stringify({ text: "ok" }) };
	});
});

describe("a client that leaves before the answer", () => {
	for (const path of ["/voice/transcribe", "/voice/test"]) for (const stall of ["headers", "body"] as const) {
		test(`${path}, waiting for the ${stall}: the upstream call stops and the last test result stays`, async () => {
			const passes = { status: 200, body: JSON.stringify({ text: "" }) };
			stt.answer = passes;
			expect((await api("POST", "/voice/test")).status).toBe(200);
			const before = (await api("GET", "/voice")).json.test;
			expect(before.ok).toBe(true);
			let announced = 0;
			const off = app.bus.subscribe((e) => { if (e.type === "configuration_updated") announced++; });
			Object.assign(stt, { answer: { ...passes, stall }, hungUp: false });
			stt.requests.length = 0;
			try {
				const upload = new Response(multipart(webmOf(2000)));
				const client = await leavingPost(base, path, path === "/voice/test" ? { token }
					: { token, contentType: upload.headers.get("content-type")!, body: new Uint8Array(await upload.arrayBuffer()) });
				expect(await within(3000, () => stt.requests.length === 1)).toBe(true);
				await Bun.sleep(50); // the first half of the body is on its way
				client.leave();
				expect(await within(4000, () => stt.hungUp)).toBe(true);
				await Bun.sleep(50);
				expect((await api("GET", "/voice")).json.test).toEqual(before);
				expect(announced).toBe(0);
			} finally {
				off();
				stt.answer = passes;
			}
		}, 10_000);
	}
});

describe("create-only voice credentials", () => {
	test("reports a pre-pinning credential separately without modifying it", () => {
		const db = new Database(":memory:", { strict: true });
		try {
			db.exec("CREATE TABLE credentials(provider_id TEXT, data TEXT); CREATE TABLE settings(key TEXT, data TEXT)");
			db.query("INSERT INTO settings VALUES ('voice_input', ?)").run(JSON.stringify(settings()));
			const fixture = JSON.stringify({ type: "api_key", key: "fixture-legacy" });
			db.query("INSERT INTO credentials VALUES ('voice_input', ?)").run(fixture);
			expect(new VoiceSettings(db).credentialState("file")).toBe("legacy");
			expect(db.query("SELECT data FROM credentials").get()).toEqual({ data: fixture });
		} finally { db.close(); }
	});
	test("requires an admin, rechecks the exact endpoint and never replaces a slot", async () => {
		const path = "/voice/credential";
		expect(isAdminOnlyRoute("POST", path)).toBe(true);
		expect(isExtensionForbiddenRoute("POST", path)).toBe(true);
		const before = (await api("PUT", "/voice", { settings: settings(), apiKey: "" })).json;
		expect(before.canFillCredential).toBe(true);
		const body = { mode: "file", endpoint: before.endpoint, key: "fixture-key" };
		expect((await api("POST", path, body, false)).status).toBe(401);
		const code = (await api("POST", "/pairing")).json.code;
		const device = (await api("POST", "/pairing/redeem", { code }, false)).json.token;
		const denied = await app.server.inject({ method: "POST", url: path, payload: body, headers: { authorization: `Bearer ${device}` } });
		expect(denied.statusCode).toBe(403);
		expect((await api("POST", path, { ...body, key: " " })).status).toBe(400);
		expect((await api("POST", path, { ...body, endpoint: `${stt.url}/other` })).status).toBe(409);
		const fills = await Promise.all([body, { ...body, key: "fixture-other" }].map(b => api("POST", path, b)));
		expect(fills.map(r => r.status).sort()).toEqual([200, 409]);
		expect(JSON.stringify(fills)).not.toContain("fixture-");
		expect((await api("GET", "/voice")).json).toMatchObject({ settings: before.settings, hasKey: true });
		const report = async () => app.sessions.serverSettings!("voice");
		expect(await report()).toMatchObject({ credential: "configured", connectionChecked: null });
		expect(JSON.stringify(await report())).not.toContain("fixture-");
		const moved = (await api("PUT", "/voice", { settings: settings({ baseUrl: "https://other.example" }) })).json;
		expect(moved.hasKey).toBe(false);
		expect(await report()).toMatchObject({ credential: "unusable" });
		expect((await api("POST", path, { ...body, endpoint: moved.endpoint })).status).toBe(409);
	});
	test("realtime uses its resolved socket including model, independently of file mode", async () => {
		const realtime = { url: "wss://rt.example/socket", model: "live", transcribeModel: "speech", prompt: "", keywords: [] };
		const saved = (await api("PUT", "/voice", { settings: settings({ realtime }), realtimeApiKey: "" })).json;
		const body = { mode: "realtime", endpoint: saved.realtimeEndpoint, key: "fixture-rt" };
		expect((await api("POST", "/voice/credential", { ...body, endpoint: realtime.url })).status).toBe(409);
		expect((await api("POST", "/voice/credential", body)).json).toEqual({ ok: true });
		expect((await api("GET", "/voice")).json).toMatchObject({ hasKey: true, hasRealtimeKey: true });
	});
});

describe("pure helpers", () => {
	test("paths and addresses are read strictly", () => {
		expect(parsePath("")).toBe("/v1/audio/transcriptions");
		expect(parsePath("/v0/management/audio/transcriptions")).toBe("/v0/management/audio/transcriptions");
		expect(parsePath("x")).toBeNull();
		expect(parsePath("/a/../b")).toBeNull();
		expect(parseBase("")).toBe("");
		expect(parseBase("https://api.example.com/")).toBe("https://api.example.com");
		expect(parseBase("https://api.example.com/v1")).toBeNull();
		expect(endpointOf({ baseUrl: "https://api.example.com", path: "" })).toBe("https://api.example.com/v1/audio/transcriptions");
		expect(endpointOf({ baseUrl: "", path: "" })).toBeNull();
	});
	test("the upstream's reason is read from the common error shapes and kept short", () => {
		expect(upstreamDetail(JSON.stringify({ error: "plain" }), "")).toBe("plain");
		expect(upstreamDetail(JSON.stringify({ detail: "Invalid model" }), "")).toBe("Invalid model");
		expect(upstreamDetail(JSON.stringify({ error: { message: "a\nb" } }), "")).toBe("a b");
		expect(upstreamDetail(JSON.stringify({ error: { message: "x".repeat(500) } }), "")!.length).toBe(300);
		expect(upstreamDetail("not json", "")).toBeNull();
		expect(upstreamDetail(JSON.stringify({ ok: 1 }), "")).toBeNull();
	});
	test("only gpt-transcribe takes a language list", () => {
		expect(usesLanguagesList(" GPT-Transcribe ")).toBe(true);
		expect(usesLanguagesList("whisper-1")).toBe(false);
	});
});
