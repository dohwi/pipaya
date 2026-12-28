import { expect, test } from "bun:test";
import type { Api } from "../src/lib/api";
import type { ChatState as ChatStateType } from "../src/lib/chat.svelte";
import type { PipayaEvent } from "../src/lib/types";
import { deriveLatestTurnEdits } from "../src/lib/workspace-edits";
import { loadRunes } from "./compile-runes";

// The real rune module, compiled with Svelte: the holes this guards against only appear in the real reducer.
const { ChatState } = await loadRunes<typeof import("../src/lib/chat.svelte")>("chat.svelte");

const joined = async (streamingMessage: unknown) => {
	const chat = new ChatState("s", {
		tailMessages: async () => [], questions: async () => [], serverExtensionEntries: async () => [],
		getSession: async () => ({
			status: { running: true, compacting: false, pendingToolCalls: [], pendingQuestions: 0, queuedMessages: [], streamingMessage },
			chat: { hasEntries: false, hasCheckpoints: false, questions: [] }, usage: {},
		}),
	} as unknown as Api);
	await chat.load();
	return chat;
};
const send = (chat: ChatStateType, type: string, data: unknown) => chat.apply({ id: 0, sessionId: "s", type, ts: 1, data } as PipayaEvent);
const blocks = (chat: ChatStateType) => {
	const item = chat.items.at(-1);
	if (item?.kind !== "assistant") throw new Error("no reply");
	return Array.from(item.blocks);
};

test("a delta after an empty block in the snapshot lands in its own block", async () => {
	const chat = await joined({ role: "assistant", timestamp: 1, content: [{ type: "text", text: "" }, { type: "thinking", thinking: "a" }] });
	send(chat, "message_update", { event: { type: "thinking_delta", contentIndex: 1, delta: "b" } });
	send(chat, "message_update", { event: { type: "text_start", contentIndex: 2 } });
	expect(blocks(chat).map((b) => b?.type)).toEqual(["text", "thinking", "text"]);
	expect(blocks(chat)[1]).toMatchObject({ text: "ab" });
	expect(() => deriveLatestTurnEdits(chat, "/w")).not.toThrow();
});

test("a chat opened after an empty text and a call has no hole when the reply goes on", async () => {
	const chat = await joined({ role: "assistant", timestamp: 1, content: [{ type: "text", text: "" }, { type: "toolCall", id: "c", name: "read", arguments: {} }] });
	send(chat, "message_update", { event: { type: "text_start", contentIndex: 2 } });
	expect(() => deriveLatestTurnEdits(chat, "/w")).not.toThrow();
	expect(blocks(chat).map((b) => b?.type)).toEqual(["text", "tool", "text"]);
});

test("deltas that start past the first block leave no hole behind", async () => {
	const chat = await joined(null);
	send(chat, "message_update", { event: { type: "text_delta", contentIndex: 2, delta: "x" } });
	expect(blocks(chat).every(Boolean)).toBe(true);
	expect(() => deriveLatestTurnEdits(chat, "/w")).not.toThrow();
	expect(() => send(chat, "tool_execution_update", { toolCallId: "t", partialResult: null, args: { acpParentId: "p" } })).not.toThrow();
});
