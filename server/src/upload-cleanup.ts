/**
 * Attachments go with their chat. What a user attaches is saved in the working directory (`.pipaya/uploads`, see
 * uploads.ts) and nothing else ever removes it. When a chat is deleted, the files its own messages came with are deleted
 * too, except one that something may still want: another chat, a scheduled task or a goal mentions it, git tracks it, or
 * it was changed after it was attached.
 *
 * Runs in the background, because looking for other mentions reads every transcript once. A server that stops meanwhile
 * leaves the files where they are.
 */
import type { Database } from "bun:sqlite";
import { existsSync, lstatSync, realpathSync, unlinkSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { buildChildEnv } from "./child-env.ts";
import { notedUploads, UPLOAD_DIR } from "./uploads.ts";

/** The random start of every saved name. It alone counts as a mention, however the rest of the path is spelled. */
const ID = /[0-9a-f]{6}-/g;
const idOf = (path: string) => /^[0-9a-f]{6}-/.exec(basename(path))?.[0];
/** Transcript rows read at a time, so that the server keeps answering in between. */
const PAGE = 100;
const GIT_TIMEOUT_MS = 5_000;

/** Texts outside the transcripts that can name a file: mail and notes waiting for a chat, a prompt cut off by a restart, and so on. */
const ELSEWHERE = [
	["settings", "data"], ["client_settings", "data"], ["scheduled_tasks", "prompt"], ["session_goals", "objective"], ["active_runs", "pending_prompt"],
	["sessions", "system_prompt"], ["extension_entries", "data"], ["extension_session_data", "value"],
]
	.map(([table, column]) => `SELECT ${column} AS text FROM ${table} WHERE instr(${column}, 'uploads') > 0`).join(" UNION ALL ");

/** `at`: when the message it came with was stored, which is after the file was written. */
type Attachment = { path: string; size: number; at: number };
/** A transcript row; `data` only when it may name a file. */
type Row = { id: number; key: string; data: string | null };

/** The upload folder itself, not a link to some other place. */
function isRealFolder(dir: string): boolean {
	try { return realpathSync(dir) === join(realpathSync(resolve(dir, "../..")), UPLOAD_DIR); } catch { return false; }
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

/** Deletes the file as it was saved. A link, or a file written to since, is somebody's work and stays. */
function removeUnchanged(file: Attachment): boolean {
	try {
		const st = lstatSync(file.path);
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

	/** `unsent()`: the texts running chats hold that are in no transcript yet. */
	constructor(private db: Database, private unsent: () => string[]) {}

	/** Call right before a chat is deleted: only its messages say which files are its own. */
	release(chat: { id: string; cwd: string; activeDir?: string | null }): void {
		if (this.closed) return;
		const dirs = [...new Set([chat.cwd, chat.activeDir || chat.cwd])];
		const rows = this.db.query("SELECT data, created_at AS at FROM messages WHERE session_id = ? AND role = 'user' AND instr(data, 'uploads') > 0");
		for (const row of rows.iterate(chat.id) as Iterable<{ data: string; at: number }>) {
			let content: unknown;
			try { content = (JSON.parse(row.data) as { content?: unknown }).content; } catch { continue; }
			for (const { path, size } of notedUploads(content)) for (const dir of dirs) {
				const file = resolve(dir, path);
				if (dirname(file) === resolve(dir, UPLOAD_DIR) && idOf(file)) this.released.push({ path: file, size, at: row.at });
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
		const left = new Map<string, Attachment[]>();
		for (const [dir, list] of Map.groupBy(files, (f) => dirname(f.path))) {
			if (this.closed) return;
			const tracked = isRealFolder(dir) ? await trackedIn(dir) : null;
			if (tracked) for (const f of list) if (!tracked.has(idOf(f.path)!)) left.set(idOf(f.path)!, [...(left.get(idOf(f.path)!) ?? []), f]);
		}
		const keepMentioned = (text: string) => { for (const id of text.match(ID) ?? []) left.delete(id); };
		// In the order rows are added, so a message that arrives while this runs is read too. Each page starts with the last
		// row of the one before: when that row is gone, new messages may have taken numbers already passed, so start over.
		const page = this.db.query(`SELECT rowid AS id, session_id || '/' || seq || '/' || created_at AS key, CASE WHEN instr(data, 'uploads') > 0 THEN data END AS data FROM messages WHERE rowid >= ? ORDER BY rowid LIMIT ${PAGE}`);
		for (let last: Row | undefined; left.size; await Bun.sleep(0)) {
			if (this.closed) return;
			const rows = page.all(last?.id ?? 0) as Row[];
			if (last && rows[0]?.key !== last.key) { last = undefined; continue; }
			for (const row of rows) if (row.data) keepMentioned(row.data);
			if (rows.length < PAGE) break;
			last = rows[PAGE - 1];
		}
		// Nothing waits from here on, so no message can slip in between the last look and the deletion.
		for (const text of this.unsent()) keepMentioned(text);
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
