<script lang="ts">
	import type { ActionId } from "../../lib/keys";
	import type { Api } from "../../lib/api";
	import { K, read, write } from "../../lib/persist";
	import type { AccountLimits as Reading } from "../../lib/account-limits";
	import AccountLimits from "./AccountLimits.svelte";
	import Switch from "../ui/Switch.svelte";
	import TierOptions from "./TierOptions.svelte";
	import { takesTier } from "../../lib/service-tier";
	import type { ServiceTier } from "../../lib/types";
	import { tick } from "svelte";
	import { localeTag, t } from "../../lib/i18n";
	import Ladder from "../ui/Ladder.svelte";
	import { collapseIn, collapseOut } from "../../lib/motion";
	import Icon from "../ui/Icon.svelte";
	import Badge from "../ui/Badge.svelte";
	import PickerModal from "../ui/PickerModal.svelte";
	import ModelLogo from "./ModelLogo.svelte";
	import PickerOption from "../ui/PickerOption.svelte";
	import { chatModelOptions } from "../../lib/chat-model-options";
	import { capsOf } from "../../lib/model-caps";
	import { THINKING_LEVELS, type ModelInfo, type ProviderInfo, type ThinkingLevel } from "../../lib/types";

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
		level?: ThinkingLevel | null;
		tier?: ServiceTier | null;
		tierApi?: Api | null;
		favs?: string[];
		allowUnset?: boolean;
		unsetLabel?: string;
		title?: string;
		onpick: (choice: { provider: string; model: string; thinkingLevel?: ThinkingLevel; serviceTier?: ServiceTier | null } | null) => void;
		/** Star a model; omit to hide the stars */
		onfav?: (provider: string, id: string) => void;
		/** Move a starred model up (`-1`) or down (`1`) past the next shown favorite (`visibleKeys`); omit to hide the arrows */
		onmove?: (provider: string, id: string, dir: -1 | 1, visibleKeys: string[]) => void;
		onmanage?: () => void;
		conn?: { baseUrl: string; token: string } | null;
		closeShortcut?: ActionId;
		onclose: () => void;
	} = $props();

	const levels: ThinkingLevel[] = [...THINKING_LEVELS];

	let saving = $state(false);
	let failed = $state(false);
	let filter = $state("");
	/** What is chosen now. Every click (model, strength, unset) is applied at once through `onpick`; the dialog stays open. */
	// svelte-ignore state_referenced_locally
	let sel = $state<{ provider: string; model: string } | null>(value);
	// svelte-ignore state_referenced_locally
	let lvl = $state<ThinkingLevel | null>(level);

	const key = (p: string, id: string) => `${p}\u0000${id}`;
	const providerName = (id: string) => providers.find((p) => p.id === id)?.name ?? id;
	const isFav = (m: ModelInfo) => favs.includes(key(m.provider, m.id));
	const options = $derived(concreteOnly ? chatModelOptions(models, providerName) : models.map(model => ({ model, name: model.name, groupId: model.provider, group: providerName(model.provider) })));
	const hasAccountLimits = $derived(!!tierApi && concreteOnly && options.some(o => o.groupId.includes("\0")));
	let showAccountLimits = $state(read<boolean>(K.pickerAccountLimits, false) === true);
	let readings = $state.raw<Map<string, Reading>>(new Map());
	let loadingLimits = $state(false);
	function toggleLimits(on: boolean) { showAccountLimits = on; write(K.pickerAccountLimits, on); }
	$effect(() => {
		const api = tierApi;
		readings = new Map();
		loadingLimits = !!api && hasAccountLimits && showAccountLimits;
		if (!api || !hasAccountLimits || !showAccountLimits) return;
		const controller = new AbortController();
		void api.scoped(controller.signal).acpUsage().then((limits) => {
			if (!controller.signal.aborted) readings = new Map(limits.map(q => [`acp-${q.agent}\0${q.profileId}`, q]));
		}).catch(() => { /* Missing/old/offline servers leave the picker usable. */ }).finally(() => {
			if (!controller.signal.aborted) loadingLimits = false;
		});
		return () => controller.abort();
	});
	const labels = $derived(new Map(options.map(o => [key(o.model.provider, o.model.id), o])));
	const rowName = (m: ModelInfo) => labels.get(key(m.provider, m.id))?.name ?? m.name;
	const matches = (m: ModelInfo) => !filter || `${labels.get(key(m.provider, m.id))?.group ?? providerName(m.provider)} ${m.name} ${m.id}`.toLowerCase().includes(filter.toLowerCase());
	const info = $derived(sel ? labels.get(key(sel.provider, sel.model))?.model : undefined);
	// Nothing picked: offer strengths only when some listed model reasons (the image model list has none).
	const reasoning = $derived(info ? info.reasoning : !concreteOnly && models.some((m) => m.reasoning));
	/** Only the strengths this model accepts. */
	const available = $derived<ThinkingLevel[]>(info?.thinkingLevels.length ? levels.filter((l) => info.thinkingLevels.includes(l)) : levels);
	/** The highlighted strength, moved to the nearest supported one when the model does not accept it. */
	const shownLvl = $derived.by<ThinkingLevel | null>(() => {
		// A model with reasoning always has a strength selected: when none was chosen yet, start at the model's own default.
		const want = lvl ?? (info?.reasoning ? (info.defaultThinkingLevel ?? "medium") : null);
		if (!want || available.includes(want)) return want;
		const i = levels.indexOf(want);
		return available.find((l) => levels.indexOf(l) >= i) ?? available[available.length - 1] ?? null;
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
			.map(([id, list]) => ({ id, name: names.get(id)!, configured: list.some((m) => m.configured), models: [...list].sort((a, b) => Number(a.available === false) - Number(b.available === false)) }))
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
	const same = (m: ModelInfo) => !!sel && sel.provider === m.provider && sel.model === m.id;
	const selectedTier = $derived(sel?.provider === value?.provider && sel?.model === value?.model ? tier : null);
	async function apply(speed = selectedTier, inherit = false) {
		if (!sel) return onpick(null);
		if (concreteOnly) { saving = true; failed = false; }
		try {
			const ok: unknown = await onpick({ provider: sel.provider, model: sel.model, ...(!inherit && tierApi && (takesTier(info) || tier) ? { serviceTier: takesTier(info) ? speed : null } : {}), ...(shownLvl && reasoning ? { thinkingLevel: shownLvl } : {}) });
			if (concreteOnly && ok === false) failed = true;
		} catch (e) {
			if (!concreteOnly) throw e;
			failed = true;
		} finally {
			if (concreteOnly) { saving = false; if (failed) { sel = value; lvl = level; } }
		}
	}
	function choose(m: ModelInfo) {
		if (saving || !m.configured || m.available === false || same(m)) return;
		sel = { provider: m.provider, model: m.id };
		// A model that names its own starting strength starts there; one that does not keeps the choice made here.
		if (m.defaultThinkingLevel) lvl = null;
		// No speed is sent: the chat (or draft) starts the new model at the speed a new chat with it would, the same rule as on the server.
		apply(null, true);
	}
	function unset() {
		if (!sel) return;
		sel = null;
		apply();
	}
	function strength(l: ThinkingLevel) {
		if (saving || l === shownLvl) return;
		lvl = l;
		apply();
	}
</script>

{#snippet opt(m: ModelInfo, inFavs: boolean)}
	{@const fav = isFav(m)}
	<PickerOption tip={tipOf(m)} selected={same(m)} disabled={saving || !m.configured || m.available === false} onclick={() => choose(m)}>
		{#snippet lead()}<ModelLogo {conn} icon={m.icon} provider={m.provider} model={m.id} size={20} colored={Boolean(m.icon)} />{/snippet}
		{#snippet name()}{rowName(m)}{/snippet}
		{#snippet meta()}{#if inFavs}<span>{labels.get(key(m.provider, m.id))?.group}</span>{/if}{#if m.available === false}<span>{t("불러오지 못함")}</span>{:else if !m.configured}<span>{t("키 없음")}</span>{/if}{/snippet}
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
				{#each starred as m, i (key(m.provider, m.id))}
					{@const o = labels.get(key(m.provider, m.id))}
					{#if hasAccountLimits && showAccountLimits && o?.groupId.includes("\0") && !shown.some(g => g.id === o.groupId) && !starred.slice(0, i).some(f => labels.get(key(f.provider, f.id))?.groupId === o.groupId)}
						<AccountLimits name={o.group} reading={readings.get(o.groupId)} loading={loadingLimits} />
					{/if}
					{@render opt(m, true)}
				{/each}
			</div>
		{/if}
		{#each shown as g (g.id)}
			{#if hasAccountLimits && showAccountLimits && g.configured && g.id.includes("\0")}
				<AccountLimits name={g.name} reading={readings.get(g.id)} loading={loadingLimits} />
			{:else}<div class="pk-group">{g.name}{#if !g.configured} <Badge size="sm">{t("키 없음")}</Badge>{/if}</div>{/if}
			{#each g.models as m (m.id)}{@render opt(m, false)}{/each}
		{/each}
	{/snippet}

	{#snippet after()}
		{#if failed}<p class="section-label" role="alert">{t("모델 변경을 저장하지 못했습니다. 다시 선택하세요.")}</p>
		{:else if nextConnection}<p class="section-label">{t("다음 메시지는 선택한 연결에서 이전 대화를 이어갑니다.")}</p>
		{:else if nextTurn}<p class="section-label">{t("모델 변경은 다음 메시지부터 적용됩니다.")}</p>{/if}
		{#if reasoning}
		<div class="sec" in:collapseIn out:collapseOut>
			<div class="section-label">{t("추론 강도")}</div>
			<Ladder label={t("추론 강도")} options={available.map((l) => ({ id: l, label: l, level: l }))} value={shownLvl} disabled={!sel} onchange={strength} />
		</div>
		{/if}
		{#if tierApi && info && (takesTier(info) || selectedTier) && !info.imageGeneration}
			{#key info.provider + ":" + info.id}<TierOptions api={tierApi} model={info.tierCatalogId ?? info.id} lookup={!!info.openRouterTiers || !!info.tierCatalogId} offered={info.serviceTiers} proxy={!info.openRouterTiers} value={selectedTier} onchange={apply} />{/key}
		{/if}
	{/snippet}

	{#snippet footerStart()}
		{#if hasAccountLimits}<span class="limits-toggle">{t("계정 잔량")} <Switch label={t("계정 잔량 표시")} checked={showAccountLimits} onchange={toggleLimits} /></span>{/if}
		{#if onmanage}<button type="button" class="manage" onclick={() => { onclose(); onmanage(); }}><Icon name="settings" /> {t("연결 관리")}</button>{/if}
	{/snippet}
</PickerModal>

<style>
	.limits-toggle { display: inline-flex; align-items: center; gap: 8px; margin-right: 8px; color: var(--text-dim); font-size: var(--fs-sm); }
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
	.sec {
		flex: none;
		display: flex;
		flex-direction: column;
		gap: 4px;
		transition: opacity var(--motion-fast) var(--ease-std);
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
