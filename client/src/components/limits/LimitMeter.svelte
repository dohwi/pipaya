<script lang="ts">
	import { limitBoard } from "../../lib/limit-board.svelte";
	import { limitStatus } from "./limit-status";
	import { t } from "../../lib/i18n";
	import { meterColumns, tileInitial, tileMark, usedUp } from "../../lib/limit-meter";
	import type { LimitTile } from "../../lib/limit-strip";

	/**
	 * One tile of the limit strip: the maker's mark over a column of mini bars per model pool (5-hour on top, weekly
	 * under it), brand bars, warn / danger when low. Pointer and click handling belong to the strip
	 * (one popover for every tile); this only draws and reports.
	 */
	let {
		tile,
		account,
		open = false,
		size = "sm",
		onpick,
		onhover,
		onleave,
		el = $bindable(),
	}: {
		tile: LimitTile;
		/** The account it stands for, when its CLI has several (each gets a meter of its own). */
		account?: string;
		open?: boolean;
		/** Compact in the desktop header; comfortable and touch-sized in the phone sidebar so it scrolls rather than cramping. */
		size?: "sm" | "md";
		onpick: (e: MouseEvent) => void;
		onhover: (e: PointerEvent) => void;
		onleave: (e: PointerEvent) => void;
		el?: HTMLButtonElement | null | undefined;
	} = $props();

	const mark = $derived(tileMark(tile));
	const columns = $derived(meterColumns(tile, mark));
	const pct = (n: number) => `${Math.round(n)}%`;
	const who = $derived(account ? `${tile.label} ${account}` : tile.label);
	/** A one-account meter whose account is used up (the popover's "소진"): grey mark, faded bars. */
	const off = $derived(tile.accounts.length === 1 && usedUp(tile.accounts[0]!));
	const status = $derived(tile.accounts[0]?.status);
	const aria = $derived(
		tile.remaining === null
			? `${who} ${limitStatus(status, limitBoard.loading)}`
			: `${who} ${tile.window} ${t("잔량")} ${pct(tile.remaining)}${off ? ` · ${t("소진")}` : tile.tone === "danger" || tile.tone === "warn" ? ` · ${t("부족")}` : ""}`,
	);
</script>

<button
	bind:this={el}
	type="button"
	class="meter tap {size}"
	class:none={tile.remaining === null}
	class:off
	data-tone={tile.tone}
	data-tile={tile.id}
	aria-label={aria}
	aria-haspopup="dialog"
	aria-expanded={open}
	onclick={onpick}
	onpointerenter={onhover}
	onpointerleave={onleave}
>
	{#if mark}
		{#if mark.image}
		<img class="glyph" src={mark.image} alt="" aria-hidden="true" draggable="false" />
		{:else}
		<svg class="glyph" viewBox="0 0 24 24" aria-hidden="true" fill={mark.color} fill-rule={mark.mark.evenodd ? "evenodd" : "nonzero"}>
			{#each mark.mark.d as d}<path {d} />{/each}
		</svg>
		{/if}
	{:else}
		<span class="glyph letter" aria-hidden="true">{tileInitial(tile.label)}</span>
	{/if}
	{#if status === "error" || status === "auth"}
		<span class="issue" aria-hidden="true">!</span>
	{/if}
	<span class="bars" class:multi={columns.length > 1} aria-hidden="true">
		{#each columns as col}
			<span class="col" style:--bar={col.color}>
				{#each col.bars as b}
					<span class="track" class:unknown={b.remaining === null}>
						{#if b.remaining !== null && b.remaining > 0}<span class="fill" data-tone={b.tone} style:width="{b.remaining}%"></span>{/if}
					</span>
				{/each}
			</span>
		{/each}
	</span>
</button>

<style>
	.meter {
		position: relative;
		flex: none;
		display: inline-flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: 4px;
		height: 32px;
		padding: 0 4px;
		border-radius: var(--radius-sm);
		scroll-snap-align: start;
		transition: background var(--motion-fast) var(--ease);
	}
	.meter:focus-visible {
		outline-offset: -2px; /* inside the meter so the sideways scroller never clips the ring */
	}
	@media (hover: hover) {
		.meter:hover {
			background: color-mix(in srgb, var(--text) 8%, transparent);
		}
	}
	.meter[aria-expanded="true"] {
		background: var(--info-soft);
	}
	.meter[aria-expanded="true"]:not(:focus-visible) {
		outline: 1px solid var(--info);
		outline-offset: -1px;
	}
	.glyph {
		display: block;
		flex: none;
		width: 14px;
		height: 14px;
		overflow: visible;
	}
	.letter {
		font-size: var(--fs-2xs);
		line-height: 14px;
		font-weight: 600;
		text-align: center;
		color: var(--text-dim);
	}
	.bars {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		height: 8px;
	}
	.col {
		display: flex;
		flex-direction: column;
		justify-content: center;
		gap: 2px; /* two 3px bars in the 8px slot: 3 + 2 + 3 */
		width: 24px;
		height: 8px;
	}
	.bars.multi .col {
		width: 16px;
	}
	.track {
		display: block;
		height: 3px;
		border-radius: 2px; /* a 3px bar: fully rounded ends */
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
		background: color-mix(in srgb, var(--bar) 60%, var(--text));
		transition: width var(--motion-normal) var(--ease-std);
	}
	.fill[data-tone="warn"] {
		background: var(--warn);
	}
	.fill[data-tone="danger"] {
		background: var(--danger);
	}
	.issue {
		position: absolute;
		top: 0;
		right: 0;
		font-size: var(--fs-xs);
		font-weight: 700;
		line-height: 16px;
		color: var(--warn);
	}
	.meter.none .glyph {
		opacity: 0.6;
	}
	/* used up: switched off, mark and bars in grey (red included), like its card in the popover and the sheet; it sits
	   after the usable ones */
	.meter.off .glyph,
	.meter.off .bars {
		opacity: 0.4;
		filter: grayscale(1);
	}
	/* phone sidebar: share the strip after four 4px gaps, keeping a usable minimum on narrow phones */
	.meter.md {
		height: 44px;
		width: max(36px, calc((100cqw - 16px) / 5));
		/* Round down to an even slot: five whole-pixel marks, no sliver of a sixth. */
		width: max(36px, round(down, (100cqw - 16px) / 5, 2px));
		gap: 4px;
		padding: 0 4px;
	}
	.meter.md .glyph {
		width: 18px;
		height: 18px;
	}
	.meter.md .letter {
		font-size: var(--fs-xs);
		line-height: 18px;
	}
	.meter.md .bars {
		gap: 4px;
		width: 100%;
		max-width: 36px;
		height: 10px;
	}
	.meter.md .col {
		flex: 1;
		height: 10px;
		gap: 2px; /* two 4px bars in the 10px slot: 4 + 2 + 4 */
	}
	.meter.md .bars.multi {
		max-width: 44px;
	}
	.meter.md .track {
		height: 4px;
		border-radius: 2px; /* a 4px bar: fully rounded ends */
	}
	@media (pointer: coarse) {
		.meter.sm { min-width: 44px; height: 44px; }
		/* Keep touch targets inside their slots so a neighbour never intercepts a tap. */
		.meter.tap::after {
			width: 100%;
			height: 100%;
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.fill {
			transition: none;
		}
	}
</style>
