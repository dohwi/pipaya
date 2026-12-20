import { afterAll, beforeAll, expect, test } from "bun:test";
import { Api } from "../src/lib/api";
import { MAX_AUDIO_INPUT_BYTES as AUDIO_MAX, mediaAttachments, supportsMarkedMedia } from "../src/lib/composer/media-attachments";
import { MAX_FILE_BYTES } from "../src/lib/files";

const file = (name: string, size = 16, mimeType = "application/octet-stream") => ({ name, size, mimeType, data: "AA==" });
// EBML DocType, unknown-size Segment, Tracks with one or more TrackEntry/TrackType fields.
function webm(types: number[], mimeType = "", size = 32) {
	const entries = types.flatMap(type => [0xae, 0x83, 0x83, 0x81, type]);
	const bytes = [0x1a, 0x45, 0xdf, 0xa3, 0x87, 0x42, 0x82, 0x84, ...[..."webm"].map(c => c.charCodeAt(0)),
		0x18, 0x53, 0x80, 0x67, 0xff, 0x16, 0x54, 0xae, 0x6b, 0x80 + entries.length, ...entries];
	return { ...file("clip.webm", size, mimeType), data: btoa(String.fromCharCode(...bytes)) };
}
const mediaTarget = "a".repeat(64);
const both = { audioInput: true, videoInput: true, mediaTarget };

test("media input follows advertised capability, not preview formats", () => {
	const files = [file("a.WAV"), webm([2], "audio/webm;codecs=opus"), webm([1]), file("d.mov"), file("e.flac"), file("f.zip")];
	expect(mediaAttachments(files, both)).toEqual([
		{ kind: "audio" }, { kind: "audio" }, { kind: "video" }, { kind: "video" }, { fallback: "format" }, null,
	]);
	expect(mediaAttachments(files, { audioInput: true, mediaTarget })).toEqual([
		{ kind: "audio" }, { kind: "audio" }, { fallback: "model" }, { fallback: "model" }, { fallback: "format" }, null,
	]);
	expect(mediaAttachments(files, undefined)).toEqual([
		{ fallback: "model" }, { fallback: "model" }, { fallback: "model" }, { fallback: "model" }, { fallback: "format" }, null,
	]);
});

test("WebM track types override MIME before allocating audio and rechecking a delayed send", () => {
	for (const mime of ["", "application/octet-stream", "video/webm", "audio/webm"]) {
		const audio = webm([2], mime, AUDIO_MAX);
		expect(mediaAttachments([audio, webm([2]), webm([2, 1], mime), webm([1, 2], mime)], both)).toEqual([
			{ kind: "audio" }, { fallback: "size" }, { kind: "video" }, { kind: "video" },
		]);
		expect(mediaAttachments([audio], { audioInput: true, mediaTarget })).toEqual([{ kind: "audio" }]);
		expect(supportsMarkedMedia([{ ...audio, media: "video", mediaTarget }], both)).toBe(false);
		expect(supportsMarkedMedia([{ ...audio, media: "audio", mediaTarget }], both)).toBe(true);
		expect(supportsMarkedMedia([audio], undefined)).toBe(true);
	}
});

test("an incomplete Tracks list never triggers whole-file audio delivery", () => {
	const mixed = webm([2, 1], "audio/webm");
	for (const data of [mixed.data.slice(0, -4), "!", btoa("webm A_OPUS"), webm([]).data]) {
		expect(mediaAttachments([{ ...mixed, data }], both)).toEqual([{ fallback: "format" }]);
	}
});

test("the audio budget is allocated in order; oversized files don't consume it", () => {
	const files = [file("too-large.wav", AUDIO_MAX + 1), file("one.wav", AUDIO_MAX - 2), file("two.m4a", 3), file("last.mp3", 2), file("zero.oga", 0), file("cap.mp4", MAX_FILE_BYTES), file("too-large.mov", MAX_FILE_BYTES + 1)];
	expect(mediaAttachments(files, both)).toEqual([
		{ fallback: "size" }, { kind: "audio" }, { fallback: "size" }, { kind: "audio" }, { fallback: "format" }, { kind: "video" }, { fallback: "size" },
	]);
});

test("a delayed upload must not send a stale marker or promote a regular file", () => {
	const recording = { ...webm([2], "audio/webm", AUDIO_MAX), media: "audio" as const, mediaTarget };
	expect(supportsMarkedMedia([recording, file("b.wav")], both)).toBe(true);
	expect(supportsMarkedMedia([recording], { videoInput: true, mediaTarget })).toBe(false);
	expect(supportsMarkedMedia([recording], { ...both, mediaTarget: "b".repeat(64) })).toBe(false);
	expect(supportsMarkedMedia([{ ...recording, mediaTarget: undefined }], both)).toBe(false);
	expect(supportsMarkedMedia([recording, { ...file("b.wav"), media: "audio" }], both)).toBe(false);
	expect(supportsMarkedMedia([{ ...recording, media: "video" }], both)).toBe(false);
	expect(supportsMarkedMedia([file("b.wav")], undefined)).toBe(true);
});

let server: ReturnType<typeof Bun.serve>;
const received: unknown[] = [];
beforeAll(() => {
	server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: async (request) => {
			received.push(await request.json());
			return Response.json({ accepted: "prompt" });
		},
	});
});
afterAll(() => server.stop(true));

test("the send API preserves raw bytes and emits only an explicit media marker on prompt, steer and queue", async () => {
	const api = new Api({ baseUrl: `http://127.0.0.1:${server.port}`, token: "t" });
	const files = [{ ...file("voice.webm", 1, "audio/webm"), media: "audio" as const, mediaTarget }, { ...file("clip.mp4"), media: "video" as const, mediaTarget }, file("plain.wav")];
	const modes = ["prompt", "steer", "follow_up"] as const;
	for (const mode of modes) await api.send("s1", "hello", mode, undefined, files, { clientRequestId: "r1" });
	expect(received).toEqual(modes.map((mode) => ({
		text: "hello",
		mode,
		files: [
			{ name: "voice.webm", data: "AA==", media: "audio", mediaTarget },
			{ name: "clip.mp4", data: "AA==", media: "video", mediaTarget },
			{ name: "plain.wav", data: "AA==" },
		],
		clientRequestId: "r1",
	})));
});
