import { isAcpProvider } from "./agent-family";
import type { AcpProfile, DefaultModelSelection, ModelInfo, ProviderInfo } from "./types";

export type LaunchRef = { provider: string; model: string };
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
	accountAlias?: string;
	setup: Pick<AcpProfile["setup"], "installed" | "loggedIn">;
};
export interface LaunchChoice {
	ref: LaunchRef;
	label: string;
	cli: boolean;
	group: { id: string; label: string };
}

export const launchKey = (ref: LaunchRef) => JSON.stringify([ref.provider, ref.model]);
const same = (a: LaunchRef, b: LaunchRef) => a.provider === b.provider && a.model === b.model;
export const preferredLaunch = (prefs: LaunchPrefs): LaunchRef | undefined =>
	prefs.default === "recent" ? prefs.recent : prefs.default === "server" ? undefined : prefs.default;
const cliModel = (m: ModelInfo) => m.api === "acp" || isAcpProvider(m.provider);

/** A CLI's model variants all launch the same account. Quick launch offers that profile once. */
export const launchConnection = (ref: LaunchRef): LaunchRef => ({
	provider: ref.provider,
	model: isAcpProvider(ref.provider) ? ref.model.split("/", 1)[0]! : ref.model,
});

function readRef(value: unknown): LaunchRef | undefined {
	if (!value || typeof value !== "object") return;
	const { provider, model } = value as Partial<LaunchRef>;
	if (typeof provider === "string" && provider && typeof model === "string" && model) return { provider, model };
}
export function readLaunchPrefs(value: unknown): LaunchPrefs {
	if (!value || typeof value !== "object") return DEFAULT_LAUNCH_PREFS;
	const raw = value as Partial<LaunchPrefs>;
	const recent = readRef(raw.recent);
	return { default: raw.default === "recent" ? "recent" : readRef(raw.default) ?? "server", ...(recent ? { recent } : {}) };
}

export function launchChoices(models: readonly ModelInfo[], providers: readonly Pick<ProviderInfo, "id" | "name">[], profiles: readonly LaunchProfile[]): LaunchChoice[] {
	const names = new Map(providers.map((p) => [p.id, p.name]));
	const accounts = new Map(profiles.map((p) => [launchKey({ provider: p.provider, model: p.id }), p]));
	const groups = new Map<string, LaunchChoice[]>();
	for (const m of models) {
		if (!m.configured || m.available === false || m.imageGeneration) continue;
		const cli = cliModel(m);
		const ref = { provider: m.provider, model: m.id };
		const profile = cli ? accounts.get(launchKey(ref)) : undefined;
		if (cli && (!profile?.enabled || !profile.setup.installed || profile.setup.loggedIn === false)) continue;
		const group = { id: m.provider, label: profile?.agentName || names.get(m.provider) || m.provider };
		const label = profile ? profile.accountAlias?.trim() || profile.publicLabel?.trim() || profile.id : m.name || m.id;
		const choice = { ref, label, cli, group };
		const entries = groups.get(m.provider);
		if (entries) entries.push(choice);
		else groups.set(m.provider, [choice]);
	}
	return [...groups.values()].flatMap((entries) => {
		const count = new Map<string, number>();
		for (const c of entries) count.set(c.label, (count.get(c.label) ?? 0) + 1);
		// Put the id first so similarly named profiles still differ if a narrow menu truncates the name.
		const named = entries.map((c) => c.cli && (count.get(c.label) ?? 0) > 1 ? { ...c, label: `${c.ref.model} · ${c.label}` } : c);
		// A custom label may itself equal a decorated label; in that case expose the id on all profiles in this group.
		return named.length === new Set(named.map((c) => c.label)).size ? named : entries.map((c) => c.cli ? { ...c, label: `${c.ref.model} · ${c.label}` } : c);
	});
}

/** Discard an unusable target for this launch, not from preferences: reconnecting can make it usable again. */
export function resolveLaunch(
	prefs: LaunchPrefs,
	choices: readonly LaunchChoice[],
	models: readonly ModelInfo[],
	serverDefault: DefaultModelSelection | null,
	explicit?: LaunchRef,
): DefaultModelSelection | null {
	const preferred = explicit ?? preferredLaunch(prefs);
	const chosen = preferred && choices.find((c) => same(c.ref, preferred));
	if (chosen) return sameDefault(chosen.ref, models, serverDefault);
	// A server default can specify a CLI model variant, even though the quick menu only offers its base profile.
	if (serverDefault && choices.some((c) => same(c.ref, launchConnection(serverDefault))) &&
		models.some((m) => m.provider === serverDefault.provider && m.id === serverDefault.model && m.configured && m.available !== false && !m.imageGeneration)) {
		return sameDefault(serverDefault, models, serverDefault);
	}
	return choices[0] ? sameDefault(choices[0].ref, models, serverDefault) : null;
}

function sameDefault(ref: LaunchRef, models: readonly ModelInfo[], serverDefault: DefaultModelSelection | null): DefaultModelSelection {
	const model = models.find((m) => m.provider === ref.provider && m.id === ref.model);
	const saved = serverDefault && same(ref, serverDefault) ? serverDefault : null;
	const thinkingLevel = saved?.thinkingLevel ?? model?.defaultThinkingLevel;
	return {
		provider: ref.provider,
		model: ref.model,
		...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
		serviceTier: saved?.serviceTier !== undefined ? saved.serviceTier : model?.defaultServiceTier ?? null,
	};
}
