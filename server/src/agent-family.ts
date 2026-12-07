import { ACP_AGENT_KINDS, acpProviderId, AGENT_SPECS, isAcpProvider } from "./acp/profiles.ts";
import { HttpError } from "./errors.ts";

/**
 * Which agent keeps a session's memory. pi (every API model) reads the transcript pipaya stores, so any API model can
 * take over; an agent CLI over ACP keeps its own conversation per profile (acp_sessions is keyed by it), so a session is
 * bound to that profile. Profile ids are unique across CLIs, so the provider is left out: a legacy "acp" session and
 * its migrated "acp-claude" form are one family, and so are two models of one profile (`claude1/opus`, `claude1/sonnet`).
 */
export function agentFamily(provider: string, model: string): string {
	if (!isAcpProvider(provider)) return "pi";
	return `acp:${acpProfileOf(model)}`;
}

/** The profile of a model id `<profile>` or `<profile>/<value>` (the value may hold "/" too), as `resolveModel` reads it. */
export function acpProfileOf(model: string): string {
	const cut = model.indexOf("/");
	return cut < 0 ? model : model.slice(0, cut);
}

export const sameAgentFamily = (a: { provider: string; model: string }, b: { provider: string; model: string }): boolean =>
	agentFamily(a.provider, a.model) === agentFamily(b.provider, b.model);

/**
 * The refusal of a model switch across agent families: code `agent_locked` (and the message starts with it) so a client
 * offers "continue in another agent" (POST /sessions/:id/handoff) instead.
 */
export function agentLocked(from: { provider: string; model: string }, to: { provider: string; model: string }): HttpError {
	return new HttpError(
		400,
		"agent_locked",
		`agent_locked: this conversation runs on ${describe(from)} and keeps its memory there; ${describe(to, isAcpProvider(from.provider) && isAcpProvider(to.provider) ? "another" : "one")} would start without it. Continue in a new session instead (POST /sessions/:id/handoff), which carries a summary over`,
		{ from: agentFamily(from.provider, from.model), to: agentFamily(to.provider, to.model) },
	);
}

// the CLI by name, never the account's internal id (the app names accounts by their email, which this text may not carry)
const describe = (m: { provider: string; model: string }, which = "one") => {
	if (!isAcpProvider(m.provider)) return "API models";
	const agent = ACP_AGENT_KINDS.find((a) => acpProviderId(a) === m.provider);
	return `${which} ${agent ? AGENT_SPECS[agent].name : "agent CLI"} account`;
};

/**
 * A profile's agent (Claude Code, Codex, …) and login folder are part of its family: sessions bound to the profile keep
 * their memory in that CLI's folder. Changing either for a profile some session already talked to is refused (409):
 * add a new profile instead.
 */
export function assertProfileAgentsKept(
	before: readonly { id: string; agent: string; dir: string }[],
	after: readonly { id: string; agent: string; dir: string }[],
	sessionsWithMemory: (profileId: string) => number,
	/** A profile id that comes back after a delete: whose CLI kept those conversations is unknown, so they start fresh */
	forgetMemory?: (profileId: string) => void,
): void {
	for (const p of after) {
		const was = before.find((b) => b.id === p.id);
		if (!was) {
			if (forgetMemory && sessionsWithMemory(p.id) > 0) forgetMemory(p.id);
			continue;
		}
		if (was.agent === p.agent && was.dir === p.dir) continue;
		const n = sessionsWithMemory(p.id);
		if (n > 0) {
			const cli = (agent: string) => AGENT_SPECS[agent as keyof typeof AGENT_SPECS]?.name ?? agent;
			const what = was.agent !== p.agent ? `runs ${cli(was.agent)}` : `keeps its login in ${was.dir}`;
			throw new HttpError(409, "conflict", `this account ${what} for ${n} conversation(s) that keep their memory there; add a new profile instead`, { reason: "profile_in_use", profile: p.id });
		}
	}
}
