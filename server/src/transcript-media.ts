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

type Block = { type?: string; text?: unknown; data?: unknown; mimeType?: unknown };
const PAGE_ITEMS = 60;

const kindOf = (mimeType: string): "image" | "video" | null =>
	mimeType.startsWith("image/") ? "image" : mimeType.startsWith("video/") ? "video" : null;
const nameOf = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? path;

/** Same rule as the client's `filePathOf`: no scheme, query or fragment, decoded. Null for anything that is not a server file. */
function localPath(href: string): string | null {
	let bare = href.replace(/^file:\/\/(?=\/)/i, "").replace(/[?#].*$/, "").replace(/^\.\//, "");
	if (/^\/[a-z]:[\\/]/i.test(bare)) bare = bare.slice(1);
	const drive = /^[a-z]:[\\/]/i.test(bare);
	if (!bare || bare.startsWith("//") || (!drive && /^[a-z][a-z0-9+.-]*:/i.test(bare))) return null;
	if (!drive && !bare.startsWith("/") && bare.split("/").includes("..")) return null;
	try { return decodeURIComponent(bare); } catch { return bare; }
}

/** Pictures and videos a reply shows inline: Markdown images and links to server files, outside code. */
export function linkedMedia(text: string): string[] {
	const prose = text.replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\1[`~]*[ \t]*$|$(?![\s\S]))/gm, "").replace(/(`+)(?!`)[^\n]*?[^`\n]\1(?!`)/g, "");
	const out = new Set<string>();
	for (const m of prose.matchAll(/\]\(\s*(?:<([^<>\n]+)>|((?:[^\s()\\]|\\.|\([^\s()]*\))+))(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/g)) {
		const path = localPath(m[1] ?? m[2]!.replace(/\\([()])/g, "$1"));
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
export async function transcriptMedia(store: SessionStore, id: string, before?: number, cancelled = () => false) {
	const items: TranscriptMedia[] = [];
	let cursor = before;
	for (let page = 0; page < 32 && !cancelled(); page++) {
		const rows = store.messages(id, { tail: 16, before: cursor });
		for (const row of rows.reverse()) {
			cursor = row.seq;
			items.push(...mediaOf(row));
			if (items.length >= PAGE_ITEMS) return { items, before: cursor || null };
		}
		if (rows.length < 16 || !cursor) return { items, before: null };
		await Bun.sleep(0);
	}
	return { items, before: cursor ?? null };
}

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
