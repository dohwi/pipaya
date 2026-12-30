/**
 * What the app shows for a model: the name the model is registered under on the server ("Fast model", "내 에코 모델",
 * the display name the owner gave it in the connection settings), found by the exact provider and id; the bare id when
 * no registered model matches (a provider since removed, a model renamed upstream), so a model never loses its name.
 *
 * An agent CLI model's id holds its account's internal id (`cli-1/model-x`), which the app never shows: one the
 * catalog does not list (an account since removed, a server offline) is named by the CLI's own value after it, and an
 * account's own default by the words for it.
 */
import { isAcpProvider } from "./agent-family";
import { t } from "./i18n";
import { thinkingLabel } from "./thinking";
import { THINKING_LEVELS } from "./types";

type Named = { provider: string; id: string; name?: string; cliDefaultModel?: { name: string } };

/** What is left to show of a model id the catalog does not name: an agent CLI's value without the account's id. */
export function bareModelId(provider: string | undefined, id: string): string {
	if (!isAcpProvider(provider)) return id;
	const cut = id.indexOf("/");
	return cut < 0 || cut === id.length - 1 ? t("CLI 기본 모델") : id.slice(cut + 1);
}

export function modelDisplayName(models: readonly Named[], provider: string | undefined, id: string | undefined): string {
	if (!id) return "";
	const hit = models.find((m) => m.provider === provider && m.id === id);
	// an agent CLI account's own entry is named after the account ("me@x.com"): what runs there is the CLI's default model
	if (isAcpProvider(provider) && !id.includes("/")) return hit?.cliDefaultModel?.name?.trim() || bareModelId(provider, id);
	return hit?.name?.trim() || bareModelId(provider, id);
}

/** `provider/model` → its two parts (the id may hold more slashes: `router/vendor/model-x`). A bare id has no provider. */
export function splitModelRef(ref: string): { provider: string | undefined; id: string } {
	const cut = ref.indexOf("/");
	return cut < 0 ? { provider: undefined, id: ref } : { provider: ref.slice(0, cut), id: ref.slice(cut + 1) };
}

/** The display name of a model written as `provider/model` (a role file's `model`, a delegate call, a saved setting). */
export function modelRefName(models: readonly Named[], ref: string | undefined | null): string {
	if (!ref) return "";
	const { provider, id } = splitModelRef(ref);
	return modelDisplayName(models, provider, id);
}

/** A connection's display name ("Fake Cloud"), else its id; an agent CLI's raw provider id ("acp-agy") never shows. */
export function providerDisplayName(providers: readonly { id: string; name?: string }[], id: string | undefined): string {
	if (!id) return "";
	return providers.find((p) => p.id === id)?.name?.trim() || (isAcpProvider(id) ? t("에이전트 CLI") : id);
}

/**
 * The id to show beside a model's name so two same-named models can be told apart: `provider/model` for an API model,
 * nothing for an agent CLI model (its account says which, and its id holds the internal account id).
 */
export function modelRefHint(provider: string | undefined, id: string | undefined): string {
	if (!id || isAcpProvider(provider)) return "";
	return provider ? `${provider}/${id}` : id;
}

/** `modelRefHint` of a `provider/model` ref (a role's or a delegate call's model); empty for an agent CLI model. */
export function modelRefHintOf(ref: string | undefined | null): string {
	if (!ref) return "";
	const { provider, id } = splitModelRef(ref);
	return modelRefHint(provider, id);
}

/** Earlier servers copied the first *successful* task to the top level. A batch card
 * always describes task zero, including when its only record is a failure. */
export function delegateModelRef(details: Record<string, unknown> | undefined, requested: unknown): string {
	const first = Array.isArray(details?.batch) ? details.batch[0] : details;
	return typeof first?.model === "string" && first.model ? first.model : typeof requested === "string" ? requested : "";
}

/** Only show resolved effort, never a request that the model may have clamped. */
export function delegateThinking(details: Record<string, unknown> | undefined): string {
	const first = Array.isArray(details?.batch) ? details.batch[0] : details;
	const level = THINKING_LEVELS.find(value => value === first?.thinking);
	return thinkingLabel(level);
}

/** A failed delegate needs the exact API ref in both the folded summary and the open card. */
export function delegateModelName(models: readonly Named[], ref: string, failed: boolean, details?: Record<string, unknown>): string {
	const firstFailed = Array.isArray(details?.batch) && details.batch[0]?.error;
	return ((failed || firstFailed) && modelRefHintOf(ref)) || modelRefName(models, ref);
}

/**
 * What `/model` takes for a model: its id (`provider/id` when two share it) for an API model; its name for an agent CLI
 * model, qualified by CLI when the same name appears under another CLI.
 */
export function modelArgument(m: Named, usable: readonly Named[], providers: readonly { id: string; name?: string }[] = []): string {
	const name = m.name?.trim() || bareModelId(m.provider, m.id);
	if (isAcpProvider(m.provider)) {
		const peers = usable.filter(o => isAcpProvider(o.provider) && o.name?.trim() === name);
		const qualified = peers.some(o => o.provider !== m.provider) ? `${providerDisplayName(providers, m.provider)} · ${name}` : name;
		const value = bareModelId(m.provider, m.id);
		return peers.some(o => o.provider === m.provider && bareModelId(o.provider, o.id) !== value) ? `${qualified} · ${value}` : qualified;
	}
	return usable.some((o) => o !== m && o.id === m.id) ? `${m.provider}/${m.id}` : m.id;
}

/** The brand mark the owner picked for a model in the connection settings, if any (else the logo is guessed from the id). */
export function modelIcon(models: readonly { provider: string; id: string; icon?: string }[], provider: string | undefined, id: string | undefined): string | undefined {
	return id ? models.find((m) => m.provider === provider && m.id === id)?.icon : undefined;
}
