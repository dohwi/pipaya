import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, readFileSync, statfsSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname } from "node:path";
import { groupHandle, nameKey, nextMemberName } from "./member-names.ts";

/** SQLite has no `ADD COLUMN IF NOT EXISTS`, and a database stepped back and reopened runs a migration again: these make a step safe to repeat. */
const columns = (db: Database, table: string): string[] => (db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
const addColumn = (db: Database, table: string, name: string, definition: string): void => {
	if (!columns(db, table).includes(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
};
const dropColumn = (db: Database, table: string, name: string): void => {
	if (columns(db, table).includes(name)) db.exec(`ALTER TABLE ${table} DROP COLUMN ${name}`);
};

export const MIGRATIONS: (string | ((db: Database) => void))[] = [
	// v1
	`
	CREATE TABLE IF NOT EXISTS sessions (
		id            TEXT PRIMARY KEY,
		title         TEXT NOT NULL,
		cwd           TEXT NOT NULL,
		provider      TEXT NOT NULL,
		model         TEXT NOT NULL,
		thinking_level TEXT NOT NULL,
		system_prompt TEXT NOT NULL,
		tools         TEXT NOT NULL,
		approval      TEXT NOT NULL,
		parent_id     TEXT,
		created_at    INTEGER NOT NULL,
		updated_at    INTEGER NOT NULL
	);
	CREATE INDEX IF NOT EXISTS sessions_updated ON sessions(updated_at DESC);

	CREATE TABLE IF NOT EXISTS messages (
		session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
		seq        INTEGER NOT NULL,
		role       TEXT NOT NULL,
		data       TEXT NOT NULL,
		created_at INTEGER NOT NULL,
		PRIMARY KEY (session_id, seq)
	);

	CREATE TABLE IF NOT EXISTS events (
		id         INTEGER PRIMARY KEY AUTOINCREMENT,
		session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
		type       TEXT NOT NULL,
		data       TEXT NOT NULL,
		ts         INTEGER NOT NULL
	);
	CREATE INDEX IF NOT EXISTS events_session ON events(session_id, id);

	CREATE TABLE IF NOT EXISTS credentials (
		provider_id TEXT PRIMARY KEY,
		data        TEXT NOT NULL
	);
	`,
	// v2: user-editable model connections and defaults (secrets remain in credentials).
	`CREATE TABLE IF NOT EXISTS custom_providers (id TEXT PRIMARY KEY, data TEXT NOT NULL);
	 CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, data TEXT NOT NULL);`,
	// v3: sessions can be closed (hidden from the active list) and resumed later.
	(db) => {
		addColumn(db, "sessions", "closed", "INTEGER NOT NULL DEFAULT 0");
		db.exec("CREATE INDEX IF NOT EXISTS sessions_closed ON sessions(closed, updated_at DESC)");
	},
	// v4: reasoning can no longer be disabled; preserve all other session settings.
	`UPDATE sessions SET thinking_level = 'medium' WHERE thinking_level = 'off';`,
	// v5: session groups: a named split-window layout whose panes hold sessions (a session is in at most one group).
	`CREATE TABLE IF NOT EXISTS groups (
		id         TEXT PRIMARY KEY,
		name       TEXT NOT NULL,
		layout     TEXT NOT NULL,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	);
	CREATE INDEX IF NOT EXISTS groups_created ON groups(created_at);`,
	// v6: base prompt, tools and cwd captured at the first model run (AGENTS.md is re-read live).
	`CREATE TABLE IF NOT EXISTS session_contexts (
		session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
		data TEXT NOT NULL
	);`,
	// v7: durable notification registrations; focus leases are deliberately not persisted.
	`CREATE TABLE IF NOT EXISTS notification_devices (id TEXT PRIMARY KEY, platform TEXT NOT NULL, enabled INTEGER NOT NULL, token TEXT, provider TEXT NOT NULL DEFAULT 'fcm');
	 CREATE TABLE IF NOT EXISTS notification_rules (owner TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(owner, id));
	 CREATE TABLE IF NOT EXISTS notification_dedupe (key TEXT PRIMARY KEY, id TEXT NOT NULL, at INTEGER NOT NULL);`,
	// v8: client settings that belong to this server (shared by every client connected to it), last write wins per key.
	`CREATE TABLE IF NOT EXISTS client_settings (key TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER NOT NULL);`,
	// v9: mobile pushes waiting for "was the PC notification read?"; minutes-long waits must survive a restart.
	`CREATE TABLE IF NOT EXISTS notification_escalations (id TEXT PRIMARY KEY, due_at INTEGER NOT NULL, payload TEXT NOT NULL);`,
	// v10: the language each device reads, so a push that never passes through the app is already in that language.
	// A function rather than SQL: SQLite has no "ADD COLUMN IF NOT EXISTS", and a database stepped back and reopened runs this again.
	(db) => addColumn(db, "notification_devices", "lang", "TEXT"),
	// v11: a name each device gives itself and when it was last heard from, so the device list can tell one phone from another.
	(db) => {
		addColumn(db, "notification_devices", "name", "TEXT");
		addColumn(db, "notification_devices", "last_seen", "INTEGER");
	},
	// v12: what the device is running ("macOS 15.1 · arm64") and which client ("Desktop app 0.1.42"), to tell two similar devices apart.
	(db) => {
		addColumn(db, "notification_devices", "os", "TEXT");
		addColumn(db, "notification_devices", "app", "TEXT");
	},
	// v13: one access token per paired device. Only the SHA-256 of a token is kept.
	`CREATE TABLE IF NOT EXISTS device_tokens (id TEXT PRIMARY KEY, name TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, last_used_at INTEGER);`,
	// v14: context compaction. Messages with seq <= upto_seq are replaced, for the model only, by `summary`; the transcript itself is untouched.
	`CREATE TABLE IF NOT EXISTS session_compactions (
		id            INTEGER PRIMARY KEY AUTOINCREMENT,
		session_id    TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
		upto_seq      INTEGER NOT NULL,
		summary       TEXT NOT NULL,
		tokens_before INTEGER NOT NULL,
		usage         TEXT,
		created_at    INTEGER NOT NULL
	);
	CREATE INDEX IF NOT EXISTS session_compactions_session ON session_compactions(session_id, id);`,
	// v15: skill on/off overrides that apply to a single session only.
	`CREATE TABLE IF NOT EXISTS session_skills (
		session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
		name       TEXT NOT NULL,
		enabled    INTEGER NOT NULL,
		PRIMARY KEY (session_id, name)
	);`,
	// v16: entries that server extensions keep on a session (not part of the transcript, never sent to the model).
	`CREATE TABLE IF NOT EXISTS extension_entries (
		id         INTEGER PRIMARY KEY AUTOINCREMENT,
		session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
		extension  TEXT NOT NULL,
		type       TEXT NOT NULL,
		data       TEXT NOT NULL,
		created_at INTEGER NOT NULL
	);
	CREATE INDEX IF NOT EXISTS extension_entries_session ON extension_entries(session_id, extension, id);`,
	// v17: the apps no longer offer "read-only": `ask` now means "confirm only what reaches outside the project". A session or
	// saved default stuck on read-only would have no way back out of it, so both fold into `ask`.
	(db) => {
		// The column is dropped further down: a database stepped back past that and reopened has none left to fold.
		if (columns(db, "sessions").includes("approval")) db.exec("UPDATE sessions SET approval = 'ask' WHERE approval = 'readonly'");
		db.exec(`DELETE FROM settings WHERE key = 'default_approval' AND data = '"readonly"'`);
	},
	// v18: a name per session in a group (JSON { sessionId: name }). Unused since v22; dropped in v23.
	(db) => addColumn(db, "groups", "names", "TEXT NOT NULL DEFAULT '{}'"),
	// v19: a name for each session (since moved out of core, see v22): the column is added; older databases already had names given here.
	(db) => addColumn(db, "sessions", "name", "TEXT NOT NULL DEFAULT ''"),
	// v20: what a session's agent works on (written by the system model). Any client or extension may read it.
	(db) => addColumn(db, "sessions", "purpose", "TEXT NOT NULL DEFAULT ''"),
	// v21: a group's tag (its name with dashes, any case) must differ from every other group's and from the names extensions
	// gave sessions at the time. Older duplicates keep the first (by creation) and get " 2", " 3", ... appended.
	(db) => {
		const handle = (n: string) => n.trim().replace(/\s+/g, "-").toLowerCase();
		const taken = new Set((db.query("SELECT name FROM sessions WHERE closed = 0 AND name != ''").all() as { name: string }[]).map((r) => r.name.toLowerCase()));
		const set = db.query("UPDATE groups SET name = $name WHERE id = $id");
		for (const g of db.query("SELECT id, name FROM groups ORDER BY created_at, id").all() as { id: string; name: string }[]) {
			let name = g.name;
			for (let n = 2; taken.has(handle(name)); n++) name = `${g.name} ${n}`;
			taken.add(handle(name));
			if (name !== g.name) set.run({ id: g.id, name });
		}
	},
	// The approval option is gone: every tool runs without asking, so neither the per-session policy nor the saved default is kept.
	(db) => {
		dropColumn(db, "sessions", "approval");
		db.exec("DELETE FROM settings WHERE key = 'default_approval'");
	},
	// Images uploaded as model icons (a model's `icon` is "img:<id>").
	`CREATE TABLE IF NOT EXISTS model_icons (id TEXT PRIMARY KEY, mime TEXT NOT NULL, data BLOB NOT NULL, created_at INTEGER NOT NULL);`,
	// v22: names are no longer a core concept. A generic per-session store for extensions takes over and the column goes.
	`CREATE TABLE IF NOT EXISTS extension_session_data (
		session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
		extension  TEXT NOT NULL,
		key        TEXT NOT NULL,
		value      TEXT NOT NULL,
		PRIMARY KEY (session_id, extension, key)
	);`,
	(db) => dropColumn(db, "sessions", "name"),
	// v23: nothing reads groups.names any more. Drop the column.
	(db) => dropColumn(db, "groups", "names"),
	// v24: what finished while nobody was looking is kept by the server, so every device shows (and clears) the same marks.
	`CREATE TABLE IF NOT EXISTS session_unread (
		session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
		kind       TEXT NOT NULL,
		at         INTEGER NOT NULL
	);`,
	// v25: a session can be archived: still open (not closed), but tucked away in the apps' archive instead of the active list.
	(db) => addColumn(db, "sessions", "archived", "INTEGER NOT NULL DEFAULT 0"),
	// v26: session @names are part of the core again (peer(action=send) / peer(action=read) address sessions by them). Active sessions are numbered in creation order.
	(db) => {
		addColumn(db, "sessions", "name", "TEXT NOT NULL DEFAULT ''");
		const taken = new Set<string>((db.query("SELECT name FROM groups").all() as { name: string }[]).map((g) => groupHandle(g.name).toLowerCase()));
		const set = db.query("UPDATE sessions SET name = $name WHERE id = $id");
		for (const s of db.query("SELECT id FROM sessions WHERE name = '' AND closed = 0 ORDER BY created_at, id").all() as { id: string }[]) {
			const name = nextMemberName(taken);
			taken.add(name.toLowerCase());
			set.run({ id: s.id, name });
		}
	},
	// v27: sessions that asked to hear about another session's end or question (peer(action=send) notify / peer(action=create)); survives restarts.
	`CREATE TABLE IF NOT EXISTS peer_watch (
		target_id  TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
		watcher_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
		PRIMARY KEY (target_id, watcher_id)
	);`,
	// v28: per-session mute. The feature is gone and nothing reads or writes the column any more; it stays (never dropped) so old rows and migrations are untouched.
	(db) => addColumn(db, "sessions", "muted", "INTEGER NOT NULL DEFAULT 0"),
	// v29: the archive is gone. A session is either in the active list or closed; whatever was tucked away is closed, so
	// nothing the apps listed disappears, and the column goes with the feature.
	(db) => {
		db.exec("UPDATE sessions SET closed = 1 WHERE archived = 1 AND closed = 0");
		dropColumn(db, "sessions", "archived");
	},
	// v30: previously normalized romanized Korean pool names back to Korean; superseded by the codename migration below.
	() => {},
	// v31: deduplicate active sessions whose handles collide case-insensitively. The oldest session keeps the name;
	// each later one takes the next free codename. Closed sessions are untouched here and deduplicated in a later step.
	(db) => {
		const taken = new Set<string>((db.query("SELECT name FROM groups").all() as { name: string }[]).map((g) => nameKey(groupHandle(g.name))));
		const dupes: string[] = [];
		for (const s of db.query("SELECT id, name FROM sessions WHERE closed = 0 AND name != '' ORDER BY created_at, id").all() as { id: string; name: string }[]) {
			if (taken.has(nameKey(s.name))) dupes.push(s.id); // a later holder of a name already in use
			else taken.add(nameKey(s.name));
		}
		// only the duplicates move, and only after every kept name is reserved, so nobody else's name is taken from them
		const set = db.query("UPDATE sessions SET name = $name WHERE id = $id");
		for (const id of dupes) {
			const name = nextMemberName(taken);
			taken.add(nameKey(name));
			set.run({ id, name });
		}
	},
	// v32: scheduled tasks: a prompt sent to an existing session once, or every so often. Rows go with their session.
	// last_status is free text on purpose (ok / skipped_busy / skipped_closed / skipped_expired / error): a new state needs no migration.
	`CREATE TABLE IF NOT EXISTS scheduled_tasks (
		id          TEXT PRIMARY KEY,
		session_id  TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
		title       TEXT,
		prompt      TEXT NOT NULL,
		kind        TEXT NOT NULL CHECK (kind IN ('once', 'interval')),
		run_at      INTEGER,
		every_ms    INTEGER,
		enabled     INTEGER NOT NULL DEFAULT 1,
		next_run_at INTEGER,
		last_run_at INTEGER,
		last_status TEXT,
		last_error  TEXT,
		fail_count  INTEGER NOT NULL DEFAULT 0,
		created_at  INTEGER NOT NULL,
		updated_at  INTEGER NOT NULL
	);
	CREATE INDEX IF NOT EXISTS scheduled_tasks_due ON scheduled_tasks(enabled, next_run_at);
	CREATE INDEX IF NOT EXISTS scheduled_tasks_session ON scheduled_tasks(session_id);`,
	// v33: seek directly to the next session, including ties within a millisecond.
	`DROP INDEX IF EXISTS sessions_updated; DROP INDEX IF EXISTS sessions_closed;
	 CREATE INDEX sessions_updated ON sessions(updated_at DESC, id DESC);
	 CREATE INDEX sessions_closed ON sessions(closed, updated_at DESC, id DESC);`,
	// A null service tier preserves the existing provider default; a tier is explicitly selected.
	(db) => addColumn(db, "sessions", "service_tier", "TEXT"),
	// Optional working folder override for tools. Sidebar placement stays with cwd.
	(db) => addColumn(db, "sessions", "active_dir", "TEXT"),
	// A closed session keeps its @name now (peer resume finds it by that name), so no two sessions may share one, closed
	// ones included. Before, closing gave the name up and a later session could take it. Per name, an open session keeps
	// it (v31 left at most one), else the oldest closed one; every other holder (always closed) takes the next free name.
	// Only the name column changes, nothing is deleted. Running it again finds no duplicates and changes nothing.
	(db) => {
		const taken = new Set<string>((db.query("SELECT name FROM groups").all() as { name: string }[]).map((g) => nameKey(groupHandle(g.name))));
		const dupes: string[] = [];
		for (const s of db.query("SELECT id, name FROM sessions WHERE name != '' ORDER BY closed, created_at, id").all() as { id: string; name: string }[]) {
			if (taken.has(nameKey(s.name))) dupes.push(s.id);
			else taken.add(nameKey(s.name));
		}
		const set = db.query("UPDATE sessions SET name = $name WHERE id = $id");
		for (const id of dupes) {
			const name = nextMemberName(taken);
			taken.add(nameKey(name));
			set.run({ id, name });
		}
	},
	// Tracks runs currently in progress so a server crash / SIGKILL / sudden reboot can finalize them as errors on the next start.
	`CREATE TABLE IF NOT EXISTS active_runs (
		session_id     TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
		origin         TEXT NOT NULL,
		started_at     INTEGER NOT NULL,
		pending_prompt TEXT
	);`,
	// One long-running goal per session: the agent keeps working across turns until complete, blocked, paused or budget-limited.
	`CREATE TABLE IF NOT EXISTS session_goals (
		session_id        TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
		goal_id           TEXT NOT NULL,
		objective         TEXT NOT NULL,
		status            TEXT NOT NULL DEFAULT 'active',
		token_budget      INTEGER,
		tokens_used       INTEGER NOT NULL DEFAULT 0,
		time_used_seconds INTEGER NOT NULL DEFAULT 0,
		created_at        INTEGER NOT NULL,
		updated_at        INTEGER NOT NULL
	);
	CREATE INDEX IF NOT EXISTS idx_session_goals_status ON session_goals(status);`,
	// Partial index for GET /delegates so it searches only delegate messages instead of scanning every transcript row.
	`CREATE INDEX IF NOT EXISTS messages_delegate ON messages(role, created_at, seq) WHERE instr(data, '"delegate"') > 0;`,
	// Ensure events.session_id cascades when a session is deleted (older databases created events without a foreign key).
	(db) => {
		const fks = db.query("PRAGMA foreign_key_list(events)").all() as { table: string; from: string; on_delete: string }[];
		if (fks.some((fk) => fk.table === "sessions" && fk.from === "session_id" && fk.on_delete.toUpperCase() === "CASCADE")) return;
		db.exec(`
			DELETE FROM events WHERE session_id IS NOT NULL AND session_id NOT IN (SELECT id FROM sessions);
			CREATE TABLE events_new (
				id         INTEGER PRIMARY KEY AUTOINCREMENT,
				session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
				type       TEXT NOT NULL,
				data       TEXT NOT NULL,
				ts         INTEGER NOT NULL
			);
			INSERT INTO events_new (id, session_id, type, data, ts)
				SELECT id, session_id, type, data, ts FROM events;
			DROP TABLE events;
			ALTER TABLE events_new RENAME TO events;
			CREATE INDEX IF NOT EXISTS events_session ON events(session_id, id);
		`);
	},
	// Hot-path indexes: event pruning by ts, message usage/delegate queries by (session_id, role, seq),
	// session workdir grouping by cwd, and extension entries listing by (session_id, id).
	`CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts);
	 CREATE INDEX IF NOT EXISTS idx_messages_session_role_seq ON messages(session_id, role, seq);
	 CREATE INDEX IF NOT EXISTS idx_sessions_cwd ON sessions(cwd);
	 CREATE INDEX IF NOT EXISTS idx_extension_entries_session_id ON extension_entries(session_id, id);`,
	// Replace legacy Korean person-name handles with language-neutral lineage codenames (A1, B1, A2, ...).
	// Open sessions are assigned first so the active sidebar starts cleanly at A1, B1, C1...; custom non-Hangul handles stay untouched.
	(db) => {
		const legacyKorean = /^[\uac00-\ud7a3]+\d*$/;
		const rows = db.query("SELECT id, name, parent_id, closed FROM sessions ORDER BY closed ASC, created_at ASC, id ASC").all() as {
			id: string;
			name: string;
			parent_id: string | null;
			closed: number;
		}[];
		const toMigrate = rows.filter((r) => legacyKorean.test(r.name));
		if (!toMigrate.length) return;
		const migrateIds = new Set(toMigrate.map((r) => r.id));
		const taken = new Set<string>(
			(db.query("SELECT name FROM groups").all() as { name: string }[]).map((g) => nameKey(groupHandle(g.name))),
		);
		const resolved = new Map<string, string>();
		for (const r of rows) {
			if (!migrateIds.has(r.id) && r.name) {
				taken.add(nameKey(r.name));
				resolved.set(r.id, r.name);
			}
		}
		const parentOf = new Map(rows.map((r) => [r.id, r.parent_id]));
		const ancestorName = (id: string): string | undefined => {
			const seen = new Set<string>([id]);
			let cur = parentOf.get(id);
			while (cur && !seen.has(cur)) {
				seen.add(cur);
				const found = resolved.get(cur);
				if (found) return found;
				cur = parentOf.get(cur);
			}
			return undefined;
		};
		const set = db.query("UPDATE sessions SET name = $name WHERE id = $id");
		for (const r of toMigrate) {
			const name = nextMemberName(taken, ancestorName(r.id));
			taken.add(nameKey(name));
			resolved.set(r.id, name);
			set.run({ id: r.id, name });
		}
	},
	// Persist cross-session schedule creator so ownership survives server restarts and updates.
	(db) => addColumn(db, "scheduled_tasks", "created_by_session_id", "TEXT"),
	// Cache stdio MCP server tool schemas keyed by server name and SHA-256 config hash for lazy startup on boot.
	`CREATE TABLE IF NOT EXISTS mcp_tool_cache (
		server_name TEXT PRIMARY KEY,
		config_hash TEXT NOT NULL,
		tools_json  TEXT NOT NULL,
		updated_at  INTEGER NOT NULL
	);`,
	// Tracks which session labels were auto-written by the system model and the user-message count at the last describe/refresh.
	`CREATE TABLE IF NOT EXISTS session_describe_state (
		session_id      TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
		title_auto      INTEGER NOT NULL DEFAULT 0,
		purpose_auto    INTEGER NOT NULL DEFAULT 0,
		last_user_count INTEGER NOT NULL DEFAULT 0
	);`,
	// Turn-level file snapshots captured before agent write/edit mutations for safe rewind.
	`CREATE TABLE IF NOT EXISTS file_checkpoints (
		id             INTEGER PRIMARY KEY AUTOINCREMENT,
		session_id     TEXT    NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
		turn_seq       INTEGER NOT NULL,
		path           TEXT    NOT NULL,
		rel_path       TEXT    NOT NULL,
		existed        INTEGER NOT NULL,
		before_content BLOB,
		before_hash    TEXT,
		before_mode    INTEGER,
		after_hash     TEXT,
		size_bytes     INTEGER NOT NULL DEFAULT 0,
		skipped_reason TEXT,
		created_at     INTEGER NOT NULL,
		UNIQUE(session_id, turn_seq, path)
	);
	CREATE INDEX IF NOT EXISTS idx_file_checkpoints_session_turn
		ON file_checkpoints(session_id, turn_seq);`,
	// Drop redundant (session_id, turn_seq) index covered by UNIQUE(session_id, turn_seq, path)
	// and add created_at index for global LRU pruning.
	`DROP INDEX IF EXISTS idx_file_checkpoints_session_turn;
	CREATE INDEX IF NOT EXISTS idx_file_checkpoints_created_at
		ON file_checkpoints(created_at, session_id, turn_seq);`,
	// Persisted per-session history revision for rewind CAS across restarts and transcript/checkpoint mutations.
	(db) => addColumn(db, "sessions", "history_revision", "INTEGER NOT NULL DEFAULT 0"),
	// Bind mobile notification device registrations to the token that registered them ("__admin__" or paired token id);
	// clear pre-upgrade unattributed rows once so revoked/unknown legacy devices cannot keep receiving pushes.
	(db) => {
		addColumn(db, "notification_devices", "owner_token", "TEXT");
		db.exec("DELETE FROM notification_devices WHERE owner_token IS NULL");
	},
	// Mark sessions dedicated to scheduled tasks so the client can separate them from regular workspace folders.
	(db) => addColumn(db, "sessions", "scheduled", "INTEGER NOT NULL DEFAULT 0"),
	// Was: drop stored subscription (OAuth) logins while they were unsupported. Logins are back, so this step is a no-op
	// kept only to hold the migration numbering stable (databases that already ran it simply lost those logins).
	() => {},
	// Sessions driven by an official agent CLI over ACP: the CLI's own session id, so a restart resumes the same conversation.
	`CREATE TABLE IF NOT EXISTS acp_sessions (
		session_id     TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
		profile_id     TEXT NOT NULL,
		acp_session_id TEXT NOT NULL,
		updated_at     INTEGER NOT NULL
	);`,
	// An agent CLI chat whose account was chosen by hand: automatic account switching leaves it on that account.
	(db) => addColumn(db, "sessions", "account_pinned", "INTEGER NOT NULL DEFAULT 0"),
	// Remember where the CLI accepted this binding. A move must not silently replace it.
	(db) => addColumn(db, "acp_sessions", "cwd", "TEXT"),
	// A scheduled task an agent made or changed: its runs ask a person before an agent CLI's tool runs.
	(db) => {
		addColumn(db, "scheduled_tasks", "agent_authored", "INTEGER NOT NULL DEFAULT 0");
		// who last wrote an older task's prompt is not known (an agent may have changed the owner's): its runs ask a person
		// until the owner writes its prompt anew
		db.exec("UPDATE scheduled_tasks SET agent_authored = 1");
	},
	// Sparse per-session tool choices are live preferences, not part of the frozen context snapshot.
	(db) => {
		addColumn(db, "sessions", "tool_overrides", "TEXT NOT NULL DEFAULT '{}'");
		addColumn(db, "sessions", "name_pinned", "INTEGER NOT NULL DEFAULT 0");
	},
	// The /clear client closes the source only after transferring its pane and pins. A retry in between reuses the replacement.
	`CREATE TABLE IF NOT EXISTS pending_clears (
		source TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
		replacement TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE
	);`,
	(db) => addColumn(db, "sessions", "token_budget", "INTEGER"),
	// Two development builds independently used this version number. Reconcile
	// both additive changes in the next step even if either one already ran.
	(db) => addColumn(db, "notification_devices", "previews", "INTEGER NOT NULL DEFAULT 1"),
	(db) => {
		addColumn(db, "notification_devices", "previews", "INTEGER NOT NULL DEFAULT 1");
		// Keep local execution grants out of portable settings and extension-owned data.
		db.exec(`CREATE TABLE IF NOT EXISTS extension_execution (
			id INTEGER PRIMARY KEY CHECK (id = 1),
			data TEXT NOT NULL,
			quarantined TEXT
		);`);
	},
	// A manual title may equal the first message or even the placeholder.
	(db) => {
		addColumn(db, "sessions", "title_pinned", "INTEGER NOT NULL DEFAULT 0");
		addColumn(db, "acp_sessions", "home_modes", "TEXT");
	},
	// The session a peer-made one is listed under. Not `parent_id`: forks and scheduled chats have a parent too, and stay on their own.
	(db) => addColumn(db, "sessions", "listed_under", "TEXT"),
	// A second write to one file in the same turn found something other than what the turn's earlier write left
	// (someone edited or deleted it in between). Recorded so a rewind reports it instead of overwriting that text.
	// NULL on every row that saw no such change, which is what the old rows mean.
	(db) => addColumn(db, "file_checkpoints", "mid_turn_change", "TEXT"),
	// Network delete authority belongs to this exact session, not its name, parent or descendants.
	`CREATE TABLE IF NOT EXISTS peer_origin (
		session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
		source_id TEXT NOT NULL,
		sender_id TEXT NOT NULL
	);`,
	// v68: keep a small read projection, not a second copy of tool output. Invalidate it even
	// when an older binary rewrites the source row. No history rewrite or startup backfill.
	`CREATE TABLE IF NOT EXISTS tool_previews (
		session_id TEXT NOT NULL, seq INTEGER NOT NULL, data TEXT NOT NULL, bytes INTEGER NOT NULL,
		PRIMARY KEY(session_id, seq),
		FOREIGN KEY(session_id, seq) REFERENCES messages(session_id, seq) ON DELETE CASCADE
	) WITHOUT ROWID;
	CREATE TRIGGER IF NOT EXISTS invalidate_tool_preview AFTER UPDATE OF role, data ON messages
	WHEN OLD.role = 'toolResult' BEGIN
		DELETE FROM tool_previews WHERE session_id = OLD.session_id AND seq = OLD.seq;
	END;`,
	// v69: queued client input can outlive the run marker (pause or deferred compaction).
	// Keep it out of the transcript. After a crash it is a draft, never an instruction to execute.
	`CREATE TABLE IF NOT EXISTS queue_drafts (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
		recovered INTEGER NOT NULL DEFAULT 0,
		position INTEGER NOT NULL, text TEXT NOT NULL, attachments TEXT NOT NULL
	);
	CREATE INDEX IF NOT EXISTS queue_drafts_session ON queue_drafts(session_id, recovered, position);`,
	// Folder switches are transcript markers, not model messages; retain them beyond event replay.
	`CREATE TABLE IF NOT EXISTS session_workdir_changes (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
		seq INTEGER NOT NULL, from_dir TEXT NOT NULL, to_dir TEXT NOT NULL,
		back INTEGER NOT NULL, created_at INTEGER NOT NULL
	);
	CREATE INDEX IF NOT EXISTS workdir_changes_session ON session_workdir_changes(session_id, id);`,
	// Older markers have no known actor. Peer handles are historical snapshots, not foreign keys.
	(db) => {
		addColumn(db, "session_workdir_changes", "actor", "TEXT");
		addColumn(db, "session_workdir_changes", "peer_id", "TEXT");
		addColumn(db, "session_workdir_changes", "peer_name", "TEXT");
		addColumn(db, "session_workdir_changes", "home", "INTEGER");
	},
	// Keep the latest handoff independent of transcript compaction. Existing goals have no checkpoint.
	(db) => {
		addColumn(db, "session_goals", "progress", "TEXT");
		addColumn(db, "session_goals", "next_step", "TEXT");
		addColumn(db, "session_goals", "stop_reason", "TEXT");
	},
	`CREATE TABLE IF NOT EXISTS session_settings_changes (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
		seq INTEGER NOT NULL, changes TEXT NOT NULL, created_at INTEGER NOT NULL
	);
	CREATE INDEX IF NOT EXISTS settings_changes_session ON session_settings_changes(session_id, id);`,
	// Direct child lookups should not scan every open session. Most rows are roots.
	`CREATE INDEX IF NOT EXISTS sessions_open_children ON sessions(listed_under) WHERE closed = 0 AND listed_under IS NOT NULL;`,
];

/** Cap WAL file size after checkpointing (8 MiB) so a burst delete never leaves a multi-hundred-MB -wal behind. */
export const WAL_JOURNAL_SIZE_LIMIT = 8 * 1024 * 1024;
/** Max pages reclaimed per `maintainDb` pass (~256 MiB at 4 KiB pages); bounded further by `budgetMs`. */
export const DEFAULT_INCREMENTAL_VACUUM_PAGES = 65536;
/** Pages reclaimed per individual `PRAGMA incremental_vacuum` call (~8 MiB at 4 KiB pages). */
const INCREMENTAL_VACUUM_CHUNK_PAGES = 2048;
/** Wall-clock budget for incremental page reclamation inside `maintainDb` so the event loop stays responsive. */
export const DEFAULT_MAINTAIN_BUDGET_MS = 250;
/** Only auto-convert legacy `auto_vacuum = NONE` DBs when live data is at or below this threshold (256 MiB). */
export const MAX_AUTO_VACUUM_LIVE_BYTES = 256 * 1024 * 1024;
/** Cooldown after an interrupted or failed VACUUM attempt so a crash/kill never triggers a retry loop. */
export const VACUUM_RETRY_COOLDOWN_MS = 7 * 24 * 3600_000;
/** Require at least 2.5x the DB+WAL size in free space on both the DB and SQLite temp filesystems before VACUUM. */
const VACUUM_FREE_SPACE_FACTOR = 2.5;

function pragmaInt(db: Database, name: string): number {
	const row = db.query(`PRAGMA ${name}`).get() as Record<string, unknown> | null;
	const value = row ? Object.values(row)[0] : 0;
	return typeof value === "number" ? value : 0;
}

/** Cheap between-sweep check. Keep a small pool for reuse rather than vacuuming every delete. */
export function needsPageReclaim(db: Database): boolean {
	return pragmaInt(db, "freelist_count") * pragmaInt(db, "page_size") >= 16 * 1024 * 1024
		&& pragmaInt(db, "auto_vacuum") === 2;
}

function freeBytesAt(dir: string): number | null {
	try {
		const fs = statfsSync(dir);
		const free = Number(fs.bavail) * Number(fs.bsize);
		return Number.isFinite(free) ? free : null;
	} catch {
		return null;
	}
}

export function hasRoomForVacuum(path: string): boolean {
	try {
		let size = statSync(path).size;
		try { size += statSync(`${path}-wal`).size; } catch { /* no wal */ }
		const required = size * VACUUM_FREE_SPACE_FACTOR;
		const dbDirFree = freeBytesAt(dirname(path));
		if (dbDirFree === null || dbDirFree < required) return false;
		// SQLite VACUUM writes a temporary copy into its temp directory (SQLITE_TMPDIR / TMPDIR / os.tmpdir()),
		// which may sit on a smaller filesystem (e.g. tmpfs) than the DB directory.
		const sqliteTmp = process.env.SQLITE_TMPDIR || process.env.TMPDIR || tmpdir();
		const tmpFree = freeBytesAt(sqliteTmp);
		if (tmpFree === null || tmpFree < required) return false;
		return true;
	} catch {
		return false;
	}
}

export function openDb(path: string): Database {
	const fileDb = path !== ":memory:";
	if (fileDb) mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const db = new Database(path, { create: true, strict: true });
	// New file DBs can opt into INCREMENTAL auto_vacuum for free before any table is created.
	if (fileDb && pragmaInt(db, "page_count") === 0) {
		db.exec("PRAGMA auto_vacuum = INCREMENTAL");
	}
	db.exec("PRAGMA journal_mode = WAL");
	db.exec("PRAGMA synchronous = NORMAL");
	db.exec("PRAGMA foreign_keys = ON");
	db.exec("PRAGMA busy_timeout = 5000");
	db.exec(`PRAGMA journal_size_limit = ${WAL_JOURNAL_SIZE_LIMIT}`);
	migrate(db);
	// A legacy binary may have run retention on this same file after the schema upgrade.
	// Recover only a missing prefix at open, never holes in a live or filtered stream.
	// A valid high floor can reflect a non-prefix prune. If the value is impossible,
	// require one fresh snapshot at the current head, never an unreachable cursor.
	db.exec(`WITH bounds AS (
		SELECT COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'events'), 0) AS head,
			(SELECT MIN(id) - 1 FROM events) AS prefix,
			(SELECT data FROM settings WHERE key = 'events_pruned_through') AS recorded
	), recovery AS (
		SELECT recorded, CASE
			WHEN recorded IS NULL THEN COALESCE(prefix, head)
			WHEN recorded != CAST(CAST(recorded AS INTEGER) AS TEXT)
				OR CAST(recorded AS INTEGER) NOT BETWEEN 0 AND head THEN head
			ELSE MAX(CAST(recorded AS INTEGER), COALESCE(prefix, head)) END AS floor
		FROM bounds
	)
	INSERT INTO settings(key, data)
		SELECT 'events_pruned_through', CAST(floor AS TEXT) FROM recovery
		WHERE (recorded IS NULL AND floor > 0) OR recorded != CAST(floor AS TEXT)
		ON CONFLICT(key) DO UPDATE SET data = excluded.data`);
	if (fileDb) {
		for (const file of [path, `${path}-wal`, `${path}-shm`]) {
			if (existsSync(file)) try { chmodSync(file, 0o600); } catch { /* unsupported FS */ }
		}
	}
	return db;
}

export type AutoVacuumConversionResult = {
	status:
		| "already_incremental"
		| "converted"
		| "skipped_memory"
		| "skipped_empty"
		| "skipped_large"
		| "skipped_cooldown"
		| "skipped_no_space"
		| "failed";
	liveBytes?: number;
	freelistBytes?: number;
};

/**
 * One-time conversion of a legacy `auto_vacuum = NONE` SQLite file to `INCREMENTAL` via `VACUUM`.
 * Intended to run AFTER startup event pruning and AFTER the HTTP server is listening (when idle),
 * never synchronously inside `openDb()`, so large DBs cannot block server startup or trigger sidecar timeouts.
 */
export function convertToIncrementalAutoVacuum(
	db: Database,
	path: string,
	opts: {
		maxLiveBytes?: number;
		force?: boolean;
		retryCooldownMs?: number;
		hasRoom?: (path: string) => boolean;
		onLog?: (msg: string) => void;
		now?: () => number;
	} = {},
): AutoVacuumConversionResult {
	if (path === ":memory:") return { status: "skipped_memory" };
	const mode = pragmaInt(db, "auto_vacuum");
	if (mode === 2) return { status: "already_incremental" };
	const pageCount = pragmaInt(db, "page_count");
	if (pageCount === 0) return { status: "skipped_empty" };

	const pageSize = pragmaInt(db, "page_size") || 4096;
	const freelistCount = pragmaInt(db, "freelist_count");
	const liveBytes = Math.max(0, pageCount - freelistCount) * pageSize;
	const freelistBytes = freelistCount * pageSize;
	const now = opts.now ?? Date.now;
	const force = opts.force ?? false;
	const maxLiveBytes = opts.maxLiveBytes ?? MAX_AUTO_VACUUM_LIVE_BYTES;

	if (!force && liveBytes > maxLiveBytes) {
		const liveMb = Math.round(liveBytes / (1024 * 1024));
		const freeMb = Math.round(freelistBytes / (1024 * 1024));
		opts.onLog?.(
			`db: skipping automatic incremental auto_vacuum conversion (live data ${liveMb} MiB > ${Math.round(maxLiveBytes / (1024 * 1024))} MiB); ` +
				`restart with PIPAYA_DB_VACUUM=1 when idle to reclaim ${freeMb} MiB of free pages`,
		);
		return { status: "skipped_large", liveBytes, freelistBytes };
	}

	const markerPath = `${path}.vacuum-attempted`;
	const cooldownMs = opts.retryCooldownMs ?? VACUUM_RETRY_COOLDOWN_MS;
	if (!force && existsSync(markerPath)) {
		try {
			const lastAttempt = Number(readFileSync(markerPath, "utf8").trim());
			if (Number.isFinite(lastAttempt) && now() - lastAttempt < cooldownMs) {
				opts.onLog?.("db: skipping incremental auto_vacuum conversion (previous attempt did not complete; cooling down)");
				return { status: "skipped_cooldown", liveBytes, freelistBytes };
			}
		} catch { /* unreadable marker: proceed */ }
	}

	const checkRoom = opts.hasRoom ?? hasRoomForVacuum;
	if (!checkRoom(path)) {
		opts.onLog?.("db: skipping incremental auto_vacuum conversion (insufficient free disk space on DB or temp filesystem)");
		return { status: "skipped_no_space", liveBytes, freelistBytes };
	}

	// Write the attempt marker BEFORE running VACUUM so a crash or SIGKILL mid-VACUUM cannot cause a boot retry loop.
	try { writeFileSync(markerPath, String(now()), { mode: 0o600 }); } catch { /* best effort */ }

	try {
		db.exec("PRAGMA auto_vacuum = INCREMENTAL");
		db.exec("VACUUM");
		db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
		try { unlinkSync(markerPath); } catch { /* already gone */ }
		opts.onLog?.(`db: converted to incremental auto_vacuum (reclaimed ${Math.round(freelistBytes / (1024 * 1024))} MiB of free pages)`);
		return { status: "converted", liveBytes, freelistBytes };
	} catch (e) {
		opts.onLog?.(`db: incremental auto_vacuum conversion failed: ${String(e)}`);
		return { status: "failed", liveBytes, freelistBytes };
	}
}

/**
 * Reclaim freed SQLite pages incrementally within a wall-clock budget, truncate the WAL when idle,
 * and refresh planner statistics. Safe to call periodically and before closing the database.
 */
export function maintainDb(
	db: Database,
	opts: { maxIncrementalPages?: number; budgetMs?: number; chunkPages?: number } = {},
): { reclaimedPages: number; remainingPages: number; walTruncated: boolean } {
	const maxPages = opts.maxIncrementalPages ?? DEFAULT_INCREMENTAL_VACUUM_PAGES;
	const budgetMs = opts.budgetMs ?? DEFAULT_MAINTAIN_BUDGET_MS;
	const chunk = Math.max(1, Math.floor(opts.chunkPages ?? INCREMENTAL_VACUUM_CHUNK_PAGES));
	let reclaimedPages = 0;
	if (maxPages > 0 && pragmaInt(db, "auto_vacuum") === 2) {
		const started = Date.now();
		while (reclaimedPages < maxPages) {
			const before = pragmaInt(db, "freelist_count");
			if (before <= 0) break;
			const step = Math.min(chunk, Math.floor(maxPages - reclaimedPages));
			db.exec(`PRAGMA incremental_vacuum(${step})`);
			const after = pragmaInt(db, "freelist_count");
			const freed = Math.max(0, before - after);
			reclaimedPages += freed;
			if (freed === 0 || after === 0) break;
			if (budgetMs > 0 && Date.now() - started >= budgetMs) break;
		}
	}
	const cp = db.query("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy?: number } | null;
	const walTruncated = cp !== null && cp.busy === 0;
	db.exec("PRAGMA optimize");
	return { reclaimedPages, remainingPages: pragmaInt(db, "freelist_count"), walTruncated };
}

function migrate(db: Database): void {
	const current = (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
	for (let v = current; v < MIGRATIONS.length; v++) {
		db.transaction(() => {
			const step = MIGRATIONS[v] as string | ((db: Database) => void);
			if (typeof step === "string") db.exec(step); else step(db);
			db.exec(`PRAGMA user_version = ${v + 1}`);
		})();
	}
}
