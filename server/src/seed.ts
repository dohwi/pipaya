import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { ConnectionKeys } from "./connection-keys.ts";
import { SqliteCredentialStore } from "./credential-store.ts";
import { openDb } from "./db.ts";

/**
 * One-time import of a stable server's configuration into a canary server on the same machine
 * (`PIPAYA_SEED_FROM`, set by the canary desktop app and installer), so a canary behaves like the person's main
 * install without being set up again. It runs before the app opens its database, at most once per data dir
 * (`seeded-from.json`; delete it to import again). What the canary already has is kept: only missing rows, extensions
 * and files are added.
 *
 * Copied: settings rows, API keys, custom providers, client settings (extension list, favourites, sidebar), model
 * icons, extra connection keys, server extensions with their settings, and locale packs. Agent CLI
 * accounts point at the stable server's login folders, so both servers share one login and its token refreshes.
 *
 * Not copied: conversations and everything tied to them, the admin token, paired devices, push registrations, this
 * installation's id, OAuth logins of model providers (a refresh token copied to two servers can log the other one out
 * when the provider rotates it), and extension data (`extension-data/`: an extension's own state of this server, such
 * as an id or a pairing that must not run twice).
 */

export const SEED_MARKER = "seeded-from.json";

/** Rows that belong to one installation, or are run state rather than configuration. */
const SKIPPED_SETTINGS = new Set(["device_id", "retention_state", "session_retention_state", "acp_tty_migrated", "voice_input_test"]);
/** Configuration tables copied row by row; a row the canary already has is kept. */
const TABLES = ["custom_providers", "client_settings", "model_icons", "connection_keys", "connection_proxies"] as const;
const SKIPPED_ENTRIES = new Set(["node_modules", ".git"]);

export interface SeedResult {
	source: string;
	settings: number;
	credentials: number;
	skippedOAuth: string[];
	extensions: string[];
	sharedLogins: string[];
	errors: string[];
}

const real = (p: string): string => {
	try { return realpathSync(p); } catch { return resolve(p); }
};

/** The first candidate (separated like PATH) that holds a server database and is not this data dir. */
export function pickSeedSource(list: string | undefined, dataDir: string): string | undefined {
	const self = real(dataDir);
	for (const raw of (list ?? "").split(delimiter)) {
		const dir = raw.trim();
		if (!dir) continue;
		if (real(dir) === self) continue;
		if (existsSync(join(dir, "pipaya.db"))) return resolve(dir);
	}
	return undefined;
}

function openSource(path: string): Database {
	try {
		const db = new Database(path, { readonly: true, strict: true });
		db.query("SELECT 1 FROM sqlite_master LIMIT 1").get();
		return db;
	} catch {
		// A WAL database without its -shm file cannot be opened read-only; reading it through a normal handle is safe.
		return new Database(path, { readwrite: true, create: false, strict: true });
	}
}

const tableColumns = (db: Database, table: string): string[] =>
	(db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);

/** Copies the rows of `table` over the shared columns; returns how many. */
function copyTable(src: Database, dst: Database, table: string, filter?: (row: Record<string, unknown>) => Record<string, unknown> | undefined): number {
	const have = new Set(tableColumns(dst, table));
	const cols = tableColumns(src, table).filter((c) => have.has(c));
	if (!cols.length) return 0;
	const list = cols.map((c) => `"${c}"`).join(", ");
	const insert = dst.prepare(`INSERT OR IGNORE INTO ${table} (${list}) VALUES (${cols.map((c) => `$${c}`).join(", ")})`);
	let n = 0;
	for (const row of src.query(`SELECT ${list} FROM ${table}`).all() as Record<string, unknown>[]) {
		const next = filter ? filter(row) : row;
		if (!next) continue;
		n += insert.run(Object.fromEntries(cols.map((c) => [c, next[c] as never])) as never).changes;
	}
	return n;
}

/** Copies a folder without symlinks, dependency folders or git metadata; files already there are kept. */
function copyTree(from: string, to: string): void {
	mkdirSync(to, { recursive: true, mode: 0o700 });
	for (const name of readdirSync(from)) {
		if (SKIPPED_ENTRIES.has(name)) continue;
		const a = join(from, name);
		const b = join(to, name);
		const st = lstatSync(a);
		if (st.isSymbolicLink()) continue;
		if (st.isDirectory()) copyTree(a, b);
		else if (st.isFile() && !existsSync(b)) copyFileSync(a, b);
	}
}

interface CopyOptions {
	/** Called with each child copied. */
	each?: (name: string) => void;
}

/** Copies each child folder or file of `from` that `to` lacks. */
function copyMissing(from: string, to: string, result: SeedResult, what: string, o: CopyOptions = {}): void {
	if (!existsSync(from) || !lstatSync(from).isDirectory()) return;
	mkdirSync(to, { recursive: true, mode: 0o700 });
	for (const name of readdirSync(from)) {
		if (name.startsWith(".")) continue;
		const a = join(from, name);
		const b = join(to, name);
		try {
			const st = lstatSync(a);
			if (st.isSymbolicLink() || existsSync(b)) continue;
			if (st.isDirectory()) copyTree(a, b);
			else if (st.isFile()) copyFileSync(a, b);
			else continue;
			o.each?.(name);
		} catch (e) {
			result.errors.push(`${what} ${name}: ${e instanceof Error ? e.message : String(e)}`);
		}
	}
}

type Profile = { id?: unknown; configDir?: unknown; pendingSince?: unknown; [k: string]: unknown };

/**
 * Imports the configuration of `source` into `dataDir`. Must run before the server opens `dbPath`.
 * Returns undefined when there is nothing to do (already seeded, or no source).
 */
export function seedFromStable(opts: { dataDir: string; dbPath: string; sources: string | undefined }): SeedResult | undefined {
	const marker = join(opts.dataDir, SEED_MARKER);
	if (existsSync(marker)) return undefined;
	const source = pickSeedSource(opts.sources, opts.dataDir);
	if (!source) return undefined;
	const result: SeedResult = { source, settings: 0, credentials: 0, skippedOAuth: [], extensions: [], sharedLogins: [], errors: [] };

	const src = openSource(join(source, "pipaya.db"));
	const dst = openDb(opts.dbPath);
	try {
		new ConnectionKeys(dst, new SqliteCredentialStore(dst)); // creates its tables, which no migration does
		const has = (db: Database, table: string) => db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== null;
		src.exec("BEGIN"); // one consistent snapshot of a server that may be running
		try {
			dst.transaction(() => {
				// a canary that already has accounts keeps them (and the import does not touch its conversations)
				const ownProfiles = dst.query("SELECT 1 FROM settings WHERE key = 'acp_profiles'").get() !== null;
				result.settings = copyTable(src, dst, "settings", (row) => {
					const key = String(row.key);
					if (SKIPPED_SETTINGS.has(key)) return undefined;
					if (key !== "acp_profiles") return row;
					if (ownProfiles) return undefined;
					let list: unknown;
					try { list = JSON.parse(String(row.data)); } catch { return undefined; }
					if (!Array.isArray(list)) return undefined;
					const next = (list as Profile[]).filter((p) => p && typeof p.id === "string" && p.pendingSince === undefined).map((p) => {
						if (typeof p.configDir === "string" && p.configDir) return p;
						const dir = join(source, "acp-profiles", p.id as string);
						if (!existsSync(dir)) return p;
						result.sharedLogins.push(p.id as string);
						return { ...p, configDir: dir };
					});
					return { ...row, data: JSON.stringify(next) };
				});
				if (has(src, "credentials")) {
					result.credentials = copyTable(src, dst, "credentials", (row) => {
						let type: unknown;
						try { type = (JSON.parse(String(row.data)) as { type?: unknown }).type; } catch { return undefined; }
						if (type === "api_key") return row;
						result.skippedOAuth.push(String(row.provider_id));
						return undefined;
					});
				}
				for (const t of TABLES) if (has(src, t) && has(dst, t)) copyTable(src, dst, t);
			})();
		} finally {
			src.exec("ROLLBACK");
		}
	} finally {
		src.close();
		dst.close();
	}

	copyMissing(join(source, "extensions"), join(opts.dataDir, "extensions"), result, "extension", { each: (name) => result.extensions.push(name) });
	copyMissing(join(source, "locales"), join(opts.dataDir, "locales"), result, "locale");

	writeFileSync(marker, `${JSON.stringify({ source, at: new Date().toISOString(), extensions: result.extensions, sharedLogins: result.sharedLogins, skippedOAuth: result.skippedOAuth }, null, 2)}\n`, { mode: 0o600 });
	return result;
}

/** One log line for the server log. */
export function describeSeed(r: SeedResult): string {
	const parts = [
		`imported the configuration of ${r.source}: ${r.settings} settings, ${r.credentials} API keys`,
		r.extensions.length ? `extensions ${r.extensions.join(", ")}` : "",
		r.sharedLogins.length ? `agent CLI accounts shared with it: ${r.sharedLogins.join(", ")}` : "",
		r.skippedOAuth.length ? `sign in again here: ${r.skippedOAuth.join(", ")}` : "",
		r.errors.length ? `skipped: ${r.errors.join("; ")}` : "",
	];
	return parts.filter(Boolean).join("; ");
}
