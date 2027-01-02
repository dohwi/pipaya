import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { type App, buildApp } from "../src/app.ts";
import { anchoredContextTokens } from "../src/compaction.ts";
import { mediaBytes, mediaCapabilities, mediaNote, type Upload, verifyDestination } from "../src/media-input.ts";
import { SILENCE_WAV } from "../src/routes/voice-routes.ts";
import { saveUploads } from "../src/uploads.ts";
import { VideoBudget } from "../src/media-stream.ts";
import { videoDecoderAvailable } from "../src/video-decoder.ts";
import { ECHO_MODEL, echoProviderBody } from "./support/openai-upstream.ts";
import { ffmpeg, fixture } from "./support/video.ts";

const astra = "gpt-6.3-astra";
const sampleCheck = "Sample check";
const moveCheck = "Move with media";
const limitCheck = "Read until limit";
const model = { provider: "cliproxy", api: "openai-completions", id: astra, baseUrl: "https://example.invalid/v1" };
const wav: Upload = { name: "말소리.WAV", media: "audio", mediaTarget: mediaCapabilities(model).mediaTarget, data: Buffer.from(SILENCE_WAV).toString("base64") };
let dir: string;
let app: App;
const calls: any[] = [];
const paths: string[] = [];
const parts = (body: any) => body.input.filter((x: any) => x.role === "user").flatMap((x: any) => x.content);

function reply(item?: object) {
	const msg = { type: "message", id: "m1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "heard", annotations: [] }] };
	const response = { id: "r1", object: "response", status: "completed", model: astra, output: [item ?? msg], usage: { input_tokens: 9, output_tokens: 2, total_tokens: 11 } };
	const preamble = { ...msg, id: "interim", content: [{ type: "output_text", text: "not the final reply", annotations: [] }] };
	if (item) response.output.unshift(preamble);
	const events = [
		{ type: "response.created", response: { ...response, status: "in_progress", output: [] } },
		...item ? [
			{ type: "response.output_item.added", output_index: 0, item: { ...preamble, status: "in_progress", content: [] } },
			{ type: "response.content_part.added", output_index: 0, item_id: "interim", content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
			{ type: "response.output_text.delta", output_index: 0, item_id: "interim", content_index: 0, delta: "not the final reply" },
			{ type: "response.output_item.done", output_index: 0, item: preamble },
		] : [],
		{ type: "response.output_item.added", output_index: item ? 1 : 0, item: item ?? { ...msg, status: "in_progress", content: [] } },
		...item ? [] : [
			{ type: "response.content_part.added", output_index: 0, item_id: "m1", content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
			{ type: "response.output_text.delta", output_index: 0, item_id: "m1", content_index: 0, delta: "heard" },
		],
		{ type: "response.output_item.done", output_index: item ? 1 : 0, item: item ?? msg },
		{ type: "response.completed", response },
	];
	return new Response(events.map((e, sequence_number) => `data: ${JSON.stringify({ ...e, sequence_number })}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}

const upstream = Bun.serve({
	hostname: "0.0.0.0", port: 0,
	async fetch(request) {
		if (request.method === "GET") return Response.json({ data: [] });
		const body: any = await request.json();
		paths.push(new URL(request.url).pathname);
		calls.push(body);
		if (body.messages) return new Response('data: {"id":"c","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers: { "content-type": "text/event-stream" } });
		if (parts(body).some((x: any) => x.text === moveCheck)) {
			const moves = body.input.filter((i: any) => i.type === "function_call_output").length;
			if (moves >= 2) return reply();
			return reply({ type: "function_call", name: "workdir", id: `fc_move${moves}`, call_id: `move${moves}`, status: "completed",
				arguments: JSON.stringify(moves ? { action: "back" } : { action: "move", path: "other" }) });
		}
		const limit = parts(body).some((x: any) => x.text === limitCheck);
		if (limit || parts(body).some((x: any) => x.text === sampleCheck)) {
			if (body.input.some((i: any) => i.type === "function_call_output" && i.call_id === "ordinary")) return reply();
			const reads = body.input.filter((i: any) => i.type === "video_read_call_output" || i.type === "function_call_output");
			if (limit ? !body.tools.some((t: any) => t.type === "video_read" || t.name === "pipaya_read_video") : reads.length) {
				if (!limit) return reply({ type: "function_call", name: "workdir", id: "fc_move", call_id: "ordinary", status: "completed", arguments: '{"action":"move","path":"other"}' });
				return reply({ type: "function_call", name: "ls", id: "fc_ls", call_id: "ordinary", status: "completed", arguments: '{"path":"."}' });
			}
		}
		const video = parts(body).find((x: any) => x.type === "input_video_reference");
		if (body.tools?.some((t: any) => t.name === "pipaya_read_video")) {
			const n = body.input.filter((x: any) => x.type === "function_call_output").length;
			if (!limit && n >= 2) return reply();
			const id = parts(body).find((x: any) => x.text?.startsWith("Use pipaya_read_video"))?.text.match(/"video_id":"([^"]+)"/)?.[1];
			return reply({ type: "function_call", name: "pipaya_read_video", id: `fc_${n}`, call_id: `call${n}`, status: "completed",
				arguments: JSON.stringify({ video_id: n ? "../../not-an-upload" : id, start_seconds: 0, end_seconds: 1, fps: 2, modalities: ["frames", "audio"] }) });
		}
		if (!video) return reply();
		const answered = body.input.filter((i: any) => i.execution === "client" && i.output).length;
		const base = { id: `v${answered}`, call_id: `call${answered}`, execution: "client", video_id: video.video_id };
		if (!answered || (limit && answered > 1)) return reply({ ...base, type: "video_metadata_call" });
		if (answered === 1) return reply({ ...base, type: "video_read_call", status: "completed", start_seconds: 0, end_seconds: 1, frames: { fps: 2 }, modalities: ["frames", "audio"] });
		if (answered === 2) return reply({ ...base, type: "video_read_call", video_id: "../../not-an-upload", status: "completed", start_seconds: 0, end_seconds: 1, modalities: ["audio"] });
		return reply();
	},
});

async function api(method: "GET" | "PUT" | "POST" | "PATCH", url: string, payload?: object, status = 200) {
	const r = await app.server.inject({ method, url, headers: { authorization: "Bearer test-token", "content-type": "application/json" }, payload: payload && JSON.stringify(payload) });
	expect(r.statusCode).toBe(status);
	return r.json();
}

beforeAll(async () => {
	const root = resolve(import.meta.dir, "../../tmp");
	mkdirSync(root, { recursive: true });
	dir = mkdtempSync(join(root, "media-test-"));
	app = await buildApp({ host: "0.0.0.0", port: 0, dataDir: dir, dbPath: join(dir, "db.sqlite"), token: "test-token", workspaceRoot: dir, logLevel: "silent" }, { strictResponses: true, home: dir, extensionDirs: [] });
	for (const [id, apiName] of [["cliproxy", "openai-completions"], ["direct", "openai-responses"]] as const) {
		await api("PUT", `/configuration/providers/${id}`, { ...echoProviderBody(`http://127.0.0.1:${upstream.port}/v1`), api: apiName, models: [{ ...ECHO_MODEL, id: astra, vision: true }, ECHO_MODEL] });
	}
});
afterAll(async () => { upstream.stop(true); await app.close(); rmSync(dir, { recursive: true, force: true }); });

async function send(provider: string, files: Upload[], text = "Tell me about #file1", workDir?: string) {
	const { id } = await api("POST", "/sessions", { provider, model: astra, cwd: dir }, 201);
	if (workDir) await api("PATCH", `/sessions/${id}`, { workDir });
	calls.length = paths.length = 0;
	const { models } = await api("GET", `/models?provider=${provider}`);
	const mediaTarget = models.find((m: any) => m.id === astra).mediaTarget;
	await api("POST", `/sessions/${id}/messages`, { text, files: files.map(f => f.media ? { ...f, mediaTarget } : f) }, 202);
	await app.sessions.idle();
	const { messages } = await api("GET", `/sessions/${id}/messages`);
	return { id, messages: messages.map((row: any) => row.message) };
}

test("Astra discovery is specific to model and protocol, including pi's native catalogs", async () => {
	for (const provider of ["openai", "openai-codex"]) {
		const m = builtinProviders().find(p => p.id === provider)!.getModels().find(m => m.id === astra)!;
		expect(mediaCapabilities(m).audioInput).toBe(true);
	}
	for (const override of [{ id: "gpt-6.2-astra" }, { id: `${astra}-unrelated` }, { api: "acp" }, { api: "anthropic-messages" }, { provider: "other" }]) {
		expect(mediaCapabilities({ ...model, ...override })).toEqual({});
	}
	const { models } = await api("GET", "/models?provider=cliproxy");
	expect(models.find((m: any) => m.id === astra)).toMatchObject({ audioInput: true, videoInput: videoDecoderAvailable() });
	expect(models.find((m: any) => m.id === ECHO_MODEL.id)).not.toHaveProperty("audioInput");
});

test("a provider change cannot redirect marked media to another capable destination", async () => {
	const { models } = await api("GET", "/models?provider=direct");
	const oldTarget = models.find((m: any) => m.id === astra).mediaTarget;
	expect(oldTarget).toHaveLength(64);
	const { id } = await api("POST", "/sessions", { provider: "cliproxy", model: astra, cwd: dir }, 201);
	const before = calls.length;
	for (const mediaTarget of [undefined, oldTarget]) {
		const result = await api("POST", `/sessions/${id}/messages`, { text: "private", files: [{ ...wav, mediaTarget }] }, 400);
		expect(result.error.message).toContain("destination changed");
	}
	expect(calls).toHaveLength(before);
});

test("rejects a mismatch, changed target or overwritten upload, without interpreting a path from text", async () => {
	expect(() => mediaNote([{ ...wav, name: "x.mp3" }], model, dir)).toThrow("Unsupported audio");
	expect(() => mediaNote([wav], { ...model, id: "other" }, dir)).toThrow("does not accept media");
	const note = mediaNote([wav], model, dir);
	expect(() => verifyDestination(note, { ...model, baseUrl: "https://other.invalid/v1" }, () => [dir])).toThrow("destination changed");
	expect(() => verifyDestination(note, model, () => [join(dir, "other")])).toThrow("destination changed");
	const ref = note.pipayaMedia!.refs[0]!;
	ref.path = ".pipaya/uploads/aa014f-file.wav";
	mkdirSync(join(dir, ".pipaya/uploads"), { recursive: true });
	writeFileSync(join(dir, ref.path), Buffer.alloc(ref.size));
	await expect(mediaBytes(dir, ref)).rejects.toThrow("missing or changed");
	await expect(mediaBytes(dir, { ...ref, path: "../escape" })).rejects.toThrow("missing or changed");
});

test.skipIf(process.platform === "win32")("an internal upload link works only at its original destination", async () => {
	const base = mkdtempSync(join(dir, "linked-"));
	const link = join(base, ".pipaya/uploads");
	mkdirSync(join(base, ".pipaya"));
	for (const name of ["one", "two"]) mkdirSync(join(base, name));
	symlinkSync(join(base, "one"), link);
	const ref = mediaNote([wav], model, base).pipayaMedia!.refs[0]!;
	ref.path = (await saveUploads(base, [wav], [ref]))[0]!.path;
	const bytes = Buffer.from(wav.data, "base64");
	expect(await mediaBytes(base, ref)).toEqual(bytes);
	const other = mkdtempSync(join(dir, "other-"));
	mkdirSync(join(other, ".pipaya"));
	symlinkSync(join(base, "one"), join(other, ".pipaya/uploads"));
	await expect(mediaBytes(other, ref)).rejects.toThrow("missing or changed");
	rmSync(link);
	symlinkSync(join(base, "two"), link);
	writeFileSync(join(base, "two", basename(ref.path)), bytes);
	await expect(mediaBytes(base, ref)).rejects.toThrow("missing or changed");
	rmSync(link);
	symlinkSync(dir, link);
	await expect(saveUploads(base, [wav], [ref])).rejects.toThrow("Invalid media upload directory");
});

test.skipIf(process.platform === "win32")("a redirected upload directory cannot supply media, even with matching bytes", async () => {
	const base = mkdtempSync(join(dir, "redirect-"));
	const ref = mediaNote([wav], model, base).pipayaMedia!.refs[0]!;
	ref.path = ".pipaya/uploads/aa014f-file.wav";
	mkdirSync(join(base, ".pipaya"));
	mkdirSync(join(base, "target"));
	writeFileSync(join(base, "target/aa014f-file.wav"), Buffer.from(wav.data, "base64"));
	symlinkSync(join(base, "target"), join(base, ".pipaya/uploads"));
	await expect(mediaBytes(base, ref)).rejects.toThrow("missing or changed");
});

for (const provider of ["cliproxy", "direct"]) test(`${provider}: audio_url reaches Responses exactly once, not the transcript or next prompt`, async () => {
	const { id, messages } = await send(provider, [wav, { name: "ordinary.wav", data: wav.data }]);
	expect(messages.at(-1)?.stopReason).toBe("stop");
	expect(paths).toEqual(["/v1/responses"]);
	expect(parts(calls[0]).filter((p: any) => p.type === "input_audio")).toEqual([{ type: "input_audio", audio_url: `data:audio/wav;base64,${wav.data}` }]);
	expect(JSON.stringify(messages)).not.toContain(wav.data);
	expect(JSON.stringify(calls[0])).not.toContain("pipayaMedia");
	await api("POST", `/sessions/${id}/messages`, { text: "next", files: [{ name: "ordinary.wav", data: wav.data }] }, 202);
	await app.sessions.idle();
	expect(paths[1]).toBe(provider === "cliproxy" ? "/v1/chat/completions" : "/v1/responses");
	expect(JSON.stringify(calls[1])).not.toContain(wav.data);
});

for (const temporary of [false, true]) test(`workdir move and back preserve audio uploaded in ${temporary ? "a temporary folder" : "the home folder"}`, async () => {
	const start = temporary ? join(dir, "initial") : dir;
	mkdirSync(join(start, "other"), { recursive: true });
	const { id, messages } = await send("cliproxy", [wav], moveCheck, temporary ? start : undefined);
	expect(messages.at(-1)?.stopReason).toBe("stop");
	expect((await api("GET", `/sessions/${id}`)).workdirChanges.slice(-2).map((c: any) => c.to)).toEqual([join(start, "other"), dir]);
	expect(calls).toHaveLength(3);
	for (const body of calls) expect(parts(body).filter((p: any) => p.type === "input_audio")).toEqual([{ type: "input_audio", audio_url: `data:audio/wav;base64,${wav.data}` }]);
});

const integration = videoDecoderAvailable() ? test : test.skip;

integration("WebM requires the actual track kind: a stale video marker never authorizes original audio", async () => {
	const data = ffmpeg(["-f", "lavfi", "-i", "sine=f=400:d=1", "-c:a", "libopus", "-f", "webm"]).toString("base64");
	const file = { name: "voice.webm", data };
	const { id } = await api("POST", "/sessions", { provider: "cliproxy", model: astra, cwd: dir }, 201);
	const { models } = await api("GET", "/models?provider=cliproxy");
	const mediaTarget = models.find((m: any) => m.id === astra).mediaTarget;
	const before = calls.length;
	const result = await api("POST", `/sessions/${id}/messages`, { text: "review", files: [{ ...file, media: "video", mediaTarget }] }, 400);
	expect(result.error.message).toContain("audio-only WebM");
	expect(calls).toHaveLength(before);
	const { messages } = await send("cliproxy", [{ ...file, media: "audio" }, file]);
	expect(messages.at(-1)?.stopReason).toBe("stop");
	expect(calls).toHaveLength(1);
	expect(parts(calls[0]).filter((p: any) => p.type === "input_audio")).toEqual([{ type: "input_audio", audio_url: `data:audio/webm;base64,${data}` }]);
	expect(JSON.stringify(calls[0])).not.toContain("input_video_reference");
	expect(JSON.stringify(messages)).not.toContain(data);
});

integration("MOV wide and XAVC reach Responses with usable metadata and frames", async () => {
	for (const [name, marker, offset] of [["old.mov", "wide", 4], ["camera.mp4", "XAVC", 8]] as const) {
		const bytes = fixture();
		bytes.write(marker, offset);
		const data = bytes.toString("base64");
		const { messages } = await send("direct", [{ name, data, media: "video" }]);
		expect(messages.at(-1)?.stopReason).toBe("stop");
		expect(calls).toHaveLength(4);
		const outputs = calls[3].input.filter((p: any) => p.execution === "client" && p.output);
		expect(outputs[0].output).toMatchObject({ width: 96, height: 64 });
		expect(outputs[1].output.frames).toHaveLength(2);
		expect(JSON.stringify(calls)).not.toContain(data);
		if (marker === "wide") expect(() => mediaNote([{ name: "bad.mp4", data, media: "video", mediaTarget: wav.mediaTarget }], model, dir)).toThrow("Unsupported video");
	}
}, 15000);

integration("a recognized but undecodable container fails before any model request", async () => {
	const data = fixture().subarray(0, 48).toString("base64");
	const { messages } = await send("cliproxy", [{ name: "bad.mp4", data, media: "video" }]);
	expect(calls).toHaveLength(0);
	expect(messages.at(-1)?.stopReason).toBe("error");
	expect(messages.at(-1)?.errorMessage).toContain("cannot read video #file1");
});

integration("CLIProxy: private function reads only attached video, replays samples without publishing them", async () => {
	const video = fixture(true).toString("base64");
	const { messages } = await send("cliproxy", [{ name: "clip.mp4", data: video, media: "video" }, wav]);
	expect(messages.at(-1)?.stopReason).toBe("stop");
	expect(calls).toHaveLength(3);
	for (const body of calls) {
		expect(body.tools).not.toContainEqual({ type: "video_read", execution: "client" });
		expect(parts(body).some((p: any) => p.type === "input_video_reference")).toBe(false);
		expect(body.parallel_tool_calls).toBe(false);
		expect(body.tools.find((t: any) => t.name === "peer")).toMatchObject({ strict: false, parameters: { required: ["action"] } });
		expect(JSON.stringify(body)).not.toContain(video);
	}
	expect(parts(calls[0]).filter((p: any) => p.type === "input_image")).toHaveLength(0);
	expect(parts(calls[0]).filter((p: any) => p.type === "input_audio")).toHaveLength(1);
	expect(parts(calls[2]).filter((p: any) => p.type === "input_image")).toHaveLength(2);
	expect(parts(calls[2]).filter((p: any) => p.type === "input_audio")).toHaveLength(2);
	expect(calls[2].input.at(-1)).toMatchObject({ type: "function_call_output", call_id: "call1", output: expect.stringContaining("Unknown video_id") });
	expect(JSON.stringify(messages)).not.toContain("base64,");
	expect(JSON.stringify(messages)).not.toContain("pipaya_read_video");
	expect(messages.filter((m: any) => m.role === "assistant")).toHaveLength(1);
});

integration("video_read: replay metadata, AV samples, unknown ID diagnostic, then just one billed assistant message", async () => {
	const video = fixture(true).toString("base64");
	const deltas: unknown[] = [];
	const off = app.bus.subscribe(e => { if (e.type === "message_update") deltas.push(e.data); });
	const { messages } = await send("direct", [{ name: "clip.mp4", data: video, media: "video" }, wav]).finally(off);
	expect(JSON.stringify(deltas)).not.toContain("not the final reply");
	expect(JSON.stringify(messages)).not.toContain("not the final reply");
	expect(messages.at(-1)?.stopReason).toBe("stop");
	expect(calls).toHaveLength(4);
	for (const body of calls) {
		expect(body.tools).toContainEqual({ type: "video_read", execution: "client" });
		expect(parts(body)).toContainEqual({ type: "input_video_reference", execution: "client", video_id: expect.any(String) });
		expect(body.store).toBe(false);
		expect(JSON.stringify(body)).not.toContain(video);
		expect(parts(body).filter((p: any) => p.type === "input_audio")).toHaveLength(1);
	}
	const tail = calls[3].input.filter((part: any) => part.type?.startsWith("video_"));
	expect(tail[1]).toMatchObject({ type: "video_metadata_call_output", call_id: "call0", output: { width: 96, height: 64, has_audio: true } });
	expect(tail[3]).toMatchObject({ type: "video_read_call_output", execution: "client", status: "completed", call_id: "call1" });
	expect(tail[3].output.frames).toHaveLength(2);
	expect(tail[3].output.frames[1].image_url).toStartWith("data:image/jpeg;base64,");
	expect(tail[3].output.audio.audio_url).toStartWith("data:audio/wav;base64,");
	expect(tail[5].output).toContain("Unknown video_id");
	expect(JSON.stringify(messages)).not.toContain("base64,");
	expect(messages.filter((m: any) => m.role === "assistant")).toHaveLength(1);
	expect(messages.at(-1).usage.totalTokens).toBe(44);
	expect(anchoredContextTokens(messages)).toBe(11);
});

for (const provider of ["cliproxy", "direct"]) integration(`${provider}: a workdir move keeps video samples only for the current exchange`, async () => {
	mkdirSync(join(dir, "other"), { recursive: true });
	const { id, messages } = await send(provider, [{ name: "clip.mp4", data: fixture(true).toString("base64"), media: "video" }], sampleCheck);
	expect(messages.at(-1)?.stopReason).toBe("stop");
	expect(messages.some((m: any) => m.role === "toolResult" && !m.isError)).toBe(true);
	expect(calls).toHaveLength(provider === "cliproxy" ? 3 : 4);
	const next = calls.at(-1);
	expect(next.input.filter((i: any) => i.type?.startsWith("video_") || i.name === "pipaya_read_video")).toHaveLength(0);
	expect(parts(next).filter((p: any) => p.type === "input_image")).toHaveLength(2);
	expect(parts(next).filter((p: any) => p.type === "input_audio")).toHaveLength(1);
	expect(parts(next)).toContainEqual({ type: "input_text", text: "0.5s:" });
	expect(JSON.stringify(messages)).not.toContain("base64,");
	await api("POST", `/sessions/${id}/messages`, { text: "next" }, 202);
	await app.sessions.idle();
	expect(JSON.stringify(calls.at(-1))).not.toContain("base64,");
});

for (const provider of ["cliproxy", "direct"]) integration(`${provider}: video limit leaves samples and ordinary tools available`, async () => {
	const { messages } = await send(provider, [{ name: "clip.mp4", data: fixture(true).toString("base64"), media: "video" }], limitCheck);
	expect(messages.at(-1)?.stopReason).toBe("stop");
	expect(calls).toHaveLength(18);
	for (const body of calls.slice(16)) {
		expect(body.tools.some((t: any) => t.type === "video_read" || t.name === "pipaya_read_video")).toBe(false);
		expect(parts(body).filter((p: any) => p.type === "input_image")).toHaveLength(2);
		expect(parts(body).filter((p: any) => p.type === "input_audio")).toHaveLength(1);
		expect(body.tools.some((t: any) => t.name === "ls")).toBe(true);
		expect(parts(body).some((p: any) => p.type === "input_video_reference")).toBe(false);
	}
});

test("video budget covers multiple segments and tool continuations", () => {
	const budget = new VideoBudget();
	for (let i = 0; i < 16; i++) budget.reserve();
	expect(() => budget.reserve()).toThrow("Too many video calls");
	budget.charge(12 * 1024 * 1024);
	budget.charge(12 * 1024 * 1024);
	budget.charge(8 * 1024 * 1024);
	expect(() => budget.charge(1)).toThrow("Video input too large");
});
