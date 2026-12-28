import type { ChatState } from "./chat.svelte";

type History = Pick<ChatState, "historyBusy" | "readAt">;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Wait briefly for the initial snapshot, then read the target directly, not the intervening pages. */
export async function loadBackTo(chat: History, seq: number, alive: () => boolean, pause = wait): Promise<boolean> {
	for (let idle = 0; chat.historyBusy && alive(); idle++) {
		if (idle >= 20) return false;
		await pause(100);
	}
	return alive() && chat.readAt(seq, alive);
}

/** The transcript row holding message `seq`: a reply's row carries the seq of its first message. */
export function rowOfSeq(root: ParentNode, seq: number): HTMLElement | null {
	let found: HTMLElement | null = null;
	for (const el of root.querySelectorAll<HTMLElement>(".unit[data-seq]")) if (Number(el.dataset.seq) <= seq) found = el;
	return found;
}
