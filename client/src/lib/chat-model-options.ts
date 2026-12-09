import { isAcpProvider } from "./agent-family";
import { cliValue, profileOf } from "./acp-auto";
import type { ModelInfo } from "./types";

/**
 * The launch menu chooses connections; this menu chooses concrete models. Keep full IDs for dispatch/stars.
 * An agent CLI model sits under its account (`account`, "<CLI> - me@x.com", set by `accountNamedModels`). Before the
 * accounts are read it is named from the server's catalog, which calls an account's own model by the account
 * ("me@x.com") and the others "<account> · <model>": the group is "<CLI> - <account>", the row the model. The internal
 * account id in a model id is never a name to show: a catalog that names an account by it groups under the CLI alone.
 *
 * A CLI with two or more accounts lists each model once more for "any account" (`acpAuto`, see acp-auto.ts): that one
 * row stands for the model under the CLI, and the accounts' own rows of it are left out (the account is then an option
 * of the chosen model). A model only some account offers outside that list keeps its account row.
 */
export function chatModelOptions(models: readonly ModelInfo[], providerName: (id: string) => string) {
	const cli = (m: ModelInfo) => m.api === "acp" || isAcpProvider(m.provider);
	const accounts = new Map(models.filter(m => cli(m) && !m.id.includes("/")).map(m => [`${m.provider}\0${m.id}`, m.name?.trim() || m.id]));
	const anyAccount = new Set(models.filter(m => m.acpAuto).map(m => `${m.provider}\0${cliValue(m.id)}`));
	return models.flatMap(model => {
		if (!model.configured || model.available === false || model.imageGeneration) return [];
		const provider = providerName(model.provider);
		if (!cli(model)) return [{ model, name: model.name || model.id, group: provider, groupId: model.provider }];
		const slash = model.id.indexOf("/");
		if (slash < 1 || slash === model.id.length - 1) return [];
		if (model.acpAuto) return [{ model, name: model.name || model.id.slice(slash + 1), group: provider, groupId: `${model.provider}\0*` }];
		if (anyAccount.has(`${model.provider}\0${cliValue(model.id)}`)) return [];
		const profile = profileOf(model.id), groupId = `${model.provider}\0${profile}`;
		if (model.account) return [{ model, name: model.name || model.id.slice(slash + 1), group: model.account, groupId }];
		const label = accounts.get(groupId) ?? profile;
		const prefix = [label, profile].map(x => `${x} · `).find(x => model.name.startsWith(x));
		const name = (prefix ? model.name.slice(prefix.length) : model.name) || model.id.slice(slash + 1);
		return [{ model, name, group: label === profile ? provider : `${provider} - ${label}`, groupId }];
	});
}
