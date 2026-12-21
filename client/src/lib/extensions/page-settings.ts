import { SvelteMap } from "svelte/reactivity";
import type { Api } from "../api";
import type { StoredExtensionSettings } from "./settings-store";

/** One pane's server settings. Replacing the target (including reconnects) leaves in-flight replies on the old instance. */
export class PageSettings {
	private rows = new SvelteMap<string, StoredExtensionSettings>();
	private revision = 0;
	private removed = new Map<string, number>();

	constructor(readonly server: string | null, readonly api: Pick<Api, "extensionSettings" | "saveExtensionSettings"> | null) {}

	get(id: string) { return this.rows.get(id); }

	async load() {
		if (!this.api) return;
		const revision = ++this.revision;
		const before = new Map(this.rows);
		const { settings } = await this.api.extensionSettings();
		if (revision !== this.revision) return;
		for (const id of new Set([...this.rows.keys(), ...Object.keys(settings)])) {
			const current = this.get(id), next = settings[id];
			// Preserve writes accepted during this GET, without losing changes to unrelated extensions.
			if (current && current !== before.get(id) && (!next || current.updatedAt >= next.updatedAt)) continue;
			if (next) this.rows.set(id, next);
			else {
				this.removed.set(id, revision);
				this.rows.delete(id);
			}
		}
	}

	async save(id: string, settings: Record<string, unknown>, keys: readonly string[]) {
		if (!this.api) return false;
		const started = this.revision;
		const saved = await this.api.saveExtensionSettings(id, settings, undefined, undefined, undefined, keys);
		// A newer snapshot can also have removed the row: it no longer has a timestamp to compare.
		if ((this.removed.get(id) ?? 0) <= started && saved.updatedAt >= (this.get(id)?.updatedAt ?? 0)) this.rows.set(id, saved);
		return saved.applied;
	}
}
