import { isAcpProvider } from "./agent-family";
import type { ModelInfo } from "./types";

/** The launch menu chooses connections; this menu chooses concrete models. Keep full IDs for dispatch/stars. */
export function chatModelOptions(models: readonly ModelInfo[], providerName: (id: string) => string) {
	const cli = (m: ModelInfo) => m.api === "acp" || isAcpProvider(m.provider);
	const accounts = new Map(models.filter(m => cli(m) && !m.id.includes("/")).map(m => [`${m.provider}\0${m.id}`, m.name || m.id]));
	return models.flatMap(model => {
		if (!model.configured || model.available === false || model.imageGeneration) return [];
		const provider = providerName(model.provider);
		if (!cli(model)) return [{ model, name: model.name || model.id, group: provider, groupId: model.provider }];
		const slash = model.id.indexOf("/");
		if (slash < 1 || slash === model.id.length - 1) return [];
		const profile = model.id.slice(0, slash), groupId = `${model.provider}\0${profile}`;
		const label = accounts.get(groupId) ?? profile;
		const prefix = `${label} · `;
		const name = (model.name.startsWith(prefix) ? model.name.slice(prefix.length) : model.name) || model.id.slice(slash + 1);
		const duplicate = [...accounts].some(([id, other]) => id.startsWith(`${model.provider}\0`) && id !== groupId && other === label);
		return [{ model, name, group: model.account ?? `${provider} · ${duplicate ? `${label} (${profile})` : label}`, groupId }];
	});
}
