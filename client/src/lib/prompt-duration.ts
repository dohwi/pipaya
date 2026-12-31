import type { AssistantItem, ToolRun, UserItem } from "./types";

export type TranscriptUnit =
	| { kind: "user"; item: Pick<UserItem, "ts" | "goal" | "switched"> }
	| { kind: "turn"; items: Pick<AssistantItem, "ts" | "durationMs" | "streaming" | "blocks">[] }
	| { kind: "notice" | "entry" | "workdir" | "settings" };

export interface PromptDuration {
	/** Wall-clock milliseconds from the prompt's timestamp to the end of its completed work. */
	elapsedMs: number;
	/** Epoch milliseconds when the work for this prompt finished. */
	endedAt: number;
}

/** From a prompt through its automatic continuations, stopping before the next independent prompt. */
export function promptDuration(
	span: readonly TranscriptUnit[],
	toolEnd: (id: string) => ToolRun["endedAt"],
	running: boolean,
): PromptDuration | undefined {
	const prompt = span[0];
	if (running || prompt?.kind !== "user" || !prompt.item.ts || prompt.item.ts <= 0) return undefined;
	let end = 0;
	for (const next of span) {
		if (next.kind !== "turn") continue;
		for (const part of next.items) {
			if (part.streaming) return undefined;
			end = Math.max(end, (part.ts || 0) + (part.durationMs ?? 0));
			for (const b of part.blocks) {
				if (b.type === "tool") end = Math.max(end, toolEnd(b.id) || 0);
			}
		}
	}
	return end > prompt.item.ts ? { elapsedMs: end - prompt.item.ts, endedAt: end } : undefined;
}
