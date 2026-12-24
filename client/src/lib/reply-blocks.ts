import type { AssistantBlock, Step, StopReason } from "./types";

type ToolBlock = Extract<AssistantBlock, { type: "tool" }>;
export type Segment = { kind: "subagent"; call: ToolBlock; children: ToolBlock[]; i: number } | { kind: "text"; text: string; i: number } | { kind: "work"; steps: Step[]; i: number };

/**
 * A reply's blocks as the rows it renders: text keeps its place, and the thoughts and tool calls between two pieces of
 * text share one work box. `i` is the block's index, a stable key while the reply streams (-1 = the stand-in box).
 * While `live` and nothing has arrived yet, an empty work box stands in for "the agent is thinking".
 *
 * `prev` is the last result for the same reply: a segment that did not change is handed back as the same object, so
 * while a reply streams only its newest segment is new and the work boxes above it do not recompute anything.
 */
export function segmentsOf(blocks: readonly AssistantBlock[], live: boolean, prev: readonly Segment[] = []): Segment[] {
	const out: Segment[] = [];
	// A child can arrive before its parent, or after text split their work into different boxes.
	// Orphans stay visible. Nested helpers fold into the nearest top-level helper in this reply.
	const tools = new Map(blocks.flatMap(b => b.type === "tool" ? [[b.id, b] as const] : []));
	const grouped = new Map<string, ToolBlock[]>();
	const folded = new Set<ToolBlock>();
	for (const b of tools.values()) {
		let parent = b.args.acpParentId;
		if (typeof parent !== "string") continue;
		const visited = new Set([b.id]);
		let root: ToolBlock | undefined;
		while (typeof parent === "string" && visited.size <= 32 && !visited.has(parent)) {
			const owner = tools.get(parent);
			if (owner?.name !== "subagent") break;
			visited.add(parent); root = owner; parent = owner.args.acpParentId;
		}
		if (!root || visited.size > 32 || (typeof parent === "string" && visited.has(parent))) continue;
		const children = grouped.get(root.id) ?? [];
		children.push(b); grouped.set(root.id, children); folded.add(b);
	}
	blocks.forEach((block, i) => {
		if (block.type === "tool" && folded.has(block)) return;
		if (block.type === "tool" && block.name === "subagent") return void out.push({ kind: "subagent", call: block, children: grouped.get(block.id) ?? [], i });
		// An empty block only holds its index while a reply streams (chat.svelte.ts): no row of its own, no split work box.
		if (block.type === "text" && !block.text && i < blocks.length - 1) return;
		if (block.type === "text") return void out.push({ kind: "text", text: block.text, i });
		const step: Step = block.type === "thinking" ? { kind: "think", text: block.text, done: block.done } : { kind: "tool", id: block.id, name: block.name, args: block.args };
		const last = out[out.length - 1];
		if (last?.kind === "work") last.steps.push(step);
		else out.push({ kind: "work", steps: [step], i });
	});
	if (live && !out.length) out.push({ kind: "work", steps: [], i: -1 });
	return out.map((s, n) => (prev[n] && sameSegment(prev[n], s) ? prev[n] : s));
}

/**
 * Which work box of a streaming reply is live (-1: none). Normally the newest segment, while it is a work box. An agent
 * CLI can write text while a call it started still runs (some narrate the command they just launched); then the
 * newest work box that still has a running call stays live, so the reply does not look stopped under the new text.
 */
export function liveSegment(segments: readonly Segment[], live: boolean, running: (id: string) => boolean): number {
	if (!live || !segments.length) return -1;
	const last = segments.length - 1;
	if (segments[last]!.kind === "work") return last;
	for (let n = last - 1; n >= 0; n--) {
		const s = segments[n]!;
		if (s.kind === "work" && s.steps.some((st) => st.kind === "tool" && !!st.id && running(st.id))) return n;
	}
	return -1;
}

export type ToolStep = Extract<Step, { kind: "tool" }>;

/**
 * Calls still running under text the reply wrote after them, newest first. An agent CLI narrates ("Waiting for the
 * build") and then waits on a command it started earlier: the reply's bottom is finished text and looks stopped,
 * so these are named down there. Empty while the newest segment is a work box (it shows its own progress).
 */
export function runningUnderText(segments: readonly Segment[], live: boolean, running: (id: string) => boolean): ToolStep[] {
	if (!live || segments.at(-1)?.kind !== "text") return [];
	const out: ToolStep[] = [];
	for (let n = segments.length - 2; n >= 0; n--) {
		const s = segments[n]!;
		if (s.kind === "work") {
			for (let k = s.steps.length - 1; k >= 0; k--) {
				const st = s.steps[k]!;
				if (st.kind === "tool" && st.id && running(st.id)) out.push(st);
			}
		} else if (s.kind === "subagent" && running(s.call.id)) out.push({ kind: "tool", id: s.call.id, name: s.call.name, args: s.call.args });
	}
	return out;
}

const sameStep = (a: Step, b: Step): boolean =>
	a.kind === "think" ? b.kind === "think" && a.text === b.text && a.done === b.done : b.kind === "tool" && a.id === b.id && a.name === b.name && a.args === b.args;

function sameSegment(a: Segment, b: Segment): boolean {
	if (a.i !== b.i) return false;
	if (a.kind === "subagent") return b.kind === "subagent" && a.call === b.call && a.children.length === b.children.length && a.children.every((child, i) => child === b.children[i]);
	if (a.kind === "text") return b.kind === "text" && a.text === b.text;
	return b.kind === "work" && a.steps.length === b.steps.length && a.steps.every((s, k) => sameStep(s, b.steps[k]!));
}

/** The text of a reply, the way "copy" and "reply" take it: its text blocks only, a blank line apart. */
export const plainTextOf = (blocks: readonly AssistantBlock[]): string =>
	blocks
		.filter((b): b is Extract<AssistantBlock, { type: "text" }> => b.type === "text")
		.map((b) => b.text)
		.join("\n\n");

export type ReplyInterrupt = "error" | "aborted" | "incomplete" | "cut" | "reasoningCut" | null;

/** Whether the conversation is in a state that can accept a "continue/retry" action right now. */
export function canContinueRun(state: {
	ready: boolean;
	running: boolean;
	retrying: boolean;
	compacting: boolean;
	closed: boolean;
}): boolean {
	return state.ready && !state.running && !state.retrying && !state.compacting && !state.closed;
}

/** True when the conversation is confirmed idle right after a persisted user prompt without any reply. */
export function hasUnansweredPrompt(
	lastItem: { kind: string; seq?: number | null } | undefined,
	canContinue: boolean,
	sending: boolean,
	settled = true,
): boolean {
	return canContinue && settled && !sending && lastItem?.kind === "user" && typeof lastItem.seq === "number";
}

/** What a finished reply offers below it. Only the newest reply, and only once it has stopped, can be acted on. */
export function replyActions(
	tail: { stopReason: StopReason; blocks?: readonly AssistantBlock[] } | undefined,
	last: boolean,
	live: boolean,
	canContinue = true,
): { retry: boolean; cut: boolean; resume: boolean; interrupt: ReplyInterrupt } {
	const settled = !!tail && !live;
	// The token limit ended the text mid-way. (A cut tool call never ends a run: the agent fails it and goes on.)
	const cut = settled && tail.stopReason === "length";
	// A configured thinking level or a blank reply alone is not evidence of reasoning.
	const reasoningOnly = cut && tail.blocks?.some(b => b.type === "thinking" && b.text.trim()) &&
		!tail.blocks.some(b => b.type === "tool" || (b.type === "text" && b.text.trim()));
	// A tool-use turn at the very end with no following reply means the loop stopped before the model could continue
	// (for example after hitting a run limit and reloading, when the ephemeral notice is gone).
	const incomplete = settled && last && tail.stopReason === "toolUse";
	const interrupt: ReplyInterrupt = !settled
		? null
		: tail.stopReason === "error"
			? "error"
			: tail.stopReason === "aborted"
				? "aborted"
				: cut
					? (reasoningOnly ? "reasoningCut" : "cut")
					: incomplete
						? "incomplete"
						: null;
	return {
		retry: settled && last && canContinue && (tail.stopReason === "error" || tail.stopReason === "aborted" || tail.stopReason === "toolUse"),
		cut,
		resume: cut && last && canContinue,
		interrupt,
	};
}
