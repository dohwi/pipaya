/**
 * Device preferences an agent may change (see server/src/device-prefs.ts): what this device reports, and how it applies a
 * change with the same setters the Settings screen uses. Free of runes so tests can import it; the live link to the
 * servers is in device-prefs.svelte.ts.
 */
import { DEVICE_PREF_SPECS, devicePrefChangeProblem, type DevicePrefChange, type DevicePrefKey } from "@shared/device-prefs";
import { getLangPref, languages, setLangPref, translate } from "./i18n";
import { ACTIONS, DEFAULT_BINDINGS, isActionId, type ActionId } from "./keys";
import type { FullPreferenceValues } from "./prefs.svelte";
import { readLaunchPrefs, type LaunchDefault } from "./session-launch";
import type { FooterPrefs } from "./footer-prefs";
import type { TerminalPrefs } from "./terminal-prefs";

/** The part of `Preferences` applying needs (the Settings screen's own setters). */
export interface PrefsLike {
	bindings: Record<ActionId, string>;
	terminal: TerminalPrefs;
	footer: FooterPrefs;
	captureFull(): FullPreferenceValues;
	applyFull(p: FullPreferenceValues): void;
	setBinding(id: ActionId, combo: string): ActionId | null;
}

export interface DevicePrefsHost {
	prefs: PrefsLike;
	launchDefault(serverId: string): LaunchDefault;
	setLaunchDefault(serverId: string, value: LaunchDefault): void;
}

export interface DevicePrefsReport {
	values: Record<string, unknown>;
	keybindings: { id: string; combo: string; default: string; fixed?: boolean; label?: string; group?: string }[];
	languages: string[];
	app?: string;
}

/** What this device has now, as the server and the agent read it. Labels are in English: an agent reads them. */
export function buildReport(host: DevicePrefsHost, serverId: string, app?: string): DevicePrefsReport {
	const full = host.prefs.captureFull();
	const values: Record<string, unknown> = { ...full, language: getLangPref(), launchDefault: host.launchDefault(serverId) };
	return {
		values: Object.fromEntries(Object.entries(values).filter(([k]) => k in DEVICE_PREF_SPECS)),
		keybindings: ACTIONS.map((a) => ({
			id: a.id,
			combo: a.id === "steer" && full.sendKey === "mod-enter" ? "Mod+Enter" : host.prefs.bindings[a.id] ?? "",
			default: a.default,
			...(a.fixed ? { fixed: true } : {}),
			label: translate("en", a.label),
			group: a.group,
		})),
		languages: ["system", ...languages().map((l) => l.tag)],
		...(app ? { app } : {}),
	};
}

export interface ApplyResult {
	applied: string[];
	skipped: { key: string; reason: string }[];
}

/**
 * Apply a change from an agent. Checked again here (the server checked it too) because this device decides what it
 * takes; a value or shortcut this version does not know is skipped with the reason rather than failing the rest.
 */
export function applyDevicePrefChange(host: DevicePrefsHost, serverId: string, change: DevicePrefChange): ApplyResult {
	const out: ApplyResult = { applied: [], skipped: [] };
	const prefs = host.prefs;
	for (const [key, value] of Object.entries(change.values ?? {})) {
		if (!(key in DEVICE_PREF_SPECS)) { out.skipped.push({ key, reason: "this app version does not know it" }); continue; }
		const problem = devicePrefChangeProblem({ values: { [key]: value } });
		if (problem) { out.skipped.push({ key, reason: problem }); continue; }
		const k = key as DevicePrefKey;
		if (k === "language") {
			const tag = value as string;
			if (tag !== "system" && !languages().some((l) => l.tag === tag)) { out.skipped.push({ key, reason: `no language "${tag}" on this device` }); continue; }
			setLangPref(tag);
		} else if (k === "launchDefault") {
			const next = value === "server" || value === "recent" ? value : readLaunchPrefs({ default: value }).default;
			if (next === "server" && value !== "server") { out.skipped.push({ key, reason: "not a valid connection" }); continue; }
			host.setLaunchDefault(serverId, next);
		} else if (k === "terminal") {
			prefs.applyFull({ terminal: { ...prefs.terminal, ...(value as Partial<TerminalPrefs>) } });
		} else if (k === "footer") {
			prefs.applyFull({ footer: { ...prefs.footer, ...(value as Partial<FooterPrefs>) } });
		} else {
			prefs.applyFull({ [k]: value } as FullPreferenceValues);
		}
		out.applied.push(key);
	}
	const binds = Object.entries(change.keybindings ?? {});
	if (binds.length) {
		for (const [id, combo] of binds) {
			if (!isActionId(id)) { out.skipped.push({ key: `keybindings.${id}`, reason: "this app version has no such action" }); continue; }
			if (ACTIONS.find((a) => a.id === id)?.fixed) { out.skipped.push({ key: `keybindings.${id}`, reason: "fixed shortcut" }); continue; }
			const want = combo === null ? DEFAULT_BINDINGS[id as ActionId] : combo;
			const taken = prefs.setBinding(id as ActionId, want);
			if (want && prefs.bindings[id as ActionId] !== want) { out.skipped.push({ key: `keybindings.${id}`, reason: `${want} belongs to a fixed shortcut` }); continue; }
			out.applied.push(`keybindings.${id}${taken ? ` (taken from ${taken})` : ""}`);
		}
	}
	return out;
}

