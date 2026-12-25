<script lang="ts">
	import { collapseIn, collapseOut } from "../../../lib/motion";
	import { treePath } from "../../../lib/tree-path";
	import type { Tab } from "../../../lib/nav";
	import { nestKey } from "../../../lib/sidebar-model";
	import { getSidebarCtx, type SidebarNode } from "../../../lib/sidebar-ctx";
	import type { DropOpts } from "../../../lib/dnd.svelte";
	import type { Session } from "../../../lib/types";
	import SessionRow from "./SessionRow.svelte";

	/**
	 * A conversation and the ones its agent made (`peer create`), on a split tab's tree line (the `.grp` / `.members`
	 * rules are GroupBlock's and Sidebar's). They keep this place whatever folder they work in.
	 */
	let { n, x, nested, dropOf }: { n: SidebarNode; x: Tab & { kind: "session" }; nested: readonly (Tab & { kind: "session" })[]; dropOf: (x: Tab) => DropOpts } = $props();

	const sb = getSidebarCtx();
	const kids: Session[] = $derived(nested.map((k) => k.session));
</script>

<div class="grp">
	<SessionRow {n} x={x.session} drop={dropOf(x)} {kids} />
	{#if !sb.isFolded(nestKey(x.id))}
		<div class="members fold" in:collapseIn out:collapseOut use:treePath={{ row: ".item.active", lead: 2 }}>
			{#each nested as k (k.id)}<SessionRow {n} x={k.session} drop={dropOf(k)} under />{/each}
		</div>
	{/if}
</div>

<style>
	.members {
		position: relative;
	}
</style>
