import { PORTABLE_KEYS, type PortableKey } from "@shared/portable-prefs";
import { untrack } from "svelte";
import { read, remove, write } from "./persist";
import { applyGroup, captureGroup, groupAdapter, parseSharing, type PortableHost, type Sharing } from "./portable-prefs";
import { ServerSettingsSync, type SyncApi } from "./server-settings";

const CHOICE = "pipaya.preference-sharing";
const META = "pipaya.preference-sync";
const BACKUP = "pipaya.before-sharing";
type Target = { id: string; baseUrl: string };

/** Separate from the open server. Consent is local, pinned to both saved id and address, never part of a transfer. */
export class PortableLink {
	choice = $state<Sharing | null>(parseSharing(read(CHOICE, null)));
	private backup = $state<Partial<Record<PortableKey, unknown>>>(read(BACKUP, {}) ?? {});
	private api?: SyncApi;
	private sync?: ServerSettingsSync;
	private stopWatch?: () => void;
	private groups = new Map<PortableKey, ReturnType<typeof groupAdapter>>();

	constructor(private host: PortableHost, private origin: () => string) {}

	get canRestore() { return PORTABLE_KEYS.some((k) => this.backup[k] !== undefined); }

	select(target?: Target) {
		this.stop();
		remove(META);
		this.choice = target ? { id: target.id, baseUrl: target.baseUrl, keys: [] } : null;
		write(CHOICE, this.choice);
	}

	toggle(key: PortableKey, on: boolean) {
		const choice = this.choice;
		if (!choice || choice.keys.includes(key) === on) return;
		this.stop();
		const meta = read<Record<string, unknown>>(META, {}) ?? {};
		delete meta[key];
		write(META, meta);
		if (on) {
			this.backup[key] = captureGroup(this.host, key);
			write(BACKUP, this.backup);
		}
		choice.keys = on ? [...choice.keys, key] : choice.keys.filter((k) => k !== key);
		write(CHOICE, choice);
	}

	restore() {
		this.select();
		for (const key of PORTABLE_KEYS) if (this.backup[key]) applyGroup(this.host, key, this.backup[key]);
		this.backup = {};
		remove(BACKUP);
	}

	stop() {
		this.stopWatch?.();
		this.stopWatch = undefined;
		this.sync?.dispose();
		this.sync = undefined;
		this.api = undefined;
		this.groups.clear();
	}

	connect(target?: Target, api?: SyncApi) {
		const choice = this.choice;
		if (!choice) return;
		if (!target || target.id !== choice.id || target.baseUrl !== choice.baseUrl) return this.select();
		if (!api || !choice.keys.length) return this.stop();
		if (api === this.api) return;
		this.stop();
		this.api = api;
		for (const key of choice.keys) this.groups.set(key, groupAdapter(this.host, key));
		const sync = new ServerSettingsSync({
			api, origin: this.origin(), storage: localStorage, storageKey: META, adapters: Object.fromEntries(this.groups),
		});
		this.sync = sync;
		this.stopWatch = $effect.root(() => {
			$effect(() => {
				for (const [key, group] of this.groups) if (group.edited()) untrack(() => sync.changed(key));
			});
		});
		void sync.pull().catch(() => {});
	}

	ready(api: SyncApi) {
		if (this.api === api) void this.sync?.pull().catch(() => {});
	}

	event(api: SyncApi, data: { key?: unknown; updatedAt?: unknown; origin?: unknown }) {
		if (this.api === api) void this.sync?.onEvent(data).catch(() => {});
	}
}
