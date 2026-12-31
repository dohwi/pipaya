import { modelMentions } from "@shared/model-mentions";
import { modelLimitReached } from "@shared/model-limits";
import type { AccountLimits } from "./account-limits";
import { cliValue, profileOf } from "./acp-auto";
import { isAcpProvider } from "./agent-family";
import { chatModelOptions } from "./chat-model-options";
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
	for (const { model, listings, name, group: provider } of chatModelOptions(catalog, providerName)) {
		if (needle && !listings.some(m => `${name} ${m.name} ${refOf(m)} ${m.account ?? m.accountName ?? ""} ${provider}`.toLowerCase().includes(needle))) continue;
		const accounts = isAcpProvider(model.provider) ? listings.filter(m => !m.acpAuto) : [];
		const ready = accounts.filter(m => {
			if (m.accountSpent && m.accountSpent.until > now) return false;
			const reading = readings?.get(`${m.provider}\0${profileOf(m.id)}`);
			return !modelLimitReached(reading, m.provider.slice(4), cliValue(m.id), now);
		});
		// Never synthesize a wildcard for an older server: use the first remaining concrete id instead.
		const target = model.acpAuto ? model : ready[0] ?? model;
		const id = tokenOf(target);
		let blocked: string | undefined;
		if (accounts.length && !ready.length) {
			const signedOut = accounts.some(m => m.accountSpent?.reason === "auth" && m.accountSpent.until > now);
			blocked = signedOut ? msg("로그인 필요") : msg("잔량 없음");
		}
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
