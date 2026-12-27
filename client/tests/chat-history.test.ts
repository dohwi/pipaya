import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { compileModule } from "svelte/compiler";
import ts from "typescript";
import type { Api, StoredMessage } from "../src/lib/api";
import type { ChatState as ChatStateType } from "../src/lib/chat.svelte";
import { loadBackTo } from "../src/lib/chat-history";

let ChatState: typeof ChatStateType;
let dir: string;
beforeAll(async () => {
	// Compile the real rune module with Svelte, rather than substituting fake $state globals.
	dir = await mkdtemp(join(tmpdir(), "pipaya-jump-"));
	const build = await Bun.build({
		entrypoints: [resolve("src/lib/chat.svelte.ts")], target: "bun",
		plugins: [{ name: "runes", setup(builder) {
			builder.onLoad({ filter: /chat\.svelte\.ts$/ }, async ({ path }) => {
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

const alive = () => true;
const image = { type: "image", data: "png", mimeType: "image/png" } as const;
const history = Array.from({ length: 10_000 }, (_, seq): StoredMessage => {
	const timestamp = seq + 1;
	const text = { type: "text", text: String(seq) } as const;
	if (seq === 5001) return { seq, createdAt: timestamp, message: { role: "assistant", timestamp, stopReason: "toolUse", content: [{ type: "toolCall", name: "read", arguments: {}, id: "call" }] } };
	if (seq === 5002) return { seq, createdAt: timestamp, deferredTextBytes: 6000, message: { role: "toolResult", timestamp, toolCallId: "call", toolName: "read", isError: false, content: [] } };
	return { seq, createdAt: timestamp, message: seq % 2
		? { role: "assistant", timestamp, stopReason: "stop", content: [text] }
		: { role: "user", timestamp, content: seq === 0 ? [text, image] : [text] } };
});

async function setup() {
	const reads: number[] = [];
	const api = {
		getSession: async () => ({ status: { running: false, pendingToolCalls: [], pendingQuestions: 0 } }),
		async tailMessages(_id: string, n: number, before = history.length) {
			let start = Math.max(0, before - n);
			while (start > 0 && history[start]!.message.role !== "user") start--;
			reads.push(before - start);
			return history.slice(start, before);
		},
		async messagesAfter() {
			const row = history[5002]!;
			return [{ ...row, message: { ...row.message, content: [{ type: "text", text: "full output" }] } }];
		},
	};
	const chat = new ChatState("session", api as unknown as Api);
	await chat.load();
	expect(chat.ready).toBe(true);
	chat.prefetchEarlier(); // warm the ordinary scroll cache before measuring a jump
	reads.length = 0;
	return { chat, reads, api };
}

test("10k messages: jump to first, middle, tool result, assistant and live end without reading the gap", async () => {
	const { chat, reads } = await setup();
	const tail = chat.items;
	for (const seq of [0, 5002, 5000, 5003, 9999]) {
		reads.length = 0;
		expect(await loadBackTo(chat, seq, alive)).toBe(true);
		expect(reads.length).toBe(seq === 0 || seq === 5002 ? 1 : 0);
		expect(reads.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(200);
		expect(chat.reading.items.length).toBeLessThanOrEqual(200);
		expect(chat.items).toBe(tail);
		if (seq === 0) {
			const first = chat.reading.items[0];
			expect(first?.kind === "user" && first.images[0]?.data).toBe(image.data);
		} else if (seq === 5002) {
			expect(chat.reading.tools.call?.deferredText?.bytes).toBe(6000);
			await chat.reading.loadToolText("call");
			expect(chat.reading.tools.call?.output).toBe("full output");
			expect(chat.tools.call).toBeUndefined();
		} else expect(chat.reading.items.some(i => i.key === `m${seq}`)).toBe(true);
	}
	expect(chat.reading).toBe(chat);
});

test("both directions, whole-turn overlaps and joining live history leave no gap or duplicate", async () => {
	const { chat } = await setup();
	await loadBackTo(chat, 9851, alive);
	const start = chat.reading.historyStart;
	await chat.reading.loadEarlier();
	expect(chat.reading.historyStart).toBe(start - 100);
	await chat.loadNewer();
	expect(chat.reading).toBe(chat);
	expect(chat.items.map(i => i.key)).toEqual(history.slice(start - 100).map(r => `m${r.seq}`));
	await chat.loadEarlier();
	expect(chat.historyStart).toBe(start - 200);
});

test("repeated forward pages include tool results once and ignore a late page after returning", async () => {
	const { chat } = await setup();
	await loadBackTo(chat, 4951, alive);
	const start = chat.reading.historyStart;
	await chat.loadNewer();
	expect(chat.reading.tools.call?.deferredText?.bytes).toBe(6000);
	expect(chat.reading.items.map(i => i.key)).toEqual(history.slice(start, chat.reading.historyTail + 1)
		.filter(r => r.message.role !== "toolResult").map(r => `m${r.seq}`));
	const pending = chat.loadNewer();
	chat.returnToLatest();
	await pending;
	expect(chat.reading).toBe(chat);
	expect(chat.items).toHaveLength(12);
});

test("a long whole turn is not cut at the requested page size or mistaken for the live tail", async () => {
	const { chat, api } = await setup();
	const reply = history[4999]!.message;
	api.tailMessages = async (_id, _n, before = history.length) => history.slice(4600, before)
		.map(row => row.seq === 4600 ? row : { ...row, message: reply });
	expect(await loadBackTo(chat, 5000, alive)).toBe(true);
	expect(chat.reading.historyStart).toBe(4600);
	expect(chat.reading.items.length).toBe(450);
	expect(chat.items).toHaveLength(12);
});

test("a server without turn alignment falls back to contiguous scrolling", async () => {
	const { chat, api } = await setup();
	api.tailMessages = async (_id, n, before = history.length) => history.slice(before - n, before);
	expect(await loadBackTo(chat, 9851, alive)).toBe(true);
	expect(chat.reading).toBe(chat);
	expect(chat.items.map(i => i.key)).toEqual(history.slice(chat.historyStart).map(r => `m${r.seq}`));
});

test("late, failed, empty and cancelled reads cannot replace the visible range", async () => {
	const { chat, api } = await setup();
	await loadBackTo(chat, 0, alive);
	const first = chat.reading;
	let active = true;
	const read = loadBackTo(chat, 5000, () => active);
	active = false;
	expect(await read).toBe(false);
	const stale = loadBackTo(chat, 5000, alive);
	expect(await loadBackTo(chat, 0, alive)).toBe(true);
	expect(await stale).toBe(false);
	api.tailMessages = async () => { throw new Error("offline"); };
	expect(await loadBackTo(chat, 5000, alive)).toBe(false);
	await chat.loadNewer();
	expect(chat.newerFailed).toBe(true);
	api.tailMessages = async () => [];
	expect(await loadBackTo(chat, 5000, alive)).toBe(false);
	expect(chat.reading).toBe(first);
});

test("the live stream keeps advancing while detached; send, rewind and return invalidate pending jumps", async () => {
	const { chat } = await setup();
	await loadBackTo(chat, 0, alive);
	const message = history[9999]!.message;
	chat.apply({ id: 1, sessionId: "session", ts: 1, type: "message_start", data: { message } });
	expect(chat.streaming).toBe(true);
	expect(chat.reading.streaming).toBe(false);
	chat.apply({ id: 2, sessionId: "session", ts: 2, type: "message_end", data: { message, seq: 10000 } });
	expect(chat.historyTail).toBe(10000);
	expect(chat.reading.historyTail).toBe(97);
	for (const leave of [() => chat.returnToLatest(), () => chat.requestBottom(), () => chat.rollbackToSeq(9998)]) {
		await loadBackTo(chat, 0, alive);
		const pending = loadBackTo(chat, 5000, alive);
		leave();
		expect(await pending).toBe(false);
		expect(chat.reading).toBe(chat);
	}
	expect(chat.historyTail).toBe(9997);
});

test("waits briefly for a snapshot but stops on cancellation or a stuck load", async () => {
	const h = { historyBusy: true, readAt: async () => true };
	let tries = 0;
	expect(await loadBackTo(h, 0, alive, async () => { tries++; })).toBe(false);
	expect(tries).toBe(20);
	expect(await loadBackTo(h, 0, () => false)).toBe(false);
	expect(await loadBackTo(h, 0, alive, async () => { h.historyBusy = false; })).toBe(true);
});
