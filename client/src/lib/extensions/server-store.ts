import { describeSettingErrors, parsePackage, resolveSettings, type ExtensionPackage } from "./schema";
import { canonical } from "./fingerprint";
import { devicePaused, setDevicePaused } from "./device-choice";
import { revokeApproval } from "./approvals";
import { adoptServerValue, PendingWrites, splitSettings, WriteClock, keepUnowned, writableKeys } from "./settings-store";
import { clone, identify, plain, within } from "./host-values";
import { LocalizedError, t } from "../i18n";
import type { Api } from "../api";
import { notificationRules } from "../notification-rules";

/** Same key the open server's list lives under (`ExtensionHost`), so both always read and write the one stored list. */
export const SERVER_LIST_KEY = "pipaya.extensions.v1";
/** Unconfirmed writes per server (`<serverId>` appended). Mirrors `ExtensionHost`'s own key. */
const PENDING = "pipaya.extensions.pending";
const MAX_ENTRIES = 50;
const PUT_MS = 10000;
const FETCH_MS = 3000;

/** One client extension installed on a server, as this device keeps it (never run: running is the open server's host). */
export interface StoredExtension {
	package: ExtensionPackage;
	/** The user's choice: start it when this server is opened */
	/** Pre-sharing local state. Never serialize this flag into extensionStates. */
	localResume?: boolean;
	enabled: boolean;
	settings: Record<string, unknown>;
	configured: boolean;
}
export interface StoredUnreadable { raw: unknown; id?: string; name?: string; reason: string }

/** The little bit of `Storage` the store uses; tests pass a Map-backed one. */
export interface ListStorage {
	getItem(key: string): string | null;
	setItem(key: string, value: string): void;
	removeItem(key: string): void;
}

export interface ServerStoreOptions {
	serverId: string;
	api: () => Api | null;
	storage: ListStorage;
	/** Called when the list or the on/off choices changed here, so the server (and its other devices) hear about it */
	changed: (key: "extensions" | "extensionStates") => void;
	/** Anything in the lists changed (by the user here, or by what the server sent): views read them again */
	updated?: () => void;
}

/**
 * The client extensions of ONE saved server, read and edited without that server being the open one. Nothing here runs:
 * code only runs in the open server's `ExtensionHost`, which takes over this same stored list when the server is opened.
 * Every request goes to this server's own connection, never the open one's.
 */
export class ServerExtensionStore {
	installed: StoredExtension[] = [];
	unreadable: StoredUnreadable[] = [];
	loadError = "";
	/** Settings per extension id as the server holds them */
	private remote: Record<string, unknown> = {};
	/** What the user chose per extension (true = on), shared with the server: only ids with a real choice are in it. */
	private wanted: Record<string, boolean> = {};
	/** This extension's settings stay on this device only when its manifest says so; everything else lives on the server. */
	private keepsSettingsLocal(_id: string, pkg?: ExtensionPackage): boolean {
		return pkg?.manifest.settingsScope === "local";
	}
	/** Upload what this device holds for one id (a secret kept here by an earlier version that the server lacks). */
	private async pushSettings(id: string) {
		const e = this.installed.find((x) => x.package.manifest.id === id);
		const api = this.o.api();
		if (!e || !api) return;
		const at = this.clock.next(id);
		const { shared } = splitSettings(e.settings, e.package.manifest.settings);
		try {
			const res = await within(PUT_MS, (signal) => api.saveExtensionSettings(id, clone(shared), at, undefined, signal, writableKeys(e.package.manifest.settings)));
			this.pending.confirm(id, res?.updatedAt ?? at);
			this.remote[id] = clone(res?.value ?? shared);
			this.save();
		} catch { /* the next save or open retries */ }
	}

	constructor(private o: ServerStoreOptions) {
		try { o.storage.removeItem(`pipaya.extensions.local-ids.${o.serverId}`); } catch { /* the old per-device switch: dropped */ }
		this.pending = new PendingWrites(o.storage, `${PENDING}.${o.serverId}`);
		this.load();
	}
	/** Unconfirmed writes of this server, so an edit made here while it was not open still wins when it is opened. */
	private pending: PendingWrites;
	private clock = new WriteClock();

	get serverId() { return this.o.serverId; }
	private get key() { return `${SERVER_LIST_KEY}.${this.o.serverId}`; }

	/** Read the stored list again (another store instance or the open host may have written it). */
	load() {
		this.installed = []; this.unreadable = []; this.loadError = ""; this.wanted = {};
		const text = this.o.storage.getItem(this.key);
		let raw: unknown;
		try { raw = JSON.parse(text ?? "[]"); } catch (e) { this.loadError = e instanceof Error ? e.message : String(e); return; }
		if (!Array.isArray(raw) || raw.length > MAX_ENTRIES) { this.loadError = t("잘못된 확장 목록"); return; }
		for (const item of raw) {
			try {
				const entry = plain(item);
				if (!entry) throw new LocalizedError(t("객체가 필요합니다"));
				const pkg = parsePackage(entry.package);
				if (this.installed.some((e) => e.package.manifest.id === pkg.manifest.id)) throw new LocalizedError(t("중복 확장 ID"));
				const id = pkg.manifest.id;
				const paused = this.devicePaused(id);
				if (typeof entry.serverEnabled === "boolean") this.wanted[id] = entry.serverEnabled;
				const localResume = typeof entry.serverEnabled !== "boolean" && (entry.localResume === true || (paused && entry.enabled === true));
				this.installed.push({ package: pkg, localResume: localResume || undefined, enabled: !paused && entry.serverEnabled !== false && entry.enabled === true, configured: entry.configured !== false, settings: plain(entry.settings) ?? {} });
			} catch (e) { this.unreadable.push({ raw: item, ...identify(item), reason: e instanceof Error ? e.message : String(e) }); }
		}
	}

	/** Write the list back; entries this version cannot read are written unchanged. */
	private save() {
		this.o.storage.setItem(this.key, JSON.stringify([
			...this.installed.map((e) => ({ package: e.package, enabled: e.enabled, serverEnabled: this.wanted[e.package.manifest.id], localResume: e.localResume, settings: e.settings, configured: e.configured })),
			...this.unreadable.map((u) => u.raw),
		]));
		this.o.updated?.();
	}

	find(id: string): StoredExtension {
		const e = this.installed.find((x) => x.package.manifest.id === id);
		if (!e) throw new LocalizedError(t("확장을 찾을 수 없습니다"));
		return e;
	}

	/** The packages the server shares between its devices, in the same stable order the open host uses. */
	packages(): unknown[] | undefined {
		// like the open host: a server this device never kept a list for has nothing worth uploading
		if (this.o.storage.getItem(this.key) === null && !this.installed.length) return undefined;
		return this.installed.map((e) => clone(e.package)).sort((a, b) => (a.manifest.id < b.manifest.id ? -1 : 1));
	}
	/** True while a package with a settings schema still waits for its first explicit save. */
	configRequired(id: string): boolean {
		const e = this.find(id);
		return !!e.package.manifest.settings && !e.configured;
	}
	/** Reason the extension cannot be switched on because of its settings schema, or "". */
	settingsProblem(id: string): string {
		const e = this.find(id);
		const fields = e.package.manifest.settings;
		if (!fields) return "";
		const { ok, errors } = resolveSettings(fields, e.settings);
		return ok ? "" : t("필수 설정을 확인하세요 — {detail}", { detail: describeSettingErrors(fields, errors) });
	}
	/** On/off choices (true = on), or undefined while none was ever made. */
	states(): Record<string, boolean> | undefined {
		const out: Record<string, boolean> = {};
		for (const e of this.installed) { const id = e.package.manifest.id; if (Object.hasOwn(this.wanted, id)) out[id] = this.wanted[id]!; }
		return Object.keys(out).length ? out : undefined;
	}
	private choose(id: string, on: boolean) {
		if (this.wanted[id] === on) return;
		this.find(id).localResume = undefined;
		this.wanted[id] = on;
		this.o.changed("extensionStates");
	}

	serverEnabled(id: string): boolean {
		const e = this.find(id);
		return this.wanted[id] ?? (!!e.localResume || e.enabled);
	}
	devicePaused(id: string): boolean {
		return devicePaused(this.o.storage, this.serverId, id);
	}
	setDevicePaused(id: string, paused: boolean) {
		const entry = this.find(id);
		const on = this.serverEnabled(id);
		setDevicePaused(this.o.storage, this.serverId, id, paused);
		if (on && !Object.hasOwn(this.wanted, id)) entry.localResume = true;
		entry.enabled = on && !paused;
		this.save();
	}

	canResume(next: ExtensionPackage): boolean {
		const old = this.installed.find((e) => e.package.manifest.id === next.manifest.id);
		if (!old || !old.enabled || this.devicePaused(next.manifest.id)) return false;
		return next.manifest.permissions.every((p) => old.package.manifest.permissions.includes(p));
	}

	/** Add or replace a package. A replacement loses its on-switch unless `keepState` is set (for an update that will resume). */
	install(input: unknown, opts?: { keepState?: boolean }): string {
		const pkg = parsePackage(input);
		const id = pkg.manifest.id;
		const old = this.installed.find((e) => e.package.manifest.id === id);
		if (old) {
			const was = old.enabled, before = old.package;
			old.package = pkg; old.enabled = false;
			if (was && !opts?.keepState && !this.devicePaused(id)) this.choose(id, false);
			if (was && !opts?.keepState) this.revokeRules(before);
		} else {
			if (this.installed.length + this.unreadable.length >= MAX_ENTRIES) throw new LocalizedError(t("확장은 최대 50개까지 설치할 수 있습니다"));
			const remote = pkg.manifest.settingsScope !== "local" ? plain(this.remote[id]) : undefined;
			const fields = pkg.manifest.settings;
			this.installed.push({ package: pkg, enabled: false, configured: !fields || remote !== undefined, settings: remote ? clone(remote) : {} });
		}
		this.save();
		this.o.changed("extensions");
		return id;
	}

	/** Remember that the extension should start the next time this server is opened (or stay off). */
	setEnabled(id: string, on: boolean) {
		const e = this.find(id);
		e.enabled = on && !this.devicePaused(id);
		this.choose(id, on);
		this.save();
		if (!on) this.revokeRules(e.package);
	}

	/** The server keeps sending an extension's notifications until told to stop. Offline, that is remembered and sent later. */
	private revokeRules(pkg: ExtensionPackage) {
		if (!pkg.manifest.permissions.includes("system-notifications")) return;
		const api = this.o.api();
		// in a promise: storage that is full must not fail the switch itself
		if (api) void Promise.resolve().then(() => notificationRules.revoke(api, pkg.manifest.id)).catch(() => {});
	}

	/** Remove the package; `keepSettings` false also deletes its settings on THIS server. */
	async remove(id: string, opts: { keepSettings: boolean }) {
		const gone = this.find(id);
		this.installed = this.installed.filter((e) => e.package.manifest.id !== id);
		this.save();
		this.revokeRules(gone.package);
		this.o.changed("extensions");
		if (Object.hasOwn(this.wanted, id)) { delete this.wanted[id]; this.o.changed("extensionStates"); }
		if (opts.keepSettings === false) await this.deleteRemote(id);
	}
	async removeUnreadable(index: number, opts: { keepSettings: boolean }) {
		const item = this.unreadable[index];
		if (!item) throw new LocalizedError(t("확장을 찾을 수 없습니다"));
		this.unreadable = this.unreadable.filter((_, i) => i !== index);
		this.save();
		this.o.changed("extensions");
		if (opts.keepSettings === false && item.id && !this.installed.some((e) => e.package.manifest.id === item.id)) await this.deleteRemote(item.id);
	}

	/**
	 * Send the settings to this server and keep them here once it took them. When the server cannot be reached nothing
	 * changes: a copy kept only here would later be replaced by the server's, and the user would lose it unnoticed.
	 */
	async setSettings(id: string, input: Record<string, unknown>) {
		const e = this.find(id);
		let next = clone(input);
		if (JSON.stringify(next).length > 16000) throw new LocalizedError(t("설정은 최대 16KB입니다"));
		const fields = e.package.manifest.settings;
		if (fields) {
			const { values, errors, ok } = resolveSettings(fields, next);
			if (!ok) throw new LocalizedError(t("설정이 올바르지 않습니다 — {detail}", { detail: describeSettingErrors(fields, errors) }));
			next = keepUnowned(fields, e.settings, { ...values });
		}
		if (!this.keepsSettingsLocal(id, e.package)) {
			const api = this.o.api();
			if (!api) throw new LocalizedError(t("서버에 연결되어 있지 않습니다."));
			const at = this.clock.next(id);
			const { shared } = splitSettings(next, fields);
			const res = await within(PUT_MS, (signal) => api.saveExtensionSettings(id, clone(shared), at, undefined, signal, writableKeys(fields)));
			this.remote[id] = clone(res?.value ?? shared);
			this.pending.confirm(id, res?.updatedAt ?? at);
		}
		e.settings = next; e.configured = true;
		this.save();
	}

	/** Read what the server holds for each extension's settings (after which a newly listed package starts from them). */
	async loadRemoteSettings() {
		const api = this.o.api();
		if (!api) return;
		try {
			const res = await within(FETCH_MS, (signal) => api.extensionSettings(signal));
			if (!res || typeof res.settings !== "object" || !res.settings || Array.isArray(res.settings)) return;
			this.remote = {};
			let changed = false;
			for (const e of this.installed) {
				const id = e.package.manifest.id;
				const stored = res.settings[id];
				if (!stored || typeof stored.value !== "object" || !stored.value) continue;
				this.remote[id] = clone(stored.value);
				if (this.keepsSettingsLocal(id, e.package)) continue;
				const pending = this.pending.get(id);
				if (pending?.dirty && pending.at > stored.updatedAt) continue; // ours is newer and still on its way
				this.pending.confirm(id, stored.updatedAt);
				const { next, carried } = adoptServerValue(e.package.manifest.settings, clone(stored.value), e.settings);
				if (carried) void this.pushSettings(id);
				if (JSON.stringify(next) === JSON.stringify(e.settings)) continue;
				e.settings = next; e.configured = true; changed = true;
			}
			if (changed) this.save();
		} catch { /* unreachable: the stored copy stays */ }
	}

	private async deleteRemote(id: string) {
		delete this.remote[id];
		this.pending.forget(id);
		const api = this.o.api();
		if (!api || this.keepsSettingsLocal(id)) return;
		await within(PUT_MS, (signal) => api.deleteExtension(id, signal)).catch(() => {});
	}

	/** Take the server's list: new packages arrive switched off, changed ones lose their on-switch, removed ones go. */
	applyPackages(value: unknown) {
		if (!Array.isArray(value) || value.length > MAX_ENTRIES) return;
		const wanted = new Map<string, ExtensionPackage>();
		for (const item of value) { try { const pkg = parsePackage(item); wanted.set(pkg.manifest.id, pkg); } catch { /* a package this version cannot read stays out */ } }
		for (const e of this.installed) {
			const id = e.package.manifest.id;
			if (!wanted.has(id)) {
				delete this.wanted[id];
				revokeApproval(id, { serverId: this.o.serverId, storage: this.o.storage });
			}
		}
		this.installed = this.installed.filter((e) => wanted.has(e.package.manifest.id));
		for (const [id, pkg] of wanted) {
			const old = this.installed.find((e) => e.package.manifest.id === id);
			if (old && canonical(old.package) === canonical(pkg)) continue;
			if (old) { old.package = pkg; old.enabled = false; continue; }
			if (this.installed.length + this.unreadable.length >= MAX_ENTRIES) continue;
			this.installed.push({ package: pkg, enabled: this.wanted[id] === true && !this.devicePaused(id), configured: !pkg.manifest.settings, settings: {} });
		}
		this.save();
	}
	applyStates(value: unknown) {
		const states = plain(value);
		if (!states) return;
		this.wanted = {};
		for (const [id, on] of Object.entries(states)) if (typeof on === "boolean" && /^[a-z][a-z0-9.-]*$/.test(id)) this.wanted[id] = on;
		for (const e of this.installed) { const id = e.package.manifest.id; if (Object.hasOwn(this.wanted, id)) { e.localResume = undefined; e.enabled = this.wanted[id]! && !this.devicePaused(id); } }
		this.save();
	}
}
