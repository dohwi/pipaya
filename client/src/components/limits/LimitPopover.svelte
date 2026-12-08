<script lang="ts">
	import { t } from "../../lib/i18n";
	import { portal } from "../../lib/dialog";
	import { surfaceIn, surfaceOut } from "../../lib/motion";
	import { pastLabel } from "../../lib/format";
	import { limitPools, remainingLimits, resetLabel } from "../../lib/account-limits";
	import { lastChecked, poolColor, tileMark } from "../../lib/limit-meter";
	import type { LimitTile } from "../../lib/limit-strip";

	/**
	 * A tile's details next to it: the tile's name and account count, then every account with
	 * one bar per window (left: the window, right: what is left, under it when it fills up again), and how old the reading
	 * is. Hover shows it with a mouse; a click pins it (touch, keyboard). "전체 보기" opens the full sheet.
	 */
	let {
		tile,
		anchor,
		onenter,
		onleave,
		onall,
	}: {
		tile: LimitTile;
		anchor: DOMRect;
		onenter: () => void;
		onleave: (e: PointerEvent) => void;
		onall: () => void;
	} = $props();

	const WIDTH = 296;
	const GAP = 4;
	const MARGIN = 8;
	const mark = $derived(tileMark(tile));
	let now = $state(Date.now());
	$effect(() => {
		const id = setInterval(() => (now = Date.now()), 30_000);
		return () => clearInterval(id);
	});
	const checked = $derived(lastChecked(tile));
	const accounts = $derived(
		tile.accounts.map((a) => ({
			key: a.key,
			name: a.name,
			status: a.status,
			pools: limitPools(remainingLimits(a)),
		})),
	);

	let el = $state<HTMLElement | null>(null);
	let pos = $state<{ left: number; top: number; max: number; above: boolean }>({ left: -9999, top: 0, max: 400, above: false });
	$effect(() => {
		if (!el) return;
		void tile; // re-place when the content changes
		const vw = window.innerWidth;
		const vh = window.innerHeight;
		const below = vh - anchor.bottom - GAP - MARGIN;
		const above = anchor.top - GAP - MARGIN;
		const h = el.scrollHeight;
		const up = below < h && above > below;
		const max = Math.max(120, Math.floor(up ? above : below));
		const left = Math.max(MARGIN, Math.min(anchor.left + anchor.width / 2 - WIDTH / 2, vw - WIDTH - MARGIN));
		const top = up ? Math.max(MARGIN, anchor.top - GAP - Math.min(h, max)) : anchor.bottom + GAP;
		pos = { left: Math.round(left), top: Math.round(top), max, above: up };
	});
	const status = (s: string) => (s === "auth" ? t("로그인 필요") : s === "error" ? t("잔량 조회 실패") : t("잔량 정보 없음"));
</script>

<div
	bind:this={el}
	class="lpop"
	class:above={pos.above}
	use:portal
	role="dialog"
	tabindex="-1"
	aria-label={t("{name} 잔량", { name: tile.label })}
	style:left="{pos.left}px"
	style:top="{pos.top}px"
	style:max-height="{pos.max}px"
	in:surfaceIn={{ y: pos.above ? 4 : -4 }}
	out:surfaceOut={{ y: pos.above ? 4 : -4 }}
	onpointerenter={onenter}
	onpointerleave={onleave}
>
	<div class="head">
		<span class="title">{t("{name} 잔량", { name: tile.label })}</span>
		<span class="count">{t("계정 {n}개", { n: tile.accounts.length })}</span>
	</div>
	<div class="body">
		{#each accounts as a (a.key)}
			<section class="account">
				<div class="name" title={a.name}>{a.name}</div>
				{#if a.pools.length}
					{#each a.pools as pool}
						<!-- a CLI that meters model families apart: each pool under its own name, its rows by window only -->
						{#if pool.group && a.pools.length > 1}<div class="pool" title={pool.group}>{pool.group}</div>{/if}
						{#each pool.items as l}
							{@const reset = resetLabel(l.resetsAt, now)}
							{@const label = pool.group && a.pools.length > 1 ? l.window : l.label}
							<div class="row" role="meter" aria-label={`${a.name} ${l.label}`} aria-valuemin="0" aria-valuemax="100" aria-valuenow={l.remaining} aria-valuetext={l.percent}>
								<span class="label" title={label}>{label}</span>
								<span class="track"><span class="fill" style:--bar={poolColor(mark, pool.group)} data-tone={l.tone} style:width="{l.remaining}%"></span></span>
								<span class="value" data-tone={l.tone}>{l.percent}</span>
							</div>
							{#if reset}<div class="reset">{t("{when} 초기화", { when: reset })}</div>{/if}
						{/each}
					{/each}
				{:else}
					<div class="status">{status(a.status)}</div>
				{/if}
			</section>
		{/each}
	</div>
	<div class="foot">
		<span class="updated">{checked ? t("{when} 업데이트", { when: pastLabel(checked, now) }) : ""}</span>
		<button type="button" class="all" onclick={onall}>{t("전체 보기")}</button>
	</div>
</div>

<style>
	.lpop {
		position: fixed;
		z-index: var(--z-tooltip);
		width: 296px;
		max-width: calc(var(--vw) - 16px);
		display: flex;
		flex-direction: column;
		border: 1px solid var(--border-strong);
		border-radius: var(--radius);
		background: var(--bg-elev);
		color: var(--text);
		box-shadow: var(--shadow-overlay);
		font-size: var(--fs-xs);
		line-height: 16px;
		overflow: hidden;
	}
	.head {
		flex: none;
		display: flex;
		align-items: baseline;
		justify-content: space-between;
		gap: 8px;
		padding: 8px 12px;
		border-bottom: 1px solid var(--border);
	}
	.title {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-size: var(--fs-sm);
		line-height: 20px;
		font-weight: 600;
	}
	.count {
		flex: none;
		font-size: var(--fs-2xs);
		font-variant-numeric: tabular-nums;
		color: var(--text-faint);
	}
	.body {
		min-height: 0;
		overflow-y: auto;
		overscroll-behavior: contain;
		padding: 8px 12px;
	}
	.account + .account {
		margin-top: 8px;
		padding-top: 8px;
		border-top: 1px solid var(--border);
	}
	.name {
		margin-bottom: 4px;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-size: var(--fs-2xs);
		font-weight: 600;
		color: var(--text-faint);
	}
	.pool {
		margin-top: 4px;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-size: var(--fs-2xs);
		color: var(--text-dim);
	}
	.row {
		display: grid;
		grid-template-columns: minmax(0, 1fr) 76px 40px;
		align-items: center;
		gap: 8px;
		line-height: 20px;
	}
	.label {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.track {
		display: block;
		height: 4px;
		border-radius: var(--radius-pill);
		background: var(--border-strong);
		overflow: hidden;
	}
	.fill {
		display: block;
		height: 100%;
		min-width: 2px;
		border-radius: inherit;
		background: var(--bar);
	}
	.fill[data-tone="warn"] {
		background: var(--warn);
	}
	.fill[data-tone="danger"] {
		background: var(--danger);
	}
	.value {
		text-align: right;
		font-weight: 600;
		font-variant-numeric: tabular-nums;
	}
	.value[data-tone="warn"] {
		color: var(--warn);
	}
	.value[data-tone="danger"] {
		color: var(--danger);
	}
	.reset {
		font-size: var(--fs-2xs);
		color: var(--text-faint);
	}
	.status {
		color: var(--text-faint);
		line-height: 20px;
	}
	.foot {
		flex: none;
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 8px;
		padding: 4px 12px;
		border-top: 1px solid var(--border);
		font-size: var(--fs-2xs);
		color: var(--text-faint);
		font-variant-numeric: tabular-nums;
	}
	.all {
		flex: none;
		height: 24px;
		margin-right: -8px; /* the label's ink on the 12px gutter: the button's own 8px padding bleeds out */
		padding: 0 8px;
		border-radius: var(--radius-sm);
		font-size: var(--fs-2xs);
		line-height: 16px;
		color: var(--text-dim);
	}
	@media (hover: hover) {
		.all:hover {
			background: var(--bg-hover);
			color: var(--text);
		}
	}
</style>
