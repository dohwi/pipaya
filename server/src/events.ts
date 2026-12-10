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
	private selectLatest: Statement;

	constructor(private db: Database) {
		this.insert = db.query("INSERT INTO events (session_id, type, data, ts) VALUES ($sessionId, $type, $data, $ts)");
		this.selectAll = db.query("SELECT * FROM events WHERE id > $after ORDER BY id LIMIT $limit");
		this.selectSession = db.query(
			"SELECT * FROM events WHERE session_id = $sessionId AND id > $after ORDER BY id LIMIT $limit",
		);
		// The sequence, not MAX(id): after every row was pruned the cursor must still be the last id handed out.
		this.selectLatest = db.query("SELECT COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'events'), 0) AS id");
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
		for (const l of this.listeners) {
			if (l.sessionId && l.sessionId !== sessionId) continue;
			try {
				l.fn(event);
			} catch {
				// A broken subscriber must never break the publisher.
			}
		}
		return event;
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

	history(opts: { sessionId?: string; after: number; limit: number }): PipayaEvent[] {
		const rows = (
			opts.sessionId
				? this.selectSession.all({ sessionId: opts.sessionId, after: opts.after, limit: opts.limit })
				: this.selectAll.all({ after: opts.after, limit: opts.limit })
		) as EventRow[];
		return mapRows(rows, toEvent); // an event whose data is damaged is skipped, not fatal for the replay
	}

	/** Drop persisted events older than `maxAgeMs`; messages are stored separately and unaffected. */
	prune(maxAgeMs: number): number {
		return this.db.query("DELETE FROM events WHERE ts < $cutoff").run({ cutoff: Date.now() - maxAgeMs }).changes;
	}

	latestId(): number {
		return (this.selectLatest.get() as { id: number }).id;
	}

	get subscriberCount(): number {
		return this.listeners.size;
	}
}
