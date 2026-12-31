import { expect, test } from "bun:test";
import type { Api, StoredMessage } from "../src/lib/api";
import { loadBackTo } from "../src/lib/chat-history";
import { loadRunes } from "./compile-runes";

const { ChatState } = await loadRunes<typeof import("../src/lib/chat.svelte")>("chat.svelte");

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

async function setup(warm = true) {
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
	if (warm) chat.prefetchEarlier(); // warm the ordinary scroll cache before measuring a jump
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


test("a removed seq at the edge still joins the live window without duplicates", async () => {
	const { chat, api } = await setup();
	const read = api.tailMessages;
	api.tailMessages = async (...args) => (await read(...args)).filter(row => row.seq !== 9987);
	expect(await loadBackTo(chat, 9851, alive)).toBe(true);
	await chat.loadNewer();
	expect(chat.reading).toBe(chat);
	expect(chat.newerFailed).toBe(false);
	expect(chat.items.map(i => i.key)).toEqual(history.slice(chat.historyStart).filter(row => row.seq !== 9987).map(row => `m${row.seq}`));
});

test("a gap larger than a page seeks the next row without skipping or loading the rest", async () => {
	const { chat, api } = await setup();
	const rows = history.filter(row => row.seq < 5000 || row.seq >= 8000);
	let probes = 0;
	api.tailMessages = async (_id, n, before = history.length) => rows.filter(r => r.seq < before).slice(-n);
	Object.assign(api, { messagesAfter: async (_id: string, after: number, limit: number) => {
		probes++;
		expect(limit).toBe(1);
		return rows.filter(r => r.seq > after).slice(0, limit);
	} });
	expect(await chat.readAt(4950, alive)).toBe(true);
	for (let i = 0; i < 3 && chat.reading.historyTail < 8000; i++) await chat.loadNewer();
	expect(probes).toBe(1);
	expect(chat.newerFailed).toBe(false);
	expect(chat.reading.historyTail).toBeGreaterThanOrEqual(8000);
	expect(chat.reading.items.map(i => i.key)).toEqual(rows.filter(r => r.seq >= chat.reading.historyStart && r.seq <= chat.reading.historyTail).map(r => `m${r.seq}`));
});

test("a jump within the current window cancels an older forward page", async () => {
	const { chat } = await setup();
	await loadBackTo(chat, 5000, alive);
	const last = chat.reading.historyTail;
	const pending = chat.loadNewer();
	await chat.readAt(5001, alive);
	await pending;
	expect(chat.reading.historyTail).toBe(last);
	expect(chat.loadingNewer).toBe(false);
});

test("a deferred tool read survives the transfer from the historical window to the live chat", async () => {
	const { chat, api } = await setup();
	const read = api.messagesAfter;
	const gate = Promise.withResolvers<void>();
	api.messagesAfter = async () => { await gate.promise; return read(); };
	await loadBackTo(chat, 5002, alive);
	const pending = chat.reading.loadToolText("call");
	for (let i = 0; i < 60 && chat.reading !== chat; i++) await chat.loadNewer();
	expect(chat.reading).toBe(chat);
	gate.resolve();
	await pending;
	expect(chat.tools.call?.output).toBe("full output");
	expect(chat.tools.call?.deferredText).toBeUndefined();
});

test("evicting a chat aborts its outstanding history prefetch and releases the awaiter", async () => {
	const { chat, api } = await setup(false);
	let signal: AbortSignal | undefined;
	Object.assign(api, { scoped: (s: AbortSignal) => ({
		tailMessages: async () => new Promise<never>((_resolve, reject) => {
			signal = s;
			s.addEventListener("abort", () => reject(Error("cancelled")), { once: true });
		}),
	}) });
	const pending = chat.loadEarlier();
	expect(signal?.aborted).toBe(false);
	chat.dispose();
	expect(signal?.aborted).toBe(true);
	await pending;
	expect(chat.earlierFailed).toBe(false);
});


test("older workdir markers appear with their transcript page", async () => {
	const { chat } = await setup(false);
	const change = { id: 1, seq: chat.historyStart - 1, from: "/a", to: "/b", back: false, at: 1 };
	const setting = { id: 1, seq: change.seq, at: 2, changes: [{ key: "theme" }] };
	chat.workdirChanges = [change];
	chat.settingsChanges = [setting];
	expect(chat.visibleChanges).toEqual([]);
	await chat.loadEarlier();
	expect(chat.visibleChanges).toEqual([change, setting]);
});
