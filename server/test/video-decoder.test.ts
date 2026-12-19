import { describe, expect, test } from "bun:test";
import { dirname } from "node:path";
import { videoDecoderAvailable, videoMetadata, videoSegment } from "../src/video-decoder.ts";

const read = { start_seconds: 0.5, end_seconds: 1.5, modalities: ["frames", "audio"], frames: { fps: 2 }, compression: 0.05 };
const bad = Buffer.from("#EXTM3U\n#EXTINF:1,\nfile:///not-a-video\n");

describe("video input validation without a decoder", () => {
	test("rejects playlists, paths, other ISO BMFF types and non-WebM EBML", async () => {
		for (const bytes of [
			Buffer.alloc(0), bad, Buffer.from("https://example.invalid/clip.mp4"),
			Buffer.from("ffconcat version 1.0\nfile 'nested.mp4'"),
			Buffer.from("\x00\x00\x00\x10ftypavif\x00\x00\x00\x00", "latin1"),
			Buffer.from("1a45dfa38b4282886d6174726f736b617765626d", "hex"), // Matroska, then 'webm'
			Buffer.from("1a45dfa3000000000000000000000000", "hex"),
			Buffer.from("1a45dfa3854282847765626d00000000", "hex"), // truncated header
		]) {
			await expect(videoMetadata(bytes)).rejects.toThrow(/^Unsupported video\./);
			await expect(videoSegment(bytes, read)).rejects.toThrow(/^Unsupported video\./);
		}
	});

	test("rejects malformed or nonnumeric time, modalities and filter arguments before probing", async () => {
		for (const patch of [
			{ start_seconds: -1 }, { start_seconds: "0" }, { start_seconds: Number.NaN }, { end_seconds: 0.5 }, { end_seconds: Infinity },
			{ modalities: [] }, { modalities: ["frames", "frames"] }, { modalities: ["file"] }, { modalities: "audio" },
			{ frames: null }, { frames: { fps: -1 } }, { frames: { fps: 61 } }, { frames: { fps: "2,scale=1:1" } },
			{ frames: { fps: 2, size: { width: 5.1, height: 1 } } }, { frames: { fps: 2, size: { width: 1, height: 0 } } },
			{ frames: { fps: 2, crop: { x: -1, y: 0, width: 8, height: 4 } } }, { frames: { fps: 2, crop: [] } },
		]) await expect(videoSegment(bad, { ...read, ...patch })).rejects.toThrow(/^Invalid video read parameters\.$/);
		await expect(videoSegment(bad, { ...read, end_seconds: 121 })).rejects.toThrow(/shorter interval/);
	});

	test("does not expose a caller's cancellation reason", async () => {
		const signal = AbortSignal.abort(new Error("private reason"));
		await expect(videoMetadata(bad, signal)).rejects.toThrow(/^Video decoding cancelled\.$/);
		await expect(videoSegment(bad, read, signal)).rejects.toThrow(/^Video decoding cancelled\.$/);
	});
});

const available = videoDecoderAvailable();
const integration = available ? test : test.skip;

function ffmpeg(args: string[], stdin?: Buffer) {
	const exe = Bun.which("ffmpeg")!;
	const result = Bun.spawnSync([exe, "-v", "error", "-cpucount", "1", ...args, "pipe:1"], {
		windowsHide: true, stdin: stdin ?? "ignore", stdout: "pipe", stderr: "ignore", cwd: dirname(exe),
		env: process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {}, timeout: 10000, killSignal: "SIGKILL",
	});
	expect(result.success).toBe(true);
	return result.stdout;
}

const mp4 = ["-movflags", "+frag_keyframe+empty_moov", "-f", "mp4"];
function fixture(sound = false) {
	return ffmpeg(["-f", "lavfi", "-i", "color=c=red:s=96x64:r=10:d=2,drawbox=x=48:y=0:w=48:h=64:color=blue:t=fill",
		...(sound ? ["-f", "lavfi", "-i", "sine=f=440:d=2", "-c:a", "aac"] : []), "-threads", "1", "-c:v", "mpeg4", ...mp4]);
}

function decode(url: string, mime: string) {
	const prefix = `data:${mime};base64,`;
	expect(url.startsWith(prefix)).toBe(true);
	return Buffer.from(url.slice(prefix.length), "base64");
}

describe("client video reads with ffmpeg and ffprobe", () => {
	integration("reads a silent MP4 through EOF and returns strictly increasing timestamps, no fabricated audio", async () => {
		const bytes = fixture();
		expect(await videoMetadata(bytes)).toEqual({ width: 96, height: 64, duration_seconds: 2, source_fps: 10, has_audio: false });
		const out = await videoSegment(bytes, { ...read, end_seconds: 3 });
		expect(out.frames?.map(frame => frame.timestamp_seconds)).toEqual([0.5, 1, 1.5]);
		expect(out.audio).toBeUndefined();
		await expect(videoSegment(bytes, { ...read, modalities: ["audio"] })).rejects.toThrow(/no audio track/);
		await expect(videoSegment(bytes, { ...read, start_seconds: 2, end_seconds: 3 })).rejects.toThrow(/outside/);
	});

	integration("returns JPEG and a complete mono PCM WAV for exactly the requested interval", async () => {
		const bytes = fixture(true);
		expect((await videoMetadata(bytes)).has_audio).toBe(true);
		const out = await videoSegment(bytes, { ...read, frames: { fps: 4, size: { width: 48, height: 32 } } });
		expect(out.frames?.map(f => f.timestamp_seconds)).toEqual([0.5, 0.75, 1, 1.25]);
		const image = decode(out.frames![0]!.image_url, "image/jpeg");
		expect(image.readUInt16BE(0)).toBe(0xffd8);
		expect(image.readUInt16BE(image.length - 2)).toBe(0xffd9);
		expect(out.audio?.start_seconds).toBe(0.5);
		const audio = decode(out.audio!.audio_url, "audio/wav");
		expect(audio.toString("ascii", 0, 4)).toBe("RIFF");
		expect(audio.readUInt32LE(4)).toBe(audio.length - 8);
		expect(audio.toString("ascii", 8, 16)).toBe("WAVEfmt ");
		expect(audio.readUInt16LE(22)).toBe(1);
		expect(audio.readUInt32LE(24)).toBe(24000);
		expect(audio.readUInt32LE(40)).toBe(48000);
		expect(audio.length).toBe(48044);
		expect(audio.subarray(44).some(b => b !== 0)).toBe(true);
		const audioOnly = await videoSegment(bytes, { start_seconds: 0.5, end_seconds: 1.5, modalities: ["audio"] });
		expect(audioOnly.frames).toBeUndefined();
		expect(audioOnly.audio).toEqual(out.audio!);
		await expect(videoSegment(bytes, { ...read, end_seconds: 0.51, modalities: ["audio"] })).rejects.toThrow(/12\.5 ms/);
	});

	integration("crops in rotated display pixels before resizing, independent of compression", async () => {
		const bytes = ffmpeg(["-display_rotation", "90", "-i", "pipe:0", "-c", "copy", ...mp4], fixture());
		expect(await videoMetadata(bytes)).toMatchObject({ width: 64, height: 96 });
		const frames = { fps: 1, crop: { x: 0, y: 48, width: 64, height: 48 }, size: { width: 26, height: 13 } };
		const out = await videoSegment(bytes, { ...read, frames, modalities: ["frames"] });
		const image = decode(out.frames![0]!.image_url, "image/jpeg");
		const rgb = ffmpeg(["-f", "mjpeg", "-i", "pipe:0", "-pix_fmt", "rgb24", "-f", "rawvideo"], image);
		expect(rgb.length).toBe(26 * 13 * 3);
		expect(rgb[0]).toBeGreaterThan(230); // bottom half after rotation is the red left half of the source
		expect(rgb[2]).toBeLessThan(20);
		expect((await videoSegment(bytes, { ...read, frames, compression: 0.9 })).frames).toEqual(out.frames!);
		await expect(videoSegment(bytes, { ...read, frames: { ...frames, crop: { ...frames.crop, x: 1 } } })).rejects.toThrow(/Invalid/);
	});

	integration("recovers omitted WebM duration from video packets", async () => {
		const bytes = ffmpeg(["-f", "lavfi", "-i", "testsrc2=s=96x64:r=10:d=2", "-threads", "1", "-c:v", "libvpx", "-f", "webm"]);
		expect(await videoMetadata(bytes)).toEqual({ width: 96, height: 64, duration_seconds: 2, source_fps: 10, has_audio: false });
		const out = await videoSegment(bytes, read);
		expect(out.frames?.map(f => f.timestamp_seconds)).toEqual([0.5, 1]);
	});

	integration("masks malformed decoder input and cancels an in-flight read", async () => {
		const bytes = fixture();
		await expect(videoMetadata(bytes.subarray(0, 48))).rejects.toThrow(/^Unable to decode this video\.$/);
		const controller = new AbortController();
		const pending = videoSegment(bytes, read, controller.signal);
		controller.abort("private reason");
		await expect(pending).rejects.toThrow(/^Video decoding cancelled\.$/);
	});

	integration("caps both frame work and actual encoded output even on a short clip", async () => {
		const bytes = ffmpeg(["-f", "lavfi", "-i", "nullsrc=s=768x768:r=1:d=2,noise=alls=100:allf=t+u", "-threads", "1", "-c:v", "mpeg4", "-q:v", "2", ...mp4]);
		for (const frames of [{ fps: 2, size: { width: 4096, height: 4096 } }, { fps: 30 }]) {
			await expect(videoSegment(bytes, { ...read, start_seconds: 0, end_seconds: 2, frames })).rejects.toThrow(/shorter interval/);
		}
	}, 15000);
});
