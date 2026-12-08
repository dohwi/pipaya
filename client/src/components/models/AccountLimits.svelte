<script lang="ts">
	import { t } from "../../lib/i18n";
	import Icon from "../ui/Icon.svelte";
	import { fullTime } from "../../lib/format";
	import { limitPools, remainingLimits, resetLabel, windowSummary, type AccountLimits } from "../../lib/account-limits";

	/**
	 * One account's plan limits: a header row with every window side by side ("5시간 73% · 주간 0%", the tightest pool per
	 * window) and a chevron that says it opens, opened into a small table: one row per window and pool, the window on the
	 * left, when it fills up again and the percentage in two right-aligned columns. No bars: in a model list the numbers
	 * are enough, and colour is kept for the windows running low.
	 */
	let { name, reading, loading, problem = "", onretry, card = false, open = $bindable(false) }: { name: string; reading?: AccountLimits; loading: boolean; problem?: string; onretry?: () => void; card?: boolean; open?: boolean } = $props();
	const limits = $derived(remainingLimits(reading));
	const summary = $derived(windowSummary(limits));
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
	<details class="account" bind:open>
		<summary class="pk-group" class:card title={name}>
			<span class="name">{name}</span>
			<span class="sr-only">{t("잔량")}</span>
			<span class="windows">
				{#each summary as w, i}{#if i}<span class="sep" aria-hidden="true">·</span>{/if}<span class="window" title={`${w.label} · ${w.percent}`}>{w.window} <span class="percent" data-tone={w.tone}>{w.percent}</span></span>{/each}
			</span>
			<span class="chev" aria-hidden="true"><Icon name="chevron-down" /></span>
		</summary>
		<div class="expanded">
			{#each pools as pool}
				{#if pool.group && pools.length > 1}<div class="pool">{pool.group}</div>{/if}
				{#each pool.items as item}
					{@const reset = resetLabel(item.resetsAt, now)}
					<div class="line" role="meter" aria-label={`${item.label} ${t("잔량")}`} aria-valuemin="0" aria-valuemax="100" aria-valuenow={item.remaining} aria-valuetext={item.percent}>
						<span class="label">{pools.length > 1 ? item.window : item.label}</span>
						<span class="reset" title={item.resetsAt ? fullTime(item.resetsAt) : undefined}>{reset && item.resetsAt ? t("{when} 초기화", { when: reset }) : ""}</span>
						<span class="value" data-tone={item.tone}>{item.percent}</span>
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
	.windows { margin-left: auto; flex: none; display: inline-flex; align-items: baseline; gap: 4px; color: var(--text-faint); font-family: var(--font); letter-spacing: normal; text-transform: none; white-space: nowrap; }
	.percent { font-variant-numeric: tabular-nums; }
	.value[data-tone="warn"], .percent[data-tone="warn"] { color: var(--warn); }
	.value[data-tone="danger"], .percent[data-tone="danger"] { color: var(--danger); }
	/* the header says it opens: a 12px chevron after the numbers, turned while open (the summary's own marker is hidden) */
	.chev { flex: none; display: inline-flex; color: var(--text-faint); transition: transform var(--motion-fast) var(--ease-exit); }
	.chev :global(svg) { width: 12px; height: 12px; stroke-width: 2; }
	.account[open] .chev { transform: rotate(180deg); transition: transform var(--motion-normal) var(--ease); }
	@media (hover: hover) {
		summary:hover .windows, summary:hover .chev { color: var(--text-dim); }
	}
	/* a small table under the header: window | reset | percent, the two right columns lined up across rows and pools */
	.expanded {
		display: grid;
		/* the last 8px track + the 12px gap before it = the header's 8px gap + 12px chevron: percentages sit under the header's */
		grid-template-columns: minmax(0, 1fr) auto 40px 8px;
		column-gap: 12px;
		margin: 0 12px 8px;
		padding-top: 4px;
		border-top: 1px solid var(--border);
		color: var(--text-dim);
		font-size: var(--fs-xs);
		font-variant-numeric: tabular-nums;
	}
	.card + .expanded { margin-inline: 0; }
	.pool { grid-column: 1 / -1; margin-top: 4px; font-size: var(--fs-2xs); line-height: 16px; color: var(--text-faint); }
	.line { grid-column: 1 / -1; display: grid; grid-template-columns: subgrid; } /* a real box (keeps role=meter), on the table's columns */
	.line > span { line-height: 24px; } /* 24px rows: the old 20px lines read cramped once the bars were gone */
	.value { grid-column: 3; }
	.label { min-width: 0; overflow-wrap: anywhere; color: var(--text); }
	.reset { text-align: right; font-size: var(--fs-2xs); color: var(--text-faint); white-space: nowrap; }
	.value { text-align: right; color: var(--text); }
	@media (prefers-reduced-motion: reduce) { .chev, .account[open] .chev { transition: none; } }
</style>
