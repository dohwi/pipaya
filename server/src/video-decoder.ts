import { lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { webmKind } from "./shared/webm.ts";

const MiB = 1024 * 1024;
const MAX_URLS = 12 * MiB;
const MAX_SOURCE_PIXELS = 4096 * 2304;
const MAX_SECONDS = 6 * 3600;
const SAMPLE_RATE = 24000;
const TOO_LARGE = "Video output is too large. Request a shorter interval or smaller frames.";
const UNAVAILABLE = "Video decoding requires FFmpeg and ffprobe with fd input support.";
const INVALID = "Invalid video read parameters.";
const FAILED = "Unable to decode this video.";
const ABORTED = "Video decoding cancelled.";
const UNSUPPORTED = "Unsupported video. Use MP4, MOV, M4V or WebM.";

// Never expose stderr, supplied parameters, paths or an AbortSignal's reason to the model.
class VideoError extends Error {}

function check(condition: unknown, message = FAILED): asserts condition {
	if (!condition) throw new VideoError(message);
}

interface Metadata {
	duration_seconds: number;
	width: number;
	height: number;
	source_fps: number;
	has_audio: boolean;
}
interface Segment {
	frames?: { timestamp_seconds: number; image_url: string }[];
	audio?: { start_seconds: number; audio_url: string };
}

// Resolve once per PATH, not relative to a chat's workspace. In particular, don't run
// binaries from a project-local node_modules/.bin injected into PATH by a runner.
const env = process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {};
let binaries: { path: string; ffmpeg: string; ffprobe: string } | undefined;

function decoders() {
	const cwd = process.cwd();
	const path = (process.env.PATH ?? "").split(delimiter).filter(dir => {
		if (!isAbsolute(dir) || /(^|[\\/])node_modules([\\/]|$)/i.test(dir)) return false;
		return resolve(dir) !== cwd && !resolve(dir).startsWith(cwd + sep);
	}).join(delimiter);
	if (binaries?.path === path) return binaries;
	function find(name: string) {
		const exe = Bun.which(process.platform === "win32" ? `${name}.exe` : name, { PATH: path, cwd: dirname(process.execPath) });
		check(exe && isAbsolute(exe), UNAVAILABLE);
		const result = Bun.spawnSync([exe, "-v", "quiet", "-protocols"], {
			windowsHide: true, cwd: dirname(exe), env, stdin: "ignore", stdout: "pipe", stderr: "ignore",
			timeout: 2000, killSignal: "SIGKILL", maxBuffer: 16384,
		});
		check(result.success && /^\s*fd\s*$/m.test(result.stdout.toString().split("Output:")[0] ?? ""), UNAVAILABLE);
		return exe;
	}
	binaries = { path, ffmpeg: find("ffmpeg"), ffprobe: find("ffprobe") };
	return binaries;
}

export function videoDecoderAvailable(): boolean {
	try { decoders(); return true; } catch { return false; }
}

// QuickTime before ftyp: accept leading wide padding only with real top-level movie
// and media boxes. Never infer MOV from an embedded signature or skip a disallowed ftyp.
function wideMovie(bytes: Buffer) {
	let movie = false, media = false;
	for (let offset = 0, count = 0; offset < bytes.length && count++ < 4096;) {
		if (bytes.length - offset < 8) return false;
		const size = bytes.readUInt32BE(offset);
		if (size < 8 || size > bytes.length - offset) return false;
		const type = bytes.toString("latin1", offset + 4, offset + 8);
		if (type === "ftyp") return false;
		if (type === "moov" && size > 8) movie = true;
		if (type === "mdat" && size > 8) media = true;
		offset += size;
		if (offset === bytes.length) return movie && media;
	}
	return false;
}

/** Same container gate for uploads and the forced demuxer. */
export function videoContainer(bytes: Buffer) {
	if (!Buffer.isBuffer(bytes) || bytes.length < 16 || bytes.length > 64 * MiB) return null;
	const type = bytes.toString("latin1", 4, 8);
	const size = bytes.readUInt32BE(0);
	if (type === "ftyp" && size >= 16 && size <= bytes.length &&
		/^(?:iso[m2-9]|mp4[12]|avc1|hvc1|hev1|M4V |M4VH|M4VP|qt {2}|dash|MSNV|XAVC)$/.test(bytes.toString("latin1", 8, 12))) return "mov";
	if (type === "wide" && wideMovie(bytes)) return "wide";
	return webmKind(bytes) === "video" ? "webm" : null;
}

// FFmpeg's fd: reads only seekable stdin (including MP4 with moov at the tail).
// No file:, pipe:, network, cache or nested protocols are allowed on the input.
async function withInput<T>(bytes: Buffer, signal: AbortSignal | undefined, read: (run: Runner) => Promise<T>, dataDir?: string): Promise<T> {
	let dir: string | undefined;
	try {
		check(!signal?.aborted, ABORTED);
		const kind = videoContainer(bytes);
		check(kind, UNSUPPORTED);
		const format = kind === "wide" ? "mov" : kind;
		const tools = decoders();
		let stdin: Buffer | Bun.BunFile = bytes; // Bun backs byte stdin with a seekable memfd on Linux.
		if (process.platform !== "linux") {
			// Compiled Tauri sidecars have a read-only virtual import.meta.dir. Use the server’s private temp root.
			const root = dataDir ? resolve(dataDir, "tmp") : resolve(import.meta.dir, "../../tmp");
			await mkdir(root, { recursive: true, mode: 0o700 });
			check((await lstat(root)).isDirectory());
			dir = await mkdtemp(join(root, "video-"));
			const file = join(dir, "input");
			await writeFile(file, bytes, { flag: "wx", mode: 0o600 });
			stdin = Bun.file(file);
		}
		const input = ["-v", "error", "-cpucount", "1", "-max_alloc", String(64 * MiB), "-threads", "1",
			"-max_pixels", String(MAX_SOURCE_PIXELS), "-max_streams", "16", "-protocol_whitelist", "fd", "-f", format,
			...(format === "mov" ? ["-enable_drefs", "0", "-use_absolute_path", "0"] : []),
			"-codec_whitelist", "h264,hevc,mpeg4,vp8,vp9,av1,libdav1d,libaom-av1,prores,mjpeg,aac,mp3,mp3float,opus,vorbis,alac,flac,pcm_s16le,pcm_s24le,pcm_s32le,pcm_f32le"];
		return await read(async (tool, args, limit) => {
			check(!signal?.aborted, ABORTED);
			const exe = tools[tool];
			const proc = Bun.spawn([exe, ...input, ...args], {
				windowsHide: true, cwd: dirname(exe), env, stdin, stdout: "pipe", stderr: "ignore",
				timeout: 15000, signal, killSignal: "SIGKILL",
			});
			const chunks: Uint8Array[] = [];
			let length = 0;
			try {
				for await (const chunk of proc.stdout) {
					length += chunk.byteLength;
					check(length <= limit, TOO_LARGE);
					chunks.push(chunk);
				}
				check(await proc.exited === 0);
				check(!signal?.aborted, ABORTED);
				return Buffer.concat(chunks, length);
			} finally {
				if (proc.exitCode === null) proc.kill("SIGKILL");
				await proc.exited;
			}
		});
	} catch (error) {
		if (signal?.aborted) throw new VideoError(ABORTED);
		throw error instanceof VideoError ? error : new VideoError(FAILED);
	} finally {
		if (dir) await rm(dir, { recursive: true, force: true }).catch(() => { throw new VideoError(FAILED); });
	}
}

type Runner = (tool: "ffprobe" | "ffmpeg", args: string[], limit: number) => Promise<Buffer>;

function rate(value: string | undefined) {
	const [num, den] = (value ?? "").split("/").map(Number);
	return num && den ? num / den : 0;
}

async function probe(run: Runner): Promise<Metadata> {
	const data = await run("ffprobe", ["-show_entries",
		"stream=codec_type,width,height,avg_frame_rate,r_frame_rate,duration:stream_side_data=rotation:stream_disposition=attached_pic:format=duration",
		"-of", "json", "-i", "fd:"], 64 * 1024);
	const { streams, format } = JSON.parse(data.toString());
	const video = streams.find((s: { codec_type: string; disposition?: { attached_pic?: number } }) => s.codec_type === "video" && !s.disposition?.attached_pic);
	check(video);
	let { width, height } = video;
	check(Number.isInteger(width) && Number.isInteger(height) && width > 0 && width <= 8192 && height > 0 && height <= 8192 && width * height <= MAX_SOURCE_PIXELS);
	const rotation = video.side_data_list?.find((s: { rotation?: number }) => s.rotation != null)?.rotation ?? 0;
	check(rotation % 90 === 0);
	if (rotation % 180 !== 0) [width, height] = [height, width]; // FFmpeg autorotates before crop.
	const fps = rate(video.avg_frame_rate) || rate(video.r_frame_rate);
	check(fps > 0 && fps <= 480);
	let duration = Number(video.duration ?? format.duration);
	if (!duration) {
		// Browser MediaRecorder WebM often omits Duration. Scan timestamps, not decoded frames;
		// cap even this fallback's output so a file full of tiny packets cannot exhaust the server.
		const packets = await run("ffprobe", ["-select_streams", "V:0", "-show_entries", "packet=pts_time,duration_time",
			"-of", "csv=p=0", "-i", "fd:"], 4 * MiB);
		duration = 0;
		for (const [line] of packets.toString().matchAll(/^[-\d.]+,(?:[\d.]+|N\/A)/gm)) {
			const [pts, length] = line.split(",");
			duration = Math.max(duration, Number(pts) + (Number(length) || 1 / fps));
		}
	}
	check(duration > 0 && duration <= MAX_SECONDS);
	return { width, height, duration_seconds: duration, source_fps: fps, has_audio: streams.some((s: { codec_type: string }) => s.codec_type === "audio") };
}

export async function videoMetadata(bytes: Buffer, signal?: AbortSignal, dataDir?: string): Promise<Metadata> {
	return withInput(bytes, signal, probe, dataDir);
}

function object(value: unknown): asserts value is Record<string, unknown> {
	check(typeof value === "object" && value !== null && !Array.isArray(value), INVALID);
}

function pixel(value: unknown, min = 1) {
	check(typeof value === "number" && Number.isInteger(value) && value >= min && value <= 8192, INVALID);
	return value;
}

function frameOptions(value: unknown) {
	object(value);
	const { fps, crop, size } = value;
	check(typeof fps === "number" && fps >= 0.001 && fps <= 60, INVALID);
	if (crop != null) object(crop);
	if (size != null) object(size);
	return {
		fps,
		crop: crop && { x: pixel(crop.x, 0), y: pixel(crop.y, 0), width: pixel(crop.width), height: pixel(crop.height) },
		size: size && { width: pixel(size.width), height: pixel(size.height) },
	};
}

// Request only PCM on stdout. FFmpeg's non-seekable WAV muxer would leave size fields at 0xffffffff.
function wav(pcm: Buffer): Buffer {
	check(pcm.length >= SAMPLE_RATE * 2 * 0.0125 && pcm.length % 2 === 0, "No audio or audio interval shorter than 12.5 ms.");
	const header = Buffer.alloc(44);
	header.write("RIFF");
	header.writeUInt32LE(36 + pcm.length, 4);
	header.write("WAVEfmt ", 8);
	header.writeUInt32LE(16, 16);
	header.writeUInt16LE(1, 20);
	header.writeUInt16LE(1, 22);
	header.writeUInt32LE(SAMPLE_RATE, 24);
	header.writeUInt32LE(SAMPLE_RATE * 2, 28);
	header.writeUInt16LE(2, 32);
	header.writeUInt16LE(16, 34);
	header.write("data", 36);
	header.writeUInt32LE(pcm.length, 40);
	return Buffer.concat([header, pcm]);
}

// MJPEG multipart lengths avoid treating marker-like bytes in JPEG metadata as frame boundaries.
function* jpegs(data: Buffer) {
	let offset = 0;
	while (offset < data.length) {
		const end = data.indexOf("\r\n\r\n", offset);
		if (end === -1) break; // trailing MIME boundary
		check(end - offset < 256);
		const length = Number(/content-length:\s*(\d+)/i.exec(data.toString("latin1", offset, end))?.[1]);
		offset = end + 4;
		check(length > 4 && offset + length <= data.length);
		check(data.readUInt16BE(offset) === 0xffd8 && data.readUInt16BE(offset + length - 2) === 0xffd9);
		yield data.subarray(offset, offset + length);
		offset += length;
	}
}

export async function videoSegment(bytes: Buffer, call: Record<string, unknown>, signal?: AbortSignal, dataDir?: string): Promise<Segment> {
	object(call);
	const { start_seconds: start, end_seconds: end, modalities } = call;
	check(typeof start === "number" && start >= 0 && typeof end === "number" && end > start && Number.isFinite(end), INVALID);
	check(end - start <= 120, TOO_LARGE);
	check(Array.isArray(modalities) && modalities.length > 0 && modalities.length <= 2 && new Set(modalities).size === modalities.length &&
		modalities.every(m => m === "frames" || m === "audio"), INVALID);
	const frames = modalities.includes("frames") ? frameOptions(call.frames) : undefined;
	const audio = modalities.includes("audio");
	return withInput(bytes, signal, async run => {
		const metadata = await probe(run);
		const until = Math.min(end, metadata.duration_seconds);
		const duration = until - start;
		check(duration > 0, "Requested interval is outside the video.");
		const output: Segment = {};
		let remaining = MAX_URLS;
		function url(type: string, data: Buffer) {
			const prefix = `data:${type};base64,`;
			remaining -= prefix.length + Math.ceil(data.length / 3) * 4;
			check(remaining >= 0, TOO_LARGE);
			return prefix + data.toString("base64");
		}
		if (frames) {
			const { crop, size, fps } = frames;
			if (crop) check(crop.x + crop.width <= metadata.width && crop.y + crop.height <= metadata.height, INVALID);
			const { width, height } = size ?? crop ?? metadata;
			const count = Math.ceil(duration * fps - 1e-9);
			check(count > 0 && count <= 180 && width * height <= 2048 * 2048 && count * width * height <= 128 * 1024 * 1024, TOO_LARGE);
			// Keep a little pre-roll so a timestamp between frames samples the frame on screen, even near EOF.
			const seek = Math.max(0, start - 1);
			const filters = [`setpts=PTS-${(start - seek).toFixed(6)}/TB`, `fps=${fps}:start_time=0:round=up`];
			if (crop) filters.push(`crop=${crop.width}:${crop.height}:${crop.x}:${crop.y}:exact=1`);
			filters.push(`scale=${width}:${height}`, "setsar=1");
			const data = await run("ffmpeg", ["-nostdin", "-filter_threads", "1", "-ss", seek.toFixed(6), "-t", (until - seek).toFixed(6),
				"-i", "fd:", "-map", "0:V:0", "-vf", filters.join(","), "-frames:v", String(count), "-threads", "1",
				"-c:v", "mjpeg", "-q:v", "3", "-f", "mpjpeg", "pipe:1"], 9 * MiB + 32768);
			output.frames = [];
			for (const jpeg of jpegs(data)) {
				const timestamp = start + output.frames.length / fps;
				check(timestamp < until && output.frames.length < count);
				output.frames.push({ timestamp_seconds: timestamp, image_url: url("image/jpeg", jpeg) });
			}
			check(output.frames.length === count, "Unable to sample every requested frame. Try a shorter interval.");
		}
		if (audio && metadata.has_audio) {
			const pcm = await run("ffmpeg", ["-nostdin", "-ss", start.toFixed(6), "-i", "fd:", "-map", "0:a:0", "-t", duration.toFixed(6),
				"-ac", "1", "-ar", String(SAMPLE_RATE), "-af", `aresample=${SAMPLE_RATE}:async=1:first_pts=0`, "-f", "s16le", "pipe:1"],
				Math.min(SAMPLE_RATE * 2 * 120, Math.floor(remaining / 4) * 3));
			output.audio = { start_seconds: start, audio_url: url("audio/wav", wav(pcm)) };
		}
		check(output.frames || output.audio, "The video has no audio track.");
		return output;
	}, dataDir);
}
