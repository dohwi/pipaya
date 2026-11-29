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
 * Kept per device (not per server): the same bytes approved once are the same code wherever they come from.
 */
import { canonical, sha256 } from "./fingerprint";
import type { ExtensionPackage, Permission } from "./schema";

export const APPROVALS_KEY = "pipaya.extensions.approved";
export const APPROVED_PERMS_KEY = "pipaya.extensions.approvedPerms";
/** Device-local opt-in to keep in-app UI extensions enabled on same-permission updates (never synced to the server). */
export const TRUST_UPDATES_KEY = "pipaya.extensions.trustUpdates";
export const IN_APP_PERMISSIONS: readonly Permission[] = ["ui-components", "ui-style"];
/** An id is never approved for more packages than this; the oldest entries make room. */
const MAX_ENTRIES = 200;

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
	if (!store) return {};
	try {
		const raw = store.getItem(APPROVALS_KEY);
		if (raw === null) return null;
		const value: unknown = JSON.parse(raw);
		if (!value || typeof value !== "object" || Array.isArray(value)) return {};
		return Object.fromEntries(Object.entries(value).filter((e): e is [string, string] => typeof e[1] === "string"));
	} catch {
		return {};
	}
}

function write(storage: Storage | undefined, map: Record<string, string>) {
	const store = storage ?? defaultStorage();
	if (!store) return;
	const entries = Object.entries(map);
	try { store.setItem(APPROVALS_KEY, JSON.stringify(Object.fromEntries(entries.slice(-MAX_ENTRIES)))); } catch { /* storage full: asked again next time */ }
}

function readPerms(storage?: Storage): Record<string, Permission[]> | null {
	const store = storage ?? defaultStorage();
	if (!store) return {};
	try {
		const raw = store.getItem(APPROVED_PERMS_KEY);
		if (raw === null) return null;
		const value: unknown = JSON.parse(raw);
		if (!value || typeof value !== "object" || Array.isArray(value)) return {};
		const out: Record<string, Permission[]> = {};
		for (const [k, v] of Object.entries(value)) {
			if (Array.isArray(v) && v.every((p): p is Permission => typeof p === "string")) out[k] = [...v];
		}
		return out;
	} catch {
		return {};
	}
}

function writePerms(storage: Storage | undefined, map: Record<string, Permission[]>) {
	const store = storage ?? defaultStorage();
	if (!store) return;
	const entries = Object.entries(map);
	try { store.setItem(APPROVED_PERMS_KEY, JSON.stringify(Object.fromEntries(entries.slice(-MAX_ENTRIES)))); } catch { /* storage full: asked again next time */ }
}

export function isApproved(pkg: ExtensionPackage, storage?: Storage): boolean {
	return read(storage)?.[pkg.manifest.id] === packageDigest(pkg);
}

/** True if this device has ever approved any version of `id` (distinguishes an update from a first-time install). */
export function hasApproved(id: string, storage?: Storage): boolean {
	const map = read(storage);
	return map !== null && Object.hasOwn(map, id);
}

export function approve(pkg: ExtensionPackage, storage?: Storage): void {
	const map = read(storage) ?? {};
	const perms = readPerms(storage) ?? {};
	const id = pkg.manifest.id;
	delete map[id]; // re-insert last, so trimming drops the oldest
	map[id] = packageDigest(pkg);
	delete perms[id];
	perms[id] = [...pkg.manifest.permissions];
	write(storage, map);
	writePerms(storage, perms);
}

/**
 * Backfill `approvedPerms` on load for users upgrading from a version that only stored package digests:
 * any installed package whose exact digest is already approved gets its current permissions recorded once.
 */
export function syncApprovedPerms(pkgs: readonly ExtensionPackage[], storage?: Storage): void {
	const digestsMap = read(storage);
	if (!digestsMap) return;
	const perms = readPerms(storage) ?? {};
	let changed = false;
	for (const pkg of pkgs) {
		const id = pkg.manifest.id;
		if (digestsMap[id] === packageDigest(pkg) && !Object.hasOwn(perms, id)) {
			perms[id] = [...pkg.manifest.permissions];
			changed = true;
		}
	}
	if (changed) writePerms(storage, perms);
}

/**
 * True when an updated package for an already-approved id may resume automatically without asking again on this device.
 * Never-approved packages (or missing `approvedPerms`) and packages requesting any new permission always return false.
 */
export function canAutoApproveUpdate(pkg: ExtensionPackage, opts?: { trustInApp?: boolean; storage?: Storage }): boolean {
	const perms = readPerms(opts?.storage);
	const id = pkg.manifest.id;
	if (!perms || !Object.hasOwn(perms, id)) return false;
	const allowed = perms[id]!;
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
export function seedApprovals(running: readonly ExtensionPackage[], storage?: Storage): void {
	if (read(storage) !== null) return;
	const map: Record<string, string> = {};
	const perms: Record<string, Permission[]> = {};
	for (const pkg of running) {
		const id = pkg.manifest.id;
		map[id] = packageDigest(pkg);
		perms[id] = [...pkg.manifest.permissions];
	}
	write(storage, map);
	writePerms(storage, perms);
}
