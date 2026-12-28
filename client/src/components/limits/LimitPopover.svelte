<script lang="ts">
	import { t } from "../../lib/i18n";
	import { portal } from "../../lib/dialog";
	import { surfaceIn, surfaceOut } from "../../lib/motion";
	import { pastLabel } from "../../lib/format";
	import { lastChecked, summaryRows, tileMark, usedUp } from "../../lib/limit-meter";
	import type { LimitTile } from "../../lib/limit-strip";
	import Badge from "../ui/Badge.svelte";
	import { limitBoard } from "../../lib/limit-board.svelte";
	import { limitStatus } from "./limit-status";
	import LimitRows from "./LimitRows.svelte";

	/**
	 * One meter's details next to it: the tile's name, who reports it ("Relay 제공", "Alpha CLI 제공"), which account
	 * of how many it is (a CLI with several accounts has a meter per account), one bar per window with when it fills up
	 * again, and how old the reading is. Hover shows it with a mouse; a click pins it (touch, keyboard). "전체 보기" opens
	 * the full sheet.
	 */
	let {
		tile,
		source = "",
		index,
		total = 1,
		anchor,
		onenter,
		onleave,
		onall,
	}: {
		tile: LimitTile;
		/** Who reports the tile (an agent CLI or an extension); its prefix is dropped from the title. */
		source?: string;
		/** Which of the CLI's accounts this meter is (0-based), when it has several; `total` counts them. */
		index?: number;
		total?: number;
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
	const account = $derived(tile.accounts[0]);
	/** A main window at 0%: the account cannot take work until it resets. */
	const exhausted = $derived(!!account && usedUp(account));
	/** "Relay · Alpha" under "Relay" reads as "Alpha": the source line says the rest. */
	const name = $derived(source && tile.label.startsWith(`${source} · `) ? tile.label.slice(source.length + 3) : tile.label);
	/** Who reports it; an account's tile name too when no mark stands for it. */
	const subText = $derived([account && !mark && account.name !== name && source !== `${name} CLI` && source !== name ? name : "", source ? t("{name} 제공", { name: source }) : ""].filter(Boolean).join(" · "));

	let el = $state<HTMLElement | null>(null);
	export function focusAction() {
		el?.querySelector<HTMLButtonElement>(".all")?.focus({ preventScroll: true });
	}
	export function contains(target: Node) {
		return el?.contains(target);
	}
	let pos = $state({ left: -9999, offset: 0, max: 400, above: false });
	$effect(() => {
		if (!el) return;
		void tile; // re-place when the content changes
		// The meter's DOMRect and viewport include CSS zoom, unlike fixed offsets and scrollHeight.
		const zoom = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--ui-zoom")) || 1;
		const vw = window.innerWidth / zoom;
		const vh = window.innerHeight / zoom;
		const below = (window.innerHeight - anchor.bottom) / zoom - GAP - MARGIN;
		const above = anchor.top / zoom - GAP - MARGIN;
		const up = below < el.scrollHeight && above > below;
		const space = up ? above : below;
		const max = Math.max(120, Math.floor(space));
		const left = Math.max(MARGIN, Math.min((anchor.left + anchor.width / 2) / zoom - WIDTH / 2, vw - WIDTH - MARGIN));
		// Pin the near edge so wrapping or loading a font cannot move it away from the meter.
		const offset = vh - MARGIN - Math.max(space, max);
		pos = { left: Math.round(left), offset: Math.round(offset), max, above: up };
	});
</script>

<div
	bind:this={el}
	class="lpop"
	class:above={pos.above}
	use:portal
	role="dialog"
	tabindex="-1"
	aria-label={[t("{name} 잔량", { name: tile.label }), account?.name, source ? t("{name} 제공", { name: source }) : ""].filter(Boolean).join(", ")}
	style:left="{pos.left}px"
	style:top={pos.above ? undefined : `${pos.offset}px`}
	style:bottom={pos.above ? `${pos.offset}px` : undefined}
	style:max-height="{pos.max}px"
	in:surfaceIn={{ y: pos.above ? 4 : -4 }}
	out:surfaceOut={{ y: pos.above ? 4 : -4 }}
	onpointerenter={onenter}
	onpointerleave={onleave}
>
	<!-- two lines like the sheet's card: the maker's mark with the account (or the tile if no account is available) and
	     its state, then where it comes from and which account of how many -->
	<div class="head" class:off={exhausted}>
		<div class="title">
			{#if mark}
				{#if mark.image}
				<img class="glyph" src={mark.image} alt="" aria-hidden="true" draggable="false" />
				{:else}
				<svg class="glyph" viewBox="0 0 24 24" aria-hidden="true" fill={mark.color} fill-rule={mark.mark.evenodd ? "evenodd" : "nonzero"}>
					{#each mark.mark.d as d}<path {d} />{/each}
				</svg>
				{/if}
			{/if}
			<span class="name" data-tip={account?.name ?? tile.label}>{account?.name ?? name}</span>
			{#if exhausted}
				<Badge size="sm">{t("소진")}</Badge>
				<span class="sr-only">{t("한도 중 하나가 0%라 초기화될 때까지 쓸 수 없습니다")}</span>
			{/if}
		</div>
		{#if subText || index !== undefined}
			<div class="sub">
				<span class="source" data-tip={subText}>{subText}</span>
				{#if index !== undefined}<span class="count">{t("계정 {i}/{n}", { i: index + 1, n: total })}</span>{/if}
			</div>
		{/if}
	</div>
	<div class="body" class:off={exhausted} data-tip={exhausted ? t("한도 중 하나가 0%라 초기화될 때까지 쓸 수 없습니다") : undefined}>
		{#if summary.length}
			<LimitRows rows={summary} {now} off={exhausted} />
		{:else}
			<div class="status" role="status" class:issue={account?.status === "error" || account?.status === "auth"}>{limitStatus(account?.status, limitBoard.loading)}</div>
		{/if}
	</div>
	<div class="foot">
		<span class="updated">{checked ? t("{when} 업데이트", { when: pastLabel(checked, now) }) : ""}</span>
		<button type="button" class="all tap" onclick={onall}>{t("전체 보기")}</button>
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
		flex-direction: column;
		padding: 8px 16px;
		border-bottom: 1px solid var(--border);
	}
	.title {
		display: flex;
		align-items: center;
		gap: 8px;
		min-width: 0;
		line-height: 20px;
	}
	.glyph {
		display: block;
		flex: none;
		width: 16px;
		height: 16px;
	}
	.name {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-size: var(--fs-sm);
		font-weight: 600;
	}
	/* under the name, from the mark's left edge: the tile and who reports it, the account's place on the right */
	.sub {
		display: flex;
		align-items: center;
		gap: 8px;
		min-width: 0;
		font-size: var(--fs-2xs);
		line-height: 16px;
		color: var(--text-faint);
	}
	.source {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.count {
		flex: none;
		margin-left: auto;
		font-variant-numeric: tabular-nums;
	}
	/* a used-up account: switched off, its mark and name in grey like its bars until it resets */
	.head.off .glyph {
		opacity: 0.4;
		filter: grayscale(1);
	}
	.head.off .name {
		color: var(--text-faint);
	}
	.body {
		min-height: 0;
		overflow-y: auto;
		overscroll-behavior: contain;
		padding: 8px 16px;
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
		padding: 4px 16px;
		border-top: 1px solid var(--border);
		font-size: var(--fs-2xs);
		color: var(--text-faint);
		font-variant-numeric: tabular-nums;
	}
	.all {
		flex: none;
		height: 28px;
		margin-right: -8px; /* the label's ink on the 16px gutter: the button's own 8px padding bleeds out */
		padding: 0 8px;
		border-radius: var(--radius-sm);
		font-size: var(--fs-xs);
		line-height: 16px;
		font-weight: 400;
		color: var(--text-dim);
	}
	.issue { color: var(--warn); }
	@media (pointer: coarse) {
		.all { height: 36px; }
	}
	@media (hover: hover) {
		.all:hover {
			background: var(--bg-hover);
		}
	}
</style>
