<script lang="ts">
	import type { Tile } from "../../lib/icon-gallery";

	/** A gallery shape or one character on a colour, `size` px square. The saved picture of it is drawn by `lib/icon-tile`. */
	let { tile, size }: { tile: Tile; size: number } = $props();
</script>

<span class="tile" class:plain={tile.plain} style:--hue={tile.hue} style:--chroma={tile.chroma} style:width="{size}px" style:height="{size}px" style:font-size="{Math.round(size * (tile.plain ? 0.8 : tile.path ? 0.56 : 0.6))}px" aria-hidden="true">
	{#if tile.path}<svg viewBox="0 0 24 24"><path d={tile.path} /></svg>{:else}{tile.text}{/if}
</span>

<style>
	.tile {
		display: grid;
		place-items: center;
		flex: none;
		border-radius: inherit;
		background: oklch(0.52 var(--chroma) var(--hue));
		color: white;
		font-weight: 700;
		line-height: 1;
	}
	.tile.plain {
		background: none;
		color: var(--text);
	}
	svg {
		display: block;
		width: 1em;
		height: 1em;
		fill: none;
		stroke: currentColor;
		stroke-width: 2;
		stroke-linecap: round;
		stroke-linejoin: round;
	}
</style>
