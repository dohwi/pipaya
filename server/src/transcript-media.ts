import { localPath, resultLinks, targetsOf } from "./shared/result-links.ts";
import type { SessionStore } from "./store.ts";
import { FILES_OPEN, mimeOf } from "./uploads.ts";

export interface TranscriptMedia {
	seq: number;
	role: "user" | "assistant";
	kind: "image" | "video";
	mimeType: string;
	name: string;
	ts: number;
	/** A file the session's file route can read. */
	path?: string;
	/** Position among the message's inline images, when the bytes live in the transcript itself. */
	image?: number;
}

export interface TranscriptResult {
	seq: number;
	ts: number;
	/** The link target as the reply wrote it: `./a.md`, `a%20b.ts#L42`, `/tmp/x.log` or `docs/`. The client parses the rest. */
	href: string;
}

type Block = { type?: string; text?: unknown; data?: unknown; mimeType?: unknown };
const PAGE_ITEMS = 60;

const kindOf = (mimeType: string): "image" | "video" | null =>
	mimeType.startsWith("image/") ? "image" : mimeType.startsWith("video/") ? "video" : null;
const nameOf = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? path;

/** Pictures and videos a reply shows inline: Markdown images and links to server files, outside code. */
export function linkedMedia(text: string): string[] {
	const out = new Set<string>();
	for (const href of targetsOf(text)) {
		const path = localPath(href);
		if (path && kindOf(mimeOf(path))) out.add(path);
	}
	return [...out];
}

/** The media one message shows, in display order. Tool output and hidden blocks are left out. */
export function mediaOf(row: { seq: number; role: string; message: unknown }): TranscriptMedia[] {
	if (row.role !== "user" && row.role !== "assistant") return [];
	const role: TranscriptMedia["role"] = row.role;
	const msg = row.message as { content?: unknown; timestamp?: unknown };
	const blocks: Block[] = Array.isArray(msg.content) ? msg.content : [{ type: "text", text: msg.content }];
	const base = { seq: row.seq, role, ts: typeof msg.timestamp === "number" ? msg.timestamp : 0 };
	const out: TranscriptMedia[] = [];
	const paths = new Set<string>();
	const addFile = (path: string, name = nameOf(path)) => {
		const mimeType = mimeOf(path);
		const kind = kindOf(mimeType);
		if (!kind || paths.has(path)) return;
		paths.add(path);
		out.push({ ...base, kind, mimeType, name, path });
	};
	let image = 0;
	for (const b of blocks) {
		if (b?.type === "image") {
			const n = image++;
			if (role === "user" && typeof b.data === "string" && b.data) out.push({ ...base, kind: "image", mimeType: String(b.mimeType ?? "image/png"), name: `image-${n + 1}`, image: n });
			continue;
		}
		if (b?.type !== "text" || typeof b.text !== "string") continue;
		if (b.text.startsWith(FILES_OPEN)) {
			try {
				const files: unknown = JSON.parse(b.text.slice(FILES_OPEN.length, b.text.indexOf("</pipaya-files>")));
				if (Array.isArray(files)) for (const f of files) if (typeof f?.path === "string") addFile(f.path, typeof f.name === "string" ? f.name : undefined);
			} catch { /* an unreadable note has no cards in the chat either */ }
		} else if (role === "assistant" && !b.text.startsWith("<pipaya-")) for (const path of linkedMedia(b.text)) addFile(path);
	}
	return out;
}

/** Newest message first. A message is never split over two pages, and a page reads a bounded number of rows. */
async function pageTranscript<T>(store: SessionStore, id: string, before: number | undefined, users: boolean, itemsOf: (row: { seq: number; role: string; message: unknown }) => T[], cancelled: () => boolean) {
	const items: T[] = [];
	let cursor = before;
	let yieldAt = performance.now() + 4;
	for (let page = 0; page < 32 && !cancelled(); page++) {
		const rows = store.chatRows(id, cursor, 16, users);
		for (const row of rows) {
			cursor = row.seq;
			items.push(...itemsOf(row));
			if (items.length >= PAGE_ITEMS) return { items, before: cursor || null };
		}
		if (rows.length < 16 || !cursor) return { items, before: null };
		if (performance.now() >= yieldAt) {
			await Bun.sleep(0);
			yieldAt = performance.now() + 4;
		}
	}
	return { items, before: cursor ?? null };
}

/** The pictures and videos a conversation shows, newest message first. */
export const transcriptMedia = (store: SessionStore, id: string, before?: number, cancelled = () => false) =>
	pageTranscript<TranscriptMedia>(store, id, before, true, mediaOf, cancelled);

/** The files and folders one reply links to, in display order. Nothing is read from disk. */
export function resultsOf(row: { seq: number; role: string; message: unknown }): TranscriptResult[] {
	if (row.role !== "assistant") return [];
	const msg = row.message as { content?: unknown; timestamp?: unknown };
	const blocks: Block[] = Array.isArray(msg.content) ? msg.content : [{ type: "text", text: msg.content }];
	const seq = row.seq;
	const ts = typeof msg.timestamp === "number" ? msg.timestamp : 0;
	const out: TranscriptResult[] = [];
	const seen = new Set<string>();
	for (const b of blocks) {
		// Pipaya's own notes (attachment cards, system hints) are metadata, not links the reply wrote.
		if (b?.type !== "text" || typeof b.text !== "string" || b.text.startsWith("<pipaya-")) continue;
		for (const href of resultLinks(b.text)) {
			if (seen.has(href)) continue;
			seen.add(href);
			out.push({ seq, ts, href });
		}
	}
	return out;
}

/** The files and folders a conversation links to, newest message first, paged like `transcriptMedia`. */
export const transcriptResults = (store: SessionStore, id: string, before?: number, cancelled = () => false) =>
	pageTranscript<TranscriptResult>(store, id, before, false, resultsOf, cancelled);

/** Bytes of the `index`-th inline image of a user message. */
export function transcriptImage(store: SessionStore, id: string, seq: number, index: number): { bytes: Buffer; mimeType: string } | null {
	const row = store.messages(id, { after: seq - 1, limit: 1 })[0];
	if (!row || row.seq !== seq || row.role !== "user") return null;
	const content = (row.message as { content?: unknown }).content;
	const block = Array.isArray(content) ? (content as Block[]).filter((b) => b?.type === "image")[index] : undefined;
	const mimeType = String(block?.mimeType ?? "");
	if (typeof block?.data !== "string" || !mimeType.startsWith("image/")) return null;
	return { bytes: Buffer.from(block.data, "base64"), mimeType };
}
