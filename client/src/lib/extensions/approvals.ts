/**
 * Which extension packages the user agreed to run on THIS device.
 *
 * The installed list and the on/off choices are shared through the server, so anything that can write them (another
 * device's token, an extension holding `server-api`) could otherwise make every device start code nobody here agreed
 * to; a `ui-components` package runs in the app itself and can read this device's server tokens. So a package never
 * starts on a device that has never approved it. Once approved here, Worker-only packages may resume across updates
 * that request no new permissions, while in-app UI packages (`ui-components`, `ui-style`) require re-approval on
 * updates unless this device opted into `TRUST_UPDATES_KEY`. Turning a package on by hand is the approval.
 *
 * Stored per device and scoped per server: approving an extension on one server never grants approval on another.
 */
import { canonical, sha256 } from "./fingerprint";
import type { ExtensionPackage, Permission } from "./schema";

export const APPROVALS_KEY = "pipaya.extensions.approved";
export const APPROVED_PERMS_KEY = "pipaya.extensions.approvedPerms";
export const APPROVED_PERMS_MIGRATED_KEY = "pipaya.extensions.approvedPermsMigrated";
/** Device-local opt-in to keep in-app UI extensions enabled on same-permission updates (never synced to the server). */
export const TRUST_UPDATES_KEY = "pipaya.extensions.trustUpdates";
export const IN_APP_PERMISSIONS: readonly Permission[] = ["ui-components", "ui-style"];
/** An id is never approved for more entries than this; the oldest entries make room. */
const MAX_ENTRIES = 400;
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export interface ApprovalOpts {
	serverId?: string | null;
	storage?: Storage;
}

export function permKey(id: string, serverId?: string | null): string {
	return serverId ? `${serverId}:${id}` : id;
}

function resolveOpts(opts?: ApprovalOpts | Storage): ApprovalOpts {
	if (!opts) return {};
	if (typeof (opts as Storage).getItem === "function") return { storage: opts as Storage };
	return opts as ApprovalOpts;
}

const digests = new WeakMap<ExtensionPackage, string>();
/** SHA-256 of the package's canonical JSON, cached per package object (a package with assets can be megabytes). */
export function packageDigest(pkg: ExtensionPackage): string {
	let d = digests.get(pkg);
	if (d === undefined) digests.set(pkg, (d = sha256(canonical(pkg))));
	return d;
}

function defaultStorage(): Storage | undefined {
	return typeof localStorage !== "undefined" ? localStorage : undefined;
}

function read(storage?: Storage): Record<string, string> | null {
	const store = storage ?? defaultStorage();
	if (!store) return Object.create(null);
	try {
		const raw = store.getItem(APPROVALS_KEY);
		if (raw === null) return null;
		const value: unknown = JSON.parse(raw);
		const out: Record<string, string> = Object.create(null);
		if (!value || typeof value !== "object" || Array.isArray(value)) return out;
		for (const [k, v] of Object.entries(value)) {
			if (!UNSAFE_KEYS.has(k) && typeof v === "string") out[k] = v;
		}
		return out;
	} catch {
		return Object.create(null);
	}
}

function write(storage: Storage | undefined, map: Record<string, string>) {
	const store = storage ?? defaultStorage();
	if (!store) return;
	const entries = Object.entries(map).filter(([k]) => !UNSAFE_KEYS.has(k)).slice(-MAX_ENTRIES);
	const out: Record<string, string> = Object.create(null);
	for (const [k, v] of entries) out[k] = v;
	try { store.setItem(APPROVALS_KEY, JSON.stringify(out)); } catch { /* storage full: asked again next time */ }
}

function readPerms(storage?: Storage): Record<string, Permission[]> | null {
	const store = storage ?? defaultStorage();
	if (!store) return Object.create(null);
	try {
		const raw = store.getItem(APPROVED_PERMS_KEY);
		if (raw === null) return null;
		const value: unknown = JSON.parse(raw);
		const out: Record<string, Permission[]> = Object.create(null);
		if (!value || typeof value !== "object" || Array.isArray(value)) return out;
		for (const [k, v] of Object.entries(value)) {
			if (!UNSAFE_KEYS.has(k) && Array.isArray(v) && v.every((p): p is Permission => typeof p === "string")) out[k] = [...v];
		}
		return out;
	} catch {
		return Object.create(null);
	}
}

function writePerms(storage: Storage | undefined, map: Record<string, Permission[]>) {
	const store = storage ?? defaultStorage();
	if (!store) return;
	const entries = Object.entries(map).filter(([k]) => !UNSAFE_KEYS.has(k)).slice(-MAX_ENTRIES);
	const out: Record<string, Permission[]> = Object.create(null);
	for (const [k, v] of entries) out[k] = v;
	try { store.setItem(APPROVED_PERMS_KEY, JSON.stringify(out)); } catch { /* storage full: asked again next time */ }
}

function readMigrated(storage?: Storage): string[] {
	const store = storage ?? defaultStorage();
	if (!store) return [];
	try {
		const raw = store.getItem(APPROVED_PERMS_MIGRATED_KEY);
		if (raw === null) return [];
		const value: unknown = JSON.parse(raw);
		if (!Array.isArray(value)) return [];
		return value.filter((s): s is string => typeof s === "string");
	} catch {
		return [];
	}
}

function writeMigrated(storage: Storage | undefined, scopes: string[]) {
	const store = storage ?? defaultStorage();
	if (!store) return;
	try { store.setItem(APPROVED_PERMS_MIGRATED_KEY, JSON.stringify(scopes.slice(-MAX_ENTRIES))); } catch { /* ignore */ }
}

export function isApproved(pkg: ExtensionPackage, opts?: ApprovalOpts | Storage): boolean {
	const { serverId, storage } = resolveOpts(opts);
	const map = read(storage);
	if (map === null) return false;
	const id = pkg.manifest.id;
	const pKey = permKey(id, serverId);
	const digest = packageDigest(pkg);
	if (!UNSAFE_KEYS.has(pKey) && map[pKey] === digest) return true;
	if (serverId && !UNSAFE_KEYS.has(id) && !readMigrated(storage).includes(serverId) && map[id] === digest) return true;
	return false;
}

/** True if this device has ever approved any version of `id` for this server (distinguishes an update from a first-time install). */
export function hasApproved(id: string, opts?: ApprovalOpts | Storage): boolean {
	const { serverId, storage } = resolveOpts(opts);
	const pKey = permKey(id, serverId);
	const perms = readPerms(storage);
	if (perms !== null) {
		return !UNSAFE_KEYS.has(pKey) && Object.hasOwn(perms, pKey);
	}
	const map = read(storage);
	if (map === null) return false;
	if (!UNSAFE_KEYS.has(pKey) && Object.hasOwn(map, pKey)) return true;
	if (serverId && !UNSAFE_KEYS.has(id) && !readMigrated(storage).includes(serverId) && Object.hasOwn(map, id)) return true;
	return false;
}

export function approve(pkg: ExtensionPackage, opts?: ApprovalOpts | Storage): void {
	const { serverId, storage } = resolveOpts(opts);
	const map: Record<string, string> = read(storage) ?? Object.create(null);
	const perms: Record<string, Permission[]> = readPerms(storage) ?? Object.create(null);
	const pKey = permKey(pkg.manifest.id, serverId);
	if (!UNSAFE_KEYS.has(pKey)) {
		delete map[pKey]; // re-insert last, so trimming drops the oldest
		map[pKey] = packageDigest(pkg);
		delete perms[pKey];
		perms[pKey] = [...pkg.manifest.permissions];
	}
	write(storage, map);
	writePerms(storage, perms);
}

/** Forget per-server digest and update permissions when an extension is removed. */
export function revokeApproval(id: string, opts?: ApprovalOpts | Storage): void {
	const { serverId, storage } = resolveOpts(opts);
	const pKey = permKey(id, serverId);
	if (UNSAFE_KEYS.has(pKey)) return;
	const perms = readPerms(storage);
	if (perms && Object.hasOwn(perms, pKey)) {
		delete perms[pKey];
		writePerms(storage, perms);
	}
	const map = read(storage);
	if (map && Object.hasOwn(map, pKey)) {
		delete map[pKey];
		write(storage, map);
	}
}

/**
 * One-time per-server migration on load for users upgrading from a version that only stored global digests:
 * any currently-enabled package whose exact digest was already approved gets its per-server digest and permissions
 * recorded once, then this server scope is marked migrated so later loads never re-backfill.
 */
export function syncApprovedPerms(enabledPkgs: readonly ExtensionPackage[], opts?: ApprovalOpts | Storage): void {
	const { serverId, storage } = resolveOpts(opts);
	const scope = serverId ?? "";
	const migrated = readMigrated(storage);
	if (migrated.includes(scope)) return;
	const digestsMap = read(storage);
	if (!digestsMap) return;
	const perms: Record<string, Permission[]> = readPerms(storage) ?? Object.create(null);
	let digestsChanged = false;
	let permsChanged = false;
	for (const pkg of enabledPkgs) {
		const id = pkg.manifest.id;
		const pKey = permKey(id, serverId);
		if (UNSAFE_KEYS.has(id) || UNSAFE_KEYS.has(pKey)) continue;
		const digest = packageDigest(pkg);
		if (digestsMap[pKey] === digest || digestsMap[id] === digest) {
			if (digestsMap[pKey] !== digest) {
				delete digestsMap[pKey];
				digestsMap[pKey] = digest;
				digestsChanged = true;
			}
			if (!Object.hasOwn(perms, pKey)) {
				perms[pKey] = [...pkg.manifest.permissions];
				permsChanged = true;
			}
		}
	}
	if (digestsChanged) write(storage, digestsMap);
	if (permsChanged) writePerms(storage, perms);
	migrated.push(scope);
	writeMigrated(storage, migrated);
}

/**
 * True when an updated package for an already-approved id on this server may resume automatically without asking again.
 * Never-approved packages (or missing `approvedPerms`) and packages requesting any new permission always return false.
 */
export function canAutoApproveUpdate(pkg: ExtensionPackage, opts?: { serverId?: string | null; trustInApp?: boolean; storage?: Storage }): boolean {
	const perms = readPerms(opts?.storage);
	const pKey = permKey(pkg.manifest.id, opts?.serverId);
	if (!perms || UNSAFE_KEYS.has(pKey) || !Object.hasOwn(perms, pKey)) return false;
	const allowed = perms[pKey]!;
	if (pkg.manifest.permissions.some((p) => !allowed.includes(p))) return false;
	if (!opts?.trustInApp && pkg.manifest.permissions.some((p) => IN_APP_PERMISSIONS.includes(p))) return false;
	return true;
}

export function readTrustUpdates(storage?: Storage): boolean {
	const store = storage ?? defaultStorage();
	if (!store) return false;
	try { return store.getItem(TRUST_UPDATES_KEY) === "1"; } catch { return false; }
}

export function writeTrustUpdates(on: boolean, storage?: Storage): void {
	const store = storage ?? defaultStorage();
	if (!store) return;
	try {
		if (on) store.setItem(TRUST_UPDATES_KEY, "1");
		else store.removeItem(TRUST_UPDATES_KEY);
	} catch { /* ignore */ }
}

/**
 * First run of a version that asks: the packages already switched on here were running with this device's consent, so
 * they are recorded once and keep starting. Does nothing once any record exists.
 */
export function seedApprovals(running: readonly ExtensionPackage[], opts?: ApprovalOpts | Storage): void {
	const { serverId, storage } = resolveOpts(opts);
	if (read(storage) !== null) return;
	const map: Record<string, string> = Object.create(null);
	const perms: Record<string, Permission[]> = Object.create(null);
	for (const pkg of running) {
		const pKey = permKey(pkg.manifest.id, serverId);
		if (!UNSAFE_KEYS.has(pKey)) {
			map[pKey] = packageDigest(pkg);
			perms[pKey] = [...pkg.manifest.permissions];
		}
	}
	write(storage, map);
	writePerms(storage, perms);
	const scope = serverId ?? "";
	const migrated = readMigrated(storage);
	if (!migrated.includes(scope)) {
		migrated.push(scope);
		writeMigrated(storage, migrated);
	}
}
