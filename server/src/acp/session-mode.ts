import type { Database } from "bun:sqlite";
import Type, { type Static } from "typebox";

export const AcpSessionMode = Type.Union([Type.Literal("chat"), Type.Literal("terminal")]);
export type AcpSessionMode = Static<typeof AcpSessionMode>;

/**
 * How agent CLI sessions show: the server-wide default (`acp_session_mode`), and the mode a person picked for one
 * session (switched from its tab), which wins over the default for that session.
 */
export class AcpSessionSettings {
	/** Read on every session view: kept in memory, written through. */
	private perSession = new Map<string, AcpSessionMode>();

	constructor(private readonly db: Database) {
		db.exec(`CREATE TABLE IF NOT EXISTS acp_session_runtime (
			session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
			mode       TEXT NOT NULL
		)`);
		for (const row of db.query("SELECT session_id, mode FROM acp_session_runtime").all() as { session_id: string; mode: string }[]) {
			if (row.mode === "chat" || row.mode === "terminal") this.perSession.set(row.session_id, row.mode);
		}
	}

	get(): AcpSessionMode {
		const row = this.db.query("SELECT data FROM settings WHERE key = 'acp_session_mode'").get() as { data: string } | null;
		return row?.data === '"terminal"' ? "terminal" : "chat";
	}

	set(mode: AcpSessionMode): void {
		this.db.query("INSERT INTO settings (key, data) VALUES ('acp_session_mode', ?) ON CONFLICT(key) DO UPDATE SET data = excluded.data").run(JSON.stringify(mode));
	}

	/** The mode picked for this session, if any (otherwise the default applies). */
	sessionMode(sessionId: string): AcpSessionMode | undefined {
		return this.perSession.get(sessionId);
	}

	setSessionMode(sessionId: string, mode: AcpSessionMode): void {
		this.db.query("INSERT INTO acp_session_runtime (session_id, mode) VALUES ($sid, $mode) ON CONFLICT(session_id) DO UPDATE SET mode = excluded.mode")
			.run({ sid: sessionId, mode });
		this.perSession.set(sessionId, mode);
	}

	/** A deleted session (its row went with it through the foreign key). */
	forgetSession(sessionId: string): void {
		this.perSession.delete(sessionId);
	}
}
