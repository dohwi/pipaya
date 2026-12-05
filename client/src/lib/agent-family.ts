import type { ModelInfo, Session, ThinkingLevel } from "./types";

/**
 * Which agent keeps a conversation's memory. The server names it on every model (`ModelInfo.agentFamily`): "pi" for
 * every API model (they all read the transcript pipaya stores), "acp:…" per agent CLI profile. Moving a conversation
 * that has messages to another family is a handoff to a new session, never a model switch.
 *
 * An older server names none; then the same rule as the server's: an agent CLI provider ("acp" from before the split,
 * "acp-<cli>" now, one per CLI; the names are the server's to know) is its own family per profile, the part of the model id before the first "/" (the CLI's model value
 * after it may hold "/" too). Profile ids are unique across CLIs, so the provider is not part of the family.
 */
export const isAcpProvider = (provider: string | undefined | null): boolean => !!provider && /^acp(-[a-z]+)?$/.test(provider);

/** Older servers only run ACP providers in a TTY and do not report a runtime. */
export function isCliSession(session: Pick<Session, "runtime" | "provider"> | undefined): boolean {
	return session?.runtime === "acp-tty" || (session?.runtime === undefined && isAcpProvider(session?.provider));
}

/** An explicit runtime is the server's capability signal: legacy CLI sessions cannot switch in place. */
export function nextCliRuntime(session: Pick<Session, "runtime" | "closed"> | undefined): "chat" | "terminal" | undefined {
	if (session?.closed) return undefined;
	return session?.runtime === "acp-tty" ? "chat" : session?.runtime === "acp" ? "terminal" : undefined;
}

export function runtimeSwitch(session: Pick<Session, "runtime" | "closed"> | undefined, run: (id: string) => void) {
	const to = nextCliRuntime(session);
	return to && { to, run };
}

export const isAcpChat = (session: Pick<Session, "runtime"> | undefined): boolean => session?.runtime === "acp";

export const canScheduleSession = (session: Pick<Session, "runtime" | "provider"> | undefined): boolean =>
	!!session && !isCliSession(session) && !isAcpChat(session);

type Ref = { provider: string; model: string };

export function agentFamily(ref: Ref, models: readonly Pick<ModelInfo, "provider" | "id" | "agentFamily">[] = []): string {
	const known = models.find((m) => m.provider === ref.provider && m.id === ref.model)?.agentFamily;
	if (known) return known;
	if (!isAcpProvider(ref.provider)) return "pi";
	const cut = ref.model.indexOf("/");
	return `acp:${cut < 0 ? ref.model : ref.model.slice(0, cut)}`;
}

export const sameAgentFamily = (a: Ref, b: Ref, models: readonly Pick<ModelInfo, "provider" | "id" | "agentFamily">[] = []): boolean =>
	agentFamily(a, models) === agentFamily(b, models);

/** The server refused a model switch because the conversation is bound to its agent (offer a handoff instead). */
export const isAgentLocked = (e: unknown): boolean =>
	!!e && typeof e === "object" && ((e as { code?: unknown }).code === "agent_locked" || String((e as { message?: unknown }).message ?? "").startsWith("agent_locked:"));

/**
 * The server would not hand off a conversation with no messages yet (code `empty_source`): there is nothing to carry
 * over, and an empty session may switch to any model, so the chosen model is applied to it instead.
 */
export const isEmptyHandoffSource = (e: unknown): boolean =>
	!!e && typeof e === "object" && (e as { code?: unknown }).code === "empty_source";

type Target = { provider: string; model: string; thinkingLevel?: ThinkingLevel; requestId?: string };

/**
 * "Continue in another agent", as one decision: a conversation with messages gets a new session (`handedOff`); one
 * the server finds empty (`empty_source`) takes the chosen model itself (`switched`). Any other error is thrown.
 */
export async function handoffOrSwitch<S>(
	api: { handoffSession(id: string, target: Target): Promise<S>; patchSession(id: string, patch: { provider: string; model: string; thinkingLevel?: ThinkingLevel }): Promise<S> },
	id: string,
	target: Target,
): Promise<{ kind: "handedOff" | "switched"; session: S }> {
	try {
		return { kind: "handedOff", session: await api.handoffSession(id, target) };
	} catch (e) {
		if (!isEmptyHandoffSource(e)) throw e;
		const { requestId: _drop, ...model } = target;
		return { kind: "switched", session: await api.patchSession(id, model) };
	}
}
