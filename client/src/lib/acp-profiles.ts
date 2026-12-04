import type { AcpProfile, AcpProfileInput } from "./types";

/** What a save sends back for a listed profile: everything the person set, nothing the server worked out. */
export const profileInput = (p: AcpProfile): AcpProfileInput => ({
	id: p.id,
	label: p.label,
	agent: p.agent,
	...(p.configDirOverride ? { configDir: p.configDirOverride } : {}),
	enabled: p.enabled,
	autoLabel: p.autoLabel,
	...(p.hiddenModels.length ? { hiddenModels: p.hiddenModels } : {}),
});

/**
 * A new account of a CLI: the next free id `<agent>-<n>` (ids are unique across every CLI) and the default name
 * "<first word of the CLI's name> <n>", which turns into the account's email once it signs in.
 */
export function nextProfile(agent: string, agentName: string, taken: readonly string[]): AcpProfileInput {
	let n = 1;
	while (taken.includes(`${agent}-${n}`) || taken.includes(`${agent}${n}`)) n++;
	return { id: `${agent}-${n}`, label: `${agentName.split(" ")[0]} ${n}`, agent, enabled: true, autoLabel: true };
}

/** The ids a profile may take (the server's rule): lowercase letters, digits and "-", at most 31, not starting with "-". */
export const PROFILE_ID = /^[a-z0-9][a-z0-9-]{0,30}$/;

/** A typed id made fit for a profile: trimmed and lower-cased, spaces and "_" turned into "-". */
export const cleanProfileId = (raw: string): string => raw.trim().toLowerCase().replace(/[\s_]+/g, "-");

/** Why a typed id cannot be used, or null when it can. */
export function profileIdProblem(id: string, current: string, taken: readonly string[]): "empty" | "format" | "taken" | null {
	if (!id) return "empty";
	if (!PROFILE_ID.test(id)) return "format";
	return id !== current && taken.includes(id) ? "taken" : null;
}

/** A model id `<profile>` or `<profile>/<value>` after its profile was renamed (other models stay as they are). */
export function renamedModelId(model: string, from: string, to: string): string {
	return model === from ? to : model.startsWith(`${from}/`) ? to + model.slice(from.length) : model;
}

/** The list after one model of a profile is shown or hidden in the picker. */
export function withModelShown(hidden: readonly string[], value: string, shown: boolean): string[] {
	const rest = hidden.filter((v) => v !== value);
	return shown ? rest : [...rest, value];
}

/** "max_20x" → "Max 20x", "plus" → "Plus": the plan as the CLI wrote it, readable. */
export function planLabel(plan: string | undefined): string | null {
	if (!plan) return null;
	const words = plan.split(/[_\s-]+/).filter(Boolean);
	return words.length ? words.map((w, i) => (i === 0 ? w[0]!.toUpperCase() + w.slice(1) : w)).join(" ") : null;
}
