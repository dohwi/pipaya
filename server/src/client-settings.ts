import { PORTABLE_KEYS, portableProblem } from "./shared/portable-prefs.ts";
import type { Database } from "bun:sqlite";
import { HttpError, badRequest } from "./errors.ts";

/**
 * Client settings that belong to THIS server: every client connected to it sees the same value.
 * Portable preference groups require device opt-in. Server lists, credentials and device layout stay local.
 */
export const SERVER_SCOPED_KEYS = ["favModels", "favDirs", "favSkills", "extensions", "extensionStates", "notificationPolicy", "sidebar", ...PORTABLE_KEYS] as const;
export type ClientSettingKey = (typeof SERVER_SCOPED_KEYS)[number];
/**
 * Per-key cap in characters of JSON. Extensions carry code and design files (a package is at most 1 MiB, client
 * MAX_PACKAGE_BYTES): the list as a whole stays under the request body limit.
 */
export const MAX_SETTING_CHARS: Record<ClientSettingKey, number> = { favModels: 100_000, favDirs: 50_000, favSkills: 50_000, extensions: 15_000_000, extensionStates: 20_000, notificationPolicy: 1_000, sidebar: 500_000, prefShortcuts: 16_000, prefVoice: 500, prefDisplay: 2_000, prefSound: 500, prefInput: 500 };

/** Minutes a notification shown on a PC may stay unread before it is also pushed to the phone; 0 = never. */
export const ESCALATE_MINUTES = [0, 1, 2, 3, 5, 10, 15, 30, 60] as const;
export const DEFAULT_ESCALATE_MINUTES = 3;
/** Keys the server itself acts on are checked here, so a client cannot store something the server cannot honour. */
const VALIDATORS: Partial<Record<ClientSettingKey, (value: unknown) => string | null>> = {
	favDirs: (v) => (Array.isArray(v) && v.every((x) => typeof x === "string") ? null : "favDirs must be a list of strings"),
	favSkills: (v) => (Array.isArray(v) && v.every((x) => typeof x === "string") ? null : "favSkills must be a list of strings"),
	extensions: (v) => (Array.isArray(v) && v.length <= 50 ? null : "extensions must be a list of at most 50 entries"),
	extensionStates: (v) => {
		if (!v || typeof v !== "object" || Array.isArray(v)) return "extensionStates must be an object";
		return Object.values(v).every((x) => typeof x === "boolean") ? null : "extensionStates values must be booleans";
	},
	sidebar: (v) => {
		if (!v || typeof v !== "object" || Array.isArray(v)) return "sidebar must be an object";
		const lists = ["pinnedDirs", "pinnedTabs", "dirOrder", "tabOrder", "ungrouped"];
		const maps = ["dirNames", "groupDir", "projectNames"];
		const o = v as Record<string, unknown>;
		if (Object.keys(o).some((k) => !lists.includes(k) && !maps.includes(k) && k !== "projects")) return "sidebar has an unknown field";
		// hand-made projects: [{ id, name, dirs: [path, ...], workdir?: path }, ...]
		const isStrs = (x: unknown) => Array.isArray(x) && x.every((y) => typeof y === "string");
		if (
			o.projects !== undefined &&
			!(
				Array.isArray(o.projects) &&
				o.projects.every(
					(p) =>
						p &&
						typeof p === "object" &&
						typeof p.id === "string" &&
						typeof p.name === "string" &&
						isStrs(p.dirs) &&
						(p.workdir === undefined || typeof p.workdir === "string"),
				)
			)
		)
			return "sidebar.projects must be a list of { id, name, dirs, workdir? }";
		for (const k of lists) if (o[k] !== undefined && !(Array.isArray(o[k]) && (o[k] as unknown[]).every((x) => typeof x === "string"))) return `sidebar.${k} must be a list of strings`;
		for (const k of maps) {
			const m = o[k];
			if (m !== undefined && !(m && typeof m === "object" && !Array.isArray(m) && Object.values(m).every((x) => typeof x === "string"))) return `sidebar.${k} must map strings to strings`;
		}
		return null;
	},
	notificationPolicy: (v) => {
		if (!v || typeof v !== "object" || Array.isArray(v)) return "notificationPolicy must be an object";
		const keys = Object.keys(v);
		if (keys.some((k) => k !== "escalateMinutes" && k !== "quietPeers")) return "notificationPolicy only has escalateMinutes and quietPeers";
		const { escalateMinutes: m, quietPeers: q } = v as { escalateMinutes?: unknown; quietPeers?: unknown };
		if (q !== undefined && typeof q !== "boolean") return "quietPeers must be a boolean";
		if (m === undefined && q !== undefined) return null;
		return (ESCALATE_MINUTES as readonly unknown[]).includes(m) ? null : `escalateMinutes must be one of ${ESCALATE_MINUTES.join(", ")}`;
	},
};
export const MAX_SETTING_BODY = 16 * 1024 * 1024;

export interface StoredSetting {
	value: unknown;
	updatedAt: number;
}
export interface WriteResult extends StoredSetting {
	/** false when a newer value was already stored; the caller should adopt the returned one */
	applied: boolean;
}

for (const key of PORTABLE_KEYS) VALIDATORS[key] = (v) => portableProblem(key, v);

const isStringMap = (v: unknown): v is Record<string, string> =>
	!!v && typeof v === "object" && !Array.isArray(v) && Object.values(v).every((x) => typeof x === "string");

export const isServerScopedKey = (key: string): key is ClientSettingKey => (SERVER_SCOPED_KEYS as readonly string[]).includes(key);

export class ClientSettings {
	constructor(private db: Database) {}

	/** The escalation wait the server applies, in ms (0 = off) */
	escalateMs(): number {
		const v = this.get("notificationPolicy")?.value as { escalateMinutes?: unknown } | undefined;
		const m = (ESCALATE_MINUTES as readonly unknown[]).includes(v?.escalateMinutes) ? (v!.escalateMinutes as number) : DEFAULT_ESCALATE_MINUTES;
		return m * 60_000;
	}

	/**
	 * "No notifications for agent-to-agent talk" (default ON): runs started by a peer message and their end raise no
	 * OS / push notification, sound or unread mark. See RunOrigin in session-types.ts for the criterion.
	 */
	quietPeers(): boolean {
		const v = this.get("notificationPolicy")?.value as { quietPeers?: unknown } | undefined;
		return typeof v?.quietPeers === "boolean" ? v.quietPeers : true;
	}

	private check(key: string): ClientSettingKey {
		if (!isServerScopedKey(key)) throw badRequest(`"${key}" is not a server-scoped setting`);
		return key;
	}

	list(): Record<string, StoredSetting> {
		const rows = this.db.query("SELECT key, data, updated_at FROM client_settings ORDER BY key").all() as { key: string; data: string; updated_at: number }[];
		const out: Record<string, StoredSetting> = {};
		for (const r of rows) if (isServerScopedKey(r.key)) out[r.key] = { value: JSON.parse(r.data), updatedAt: r.updated_at };
		return out;
	}

	get(key: string): StoredSetting | undefined {
		this.check(key);
		const r = this.db.query("SELECT data, updated_at FROM client_settings WHERE key = $key").get({ key }) as { data: string; updated_at: number } | null;
		return r ? { value: JSON.parse(r.data), updatedAt: r.updated_at } : undefined;
	}

	/**
	 * Last write wins. `at` is when the user made the change on their device (offline edits keep their time);
	 * a write older than what is stored is not applied. Equal times: the incoming write wins, so a resend is harmless.
	 * When `opts.mergeProjectNames` is set for `sidebar` (one-time v0.10.9 -> v0.10.10+ migration), `projectNames` keys
	 * from both the existing stored value and the incoming value are unioned atomically inside the transaction so two
	 * upgrading devices never overwrite each other's local names.
	 */
	put(key: string, value: unknown, at: number | undefined, now = Date.now(), opts?: { mergeProjectNames?: boolean; createOnly?: boolean }): WriteResult {
		this.check(key);
		const problem = VALIDATORS[key as ClientSettingKey]?.(value);
		if (problem) throw badRequest(problem);
		const max = MAX_SETTING_CHARS[key as ClientSettingKey];
		if (JSON.stringify(value ?? null).length > max) throw new HttpError(413, "payload_too_large", `setting exceeds ${max} characters of JSON`);
		const stamp = Math.min(at ?? now, now); // a device clock in the future must not pin the key forever
		return this.db.transaction((): WriteResult => {
			const cur = this.get(key);
			if (cur && opts?.createOnly) return { ...cur, applied: false };
			const incomingObj = key === "sidebar" && opts?.mergeProjectNames && value && typeof value === "object" && !Array.isArray(value)
				? (value as Record<string, unknown>)
				: null;
			const curObj = incomingObj && cur?.value && typeof cur.value === "object" && !Array.isArray(cur.value)
				? (cur.value as Record<string, unknown>)
				: null;
			if (cur && cur.updatedAt > stamp) {
				if (incomingObj && curObj) {
					const incNames = isStringMap(incomingObj.projectNames) ? incomingObj.projectNames : null;
					if (incNames && Object.keys(incNames).length > 0) {
						const curNames = isStringMap(curObj.projectNames) ? curObj.projectNames : {};
						let added = false;
						const mergedNames: Record<string, string> = { ...curNames };
						for (const [k, v] of Object.entries(incNames)) {
							if (!Object.hasOwn(mergedNames, k)) {
								mergedNames[k] = v;
								added = true;
							}
						}
						if (added) {
							const merged = { ...curObj, projectNames: mergedNames };
							const mergedJson = JSON.stringify(merged);
							if (mergedJson.length > max) throw new HttpError(413, "payload_too_large", `setting exceeds ${max} characters of JSON`);
							const nextAt = Math.max(cur.updatedAt, now);
							this.db.query("INSERT INTO client_settings (key, data, updated_at) VALUES ($key, $data, $at) ON CONFLICT(key) DO UPDATE SET data = $data, updated_at = $at").run({ key, data: mergedJson, at: nextAt });
							return { value: JSON.parse(mergedJson), updatedAt: nextAt, applied: true };
						}
					}
				}
				return { ...cur, applied: false };
			}
			let toWrite: unknown = value ?? null;
			if (incomingObj && curObj) {
				const curNames = isStringMap(curObj.projectNames) ? curObj.projectNames : null;
				if (curNames && Object.keys(curNames).length > 0) {
					const incNames = isStringMap(incomingObj.projectNames) ? incomingObj.projectNames : {};
					const mergedNames = { ...curNames, ...incNames };
					toWrite = { ...incomingObj, projectNames: mergedNames };
				}
			}
			const json = JSON.stringify(toWrite);
			if (json.length > max) throw new HttpError(413, "payload_too_large", `setting exceeds ${max} characters of JSON`);
			this.db.query("INSERT INTO client_settings (key, data, updated_at) VALUES ($key, $data, $at) ON CONFLICT(key) DO UPDATE SET data = $data, updated_at = $at").run({ key, data: json, at: stamp });
			return { value: JSON.parse(json), updatedAt: stamp, applied: true };
		})();
	}
}
