<script lang="ts">
	import type { Snippet } from "svelte";
	import { t } from "../../lib/i18n";
	import Icon from "./Icon.svelte";
	import ItemIcon from "./ItemIcon.svelte";
	import Lazy from "./Lazy.svelte";

	/** The icon at the head of an item's detail view: click it to choose another. In lists use the read-only `ItemIcon`. */
	let { serverId, kind, id, cwd, refresh, off = false, placeholder }: { serverId: string | null; kind: "mcp" | "skill" | "role"; id: string; cwd?: string; refresh?: number; off?: boolean; placeholder?: Snippet } = $props();
	let open = $state(false);
	const load = () => import("./ItemIconDialog.svelte");
</script>

<button type="button" class="edit" aria-label={t("아이콘 바꾸기")} data-tip={t("아이콘 바꾸기")} onclick={() => (open = true)}>
	<ItemIcon {serverId} {kind} {id} {cwd} {refresh} {off} {placeholder} large />
	<span class="pen"><Icon name="pencil" /></span>
</button>
{#if open}<Lazy {load} {serverId} {kind} {id} {cwd} {placeholder} onclose={() => (open = false)} />{/if}

<style>
	.edit {
		position: relative;
		flex: none;
		display: block;
		padding: 0;
		border: 0;
		border-radius: var(--radius-sm);
		background: none;
	}
	.pen {
		position: absolute;
		right: -4px; /* hangs over the corner, so it covers little of the icon */
		bottom: -4px;
		display: grid;
		place-items: center;
		width: 16px;
		height: 16px;
		border: 1px solid var(--border-strong);
		border-radius: var(--radius-xs);
		background: var(--bg-elev);
		color: var(--text-dim);
	}
	.pen :global(svg) {
		width: 10px;
		height: 10px;
	}
	@media (hover: hover) {
		.edit:hover .pen {
			color: var(--text);
		}
	}
</style>
