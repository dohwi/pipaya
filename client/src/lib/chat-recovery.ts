import type { ChatState } from "./chat.svelte";

// A cursor reset invalidates every cached transcript, including those hidden behind other panes.
// Keep the objects (drafts, local sends and scroll anchors); only visible ones need sockets now.
type Recovery = { start: number; loaded?: boolean; pending?: Promise<void>; delay: number; timer?: ReturnType<typeof setTimeout> };
const stale = new WeakMap<ChatState, Recovery>();

export function invalidateChat(chat: ChatState) {
	clearTimeout(stale.get(chat)?.timer);
	stale.set(chat, { start: chat.historyStart, delay: 1000 });
}

/** ChatState.load keeps old data on failure. Its status callback, not `ready`, confirms a fresh snapshot. */
export function chatRecovered(chat: ChatState) {
	const state = stale.get(chat);
	if (state?.pending) state.loaded = true;
}

export function recoverChat(chat: ChatState, current: () => boolean, sending: () => boolean): Promise<void> | undefined {
	const state = stale.get(chat);
	if (!state) return;
	if (state.pending) return state.pending;
	clearTimeout(state.timer);
	const refresh = async () => {
		if (!current() || sending()) return;
		if (!state.loaded) await chat.load({ readingDepth: Math.min(5000, chat.historyTail - state.start + 128) });
		if (!state.loaded || chat.notFound) return;
		// A long absence may exceed the normal tail window. Restore the old reading range, not just the last page.
		while (chat.hasEarlier && chat.historyStart > state.start && chat.historyTail - chat.historyStart < 4999) {
			if (!current() || stale.get(chat) !== state) return;
			const before = chat.historyStart;
			await chat.loadEarlier();
			if (chat.historyStart >= before) return;
		}
		if (stale.get(chat) === state) stale.delete(chat);
	};
	return state.pending = refresh().finally(() => {
		state.pending = undefined;
		if (stale.get(chat) !== state || !current() || chat.notFound) return;
		state.timer = setTimeout(() => {
			if (stale.get(chat) === state && current()) void recoverChat(chat, current, sending);
		}, state.delay);
		state.delay = Math.min(10_000, state.delay * 2);
	});
}
