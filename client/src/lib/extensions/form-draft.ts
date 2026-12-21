import { SvelteMap } from "svelte/reactivity";

/** Server extensions may share a settings object, but each has its own page and fields. */
export const clientDraftKey = (server: string | null, id: string) => JSON.stringify([server, "client", id]);
export const serverDraftKey = (server: string | null, ext: { name: string; settingsId: string }) => JSON.stringify([server, "server", ext.name, ext.settingsId]);

interface Draft {
	fields?: Record<string, unknown>;
	json?: string;
}

/** Memory only: the draft may contain secrets. An absent draft follows the saved value, including live changes. */
export class ExtensionDrafts {
	private drafts = new SvelteMap<string, Draft>();

	get(key: string) { return this.drafts.get(key); }
	clear(key: string) { this.drafts.delete(key); }

	edit(key: string, change: Draft) {
		const next = { ...this.get(key), ...change };
		if (next.fields === undefined && next.json === undefined) this.clear(key);
		else this.drafts.set(key, next);
	}

	/** A reverted edit or a matching live update is no longer a draft. Keep independent JSON edits. */
	followSaved(key: string, form: Record<string, unknown>, saved: Record<string, unknown>) {
		if (this.get(key)?.fields && JSON.stringify(form) === JSON.stringify(saved)) this.edit(key, { fields: undefined });
	}

	/** A save may finish after leaving the page, editing again, or receiving its own live update. */
	onSaved(key: string) {
		const submitted = this.get(key);
		return () => {
			const current = this.get(key);
			if (!current || !submitted) return;
			this.edit(key, {
				fields: current.fields === submitted.fields ? undefined : current.fields,
				json: current.json === submitted.json ? undefined : current.json,
			});
		};
	}
}

export const extensionDrafts = new ExtensionDrafts();
