import { tick } from "svelte";
import type { ChatState } from "./chat.svelte";

type History = Pick<ChatState, "hasEarlier" | "historyStart" | "earlierRevision" | "earlierFailed" | "loadEarlier">;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** A chat that is still syncing refuses to page back: ask again for about two seconds before giving up. */
const MAX_IDLE = 20;

/** Page a transcript back until message `seq` is loaded. False when it cannot be reached or `alive` turned false. */
export async function loadBackTo(chat: History, seq: number, alive: () => boolean, pause = wait): Promise<boolean> {
	let idle = 0;
	while (alive() && chat.hasEarlier && chat.historyStart > seq) {
		const before = chat.earlierRevision;
		await chat.loadEarlier();
		await tick();
		if (chat.earlierFailed) return false;
		if (before === chat.earlierRevision) {
			if (++idle >= MAX_IDLE) return false;
			await pause(100);
			continue;
		}
		idle = 0;
		await pause(16); // let the page paint between two steps of a long way back
	}
	return alive() && chat.historyStart <= seq;
}

/** The transcript row holding message `seq`: a reply's row carries the seq of its first message. */
export function rowOfSeq(root: ParentNode, seq: number): HTMLElement | null {
	let found: HTMLElement | null = null;
	for (const el of root.querySelectorAll<HTMLElement>(".unit[data-seq]")) if (Number(el.dataset.seq) <= seq) found = el;
	return found;
}
