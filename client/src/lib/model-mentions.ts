import { modelMentions } from "@shared/model-mentions";
import type { AccountLimits } from "./account-limits";
import { chatModelOptions, withModelLimits } from "./chat-model-options";
import { localeTag, msg, t } from "./i18n";
import type { MenuRow } from "./slash-menu";
import { delegateModel, mentionableModel } from "./tool-settings";
import type { DelegatePolicy, ModelInfo, ProviderInfo } from "./types";

const refOf = (m: ModelInfo) => `${m.provider}/${m.id}`;
const tokenOf = (m: ModelInfo) => `$[${refOf(m)}]`;

export function modelRows(query: string, models: readonly ModelInfo[], providers: readonly ProviderInfo[], favorites: readonly string[], policy: DelegatePolicy | undefined, enabled: boolean, readings?: ReadonlyMap<string, AccountLimits>, now = Date.now()): MenuRow[] {
	const fav = new Set(favorites);
	const rows: { starred: boolean; rank: number; provider: string; row: MenuRow }[] = [];
	const needle = query.toLowerCase();
	const catalog = models.filter(m => mentionableModel(m, providers) && modelMentions(tokenOf(m))[0]?.ref === refOf(m));
	const badgeOf = (m: ModelInfo) => {
		if (!delegateModel(m)) return msg("위임 미지원");
		if (!enabled) return msg("꺼짐");
		if (policy?.policy === "defined") return msg("정의된 모델만");
		if (policy?.policy === "allowlist" && !policy.models.includes(refOf(m))) return msg("제한");
		return undefined;
	};
	const providerName = (id: string) => providers.find(p => p.id === id)?.name || id;
	const options = withModelLimits(chatModelOptions(catalog, providerName), readings, now);
	for (const { model: target, listings, name, group: provider, ready, blocked } of options) {
		if (needle && !listings.some(m => `${name} ${m.name} ${refOf(m)} ${m.account ?? m.accountName ?? ""} ${provider}`.toLowerCase().includes(needle))) continue;
		const id = tokenOf(target);
		// Keep disabled favorites at the tail of the regular group without changing saved stars.
		const starred = !blocked && listings.some(m => fav.has(`${m.provider}\0${m.id}`));
		const group = starred ? msg("즐겨찾기") : msg("모델");
		// Policy badges are informational: a restricted model is still useful as a reference.
		const badge = blocked ?? badgeOf(target);
		const row: MenuRow = { id, text: name, model: target, desc: target.account || provider, badge, disabledReason: blocked, group };
		const choices = ready.filter(m => m !== target);
		if (choices.length) {
			row.accounts = choices.map((m, i) => ({
				id: tokenOf(m), model: m, accountOf: id, group, badge: badgeOf(m),
				text: m.accountName || m.account || t("계정 {n}", { n: i + 1 }), desc: name,
			}));
		}
		rows.push({ starred, rank: blocked ? 3 : !delegateModel(target) ? 2 : badge ? 1 : 0, provider, row });
	}
	const compare = new Intl.Collator(localeTag(), { numeric: true, sensitivity: "base" }).compare;
	return rows.sort((a, b) => Number(b.starred) - Number(a.starred) || a.rank - b.rank
		|| compare(a.provider, b.provider) || compare(a.row.text, b.row.text)
		|| compare(a.row.desc, b.row.desc) || a.row.id.localeCompare(b.row.id)).map(entry => entry.row);
}
