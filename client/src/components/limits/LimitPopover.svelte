<script lang="ts">
	import { t } from "../../lib/i18n";
	import { portal } from "../../lib/dialog";
	import { surfaceIn, surfaceOut } from "../../lib/motion";
	import { pastLabel } from "../../lib/format";
	import { accountEntries, lastChecked, resetIn, summaryRows, tileMark } from "../../lib/limit-meter";
	import type { LimitTile } from "../../lib/limit-strip";
	import Badge from "../ui/Badge.svelte";

	/**
	 * A tile's details next to it, laid out as the old strip drew them: the tile's name, who reports it ("Relay 제공",
	 * "Alpha CLI 제공") and account count, one bar per
	 * window (the mean over the accounts, when the soonest one fills up again under it), then "계정별" with each account's
	 * own windows as coloured text (a used-up account greyed out with a "소진" badge, under the usable ones), and how old the reading is. Hover shows it with a mouse; a click pins it (touch, keyboard). "전체 보기" opens the full sheet.
	 */
	let {
		tile,
		source = "",
		anchor,
		onenter,
		onleave,
		onall,
	}: {
		tile: LimitTile;
		/** Who reports the tile (an agent CLI or an extension); its prefix is dropped from the title. */
		source?: string;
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
	const summary = $derived(summaryRows(tile, mark, now));
	const accounts = $derived(tile.accounts.length > 1 ? accountEntries(tile, now) : []);
	const pct = (n: number) => `${Math.round(n)}%`;
	/** "Relay · Alpha" under "Relay" reads as "Alpha": the source line says the rest. */
	const name = $derived(source && tile.label.startsWith(`${source} · `) ? tile.label.slice(source.length + 3) : tile.label);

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
	aria-label={source ? `${t("{name} 잔량", { name: tile.label })}, ${t("{name} 제공", { name: source })}` : t("{name} 잔량", { name: tile.label })}
	style:left="{pos.left}px"
	style:top="{pos.top}px"
	style:max-height="{pos.max}px"
	in:surfaceIn={{ y: pos.above ? 4 : -4 }}
	out:surfaceOut={{ y: pos.above ? 4 : -4 }}
	onpointerenter={onenter}
	onpointerleave={onleave}
>
	<div class="head">
		<div class="titles">
			<span class="title" title={tile.label}>{t("{name} 잔량", { name })}</span>
			{#if source}<span class="source" title={source}>{t("{name} 제공", { name: source })}</span>{/if}
		</div>
		<span class="count">{t("계정 {n}개", { n: tile.accounts.length })}</span>
	</div>
	<div class="body">
		{#each summary as row, i}
			{#if row.pool && row.pool !== summary[i - 1]?.pool}<div class="pool" class:divider={i > 0} title={row.pool}>{row.pool}</div>{/if}
			{@const when = resetIn(row.resetsAt, now)}
			<div class="row-wrap">
				<div class="row" role="meter" aria-label={row.pool ? `${row.pool} ${row.label}` : row.label} aria-valuemin="0" aria-valuemax="100" aria-valuenow={row.remaining ?? undefined} aria-valuetext={row.remaining === null ? t("잔량 정보 없음") : pct(row.remaining)}>
					<span class="label" title={row.label}>{row.label}</span>
					<span class="track" class:unknown={row.remaining === null}>{#if row.remaining}<span class="fill" style:--bar={row.color} data-tone={row.tone} style:width="{row.remaining}%"></span>{/if}</span>
					<span class="value" data-tone={row.tone}>{row.remaining === null ? "–" : pct(row.remaining)}</span>
				</div>
				{#if when}<div class="reset">{t("{when} 초기화", { when })}</div>{/if}
			</div>
		{:else}
			{#if !accounts.length}<div class="status">{status(tile.accounts[0]?.status ?? "unavailable")}</div>{/if}
		{/each}
		{#if accounts.length}
			<div class="group" class:divider={summary.length > 0}>{t("계정별")}</div>
			{#each accounts as a (a.key)}
				<section class="account" class:off={a.exhausted}>
					<div class="name-row">
						<span class="name" title={a.name}>{a.name}</span>
						{#if a.exhausted}<Badge size="sm" title={t("한도 중 하나가 0%라 초기화될 때까지 쓸 수 없습니다")}>{t("소진")}</Badge>{/if}
					</div>
					{#each a.lines as l}
						<div class="wline">{l.label} <span class="pct" data-tone={l.tone}>{pct(l.remaining)}</span>{l.reset ? ` · ${l.reset}` : ""}</div>
					{:else}
						<div class="wline">{status(a.status)}</div>
					{/each}
				</section>
			{/each}
		{/if}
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
	.titles {
		min-width: 0;
		display: flex;
		flex-direction: column;
	}
	.source {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-size: var(--fs-2xs);
		color: var(--text-faint);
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
	/* rows and account lines as the old strip popover had them: bold window name, 76px bar, bold percent */
	.row-wrap + .row-wrap {
		margin-top: 4px;
	}
	.pool,
	.group {
		margin-bottom: 4px;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-size: var(--fs-2xs);
		font-weight: 600;
		color: var(--text-faint);
	}
	.pool.divider,
	.group.divider {
		margin-top: 8px;
		padding-top: 8px;
		border-top: 1px solid var(--border);
	}
	.account + .account {
		margin-top: 4px;
	}
	.name-row {
		display: flex;
		align-items: center;
		gap: 8px;
	}
	.name {
		min-width: 0;
		overflow-wrap: anywhere;
		font-weight: 600;
		color: var(--text);
	}
	/* a used-up account: name and lines in the faint grey, only the 0% keeps its red so the reason stays readable */
	.off .name,
	.off .wline,
	.off .pct:not([data-tone="low"]),
	:global(:root[data-theme="dark"]) .off .pct:not([data-tone="low"]) {
		color: var(--text-faint);
	}
	.wline {
		font-size: var(--fs-2xs);
		color: var(--text-dim);
		overflow-wrap: anywhere;
	}
	.pct {
		font-weight: 600;
		font-variant-numeric: tabular-nums;
	}
	/* a usage dashboard's --pct-* colours, light then dark */
	.pct[data-tone="high"] {
		color: #047857;
	}
	.pct[data-tone="med"] {
		color: #2563eb;
	}
	.pct[data-tone="warn"] {
		color: #b45309;
	}
	.pct[data-tone="low"] {
		color: #c81e1e;
	}
	:global(:root[data-theme="dark"]) .pct[data-tone="high"] {
		color: #4cc9a0;
	}
	:global(:root[data-theme="dark"]) .pct[data-tone="med"] {
		color: #7fb0ff;
	}
	:global(:root[data-theme="dark"]) .pct[data-tone="warn"] {
		color: #e0a266;
	}
	:global(:root[data-theme="dark"]) .pct[data-tone="low"] {
		color: #f08a8a;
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
		font-weight: 600;
	}
	.track {
		display: block;
		height: 5px; /* the old strip popover bar */
		border-radius: var(--radius-pill);
		background: var(--border-strong);
		overflow: hidden;
	}
	.track.unknown {
		opacity: 0.45;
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
		color: var(--text-dim);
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
