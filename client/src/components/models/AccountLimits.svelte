<script lang="ts">
	import { t } from "../../lib/i18n";
	import { remainingLimits, type AccountLimits } from "../../lib/account-limits";

	let { name, reading, loading }: { name: string; reading?: AccountLimits; loading: boolean } = $props();
	const limits = $derived(remainingLimits(reading));
	const lowest = $derived(limits.reduce((a, b) => b.remaining < a.remaining ? b : a, limits[0]));
</script>

{#snippet meter(item: (typeof limits)[number])}
	<span class="meter" title={item.label}>
		<span class="period">{item.label}</span>
		<span class="track" aria-hidden="true"><span style:width={`${item.remaining}%`}></span></span>
		<span>{item.percent}</span>
	</span>
{/snippet}

{#if limits.length}
	<details class="account">
		<summary class="pk-group" title={name}>
			<span class="name">{name}</span>
			<span class="sr-only">{t("잔량")}</span>
			<span class="meters wide">{#each limits.slice(0, 2) as item}{@render meter(item)}{/each}{#if limits.length > 2}<span>+{limits.length - 2}</span>{/if}</span>
			<span class="meters compact">{@render meter(lowest)}</span>
		</summary>
		<div class="expanded">{#each limits as item}<div><span>{item.label}</span><span>{item.percent}</span></div>{/each}</div>
	</details>
{:else}
	<div class="pk-group"><span class="name" title={name}>{name}</span><span class="status">{loading ? t("잔량 조회 중…") : reading?.status === "auth" ? t("로그인 필요") : t("잔량 정보 없음")}</span></div>
{/if}

<style>
	summary { cursor: pointer; list-style: none; }
	summary::-webkit-details-marker { display: none; }
	.name, .period { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
	.meters, .status { margin-left: auto; flex: none; color: var(--text-dim); font-family: var(--font); letter-spacing: normal; text-transform: none; }
	.meters { display: flex; align-items: center; gap: 12px; font-variant-numeric: tabular-nums; }
	.meter { display: inline-flex; gap: 4px; align-items: center; }
	.period { max-width: 8ch; }
	.track { width: 28px; height: 4px; overflow: hidden; border-radius: 2px; background: var(--border-strong); }
	.track > span { display: block; height: 100%; background: var(--text-dim); border-radius: inherit; }
	.compact { display: none; }
	.expanded { padding: 4px 12px; color: var(--text-dim); font-size: var(--fs-xs); font-variant-numeric: tabular-nums; }
	.expanded > div { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; overflow-wrap: anywhere; }
	@media (max-width: 640px) { .wide { display: none; } .compact { display: flex; } }
</style>
