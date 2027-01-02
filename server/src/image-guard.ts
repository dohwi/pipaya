import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { hasImageEnd, sniffImage } from "./image-file.ts";
import { DEFAULT_LIMITS, type ResizeLimits } from "./image-resize-core.ts";
import { resizeImage } from "./image-resize.ts";

type Block = { type?: string; data?: string; mimeType?: string; [k: string]: unknown };

/** Result per picture (keyed by a cheap fingerprint), so a long history is not decoded again on every turn. `null` means already within limits. */
const cache = new Map<string, Block | null>();
const CACHE_MAX = 200;
// The count alone allowed ~900 MiB of base64. Keep only conversion data, never the caller’s metadata.
const CACHE_BYTES = 32 * 1024 * 1024;
let cacheBytes = 0;

// Live transcripts reuse image blocks. Only memoize the hash, not validation or
// converted bytes: data can be replaced in place, and model limits can change.
const hashes = new WeakMap<Block, { data: string; hash: ReturnType<typeof Bun.hash> }>();
function imageHash(block: Block, data: string) {
	const cached = hashes.get(block);
	if (cached?.data === data) return cached.hash;
	const hash = Bun.hash(data);
	hashes.set(block, { data, hash });
	return hash;
}

const placeholder = (why: string): Block => ({ type: "text", text: `[image omitted: ${why}]` });

function remember(key: string, val: Block | null): void {
	const drop = (k: string) => {
		cacheBytes -= cache.get(k)?.data?.length ?? 0;
		cache.delete(k);
	};
	if (cache.has(key)) drop(key);
	const bytes = val?.data?.length ?? 0;
	if (bytes > CACHE_BYTES) return;
	while (cache.size >= CACHE_MAX || cacheBytes + bytes > CACHE_BYTES) drop(cache.keys().next().value!);
	cache.set(key, val);
	cacheBytes += bytes;
}

async function fit(block: Block, limits: ResizeLimits, signal?: AbortSignal): Promise<Block> {
	const data = block.data;
	if (typeof data !== "string" || !data) return placeholder("missing image data");
	if (signal?.aborted) return block;

	const key = `${limits.maxWidth}x${limits.maxHeight}:${limits.maxBytes}:${limits.jpegQuality}:${data.length}:${imageHash(block, data)}`;
	if (cache.has(key)) {
		const hit = cache.get(key) ?? null;
		cache.delete(key);
		cache.set(key, hit);
		return hit ? (hit.type === "image" ? { ...block, ...hit } : { ...hit }) : block;
	}

	const bytes = Buffer.from(data, "base64");
	const info = sniffImage(bytes);
	if (info && !hasImageEnd(bytes, info.mimeType)) {
		const note = placeholder("truncated or malformed image data");
		remember(key, note);
		return { ...note };
	}
	const oversize = !info?.width || !info.height || info.width > limits.maxWidth || info.height > limits.maxHeight || data.length >= limits.maxBytes;
	if (!oversize) {
		remember(key, null);
		return block;
	}

	const resized = await resizeImage(bytes, limits, signal);
	if (!resized && signal?.aborted) return block;
	const out: Block = resized
		? { type: "image", data: resized.data, mimeType: resized.mimeType }
		: placeholder(`${info?.width ?? "?"}x${info?.height ?? "?"} picture could not be resized to fit the model's limits`);
	remember(key, out);
	return resized ? { ...block, ...out } : { ...out };
}

/** Note that replaces a picture left out of a request after the provider refused the request's pictures. */
export const OMITTED_IMAGE_NOTE = "[image omitted: an earlier picture was left out of this request because the provider refused the request size or its pictures]";

/**
 * A stable name for the n-th picture of a message, the same whichever projection the message came from (a fresh object
 * after compaction, a goal-note copy …): role, timestamp, tool call, the picture's position and a hash of its bytes,
 * never object identity. Two different pictures sent in the same millisecond with the same size still differ.
 */
function imageKey(m: AgentMessage, ordinal: number, block: Block): string {
	const data = block.data;
	const r = m as { role?: unknown; timestamp?: unknown; toolCallId?: unknown };
	const bytes = typeof data === "string" ? `${data.length}:${imageHash(block, data).toString(36)}` : "0";
	return `${String(r.role ?? "")}@${String(r.timestamp ?? "")}#${String(r.toolCallId ?? "")}:${ordinal}:${bytes}`;
}

/** Every inline picture's key, in order. */
export function imageKeys(messages: readonly AgentMessage[]): string[] {
	const keys: string[] = [];
	for (const m of messages) {
		const content = (m as { content?: unknown }).content;
		if (!Array.isArray(content)) continue;
		let ordinal = 0;
		for (const c of content as Block[]) if (c?.type === "image") keys.push(imageKey(m, ordinal++, c));
	}
	return keys;
}

function lastUserIndex(messages: readonly AgentMessage[]): number {
	for (let i = messages.length - 1; i >= 0; i--) if (messages[i]?.role === "user") return i;
	return -1;
}

/**
 * The user messages of the exchange still in progress, which keep their pictures: the latest user message, and every
 * user message after the last reply that did not end in a tool call (the prompt that started this run and anything
 * steered in since).
 */
function protectedIndices(messages: readonly AgentMessage[]): Set<number> {
	const out = new Set<number>();
	const last = lastUserIndex(messages);
	if (last >= 0) out.add(last);
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i] as { role?: string; stopReason?: string };
		// Within a run every reply ends in a tool call; any other ending (done, cut off, failed) closed an earlier run.
		if (m.role === "assistant" && m.stopReason !== "toolUse") break;
		if (m.role === "user") out.add(i);
	}
	return out;
}

/**
 * Pictures that may be left out of a request, oldest first: every inline picture except the ones the user attached in
 * the exchange still in progress (what they are asking about) and the ones already in `omitted`.
 */
export function omittableImageKeys(messages: readonly AgentMessage[], omitted: ReadonlySet<string> = new Set()): string[] {
	const keep = protectedIndices(messages);
	const keys: string[] = [];
	messages.forEach((m, i) => {
		if (keep.has(i)) return;
		const content = (m as { content?: unknown }).content;
		if (!Array.isArray(content)) return;
		let ordinal = 0;
		for (const c of content as Block[]) {
			if (c?.type !== "image") continue;
			const key = imageKey(m, ordinal++, c);
			if (!omitted.has(key)) keys.push(key);
		}
	});
	return keys;
}

/**
 * Replaces the pictures named in `omitted` with a short text note, in a copy: messages and tool call/result pairs stay
 * where they are, and the stored history is left untouched. The user messages of the exchange in progress are never
 * touched, whatever the set says. Returns the same array when nothing matched.
 */
export function omitImages(messages: AgentMessage[], omitted: ReadonlySet<string>): AgentMessage[] {
	if (omitted.size === 0) return messages;
	const keep = protectedIndices(messages);
	let changed = false;
	const out = messages.map((m, i) => {
		if (keep.has(i)) return m;
		const content = (m as { content?: unknown }).content;
		if (!Array.isArray(content) || !content.some((c) => (c as Block)?.type === "image")) return m;
		let ordinal = 0;
		let touched = false;
		const next = (content as Block[]).map((c) => {
			if (c?.type !== "image") return c;
			if (!omitted.has(imageKey(m, ordinal++, c))) return c;
			touched = true;
			return { type: "text", text: OMITTED_IMAGE_NOTE } as Block;
		});
		if (!touched) return m;
		changed = true;
		return { ...m, content: next } as AgentMessage;
	});
	return changed ? out : messages;
}

/**
 * Last line of defence before a request: every picture in the conversation (attachments, tool results, generated
 * images, and ones stored by older versions) is brought within the pixel and size limits. Providers reject the whole
 * request with a 400 when one picture is too large, and the same history is resent on every retry, so a single big
 * picture would otherwise keep a session failing for good. The stored history is left untouched.
 */
export async function fitImagesInContext(messages: AgentMessage[], limits: Partial<ResizeLimits> = {}, signal?: AbortSignal): Promise<AgentMessage[]> {
	// A model may allow more, but providers reject many-image requests above 3000px per side: never exceed the default.
	const lim: ResizeLimits = { ...DEFAULT_LIMITS, ...limits };
	lim.maxWidth = Math.min(lim.maxWidth, DEFAULT_LIMITS.maxWidth);
	lim.maxHeight = Math.min(lim.maxHeight, DEFAULT_LIMITS.maxHeight);
	lim.maxBytes = Math.min(lim.maxBytes, DEFAULT_LIMITS.maxBytes);
	let changed = false;
	const out: AgentMessage[] = [];
	for (const m of messages) {
		const content = (m as { content?: unknown }).content;
		if (!Array.isArray(content) || !content.some((c) => (c as Block)?.type === "image")) {
			out.push(m);
			continue;
		}
		const next: Block[] = [];
		let touched = false;
		for (const c of content as Block[]) {
			if (c?.type !== "image") { next.push(c); continue; }
			const fitted = await fit(c, lim, signal);
			if (fitted !== c) touched = true;
			next.push(fitted);
		}
		if (touched) { changed = true; out.push({ ...m, content: next } as AgentMessage); } else out.push(m);
	}
	return changed ? out : messages;
}
