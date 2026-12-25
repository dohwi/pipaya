/**
 * Attachments go with their chat. What a user attaches is saved in the working directory (`.pipaya/uploads`, see
 * uploads.ts) and nothing else ever removes it. When a chat is deleted, the files its own messages came with are deleted
 * too, except one that something may still want: another chat, a scheduled task or a goal mentions it, git tracks it, or
 * it is no longer the file that was attached (its content is compared). A file saved in a folder the chat has left since
 * stays as well, also when the folder was a link that leads elsewhere by now.
 *
 * Nothing is deleted while another pipaya server is installed for the same user (stable next to canary, the desktop app
 * next to a standalone server): its chats can work in the same folders and name the same files, and this database does
 * not know them.
 *
 * Runs in the background, because looking for other mentions reads every transcript once. A server that stops meanwhile
 * leaves the files where they are.
 */
import type { Database } from "bun:sqlite";
import { constants, existsSync, lstatSync, realpathSync, type Stats, unlinkSync } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { buildChildEnv } from "./child-env.ts";
import { contentSum, notedUploads, UPLOAD_DIR } from "./uploads.ts";

/** The random start of every saved name. It alone counts as a mention, however the rest of the path is spelled. */
const ID = /[0-9a-f]{6}-/g;
const idOf = (path: string) => /^[0-9a-f]{6}-/.exec(basename(path))?.[0];
const GIT_TIMEOUT_MS = 5_000;

/**
 * Texts outside the transcripts that can name a file: mail and notes waiting for a chat, a prompt cut off by a restart, the
 * title or role somebody gave a chat, and so on. A new column that holds such a text belongs here. Not searched: events
 * (they repeat the transcripts), contexts (the instructions a chat started with), notifications.
 */
const ELSEWHERE = [
	["settings", "data"], ["client_settings", "data"], ["scheduled_tasks", "prompt"], ["scheduled_tasks", "title"],
	["session_goals", "objective"], ["active_runs", "pending_prompt"],
	["sessions", "system_prompt"], ["sessions", "title"], ["sessions", "purpose"], ["groups", "name"],
	["session_compactions", "summary"], ["file_checkpoints", "path"], ["extension_entries", "data"], ["extension_session_data", "value"],
].map(([table, column]) => `SELECT ${column} AS text FROM ${table} WHERE ${column} IS NOT NULL`).join(" UNION ALL ");

/** `at`: when its message was written, which is after the file was. `seen`: the file on disk when its content was compared. */
type Attachment = { path: string; size: number; sum: string; at: number; seen?: Stats };

const real = (path: string): string => { try { return realpathSync(path); } catch { return resolve(path); } };

/** The folder itself: neither it nor a folder above it is a link to some other place. */
function isRealFolder(dir: string): boolean {
	try { return realpathSync(dir) === dir; } catch { return false; }
}

/**
 * Whether another pipaya server keeps a database in one of the usual places: the data folders of `install.sh` and of the
 * desktop apps (`app_local_data_dir` in client/src-tauri/src/lib.rs). One in a folder of its own choice is not found.
 */
export function hasOtherServer(dataDir: string, home = homedir(), env: Record<string, string | undefined> = process.env): boolean {
	const appData = [join(home, ".local/share"), join(home, "Library/Application Support"), join(home, "AppData/Local"), env.XDG_DATA_HOME, env.LOCALAPPDATA];
	const dirs = [
		join(home, ".pipaya"), join(home, ".pipaya-canary"),
		...appData.flatMap((base) => base ? ["work.pipaya.app", "work.pipaya.app.canary"].map((id) => join(base, id, "server")) : []),
	];
	const own = real(dataDir);
	return dirs.some((dir) => existsSync(join(dir, "pipaya.db")) && real(dir) !== own);
}

/** The ids of the files git tracks in `dir`; null when there is a repository but git cannot read it. */
async function trackedIn(dir: string): Promise<Set<string> | null> {
	for (let at = realpathSync(dir); !existsSync(join(at, ".git")); at = dirname(at)) if (dirname(at) === at) return new Set();
	try {
		const git = Bun.spawn(["git", "-c", "core.fsmonitor=", "-c", "core.hooksPath=/dev/null", "ls-files", "-z"], {
			windowsHide: true,
			cwd: dir,
			env: { ...buildChildEnv(), GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
			stdin: "ignore",
			stdout: "pipe",
			stderr: "ignore",
			timeout: GIT_TIMEOUT_MS,
		});
		const [names, code] = await Promise.all([new Response(git.stdout).text(), git.exited]);
		return code === 0 ? new Set(names.match(ID)) : null;
	} catch {
		return null;
	}
}

/**
 * Whether the file still holds the bytes that were attached. Its size and time do not tell: it can be edited before its
 * message gets a time, and an older file moved to its place keeps the time it had. `stopped` ends the reading early.
 */
async function isAsSaved(file: Attachment, stopped: () => boolean): Promise<boolean> {
	try {
		if (!lstatSync(file.path).isFile()) return false; // Windows has no flag that keeps `open` from following a link
		const fh = await open(file.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
		try {
			file.seen = await fh.stat();
			if (!file.seen.isFile() || file.seen.size !== file.size) return false;
			const [sum, chunk] = [contentSum(), Buffer.allocUnsafe(256 * 1024)];
			for (let pos = 0; pos <= file.size; ) { // a file that grows meanwhile ends it too
				if (stopped()) return false;
				const { bytesRead } = await fh.read(chunk, 0, chunk.length, pos);
				if (!bytesRead) break;
				sum.add(chunk.subarray(0, bytesRead));
				pos += bytesRead;
			}
			return sum.end() === file.sum;
		} finally {
			await fh.close();
		}
	} catch {
		return false;
	}
}

/** Deletes a file `isAsSaved` has looked at. A link, or a file written to or replaced since, is somebody's work and stays. */
function removeUnchanged(file: Attachment): boolean {
	try {
		if (!isRealFolder(dirname(file.path))) return false; // again: it may have become a link while the transcripts were read
		const [st, seen] = [lstatSync(file.path), file.seen];
		if (!seen || st.ino !== seen.ino || st.dev !== seen.dev || st.mtimeMs !== seen.mtimeMs || st.ctimeMs !== seen.ctimeMs) return false;
		if (!st.isFile() || st.size !== file.size || Math.floor(st.mtimeMs) > file.at) return false;
		unlinkSync(file.path);
		return true;
	} catch {
		return false; // already gone, or not ours to delete
	}
}

export class UploadCleanup {
	log: (message: string) => void = () => {};
	private released: Attachment[] = [];
	private job: Promise<void> | undefined;
	private closed = false;
	/** The ids named in what each chat was given since the server started. */
	private sent = new Map<string, Set<string>>();
	/** How long reading the transcripts may hold up the server at a time (tests shorten it). */
	stepMs = 8;

	/** `shared`: whether chats this database does not know may use the same files (see `hasOtherServer`). */
	constructor(private db: Database, private shared: () => boolean = () => false) {}

	/**
	 * Call with everything a chat is given that no search might find: what it is sent (or a queued message is changed to),
	 * before anything is awaited, a tool's result when the tool ends, and a stored row that is rewritten. A message is in no
	 * table while it is prepared, waits for a compaction or a run, or was just taken out of the queue, and neither is a
	 * result while other calls of the same reply go on. What they name counts all that time.
	 */
	mention(chatId: string, content: unknown): void {
		const text = typeof content === "string" ? content : (JSON.stringify(content) ?? "");
		for (const id of text.match(ID) ?? []) this.sent.set(chatId, (this.sent.get(chatId) ?? new Set()).add(id));
	}

	/** Call right before a chat is deleted: only its messages say which files are its own. */
	release(chat: { id: string; cwd: string; activeDir?: string | null }): void {
		this.sent.delete(chat.id);
		if (this.closed) return;
		const folders = [chat.cwd, chat.activeDir || chat.cwd].map((dir) => join(real(dir), UPLOAD_DIR));
		const rows = this.db.query("SELECT data, created_at AS at FROM messages WHERE session_id = ? AND role = 'user' AND instr(data, 'uploads') > 0");
		for (const row of rows.iterate(chat.id) as Iterable<{ data: string; at: number }>) {
			let message: { content?: unknown; timestamp?: unknown };
			try { message = JSON.parse(row.data); } catch { continue; }
			// Its own time: a message that waited in a queue was stored long after its files.
			const at = typeof message.timestamp === "number" ? message.timestamp : row.at;
			for (const { path, size, sum } of notedUploads(message.content)) {
				const file = resolve(path);
				if (folders.includes(dirname(file)) && idOf(file)) this.released.push({ path: file, size, sum, at });
			}
		}
		if (this.released.length) this.job ??= this.run();
	}

	private async run(): Promise<void> {
		await Bun.sleep(0); // the rows go right after `release`, and a clean-up deletes many chats in one go
		while (this.released.length && !this.closed) {
			try { await this.sweep(this.released.splice(0)); } catch (e) { console.warn("[uploads] could not clean up the attachments of deleted chats:", e); }
		}
		this.job = undefined;
	}

	private async sweep(files: Attachment[]): Promise<void> {
		if (this.shared()) return;
		const left = new Map<string, Attachment[]>();
		for (const [dir, list] of Map.groupBy(files, (f) => dirname(f.path))) {
			if (this.closed) return;
			const tracked = isRealFolder(dir) ? await trackedIn(dir) : null;
			if (tracked) for (const f of list) if (!this.closed && !tracked.has(idOf(f.path)!) && await isAsSaved(f, () => this.closed)) left.set(idOf(f.path)!, [...(left.get(idOf(f.path)!) ?? []), f]);
		}
		const keepMentioned = (text: string) => { for (const id of text.match(ID) ?? []) left.delete(id); };
		// In the order rows are added, so a message that arrives while this runs is read too. When the row read last is gone,
		// new messages may have taken numbers already passed, so start over.
		const next = this.db.query("SELECT rowid AS id, data FROM messages WHERE rowid > ? ORDER BY rowid LIMIT 1");
		const key = this.db.query("SELECT session_id || '/' || seq || '/' || created_at AS key FROM messages WHERE rowid = ?");
		const keyOf = (id: number) => (key.get(id) as { key: string } | null)?.key;
		for (let last = 0, lastKey: string | undefined; ; await Bun.sleep(0)) {
			if (this.closed || !left.size) return;
			if (keyOf(last) !== lastKey) last = 0;
			const end = performance.now() + this.stepMs;
			let row = next.get(last) as { id: number; data: string } | null;
			for (; row; row = next.get(last) as typeof row) {
				keepMentioned(row.data);
				last = row.id;
				if (performance.now() >= end) break;
			}
			if (!row) break;
			lastKey = keyOf(last);
		}
		// Nothing waits from here on, so no message can slip in between the last look and the deletion.
		if (this.shared()) return; // again: it may have been installed meanwhile
		for (const ids of this.sent.values()) for (const id of ids) left.delete(id);
		for (const { text } of this.db.query(ELSEWHERE).all() as { text: string }[]) keepMentioned(text);
		const removed = [...left.values()].flat().filter(removeUnchanged).length;
		if (removed) this.log(`removed ${removed} attached file(s) of deleted chats`);
	}

	/** Resolves when no clean-up is running or waiting. */
	async idle(): Promise<void> {
		while (this.job) await this.job;
	}

	/** Stop at the next step; `idle()` tells when it has. */
	close(): void {
		this.closed = true;
	}
}
