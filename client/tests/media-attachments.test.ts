import { afterAll, beforeAll, expect, test } from "bun:test";
import { Api } from "../src/lib/api";
import { MAX_AUDIO_INPUT_BYTES as AUDIO_MAX, mediaAttachments, supportsMarkedMedia } from "../src/lib/composer/media-attachments";
import { MAX_FILE_BYTES } from "../src/lib/files";

const file = (name: string, size = 16, mimeType = "application/octet-stream") => ({ name, size, mimeType, data: "AA==" });
const mediaTarget = "a".repeat(64);
const both = { audioInput: true, videoInput: true, mediaTarget };

test("media input follows advertised capability, not preview formats", () => {
	const files = [file("a.WAV"), file("b.webm", 16, "audio/webm;codecs=opus"), file("c.webm"), file("d.mov"), file("e.flac"), file("f.zip")];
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

test("the audio budget is allocated in order; oversized files don't consume it", () => {
	const files = [file("too-large.wav", AUDIO_MAX + 1), file("one.wav", AUDIO_MAX - 2), file("two.m4a", 3), file("last.mp3", 2), file("zero.oga", 0), file("cap.mp4", MAX_FILE_BYTES), file("too-large.mov", MAX_FILE_BYTES + 1)];
	expect(mediaAttachments(files, both)).toEqual([
		{ fallback: "size" }, { kind: "audio" }, { fallback: "size" }, { kind: "audio" }, { fallback: "format" }, { kind: "video" }, { fallback: "size" },
	]);
});

test("a delayed upload must not send a stale marker or promote a regular file", () => {
	const recording = { ...file("a.webm", AUDIO_MAX, "audio/webm"), media: "audio" as const, mediaTarget };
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
