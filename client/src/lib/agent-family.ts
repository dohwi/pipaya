import type { ModelInfo } from "./types";

/**
 * Which agent keeps a conversation's memory. The server names it on every model (`ModelInfo.agentFamily`): "pi" for
 * every API model (they all read the transcript pipaya stores), "acp:…" per agent CLI profile. Moving a conversation
 * that has messages to another family is a handoff to a new session, never a model switch.
 *
 * An older server names none; then a model of the server's agent CLI provider ("acp", as its `isAcpProvider` checks)
 * is its own family per profile, the part of the model id before "/".
 */
export const ACP_PROVIDER_ID = "acp";
export const isAcpProvider = (provider: string | undefined | null): boolean => provider === ACP_PROVIDER_ID;

type Ref = { provider: string; model: string };

export function agentFamily(ref: Ref, models: readonly Pick<ModelInfo, "provider" | "id" | "agentFamily">[] = []): string {
	const known = models.find((m) => m.provider === ref.provider && m.id === ref.model)?.agentFamily;
	if (known) return known;
	if (!isAcpProvider(ref.provider)) return "pi";
	return `acp:${ref.provider}:${ref.model.split("/")[0] ?? ref.model}`;
}

export const sameAgentFamily = (a: Ref, b: Ref, models: readonly Pick<ModelInfo, "provider" | "id" | "agentFamily">[] = []): boolean =>
	agentFamily(a, models) === agentFamily(b, models);

/** The server refused a model switch because the conversation is bound to its agent (offer a handoff instead). */
export const isAgentLocked = (e: unknown): boolean =>
	!!e && typeof e === "object" && ((e as { code?: unknown }).code === "agent_locked" || String((e as { message?: unknown }).message ?? "").startsWith("agent_locked:"));
