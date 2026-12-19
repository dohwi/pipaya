import { CATALOG_ID_MAX } from "./shared/catalog-id.ts";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join, resolve, sep } from "node:path";
import { HttpError, badRequest, conflict } from "./errors.ts";

export type ExtensionSettingsValue = Record<string, unknown>;

/** A stored value and when the user made the change (Unix ms). */
export interface StoredExtensionSettings {
	value: ExtensionSettingsValue;
	updatedAt: number;
}
export interface ExtensionSaveResult extends StoredExtensionSettings {
	/** false when a newer value was already stored; the caller should adopt the returned one */
	applied: boolean;
}

/** Must accept exactly what the client's manifest validator accepts (client/src/lib/extensions/schema.ts `ID`), including one-word ids like `sync`. */
export const EXTENSION_ID_PATTERN = /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/;
export const MAX_EXTENSION_ID_LENGTH = CATALOG_ID_MAX.extension;
/** Lowercase words joined by single dashes: the id of a catalog entry and the `companion` an extension names. Stricter than the id a folder extension may use. */
export { CATALOG_ID_PATTERN } from "./shared/catalog-id.ts";
export const MAX_SETTINGS_CHARS = 16000;
export const MAX_EXTENSIONS = 100;

const FILE = "settings.json";
/** The timestamp of a value, kept next to the file so the file itself stays the plain object extensions read. */
const STAMP = "settings.at";
export const SERVER_META_FILE = "settings.server.json";

export interface ServerSettingFieldMeta {
	key: string;
	secret?: boolean;
	readonly?: boolean;
}

export interface ServerSettingsMeta {
	serverOwned: true;
	fields?: ServerSettingFieldMeta[];
	corrupt?: boolean;
}

const SERVER_SETTING_KEY = /^[a-zA-Z][a-zA-Z0-9_]{0,39}$/;

export function validateServerSettingsFields(rawList: unknown): ServerSettingFieldMeta[] | "corrupt" {
	if (!Array.isArray(rawList) || rawList.length > 20) return "corrupt";
	const seen = new Set<string>();
	const out: ServerSettingFieldMeta[] = [];
	for (const item of rawList) {
		if (!item || typeof item !== "object" || Array.isArray(item)) return "corrupt";
		const f = item as Record<string, unknown>;
		if (typeof f.key !== "string" || !SERVER_SETTING_KEY.test(f.key) || seen.has(f.key)) return "corrupt";
		if (f.secret !== undefined && typeof f.secret !== "boolean") return "corrupt";
		if (f.readonly !== undefined && typeof f.readonly !== "boolean") return "corrupt";
		if (f.secret === true && f.readonly === true) return "corrupt";
		seen.add(f.key);
		out.push({ key: f.key, ...(f.secret === true ? { secret: true } : {}), ...(f.readonly === true ? { readonly: true } : {}) });
	}
	return out;
}

export function parseServerSettingsMetaJson(raw: string): ServerSettingsMeta {
	try {
		const parsed = JSON.parse(raw) as Record<string, unknown> | null;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || parsed.serverOwned !== true) {
			return { serverOwned: true, fields: [], corrupt: true };
		}
		if (parsed.corrupt === true) return { serverOwned: true, fields: [], corrupt: true };
		if (parsed.corrupt !== undefined) return { serverOwned: true, fields: [], corrupt: true };
		if (parsed.fields === undefined) return { serverOwned: true };
		const fields = validateServerSettingsFields(parsed.fields);
		if (fields === "corrupt") return { serverOwned: true, fields: [], corrupt: true };
		return { serverOwned: true, fields };
	} catch {
		return { serverOwned: true, fields: [], corrupt: true };
	}
}

/** Names the client refuses too (they would collide with object internals in id-keyed maps). */
const RESERVED_IDS = new Set(["constructor", "prototype"]);

export const isValidExtensionId = (id: unknown): id is string =>
	typeof id === "string" && id.length <= MAX_EXTENSION_ID_LENGTH && EXTENSION_ID_PATTERN.test(id) && !RESERVED_IDS.has(id);

export const isPlainObject = (v: unknown): v is ExtensionSettingsValue => {
	if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
	const proto = Object.getPrototypeOf(v);
	return proto === Object.prototype || proto === null;
};

export interface SaveOptions {
	/** Replace only these keys of the stored object (see `PUT /extensions/:id/settings`); the rest is kept. */
	keys?: readonly string[];
	/** `extension`: the extension rewrote its own object (`pi.settings.set`), not a person: it is not a user edit for the stale check of a `keys` write. */
	by?: "extension";
}
export const MAX_WRITE_KEYS = 100;
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function assertKeys(keys: readonly string[]): void {
	if (!Array.isArray(keys) || keys.length > MAX_WRITE_KEYS) throw badRequest(`keys must be a list of at most ${MAX_WRITE_KEYS} names`);
	for (const key of keys) {
		if (typeof key !== "string" || !key || key.length > 80 || UNSAFE_KEYS.has(key)) throw badRequest("keys must be plain names of at most 80 characters");
	}
}

/** `base` with each of `keys` taken from `incoming` (removed when `incoming` has no such key). Never mutates its inputs. */
function mergeKeys(base: ExtensionSettingsValue, incoming: ExtensionSettingsValue, keys: readonly string[]): ExtensionSettingsValue {
	const out: ExtensionSettingsValue = { ...base };
	for (const key of keys) {
		if (Object.hasOwn(incoming, key)) Object.defineProperty(out, key, { value: incoming[key], enumerable: true, writable: true, configurable: true });
		else delete out[key];
	}
	// Changing `httpOrigin` without supplying `httpToken` must not redirect a stored Bearer token to a new server.
	if (keys.includes("httpOrigin") && !keys.includes("httpToken") && out.httpOrigin !== base.httpOrigin) {
		delete out.httpToken;
	}
	return out;
}

/**
 * Generic per-extension settings: `<dataDir>/extensions/<id>/settings.json`.
 * The server never interprets the content; it only stores one plain JSON object per extension.
 */
export class ExtensionSettings {
	readonly root: string;

	constructor(dataDir: string) {
		this.root = resolve(dataDir, "extensions");
	}

	/** Validates the id first, then resolves the folder and asserts neither root nor target escapes via symlinks. */
	private dir(id: string): string {
		if (!isValidExtensionId(id)) throw badRequest("invalid extension id");
		const dir = resolve(this.root, id);
		if (!dir.startsWith(this.root + sep) || resolve(dir, "..") !== this.root) throw badRequest("invalid extension id");
		if (existsSync(this.root)) {
			if (lstatSync(this.root).isSymbolicLink()) throw badRequest("extensions root must not be a symlink");
			const realRoot = realpathSync(this.root);
			if (existsSync(dir)) {
				const st = lstatSync(dir);
				if (st.isSymbolicLink() || !st.isDirectory()) throw badRequest("extension settings directory must be a plain directory");
				const realDir = realpathSync(dir);
				if (!realDir.startsWith(realRoot + sep)) throw badRequest("extension settings directory escapes root");
			}
		}
		return dir;
	}

	private readFile(file: string): ExtensionSettingsValue | undefined {
		try {
			const st = lstatSync(file);
			if (st.isSymbolicLink() || !st.isFile()) return undefined;
			// Anything bigger than the cap (even at 4 bytes/char, plus slack) cannot be a valid store.
			if (st.size > MAX_SETTINGS_CHARS * 4 + 1024) return {};
			const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
			return isPlainObject(parsed) ? parsed : {};
		} catch (err) {
			return (err as NodeJS.ErrnoException)?.code === "ENOENT" ? undefined : {};
		}
	}

	/**
	 * When the stored value was written. A file from before timestamps existed has none: its own mtime is the closest
	 * truth, and it is older than any write made after the upgrade.
	 */
	private readStamp(dir: string, file: string): number {
		try {
			const stampFile = join(dir, STAMP);
			const st = lstatSync(stampFile);
			if (!st.isSymbolicLink() && st.isFile()) {
				const at = Number.parseInt(readFileSync(stampFile, "utf8"), 10);
				if (Number.isFinite(at) && at > 0) return at;
			}
		} catch { /* no stamp yet */ }
		try {
			return Math.floor(statSync(file).mtimeMs);
		} catch {
			return 0;
		}
	}

	/**
	 * When a person (or a client acting for one) last changed the value, as opposed to the extension rewriting its own
	 * object: a status the extension writes must not make a form save look stale because a device clock runs behind the
	 * server's. The stamp file reads `<updatedAt> <userAt>`; an older one has only the first number (then both are equal).
	 */
	private readUserStamp(dir: string, updatedAt: number): number {
		try {
			const stampFile = join(dir, STAMP);
			const st = lstatSync(stampFile);
			if (!st.isSymbolicLink() && st.isFile()) {
				const second = readFileSync(stampFile, "utf8").trim().split(/\s+/)[1];
				const at = second === undefined ? Number.NaN : Number.parseInt(second, 10);
				if (Number.isFinite(at) && at >= 0) return at;
			}
		} catch { /* no stamp yet */ }
		return updatedAt;
	}

	private writeStamp(dir: string, at: number, userAt: number): void {
		const tmp = join(dir, `.${STAMP}.${randomBytes(6).toString("hex")}.tmp`);
		try {
			writeFileSync(tmp, `${at} ${userAt}`, { mode: 0o600 });
			chmodSync(tmp, 0o600);
			renameSync(tmp, join(dir, STAMP));
		} catch (err) {
			rmSync(tmp, { force: true });
			throw err;
		}
	}

	/** Map of every extension that has a settings file. Unreadable/corrupt files count as `{}`. */
	list(): Record<string, ExtensionSettingsValue> {
		const out: Record<string, ExtensionSettingsValue> = {};
		for (const [id, stored] of Object.entries(this.listStored())) out[id] = stored.value;
		return out;
	}

	/** `list()` with the time of each value, for clients that resolve conflicts themselves. */
	listStored(): Record<string, StoredExtensionSettings> {
		const out: Record<string, StoredExtensionSettings> = {};
		let entries: import("node:fs").Dirent[];
		try {
			entries = readdirSync(this.root, { withFileTypes: true });
		} catch {
			return out;
		}
		for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
			if (!entry.isDirectory() || !isValidExtensionId(entry.name)) continue;
			const dir = this.dir(entry.name);
			const file = join(dir, FILE);
			const value = this.readFile(file);
			if (value) out[entry.name] = { value, updatedAt: this.readStamp(dir, file) };
		}
		return out;
	}

	get(id: string): ExtensionSettingsValue | undefined {
		return this.getStored(id)?.value;
	}

	getStored(id: string): StoredExtensionSettings | undefined {
		const dir = this.dir(id);
		const file = join(dir, FILE);
		const value = this.readFile(file);
		return value ? { value, updatedAt: this.readStamp(dir, file) } : undefined;
	}

	/**
	 * Last write wins by the time the user made the change: `at` is that time (an offline edit keeps its own), and a write
	 * older than what is stored is not applied. Equal times: the incoming write wins, so a resend is harmless.
	 * `now` is the server clock; a device clock in the future must not pin the value forever.
	 */
	save(id: string, settings: unknown, at?: number, now = Date.now(), opts: SaveOptions = {}): ExtensionSaveResult {
		const dir = this.dir(id);
		const { keys } = opts;
		if (!isPlainObject(settings)) throw badRequest("settings must be a JSON object");
		if (keys !== undefined) assertKeys(keys);
		const stamp = Math.min(at ?? now, now);
		const current = this.getStored(id);
		const userAt = current ? this.readUserStamp(dir, current.updatedAt) : 0;
		// A keyed write only competes with other people's edits: the extension rewriting its own status in between does not make it stale.
		if (current && (keys === undefined ? current.updatedAt > stamp : userAt > stamp)) return { ...current, applied: false };
		// With `keys` the write replaces only those keys of the stored value (a key missing from `settings` is removed);
		// every other key, such as one the extension keeps for itself, stays as it is.
		const next = keys === undefined ? settings : mergeKeys(current?.value ?? {}, settings, keys);
		const updatedAt = keys !== undefined && current ? Math.max(stamp, current.updatedAt) : stamp;
		const nextUserAt = opts.by === "extension" ? userAt : keys !== undefined ? Math.max(stamp, userAt) : stamp;
		const json = JSON.stringify(next);
		if (json.length > MAX_SETTINGS_CHARS) {
			throw new HttpError(413, "payload_too_large", `settings exceed ${MAX_SETTINGS_CHARS} characters of JSON`);
		}
		if (!existsSync(dir) && this.count() >= MAX_EXTENSIONS) {
			throw conflict(`at most ${MAX_EXTENSIONS} extensions can store settings`);
		}
		mkdirSync(this.root, { recursive: true, mode: 0o700 });
		chmodSync(this.root, 0o700);
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		chmodSync(dir, 0o700);
		const file = join(dir, FILE);
		const tmp = join(dir, `.${FILE}.${randomBytes(6).toString("hex")}.tmp`);
		try {
			writeFileSync(tmp, json, { mode: 0o600 });
			chmodSync(tmp, 0o600);
			renameSync(tmp, file);
		} catch (err) {
			rmSync(tmp, { force: true });
			throw err;
		}
		this.writeStamp(dir, updatedAt, nextUserAt);
		return { value: JSON.parse(json) as ExtensionSettingsValue, updatedAt, applied: true };
	}

	/**
	 * Removes the extension's settings. Idempotent. The folder goes too only when nothing else is in it: a server extension
	 * with the same id is installed in this very folder, and its code must survive.
	 */
	delete(id: string): void {
		const dir = this.dir(id);
		rmSync(join(dir, FILE), { force: true });
		rmSync(join(dir, STAMP), { force: true });
		rmSync(join(dir, SERVER_META_FILE), { force: true });
		try { if (readdirSync(dir).length === 0) rmSync(dir, { recursive: true, force: true }); } catch { /* no folder */ }
	}

	/** Persist server-extension ownership and field sensitivity metadata alongside `settings.json` so removing code with `keepSettings` never unmasks secrets. */
	writeServerMeta(id: string, fields?: readonly ServerSettingFieldMeta[] | "corrupt"): void {
		if (!isValidExtensionId(id)) return;
		const dir = this.dir(id);
		mkdirSync(this.root, { recursive: true, mode: 0o700 });
		chmodSync(this.root, 0o700);
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		chmodSync(dir, 0o700);
		let serialized: string;
		if (fields === "corrupt") {
			serialized = JSON.stringify({ serverOwned: true, corrupt: true });
		} else {
			const clean = fields?.slice(0, 50).map((f) => ({
				key: f.key.slice(0, 80),
				...(f.secret === true ? { secret: true } : {}),
				...(f.readonly === true ? { readonly: true } : {}),
			}));
			serialized = JSON.stringify({ serverOwned: true, ...(clean !== undefined ? { fields: clean } : {}) });
		}
		if (serialized.length > MAX_SETTINGS_CHARS) return;
		const target = join(dir, SERVER_META_FILE);
		const tmp = join(dir, `.${SERVER_META_FILE}.${randomBytes(6).toString("hex")}.tmp`);
		try {
			writeFileSync(tmp, serialized, { mode: 0o600 });
			chmodSync(tmp, 0o600);
			renameSync(tmp, target);
		} catch {
			rmSync(tmp, { force: true });
		}
	}

	readServerMeta(id: string): ServerSettingsMeta | undefined {
		if (!isValidExtensionId(id)) return undefined;
		const dir = this.dir(id);
		const file = join(dir, SERVER_META_FILE);
		let st: ReturnType<typeof lstatSync>;
		try {
			st = lstatSync(file);
		} catch (err) {
			if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
			return { serverOwned: true, fields: [], corrupt: true };
		}
		if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_SETTINGS_CHARS) {
			return { serverOwned: true, fields: [], corrupt: true };
		}
		try {
			return parseServerSettingsMetaJson(readFileSync(file, "utf8"));
		} catch {
			return { serverOwned: true, fields: [], corrupt: true };
		}
	}

	private count(): number {
		try {
			return readdirSync(this.root, { withFileTypes: true }).filter((e) => e.isDirectory() && isValidExtensionId(e.name)).length;
		} catch {
			return 0;
		}
	}
}
