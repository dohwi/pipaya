import { isAcpProvider } from "./agent-family";
import { cliValue, isAutoModelId } from "./acp-auto";
import { clampThinkingLevel } from "./thinking";
import type { AcpProfile, DefaultModelSelection, ModelInfo, ProviderInfo, ServiceTier, ThinkingLevel } from "./types";

export type LaunchRef = { provider: string; profile?: string };
/** Device-local choices, scoped to the saved server. Never store profile names or credentials. */
export type LaunchDefault = "server" | "recent" | LaunchRef;
export interface LaunchPrefs {
	default: LaunchDefault;
	recent?: LaunchRef;
}
export const DEFAULT_LAUNCH_PREFS: LaunchPrefs = { default: "server" };

export type LaunchProfile = Pick<AcpProfile, "id" | "agentName" | "provider" | "enabled" | "spent"> & {
	/** The account's name (its email once signed in). The server sends the public label instead to paired devices and extensions. */
	label?: string;
	// Optional wire fields for older servers.
	publicLabel?: string;
	defaultModel?: { id: string; name: string };
	setup: Pick<AcpProfile["setup"], "installed" | "loggedIn" | "fault" | "pending">;
};
export interface LaunchChoice {
	ref: LaunchRef;
	label: string;
	cli: boolean;
	group: { id: string; label: string };
}

export const launchKey = (ref: LaunchRef) => JSON.stringify([ref.provider, ref.profile ?? null]);
const same = (a: LaunchRef, b: LaunchRef) => a.provider === b.provider && a.profile === b.profile;
export const preferredLaunch = (prefs: LaunchPrefs): LaunchRef | undefined =>
	prefs.default === "recent" ? prefs.recent : prefs.default === "server" ? undefined : prefs.default;
const cliModel = (m: ModelInfo) => m.api === "acp" || isAcpProvider(m.provider);

/** Only the endpoint identity belongs in a launch menu, recent connection or pin. */
export const launchConnection = (ref: { provider: string; model: string }): LaunchRef =>
	isAcpProvider(ref.provider) ? { provider: ref.provider, profile: ref.model.split("/", 1)[0]! } : { provider: ref.provider };
/** `launchConnection`, or nothing for "any account" (`*` then `/<model>`), which names no account to launch on or remember. */
export const launchConnectionOf = (ref: { provider: string; model: string }): LaunchRef | undefined =>
	isAcpProvider(ref.provider) && isAutoModelId(ref.model) ? undefined : launchConnection(ref);

function readRef(value: unknown): LaunchRef | undefined {
	if (!value || typeof value !== "object") return;
	const { provider, profile, model } = value as Partial<LaunchRef> & {model?: unknown};
	if (typeof provider !== "string" || !provider) return;
	// .198 stored a provider/model pair. Keep the endpoint pin, not a stale catalog item.
	if (model !== undefined) return typeof model === "string" && model ? launchConnectionOf({provider, model}) : undefined;
	if (isAcpProvider(provider)) return typeof profile === "string" && profile ? {provider, profile} : undefined;
	return {provider};
}
export function readLaunchPrefs(value: unknown): LaunchPrefs {
	if (!value || typeof value !== "object") return DEFAULT_LAUNCH_PREFS;
	const raw = value as Partial<LaunchPrefs>;
	const recent = readRef(raw.recent);
	return { default: raw.default === "recent" ? "recent" : readRef(raw.default) ?? "server", ...(recent ? { recent } : {}) };
}

/** Only the display name, id and launch status of a profile; never other account or login metadata. */
export const launchProfileOf = ({ id, label, publicLabel, provider, agentName, enabled, setup, models, spent }: AcpProfile): LaunchProfile => ({
	id, label: setup.pending ? undefined : label, publicLabel, provider, agentName, enabled,
	spent: setup.pending ? undefined : spent,
	defaultModel: setup.pending ? undefined : models?.defaultModel,
	setup: { installed: setup.installed, loggedIn: setup.loggedIn, ...(setup.pending ? { pending: true } : {}), ...(setup.fault ? { fault: setup.fault } : {}) },
});

/**
 * A server's catalog named the way the app shows it (see `accountNamedModels`), for screens that read a server directly
 * instead of through its link (settings of a server that is not the open one). No profile read when it has no CLI model;
 * a failed read leaves the names as the server sent them.
 */
export async function fetchNamedModels(api: { models(): Promise<ModelInfo[]>; acpProfiles(): Promise<{ profiles: AcpProfile[] }> }): Promise<ModelInfo[]> {
	const models = await api.models();
	if (!models.some(cliModel)) return models;
	const profiles = await api.acpProfiles().then((r) => r.profiles.map(launchProfileOf), () => []);
	return accountNamedModels(models, profiles);
}

/** What an agent CLI account is called everywhere in the app: its name (the signed-in email), never the internal id. */
export const accountName = (p: Pick<LaunchProfile, "id" | "label" | "publicLabel" | "agentName">): string => p.label?.trim() || p.publicLabel?.trim() || p.agentName;

/**
 * The catalog with agent CLI accounts named by their account: the account's own model is "<account>", each other
 * model just "<model>", and `account` holds the label for explicit account selection ("<CLI> - me@x.com"). Two accounts with
 * one name get " (2)", " (3)" in list order. Model ids stay as they are (they route the session).
 */
export function accountNamedModels(models: ModelInfo[], profiles: readonly LaunchProfile[]): ModelInfo[] {
	if (!profiles.length) return models;
	// Older servers also list models for accounts that have not finished their first sign-in.
	const pending = new Set(profiles.filter((p) => p.setup.pending).map((p) => `${p.provider}\0${p.id}`));
	if (pending.size) models = models.filter((m) => !pending.has(`${m.provider}\0${m.id.split("/", 1)[0]}`));
	const names = new Map<string, string>();
	const seen = new Map<string, number>();
	for (const p of profiles) {
		if (p.setup.pending) continue;
		const base = accountName(p);
		const key = `${p.provider}\0${base}`;
		const n = (seen.get(key) ?? 0) + 1;
		seen.set(key, n);
		names.set(`${p.provider}\0${p.id}`, n > 1 ? `${base} (${n})` : base);
	}
	const byAccount = new Map(profiles.map(p => [`${p.provider}\0${p.id}`, p]));
	const agents = new Map(profiles.map((p) => [p.provider, p.agentName]));
	// what the server put in front of a model's name: the account's name (the owner's catalog), its public name (a paired
	// device), or its id (older servers); whichever it is, it goes: model names do not include accounts
	const prefixes = new Map(profiles.map((p) => [`${p.provider}\0${p.id}`, [p.label, p.publicLabel, p.id].map((x) => x?.trim()).filter((x): x is string => !!x).map((x) => `${x} · `)]));
	return models.map((m) => {
		if (!cliModel(m)) return m;
		const cut = m.id.indexOf("/");
		const id = cut < 0 ? m.id : m.id.slice(0, cut);
		const name = names.get(`${m.provider}\0${id}`);
		if (!name) return m;
		const account = `${agents.get(m.provider)} - ${name}`;
		const profile = byAccount.get(`${m.provider}\0${id}`);
		if (cut < 0) return { ...m, name, account, accountName: name, cliDefaultModel: profile?.defaultModel };
		const prefix = prefixes.get(`${m.provider}\0${id}`)?.find((x) => m.name.startsWith(x));
		const own = (prefix ? m.name.slice(prefix.length) : m.name) || m.id.slice(cut + 1);
		return { ...m, name: own, account, accountName: name, accountSpent: profile?.spent };
	});
}

export function launchChoices(models: readonly ModelInfo[], providers: readonly Pick<ProviderInfo, "id" | "name">[], profiles: readonly LaunchProfile[]): LaunchChoice[] {
	const names = new Map(providers.map((p) => [p.id, p.name]));
	const accounts = new Map(profiles.map((p) => [launchKey({ provider: p.provider, profile: p.id }), p]));
	const groups = new Map<string, LaunchChoice[]>();
	for (const m of models) {
		if (!m.configured || m.available === false || m.imageGeneration) continue;
		const cli = cliModel(m);
		const ref = launchConnection({provider:m.provider, model:m.id});
		if (cli && m.id !== ref.profile) continue;
		if (!cli && groups.has(m.provider)) continue;
		const profile = cli ? accounts.get(launchKey(ref)) : undefined;
		if (cli && (!profile?.enabled || profile.setup.pending || !profile.setup.installed || profile.setup.loggedIn === false)) continue;
		const group = { id: m.provider, label: profile?.agentName || names.get(m.provider) || m.provider };
		const label = profile ? accountName(profile) : group.label;
		const choice = { ref, label, cli, group };
		const entries = groups.get(m.provider);
		if (entries) entries.push(choice);
		else groups.set(m.provider, [choice]);
	}
	const apiNames = [...groups.values()].filter(([c]) => c && !c.cli).map(([c]) => c!.label);
	return [...groups.values()].flatMap((entries) => {
		const first = entries[0];
		if (first && !first.cli) return apiNames.filter(name => name === first.label).length > 1 ? [{ ...first, label: `${first.ref.provider} · ${first.label}` }] : entries;
		// two accounts with one name: " (2)", " (3)" in list order, as the model picker names them (never the internal id)
		const seen = new Map<string, number>();
		const taken = new Set(entries.map((c) => c.label));
		return entries.map((c) => {
			const n = (seen.get(c.label) ?? 0) + 1;
			seen.set(c.label, n);
			if (n === 1) return c;
			let k = n, label = `${c.label} (${k})`;
			while (taken.has(label)) label = `${c.label} (${++k})`;
			taken.add(label);
			return { ...c, label };
		});
	});
}

/** The profile base includes its CLI-selected default. Variants never cross an account boundary. */
export function endpointModels(ref: LaunchRef, models: readonly ModelInfo[], { includeUnavailable = false } = {}): ModelInfo[] {
	return models.filter(m => m.configured && (includeUnavailable || m.available !== false) && !m.imageGeneration && same(ref, launchConnection({provider:m.provider, model:m.id})));
}

function automaticDefault(models: readonly ModelInfo[], selection: DefaultModelSelection | null) {
	return selection && isAutoModelId(selection.model)
		? models.find(m => m.provider === selection.provider && m.id === selection.model && m.configured && m.available !== false)
		: undefined;
}

/** On reconnect, a known selection can launch during a slow refresh. An account change, unlike
 * a reconnect, invalidates the cached CLI choices. Never make a known API wait for a CLI. */
export function needsLaunchProfiles(prefs: LaunchPrefs, choices: readonly LaunchChoice[], models: readonly ModelInfo[], serverDefault: DefaultModelSelection | null, invalidated = false): boolean {
	const preferred = preferredLaunch(prefs);
	const selected = preferred && choices.find(c => same(c.ref, preferred));
	if (selected) return selected.cli && invalidated;
	if (isAcpProvider(preferred?.provider)) return true;
	if (serverDefault && isAcpProvider(serverDefault.provider)) {
		if (invalidated) return true;
		const wanted = launchConnection(serverDefault);
		return !automaticDefault(models, serverDefault) && !choices.some(c => same(c.ref, wanted));
	}
	return !choices.length || (invalidated && choices[0]!.cli && !choices.some(c => c.ref.provider === serverDefault?.provider));
}

export function resolveLaunch(
	prefs: LaunchPrefs, choices: readonly LaunchChoice[], models: readonly ModelInfo[],
	serverDefault: DefaultModelSelection | null, explicit?: LaunchRef,
	defaults: readonly (LaunchRef & {model: string; thinkingLevel?: ThinkingLevel; serviceTier?: ServiceTier})[] = [],
): DefaultModelSelection | null {
	const preferred = explicit ?? preferredLaunch(prefs);
	const selected = preferred && choices.find(c => same(c.ref, preferred));
	// A click must not silently create a chat on a different endpoint if its account disappears.
	if (explicit && !selected) return null;
	// "any account" of a CLI (`*/<model>`): no endpoint of its own; the server puts the chat on an account that can run it
	const anyAccount = automaticDefault(models, serverDefault);
	if (anyAccount && !selected) return sameDefault({ provider: anyAccount.provider, model: anyAccount.id }, models, serverDefault);
	const serverEndpoint = serverDefault && launchConnection(serverDefault);
	const endpoint = selected ?? choices.find(c => serverEndpoint && same(c.ref, serverEndpoint)) ?? choices[0];
	if (!endpoint) return null;
	const eligible = endpointModels(endpoint.ref, models);
	// an "any account" default launched on one account of that CLI is that account's same model
	const globalId = anyAccount && endpoint.ref.profile ? `${endpoint.ref.profile}/${cliValue(anyAccount.id)}` : serverDefault?.model;
	const global = eligible.find(m => m.provider === serverDefault?.provider && m.id === globalId);
	const saved = defaults.find(d => same(d, endpoint.ref));
	const local = saved && eligible.find(m => m.id === saved.model);
	const fallback = eligible.find(m => m.id === endpoint.ref.profile) ?? eligible[0];
	const model = selected ? local ?? global ?? fallback : global ?? local ?? fallback;
	if (!model) return null;
	// The endpoint's own strength and speed apply only when its own default model is the one launched.
	const own = model === local && (selected || model !== global) ? saved : undefined;
	return sameDefault({provider:model.provider, model:model.id}, models, serverDefault, own, !own && model === global);
}

/** `isDefault`: `ref` is what the server default stands for (its "any account" model on one account), so its strength and speed apply. */
function sameDefault(ref: {provider: string; model: string}, models: readonly ModelInfo[], serverDefault: DefaultModelSelection | null, own?: {thinkingLevel?: ThinkingLevel; serviceTier?: ServiceTier}, isDefault = false): DefaultModelSelection {
	const model = models.find((m) => m.provider === ref.provider && m.id === ref.model);
	const saved = own ? { thinkingLevel: own.thinkingLevel, serviceTier: own.serviceTier } : serverDefault && (isDefault || (ref.provider === serverDefault.provider && ref.model === serverDefault.model)) ? serverDefault : null;
	const rawLevel = saved?.thinkingLevel ?? model?.defaultThinkingLevel;
	const thinkingLevel = rawLevel !== undefined ? clampThinkingLevel(rawLevel, model) : undefined;
	return {
		provider: ref.provider,
		model: ref.model,
		...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
		serviceTier: saved?.serviceTier !== undefined ? saved.serviceTier : model?.defaultServiceTier ?? null,
	};
}
