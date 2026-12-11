import type { Database } from "bun:sqlite";

/** The agent CLI's own session id per pipaya session, kept so a restarted server resumes the same CLI conversation. */
export class AcpSessionIds {
	constructor(private db: Database) {}

	/** The stored id, only when it belongs to the same profile (a session moved to another profile starts fresh). */
	get(sessionId: string, profileId: string) {
		const row = this.db.query("SELECT profile_id, acp_session_id, cwd FROM acp_sessions WHERE session_id = $sid")
			.get({ sid: sessionId }) as { profile_id: string; acp_session_id: string; cwd: string | null } | null;
		return row && row.profile_id === profileId ? { id: row.acp_session_id, cwd: row.cwd } : undefined;
	}

	set(sessionId: string, profileId: string, acpSessionId: string, cwd: string): void {
		this.db.query(`INSERT INTO acp_sessions (session_id, profile_id, acp_session_id, cwd, updated_at) VALUES ($sid, $pid, $aid, $cwd, $at)
			ON CONFLICT(session_id) DO UPDATE SET profile_id = excluded.profile_id, acp_session_id = excluded.acp_session_id, cwd = excluded.cwd, updated_at = excluded.updated_at`)
			.run({ sid: sessionId, pid: profileId, aid: acpSessionId, cwd, at: Date.now() });
	}

	clear(sessionId: string): void {
		this.db.query("DELETE FROM acp_sessions WHERE session_id = $sid").run({ sid: sessionId });
	}
}
