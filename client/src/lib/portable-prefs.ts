import { PORTABLE_FIELDS, PORTABLE_KEYS, portableProblem, type PortableKey } from "@shared/portable-prefs";
import { getLangPref, setLangPref } from "./i18n";
import { ACTIONS, fixedActionFor } from "./keys";
import type { FullPreferenceValues, Preferences } from "./prefs.svelte";
import type { SyncAdapter } from "./server-settings";

export type PortableHost = Pick<Preferences, "captureFull" | "applyFull" | "changedBindings" | "resetBindings" | "mergeBindings">;
export interface Sharing { id: string; baseUrl: string; keys: PortableKey[] }

export function parseSharing(v: unknown): Sharing | null {
	if (!v || typeof v !== "object") return null;
	const { id, baseUrl, keys } = v as Partial<Sharing>;
	if (!id || typeof id !== "string" || !baseUrl || typeof baseUrl !== "string" || !Array.isArray(keys)) return null;
	return { id, baseUrl, keys: PORTABLE_KEYS.filter((k) => keys.includes(k)) };
}

export function captureGroup(host: PortableHost, key: PortableKey) {
	const values = { ...host.captureFull(), bindings: host.changedBindings(), language: getLangPref() };
	const group = Object.fromEntries(PORTABLE_FIELDS[key].map((field) => [field, values[field]]));
	return portableProblem(key, group) ? undefined : group;
}

export function applyGroup(host: PortableHost, key: PortableKey, value: unknown) {
	if (portableProblem(key, value)) return;
	const { bindings, language, ...prefs } = value as FullPreferenceValues & { bindings?: Record<string, string>; language?: string };
	if (bindings) {
		// Only overrides travel. Missing overrides reset to this version's defaults; Mod stays platform-neutral.
		const safe: Record<string, string> = {};
		const taken = new Set<string>();
		for (const action of ACTIONS) {
			const combo = bindings[action.id];
			if (action.fixed || combo === undefined || fixedActionFor(combo) || (combo && taken.has(combo))) continue;
			safe[action.id] = combo;
			taken.add(combo);
		}
		host.resetBindings();
		host.mergeBindings(safe);
	}
	host.applyFull(prefs);
	if (language && language !== getLangPref()) setLangPref(language);
}

/** Record the normalized local result synchronously, before the reactive watcher runs. */
export function groupAdapter(host: PortableHost, key: PortableKey): SyncAdapter & { edited(): boolean } {
	const read = () => captureGroup(host, key);
	let seen = JSON.stringify(read());
	return {
		read,
		deferPush: () => true,
		apply(value) {
			applyGroup(host, key, value);
			seen = JSON.stringify(read());
		},
		edited() {
			const next = JSON.stringify(read());
			if (seen === next) return false;
			seen = next;
			return next !== undefined;
		},
	};
}
