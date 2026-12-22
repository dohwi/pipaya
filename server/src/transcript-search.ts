import type { SessionStore } from "./store.ts";

export type TranscriptRole = "user" | "assistant" | "toolResult";
export interface TranscriptHit { seq: number; role: TranscriptRole; snippet: string }

/** Return at most one short excerpt per message. Never search image data, metadata or private model blocks. */
export function excerpt(content: unknown, needle: string): string | null {
	const blocks = typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
	for (const block of blocks) {
		if (block?.type !== "text" || typeof block.text !== "string" || block.text.startsWith("<pipaya-")) continue;
		const text: string = block.text;
		const at = text.toLowerCase().indexOf(needle);
		if (at < 0) continue;
		const start = Math.max(0, at - 48);
		const end = at + Math.min(needle.length, 128) + 64;
		return (start ? "…" : "") + text.slice(start, end).replace(/\s+/g, " ") + (end < text.length ? "…" : "");
	}
	return null;
}

/** Cursor pages bound the work even when a large transcript has no hits. */
export async function searchTranscript(store: SessionStore, id: string, query: string, role?: TranscriptRole, before?: number, cancelled = () => false) {
	const needle = query.trim().toLowerCase();
	const hits: TranscriptHit[] = [];
	let cursor = before;
	if (!needle) return { hits, before: null };
	for (let page = 0; page < 32 && !cancelled(); page++) {
		const rows = store.messages(id, { tail: 16, before: cursor });
		for (const row of rows.reverse()) {
			cursor = row.seq;
			if (role && row.role !== role) continue;
			if (row.role !== "user" && row.role !== "assistant" && row.role !== "toolResult") continue;
			const snippet = excerpt((row.message as { content?: unknown }).content, needle);
			if (snippet) hits.push({ seq: row.seq, role: row.role, snippet });
			if (hits.length === 30) return { hits, before: cursor || null };
		}
		if (rows.length < 16 || !cursor) return { hits, before: null };
		await Bun.sleep(0);
	}
	return { hits, before: cursor ?? null };
}
