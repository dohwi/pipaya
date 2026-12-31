import { modelLimitReached } from "@shared/model-limits";
import type { AccountLimits } from "./account-limits";
import { msg } from "./i18n";
import { isAcpProvider } from "./agent-family";
import { AUTO_ACCOUNT, accountModelsFor, cliValue, profileOf } from "./acp-auto";
import type { ModelInfo } from "./types";

const cli = (m: ModelInfo) => m.api === "acp" || isAcpProvider(m.provider);

/**
 * The launch menu chooses connections; this menu chooses concrete models. Keep full IDs for dispatch/stars.
 *
 * An agent CLI lists its models per account (`<account id>/<CLI value>`; the bare `<account id>` is that account's own
 * entry, where the CLI picks the model) and, once two or more accounts share the CLI, each model once more for "any
 * account" (`<CLI value>` under `*`, see acp-auto.ts). The picker shows a CLI as one group named by the CLI: one row per
 * CLI model value, whatever listing it came from. The internal account id is never a name to show, and the account is
 * not a group either: it is an option of the chosen model, never in front of its name or its group.
 *
 * A usable "any account" row stands for the model under the CLI and the accounts' own rows of it stay out. Without one,
 * the model keeps a usable account's concrete id (the row dispatches there) and is listed once for the value, not once
 * per account. A row that cannot be chosen now never hides one that can: when the "any account" row is disabled (no
 * key, not listed upstream), the account's usable row is the one shown.
 *
 * `all` (settings pickers): rows that cannot be chosen now stay (no key, not listed upstream, image models; the picker
 * shows them disabled). An account's own entry (`<profile>`, the CLI picks the model) is never a row, here or in the
 * composer: a setting that already holds it keeps working and shows its name on the field.
 */
export function chatModelOptions(models: readonly ModelInfo[], providerName: (id: string) => string, { all = false, includeUnavailable = false }: { all?: boolean; includeUnavailable?: boolean } = {}) {
	const usable = (m: ModelInfo) => m.configured && m.available !== false;
	const shown = (m: ModelInfo) => all || (m.configured && (includeUnavailable || m.available !== false) && !m.imageGeneration);
	// an account's own entry is never a row; its name is what the account is called, to take out of its models' names
	const accounts = new Map(models.filter(m => cli(m) && !m.id.includes("/")).map(m => [`${m.provider}\0${m.id}`, m.name?.trim() || m.id]));
	// every listing of one CLI model value goes in one row: the "any account" one and each account's
	const listings = new Map<string, ModelInfo[]>();
	for (const model of models) {
		const value = cli(model) ? cliValue(model.id) : undefined;
		if (!value) continue;
		const key = `${model.provider}\0${value}`;
		const list = listings.get(key);
		if (list) list.push(model);
		else listings.set(key, [model]);
	}
	// the usable "any account" row wins; else a usable account's row (one for the value, its id kept for dispatch);
	// a value with nothing usable keeps a disabled row, for the settings pickers to show
	const rowFor = (list: readonly ModelInfo[]) => {
		const rows = list.filter(shown);
		return rows.find(m => !!m.acpAuto && usable(m)) ?? rows.find(usable) ?? rows.find(m => !!m.acpAuto) ?? rows[0];
	};
	/** The model's own name: the account prefix a catalog may put in front (`me@x.com · Model X`) is not shown. */
	const nameOf = (m: ModelInfo, value: string) => {
		const profile = profileOf(m.id);
		const label = m.accountName?.trim() || accounts.get(`${m.provider}\0${profile}`) || profile;
		const prefix = [label, profile].map(x => `${x} · `).find(x => m.name.startsWith(x));
		return (prefix ? m.name.slice(prefix.length) : m.name).trim() || value;
	};
	const listed = new Set<string>();
	return models.flatMap(model => {
		if (!cli(model)) return shown(model) ? [{ model, listings: [model], name: model.name || model.id, group: providerName(model.provider), groupId: model.provider }] : [];
		const value = cliValue(model.id);
		if (!value) return [];
		const key = `${model.provider}\0${value}`;
		if (listed.has(key)) return [];
		listed.add(key);
		const variants = listings.get(key) ?? [];
		const chosen = rowFor(variants);
		if (!chosen) return [];
		return [{ model: chosen, listings: variants, name: nameOf(chosen, value), group: providerName(chosen.provider), groupId: `${chosen.provider}\0${AUTO_ACCOUNT}` }];
	});
}

/** The picker and `$` share the same account pool. Keep the wildcard when available; older servers
 * need a concrete id, so dispatch to the first remaining account rather than a spent sibling. */
export function withModelLimits(options: ReturnType<typeof chatModelOptions>, readings?: ReadonlyMap<string, AccountLimits>, now = Date.now()) {
	return options.map(option => {
		const { model, listings } = option;
		const accounts = cli(model) ? accountModelsFor(listings, model) : [];
		const ready = accounts.filter(m => {
			if (m.accountSpent && m.accountSpent.until > now) return false;
			const reading = readings?.get(`${m.provider}\0${profileOf(m.id)}`);
			return !modelLimitReached(reading, m.provider.slice(4), cliValue(m.id), now);
		});
		let blocked: string | undefined;
		if (model.available === false) blocked = msg("불러오지 못함");
		else if (!model.configured) blocked = msg("키 없음");
		else if (accounts.length && !ready.length) {
			const signedOut = accounts.some(m => m.accountSpent?.reason === "auth" && m.accountSpent.until > now);
			blocked = signedOut ? msg("로그인 필요") : msg("잔량 없음");
		}
		return { ...option, model: model.acpAuto ? model : ready[0] ?? model, ready, blocked };
	});
}

/** Keep CLI connections together regardless of their display names. Favourites have their own saved order. */
export function modelGroups(options: ReturnType<typeof chatModelOptions>, locale: string) {
	const groups = new Map<string, { id: string; name: string; cli: boolean; configured: boolean; models: ModelInfo[] }>();
	for (const { model, groupId: id, group: name } of options) {
		let group = groups.get(id);
		if (!group) {
			group = { id, name, cli: cli(model), configured: false, models: [] };
			groups.set(id, group);
		}
		group.configured ||= model.configured;
		group.models.push(model);
	}
	for (const { models } of groups.values()) {
		models.sort((a, b) => Number(a.available === false) - Number(b.available === false));
	}
	return [...groups.values()].sort((a, b) => Number(b.cli) - Number(a.cli)
		|| Number(b.configured) - Number(a.configured) || a.name.localeCompare(b.name, locale));
}
