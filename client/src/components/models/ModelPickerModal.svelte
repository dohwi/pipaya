<script lang="ts">
	import { favoriteMoveKey } from "../../lib/composer/input-keys";
	import { ariaShortcut, shortcutTitle, type ActionId } from "../../lib/keys";
	import { accountUsage } from "../../lib/account-limit-view.svelte";
	import { Api } from "../../lib/api";
	import TierOptions from "./TierOptions.svelte";
	import { takesTier } from "../../lib/service-tier";
	import type { ServiceTier } from "../../lib/types";
	import { tick } from "svelte";
	import { localeTag, t } from "../../lib/i18n";
	import Button from "../ui/Button.svelte";
	import Icon from "../ui/Icon.svelte";
	import Badge from "../ui/Badge.svelte";
	import PickerModal from "../ui/PickerModal.svelte";
	import ModelLogo from "./ModelLogo.svelte";
	import PickerOption from "../ui/PickerOption.svelte";
	import { isAcpProvider } from "../../lib/agent-family";
	import { chatModelOptions, modelGroups, withModelLimits } from "../../lib/chat-model-options";
	import Select from "../ui/Select.svelte";
	import Segmented from "../ui/Segmented.svelte";
	import { autoModelFor, cliValue, isAutoModelId, profileOf } from "../../lib/acp-auto";
	import { capsOf } from "../../lib/model-caps";
	import { serialSaves } from "../../lib/serial-saves";
	import { availableThinkingLevels, clampThinkingLevel, thinkingLabel } from "../../lib/thinking";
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
		concreteOnly = false, nextTurn = false, nextConnection = false, retrying = false,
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
		onmanage, onadd,
		conn = null,
		closeShortcut,
		onclose,
	}: {
		concreteOnly?: boolean; nextTurn?: boolean; nextConnection?: boolean; retrying?: boolean;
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
		onpick: (choice: { provider: string; model: string; thinkingLevel?: ThinkingLevel; serviceTier?: ServiceTier | null; accountPinned?: boolean } | null) => unknown;
		/** Star a model; omit to hide the stars */
		onfav?: (provider: string, id: string) => void;
		/** Move a starred model up (`-1`) or down (`1`) past the next shown favorite (`visibleKeys`); omit to hide the arrows */
		onmove?: (provider: string, id: string, dir: -1 | 1, visibleKeys: string[]) => void;
		onadd?: () => void;
		onmanage?: (provider?: string) => void;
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
	// list what cannot be chosen now (disabled). An account's own "the CLI picks" entry is never listed
	const catalog = $derived(chatModelOptions(models, providerName, { all: !concreteOnly, includeUnavailable: true }));
	const usage = accountUsage(() => {
		if (!models.some(m => isAcpProvider(m.provider))) return null;
		return tierApi ?? (conn ? new Api(conn) : null);
	});
	const options = $derived(withModelLimits(catalog, usage.readings));
	const labels = $derived(new Map(options.map(o => [key(o.model.provider, o.model.id), o])));
	const blocked = (m: ModelInfo) => labels.get(key(m.provider, m.id))?.blocked;
	const rowName = (m: ModelInfo) => labels.get(key(m.provider, m.id))?.name ?? m.name;
	const matches = (m: ModelInfo) => !filter || `${labels.get(key(m.provider, m.id))?.group ?? providerName(m.provider)} ${m.name} ${m.id}`.toLowerCase().includes(filter.toLowerCase());
	/**
	 * The CLI model chosen for "any account" (one row for all accounts of the CLI), and the accounts that offer it: the
	 * account is then an option below ("자동", or one account: the chat stays on it, a setting saves that account's model).
	 */
	const auto = $derived(sel ? (isAutoModelId(sel.model) ? models.find((m) => m.provider === sel!.provider && m.id === sel!.model) : autoModelFor(models, sel)) : undefined);
	const accountChoices = $derived(auto ? labels.get(key(auto.provider, auto.id))?.ready ?? [] : []);
	/** A legacy or disabled auto entry can be represented by a concrete row instead. */
	const rowOf = (s: { provider: string; model: string } | null) => {
		if (!s || !isAcpProvider(s.provider)) return s?.model;
		return options.find(o => o.model.provider === s.provider && cliValue(o.model.id) === cliValue(s.model))?.model.id ?? s.model;
	};
	// a chat on an account's model whose row stands for every account: that model's own settings (its account's strengths)
	const info = $derived(sel ? (labels.get(key(sel.provider, sel.model))?.model ?? models.find((m) => m.provider === sel!.provider && m.id === sel!.model)) : undefined);
	const selectedRow = $derived(sel ? labels.get(key(sel.provider, rowOf(sel) ?? sel.model)) : undefined);
	const currentUnavailable = $derived(!!auto && !!info && !info.acpAuto && !accountChoices.some(m => m.id === info?.id));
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

	const groups = $derived(modelGroups(options.filter(o => !o.blocked), localeTag()));
	const unavailable = $derived(options.filter(o => o.blocked && matches(o.model)).map(o => o.model));
	const shown = $derived(groups.map((g) => ({ ...g, models: g.models.filter((m) => !isFav(m) && matches(m)) })).filter((g) => g.models.length));
	const starred = $derived(favs.map((k) => labels.get(k)?.model).filter((m): m is ModelInfo => !!m && !blocked(m) && matches(m)));
	/** Arrows only when there is an order to change: two or more favorites on screen. */
	const moveUpKey = favoriteMoveKey("Up");
	const moveDownKey = favoriteMoveKey("Down");
	const movable = $derived(!!onmove && !!onfav && starred.length > 1);
	let editing = $state(false);
	let marker = $state<HTMLElement>();
	let tucked = $state(false);
	// Only user navigation counts: opening the picker can centre a late-arriving favourite.
	$effect(() => {
		const list = marker?.closest<HTMLElement>(".pk-list");
		void filter;
		tucked = false;
		if (!list) return;
		let anchor: number | undefined;
		const start = () => { anchor ??= list.scrollTop; };
		const keys = (e: KeyboardEvent) => {
			if (e.key === "Tab") tucked = false;
			else start();
		};
		const scroll = () => {
			if (anchor === undefined) return;
			const top = Math.max(0, list.scrollTop);
			if (tucked) {
				anchor = Math.max(anchor, top);
				if (top > 0 && anchor - top < 12) return;
				tucked = false;
			} else {
				anchor = Math.min(anchor, top);
				if (top - anchor < 32) return;
				// Don't let a growing viewport clamp scrollTop and reverse the animation.
				const panel = list.closest(".pk-body")?.querySelector<HTMLElement>(".option-panel");
				if (!panel || panel.matches(":focus-within") || list.scrollHeight - list.clientHeight - top < panel.offsetHeight + 12) return;
				tucked = true;
			}
			anchor = top;
		};
		const controller = new AbortController();
		const options = { passive: true, signal: controller.signal };
		for (const event of ["wheel", "pointerdown", "touchstart"]) list.addEventListener(event, start, options);
		list.addEventListener("keydown", keys, options);
		list.addEventListener("scroll", scroll, options);
		return () => controller.abort();
	});
	const noModels = $derived(concreteOnly && !options.length);
	const hasAccount = $derived(!!auto && accountChoices.length > 0);
	const hasLevel = $derived(!!reasoning && !!sel);

	// The server can deliver favourites after the catalogue. Follow the opening selection
	// until the user starts navigating, without stealing focus from the search field.
	let browsing = false;
	$effect(() => {
		const list = marker?.closest(".pk-list");
		if (!list || browsing || filter) return;
		void starred;
		void shown;
		const stop = () => { browsing = true; };
		const events = ["pointerdown", "wheel", "keydown", "touchstart"];
		for (const event of events) list.addEventListener(event, stop, { passive: true });
		const frame = requestAnimationFrame(() => {
			const row = list.querySelector(".pk-row.sel");
			if (!row || browsing) return;
			const top = row.getBoundingClientRect().top - list.getBoundingClientRect().top;
			if (top < 48 || top + row.clientHeight > list.clientHeight - 48) list.scrollTop += top - (list.clientHeight - row.clientHeight) / 2;
		});
		return () => {
			cancelAnimationFrame(frame);
			for (const event of events) list.removeEventListener(event, stop);
		};
	});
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
	const paid = $derived(selectedTier === "priority" || selectedTier === "ultrafast");
	/**
	 * Saves go out one by one, in order: a choice made while the previous one is still saving (a strength
	 * right after a model) waits its turn instead of being dropped. When the last one is done and any of them failed, the
	 * options go back to what is really saved.
	 */
	const queue = serialSaves((bad) => {
		failed = bad;
		if (bad) { sel = value; lvl = level; pin = concreteOnly ? pinned : !!value && !isAutoModelId(value.model); spd = undefined; }
	});
	function apply(speed = selectedTier, inherit = false) {
		opening = undefined;
		failed = false;
		if (!sel) return void queue(() => onpick(null));
		if (selectedRow?.blocked) return;
		// built now, from what is on screen at this click, not when its turn comes
		const choice = { provider: sel.provider, model: sel.model, ...(!inherit && tierApi && (takesTier(info) || tier) ? { serviceTier: takesTier(info) ? speed : null } : {}), ...(shownLvl && reasoning ? { thinkingLevel: shownLvl } : {}), ...(auto && concreteOnly ? { accountPinned: pin && !isAutoModelId(sel.model) } : {}) };
		void queue(() => onpick(choice));
	}
	function choose(m: ModelInfo) {
		if (!m.configured || m.available === false || blocked(m)) return;
		tucked = false;
		// Reselecting the current model can recover from a spent account via Auto.
		if (same(m) && !currentUnavailable) return;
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
		if (!sel || !auto || !accountChoices.length) return;
		if (id === "auto") {
			if (!pin) return;
			pin = false;
			// a chat still on the account it is on: only the pin goes (a setting saves "any account" instead)
			if (concreteOnly && !currentUnavailable && !isAutoModelId(sel.model)) return applyOption();
			sel = { provider: sel.provider, model: auto.id };
			return applyOption();
		}
		if (!accountChoices.some(m => m.id === id) || (pin && sel.model === id)) return;
		sel = { provider: sel.provider, model: id };
		pin = true;
		applyOption();
	}
	/** The account the chat runs on now, for "자동": its name when the chat is on one. */
	const runningOn = $derived(concreteOnly && sel && auto && !isAutoModelId(sel.model) ? accountChoices.find((m) => profileOf(m.id) === profileOf(sel!.model)) : undefined);
	const accountLabel = (m: ModelInfo) => m.accountName ?? m.account ?? profileOf(m.id);
	const accountOptions = $derived([
		{ value: "auto", label: runningOn ? t("자동 · 현재 {name}", { name: accountLabel(runningOn) }) : t("자동"), short: t("자동") },
		...accountChoices.map((m) => ({ value: m.id, label: concreteOnly ? t("{name}에 고정", { name: accountLabel(m) }) : accountLabel(m) })),
		// Preserve the label of an existing pin without offering it as a new choice.
		...(pin && info && currentUnavailable ? [{ value: info.id, label: accountLabel(info), disabled: true }] : []),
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
	{@const reason = blocked(m)}
	<PickerOption tip={tipOf(m)} selected={!reason && same(m)} disabled={!!reason} onclick={() => choose(m)}>
		<!-- the maker's mark in the text colour, whichever connection runs it: the group heading says where it runs -->
		{#snippet lead()}<ModelLogo {conn} icon={m.icon} provider={m.provider} model={m.id} size={20} />{/snippet}
		{#snippet name()}{rowName(m)}{/snippet}
		{#snippet meta()}
			{#if inFavs || reason}{[reason && t(reason), labels.get(key(m.provider, m.id))?.group].filter(Boolean).join(" · ")}{/if}
		{/snippet}
		{#snippet trailing()}
			{#if inFavs && movable}
				{@const i = starred.indexOf(m)}
				<button type="button" class="mv tap" class:editing tabindex={editing ? 0 : -1} disabled={i === 0} onclick={() => move(m, -1)} aria-label={t("{name} 위로 이동", { name: m.name })} aria-keyshortcuts={ariaShortcut(i > 0 ? moveUpKey : "")} data-tip={shortcutTitle(t("위로"), i > 0 ? moveUpKey : "")}>
					<Icon name="arrow-up" />
				</button>
				<button type="button" class="mv tap" class:editing tabindex={editing ? 0 : -1} disabled={i === starred.length - 1} onclick={() => move(m, 1)} aria-label={t("{name} 아래로 이동", { name: m.name })} aria-keyshortcuts={ariaShortcut(i < starred.length - 1 ? moveDownKey : "")} data-tip={shortcutTitle(t("아래로"), i < starred.length - 1 ? moveDownKey : "")}>
					<Icon name="arrow-down" />
				</button>
			{/if}
			{#if onfav}
				<button type="button" class="fav tap" class:on={fav} onclick={() => onfav(m.provider, m.id)} aria-pressed={fav} aria-label={t("{name} 즐겨찾기", { name: m.name })} data-tip={fav ? t("즐겨찾기 해제") : t("즐겨찾기")}>
					<Icon name="star" />
				</button>
			{/if}
		{/snippet}
	</PickerOption>
{/snippet}

<!-- opened from the composer (over the page) or from settings: the top layer works for both -->
<!-- Fit the list and options up to the desktop cap; phones use the shared roomy sheet. -->
<PickerModal {closeShortcut} title={title ?? t("모델 선택")} width={noModels ? "m" : "min(var(--modal-w-l), 560px)"} {onclose} bind:query={filter} placeholder={t("모델 검색")} empty={!noModels && !starred.length && !shown.length && !unavailable.length ? t("일치하는 모델이 없습니다") : undefined}>
	{#snippet list()}
		<span class="picker-marker" class:empty={noModels} bind:this={marker} hidden></span>
		{#if noModels}
			<div class="no-models">
				<p class="section-label">{t("선택할 모델이 없습니다.")}</p>
				{#if onadd}<Button size="sm" variant="primary" onclick={() => { onclose(); onadd?.(); }}><Icon name="plus" /> {t("연결 추가")}</Button>{/if}
			</div>
		{/if}
		{#if allowUnset}
			<PickerOption selected={!sel} onclick={unset}>
				{#snippet name()}{unsetLabel ?? t("지정 안 함")}{/snippet}
			</PickerOption>
		{/if}
		{#if starred.length}
			<div class="pk-group">
				{t("즐겨찾기")}
				{#if movable}<button class="order" type="button" aria-pressed={editing} onclick={() => (editing = !editing)}>{editing ? t("완료") : t("순서 편집")}</button>{/if}
			</div>
			<!-- Keep the saved order, including Alt+arrow reordering. -->
			<!-- svelte-ignore a11y_no_static_element_interactions -->
			<div class="model-rows" bind:this={favEl} onkeydown={favKeys}>
				{#each starred as m (key(m.provider, m.id))}
					{@render opt(m, true)}
				{/each}
			</div>
		{/if}
		{#each shown as g (g.id)}
			<div class="pk-group">{g.name}</div>
			<div class="model-rows">
				{#each g.models as m (m.id)}{@render opt(m, false)}{/each}
			</div>
		{/each}
		{#if unavailable.length}
			<div class="pk-group">{t("선택 불가")}</div>
			<div class="model-rows unavailable">
				{#each unavailable as m (key(m.provider, m.id))}{@render opt(m, false)}{/each}
			</div>
		{/if}
	{/snippet}

	{#snippet after()}
		{#if failed}<p class="section-label" role="alert">{t("모델 변경을 저장하지 못했습니다. 다시 선택하세요.")}</p>
		{:else if nextConnection}<p class="section-label">{t("다음 메시지는 선택한 연결에서 이전 대화를 이어갑니다.")}</p>
		{:else if retrying}<p class="section-label">{t("재시도 중입니다. 호환되는 모델로 변경하면 현재 요청을 새 모델로 다시 시도합니다.")}</p>
		{:else if nextTurn}<p class="section-label">{t("모델 변경은 다음 메시지부터 적용됩니다.")}</p>{/if}
		{#if !selectedRow?.blocked && (hasLevel || showsTier || hasAccount)}
		<div class="option-panel" class:tucked inert={tucked}>
			<div class="option-clip">
				<div class="opts" role="group" aria-label={t("모델 옵션")}>
					{#if auto && accountChoices.length}
						<span class="opt-label" data-tip={pin && concreteOnly ? t("사용량 한도에 도달해도 다른 계정으로 전환하지 않습니다.") : undefined}>{t("계정")}</span>
						<div class="acct">
							<Select size="sm" label={t("계정")} options={accountOptions} value={pin && sel ? sel.model : "auto"} onchange={account} autoopen={opening === "account"}
								note={concreteOnly ? t("자동은 설정에 지정한 계정 순서대로, 사용할 수 있는 계정에서 실행합니다. 계정을 고르면 한도에 도달해도 그 계정을 계속 사용합니다.") : t("자동은 설정에 지정한 계정 순서대로, 사용할 수 있는 계정에서 실행합니다. 계정을 고르면 그 계정에서 실행합니다.")} />
							{#if pin && sel}<Badge size="sm" tone="warn">{t("계정 고정")}</Badge>{/if}
						</div>
					{/if}
					{#if reasoning && sel}
						<span class="opt-label">{t("추론")}</span>
						<Segmented scale size="sm" label={t("추론 강도")} options={available.map(id => ({ id, label: thinkingLabel(id), level: id }))} value={shownLvl} onchange={strength} autofocus={opening === "level"} />
					{/if}
					{#if showsTier && info}
						{#key info.provider + ":" + info.id}<TierOptions inline label={t("속도")} api={tierApi} model={info.tierCatalogId ?? info.id} lookup={!!info.openRouterTiers || !!info.tierCatalogId} offered={info.serviceTiers} proxy={!info.openRouterTiers} cli={info.api === "acp"} value={selectedTier} onchange={speed} autoopen={opening === "tier"} />{/key}
					{/if}
				</div>
			</div>
		</div>
		{#if tucked && showsTier && paid}<small class="hint">{info?.api === "acp" ? t("요금제에 따라 사용량이 더 빨리 줄 수 있습니다.") : t("고속 등급은 추가 요금이 들 수 있습니다.")}</small>{/if}
		{/if}
	{/snippet}

	{#snippet footerStart()}
		{#if onmanage}<button type="button" class="manage" onclick={() => { onclose(); onmanage(sel?.provider); }}><Icon name="settings" /> {t("연결 관리")}</button>{/if}
	{/snippet}
</PickerModal>

<style>
	:global(.pk-body):has(.picker-marker.empty) :global(.pk-search-wrap),
	:global(.pk-body):has(.picker-marker) + :global(footer > button:last-child),
	:global(.pk-body):has(.picker-marker) + :global(footer:not(:has(.manage))) { display: none; }
	:global(.pk-items):has(> .picker-marker) > :global(.pk-group:nth-child(2)) {
		margin-top: 0;
		padding-top: 4px;
		border-top: none;
	}
	.no-models {
		display: grid;
		justify-items: center;
		gap: 12px;
		padding-block: 24px;
	}
	.order { display: none; }
	@media (pointer: coarse) {
		.order {
			display: block;
			margin-left: auto;
			min-height: 40px;
			min-width: 44px;
			padding-inline: 8px;
			color: var(--text);
		}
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
	.fav:is(:active, :global([data-touch-press])) {
		scale: var(--press-scale, 0.94);
		background-color: var(--bg-press);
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
	.unavailable :global(.pk-opt .lead),
	.unavailable .fav.on {
		color: var(--disabled-fg);
		filter: grayscale(1);
	}
	.model-rows {
		display: flex;
		flex-direction: column;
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
		.mv { display: none; }
		.mv.editing { display: grid; width: 44px; height: 44px; opacity: 1; }
	}
	@media (hover: hover) {
		.mv:hover:not(:disabled) {
			color: var(--text);
		}
	}
	.mv:is(:active, :global([data-touch-press])):not(:disabled) {
		scale: var(--press-scale, 0.94);
		background-color: var(--bg-press);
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
	.option-panel {
		flex: none;
		display: grid;
		grid-template-rows: 1fr;
		margin-top: -4px; /* 8px after the note instead of the body’s 12px gap */
		transition: grid-template-rows var(--motion-normal) var(--ease), opacity var(--motion-normal) var(--ease), margin-top var(--motion-normal) var(--ease);
	}
	.option-panel.tucked {
		grid-template-rows: 0fr;
		margin-top: -12px; /* remove the empty panel’s flex gap */
		opacity: 0;
		transition-duration: var(--motion-fast);
	}
	.option-clip { min-height: 0; overflow: clip; }
	@media (prefers-reduced-motion: reduce) {
		.option-panel { transition: none; }
	}

	/* One label column and one shared track, regardless of the number of choices. */
	.opts {
		flex: none;
		container-type: inline-size;
		display: grid;
		grid-template-columns: minmax(40px, max-content) minmax(0, 1fr);
		align-items: center;
		gap: 8px 16px;
		padding-top: 12px;
		border-top: 1px solid var(--border);
	}
	.opts :global(.opt-label), .opts :global(.seg.scale > button) {
		font-weight: 500;
	}
	.opts :global(.opt-label) {
		font-size: var(--fs-md);
		line-height: 20px;
		color: var(--text);
		white-space: nowrap;
	}
	/* Size the controls together, but let dense scales keep their own narrow-track rules. */
	.opts :global(.seg.scale), .acct {
		--control-h-sm: var(--control-h);
	}
	@container (min-width: 440px) {
		.opts :global(.seg.scale > button) { font-size: var(--fs-base); }
	}
	@container (min-width: 272px) and (max-width: 439px) {
		.opts :global(.seg.scale:not(:has(button:nth-of-type(6))) > button) { font-size: var(--fs-md); }
	}
	.acct {
		min-width: 0;
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: var(--dlg-gap-sm);
	}
	@media (max-width: 520px) {
		.opts {
			grid-template-columns: max-content minmax(0, 1fr);
			column-gap: 12px;
		}
	}
	@container (max-width: 320px) {
		/* At the smallest widths put the names above the bars rather than clip a choice. */
		.opts > :global(*) {
			grid-column: 1 / -1;
		}
	}
	.manage {
		display: inline-flex;
		align-items: center;
		gap: 8px;
		height: var(--control-h);
		padding: 0 8px;
		margin-left: -8px; /* the glyph, not the button, on the footer's 16px gutter (rule 5): the title and the search field start there too */
		border-radius: var(--radius-control);
		color: var(--text-dim);
		font-size: var(--fs-md);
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
