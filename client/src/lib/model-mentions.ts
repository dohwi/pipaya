import { modelMentions } from "@shared/model-mentions";
import { localeTag, msg } from "./i18n";
import { modelDisplayName } from "./model-name";
import type { MenuRow } from "./slash-menu";
import { delegateModel, mentionableModel } from "./tool-settings";
import type { DelegatePolicy, ModelInfo, ProviderInfo } from "./types";

export function modelRows(query: string, models: readonly ModelInfo[], providers: readonly ProviderInfo[], favorites: readonly string[], policy: DelegatePolicy | undefined, enabled: boolean): MenuRow[] {
	const fav = new Set(favorites);
	const rows: { starred: boolean; rank: number; provider: string; row: MenuRow }[] = [];
	const needle = query.toLowerCase();
	for (const m of models) {
		if (!mentionableModel(m, providers)) continue;
		const ref = `${m.provider}/${m.id}`;
		const id = `$[${ref}]`;
		if (modelMentions(id)[0]?.ref !== ref) continue;
		const name = modelDisplayName([m], m.provider, m.id);
		const provider = providers.find(p => p.id === m.provider)?.name || m.provider;
		const desc = m.account || provider;
		if (!`${name} ${ref} ${desc} ${provider}`.toLowerCase().includes(needle)) continue;
		const starred = fav.has(`${m.provider}\0${m.id}`);
		// A restricted model is still useful as a reference (e.g. a comparison), not a permission grant.
		const supported = delegateModel(m);
		const badge = !supported ? msg("위임 미지원") : !enabled ? msg("꺼짐") : policy?.policy === "defined" ? msg("정의된 모델만") : policy?.policy === "allowlist" && !policy.models.includes(ref) ? msg("제한") : undefined;
		rows.push({
			starred, rank: !supported ? 2 : badge ? 1 : 0, provider,
			row: { id, text: name, model: m, desc, badge, group: starred ? msg("즐겨찾기") : msg("모델") },
		});
	}
	const compare = new Intl.Collator(localeTag(), { numeric: true, sensitivity: "base" }).compare;
	return rows.sort((a, b) => Number(b.starred) - Number(a.starred) || a.rank - b.rank
		|| compare(a.provider, b.provider) || compare(a.row.text, b.row.text)
		|| compare(a.row.desc, b.row.desc) || a.row.id.localeCompare(b.row.id)).map(entry => entry.row);
}
