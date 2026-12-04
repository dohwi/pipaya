import { isAcpProvider } from "./agent-family";
import type { AcpProfile, DefaultModelSelection, ModelInfo, ProviderInfo } from "./types";

export type LaunchRef = { provider: string; profile?: string };
/** Device-local choices, scoped to the saved server. Never store profile names or credentials. */
export type LaunchDefault = "server" | "recent" | LaunchRef;
export interface LaunchPrefs {
	default: LaunchDefault;
	recent?: LaunchRef;
}
export const DEFAULT_LAUNCH_PREFS: LaunchPrefs = { default: "server" };

export type LaunchProfile = Pick<AcpProfile, "id" | "agentName" | "provider" | "enabled"> & {
	// Optional wire fields for canary servers; never fall back to the private profile label.
	publicLabel?: string;
	setup: Pick<AcpProfile["setup"], "installed" | "loggedIn">;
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

function readRef(value: unknown): LaunchRef | undefined {
	if (!value || typeof value !== "object") return;
	const { provider, profile, model } = value as Partial<LaunchRef> & {model?: unknown};
	if (typeof provider !== "string" || !provider) return;
	// .198 stored a provider/model pair. Keep the endpoint pin, not a stale catalog item.
	if (model !== undefined) return typeof model === "string" && model ? launchConnection({provider, model}) : undefined;
	if (isAcpProvider(provider)) return typeof profile === "string" && profile ? {provider, profile} : undefined;
	return {provider};
}
export function readLaunchPrefs(value: unknown): LaunchPrefs {
	if (!value || typeof value !== "object") return DEFAULT_LAUNCH_PREFS;
	const raw = value as Partial<LaunchPrefs>;
	const recent = readRef(raw.recent);
	return { default: raw.default === "recent" ? "recent" : readRef(raw.default) ?? "server", ...(recent ? { recent } : {}) };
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
		if (cli && (!profile?.enabled || !profile.setup.installed || profile.setup.loggedIn === false)) continue;
		const group = { id: m.provider, label: profile?.agentName || names.get(m.provider) || m.provider };
		const label = profile ? profile.publicLabel?.trim() || profile.id : group.label;
		const choice = { ref, label, cli, group };
		const entries = groups.get(m.provider);
		if (entries) entries.push(choice);
		else groups.set(m.provider, [choice]);
	}
	const apiNames = [...groups.values()].filter(([c]) => c && !c.cli).map(([c]) => c!.label);
	return [...groups.values()].flatMap((entries) => {
		const first = entries[0];
		if (first && !first.cli) return apiNames.filter(name => name === first.label).length > 1 ? [{ ...first, label: `${first.ref.provider} · ${first.label}` }] : entries;
		const count = new Map<string, number>();
		for (const c of entries) count.set(c.label, (count.get(c.label) ?? 0) + 1);
		// Put the id first so similarly named profiles still differ if a narrow menu truncates the name.
		const named = entries.map((c) => c.cli && (count.get(c.label) ?? 0) > 1 ? { ...c, label: `${c.ref.profile} · ${c.label}` } : c);
		// A custom label may itself equal a decorated label; in that case expose the id on all profiles in this group.
		return named.length === new Set(named.map((c) => c.label)).size ? named : entries.map((c) => c.cli ? { ...c, label: `${c.ref.profile} · ${c.label}` } : c);
	});
}

/** The profile base includes its CLI-selected default. Variants never cross an account boundary. */
export function endpointModels(ref: LaunchRef, models: readonly ModelInfo[]): ModelInfo[] {
	return models.filter(m => m.configured && m.available !== false && !m.imageGeneration && same(ref, launchConnection({provider:m.provider, model:m.id})));
}

export function resolveLaunch(
	prefs: LaunchPrefs, choices: readonly LaunchChoice[], models: readonly ModelInfo[],
	serverDefault: DefaultModelSelection | null, explicit?: LaunchRef,
	defaults: readonly (LaunchRef & {model: string})[] = [],
): DefaultModelSelection | null {
	const preferred = explicit ?? preferredLaunch(prefs);
	const selected = preferred && choices.find(c => same(c.ref, preferred));
	// A click must not silently create a chat on a different endpoint if its account disappears.
	if (explicit && !selected) return null;
	const serverEndpoint = serverDefault && launchConnection(serverDefault);
	const endpoint = selected ?? choices.find(c => serverEndpoint && same(c.ref, serverEndpoint)) ?? choices[0];
	if (!endpoint) return null;
	const eligible = endpointModels(endpoint.ref, models);
	const global = eligible.find(m => m.provider === serverDefault?.provider && m.id === serverDefault.model);
	const saved = defaults.find(d => same(d, endpoint.ref));
	const local = saved && eligible.find(m => m.id === saved.model);
	const fallback = eligible.find(m => m.id === endpoint.ref.profile) ?? eligible[0];
	const model = selected ? local ?? global ?? fallback : global ?? local ?? fallback;
	return model ? sameDefault({provider:model.provider, model:model.id}, models, serverDefault) : null;
}

function sameDefault(ref: {provider: string; model: string}, models: readonly ModelInfo[], serverDefault: DefaultModelSelection | null): DefaultModelSelection {
	const model = models.find((m) => m.provider === ref.provider && m.id === ref.model);
	const saved = serverDefault && ref.provider === serverDefault.provider && ref.model === serverDefault.model ? serverDefault : null;
	const thinkingLevel = saved?.thinkingLevel ?? model?.defaultThinkingLevel;
	return {
		provider: ref.provider,
		model: ref.model,
		...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
		serviceTier: saved?.serviceTier !== undefined ? saved.serviceTier : model?.defaultServiceTier ?? null,
	};
}
