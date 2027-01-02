import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { openDb } from "../src/db.ts";
import { EventBus } from "../src/events.ts";
import { streamEvents } from "../src/sse.ts";

/** A response that never drains: every write stays queued, as for a phone that went away without closing. */
function stalledResponse() {
	const res: any = new EventEmitter();
	res.writableLength = 0;
	res.destroyed = false;
	res.writeHead = () => {};
	res.write = (chunk: string) => { res.writableLength += chunk.length; return false; };
	res.destroy = () => { res.destroyed = true; };
	return res;
}

const seedSession = (db: ReturnType<typeof openDb>, id: string) =>
	db.query("INSERT OR IGNORE INTO sessions (id, title, cwd, provider, model, thinking_level, system_prompt, tools, closed, created_at, updated_at) VALUES (?, 't', '/', 'p', 'm', 'medium', '', '[]', 0, 1, 1)").run(id);

describe("SSE slow client", () => {
	test("is cut off once its queue passes the limit, and stops receiving events", () => {
		const bus = new EventBus(openDb(":memory:"));
		const res = stalledResponse();
		const raw: any = new EventEmitter();
		const req: any = { query: {}, headers: {}, raw };
		const reply: any = { hijack() {}, raw: res };
		streamEvents(req, reply, bus, { corsPolicy: { allows: () => false } as any, maxBuffered: 2000 });
		let sent = 0;
		for (let i = 0; i < 100 && !res.destroyed; i++) { bus.publish(null, "ping", { pad: "x".repeat(200) }); sent++; }
		expect(res.destroyed).toBe(true);
		expect(sent).toBeLessThan(100);
		const queued = res.writableLength;
		bus.publish(null, "ping", { pad: "late" });
		expect(res.writableLength).toBe(queued);
	});

	test("paces large replay bursts across socket drains instead of cutting the reconnecting client off", async () => {
		const db = openDb(":memory:");
		seedSession(db, "s1");
		const bus = new EventBus(db);
		// 4 large persisted events whose combined size exceeds maxBuffered (2000 B), like multi-MB image turn events.
		for (let i = 0; i < 4; i++) bus.publish("s1", "message_end", { idx: i, pad: "x".repeat(700) });

		const chunks: string[] = [];
		const res: any = new EventEmitter();
		res.writableLength = 0;
		res.destroyed = false;
		res.writeHead = () => {};
		res.write = (chunk: string) => {
			chunks.push(chunk);
			res.writableLength += Buffer.byteLength(chunk);
			setTimeout(() => {
				if (res.destroyed) return;
				res.writableLength = 0;
				res.emit("drain");
			}, 5);
			return res.writableLength < 1000;
		};
		res.destroy = () => { res.destroyed = true; };

		const raw: any = new EventEmitter();
		const req: any = { query: { after: "0" }, headers: {}, raw };
		const reply: any = { hijack() {}, raw: res };
		streamEvents(req, reply, bus, { corsPolicy: { allows: () => false } as any, maxBuffered: 2000, drainTimeoutMs: 500 });

		// A live event arriving mid-replay is buffered and delivered in order after the replay finishes.
		bus.publish("s1", "turn_end", { idx: 4, pad: "y".repeat(700) });

		for (let i = 0; i < 50 && chunks.filter((c) => c.startsWith("id: ")).length < 5; i++) {
			await Bun.sleep(10);
		}
		expect(res.destroyed).toBe(false);
		const ids = chunks.filter((c) => c.startsWith("id: ")).map((c) => Number(c.split("\n")[0]!.slice(4)));
		expect(ids).toEqual([1, 2, 3, 4, 5]);
		raw.emit("close");
	});

	test("drops a replay client whose socket never drains within drainTimeoutMs", async () => {
		const db = openDb(":memory:");
		seedSession(db, "s1");
		const bus = new EventBus(db);
		for (let i = 0; i < 4; i++) bus.publish("s1", "message_end", { pad: "x".repeat(700) });

		const res = stalledResponse();
		const raw: any = new EventEmitter();
		const req: any = { query: {}, headers: {}, raw };
		req.query.after = "0";
		const reply: any = { hijack() {}, raw: res };
		streamEvents(req, reply, bus, { corsPolicy: { allows: () => false } as any, maxBuffered: 2000, drainTimeoutMs: 30 });

		for (let i = 0; i < 20 && !res.destroyed; i++) await Bun.sleep(10);
		expect(res.destroyed).toBe(true);
	});

	test("emits named ping events on open and periodically so clients can detect half-open streams", async () => {
		const bus = new EventBus(openDb(":memory:"));
		const chunks: string[] = [];
		const res: any = new EventEmitter();
		res.writableLength = 0;
		res.destroyed = false;
		res.writeHead = () => {};
		res.write = (chunk: string) => { chunks.push(chunk); return true; };
		res.destroy = () => { res.destroyed = true; };

		const raw: any = new EventEmitter();
		const req: any = { query: { ping: "1" }, headers: {}, raw };
		const reply: any = { hijack() {}, raw: res };
		streamEvents(req, reply, bus, { corsPolicy: { allows: () => false } as any, heartbeatMs: 25 });

		// Initial ping arrives immediately on open.
		expect(chunks.some((c) => c.startsWith("event: ping\n"))).toBe(true);
		const initialPings = chunks.filter((c) => c.startsWith("event: ping\n")).length;
		await Bun.sleep(65);
		expect(chunks.filter((c) => c.startsWith("event: ping\n")).length).toBeGreaterThan(initialPings);
		raw.emit("close");
	});
});

test("scoped replay crosses sparse global IDs and damaged rows before live updates", async () => {
	const db = openDb(":memory:");
	seedSession(db, "s1");
	const bus = new EventBus(db);
	const wanted: number[] = [];
	db.transaction(() => {
		for (let i = 0; i < 1100; i++) {
			for (let n = 0; n < 11; n++) bus.publish(null, "other", {});
			if (i === 990) db.run("INSERT INTO events (session_id, type, data, ts) VALUES ('s1', 'answer', '{', 1)");
			wanted.push(bus.publish("s1", "answer", { i }).id);
		}
	})();
	const raw = new EventEmitter();
	const res = stalledResponse();
	const ids: number[] = [];
	res.write = (chunk: string) => { if (chunk.startsWith("id: ")) ids.push(parseInt(chunk.slice(4), 10)); return true; };
	streamEvents({ query: { after: "0" }, headers: { "last-event-id": String(wanted[0]) }, raw } as any, { hijack() {}, raw: res } as any, bus, { sessionId: "s1", corsPolicy: { allows: () => false } as any });
	wanted.push(bus.publish("s1", "answer", { live: true }).id);
	for (let i = 0; i < 50 && ids.length < wanted.length - 1; i++) await Bun.sleep(10);
	raw.emit("close");
	expect(ids).toEqual(wanted.slice(1));
	expect(bus.subscriberCount).toBe(0);
	db.close();
});

test("a backlog over the cap ends the stream at a resumable cursor without jumping to live", async () => {
	const db = openDb(":memory:");
	const bus = new EventBus(db);
	db.transaction(() => { for (let i = 0; i < 5030; i++) bus.publish(null, "answer", { i }); })();
	const raw = new EventEmitter();
	const res = stalledResponse();
	const ids: number[] = [];
	let ended = false;
	res.write = (chunk: string) => { if (chunk.startsWith("id: ")) ids.push(parseInt(chunk.slice(4), 10)); return true; };
	res.end = () => { ended = true; };
	streamEvents({ query: { after: "0" }, headers: {}, raw } as any, { hijack() {}, raw: res } as any, bus, { corsPolicy: { allows: () => false } as any });
	bus.publish(null, "answer", { live: true });
	for (let i = 0; i < 100 && !ended; i++) await Bun.sleep(10);
	raw.emit("close");
	expect(ended).toBe(true);
	expect(ids.length).toBe(5000);
	expect(ids.at(-1)).toBe(5000);
	expect([...bus.replay(ids.at(-1)!)].flatMap(b => b.events.map(e => e.id))).toEqual(Array.from({ length: 31 }, (_, i) => i + 5001));
	expect(bus.subscriberCount).toBe(0);
	db.close();
});

test("streams send first output immediately, coalesce tiny bursts and flush before any boundary", async () => {
	const db = openDb(":memory:");
	const bus = new EventBus(db);
	const out: string[] = [], original: string[] = [];
	const off = bus.subscribeStream(e => out.push((e.data as any)?.event?.delta ?? e.type));
	const raw = bus.subscribe(e => original.push((e.data as any)?.event?.delta ?? e.type));
	const delta = (delta: string, contentIndex = 0, sessionId = "chat", type = "text_delta") => bus.publish(sessionId, "message_update", { event: { type, contentIndex, delta } }, { ephemeral: true });
	delta("가");
	expect(out).toEqual(["가"]);
	for (let i = 0; i < 1000; i++) delta("말");
	delta("a", 1); delta("b", 1); delta("c", 1, "chat", "thinking_delta");
	delta("e", 1, "chat", "thinking_delta"); delta("f", 1, "other");
	delta("g", 1, "other"); delta("h", 1, "other");
	bus.publish(null, "boundary", {});
	expect(out).toEqual(["가", "말".repeat(1000), "a", "b", "c", "e", "f", "gh", "boundary"]);
	expect(original).toHaveLength(1009);
	delta("now"); delta("soon");
	await Bun.sleep(25);
	expect(out.at(-1)).toBe("soon");
	delta("cancel"); off(); raw();
	await Bun.sleep(25);
	expect(out.at(-1)).toBe("soon");
	expect(bus.subscriberCount).toBe(0);
	db.close();
});

test("tool argument bursts keep the first fragment immediate, ordered and lossless across blocks", () => {
	const db = openDb(":memory:");
	const bus = new EventBus(db);
	const frames: string[] = [];
	let raw = 0;
	const off = bus.subscribeStream(frame => frames.push((frame.data as any).event.delta ?? "end"));
	const detach = bus.subscribe(() => raw++);
	const send = (delta: string, contentIndex = 1) => bus.publish("chat", "message_update", { event: { type: "toolcall_delta", contentIndex, delta } }, { ephemeral: true });
	try {
		send('{"command":"');
		expect(frames).toEqual(['{"command":"']);
		for (let i = 0; i < 4096; i++) send("가b");
		expect(frames[1]).toBe("가b".repeat(4096));
		send("c"); send('"}'); send("{", 2); send('"a"', 2); send(":1}", 2);
		bus.publish("chat", "message_update", { event: { type: "toolcall_end", contentIndex: 2 } }, { ephemeral: true });
		expect(frames.slice(2)).toEqual(['c"}', "{", '"a":1}', "end"]);
		expect(raw).toBe(4103);
	} finally { off(); detach(); db.close(); }
});

test("SSE shares encoding across matching listeners, not across ephemeral frames or filters", () => {
	const db = openDb(":memory:");
	const bus = new EventBus(db);
	const sockets = ["update", "update", "other"].map(type => {
		const raw = new EventEmitter(), res = stalledResponse(), chunks: string[] = [];
		res.write = (chunk: string) => { if (chunk.startsWith("event:")) chunks.push(chunk); return true; };
		streamEvents({ query: {}, headers: {}, raw } as any, { hijack() {}, raw: res } as any, bus, {
			types: new Set([type]), corsPolicy: { allows: () => false } as any,
		});
		return { raw, chunks };
	});
	try {
		let encoded = 0;
		const data = { toJSON() { return ++encoded; } };
		for (let i = 0; i < 2; i++) bus.publish(null, "update", data, { ephemeral: true });
		bus.publish(null, "ignored", data, { ephemeral: true });
		expect(encoded).toBe(2);
		expect(sockets[0]!.chunks).toEqual(sockets[1]!.chunks);
		expect(sockets[0]!.chunks.map(s => JSON.parse(s.split("data: ")[1]!).data)).toEqual([1, 2]);
		expect(sockets[2]!.chunks).toEqual([]);
	} finally {
		for (const { raw } of sockets) raw.emit("close");
		db.close();
	}
});
