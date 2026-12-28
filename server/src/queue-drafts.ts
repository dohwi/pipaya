import type { Database } from "bun:sqlite";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { EventBus } from "./events.ts";
import type { Upload } from "./media-input.ts";
import { notFound } from "./errors.ts";

export interface RecoveryHead { id: number; count: number }

/** Only client submissions, never derived prompts, permission flags or server file paths. The live
 * message (or deferred command) is the identity: two equal texts can have different attachments. */
export class QueueDrafts {
	private ids = new WeakMap<object, number>();
	constructor(private db: Database, private bus: EventBus) {}

	has(item: object): boolean { return this.ids.has(item); }

	/** Admit to memory only after the INSERT has committed. A failed write cannot leave either a
	 * runnable prompt or a WeakMap entry pointing at a rolled-back, reusable row ID. */
	admit(session: string, item: object, text: string, accept: () => void, images: ImageContent[] = [], files: Upload[] = []): void {
		if (this.db.inTransaction) throw new Error("queue admission needs its own commit");
		const attachments = JSON.stringify({
			images: images.map(({ data, mimeType }) => ({ type: "image", data, mimeType })),
			files: files.map(({ name, data }) => ({ name, data, size: Buffer.byteLength(data, "base64"), mimeType: "application/octet-stream" })),
		});
		const result = this.db.query(`INSERT INTO queue_drafts(session_id, position, text, attachments)
			VALUES (?, (SELECT COALESCE(MAX(position),0)+1 FROM queue_drafts WHERE session_id=? AND recovered=0), ?, ?)`).run(session, session, text, attachments);
		this.ids.set(item, Number(result.lastInsertRowid));
		try { accept(); }
		catch (e) { this.forget(item); throw e; }
	}

	edit(item: object, text: string): void {
		const id = this.ids.get(item);
		if (id !== undefined) this.db.query("UPDATE queue_drafts SET text=? WHERE id=? AND recovered=0").run(text, id);
	}

	swap(a: object, b: object): void {
		const x = this.ids.get(a), y = this.ids.get(b);
		if (x === undefined || y === undefined) return;
		this.db.query(`WITH old AS MATERIALIZED (SELECT id, position FROM queue_drafts WHERE id IN (?,?))
			UPDATE queue_drafts SET position=(SELECT position FROM old WHERE old.id != queue_drafts.id)
			WHERE id IN (?,?) AND recovered=0`).run(x, y, x, y);
	}

	forget(item: object): void {
		const id = this.ids.get(item);
		if (id !== undefined) {
			this.db.query("DELETE FROM queue_drafts WHERE id=? AND recovered=0").run(id);
			this.ids.delete(item);
		}
	}

	/** pi can have drained a steer before its user turn was committed. Stop covers it too,
	 * but never touches copies already offered for recovery from an earlier run. */
	cancelWaiting(session: string): void {
		this.db.query("DELETE FROM queue_drafts WHERE session_id=? AND recovered=0").run(session);
	}

	/** A crash must leave either the queue copy or the committed user turn, not both. */
	consume(item: object | undefined, write: () => void): void {
		const id = item && this.ids.get(item);
		if (!item || id === undefined) {
			write();
			return;
		}
		this.db.transaction(() => {
			write();
			this.db.query("DELETE FROM queue_drafts WHERE id=? AND recovered=0").run(id);
		})();
		this.ids.delete(item);
	}

	head(session: string): RecoveryHead | undefined {
		const row = this.db.query(`SELECT id, (SELECT count(*) FROM queue_drafts WHERE session_id=? AND recovered=1) AS count
			FROM queue_drafts WHERE session_id=? AND recovered=1 ORDER BY position, id LIMIT 1`).get(session, session);
		return (row as RecoveryHead | null) ?? undefined;
	}

	/** On boot no live queue survives. Also catch a queue left between runs without an active_runs row. */
	recover(): void {
		const pending = this.db.query("SELECT DISTINCT session_id FROM queue_drafts WHERE recovered=0").all() as { session_id: string }[];
		for (const { session_id: session } of pending) this.park(session);
	}

	park(session: string): void {
		this.bus.commit(() => {
			const rows = this.db.query("UPDATE queue_drafts SET recovered=1 WHERE session_id=? AND recovered=0").run(session);
			if (rows.changes) this.bus.publish(session, "queue_recovery", { head: this.head(session), reset: true });
		});
	}

	/** Reading is non-destructive. The client acknowledges this exact row only after saving the draft. */
	read(session: string, id: number) {
		const row = this.db.query("SELECT text, attachments FROM queue_drafts WHERE session_id=? AND id=? AND recovered=1").get(session, id) as { text: string; attachments: string } | null;
		if (!row) throw notFound("queue draft");
		const { images, files } = JSON.parse(row.attachments);
		return { text: row.text, images, files };
	}

	ack(session: string, id: number) {
		let head: RecoveryHead | null = null;
		this.bus.commit(() => {
			const removed = this.db.query("DELETE FROM queue_drafts WHERE session_id=? AND id=? AND recovered=1").run(session, id);
			head = this.head(session) ?? null;
			if (removed.changes) this.bus.publish(session, "queue_recovery", { head });
		});
		return { head };
	}
}
