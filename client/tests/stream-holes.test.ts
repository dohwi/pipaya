import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { compileModule } from "svelte/compiler";
import ts from "typescript";
import type { Api } from "../src/lib/api";
import type { ChatState as ChatStateType } from "../src/lib/chat.svelte";
import type { PipayaEvent } from "../src/lib/types";
import { deriveLatestTurnEdits } from "../src/lib/workspace-edits";

let ChatState: typeof ChatStateType;
let dir: string;
beforeAll(async () => {
	// The real rune module, compiled with Svelte (same approach as wake-catchup.test.ts).
	dir = await mkdtemp(join(tmpdir(), "pipaya-stream-holes-"));
	const build = await Bun.build({
		entrypoints: [resolve("src/lib/chat.svelte.ts")], target: "bun",
		plugins: [{ name: "runes", setup(builder) {
			builder.onLoad({ filter: /\.svelte\.ts$/ }, async ({ path }) => {
				const source = ts.transpileModule(await Bun.file(path).text(), {
					compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
				}).outputText;
				return { contents: compileModule(source, { filename: path, generate: "client" }).js.code, loader: "js" };
			});
		} }],
	});
	if (!build.success) throw new Error(build.logs.join("\n"));
	const file = join(dir, "chat.mjs");
	await writeFile(file, await build.outputs[0]!.text());
	ChatState = (await import(file)).ChatState;
});
afterAll(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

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
