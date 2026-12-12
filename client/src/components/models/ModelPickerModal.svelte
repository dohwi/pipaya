<script lang="ts">
	import type { ActionId } from "../../lib/keys";
	import type { Api } from "../../lib/api";
	import TierOptions from "./TierOptions.svelte";
	import { takesTier } from "../../lib/service-tier";
	import type { ServiceTier } from "../../lib/types";
	import { tick } from "svelte";
	import { localeTag, t } from "../../lib/i18n";
	import Icon from "../ui/Icon.svelte";
	import Badge from "../ui/Badge.svelte";
	import PickerModal from "../ui/PickerModal.svelte";
	import ModelLogo from "./ModelLogo.svelte";
	import ConnectionLogo from "./ConnectionLogo.svelte";
	import PickerOption from "../ui/PickerOption.svelte";
	import { chatModelOptions } from "../../lib/chat-model-options";
	import Select from "../ui/Select.svelte";
	import { accountModelsFor, autoModelFor, isAutoModelId, profileOf } from "../../lib/acp-auto";
	import { capsOf } from "../../lib/model-caps";
	import { serialSaves } from "../../lib/serial-saves";
	import { availableThinkingLevels, clampThinkingLevel } from "../../lib/thinking";
	import { type ModelInfo, type ProviderInfo, type ThinkingLevel } from "../../lib/types";

	/**
	 * The one place a model is chosen. A model and its reasoning strength are a pair: the list picks the model, the
	 * strength row sits right under it, and `onpick` always reports both. Every setting that selects a model (the
	 * composer, the new-chat default, compaction) opens this same dialog.
	 *
	 * It holds no knowledge of which server or chat it is for: the caller passes the models in and gets the pair back.
	 * `level` is the strength to show (null = not chosen yet, the row is shown with nothing selected).
	 * `allowUnset` adds a first row that reports `null` ("use the default"), with `unsetLabel` as its text.
	 */
	let {
		concreteOnly = false, nextTurn = false, nextConnection = false,
		models,
		providers = [],
		value,
		pinned = false,
		focus,
		level = null,
		tier = null,
		tierApi,
		favs = [],
		allowUnset = false,
		unsetLabel,
		title,
		onpick,
		onfav,
		onmove,
		onmanage,
		conn = null,
		closeShortcut,
		onclose,
	}: {
		concreteOnly?: boolean; nextTurn?: boolean; nextConnection?: boolean;
		models: ModelInfo[];
		providers?: ProviderInfo[];
		value: { provider: string; model: string } | null;
		/** An agent CLI chat kept on the account `value` names (chosen by account); false = the account is automatic */
		pinned?: boolean;
		/** open this option's menu at once (the composer chip's strength, speed or account tag was clicked) */
		focus?: "level" | "tier" | "account";
		level?: ThinkingLevel | null;
		tier?: ServiceTier | null;
		tierApi?: Api | null;
		favs?: string[];
		allowUnset?: boolean;
		unsetLabel?: string;
		title?: string;
		onpick: (choice: { provider: string; model: string; thinkingLevel?: ThinkingLevel; serviceTier?: ServiceTier | null; accountPinned?: boolean } | null) => void;
		/** Star a model; omit to hide the stars */
		onfav?: (provider: string, id: string) => void;
		/** Move a starred model up (`-1`) or down (`1`) past the next shown favorite (`visibleKeys`); omit to hide the arrows */
		onmove?: (provider: string, id: string, dir: -1 | 1, visibleKeys: string[]) => void;
		onmanage?: () => void;
		conn?: { baseUrl: string; token: string } | null;
		closeShortcut?: ActionId;
		onclose: () => void;
	} = $props();

	let failed = $state(false);
	let filter = $state("");
	/** What is chosen now. Every click (model, strength, unset) is applied at once through `onpick`; the dialog stays open. */
	// svelte-ignore state_referenced_locally
	let sel = $state<{ provider: string; model: string } | null>(value);
	// svelte-ignore state_referenced_locally
	let lvl = $state<ThinkingLevel | null>(level);
	// svelte-ignore state_referenced_locally
	// a setting has no pin of its own: an account's model (not the "any account" one) is the account chosen
	let pin = $state(concreteOnly ? pinned : !!value && !isAutoModelId(value.model));
	/** Speed chosen explicitly in this modal (`undefined` = inherit the model's current/starting speed). */
	let spd = $state<ServiceTier | null | undefined>(undefined);
	// svelte-ignore state_referenced_locally
	/** the menu to open once (from a composer tag); any choice made here clears it, so a remounted chip stays closed */
	let opening = $state(focus);

	const key = (p: string, id: string) => `${p}\u0000${id}`;
	const providerName = (id: string) => providers.find((p) => p.id === id)?.name ?? id;
	const isFav = (m: ModelInfo) => favs.includes(key(m.provider, m.id));
	// one list everywhere: a CLI model every account offers is one row (the account is an option below); settings also
	// list what cannot be chosen now (disabled) and an account's own "the CLI picks" entry where it is the only way to it
	const options = $derived(chatModelOptions(models, providerName, { all: !concreteOnly }));
	const labels = $derived(new Map(options.map(o => [key(o.model.provider, o.model.id), o])));
	const rowName = (m: ModelInfo) => labels.get(key(m.provider, m.id))?.name ?? m.name;
	const matches = (m: ModelInfo) => !filter || `${labels.get(key(m.provider, m.id))?.group ?? providerName(m.provider)} ${m.name} ${m.id}`.toLowerCase().includes(filter.toLowerCase());
	/**
	 * The CLI model chosen for "any account" (one row for all accounts of the CLI), and the accounts that offer it: the
	 * account is then an option below ("자동", or one account: the chat stays on it, a setting saves that account's model).
	 */
	const auto = $derived(sel ? (isAutoModelId(sel.model) ? models.find((m) => m.provider === sel!.provider && m.id === sel!.model) : autoModelFor(models, sel)) : undefined);
	const accountChoices = $derived(auto ? accountModelsFor(models, auto) : []);
	/** The row that stands for the chosen model: its "any account" row when it has one. */
	const rowOf = (s: { provider: string; model: string } | null) => (s ? (isAutoModelId(s.model) ? s.model : autoModelFor(models, s)?.id) : undefined) ?? s?.model;
	// a chat on an account's model whose row stands for every account: that model's own settings (its account's strengths)
	const info = $derived(sel ? (labels.get(key(sel.provider, sel.model))?.model ?? models.find((m) => m.provider === sel!.provider && m.id === sel!.model)) : undefined);
	// Nothing picked: offer strengths only when some listed model reasons (the image model list has none).
	const reasoning = $derived(info ? info.reasoning : !concreteOnly && models.some((m) => m.reasoning));
	/** Only the strengths this model accepts. */
	const available = $derived<ThinkingLevel[]>(availableThinkingLevels(info));
	/** The highlighted strength, moved to the nearest supported one when the model does not accept it. */
	const shownLvl = $derived.by<ThinkingLevel | null>(() => {
		// A model with reasoning always has a strength selected: when none was chosen yet, start at the model's own default.
		const want = lvl ?? (info?.reasoning ? (info.defaultThinkingLevel ?? "medium") : null);
		if (!want) return null;
		return clampThinkingLevel(want, info);
	});

	const groups = $derived.by(() => {
		const by = new Map<string, ModelInfo[]>();
		const names = new Map<string, string>();
		for (const {model, groupId, group} of options) {
			names.set(groupId, group);
			if (!by.has(groupId)) by.set(groupId, []);
			by.get(groupId)!.push(model);
		}
		return [...by.entries()]
			// models the upstream no longer lists go last in their group (the connection card does the same)
			.map(([id, list]) => ({ id, name: names.get(id)!, provider: providers.find((p) => p.id === list[0]!.provider) ?? { id: list[0]!.provider }, configured: list.some((m) => m.configured), models: [...list].sort((a, b) => Number(a.available === false) - Number(b.available === false)) }))
			.sort((a, b) => Number(b.configured) - Number(a.configured) || a.name.localeCompare(b.name, localeTag()));
	});
	const shown = $derived(groups.map((g) => ({ ...g, models: g.models.filter((m) => !isFav(m) && matches(m)) })).filter((g) => g.models.length));
	const starred = $derived(favs.map((k) => labels.get(k)?.model).filter((m): m is ModelInfo => !!m && matches(m)));
	/** Arrows only when there is an order to change: two or more favorites on screen. */
	const movable = $derived(!!onmove && !!onfav && starred.length > 1);
	let favEl = $state<HTMLElement | null>(null);

	/** Swap a favorite with its shown neighbour; `refocus` (the keyboard path) keeps the focus on the moved row. */
	async function move(m: ModelInfo, dir: -1 | 1, refocus = false) {
		const i = starred.indexOf(m);
		if (!onmove || i < 0 || !starred[i + dir]) return;
		onmove(m.provider, m.id, dir, starred.map((s) => key(s.provider, s.id)));
		if (!refocus) return;
		await tick();
		favEl?.querySelectorAll<HTMLElement>(".pk-opt")[i + dir]?.focus();
	}
	/** Alt+↑ / Alt+↓ on a favorite row moves it (plain arrows stay with PickerModal's list navigation). */
	function favKeys(e: KeyboardEvent) {
		if (!movable || !e.altKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
		const opts = Array.from(favEl?.querySelectorAll<HTMLElement>(".pk-opt") ?? []);
		const m = starred[opts.indexOf(document.activeElement as HTMLElement)];
		if (!m) return;
		e.preventDefault();
		e.stopPropagation();
		void move(m, e.key === "ArrowUp" ? -1 : 1, true);
	}

	/** "컨텍스트 400,000 · 최대 출력 4,096" (a picture model has no context size). */
	const limits = (m: ModelInfo) =>
		[m.imageGeneration ? "" : t("컨텍스트 {n}", { n: m.contextWindow.toLocaleString(localeTag()) }), t("최대 출력 {n}", { n: m.maxTokens.toLocaleString(localeTag()) })].filter(Boolean).join(" · ");
	/** The row's tooltip: abilities, then sizes ("채팅 · 추론 · 이미지 읽기 — 컨텍스트 400,000 · 최대 출력 4,096"). */
	const tipOf = (m: ModelInfo) => `${capsOf(m).map((c) => t(c.label)).join(" · ")}\n${limits(m)}`;
	const same = (m: ModelInfo) => !!sel && sel.provider === m.provider && rowOf(sel) === m.id;
	const sameValue = $derived(!!sel && !!value && sel.provider === value.provider && rowOf(sel) === rowOf(value));
	const selectedTier = $derived(spd !== undefined ? spd : sameValue ? tier : (info?.defaultServiceTier ?? null));
	/** the speed row: only where the saved choice keeps a speed, and only for a model that takes one (or has one saved) */
	const showsTier = $derived(!!tierApi && !!info && (takesTier(info) || !!selectedTier) && !info.imageGeneration);
	/**
	 * The composer's saves go out one by one, in order: a choice made while the previous one is still saving (a strength
	 * right after a model) waits its turn instead of being dropped. When the last one is done and any of them failed, the
	 * options go back to what the chat really holds.
	 */
	const queue = serialSaves((bad) => {
		failed = bad;
		if (bad) { sel = value; lvl = level; pin = pinned; spd = undefined; }
	});
	function apply(speed = selectedTier, inherit = false) {
		opening = undefined;
		if (!sel) return onpick(null);
		// built now, from what is on screen at this click, not when its turn comes
		const choice = { provider: sel.provider, model: sel.model, ...(!inherit && tierApi && (takesTier(info) || tier) ? { serviceTier: takesTier(info) ? speed : null } : {}), ...(shownLvl && reasoning ? { thinkingLevel: shownLvl } : {}), ...(auto && concreteOnly ? { accountPinned: pin && !isAutoModelId(sel.model) } : {}) };
		if (!concreteOnly) return onpick(choice);
		failed = false;
		void queue(() => onpick(choice));
	}
	function choose(m: ModelInfo) {
		if (!m.configured || m.available === false || same(m)) return;
		sel = { provider: m.provider, model: m.id };
		pin = false; // a model row (one for all accounts, or one account's) starts with the account picked automatically
		spd = undefined;
		// A model that names its own starting strength starts there; one that does not keeps the choice made here.
		if (m.defaultThinkingLevel) lvl = null;
		// No speed is sent: the chat (or draft) starts the new model at the speed a new chat with it would, the same rule as on the server.
		apply(null, true);
	}
	function unset() {
		if (!sel) return;
		sel = null;
		spd = undefined;
		apply();
	}
	function applyOption() {
		const inheritTier = spd === undefined && (concreteOnly || !sameValue);
		apply(spd !== undefined ? spd : selectedTier, inheritTier);
	}
	/** "auto" (whichever account can run it; a chat stays on its account when that one can) or one account's model id. */
	function account(id: string) {
		if (!sel || !auto) return;
		if (id === "auto") {
			if (!pin) return;
			pin = false;
			// a chat still on the account it is on: only the pin goes (a setting saves "any account" instead)
			if (concreteOnly && !isAutoModelId(sel.model)) return applyOption();
			sel = { provider: sel.provider, model: auto.id };
			return applyOption();
		}
		if (pin && sel.model === id) return;
		sel = { provider: sel.provider, model: id };
		pin = true;
		applyOption();
	}
	/** The account the chat runs on now, for "자동": its name when the chat is on one. */
	const runningOn = $derived(concreteOnly && sel && auto && !isAutoModelId(sel.model) ? accountChoices.find((m) => profileOf(m.id) === profileOf(sel!.model)) : undefined);
	const accountLabel = (m: ModelInfo) => m.accountName ?? m.account ?? profileOf(m.id);
	const accountOptions = $derived([
		{ value: "auto", label: runningOn ? t("자동 · 현재 {name}", { name: accountLabel(runningOn) }) : t("자동"), short: t("자동") },
		...accountChoices.map((m) => ({ value: m.id, label: accountLabel(m) })),
	]);
	function strength(l: ThinkingLevel) {
		if (l === shownLvl) return;
		lvl = l;
		applyOption();
	}
	function speed(s: ServiceTier | null) {
		spd = s;
		apply(s, false);
	}
</script>

{#snippet opt(m: ModelInfo, inFavs: boolean)}
	{@const fav = isFav(m)}
	<PickerOption tip={tipOf(m)} selected={same(m)} disabled={!m.configured || m.available === false} onclick={() => choose(m)}>
		<!-- the maker's mark in the text colour, whichever connection runs it: the connection is the group's logo and name -->
		{#snippet lead()}<ModelLogo {conn} icon={m.icon} provider={m.provider} model={m.id} size={20} />{/snippet}
		{#snippet name()}{rowName(m)}{/snippet}
		{#snippet meta()}{#if inFavs}<span class="via"><ConnectionLogo {conn} provider={providers.find((p) => p.id === m.provider) ?? { id: m.provider }} size={12} />{labels.get(key(m.provider, m.id))?.group}</span>{/if}{#if m.available === false}<span>{t("불러오지 못함")}</span>{:else if !m.configured}<span>{t("키 없음")}</span>{/if}{/snippet}
		{#snippet trailing()}
			{#if inFavs && movable}
				{@const i = starred.indexOf(m)}
				<button type="button" class="mv tap" tabindex="-1" disabled={i === 0} onclick={() => move(m, -1)} aria-label={t("{name} 위로 이동", { name: m.name })} aria-keyshortcuts="Alt+ArrowUp" title={`${t("위로")} (Alt+↑)`}>
					<Icon name="arrow-up" />
				</button>
				<button type="button" class="mv tap" tabindex="-1" disabled={i === starred.length - 1} onclick={() => move(m, 1)} aria-label={t("{name} 아래로 이동", { name: m.name })} aria-keyshortcuts="Alt+ArrowDown" title={`${t("아래로")} (Alt+↓)`}>
					<Icon name="arrow-down" />
				</button>
			{/if}
			{#if onfav}
				<button type="button" class="fav tap" class:on={fav} onclick={() => onfav(m.provider, m.id)} aria-pressed={fav} aria-label={t("{name} 즐겨찾기", { name: m.name })} title={fav ? t("즐겨찾기 해제") : t("즐겨찾기")}>
					<Icon name="star" />
				</button>
			{/if}
		{/snippet}
	</PickerOption>
{/snippet}

<!-- opened from the composer (over the page) or from settings: the top layer works for both -->
<!-- wide and tall on a desktop: long model names and account labels fit, and the reasoning/tier rows below leave room for more than a few rows (phones get the bottom sheet) -->
<PickerModal {closeShortcut} title={title ?? t("모델 선택")} width="l" maxHeight="820px" {onclose} bind:query={filter} placeholder={t("모델 검색")} empty={!starred.length && !shown.length ? concreteOnly && !filter ? t("선택할 모델이 없습니다. 연결 관리에서 모델 목록을 확인하세요.") : t("일치하는 모델이 없습니다") : undefined}>
	{#snippet list()}
		{#if allowUnset}
			<PickerOption selected={!sel} onclick={unset}>
				{#snippet name()}{unsetLabel ?? t("지정 안 함")}{/snippet}
				<!-- the star's width, so this row's check lines up with the model rows' -->
				{#snippet trailing()}{#if onfav}<span class="favslot" aria-hidden="true"></span>{/if}{/snippet}
			</PickerOption>
		{/if}
		{#if starred.length}
			<div class="pk-group"><span class="gstar"><Icon name="star" /></span>{t("즐겨찾기")}</div>
			<!-- display: contents, so the rows stay direct items of the list; the wrapper only catches Alt+arrows -->
			<!-- svelte-ignore a11y_no_static_element_interactions -->
			<div class="favs" bind:this={favEl} onkeydown={favKeys}>
				{#each starred as m (key(m.provider, m.id))}
					{@render opt(m, true)}
				{/each}
			</div>
		{/if}
		{#each shown as g (g.id)}
			<div class="pk-group"><ConnectionLogo {conn} provider={g.provider} size={14} />{g.name}{#if !g.configured} <Badge size="sm">{t("키 없음")}</Badge>{/if}</div>
			{#each g.models as m (m.id)}{@render opt(m, false)}{/each}
		{/each}
	{/snippet}

	{#snippet after()}
		{#if failed}<p class="section-label" role="alert">{t("모델 변경을 저장하지 못했습니다. 다시 선택하세요.")}</p>
		{:else if nextConnection}<p class="section-label">{t("다음 메시지는 선택한 연결에서 이전 대화를 이어갑니다.")}</p>
		{:else if nextTurn}<p class="section-label">{t("모델 변경은 다음 메시지부터 적용됩니다.")}</p>{/if}
		{#if (reasoning && sel) || showsTier || (auto && accountChoices.length)}
		<!-- the chosen model's options in one framed bar under the list, split into equal cells: the list keeps the dialog's
		     height; each cell opens its own short menu (what the choices mean sits at the menu's foot) -->
		<div class="optbar" role="group" aria-label={t("모델 옵션")}>
			{#if auto && accountChoices.length}
				<span class="acct-chip" title={pin && concreteOnly ? t("사용량 한도에 도달해도 다른 계정으로 전환하지 않습니다.") : undefined}>
					<Select cell size="sm" prefix={t("계정")} label={t("계정")} options={accountOptions} value={pin && sel ? sel.model : "auto"} onchange={account} autoopen={opening === "account"}
						note={concreteOnly ? t("자동은 설정에 지정한 계정 순서대로, 사용할 수 있는 계정에서 실행합니다. 계정을 고르면 한도에 도달해도 그 계정을 계속 사용합니다.") : t("자동은 설정에 지정한 계정 순서대로, 사용할 수 있는 계정에서 실행합니다. 계정을 고르면 그 계정에서 실행합니다.")} />
				</span>
			{/if}
			{#if reasoning && sel}
				<Select cell size="sm" prefix={t("추론")} label={t("추론 강도")} options={available.map((l) => ({ value: l, label: l, level: l }))} value={shownLvl ?? ""} onchange={(l) => strength(l as ThinkingLevel)} autoopen={opening === "level"} />
			{/if}
			{#if showsTier && info}
				{#key info.provider + ":" + info.id}<TierOptions cell api={tierApi} model={info.tierCatalogId ?? info.id} lookup={!!info.openRouterTiers || !!info.tierCatalogId} offered={info.serviceTiers} proxy={!info.openRouterTiers} cli={info.api === "acp"} value={selectedTier} onchange={speed} autoopen={opening === "tier"} />{/key}
			{/if}
		</div>
		{/if}
	{/snippet}

	{#snippet footerStart()}
		{#if onmanage}<button type="button" class="manage" onclick={() => { onclose(); onmanage(); }}><Icon name="settings" /> {t("연결 관리")}</button>{/if}
	{/snippet}
</PickerModal>

<style>
	.favslot {
		flex: none;
		width: 34px;
		height: 34px;
	}
	.fav {
		flex: none;
		display: grid;
		place-items: center;
		width: 34px;
		height: 34px;
		border-radius: 50%;
		color: var(--text-faint);
		opacity: 0;
		transition:
			opacity var(--motion-fast) var(--ease-std),
			color var(--motion-fast) var(--ease-std),
			scale var(--motion-fast) var(--ease);
	}
	:global(.pk-row:hover) .fav,
	.fav:focus-visible,
	.fav.on {
		opacity: 1;
	}
	@media (pointer: coarse) {
		.fav {
			opacity: 1;
		}
	}
	@media (hover: hover) {
		.fav:hover {
			color: var(--text);
		}
	}
	.fav:active {
		scale: 0.85;
	}
	.fav :global(svg) {
		width: 16px;
		height: 16px;
		stroke-width: 1.8;
		transition: fill var(--motion-fast) var(--ease-std);
	}
	.fav.on {
		color: var(--warn);
	}
	.fav.on :global(svg) {
		fill: currentColor;
	}
	.favs {
		display: contents;
	}
	/* reorder arrows: same reveal as the star, a step smaller so the star stays the row's main control */
	.mv {
		flex: none;
		display: grid;
		place-items: center;
		width: 28px;
		height: 28px;
		border-radius: 50%;
		color: var(--text-faint);
		opacity: 0;
		transition:
			opacity var(--motion-fast) var(--ease-std),
			color var(--motion-fast) var(--ease-std),
			scale var(--motion-fast) var(--ease);
	}
	:global(.pk-row:hover) .mv,
	:global(.pk-row:focus-within) .mv {
		opacity: 1;
	}
	@media (pointer: coarse) {
		.mv {
			opacity: 1;
		}
	}
	@media (hover: hover) {
		.mv:hover:not(:disabled) {
			color: var(--text);
		}
	}
	.mv:active:not(:disabled) {
		scale: 0.85;
	}
	.mv:disabled {
		color: var(--disabled-fg);
		pointer-events: none;
	}
	.mv :global(svg) {
		width: 14px;
		height: 14px;
		stroke-width: 1.8;
	}
	/* a favourite's connection, as its group would show it: the connection's logo, then its name */
	.via {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		vertical-align: top;
	}
	.gstar {
		flex: none;
		display: inline-flex;
		align-items: center;
	}
	.gstar :global(svg) {
		width: 12px;
		height: 12px;
		fill: currentColor;
		stroke-width: 1.8;
	}
	/* the option bar: one 32px frame the width of the list, equal cells with a short hairline between them, each cell's
	   "name choice ▾" centred in it (Select `cell`); one or two options share the width the same way */
	.optbar {
		flex: none;
		display: grid;
		grid-auto-flow: column;
		grid-auto-columns: minmax(0, 1fr);
		border: 1px solid var(--border);
		border-radius: var(--radius-control);
	}
	.optbar > :global(*) {
		border-radius: 0;
	}
	/* a short hairline between cells, like Segmented's */
	.optbar > :global(* + *) {
		position: relative;
	}
	.optbar > :global(* + *)::before {
		content: "";
		position: absolute;
		inset-block: 0;
		left: 0;
		width: 1px;
		height: 16px;
		margin-block: auto; /* the middle 16px of the cell */
		background: var(--border);
		pointer-events: none;
	}
	/* the outer cells round with the frame, so their hover fill and focus ring follow its corners (10px less the 1px border) */
	.optbar > :global(:first-child) {
		border-top-left-radius: calc(var(--radius-control) - 1px);
		border-bottom-left-radius: calc(var(--radius-control) - 1px);
	}
	.optbar > :global(:last-child) {
		border-top-right-radius: calc(var(--radius-control) - 1px);
		border-bottom-right-radius: calc(var(--radius-control) - 1px);
	}
	@media (hover: hover) {
		.optbar :global(button.trigger:hover:not(:disabled)) {
			background: var(--bg-hover);
		}
	}
	/* the account cell: a pinned account's email shortens inside its third */
	.acct-chip {
		display: flex;
		min-width: 0;
	}
	.manage {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		height: var(--control-h-sm);
		padding: 0 8px;
		margin-left: -8px; /* the glyph, not the button, on the footer's 16px gutter (rule 5): the title and the search field start there too */
		border-radius: var(--radius-control);
		color: var(--text-dim);
		font-size: var(--fs-sm);
		line-height: 20px;
		transition:
			background var(--motion-fast) var(--ease-std),
			color var(--motion-fast) var(--ease-std);
	}
	@media (hover: hover) {
		.manage:hover {
			color: var(--text);
			background: var(--bg-hover);
		}
	}
	.manage :global(svg) {
		width: 16px;
		height: 16px;
		stroke-width: 1.9;
	}
</style>
