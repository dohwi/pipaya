import type { Database } from "bun:sqlite";

/** The agent CLI's own session id per pipaya session, kept so a restarted server resumes the same CLI conversation. */
export class AcpSessionIds {
	/** A move cannot grant a different folder the previous chat's elevated CLI permissions. */
	requireModeCheck(sessionId: string, modes?: { permission: string | null; current: string | null }) {
		this.db.query("UPDATE acp_sessions SET home_modes = COALESCE(home_modes, ?) WHERE session_id = ?").run(JSON.stringify(modes ?? {}), sessionId);
	}

	modeChecked(sessionId: string, profileId: string, cwd: string) {
		this.db.query("UPDATE acp_sessions SET home_modes = NULL WHERE session_id = ? AND profile_id = ? AND cwd = ?").run(sessionId, profileId, cwd);
	}

	constructor(private db: Database) {}

	/** The stored id, only when it belongs to the same profile (a session moved to another profile starts fresh). */
	get(sessionId: string, profileId: string) {
		const row = this.db.query("SELECT profile_id, acp_session_id, cwd, home_modes FROM acp_sessions WHERE session_id = $sid")
			.get({ sid: sessionId }) as { profile_id: string; acp_session_id: string; cwd: string | null; home_modes: string | null } | null;
		return row && row.profile_id === profileId ? { id: row.acp_session_id, cwd: row.cwd, homeModes: row.home_modes } : undefined;
	}

	set(sessionId: string, profileId: string, acpSessionId: string, cwd: string): void {
		this.db.query(`INSERT INTO acp_sessions (session_id, profile_id, acp_session_id, cwd, updated_at) VALUES ($sid, $pid, $aid, $cwd, $at)
			ON CONFLICT(session_id) DO UPDATE SET home_modes = CASE WHEN profile_id = excluded.profile_id THEN home_modes END, profile_id = excluded.profile_id, acp_session_id = excluded.acp_session_id, cwd = excluded.cwd, updated_at = excluded.updated_at`)
			.run({ sid: sessionId, pid: profileId, aid: acpSessionId, cwd, at: Date.now() });
	}

	clear(sessionId: string): void {
		this.db.query("DELETE FROM acp_sessions WHERE session_id = $sid").run({ sid: sessionId });
	}
}
