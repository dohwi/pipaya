import type { Database } from "bun:sqlite";
import Type, { type Static } from "typebox";

export const AcpSessionMode = Type.Union([Type.Literal("chat"), Type.Literal("terminal")]);
export type AcpSessionMode = Static<typeof AcpSessionMode>;

export class AcpSessionSettings {
	constructor(private readonly db: Database) {}

	get(): AcpSessionMode {
		const row = this.db.query("SELECT data FROM settings WHERE key = 'acp_session_mode'").get() as { data: string } | null;
		return row?.data === '"terminal"' ? "terminal" : "chat";
	}

	set(mode: AcpSessionMode): void {
		this.db.query("INSERT INTO settings (key, data) VALUES ('acp_session_mode', ?) ON CONFLICT(key) DO UPDATE SET data = excluded.data").run(JSON.stringify(mode));
	}
}
