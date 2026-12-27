import type { AccountLimits } from "./account-limits";
import type { AcpModelCaps, AcpModelOptions, AcpProfile, AcpProfileInput, AcpProfilesInfo } from "./types";

/** Older servers can report a deleted account's identity while a new one is still signing in. */
export function pendingProfile(p: AcpProfile): AcpProfile {
	if (!p.setup.pending) return p;
	const label = p.autoLabel ? p.publicLabel || p.agentName : p.label;
	return {
		...p, label, account: null, accountAlias: undefined, sameAccountAs: [], spent: undefined,
		setup: { ...p.setup, loggedIn: false },
		models: { list: [], efforts: [], fetchedAt: null, loading: false },
	};
}

/** Account hints and cached models prove past use, never that a session is still valid. */
export function profileLogin(p: AcpProfile, usage?: AccountLimits["status"]) {
	if (p.setup.pending) return "first";
	if (p.spent?.reason === "auth") return "again";
	if (usage === "auth") return "again";
	if (p.setup.loggedIn === false) {
		return p.account || p.models.fetchedAt != null || p.models.list.length ? "again" : "first";
	}
	if (usage === "ok") return "ready";
	if (p.setup.loggedIn === null) return "unknown";
	return p.agent === "agy" || p.agent === "copilot" ? "local" : "ready";
}

export type AcpAgentInfo = AcpProfilesInfo["agents"][number];
export interface AcpAgentGroup {
	agent: AcpAgentInfo;
	profiles: AcpProfile[];
}

/**
 * Groups accounts by CLI in the server's canonical CLI order, omitting CLIs with no accounts.
 * Any account whose CLI is missing from `agents` still gets a fallback group so nothing is silently hidden.
 */
export function groupProfilesByAgent(agents: readonly AcpAgentInfo[], profiles: readonly AcpProfile[]): AcpAgentGroup[] {
	const groups: AcpAgentGroup[] = [];
	const known = new Set<string>();
	for (const agent of agents) {
		known.add(agent.id);
		const list = profiles.filter((p) => p.agent === agent.id);
		if (list.length) groups.push({ agent, profiles: list });
	}
	const extra = new Map<string, AcpProfile[]>();
	for (const p of profiles) {
		if (known.has(p.agent)) continue;
		const list = extra.get(p.agent);
		if (list) list.push(p);
		else extra.set(p.agent, [p]);
	}
	for (const [id, list] of extra) {
		const first = list[0]!;
		groups.push({ agent: { id, name: first.agentName || id, provider: first.provider, icon: "" }, profiles: list });
	}
	return groups;
}

/**
 * Swaps an account one step up or down among accounts of the same CLI while leaving every other CLI's order untouched.
 * Returns null when the account is missing or already at the edge of its CLI group.
 */
export function swapProfileInAgent<T extends Pick<AcpProfile, "id" | "agent">>(profiles: readonly T[], id: string, by: -1 | 1): T[] | null {
	const target = profiles.find((p) => p.id === id);
	if (!target) return null;
	const same = profiles.filter((p) => p.agent === target.agent);
	const i = same.findIndex((p) => p.id === id);
	const other = same[i + by];
	if (!other) return null;
	const next = [...profiles];
	const a = next.findIndex((p) => p.id === id);
	const b = next.findIndex((p) => p.id === other.id);
	[next[a], next[b]] = [next[b]!, next[a]!];
	return next;
}

/**
 * Coordinates background profile fetches against mutations so a delayed GET started before a save/add/delete/settings
 * write can never overwrite the newer mutation response.
 */
export class ProfileLoadOrder {
	private rev = 0;
	/** A secondary refresh must not supersede a pending GET unless the refresh succeeds. */
	get current(): number { return this.rev; }
	startRead(): number {
		return ++this.rev;
	}
	acceptRead(ticket: number): boolean {
		return ticket === this.rev;
	}
	invalidate(): void {
		this.rev++;
	}
}

/** What a save sends back for a listed profile: everything the person set, nothing the server worked out. */
export const profileInput = (p: AcpProfile): AcpProfileInput => ({
	id: p.id,
	label: p.label,
	agent: p.agent,
	...(p.configDirOverride ? { configDir: p.configDirOverride } : {}),
	enabled: p.enabled,
	autoLabel: p.autoLabel,
	...(p.hiddenModels.length ? { hiddenModels: p.hiddenModels } : {}),
	...(p.modelOptions && Object.keys(p.modelOptions).length ? { modelOptions: p.modelOptions } : {}),
	// the proxy as shown (its password masked): the server keeps the stored password for it
	...(p.proxy ? { proxy: p.proxy } : {}),
	...(p.maxConcurrent !== undefined ? { maxConcurrent: p.maxConcurrent } : {}),
	...(p.autoSwitch === false ? { autoSwitch: false } : {}),
});

/**
 * The settings after one model's are changed: an empty alias or an unset choice leaves the entry, and a choice the
 * model cannot take (a strength it lacks, fast mode it has not) is dropped, so a save never carries what the server
 * refuses. `value` is the CLI's model value, `default` for the account's own entry (it takes no alias).
 */
export function withModelOptions(all: Readonly<Record<string, AcpModelOptions>> | undefined, value: string, next: AcpModelOptions, caps: AcpModelCaps): Record<string, AcpModelOptions> {
	const rest = { ...all };
	delete rest[value];
	const name = value === "default" ? undefined : next.name?.trim() || undefined;
	const level = next.defaultThinkingLevel && (!caps.known || caps.levels.includes(next.defaultThinkingLevel)) ? next.defaultThinkingLevel : undefined;
	const tier = next.defaultServiceTier && (!caps.known || caps.fast) ? next.defaultServiceTier : undefined;
	const entry: AcpModelOptions = { ...(name ? { name } : {}), ...(level ? { defaultThinkingLevel: level } : {}), ...(tier ? { defaultServiceTier: tier } : {}) };
	return Object.keys(entry).length ? { ...rest, [value]: entry } : rest;
}

/** A model's own offer; an older server sends none per model, so the account-wide strengths stand in (no fast mode). */
export function capsFor(p: Pick<AcpProfile, "models">, m: Partial<AcpModelCaps> | undefined): AcpModelCaps {
	if (m?.levels) return { levels: m.levels, fast: !!m.fast, known: !!m.known };
	const levels = (["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const).filter((l) => p.models.efforts.includes(l) || (l === "off" && (p.models.efforts.includes("none") || p.models.efforts.includes("minimal"))));
	return { levels: [...levels], fast: false, known: false };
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

/**
 * The limits of the CLIs' compaction settings (the server checks the same). The percent slider runs one step past the
 * highest percent it takes: that far end (`percentDefault`) is "the CLI's own threshold" (saved as null).
 */
export const ACP_COMPACT = { minPercent: 30, maxPercent: 95, percentDefault: 100, minTokens: 20_000, maxTokens: 2_000_000 } as const;
/** Where the slider sits for a saved threshold (null = the far end). */
export const compactPercentOf = (saved: number | null): number => saved ?? ACP_COMPACT.percentDefault;
/** What a slider position saves: the far end (or anything past the highest percent) is the CLI's own threshold. */
export const percentToCompact = (v: number): number | null => (v > ACP_COMPACT.maxPercent ? null : Math.max(ACP_COMPACT.minPercent, Math.round(v)));
/**
 * The token limit typed in a field: empty is the CLI's own (null); a whole number in range is kept (separators and
 * spaces ignored); anything else is undefined (refused, the field goes back).
 */
export function tokenLimitOf(text: string): number | null | undefined {
	const clean = text.replace(/[\s,_]/g, "");
	if (!clean) return null;
	if (!/^\d+$/.test(clean)) return undefined;
	const n = Number(clean);
	return n >= ACP_COMPACT.minTokens && n <= ACP_COMPACT.maxTokens ? n : undefined;
}
