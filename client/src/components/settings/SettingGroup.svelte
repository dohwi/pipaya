<script lang="ts">
	import type { Snippet } from "svelte";
	import Icon from "../ui/Icon.svelte";

	// Keep fields mounted for search, direct links and unsaved edits. A new error must not be hidden.
	let { label, value, attention = false, children }: {
		label: string; value?: string; attention?: boolean; children: Snippet;
	} = $props();
	let group: HTMLDetailsElement;
	$effect(() => {
		if (attention) group.open = true;
	});
</script>

<details class="set-group" bind:this={group}>
	<summary>
		<span class="section-label">{label}</span>
		<span class="hint" role="status" data-tip={value}>{value ?? ""}</span>
		<Icon name="chevron-down" />
	</summary>
	{@render children()}
</details>

<style>
	details { padding-block: 0; }
	summary {
		display: flex;
		align-items: center;
		gap: 8px;
		min-height: 48px;
		padding: 8px var(--dlg-gap);
		margin-inline: calc(-1 * var(--dlg-gap));
		cursor: pointer;
		border-radius: var(--radius-sm);
	}
	summary::-webkit-details-marker { display: none; }
	summary:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
	.section-label { color: var(--text); font-size: var(--fs-sm); line-height: 20px; overflow-wrap: anywhere; }
	.hint { margin-left: auto; flex: none; max-width: 50%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; line-height: 16px; }
	summary :global(svg) { width: 16px; height: 16px; color: var(--text-dim); }
	details[open] { padding-bottom: var(--dlg-gap); }
	details[open] summary :global(svg) { transform: rotate(180deg); }
	@media (hover: hover) {
		summary:hover { background: var(--bg-hover); }
	}
</style>
