import { t } from "./i18n";

export type QueuedItem = { clientRequestId?: string; mode: "steer" | "follow_up"; text: string; deferred?: boolean };
export type QueuedView = QueuedItem & { n: number };

/** Delivery order: steers go into the running turn first, then queued follow-ups. `n` counts per mode, from 1. */
export function orderQueued<T extends QueuedItem>(items: readonly T[]): (T & { n: number })[] {
	let s = 0;
	let f = 0;
	const numbered = items.map((q) => ({ ...q, n: q.mode === "steer" ? ++s : ++f }));
	return [...numbered.filter((q) => q.mode === "steer"), ...numbered.filter((q) => q.mode !== "steer")];
}

/**
 * The rows of the queue in delivery order, each with a number and a key that survives its neighbours leaving.
 *
 * The number is the row's place (1, 2, 3) and keying the `{#each}` by it made every row after a removed one a new row: its
 * text slid nowhere and its exit never played, and two rows of the same text collided under one key. The key is what the row
 * is — mode, whether the server defers it, its text, and which occurrence of that it is (counted in the order the messages
 * were queued, so the display order does not enter into it).
 */
export function keyedQueued(items: readonly QueuedItem[]): (QueuedView & { key: string })[] {
	const seen = new Map<string, number>();
	const rows = items.map((q) => {
		const base = q.clientRequestId ? `request:${q.clientRequestId}` : `${q.mode}\u0000${q.deferred ? "deferred" : ""}\u0000${q.text}`;
		const occurrence = (seen.get(base) ?? 0) + 1;
		seen.set(base, occurrence);
		return { ...q, key: `${base}\u0000${occurrence}` };
	});
	return orderQueued(rows);
}

/**
 * What a waiting message says, without the blocks the server adds for the model (`<pipaya-hint>…</pipaya-hint>` after an
 * `@name`, `<pipaya-schedule>…`): the server joins every text part of a queued message, the bubble later hides them.
 * The raw text stays the key for taking the message back (the server matches it exactly).
 */
export const queuedShown = (text: string): string => text.replace(/<pipaya-([a-z-]+)>[\s\S]*?<\/pipaya-\1>/g, "").trimEnd();

/**
 * One stream event applied to a session's waiting messages (the rules ChatState and the graph view share):
 * `message_queued` adds, `message_dequeued` takes one back, a delivered user message removes the one it was (a steer
 * first when both modes hold the same text: steers go in first), and the end of a run drops what it did not take, except
 * a queue explicitly preserved on pause or what the server holds for after it (`deferred`, unless the run was stopped). Returns the list to keep (the same one
 * when nothing changed).
 */
export function applyQueueEvent(items: QueuedItem[], type: string, d: Record<string, unknown>): QueuedItem[] {
	switch (type) {
		case "queue_recovery":
			return d.reset ? [] : items;
		case "queue_changed": {
			const index = (text: unknown) => items.findIndex(q => !q.deferred && q.mode === d.mode && q.text === text && (text !== d.text || !d.clientRequestId || q.clientRequestId === d.clientRequestId));
			const i = index(d.text);
			if (i < 0) return items;
			const next = items.slice();
			if (d.target === "steer" || d.target === "follow_up") {
				next.splice(i, 1);
				next.push({ ...items[i]!, mode: d.target });
				return next;
			}
			if (typeof d.replacement === "string") next[i] = { ...items[i]!, text: d.replacement };
			else {
				const j = index(d.swap);
				if (j < 0) return items;
				next[i] = items[j]!;
				next[j] = items[i]!;
			}
			return next;
		}
		case "message_queued":
			return [...items, { ...(typeof d.clientRequestId === "string" ? { clientRequestId: d.clientRequestId } : {}), mode: d.mode === "steer" ? "steer" : "follow_up", text: String(d.text ?? ""), ...(d.deferred ? { deferred: true } : {}) }];
		case "message_dequeued": {
			const i = items.findIndex((x) => (!d.clientRequestId || x.clientRequestId === d.clientRequestId) && x.mode === (d.mode === "steer" ? "steer" : "follow_up") && x.text === String(d.text ?? "") && !!x.deferred === !!d.deferred);
			return i < 0 ? items : [...items.slice(0, i), ...items.slice(i + 1)];
		}
		case "delivered": {
			const i = deliveredIndex(items, String(d.text ?? ""), d.clientRequestId);
			return i < 0 ? items : [...items.slice(0, i), ...items.slice(i + 1)];
		}
		case "run_finished":
			if (d.queuePreserved === true) return items;
			return items.filter((x) => x.deferred && d.status !== "aborted" && d.status !== "error");
		default:
			return items;
	}
}

/**
 * Which waiting message a delivered user message was: the same text, a steer first (steers go in first). The stored
 * message may carry what the server added after the typed text (`<pipaya-hint>`, a file note), so when nothing matches
 * exactly, the one it starts with counts.
 */
export function deliveredIndex<T extends { mode?: string; text: string; clientRequestId?: string }>(items: readonly T[], delivered: string, clientRequestId?: unknown): number {
	if (clientRequestId) {
		const identified = items.findIndex(item => item.clientRequestId === clientRequestId);
		if (identified >= 0) return identified;
	}
	// Older servers supplied an ID on delivery but not on admission. Only unkeyed rows may fall back to text.
	const text = delivered.trim();
	const pick = (same: (x: T) => boolean) => {
		const sq = items.findIndex((x) => x.mode === "steer" && (!clientRequestId || !x.clientRequestId) && same(x));
		return sq >= 0 ? sq : items.findIndex(x => (!clientRequestId || !x.clientRequestId) && same(x));
	};
	const exact = pick((x) => x.text.trim() === text);
	if (exact >= 0) return exact;
	let longest = 0;
	for (const item of items) {
		if (clientRequestId && item.clientRequestId) continue;
		const prefix = item.text.trim();
		if (prefix.length > longest && text.startsWith(prefix)) longest = prefix.length;
	}
	return longest ? pick(x => x.text.trim().length === longest && text.startsWith(x.text.trim())) : -1;
}

/**
 * Width of the numbered pills in front of queued messages and scheduled tasks: a glyph and two digits (measured 50px at 11px
 * mono with the badge's 8px padding). Wide enough for 10-99, so a row numbered 10 does not push its text 7px right of row 9.
 */
export const QUEUE_BADGE_W = 50;

export const queuedEmoji = (mode: QueuedItem["mode"]) => (mode === "steer" ? "⚡" : "⏳");
export const queuedTone = (mode: QueuedItem["mode"]) => (mode === "steer" ? "warn" : "info");
export const queuedLabel = (q: QueuedView) => `${queuedEmoji(q.mode)} ${q.mode === "steer" ? t("끼워 넣기") : t("대기열")} ${q.n}`;
