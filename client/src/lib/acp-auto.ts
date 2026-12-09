import { isAcpProvider } from "./agent-family";
import type { ModelInfo } from "./types";

/**
 * "Any account" models of an agent CLI. A server with two or more accounts of one CLI lists each CLI model once more
 * as `*` + `/<value>` (`ModelInfo.acpAuto`): the model picker shows that row instead of one row per account, and the
 * account becomes an option of the chosen model ("자동" or one account, which keeps the chat there). A session never
 * keeps such an id: the server puts it on an account (the one the chat is on when it can, else the first in the
 * settings order) and its model then names that account.
 */
export const AUTO_ACCOUNT = "*";

export const isAutoModelId = (id: string | undefined): boolean => !!id && id.startsWith(`${AUTO_ACCOUNT}/`);

/** The account part of an agent CLI model id (`<profile>` or `<profile>/<value>`). */
export function profileOf(id: string): string {
	const cut = id.indexOf("/");
	return cut < 0 ? id : id.slice(0, cut);
}

/** The CLI's own model value of an agent CLI model id; undefined for an account's default (a bare id). */
export function cliValue(id: string): string | undefined {
	const cut = id.indexOf("/");
	return cut < 0 || cut === id.length - 1 ? undefined : id.slice(cut + 1);
}

type Ref = { provider: string; model: string };
const usable = (m: ModelInfo) => m.configured && m.available !== false;

/** The "any account" model for a CLI model (`<profile>/<value>` or itself), when the server lists one. */
export function autoModelFor(models: readonly ModelInfo[], ref: Ref): ModelInfo | undefined {
	if (!isAcpProvider(ref.provider)) return undefined;
	const value = cliValue(ref.model);
	if (!value) return undefined;
	return models.find((m) => m.provider === ref.provider && m.acpAuto && m.id === `${AUTO_ACCOUNT}/${value}`);
}

/** The accounts' own entries of a CLI model, in the server's (settings) order: one per account that offers it. */
export function accountModelsFor(models: readonly ModelInfo[], auto: Pick<ModelInfo, "provider" | "id">): ModelInfo[] {
	const value = cliValue(auto.id);
	if (!value) return [];
	return models.filter((m) => m.provider === auto.provider && !m.acpAuto && usable(m) && profileOf(m.id) !== AUTO_ACCOUNT && cliValue(m.id) === value);
}

/**
 * What an "any account" choice means in a chat already on an account of that CLI: the same model on that account, so
 * the chat keeps its memory (another account would be a new conversation). Anything else is sent as it is.
 */
export function keepAccount(models: readonly ModelInfo[], current: Ref | undefined, choice: Ref): string {
	if (!isAutoModelId(choice.model) || !current || current.provider !== choice.provider || !isAcpProvider(current.provider) || isAutoModelId(current.model)) return choice.model;
	const value = cliValue(choice.model);
	const own = `${profileOf(current.model)}/${value}`;
	return models.some((m) => m.provider === choice.provider && m.id === own && usable(m)) ? own : choice.model;
}

/** Whether a session the server made for `choice` is that choice: an "any account" one is any account's same model. */
export function sameChoice(session: Ref, choice: Ref): boolean {
	if (session.provider !== choice.provider) return false;
	if (!isAutoModelId(choice.model)) return session.model === choice.model;
	return cliValue(session.model) === cliValue(choice.model);
}
