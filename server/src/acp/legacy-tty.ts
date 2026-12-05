import type { Database } from "bun:sqlite";
import { claudeTranscript, transcriptSize } from "./claude-transcript.ts";

/**
 * Agent CLI sessions used to run either as a chat (ACP) or as the CLI's own TUI in a terminal. Only the chat is left.
 * A session last shown as a terminal kept its CLI conversation id in `acp_tty_sessions`; once at startup this moves
 * it to the chat's own id (`acp_sessions`) and leaves a marker: the chat's next send must reopen that conversation
 * with `session/load` (never quietly start a new one) and adds the terminal's turns to the transcript first.
 *
 * The old tables are left as they are (nothing is deleted); a settings flag keeps the move to one run.
 */
const DONE_KEY = "acp_tty_migrated";

export interface LegacyResume { profileId: string; conversation: string; sameConversation: boolean }

export interface LegacyTtyDeps {
	/** The profile's CLI config folder, if the profile still exists (a Claude id counts only once the CLI saved it). */
	configDir(profileId: string): string | undefined;
	/** The session's working folder (Claude keeps its transcripts per folder). */
	cwdsOf(sessionId: string): string[];
	/** The profile's CLI (`claude`, `codex`, `agy`), if the profile still exists. */
	agentOf(profileId: string): string | undefined;
	log?: (msg: string) => void;
}

const VALID_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export class AcpLegacyTty {
	private pendingIds = new Set<string>();

	constructor(private readonly db: Database) {
		db.exec(`CREATE TABLE IF NOT EXISTS acp_legacy_resume (
			session_id   TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
			profile_id   TEXT NOT NULL,
			conversation TEXT NOT NULL,
			same         INTEGER NOT NULL,
			created_at   INTEGER NOT NULL
		)`);
		for (const r of db.query("SELECT session_id FROM acp_legacy_resume").all() as { session_id: string }[]) this.pendingIds.add(r.session_id);
	}

	private hasTable(name: string): boolean {
		return !!this.db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = $n").get({ n: name });
	}

	/** Moves every terminal session's conversation to its chat, once. Returns how many sessions were moved. */
	migrate(deps: LegacyTtyDeps): number {
		if (this.db.query("SELECT 1 FROM settings WHERE key = $k").get({ k: DONE_KEY })) return 0;
		let moved = 0, unverified = 0;
		this.db.transaction(() => {
			if (this.hasTable("acp_tty_sessions")) {
				const globalRow = this.db.query("SELECT data FROM settings WHERE key = 'acp_session_mode'").get() as { data: string } | null;
				const globalTerminal = globalRow?.data === '"terminal"';
				const own = new Map<string, string>();
				if (this.hasTable("acp_session_runtime")) {
					for (const r of this.db.query("SELECT session_id, mode FROM acp_session_runtime").all() as { session_id: string; mode: string }[]) own.set(r.session_id, r.mode);
				}
				const rows = this.db.query(`SELECT t.session_id, t.profile_id, t.conversation, s.model FROM acp_tty_sessions t JOIN sessions s ON s.id = t.session_id`)
					.all() as { session_id: string; profile_id: string; conversation: string; model: string }[];
				for (const row of rows) {
					if (!VALID_ID.test(row.conversation)) continue;
					// the session moved to another profile since: that profile's conversation (if any) is the current one
					const cut = row.model.indexOf("/");
					if ((cut < 0 ? row.model : row.model.slice(0, cut)) !== row.profile_id) continue;
					const chat = this.db.query("SELECT profile_id, acp_session_id FROM acp_sessions WHERE session_id = $sid").get({ sid: row.session_id }) as { profile_id: string; acp_session_id: string } | null;
					const chatId = chat?.profile_id === row.profile_id ? chat.acp_session_id : undefined;
					const mode = own.get(row.session_id);
					const terminal = mode === "terminal" || (mode !== "chat" && globalTerminal);
					// shown as a chat with another conversation of its own: that one is the session's current conversation
					if (!terminal && chatId && chatId !== row.conversation) continue;
					// a chat already holding the terminal's conversation (handed over by the old switch) reopens it strictly too
					if (chatId !== row.conversation && !this.saved(row, deps)) { unverified++; continue; }
					// another session's chat holds this conversation already: leave both alone
					const taken = this.db.query("SELECT 1 FROM acp_sessions WHERE profile_id = $pid AND acp_session_id = $c AND session_id != $sid")
						.get({ pid: row.profile_id, c: row.conversation, sid: row.session_id });
					if (taken) continue;
					const at = Date.now();
					this.db.query(`INSERT INTO acp_sessions (session_id, profile_id, acp_session_id, updated_at) VALUES ($sid, $pid, $c, $at)
						ON CONFLICT(session_id) DO UPDATE SET profile_id = excluded.profile_id, acp_session_id = excluded.acp_session_id, updated_at = excluded.updated_at`)
						.run({ sid: row.session_id, pid: row.profile_id, c: row.conversation, at });
					this.db.query(`INSERT INTO acp_legacy_resume (session_id, profile_id, conversation, same, created_at) VALUES ($sid, $pid, $c, $same, $at)
						ON CONFLICT(session_id) DO UPDATE SET profile_id = excluded.profile_id, conversation = excluded.conversation, same = excluded.same, created_at = excluded.created_at`)
						.run({ sid: row.session_id, pid: row.profile_id, c: row.conversation, same: chatId === row.conversation ? 1 : 0, at });
					this.pendingIds.add(row.session_id);
					moved++;
				}
			}
			this.db.query("INSERT INTO settings (key, data) VALUES ($k, '1') ON CONFLICT(key) DO NOTHING").run({ k: DONE_KEY });
		})();
		if (moved) deps.log?.(`${moved} agent CLI terminal session(s) now continue as chats`);
		if (unverified) deps.log?.(`${unverified} old CLI binding(s) could not be verified; original records were retained, not imported`);
		return moved;
	}

	/** A Claude id was picked by pipaya before the CLI saved anything: it is a conversation only once the CLI wrote it. */
	private saved(row: { session_id: string; profile_id: string; conversation: string }, deps: LegacyTtyDeps): boolean {
		const marker = this.db.query("SELECT 1 FROM settings WHERE key = $k").get({ k: `acp_tty_started:${row.session_id}:${row.profile_id}` });
		if (marker) return true;
		const agent = deps.agentOf(row.profile_id);
		if (!agent) return false;
		// Codex and Antigravity rows hold only ids their CLI reported (so the conversation exists); a Claude id needs its transcript
		if (agent !== "claude") return true;
		const configDir = deps.configDir(row.profile_id);
		return !!configDir && deps.cwdsOf(row.session_id).some(cwd => transcriptSize(claudeTranscript(configDir, cwd, row.conversation)) > 0);
	}

	/** The conversation this session's chat must reopen (strictly) on its next send, when it is of this profile. */
	pending(sessionId: string, profileId: string): LegacyResume | undefined {
		if (!this.pendingIds.has(sessionId)) return undefined;
		const row = this.db.query("SELECT profile_id, conversation, same FROM acp_legacy_resume WHERE session_id = $sid").get({ sid: sessionId }) as { profile_id: string; conversation: string; same: number } | null;
		if (!row) { this.pendingIds.delete(sessionId); return undefined; }
		return row.profile_id === profileId ? { profileId: row.profile_id, conversation: row.conversation, sameConversation: row.same === 1 } : undefined;
	}

	/** Whether the session waits for its terminal conversation (it is not an empty new session). */
	has(sessionId: string): boolean {
		return this.pendingIds.has(sessionId);
	}

	/** The chat reopened it (or the session is gone). */
	done(sessionId: string): void {
		this.pendingIds.delete(sessionId);
		this.db.query("DELETE FROM acp_legacy_resume WHERE session_id = $sid").run({ sid: sessionId });
	}

	count(profileId: string): number {
		return (this.db.query("SELECT COUNT(*) AS n FROM acp_legacy_resume WHERE profile_id = $pid").get({ pid: profileId }) as { n: number }).n;
	}

	forgetProfile(profileId: string): number {
		const ids = this.db.query("SELECT session_id FROM acp_legacy_resume WHERE profile_id = $pid").all({ pid: profileId }) as { session_id: string }[];
		for (const { session_id } of ids) this.pendingIds.delete(session_id);
		return this.db.query("DELETE FROM acp_legacy_resume WHERE profile_id = $pid").run({ pid: profileId }).changes;
	}
}
