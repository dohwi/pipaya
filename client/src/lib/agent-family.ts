/**
 * Which agent keeps a conversation's memory (mirrors server/src/agent-family.ts). Every API model reads the transcript
 * pipaya stores, so they are one family ("pi"); an agent CLI (provider "acp…") keeps its own conversation per profile,
 * the part of the model id before "/". Moving a conversation that has messages to another family is a handoff to a
 * new session, never a model switch.
 */
export const isAcpProvider = (provider: string | undefined | null): boolean => !!provider && provider.startsWith("acp");

export function agentFamily(provider: string, model: string): string {
	if (!isAcpProvider(provider)) return "pi";
	return `acp:${provider}:${model.split("/")[0] ?? model}`;
}

export const sameAgentFamily = (a: { provider: string; model: string }, b: { provider: string; model: string }): boolean =>
	agentFamily(a.provider, a.model) === agentFamily(b.provider, b.model);

/** The server refused a model switch because the conversation is bound to its agent (offer a handoff instead). */
export const isAgentLocked = (e: unknown): boolean =>
	!!e && typeof e === "object" && ((e as { code?: unknown }).code === "agent_locked" || String((e as { message?: unknown }).message ?? "").startsWith("agent_locked:"));
