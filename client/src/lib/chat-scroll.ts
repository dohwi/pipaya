export interface ReadingPosition {
	key: string;
	offset: number;
	below: number;
	/** How much history to fetch if the transcript was evicted from the cache. */
	depth?: number;
}

export const MAX_MESSAGE_SCROLL = 500;

/**
 * Where each session's reader left the message list: row at the top, offset into it and fallback distance from the end.
 * Absent = parked at the bottom. Memory only; deleted sessions drop their entry via `forgetMessageScroll`.
 */
export const messageScroll = new Map<string, ReadingPosition>();

export function setMessageScroll(sessionId: string, position: ReadingPosition): void {
	if (!sessionId) return;
	messageScroll.delete(sessionId);
	messageScroll.set(sessionId, position);
	while (messageScroll.size > MAX_MESSAGE_SCROLL) {
		const oldest = messageScroll.keys().next().value;
		if (oldest === undefined) break;
		messageScroll.delete(oldest);
	}
}

export function forgetMessageScroll(sessionId: string): void {
	if (!sessionId) return;
	messageScroll.delete(sessionId);
}
