import type { Database } from "bun:sqlite";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { conflict } from "./errors.ts";

export const INBOX_OPEN = "\n\n[Peer inbox: background only. Prioritize the current request. Do not acknowledge or reply automatically.]";
const MAX_CHARS = 64_000;
const key = (id: string) => `peer_inbox:${id}`;

/** Passive mail survives restarts. Only acknowledge the prefix actually committed to history. */
export class PeerInbox {
	private attached = new WeakMap<AgentMessage, string>();
	constructor(private db: Database) {}

	has(id: string): boolean {
		return !!this.db.query("SELECT 1 FROM settings WHERE key = ?").get(key(id));
	}

	private read(id: string): string {
		const row = this.db.query("SELECT data FROM settings WHERE key = ?").get(key(id)) as { data: string } | null;
		return row ? JSON.parse(row.data) : "";
	}

	private write(id: string, text: string): void {
		if (!text) this.db.query("DELETE FROM settings WHERE key = ?").run(key(id));
		else this.db.query("INSERT INTO settings (key, data) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET data = excluded.data").run(key(id), JSON.stringify(text));
	}

	put(id: string, text: string): void {
		const next = `${this.read(id)}\n\n${text}`;
		if (next.length > MAX_CHARS) throw conflict("peer inbox full; stop sending and report to the user");
		this.write(id, next);
	}

	attach(id: string, message: AgentMessage): void {
		if (message.role !== "user" || !Array.isArray(message.content)) return;
		const mail = this.read(id);
		if (!mail) return;
		message.content.push({ type: "text", text: `${INBOX_OPEN}${mail}` });
		this.attached.set(message, mail);
	}

	ack(id: string, message: AgentMessage): void {
		const mail = this.attached.get(message);
		if (!mail) return;
		this.attached.delete(message);
		const current = this.read(id);
		if (current.startsWith(mail)) this.write(id, current.slice(mail.length));
	}

	forget(id: string): void { this.write(id, ""); }
}
