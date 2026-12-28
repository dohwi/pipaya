import { expect, test } from "bun:test";
import { loadRunes } from "./compile-runes";
import type { Api } from "../src/lib/api";
import type { ChatState as ChatStateType } from "../src/lib/chat.svelte";

const { ChatState } = await loadRunes<typeof import("../src/lib/chat.svelte")>("chat.svelte", ["api", "i18n"]);

const setup = async () => {
	const chat = new ChatState("session", {
		tailMessages: async () => [], questions: async () => [], serverExtensionEntries: async () => [],
		getSession: async () => ({ status: { running: true, compacting: false, pendingToolCalls: [], pendingQuestions: 0, queuedMessages: [], streamingMessage: null }, context: { tokens: 10, contextWindow: 128000 }, usage: {} }),
	} as unknown as Api);
	await chat.load();
	return chat;
};
const send = (chat: ChatStateType, type: string, ts: number, data: unknown) => chat.apply({ id: 0, sessionId: "session", type, ts, data } as never);

test("the speed is live while thinking, and totals and cache move with every reply", async () => {
	const chat = await setup();
	const m = { role: "assistant", provider: "p", model: "live", content: [], stopReason: "pending", timestamp: 1 };
	send(chat, "message_start", 1000, { message: m });
	expect(chat.liveSpeed).toBeNull();
	for (let i = 0; i <= 10; i++) send(chat, "message_update", 5000 + i * 100, { event: { type: "thinking_delta", contentIndex: 0, delta: "a".repeat(20) } });
	expect(chat.liveSpeed).toBeCloseTo(90); // 200 characters/s x 0.45, the 4s wait left out
	const usage = { input: 20, output: 50, cacheRead: 80, cacheWrite: 0, totalTokens: 150, cost: 0, turns: 1 };
	send(chat, "message_end", 6100, { seq: 0, message: { ...m, stopReason: "stop", outputMs: 1000, usage: { ...usage, cost: { total: 0 } } }, usage });
	expect(chat.liveSpeed).toBeNull();
	expect(chat.usage).toMatchObject({ cacheRead: 80, turns: 1 });
	expect(chat.items.at(-1)).toMatchObject({ outputMs: 1000, streaming: false });
});
