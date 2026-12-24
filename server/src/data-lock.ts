import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

/** A server that is stopping ends itself after 10 s at the latest (`index.ts`); one that starts meanwhile waits a little longer. */
const WAIT_MS = 12_000;
const RETRY_MS = 200;

/** Another running server has this database. */
export class DataInUseError extends Error {}

/** Referenced here, because a collected `Database` is closed and would let go of its lock. */
const held = new Set<Database>();

/**
 * Keeps a second server off a database that is in use. It would otherwise finalize the runs the first one is still
 * working on as interrupted and fire the same schedules, even if it then stops because the port is taken.
 *
 * The lock is an open exclusive transaction on an empty SQLite file next to the database. It works the same on Linux,
 * macOS and Windows, and the system lets go of it when the process ends, however it ends: a file left behind means
 * nothing. Where the file cannot be locked at all (some network drives), the server starts without it, as `onSkip` says.
 *
 * Call it before anything opens the database. Returns the release, which only tests need.
 */
export async function lockData(dbPath: string, opts: { waitMs?: number; onWait?: () => void; onSkip?: (reason: string) => void } = {}): Promise<() => void> {
	if (dbPath === ":memory:") return () => {};
	mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
	const deadline = Date.now() + (opts.waitMs ?? WAIT_MS);
	for (let first = true; ; first = false) {
		let db: Database | undefined;
		try {
			db = new Database(`${dbPath}.lock`, { create: true });
			// In memory: nothing is written, so there is no journal to leave behind either.
			db.exec("PRAGMA busy_timeout = 0; PRAGMA journal_mode = MEMORY; BEGIN EXCLUSIVE");
			const lock = db;
			held.add(lock);
			return () => { held.delete(lock); lock.close(); };
		} catch (e) {
			db?.close();
			const code = String((e as { code?: unknown }).code ?? "");
			if (!code.startsWith("SQLITE_BUSY")) {
				opts.onSkip?.(e instanceof Error ? e.message : String(e));
				return () => {};
			}
		}
		if (Date.now() >= deadline) throw new DataInUseError(`another pipaya server is using ${dbPath}`);
		if (first) opts.onWait?.();
		await Bun.sleep(RETRY_MS);
	}
}
