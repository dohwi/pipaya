<script lang="ts">
	import { t } from "../../lib/i18n";
	import { remainingLimits, type AccountLimits } from "../../lib/account-limits";

	let { name, reading, loading, problem = "", onretry, card = false }: { name: string; reading?: AccountLimits; loading: boolean; problem?: string; onretry?: () => void; card?: boolean } = $props();
	const limits = $derived(remainingLimits(reading));
	const lowest = $derived(limits.reduce((a, b) => b.remaining < a.remaining ? b : a, limits[0]));
</script>

{#if limits.length}
	<details class="account">
		<summary class="pk-group" class:card title={name}>
			<span class="name">{name}</span>
			<span class="sr-only">{t("잔량")} · {lowest.label}</span>
			<span class="percent" title={`${lowest.label} · ${lowest.percent}`}>{lowest.percent}</span>
		</summary>
		<div class="expanded">{#each limits as item}<div><span>{item.label}</span><span>{item.percent}</span></div>{/each}</div>
	</details>
{:else}
	<div class="pk-group" class:card><span class="name" title={name}>{name}</span><span class="status">{loading ? t("잔량 조회 중…") : problem || (reading?.status === "auth" ? t("로그인 필요") : reading?.status === "error" ? t("CLI 잔량 조회 실패") : t("잔량 정보 없음"))}</span>{#if !loading && onretry}<button class="retry" type="button" aria-label={t("잔량 다시 조회")} onclick={onretry}>{t("다시 시도")}</button>{/if}</div>
{/if}

<style>
	.card { display: flex; align-items: center; gap: 8px; font-size: var(--fs-xs); }
	.retry { flex: none; color: var(--text-dim); font-size: var(--fs-xs); }
	summary { cursor: pointer; list-style: none; }
	summary::-webkit-details-marker { display: none; }
	.name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
	.percent, .status { margin-left: auto; flex: none; color: var(--text-dim); font-family: var(--font); letter-spacing: normal; text-transform: none; }
	.percent { font-variant-numeric: tabular-nums; }
	.expanded { padding: 4px 12px; color: var(--text-dim); font-size: var(--fs-xs); font-variant-numeric: tabular-nums; }
	.card + .expanded { padding-right: 0; }
	.expanded > div { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; overflow-wrap: anywhere; }
</style>
