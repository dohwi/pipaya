import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { isServerScopedKey } from "./client-settings.ts";
import { ConnectionKeys } from "./connection-keys.ts";
import { SqliteCredentialStore } from "./credential-store.ts";
import { ExtensionPolicies, InvalidExecutionPolicy } from "./extensions/policy.ts";
import { seedDirectory, seedIcons } from "./seed-icons.ts";
import { openDb } from "./db.ts";

/**
 * Import of a stable server's configuration into a canary server on the same machine (`PIPAYA_SEED_FROM`, set by the
 * canary desktop app and installer), so a canary behaves like the person's main install without being set up again.
 * Runs automatically once on first start (`seeded-from.json`), and can also be triggered on demand from the settings
 * UI (`inspectSeedSource` / `importFromStable`) in either merge or overwrite mode.
 *
 * Copied: settings rows, API keys, custom providers, client settings (extension list, favourites, sidebar), model
 * icons, item icons, extra connection keys, server extensions with their settings, and locale packs. Agent CLI
 * accounts point at the stable server's login folders, so both servers share one login and its token refreshes.
 *
 * Not copied: conversations and everything tied to them, the admin token, paired devices, push registrations, this
 * installation's id, OAuth logins of model providers (a refresh token copied to two servers can log the other one out
 * when the provider rotates it), and extension data (`extension-data/`: an extension's own state of this server, such
 * as an id or a pairing that must not run twice).
 */

export const SEED_MARKER = "seeded-from.json";

/** Rows that belong to one installation, or are run state rather than configuration. */
const SKIPPED_SETTINGS = new Set(["approval_mode", "device_id", "events_pruned_through", "retention_state", "session_retention_state", "acp_tty_migrated", "voice_input_test"]);
/** Configuration tables copied row by row. */
const TABLES = ["custom_providers", "client_settings", "model_icons", "connection_keys", "connection_proxies"] as const;
const SKIPPED_ENTRIES = new Set(["node_modules", ".git"]);

export type SeedMode = "merge" | "overwrite";

/**
 * Why no stable server data folder is usable: nothing was configured (`unset`), a candidate folder is gone
 * (`missing_folder`), it has no `pipaya.db` yet (`missing_db`), or it is this installation's own data folder
 * (`same_dir`). Never a path, so previews and errors can show the cause without the machine's layout.
 */
export const SEED_UNAVAILABLE_REASONS = ["unset", "missing_folder", "missing_db", "same_dir"] as const;
export type SeedUnavailableReason = (typeof SEED_UNAVAILABLE_REASONS)[number];

/** Most specific first: a folder that exists but has no database explains more than a folder that is gone. */
const REASON_ORDER: readonly SeedUnavailableReason[] = ["missing_db", "same_dir", "missing_folder"];

export interface SeedInclude {
	settings?: boolean;
	credentials?: boolean;
	extensions?: boolean;
	sharedLogins?: boolean;
}

export interface SeedPreview {
	available: boolean;
	/** Why nothing can be imported; only set when `available` is false. */
	reason?: SeedUnavailableReason;
	source?: string;
	counts?: {
		settings: number;
		credentials: number;
		customProviders: number;
		icons: number;
		extensions: number;
		sharedLogins: number;
	};
	skippedOAuth?: string[];
	lastImportedAt?: string | null;
}

export interface SeedResult {
	icons: ReturnType<typeof seedIcons>;
	source: string;
	settings: number;
	credentials: number;
	skippedOAuth: string[];
	extensions: string[];
	sharedLogins: string[];
	errors: string[];
	backupPath?: string;
}

const real = (p: string): string => {
	try { return realpathSync(p); } catch { return resolve(p); }
};

export interface SeedSourceLookup {
	/** The stable data folder to copy from. */
	source?: string;
	/** Why there is none; never a path. */
	reason?: SeedUnavailableReason;
}

/**
 * The first candidate (separated like PATH) that holds a server database and is not this data dir, or the most
 * specific reason why no candidate works.
 */
export function findSeedSource(list: string | undefined, dataDir: string): SeedSourceLookup {
	const self = real(dataDir);
	const misses = new Set<SeedUnavailableReason>();
	for (const raw of (list ?? "").split(delimiter)) {
		const dir = raw.trim();
		if (!dir) continue;
		if (real(dir) === self) { misses.add("same_dir"); continue; }
		if (!existsSync(dir)) { misses.add("missing_folder"); continue; }
		if (existsSync(join(dir, "pipaya.db"))) return { source: resolve(dir) };
		misses.add("missing_db");
	}
	return { reason: REASON_ORDER.find((r) => misses.has(r)) ?? "unset" };
}

/** The first candidate (separated like PATH) that holds a server database and is not this data dir. */
export function pickSeedSource(list: string | undefined, dataDir: string): string | undefined {
	return findSeedSource(list, dataDir).source;
}

/** One sentence naming the cause for a 404 or a thrown error: which cause, never a path. */
export function describeSeedUnavailable(reason: SeedUnavailableReason): string {
	switch (reason) {
		case "unset":
			return "no stable server data folder is configured: PIPAYA_SEED_FROM is empty or unset";
		case "missing_folder":
			return "the stable server data folder in PIPAYA_SEED_FROM does not exist";
		case "missing_db":
			return "the stable server data folder in PIPAYA_SEED_FROM has no pipaya.db yet (start the stable app once)";
		case "same_dir":
			return "PIPAYA_SEED_FROM includes this server's own data folder; no other usable source was found";
	}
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

const hasTable = (db: Database, table: string): boolean =>
	db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== null;

const tableColumns = (db: Database, table: string): string[] =>
	(db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);

/** Copies the rows of `table` over the shared columns; returns how many. */
function copyTable(
	src: Database,
	dst: Database,
	table: string,
	replace: boolean,
	filter?: (row: Record<string, unknown>) => Record<string, unknown> | undefined,
): number {
	const have = new Set(tableColumns(dst, table));
	const cols = tableColumns(src, table).filter((c) => have.has(c));
	if (!cols.length) return 0;
	const list = cols.map((c) => `"${c}"`).join(", ");
	const verb = replace ? "INSERT OR REPLACE" : "INSERT OR IGNORE";
	const insert = dst.prepare(`${verb} INTO ${table} (${list}) VALUES (${cols.map((c) => `$${c}`).join(", ")})`);
	let n = 0;
	for (const row of src.query(`SELECT ${list} FROM ${table}`).all() as Record<string, unknown>[]) {
		const next = filter ? filter(row) : row;
		if (!next) continue;
		n += insert.run(Object.fromEntries(cols.map((c) => [c, next[c] as never])) as never).changes;
	}
	return n;
}

/** Copies a folder without symlinks, dependency folders or git metadata. */
function copyTree(from: string, to: string, overwrite: boolean): void {
	mkdirSync(to, { recursive: true, mode: 0o700 });
	for (const name of readdirSync(from)) {
		if (SKIPPED_ENTRIES.has(name)) continue;
		const a = join(from, name);
		const b = join(to, name);
		const st = lstatSync(a);
		if (st.isSymbolicLink()) continue;
		if (st.isDirectory()) copyTree(a, b, overwrite);
		else if (st.isFile() && (overwrite || !existsSync(b))) copyFileSync(a, b);
	}
}

interface CopyOptions {
	overwrite?: boolean;
	/** Called with each child copied. */
	each?: (name: string) => void;
}

/** Copies each child folder or file of `from` into `to` (skipping existing entries unless `overwrite` is set). */
function copyDirEntries(from: string, to: string, result: SeedResult, what: string, o: CopyOptions = {}): void {
	if (!existsSync(from) || !lstatSync(from).isDirectory()) return;
	mkdirSync(to, { recursive: true, mode: 0o700 });
	const overwrite = o.overwrite === true;
	for (const name of readdirSync(from)) {
		if (name.startsWith(".")) continue;
		const a = join(from, name);
		const b = join(to, name);
		try {
			const st = lstatSync(a);
			if (st.isSymbolicLink()) continue;
			if (!overwrite && existsSync(b)) continue;
			if (st.isDirectory()) copyTree(a, b, overwrite);
			else if (st.isFile()) copyFileSync(a, b);
			else continue;
			o.each?.(name);
		} catch (e) {
			result.errors.push(`${what} ${name}: ${e instanceof Error ? e.message : String(e)}`);
		}
	}
}

type Profile = { id?: unknown; configDir?: unknown; pendingSince?: unknown; [k: string]: unknown };

function readMarkerTime(marker: string): string | null {
	if (!existsSync(marker)) return null;
	try {
		const raw = JSON.parse(readFileSync(marker, "utf8")) as { at?: unknown };
		return typeof raw.at === "string" ? raw.at : null;
	} catch {
		return null;
	}
}

function countVisibleEntries(dir: string): number {
	if (!existsSync(dir)) return 0;
	try {
		if (!lstatSync(dir).isDirectory()) return 0;
		let n = 0;
		for (const name of readdirSync(dir)) {
			if (name.startsWith(".")) continue;
			const st = lstatSync(join(dir, name));
			if (!st.isSymbolicLink() && (st.isDirectory() || st.isFile())) n++;
		}
		return n;
	} catch {
		return 0;
	}
}

/** Read-only preview of what can be imported from the stable server on this machine. */
export function inspectSeedSource(opts: { dataDir: string; sources: string | undefined }): SeedPreview {
	const { source, reason } = findSeedSource(opts.sources, opts.dataDir);
	if (!source) return { available: false, reason: reason ?? "unset" };
	const counts = { settings: 0, credentials: 0, customProviders: 0, icons: seedIcons(source).copied, extensions: countVisibleEntries(join(source, "extensions")), sharedLogins: 0 };
	const skippedOAuth: string[] = [];

	const src = openSource(join(source, "pipaya.db"));
	try {
		src.exec("BEGIN");
		try {
			if (hasTable(src, "settings")) {
				for (const row of src.query("SELECT key, data FROM settings").all() as { key: string; data: string }[]) {
					if (SKIPPED_SETTINGS.has(row.key) || row.key.startsWith("cli_restriction:")) continue;
					if (row.key === "acp_profiles") {
						try {
							const list = JSON.parse(row.data);
							if (Array.isArray(list)) {
								counts.sharedLogins = (list as Profile[]).filter((p) => p && typeof p.id === "string" && p.pendingSince === undefined).length;
							}
						} catch { /* ignore malformed */ }
						continue;
					}
					counts.settings++;
				}
			}
			if (hasTable(src, "credentials")) {
				for (const row of src.query("SELECT provider_id, data FROM credentials").all() as { provider_id: string; data: string }[]) {
					try {
						const type = (JSON.parse(row.data) as { type?: unknown }).type;
						if (type === "api_key") counts.credentials++;
						else skippedOAuth.push(row.provider_id);
					} catch { /* ignore malformed */ }
				}
			}
			if (hasTable(src, "custom_providers")) {
				const r = src.query("SELECT COUNT(*) AS n FROM custom_providers").get() as { n: number } | null;
				counts.customProviders = r?.n ?? 0;
			}
		} finally {
			src.exec("ROLLBACK");
		}
	} finally {
		src.close();
	}

	return {
		available: true,
		source,
		counts,
		skippedOAuth,
		lastImportedAt: readMarkerTime(join(opts.dataDir, SEED_MARKER)),
	};
}

/**
 * Imports the configuration of a stable server on this machine into an open database and data dir.
 * Never touches conversations, sessions, device tokens, push registrations, admin tokens, OAuth logins, or extension-data.
 */
export function importFromStable(opts: {
	dataDir: string;
	db: Database;
	sources: string | undefined;
	mode?: SeedMode;
	include?: SeedInclude;
}): SeedResult {
	const { source, reason } = findSeedSource(opts.sources, opts.dataDir);
	if (!source) throw new Error(describeSeedUnavailable(reason ?? "unset"));
	const mode: SeedMode = opts.mode ?? "merge";
	const replace = mode === "overwrite";
	const include = {
		settings: opts.include?.settings !== false,
		credentials: opts.include?.credentials !== false,
		extensions: opts.include?.extensions !== false,
		sharedLogins: opts.include?.sharedLogins !== false,
	};
	const result: SeedResult = { source, icons: { copied: 0, skipped: 0, errors: 0 }, settings: 0, credentials: 0, skippedOAuth: [], extensions: [], sharedLogins: [], errors: [] };

	// Before overwriting, snapshot the current canary DB and extensions/ so the user can recover if needed.
	if (replace) {
		const stamp = new Date().toISOString().replace(/[:.]/g, "-");
		const backupDir = join(seedDirectory(opts.dataDir, "backup", true)!, `pre-import-${stamp}`);
		mkdirSync(backupDir, { mode: 0o700 });
		const dbBackup = join(backupDir, "pipaya.db");
		opts.db.exec(`VACUUM INTO '${dbBackup.replaceAll("'", "''")}'`);
		const extDir = join(opts.dataDir, "extensions");
		if (existsSync(extDir) && lstatSync(extDir).isDirectory()) {
			copyTree(extDir, join(backupDir, "extensions"), true);
		}
		result.backupPath = backupDir;
	}

	const src = openSource(join(source, "pipaya.db"));
	const dst = opts.db;
	let copyExtensions = include.extensions;
	try {
		new ConnectionKeys(dst, new SqliteCredentialStore(dst)); // creates its tables, which no migration does
		src.exec("BEGIN"); // one consistent snapshot of a server that may be running
		try {
			dst.transaction(() => {
				// Carry stops with files, never grants. A broken policy must not start unchecked code or block unrelated imports.
				if (include.extensions && hasTable(src, "extension_execution")) {
					try {
						const disabled = new ExtensionPolicies(src).read().disabled;
						if (disabled.size) {
							const store = new ExtensionPolicies(dst);
							const policy = store.read();
							for (const id of disabled) policy.disabled.add(id);
							store.write(policy);
						}
					} catch (e) {
						if (!(e instanceof InvalidExecutionPolicy)) throw e;
						copyExtensions = false;
						result.errors.push("Skipped extensions: invalid local execution policy");
					}
				}
				// A canary that already has accounts keeps them in merge mode.
				const ownProfiles = dst.query("SELECT 1 FROM settings WHERE key = 'acp_profiles'").get() !== null;
				if ((include.settings || include.sharedLogins) && hasTable(src, "settings") && hasTable(dst, "settings")) {
					result.settings = copyTable(src, dst, "settings", replace, (row) => {
						const key = String(row.key);
						if (SKIPPED_SETTINGS.has(key) || key.startsWith("cli_restriction:")) return undefined;
						// An imported tool list cannot carry or later reactivate local preauthorization.
						if (key === "disabled_tools" && include.settings && (replace || !dst.query("SELECT 1 FROM settings WHERE key = 'disabled_tools'").get())) {
							dst.query("DELETE FROM settings WHERE key = 'approval_mode' AND data = ?").run(JSON.stringify("off"));
						}
						if (key === "acp_profiles") {
							if (!include.sharedLogins) return undefined;
							if (!replace && ownProfiles) return undefined;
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
						}
						return include.settings ? row : undefined;
					});
				}
				if (include.credentials && hasTable(src, "credentials") && hasTable(dst, "credentials")) {
					result.credentials = copyTable(src, dst, "credentials", replace, (row) => {
						let type: unknown;
						try { type = (JSON.parse(String(row.data)) as { type?: unknown }).type; } catch { return undefined; }
						if (type === "api_key") return row;
						result.skippedOAuth.push(String(row.provider_id));
						return undefined;
					});
				}
				if (include.settings) {
					for (const t of TABLES) {
						if (!hasTable(src, t) || !hasTable(dst, t)) continue;
						// Ignore retired client keys from an older database, just like /client-settings.
						if (t === "client_settings") copyTable(src, dst, t, replace, (row) => isServerScopedKey(String(row.key)) ? row : undefined);
						else copyTable(src, dst, t, replace);
					}
				}
			})();
		} finally {
			src.exec("ROLLBACK");
		}
	} finally {
		src.close();
	}

	if (include.settings) {
		result.icons = seedIcons(source, opts.dataDir, result.backupPath);
		if (result.icons.errors) result.errors.push(`Item icon import errors: ${result.icons.errors}`);
	}
	if (copyExtensions) {
		copyDirEntries(join(source, "extensions"), join(opts.dataDir, "extensions"), result, "extension", {
			overwrite: replace,
			each: (name) => result.extensions.push(name),
		});
	}
	if (include.extensions) copyDirEntries(join(source, "locales"), join(opts.dataDir, "locales"), result, "locale", { overwrite: replace });

	writeFileSync(
		join(opts.dataDir, SEED_MARKER),
		`${JSON.stringify({ source, mode, at: new Date().toISOString(), icons: result.icons, extensions: result.extensions, sharedLogins: result.sharedLogins, skippedOAuth: result.skippedOAuth }, null, 2)}\n`,
		{ mode: 0o600 },
	);
	return result;
}

/**
 * One-time import of `source` into `dataDir`. Must run before the server opens `dbPath`.
 * Returns undefined when there is nothing to do (already seeded, or no source).
 */
export function seedFromStable(opts: { dataDir: string; dbPath: string; sources: string | undefined }): SeedResult | undefined {
	const marker = join(opts.dataDir, SEED_MARKER);
	if (existsSync(marker)) return undefined;
	if (!pickSeedSource(opts.sources, opts.dataDir)) return undefined;
	const dst = openDb(opts.dbPath);
	try {
		return importFromStable({ dataDir: opts.dataDir, db: dst, sources: opts.sources, mode: "merge" });
	} finally {
		dst.close();
	}
}

/** One log line for the server log. */
export function describeSeed(r: SeedResult): string {
	const parts = [
		`imported the configuration of ${r.source}: ${r.settings} settings, ${r.credentials} API keys`,
		`item icons: ${r.icons.copied} copied, ${r.icons.skipped} kept`,
		r.extensions.length ? `extensions ${r.extensions.join(", ")}` : "",
		r.sharedLogins.length ? `agent CLI accounts shared with it: ${r.sharedLogins.join(", ")}` : "",
		r.skippedOAuth.length ? `sign in again here: ${r.skippedOAuth.join(", ")}` : "",
		r.errors.length ? `skipped: ${r.errors.join("; ")}` : "",
	];
	return parts.filter(Boolean).join("; ");
}
