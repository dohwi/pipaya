import { isAcpProvider } from "./acp/profiles.ts";
import { HttpError } from "./errors.ts";

/**
 * Which agent keeps a session's memory. pi (every API model) reads the transcript pipaya stores, so any API model can
 * take over; an agent CLI over ACP keeps its own conversation per profile, so a session is bound to that profile.
 * The profile is the part of the model id before "/" (`<profile>` or `<profile>/<model>`).
 */
export function agentFamily(provider: string, model: string): string {
	if (!isAcpProvider(provider)) return "pi";
	return `acp:${provider}:${model.split("/")[0] ?? model}`;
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
		`agent_locked: this conversation runs on ${describe(from)} and keeps its memory there; ${describe(to)} would start without it. Continue in a new session instead (POST /sessions/:id/handoff), which carries a summary over`,
		{ from: agentFamily(from.provider, from.model), to: agentFamily(to.provider, to.model) },
	);
}

const describe = (m: { provider: string; model: string }) => (isAcpProvider(m.provider) ? `the agent CLI profile ${m.model.split("/")[0]}` : "API models");
