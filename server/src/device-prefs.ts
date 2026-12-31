import { randomUUID } from "node:crypto";
import { badRequest, conflict, notFound } from "./errors.ts";
import { DEVICE_PREF_SPECS, devicePrefChangeProblem, type DevicePrefChange, type DevicePrefDelta, type DevicePrefKey } from "./shared/device-prefs.ts";

/**
 * Device preferences (theme, shortcuts, language, ...) live on each device, not on the server. So that an agent can
 * still change them on the user's word, a device tells the server what it has now (`report`) and the agent queues a
 * change for it (`request`); the device hears `device_prefs_requested`, fetches the change, applies it with the same
 * setters the Settings screen uses, and acknowledges it. Kept in memory: a device that is not running cannot apply
 * anything, and a change waiting across a server restart would surprise more than it helps.
 */

/** What a device reported about itself. */
export interface DevicePrefsReport {
	/** The device's current values, keyed like `DEVICE_PREF_SPECS`. */
	values: Record<string, unknown>;
	/** Every shortcut action the device knows: current combo, default, whether it can be changed, and its label. */
	keybindings: { id: string; combo: string; default: string; fixed?: boolean; label?: string; group?: string }[];
	/** Language tags the device can show (built-in and from language packs). */
	languages?: string[];
	/** Client version, to tell what an older app does not know yet. */
	app?: string;
}

export interface DevicePrefsEntry extends DevicePrefsReport {
	deviceId: string;
	reportedAt: number;
	/** The app is open there now (its presence was heard within the last minute). */
	live: boolean;
	/** The app is in front there: the device the person is most likely at. */
	focused: boolean;
}

/** Presence of a device, from the notification heartbeat (every 10-30 s while the app is open). */
export type Liveness = (deviceId: string) => { live: boolean; focused: boolean; at: number } | undefined;

export interface PendingChange extends DevicePrefChange {
	id: string;
	deviceId: string;
	createdAt: number;
	/** Who asked (an agent session id or "api"). */
	by: string;
	/** Apply without a notice on the device. */
	quiet?: boolean;
	trackChanges?: boolean;
}

export interface ChangeResult {
	id: string;
	at: number;
	/** What the device applied, and what it left out with the reason. */
	applied: string[];
	skipped: { key: string; reason: string }[];
}

type Ack = Pick<ChangeResult, "applied" | "skipped"> & { changes?: DevicePrefDelta[] };

/** An acknowledgement cannot add arbitrary keys or text to a session. Older devices only confirm keys. */
function confirmed(p: PendingChange, result: Ack): DevicePrefDelta[] {
	const applied = new Set(result.applied.map(key => key.split(" (taken from ")[0]));
	for (const { key } of result.skipped) applied.delete(key);
	const reported = new Map(result.changes?.map(d => [d.key, d]));
	const keys = [...Object.keys(p.values ?? {}), ...Object.keys(p.keybindings ?? {}).map(id => `keybindings.${id}`)];
	return keys.flatMap((key): DevicePrefDelta[] => {
		if (!applied.has(key)) return [];
		if (!result.changes) return [{ key }];
		const d = reported.get(key);
		if (!d) return [];
		const kind = Object.hasOwn(DEVICE_PREF_SPECS, key) ? DEVICE_PREF_SPECS[key as DevicePrefKey].kind : undefined;
		if (!kind || kind === "object" || kind === "launch") return [{ key }];
		const { before, after } = d;
		if (before === undefined || after === undefined || before === after) return [];
		if ([before, after].some(v => devicePrefChangeProblem({ values: { [key]: v } }))) return [];
		return [{ key, before, after }];
	});
}

/** How long a reported device counts as present; it reports again on every connect and every few minutes. */
export const REPORT_TTL_MS = 10 * 60_000;
/** A change the device never picked up is dropped after this. */
export const PENDING_TTL_MS = 5 * 60_000;
const MAX_DEVICES = 50;
const MAX_RESULTS = 50;

export class DevicePrefsStore {
	private reports = new Map<string, Omit<DevicePrefsEntry, "live" | "focused">>();
	private owners = new Map<string, string | null>();
	private pending = new Map<string, PendingChange>();
	// Server-only: never take a session id from the device or include it in a pending response.
	private onApplied = new Map<string, (changes: DevicePrefDelta[]) => void>();
	private results = new Map<string, ChangeResult & { deviceId: string }>();
	private waiters = new Map<string, Set<(r: ChangeResult | null) => void>>();

	/** `liveness` missing (tests): every reported device counts as open. */
	constructor(private now: () => number = Date.now, private liveness?: Liveness) {}

	private withPresence(r: Omit<DevicePrefsEntry, "live" | "focused">): DevicePrefsEntry & { seen: number } {
		const p = this.liveness?.(r.deviceId);
		if (!this.liveness) return { ...r, live: true, focused: false, seen: r.reportedAt };
		return { ...r, live: p?.live ?? false, focused: p?.focused ?? false, seen: Math.max(r.reportedAt, p?.at ?? 0) };
	}

	private sweep() {
		const t = this.now();
		for (const [id, r] of this.reports) if (t - r.reportedAt > REPORT_TTL_MS) this.forget(id);
		for (const [id, p] of this.pending) {
			if (t - p.createdAt > PENDING_TTL_MS) {
				this.pending.delete(id);
				this.settle(id, null);
			}
		}
	}

	private forget(deviceId: string): void {
		this.reports.delete(deviceId);
		this.owners.delete(deviceId);
		for (const [id, p] of this.pending) if (p.deviceId === deviceId) {
			this.pending.delete(id);
			this.settle(id, null);
		}
	}

	/** The report can outlive a notification heartbeat. Keep its owner for its entire lifetime. */
	canAccess(deviceId: string, caller: string | null): boolean {
		this.sweep();
		return caller === null || !this.owners.has(deviceId) || this.owners.get(deviceId) === caller;
	}

	/** Returns whether this differs from what the device last reported (true for a first report). */
	report(deviceId: string, report: DevicePrefsReport, caller: string | null = null): boolean {
		this.sweep();
		const old = this.reports.get(deviceId);
		const content = (r: DevicePrefsReport) => JSON.stringify([r.values, r.keybindings, r.languages, r.app]);
		const changed = !old || content(old) !== content(report);
		if (!this.reports.has(deviceId) && this.reports.size >= MAX_DEVICES) {
			const oldest = [...this.reports.values()].sort((a, b) => a.reportedAt - b.reportedAt)[0];
			if (oldest) this.forget(oldest.deviceId);
		}
		// An admin refresh must not take ownership from a paired device.
		if (!this.owners.has(deviceId)) this.owners.set(deviceId, caller);
		this.reports.set(deviceId, { ...report, deviceId, reportedAt: this.now() });
		return changed;
	}

	get(deviceId: string): DevicePrefsEntry | undefined {
		this.sweep();
		const r = this.reports.get(deviceId);
		if (!r) return undefined;
		const { seen: _, ...e } = this.withPresence(r);
		return e;
	}

	/** In front first, then open, then the rest; most recently heard first within each. */
	list(caller: string | null = null): DevicePrefsEntry[] {
		this.sweep();
		const rank = (e: DevicePrefsEntry) => (e.focused ? 2 : e.live ? 1 : 0);
		return [...this.reports.values()]
			.filter((r) => caller === null || this.owners.get(r.deviceId) === caller)
			.map((r) => this.withPresence(r))
			.sort((a, b) => rank(b) - rank(a) || b.seen - a.seen)
			.map(({ seen: _, ...e }) => e);
	}

	/** Queue a change for a device that has reported. Throws 400 on an invalid change, 404 for an unknown device. */
	request(deviceId: string, change: DevicePrefChange, by: string, quiet = false, onApplied?: (changes: DevicePrefDelta[]) => void): PendingChange {
		const problem = devicePrefChangeProblem(change);
		if (problem) throw badRequest(problem);
		const device = this.get(deviceId);
		if (!device) throw notFound(`device "${deviceId}" (it reports its preferences while the app is open; list devices with GET /device-prefs)`);
		const known = new Map(device.keybindings.map((k) => [k.id, k]));
		for (const id of Object.keys(change.keybindings ?? {})) {
			const k = known.get(id);
			if (!k) throw badRequest(`this device has no shortcut action "${id}" (GET /device-prefs/${deviceId} lists them)`);
			if (k.fixed) throw badRequest(`shortcut "${id}" is fixed and cannot be changed`);
		}
		const lang = change.values?.language;
		if (typeof lang === "string" && lang !== "system" && device.languages && !device.languages.includes(lang))
			throw badRequest(`this device has no language "${lang}" (it has: ${device.languages.join(", ")})`);
		// Background requests must not replace an explicit change that is still waiting for the device.
		if (quiet && this.pendingFor(deviceId).length) throw conflict("a change is already pending for this device");
		for (const [id, p] of this.pending) if (p.deviceId === deviceId) { this.pending.delete(id); this.settle(id, null); }
		const entry: PendingChange = { id: randomUUID(), deviceId, createdAt: this.now(), by, ...(change.values ? { values: change.values } : {}), ...(change.keybindings ? { keybindings: change.keybindings } : {}), ...(quiet ? { quiet } : {}) };
		if (onApplied) {
			entry.trackChanges = true;
			this.onApplied.set(entry.id, onApplied);
		}
		this.pending.set(entry.id, entry);
		return entry;
	}

	/** What waits for this device (the device fetches it after `device_prefs_requested`). */
	pendingFor(deviceId: string): PendingChange[] {
		this.sweep();
		return [...this.pending.values()].filter((p) => p.deviceId === deviceId);
	}

	/** A caller that required a prompt response can withdraw just its own outstanding request. */
	cancel(id: string): void {
		if (this.pending.delete(id)) this.settle(id, null);
	}

	/** The device applied (part of) a change. Returns false when no such change waits for it. */
	acknowledge(deviceId: string, id: string, result: Ack): boolean {
		this.sweep();
		const p = this.pending.get(id);
		if (!p || p.deviceId !== deviceId) return false;
		// Commit before consuming the request so a failed write can be retried with the same ack.
		const record = this.onApplied.get(id);
		if (record) {
			const changes = confirmed(p, result);
			if (changes.length) record(changes);
		}
		this.pending.delete(id);
		const done = { id, at: this.now(), applied: result.applied, skipped: result.skipped, deviceId };
		this.results.set(id, done);
		while (this.results.size > MAX_RESULTS) this.results.delete(this.results.keys().next().value!);
		this.settle(id, done);
		return true;
	}

	result(id: string): ChangeResult | undefined {
		return this.results.get(id);
	}

	/** Wait until the device acknowledges `id` (null when it was dropped or replaced, or `ms` passed). */
	waitFor(id: string, ms: number, signal?: AbortSignal): Promise<ChangeResult | null> {
		const done = this.results.get(id);
		if (done) return Promise.resolve(done);
		if (!this.pending.has(id)) return Promise.resolve(null);
		return new Promise((resolve) => {
			const set = this.waiters.get(id) ?? new Set();
			this.waiters.set(id, set);
			const finish = (r: ChangeResult | null) => {
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				set.delete(finish);
				if (!set.size) this.waiters.delete(id);
				resolve(r);
			};
			const onAbort = () => finish(null);
			const timer = setTimeout(() => finish(null), ms);
			signal?.addEventListener("abort", onAbort, { once: true });
			set.add(finish);
		});
	}

	private settle(id: string, r: ChangeResult | null) {
		this.onApplied.delete(id);
		for (const fn of [...(this.waiters.get(id) ?? [])]) fn(r);
	}
}
