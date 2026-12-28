import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { EVENT_RETENTION_MS } from "../src/app.ts";
import { EventBus } from "../src/events.ts";
import { openDb } from "../src/db.ts";
import { streamEvents } from "../src/sse.ts";

const STALE_TS = () => Date.now() - EVENT_RETENTION_MS - 60_000;

/** Age the given rows past the retention window; ids need not be contiguous or in insert order. */
const stale = (db: ReturnType<typeof openDb>, ...ids: number[]) => {
	for (const id of ids) db.query("UPDATE events SET ts = $ts WHERE id = $id").run({ ts: STALE_TS(), id });
};

/** A response that accepts every write immediately, so replays never wait on a drain. */
function sseSink() {
	const chunks: string[] = [];
	const res: any = new EventEmitter();
	res.writableLength = 0;
	res.destroyed = false;
	res.writeHead = () => {};
	res.write = (chunk: string) => { chunks.push(chunk); return true; };
	res.end = () => {};
	res.destroy = () => { res.destroyed = true; };
	const raw: any = new EventEmitter();
	const reply: any = { hijack() {}, raw: res };
	// Ids that reached the socket, i.e. actual replay/live frames rather than transport frames.
	const replayed = () => chunks.filter((c) => c.startsWith("id: ")).map((c) => Number(c.split("\n")[0]!.slice(4)));
	return { res, raw, reply, chunks, replayed };
}

const openStream = (bus: EventBus, query: Record<string, string>, sink = sseSink()) => {
	streamEvents({ query, headers: {}, raw: sink.raw } as any, sink.reply, bus, { corsPolicy: { allows: () => false } as any });
	return sink;
};

async function waitFor(ok: () => boolean) {
	for (let i = 0; i < 100 && !ok(); i++) await Bun.sleep(5);
	return ok();
}

test("a failed batch isn't replayed or delivered; subscriber writes follow the committed events", () => {
	const db = openDb(":memory:");
	const bus = new EventBus(db);
	const seen: [number, string, boolean][] = [];
	bus.subscribe(e => {
		seen.push([e.id, e.type, db.inTransaction]);
		if (e.type === "first") bus.publish(null, "nested", {});
	});
	expect(() => bus.commit(() => {
		bus.publish(null, "cancelled", {});
		throw new Error("rollback");
	})).toThrow("rollback");
	expect(bus.latestId()).toBe(0);
	expect(seen).toEqual([]);
	bus.commit(() => {
		bus.publish(null, "first", {});
		bus.publish(null, "second", {});
	});
	expect(seen).toEqual([[1, "first", false], [2, "second", false], [3, "nested", false]]);
	expect(bus.history({ after: 0, limit: 10 }).map(e => e.type)).toEqual(["first", "second", "nested"]);
	db.close();
});

describe("event retention", () => {
	test("prune drops only events older than the retention window", () => {
		const db = openDb(":memory:");
		const bus = new EventBus(db);
		const old = bus.publish(null, "ping", { n: 1 });
		db.query("UPDATE events SET ts = $ts WHERE id = $id").run({ ts: Date.now() - EVENT_RETENTION_MS - 60_000, id: old.id });
		const fresh = bus.publish(null, "ping", { n: 2 });
		expect(bus.prune(EVENT_RETENTION_MS)).toBe(1);
		expect(bus.history({ after: 0, limit: 10 }).map((e) => e.id)).toEqual([fresh.id]);
		expect(bus.latestId()).toBe(fresh.id);
	});

	test("ids keep growing after everything was pruned, so a client's cursor never points at a reused id", () => {
		const db = openDb(":memory:");
		const bus = new EventBus(db);
		const last = bus.publish(null, "ping", {}).id;
		db.query("UPDATE events SET ts = 0").run();
		expect(bus.prune(EVENT_RETENTION_MS)).toBe(1);
		expect(bus.latestId()).toBe(last);
		expect(bus.publish(null, "ping", {}).id).toBeGreaterThan(last);
	});
});

describe("EventBus.prunedThrough", () => {
	test("starts at 0 and only moves when prune actually drops rows", () => {
		const db = openDb(":memory:");
		const bus = new EventBus(db);
		expect(bus.prunedThrough()).toBe(0);
		bus.publish(null, "ping", {});
		expect(bus.prunedThrough()).toBe(0);
		expect(bus.prune(EVENT_RETENTION_MS)).toBe(0);
		expect(bus.prunedThrough()).toBe(0);
		expect(new EventBus(db).prunedThrough()).toBe(0);
		db.close();
	});

	test("records the highest pruned id even when timestamps and ids disagree, and survives a new EventBus", () => {
		const db = openDb(":memory:");
		const bus = new EventBus(db);
		const ids = [0, 1, 2, 3].map(() => bus.publish(null, "ping", {}).id);
		// Stale rows are non-adjacent: the floor is the highest deleted id, not latestId().
		stale(db, ids[0]!, ids[2]!);
		expect(bus.prune(EVENT_RETENTION_MS)).toBe(2);
		expect(bus.prunedThrough()).toBe(ids[2]!);
		expect(bus.latestId()).toBe(ids[3]!);
		expect(bus.history({ after: 0, limit: 10 }).map((e) => e.id)).toEqual([ids[1]!, ids[3]!]);
		// The cursor is persisted state, not bus state.
		expect(new EventBus(db).prunedThrough()).toBe(ids[2]!);
		// A prune that finds nothing new must not move the floor forward.
		expect(bus.prune(EVENT_RETENTION_MS)).toBe(0);
		expect(new EventBus(db).prunedThrough()).toBe(ids[2]!);
		db.close();
	});

	test("a fully pruned stream keeps the floor at the last id it dropped", () => {
		const db = openDb(":memory:");
		const bus = new EventBus(db);
		const last = bus.publish(null, "ping", {}).id;
		db.query("UPDATE events SET ts = 0").run();
		expect(bus.prune(EVENT_RETENTION_MS)).toBe(1);
		expect(bus.prunedThrough()).toBe(last);
		expect(bus.prune(EVENT_RETENTION_MS)).toBe(0);
		expect(bus.prunedThrough()).toBe(last);
		expect(new EventBus(db).prunedThrough()).toBe(last);
		db.close();
	});

	test("deletions outside prune never advance the floor", () => {
		const db = openDb(":memory:");
		const bus = new EventBus(db);
		const ids = [0, 1, 2].map(() => bus.publish(null, "ping", {}).id);
		// Nothing pruned yet: wiping rows by other means is not a retention advance.
		db.query("DELETE FROM events WHERE id = $id").run({ id: ids[1]! });
		expect(bus.prunedThrough()).toBe(0);
		stale(db, ids[0]!);
		expect(bus.prune(EVENT_RETENTION_MS)).toBe(1);
		expect(bus.prunedThrough()).toBe(ids[0]!);
		// Dropping the surviving newer event the same way must not raise the floor to it.
		db.query("DELETE FROM events WHERE id = $id").run({ id: ids[2]! });
		expect(bus.prunedThrough()).toBe(ids[0]!);
		expect(new EventBus(db).prunedThrough()).toBe(ids[0]!);
		db.close();
	});
});

describe("SSE replay recovery", () => {
	test("replay_reset replaces replay for a cursor behind the retention floor, then closes", async () => {
		const db = openDb(":memory:");
		const bus = new EventBus(db);
		const ids = [0, 1, 2].map(() => bus.publish(null, "ping", {}).id);
		stale(db, ...ids);
		expect(bus.prune(EVENT_RETENTION_MS)).toBe(3);

		const sink = openStream(bus, { recovery: "1", after: "0" });
		expect(await waitFor(() => sink.chunks.some((c) => c.startsWith("event: replay_reset")))).toBe(true);
		expect(sink.replayed()).toEqual([]);

		expect(bus.subscriberCount).toBe(0);
		sink.raw.emit("close");
		db.close();
	});

	test("replay_reset replaces replay for a cursor ahead of the latest id", async () => {
		const db = openDb(":memory:");
		const bus = new EventBus(db);
		bus.publish(null, "ping", {});
		bus.publish(null, "ping", {});
		const sink = openStream(bus, { recovery: "1", after: String(bus.latestId() + 7) });
		expect(await waitFor(() => sink.chunks.some((c) => c.startsWith("event: replay_reset")))).toBe(true);
		expect(sink.replayed()).toEqual([]);
		sink.raw.emit("close");
		db.close();
	});

	test("no reset at the boundaries: a cursor equal to the floor or the latest id replays normally", async () => {
		const db = openDb(":memory:");
		const bus = new EventBus(db);
		const ids = [0, 1, 2, 3, 4].map(() => bus.publish(null, "ping", {}).id);
		stale(db, ids[0]!, ids[1]!);
		expect(bus.prune(EVENT_RETENTION_MS)).toBe(2);
		expect(bus.prunedThrough()).toBe(ids[1]!);

		const atFloor = openStream(bus, { recovery: "1", after: String(bus.prunedThrough()) });
		expect(await waitFor(() => atFloor.replayed().length >= 3)).toBe(true);
		expect(atFloor.replayed()).toEqual([ids[2]!, ids[3]!, ids[4]!]);
		expect(atFloor.chunks.some((c) => c.startsWith("event: replay_reset"))).toBe(false);

		const atLatest = openStream(bus, { recovery: "1", after: String(bus.latestId()) });
		await Bun.sleep(0);
		expect(atLatest.replayed()).toEqual([]);
		expect(atLatest.chunks.some((c) => c.startsWith("event: replay_reset"))).toBe(false);

		atFloor.raw.emit("close");
		atLatest.raw.emit("close");
		db.close();
	});

	test("id gaps from other deletions don't trigger a reset", async () => {
		const db = openDb(":memory:");
		const bus = new EventBus(db);
		const ids = [0, 1, 2, 3, 4].map(() => bus.publish(null, "ping", {}).id);
		db.query("DELETE FROM events WHERE id IN (?, ?)").run(ids[1]!, ids[2]!);
		expect(bus.prunedThrough()).toBe(0);

		const sink = openStream(bus, { recovery: "1", after: String(ids[0]) });
		expect(await waitFor(() => sink.replayed().length >= 2)).toBe(true);
		expect(sink.replayed()).toEqual([ids[3]!, ids[4]!]);
		expect(sink.chunks.some((c) => c.startsWith("event: replay_reset"))).toBe(false);
		sink.raw.emit("close");
		db.close();
	});

	test("clients that don't opt in keep the legacy replay, even behind the floor", async () => {
		const db = openDb(":memory:");
		const bus = new EventBus(db);
		const ids = [0, 1, 2, 3, 4].map(() => bus.publish(null, "ping", {}).id);
		stale(db, ids[0]!, ids[1]!);
		expect(bus.prune(EVENT_RETENTION_MS)).toBe(2);

		const sink = openStream(bus, { after: "0" });
		expect(await waitFor(() => sink.replayed().length >= 3)).toBe(true);
		expect(sink.replayed()).toEqual([ids[2]!, ids[3]!, ids[4]!]);
		expect(sink.chunks.some((c) => c.startsWith("event: replay_reset"))).toBe(false);
		sink.raw.emit("close");
		db.close();
	});
});

for (const surviving of [0, 2]) test(`reopening after legacy retention repairs the prefix with ${surviving} survivors`, async () => {
	const dir = mkdtempSync(join(tmpdir(), "replay-floor-"));
	const file = join(dir, "events.db");
	let db = openDb(file);
	try {
		let bus = new EventBus(db);
		for (let i = 0; i < 6; i++) bus.publish(null, "ping", {});
		// A downgraded server prunes without updating settings, despite a current user_version.
		stale(db, 1);
		expect(bus.prune(EVENT_RETENTION_MS)).toBe(1);
		db.query("DELETE FROM events WHERE id <= ?").run(6 - surviving);
		db.close();
		db = openDb(file);
		bus = new EventBus(db);
		expect(bus.prune(EVENT_RETENTION_MS)).toBe(0);
		expect(bus.prunedThrough()).toBe(6 - surviving);
		const sink = openStream(bus, { recovery: "1", after: "2" });
		expect(await waitFor(() => sink.chunks.some(c => c.startsWith("event: replay_reset")))).toBe(true);
		expect(sink.replayed()).toEqual([]);
		sink.res.emit("close");
	} finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("reopening with an interior hole never lowers an existing retention floor or invents one", () => {
	const dir = mkdtempSync(join(tmpdir(), "replay-gap-"));
	const file = join(dir, "events.db");
	let db = openDb(file);
	try {
		let bus = new EventBus(db);
		for (let i = 0; i < 5; i++) bus.publish(null, "ping", {});
		db.exec("DELETE FROM events WHERE id = 2");
		db.close();
		db = openDb(file);
		bus = new EventBus(db);
		expect(bus.prunedThrough()).toBe(0);
		stale(db, 4);
		bus.prune(EVENT_RETENTION_MS);
		db.close();
		db = openDb(file);
		expect(new EventBus(db).prunedThrough()).toBe(4);
	} finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

for (const invalid of ["broken", "-1", "2.5", "99999"]) test(`an impossible replay floor (${invalid}) resets once, not on every new snapshot`, () => {
	const dir = mkdtempSync(join(tmpdir(), "replay-invalid-"));
	const file = join(dir, "events.db");
	let db = openDb(file);
	try {
		let bus = new EventBus(db);
		for (let i = 0; i < 4; i++) bus.publish(null, "ping", {});
		db.query("INSERT OR REPLACE INTO settings(key, data) VALUES ('events_pruned_through', ?)").run(invalid);
		db.close();
		db = openDb(file);
		bus = new EventBus(db);
		expect(bus.prunedThrough()).toBe(4);
		const stale = openStream(bus, { recovery: "1", after: "3" });
		expect(stale.chunks.some(c => c.startsWith("event: replay_reset"))).toBe(true);
		stale.raw.emit("close");
		const fresh = openStream(bus, { recovery: "1", after: "4" });
		try {
			expect(fresh.chunks.some(c => c.startsWith("event: replay_reset"))).toBe(false);
			bus.publish(null, "ping", {});
			expect(bus.prunedThrough()).toBe(4);
			expect(fresh.replayed()).toEqual([5]);
		} finally { fresh.raw.emit("close"); }
	} finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});
