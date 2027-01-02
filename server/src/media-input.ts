import type { Api, Context, Model, TextContent } from "@earendil-works/pi-ai";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { sniffAudio } from "./audio-file.ts";
import { isInside } from "./tools.ts";
import { badRequest, HttpError } from "./errors.ts";
import { webmKind } from "./shared/webm.ts";
import { videoContainer, videoDecoderAvailable } from "./video-decoder.ts";

const MAX_AUDIO_BYTES = 32 * 1024 * 1024;
const MAX_VIDEO_BYTES = 50 * 1024 * 1024;
const MAX_MEDIA_BYTES = 100 * 1024 * 1024;
const hash = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
type Target = Pick<Model<Api>, "id" | "provider" | "api" | "baseUrl">;
export type Upload = { name: string; data: string; media?: "audio" | "video"; mediaTarget?: string };

export const isCliProxy = (provider: string) => /^cli-?proxy(?:-?api)?$/i.test(provider);

/** Only known dual-protocol connections may switch a Chat request to /responses. */
export function usesResponsesForMedia(m: Omit<Target, "id">): boolean {
	return m.api === "openai-completions" && (isCliProxy(m.provider) || /^https:\/\/api\.openai\.com\/v1\/?$/i.test(m.baseUrl));
}

export function mediaCapabilities(m: Target) {
	if (!/^(?:openai\/)?gpt-6\.3-astra(?:-\d{4}-\d\d-\d\d)?$/.test(m.id) ||
		!(m.api === "openai-responses" || m.api === "openai-codex-responses" || usesResponsesForMedia(m))) return {};
	return { audioInput: true, videoInput: videoDecoderAvailable(), mediaTarget: targetId(m) };
}

const targetId = (m: Target) => hash(JSON.stringify([m.provider, m.id, m.baseUrl, usesResponsesForMedia(m) ? "openai-responses" : m.api]));

export interface MediaRef {
	id: string;
	kind: "audio" | "video";
	n: number;
	mime: string;
	path: string;
	size: number;
	digest: string;
	uploadRoot?: string;
}
interface MediaNote extends TextContent {
	// Created by the server on the file-note block, never parsed out of prompt text or supplied file paths.
	pipayaMedia?: { target: string; directory: string; refs: MediaRef[] };
}

const audioTypes = new Map([["wav", "audio/wav"], ["mp3", "audio/mpeg"], ["m4a", "audio/mp4"], ["webm", "audio/webm"],
	["ogg", "audio/ogg"], ["oga", "audio/ogg"], ["opus", "audio/ogg"]]);

/** Validate before writing. Unmarked uploads (old clients and ordinary files) never become model inputs. */
export function mediaNote(files: Upload[], model: Target | undefined, cwd: string): MediaNote {
	const note: MediaNote = { type: "text", text: "" };
	if (!files.some(f => f.media)) return note;
	if (!model || !mediaCapabilities(model).audioInput) throw badRequest("This model does not accept media. Check the selected model and send again.");
	const target = targetId(model);
	if (files.some(f => f.media && f.mediaTarget !== target)) throw badRequest("Media destination changed. Review the selected model and send again.");
	const refs: MediaRef[] = [];
	let audio = 0;
	for (const [index, f] of files.entries()) {
		if (!f.media) continue;
		const ext = /\.([a-z0-9]+)$/i.exec(f.name)?.[1]?.toLowerCase() ?? "";
		const bytes = Buffer.from(f.data, "base64");
		let mime: string;
		if (f.media === "audio") {
			const audioMime = sniffAudio(bytes);
			if (!audioMime || audioTypes.get(ext) !== audioMime || (ext === "webm" && webmKind(bytes) !== "audio")) throw badRequest("Unsupported audio. Use WAV, MP3, M4A, WebM or Ogg matching the file extension.");
			mime = audioMime;
			audio += bytes.length;
			if (audio > MAX_AUDIO_BYTES) throw new HttpError(413, "too_large", "Inline audio may total 32 MiB per message");
		} else {
			if (bytes.length > MAX_VIDEO_BYTES) throw new HttpError(413, "too_large", "Video files may not exceed 50 MiB");
			if (!videoDecoderAvailable()) throw badRequest("Video input needs FFmpeg and ffprobe with fd support on the server.");
			const container = videoContainer(bytes);
			if (container === "webm" && ext === "webm") mime = "video/webm";
			else if ((container === "mov" || container === "wide") && ext === "mov") mime = "video/quicktime";
			else if (container === "mov" && (ext === "mp4" || ext === "m4v")) mime = "video/mp4";
			else throw badRequest("Unsupported video. Use MP4, MOV, M4V or WebM with a video track. Attach audio-only WebM as audio.");
		}
		refs.push({ id: randomUUID(), kind: f.media, n: index + 1, mime, path: "", size: bytes.length, digest: hash(bytes) });
	}
	note.pipayaMedia = { refs, target, directory: hash(resolve(cwd)) };
	return note;
}

export type MediaDirs = () => Iterable<string>;
export type LocatedMedia = MediaRef & { cwd: string };

export function verifyDestination(note: MediaNote, model: Target | undefined, dirs: MediaDirs): string {
	const media = note.pipayaMedia;
	if (media && model && media.target === targetId(model)) {
		for (const dir of dirs()) if (media.directory === hash(resolve(dir))) return dir;
	}
	throw badRequest("Media destination changed. Reattach the file in the selected session.");
}

/** Rehydrate only the current exchange (including tool turns and steers), never every recording in a long chat. */
export function currentMedia(context: Context, model: Target, dirs: MediaDirs): LocatedMedia[][] {
	const groups: LocatedMedia[][] = [];
	let size = 0, audio = 0;
	for (let i = context.messages.length - 1; i >= 0; i--) {
		const message = context.messages[i]!;
		if (message.role === "assistant" && message.stopReason !== "toolUse") break;
		if (message.role !== "user" || !Array.isArray(message.content) || !message.content.length) {
			if (message.role === "user" && typeof message.content === "string") groups.push([]);
			continue;
		}
		const refs: LocatedMedia[] = [];
		for (const block of message.content) {
			if (block.type !== "text") continue;
			const media = (block as MediaNote).pipayaMedia;
			if (!media) continue;
			// A fallback model or a session switched while queued gets the file note, not the bytes.
			if (media.target !== targetId(model)) continue;
			const cwd = verifyDestination(block, model, dirs);
			for (const ref of media.refs) {
				size += ref.size;
				if (ref.kind === "audio") audio += ref.size;
				if (size > MAX_MEDIA_BYTES || audio > MAX_AUDIO_BYTES) throw badRequest("Media in this turn exceeds 100 MiB or 32 MiB of audio. Send the clips separately.");
				refs.push({ ...ref, cwd });
			}
		}
		groups.push(refs);
	}
	return size ? groups.reverse() : [];
}

/** Never let a replacement, symlink, special file or growing upload turn into an implicit file read. */
export async function mediaBytes(cwd: string, ref: MediaRef, signal?: AbortSignal): Promise<Buffer> {
	signal?.throwIfAborted();
	try {
		if (!/^\.pipaya\/uploads\/[a-f0-9]{6}-[\p{L}\p{N}._-]+$/u.test(ref.path) || !(ref.size > 0 && ref.size <= MAX_VIDEO_BYTES)) throw new Error();
		const path = resolve(cwd, ref.path);
		// Bind new references to the actual upload directory. Legacy notes require the literal location.
		const root = await realpath(dirname(path));
		if (!isInside(await realpath(cwd), root)) throw new Error();
		if (ref.uploadRoot ? hash(root) !== ref.uploadRoot : root !== resolve(await realpath(cwd), dirname(ref.path))) throw new Error();
		const file = await open(resolve(root, basename(ref.path)), constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
		try {
			const stat = await file.stat();
			if (!stat.isFile() || stat.size !== ref.size) throw new Error();
			const bytes = Buffer.alloc(ref.size);
			for (let offset = 0; offset < bytes.length;) {
				signal?.throwIfAborted();
				const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
				if (!bytesRead) throw new Error();
				offset += bytesRead;
			}
			if (hash(bytes) !== ref.digest) throw new Error();
			return bytes;
		} finally { await file.close(); }
	} catch {
		signal?.throwIfAborted();
		throw badRequest(`Invalid media attachment #file${ref.n}: missing or changed. Attach it again.`);
	}
}
