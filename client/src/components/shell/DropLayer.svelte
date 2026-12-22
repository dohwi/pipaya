<script lang="ts">
	import SplitHint from "./SplitHint.svelte";
	import { app } from "../../lib/store.svelte";
	import { drag, dropTarget, type Point } from "../../lib/dnd.svelte";
	import { zoneAt, type Zone } from "../../lib/layout";

	/** Covers a pane while a session is being dragged: where it is let go decides how the layout changes. */
	let { target }: { target: string } = $props();

	let zone = $state<Zone | null>(null);
	let el: HTMLDivElement | undefined = $state();

	function at(pt: Point): Zone {
		const r = el!.getBoundingClientRect();
		return zoneAt((pt.x - r.left) / r.width, (pt.y - r.top) / r.height);
	}
	const target_ = {
		hover: (pt: Point | null) => (zone = pt ? at(pt) : null),
		drop: (id: string, pt: Point) => {
			const z = at(pt);
			zone = null;
			void app.dropSession(id, target, z);
		},
	};
</script>

{#if drag.id && drag.id !== target && app.shows(drag.id) && !app.session(drag.id)?.scheduled && !app.session(target)?.scheduled}
	<div class="drop" bind:this={el} role="presentation" use:dropTarget={target_}></div>
	{#if zone}
		<SplitHint {zone} />
	{/if}
{/if}

<style>
	.drop {
		position: absolute;
		inset: 0;
		z-index: var(--z-droplayer);
	}
</style>
