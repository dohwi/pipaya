<script lang="ts">
	import { t } from "../../lib/i18n";
	import { fullTime } from "../../lib/format";
	import { limitPools, remainingLimits, resetLabel, type AccountLimits } from "../../lib/account-limits";

	/**
	 * One account's plan limits: a header row with the tightest remaining percentage and a thin bar, opened into one
	 * gauge per window (per pool when the CLI keeps several) with when it fills up again.
	 */
	let { name, reading, loading, problem = "", onretry, card = false }: { name: string; reading?: AccountLimits; loading: boolean; problem?: string; onretry?: () => void; card?: boolean } = $props();
	const limits = $derived(remainingLimits(reading));
	const lowest = $derived(limits.reduce((a, b) => b.remaining < a.remaining ? b : a, limits[0]));
	const pools = $derived(limitPools(limits));
	// reset countdowns move by minutes: one shared clock, re-read every half minute while shown
	let now = $state(Date.now());
	$effect(() => {
		if (!limits.some(l => l.resetsAt !== null)) return;
		const timer = setInterval(() => (now = Date.now()), 30_000);
		return () => clearInterval(timer);
	});
</script>

{#if limits.length}
	<details class="account">
		<summary class="pk-group" class:card title={name}>
			<span class="name">{name}</span>
			<span class="sr-only">{t("잔량")} · {lowest.label}</span>
			<span class="mini" aria-hidden="true">{#each limits.slice(0, 4) as l}<span class="track"><span class="fill" data-tone={l.tone} style:width="{l.remaining}%"></span></span>{/each}</span>
			<span class="percent" data-tone={lowest.tone} title={`${lowest.label} · ${lowest.percent}`}>{lowest.percent}</span>
		</summary>
		<div class="expanded">
			{#each pools as pool}
				{#if pool.group && pools.length > 1}<div class="pool">{pool.group}</div>{/if}
				{#each pool.items as item}
					{@const reset = resetLabel(item.resetsAt, now)}
					<div class="gauge">
						<div class="line">
							<span class="label">{pools.length > 1 ? item.window : item.label}</span>
							{#if reset && item.resetsAt}<span class="reset" title={fullTime(item.resetsAt)}>{t("{when} 초기화", { when: reset })}</span>{/if}
							<span class="value" data-tone={item.tone}>{item.percent}</span>
						</div>
						<div class="track" role="meter" aria-label={`${item.label} ${t("잔량")}`} aria-valuemin="0" aria-valuemax="100" aria-valuenow={item.remaining}><span class="fill" data-tone={item.tone} style:width="{item.remaining}%"></span></div>
					</div>
				{/each}
			{/each}
		</div>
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
	.percent, .status { flex: none; color: var(--text-dim); font-family: var(--font); letter-spacing: normal; text-transform: none; }
	.status { margin-left: auto; }
	.percent { min-width: 40px; text-align: right; font-variant-numeric: tabular-nums; }
	/* one short bar per window beside the name: the header reads at a glance without opening it */
	.mini { margin-left: auto; flex: none; display: flex; flex-direction: column; gap: 2px; width: 48px; }
	.mini .track { height: 2px; }
	.track { display: block; overflow: hidden; height: 4px; border-radius: 2px; background: var(--border); }
	.fill { display: block; height: 100%; border-radius: inherit; background: var(--ok); transition: width var(--motion-slow) var(--ease-std); }
	.fill[data-tone="warn"] { background: var(--warn); }
	.fill[data-tone="danger"] { background: var(--danger); }
	.value[data-tone="warn"], .percent[data-tone="warn"] { color: var(--warn); }
	.value[data-tone="danger"], .percent[data-tone="danger"] { color: var(--danger); }
	.expanded { display: flex; flex-direction: column; gap: 8px; padding: 4px 12px 8px; color: var(--text-dim); font-size: var(--fs-xs); font-variant-numeric: tabular-nums; }
	.card + .expanded { padding-right: 0; }
	.pool { margin-top: 4px; font-size: var(--fs-2xs); line-height: 16px; color: var(--text-faint); }
	.pool:first-child { margin-top: 0; }
	.gauge { display: flex; flex-direction: column; gap: 4px; }
	.line { display: flex; align-items: baseline; gap: 8px; line-height: 20px; min-width: 0; }
	.label { min-width: 0; overflow-wrap: anywhere; }
	.reset { margin-left: auto; flex: none; font-size: var(--fs-2xs); color: var(--text-faint); }
	.value { flex: none; min-width: 40px; text-align: right; color: var(--text); }
	.label + .value { margin-left: auto; }
	@media (prefers-reduced-motion: reduce) { .fill { transition: none; } }
</style>
