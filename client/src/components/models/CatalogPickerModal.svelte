<script lang="ts">
	import Button from "../ui/Button.svelte";
	import Icon from "../ui/Icon.svelte";
	import { t } from "../../lib/i18n";
	import { compact } from "../../lib/format";
	import { livePast } from "../../lib/minute-clock.svelte";
	import { openExternal } from "../../lib/tauri";
	import EmptyState from "../ui/EmptyState.svelte";
	import PickerModal from "../ui/PickerModal.svelte";
	import CapTags from "./CapTags.svelte";
	import PickerOption from "../ui/PickerOption.svelte";
	import type { CatalogInfo, CatalogModel } from "../../lib/types";

	/**
	 * Picks the OpenRouter model an upstream model corresponds to (used for its limits and reasoning strengths), or
	 * "manual" when there is none. Same shell as ModelPickerModal (PickerModal); a click picks, and the caller closes.
	 * `value`: the catalog id now in effect, or null for manual. `suggested` is shown first as the recommended match.
	 * `info` says how current the list is (the server fetches OpenRouter's own list and caches it), and `onrefresh`
	 * asks for a fresh one, so a model added upstream today can be picked without waiting for a release.
	 */
	let {
		catalog,
		info = null,
		refreshing = false,
		onrefresh,
		value,
		suggested,
		onpick,
		onclose,
	}: {
		catalog: CatalogModel[];
		info?: Omit<CatalogInfo, "models"> | null;
		refreshing?: boolean;
		onrefresh?: () => void;
		value: string | null;
		suggested?: CatalogModel;
		onpick: (choice: CatalogModel | null) => void;
		onclose: () => void;
	} = $props();

	/**
	 * One short line in the footer: where the list came from and how old it is. The reason a fetch failed goes in the
	 * tooltip instead of the line, so the line never ellipsizes the part that matters.
	 */
	const source = $derived.by(() => {
		if (!info) return "";
		if (!info.live) return t("서버에 포함된 목록");
		return t("OpenRouter 목록 · {ago} 갱신", { ago: livePast(info.updatedAt) });
	});
	/** The tooltip: the full story, including why a fetch failed. */
	const detail = $derived.by(() => {
		if (!info) return "";
		if (!info.error) return t("OpenRouter에서 목록을 다시 받아옵니다");
		return info.live
			? t("OpenRouter 목록을 불러오지 못했습니다: {error} · {ago} 목록", { error: info.error, ago: livePast(info.updatedAt) })
			: t("OpenRouter 목록을 불러오지 못했습니다: {error} · 서버에 포함된 목록", { error: info.error });
	});

	/** The model's own page on openrouter.ai (pricing, providers, description); ids are `vendor/model[:variant]`. */
	const pageUrl = (id: string) => `https://openrouter.ai/${encodeURI(id)}`;

	const LIMIT = 150;
	let filter = $state("");

	const q = $derived(filter.trim().toLowerCase());
	const hits = $derived(catalog.filter((c) => c.id !== suggested?.id && (!q || `${c.name} ${c.id}`.toLowerCase().includes(q))));
	const rows = $derived(hits.slice(0, LIMIT));
	const showSuggested = $derived(!!suggested && (!q || `${suggested.name} ${suggested.id}`.toLowerCase().includes(q)));

</script>

{#snippet opt(c: CatalogModel)}
	<PickerOption selected={value === c.id} onclick={() => onpick(c)}>
		{#snippet name()}<span class="wrap">{c.name.replace(/^[^:]+:\s*/, "")}</span>{/snippet}
		{#snippet meta()}
			<span class="facts wrap">
				<span class="mono">{c.id}</span>
				{#if !c.image}
					<span class="limits">
						<span>{t("컨텍스트 {n}", { n: compact(c.contextWindow) })}</span>
						<span>{t("최대 출력 {n}", { n: compact(c.maxTokens) })}</span>
					</span>
				{/if}
				<CapTags model={{ reasoning: c.reasoning, vision: c.vision, imageGeneration: c.image }} abilitiesOnly />
			</span>
		{/snippet}
		{#snippet trailing()}
			<button type="button" class="web tap" onclick={() => void openExternal(pageUrl(c.id))} aria-label={t("{name} OpenRouter 페이지 열기", { name: c.name })} data-tip={t("OpenRouter에서 보기")}>
				<Icon name="globe" />
			</button>
		{/snippet}
	</PickerOption>
{/snippet}

<PickerModal title={t("OpenRouter에서 찾은 모델")} {onclose} bind:query={filter} placeholder={t("모델 검색")} width="m" minList="200px">
	{#snippet footerStart()}
		{#if onrefresh}
			<button type="button" class="src" class:failed={info?.error && !refreshing} onclick={onrefresh} disabled={refreshing} data-tip={detail}>
				<Icon name="retry" />
				<span aria-live="polite">
					{#if refreshing}{t("불러오는 중…")}
					{:else}
						{#if info?.error}<strong>{t("목록을 불러오지 못했습니다")} · {t("다시 시도")}</strong>{/if}
						{source || t("새로고침")}
					{/if}
				</span>
			</button>
		{:else}
			<span class="src plain" data-tip={detail}>{source}</span>
		{/if}
	{/snippet}
	{#snippet list()}
		{#if !q || t("수동 입력").toLowerCase().includes(q)}
			<PickerOption selected={value === null} onclick={() => onpick(null)}>
				{#snippet name()}{t("수동 입력")}{/snippet}
				{#snippet meta()}<span class="wrap">{t("OpenRouter 정보 없이 한도와 기능을 직접 정합니다")}</span>{/snippet}
				<!-- the globe's width, so this row's check lines up with the model rows' -->
				{#snippet trailing()}<span class="webslot" aria-hidden="true"></span>{/snippet}
			</PickerOption>
		{:else if !rows.length && !showSuggested}
			<div class="empty" role="status">
				<EmptyState tone="plain" compact>{t("일치하는 모델이 없습니다")}</EmptyState>
				<Button size="sm" onclick={(e) => {
					filter = "";
					e.currentTarget.closest("[role=dialog]")?.querySelector<HTMLInputElement>(".pk-search")?.focus();
				}}>{t("검색어 지우기")}</Button>
			</div>
		{/if}
		{#if showSuggested && suggested}
			<div class="pk-group rec">{t("추천")}</div>
			{@render opt(suggested)}
		{/if}
		{#if rows.length}
			<div class="pk-group">OpenRouter</div>
			{#each rows as c (c.id)}{@render opt(c)}{/each}
			{#if hits.length > LIMIT}<EmptyState tone="plain" compact>{t("검색어를 더 입력해 좁혀 보세요 ({n}개 더 있음)", { n: hits.length - LIMIT })}</EmptyState>{/if}
		{/if}
	{/snippet}
</PickerModal>

<style>
	/* Override PickerOption's single-line inheritance only inside our own snippets. */
	.wrap {
		display: block;
		white-space: normal;
		overflow-wrap: anywhere;
	}
	.facts {
		display: flex;
		flex-direction: column;
		gap: 4px;
		color: var(--text-dim);
	}
	.limits {
		display: flex;
		flex-wrap: wrap;
		gap: 0 12px;
		font-variant-numeric: tabular-nums;
	}
	.pk-group.rec {
		color: var(--ok);
	}
	.empty {
		text-align: center;
	}
	.src strong {
		display: block;
		color: var(--warn);
		font-weight: 500;
	}
	.src.failed :global(svg) {
		color: var(--warn);
	}
	.src {
		display: inline-flex;
		align-items: center;
		gap: 8px;
		min-height: 36px;
		flex: 0 1 auto;
		min-width: 0;
		max-width: 260px;
		padding: 0;
		border: 0;
		background: none;
		font: inherit;
		font-size: var(--fs-xs);
		line-height: 20px;
		color: var(--text-faint);
		text-align: left;
	}
	button.src {
		cursor: pointer;
	}
	@media (hover: hover) {
		button.src:hover:not(:disabled) {
			color: var(--text-dim);
		}
	}
	button.src:disabled {
		cursor: default;
	}
	.src :global(svg) {
		flex: none;
		width: 14px;
		height: 14px;
	}
	/* the row's link to openrouter.ai: revealed on hover like the model picker's star, always shown on touch */
	.webslot,
	.web {
		flex: none;
		width: 36px;
		height: 36px;
	}
	.web {
		display: grid;
		place-items: center;
		border-radius: 50%;
		color: var(--text-faint);
		opacity: 0;
		transition:
			opacity var(--motion-fast) var(--ease-std),
			color var(--motion-fast) var(--ease-std),
			scale var(--motion-fast) var(--ease);
	}
	:global(.pk-row:hover) .web,
	:global(.pk-row:focus-within) .web {
		opacity: 1;
	}
	@media (pointer: coarse) {
		.web {
			opacity: 1;
		}
	}
	@media (hover: hover) {
		.web:hover {
			color: var(--text);
		}
	}
	.web:is(:active, :global([data-touch-press])) {
		scale: var(--press-scale, 0.94);
		background-color: var(--bg-press);
	}
	.web :global(svg) {
		width: 16px;
		height: 16px;
		stroke-width: 1.8;
	}
</style>
