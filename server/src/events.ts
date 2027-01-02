import { mapRows } from "./json-column.ts";
import type { Database, Statement } from "bun:sqlite";

/**
 * Envelope for everything the server emits.
 *
 * `id` is a global, monotonically increasing cursor for persisted events.
 * Ephemeral events (streaming deltas) have `id === 0`; they are delivered live
 * only and are never replayed.
 */
export interface PipayaEvent {
	id: number;
	sessionId: string | null;
	type: string;
	ts: number;
	data: unknown;
}

/** Each live publish has its own envelope (even if id is zero). A stream's private mutable
 * delta batch is delivered only after flushing, with a distinct identity per subscriber. */
export function sharedEventEncoder(encode: (event: PipayaEvent) => string) {
	const frames = new WeakMap<PipayaEvent, string>();
	return (event: PipayaEvent) => {
		let frame = frames.get(event);
		if (frame === undefined) {
			frame = encode(event);
			frames.set(event, frame);
		}
		return frame;
	};
}

type Listener = (event: PipayaEvent) => void;

interface EventRow {
	id: number;
	session_id: string | null;
	type: string;
	data: string;
	ts: number;
}

const toEvent = (r: EventRow): PipayaEvent => ({
	id: r.id,
	sessionId: r.session_id,
	type: r.type,
	ts: r.ts,
	data: JSON.parse(r.data),
});

export class EventBus {
	private listeners = new Set<{ fn: Listener; sessionId?: string }>();
	private insert: Statement;
	private selectAll: Statement;
	private selectSession: Statement;
	private selectFiltered: Statement;
	private selectSessionFiltered: Statement;
	private selectLatest: Statement;

	constructor(private db: Database) {
		this.insert = db.query("INSERT INTO events (session_id, type, data, ts) VALUES ($sessionId, $type, $data, $ts)");
		this.selectAll = db.query("SELECT * FROM events WHERE id > $after AND id <= $through ORDER BY id LIMIT $limit");
		this.selectSession = db.query(
			"SELECT * FROM events WHERE session_id = $sessionId AND id > $after AND id <= $through ORDER BY id LIMIT $limit",
		);
		const filtered = "AND type IN (SELECT value FROM json_each($types)) ORDER BY id LIMIT $limit";
		this.selectFiltered = db.query(`SELECT * FROM events WHERE id > $after AND id <= $through ${filtered}`);
		this.selectSessionFiltered = db.query(`SELECT * FROM events WHERE session_id = $sessionId AND id > $after AND id <= $through ${filtered}`);
		// The sequence, not MAX(id): after every row was pruned the cursor must still be the last id handed out.
		this.selectLatest = db.query("SELECT COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'events'), 0) AS id");
	}

	private pending?: PipayaEvent[];

	/** Commit a synchronous write and its replay events together. Subscribers only see committed data.
	 * Events published by subscribers during delivery follow the batch in cursor order. */
	commit(write: () => void): void {
		if (this.db.inTransaction) throw new Error("event commit needs its own transaction");
		const outer = this.pending;
		const batch: PipayaEvent[] = [];
		this.pending = batch;
		try {
			this.db.transaction(write)();
			if (outer) outer.push(...batch);
			else for (const event of batch) this.deliver(event);
		} finally {
			this.pending = outer;
		}
	}

	publish(sessionId: string | null, type: string, data: unknown, opts: { ephemeral?: boolean; persistData?: unknown } = {}): PipayaEvent {
		const ts = Date.now();
		let id = 0;
		if (!opts.ephemeral) {
			const stored = opts.persistData !== undefined ? opts.persistData : data;
			const res = this.insert.run({ sessionId, type, data: JSON.stringify(stored ?? null), ts });
			id = Number(res.lastInsertRowid);
		}
		const event: PipayaEvent = { id, sessionId, type, ts, data };
		if (this.pending) this.pending.push(event);
		else this.deliver(event);
		return event;
	}

	private deliver(event: PipayaEvent): void {
		for (const l of this.listeners) {
			if (l.sessionId && l.sessionId !== event.sessionId) continue;
			try {
				l.fn(event);
			} catch {
				// A broken subscriber must never break the publisher.
			}
		}
	}

	/** Resolve a stored message's event after a restart; retention may already have pruned it. */
	messageEndId(sessionId: string, seq: number): number | undefined {
		const row = this.db.query("SELECT id FROM events WHERE session_id = ? AND type = 'message_end' AND json_valid(data) AND json_extract(data, '$.seq') = ? ORDER BY id DESC LIMIT 1").get(sessionId, seq) as { id: number } | null;
		return row?.id;
	}

	/** A CLI revised the args of a tool after its assistant message ended. Live clients get tool_execution_update. */
	replaceMessageEnd(id: number, data: unknown): void {
		this.db.query("UPDATE events SET data = ? WHERE id = ? AND type = 'message_end'").run(JSON.stringify(data), id);
	}

	/** Subscribe to live events. Pass `sessionId` to receive only that session's events. */
	subscribe(fn: Listener, sessionId?: string): () => void {
		const entry = { fn, sessionId };
		this.listeners.add(entry);
		return () => this.listeners.delete(entry);
	}

	/** Transport-only coalescing. Preserve the first token immediately and never cross
	 * a session, block or event boundary, including events buffered behind replay. */
	subscribeStream(fn: Listener, sessionId?: string): () => void {
		type Delta = { type: "text_delta" | "thinking_delta" | "toolcall_delta"; contentIndex: number; delta: string };
		let pending: { frame: PipayaEvent; event: Delta } | undefined;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let previous: { sessionId: string | null; type: string; index: number } | undefined;
		const flush = () => {
			clearTimeout(timer);
			timer = undefined;
			const batch = pending;
			pending = undefined;
			if (batch) fn(batch.frame);
		};
		const off = this.subscribe(frame => {
			const ev = frame.id === 0 && frame.type === "message_update" ? (frame.data as { event?: Delta })?.event : undefined;
			if (!ev || (ev.type !== "text_delta" && ev.type !== "thinking_delta" && ev.type !== "toolcall_delta") || typeof ev.delta !== "string" || !Number.isInteger(ev.contentIndex)) {
				previous = undefined;
				flush();
				fn(frame);
				return;
			}
			if (!previous || previous.sessionId !== frame.sessionId || previous.type !== ev.type || previous.index !== ev.contentIndex) {
				flush();
				previous = { sessionId: frame.sessionId, type: ev.type, index: ev.contentIndex };
				fn(frame);
				return;
			}
			if (!pending) {
				const event = { ...ev };
				pending = { event, frame: { ...frame, data: { event } } };
				timer = setTimeout(() => {
					try { flush(); } catch { /* like publish, isolate a broken transport */ }
				}, 8);
			} else pending.event.delta += ev.delta;
			if (pending.event.delta.length >= 8192) flush();
		}, sessionId);
		return () => { off(); clearTimeout(timer); pending = undefined; };
	}

	private rows({ sessionId, after, limit }: { sessionId?: string; after: number; limit: number }, through: number, types?: string): EventRow[] {
		const page = { after, limit, through };
		if (types) return (sessionId ? this.selectSessionFiltered.all({ ...page, sessionId, types }) : this.selectFiltered.all({ ...page, types })) as EventRow[];
		return (sessionId ? this.selectSession.all({ ...page, sessionId }) : this.selectAll.all(page)) as EventRow[];
	}

	history(opts: { sessionId?: string; after: number; limit: number }): PipayaEvent[] {
		return mapRows(this.rows(opts, Number.MAX_SAFE_INTEGER), toEvent);
	}

	/** Subscribe first, then replay up to this snapshot, not into the buffered live stream.
	 * Count delivered rows, not global ID gaps. A damaged row must not hide the next page.
	 * At the cap the caller must disconnect for a fresh cursor/snapshot, never jump to live. */
	*replay(after: number, sessionId?: string, types?: Set<string>) {
		const through = this.latestId();
		const filter = types ? JSON.stringify([...types]) : undefined;
		let remaining = 5000;
		while (after < through) {
			const rows = this.rows({ sessionId, after, limit: 500 }, through, filter);
			const events = mapRows(rows, toEvent);
			const overflow = events.length > remaining;
			if (overflow) events.length = remaining;
			yield { events, overflow };
			if (overflow || rows.length < 500) return;
			remaining -= events.length;
			after = rows.at(-1)!.id;
		}
	}

	/** Missing prefix at database open, then the highest cursor lost to retention. Never infer gaps from a filtered stream. */
	prunedThrough(): number {
		const row = this.db.query("SELECT data FROM settings WHERE key = 'events_pruned_through'").get() as { data: string } | null;
		return Number(row?.data ?? 0);
	}

	/** Drop persisted events older than `maxAgeMs`; messages are stored separately and unaffected. */
	prune(maxAgeMs: number): number {
		const cutoff = Date.now() - maxAgeMs;
		return this.db.transaction(() => {
			// Use the covering timestamp index even for a no-op prune; MAX(id) can scan the whole table backwards.
			const { last } = this.db.query("SELECT MAX(+id) AS last FROM events WHERE ts < ?").get(cutoff) as { last: number | null };
			if (last === null) return 0;
			if (last > this.prunedThrough()) {
				this.db.query("INSERT INTO settings (key, data) VALUES ('events_pruned_through', ?) ON CONFLICT(key) DO UPDATE SET data = excluded.data").run(String(last));
			}
			return this.db.query("DELETE FROM events WHERE ts < ?").run(cutoff).changes;
		})();
	}

	latestId(): number {
		return (this.selectLatest.get() as { id: number }).id;
	}

	get subscriberCount(): number {
		return this.listeners.size;
	}
}
