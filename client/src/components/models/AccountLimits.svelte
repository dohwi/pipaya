<script lang="ts">
	import { t } from "../../lib/i18n";
	import { remainingLimits, type AccountLimits } from "../../lib/account-limits";

	let { reading, loading }: { reading?: AccountLimits; loading: boolean } = $props();
	const lines = $derived(remainingLimits(reading));
</script>

<div class="limits">
	{#if lines.length}
		<span>{t("잔량")} · {lines.slice(0, 2).join(" / ")}</span>
		{#if lines.length > 2}
			<details><summary>{t("{n}개 한도 더 보기", { n: lines.length - 2 })}</summary>{lines.slice(2).join(" / ")}</details>
		{/if}
	{:else if loading}{t("잔량 조회 중…")}
	{:else if reading?.status === "auth"}{t("로그인 필요")}
	{:else}{t("잔량 정보 없음")}{/if}
</div>

<style>
	.limits { margin: 0 12px 4px; color: var(--text-dim); font-size: var(--fs-xs); line-height: 1.5; overflow-wrap: anywhere; font-variant-numeric: tabular-nums; }
	summary { cursor: pointer; }
</style>
