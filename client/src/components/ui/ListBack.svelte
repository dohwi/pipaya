<script lang="ts">
	import Icon from "./Icon.svelte";

	/** First stop on a list's detail page: safe to focus without opening the touch keyboard. */
	let { label, onclick, disabled = false }: { label: string; onclick: () => void; disabled?: boolean } = $props();
</script>

<button type="button" class="back tap" data-detail-start {onclick} {disabled}>
	<Icon name="chevron-left" />
	<span>{label}</span>
</button>

<style>
	.back {
		align-self: flex-start;
		display: inline-flex;
		align-items: center;
		gap: 4px;
		min-height: var(--control-h-sm);
		padding: 0 8px 0 0;
		border-radius: var(--radius-control);
		color: var(--text-dim);
		font-size: var(--fs-sm);
		line-height: 20px;
	}
	@media (hover: hover) {
		.back:hover { background: var(--bg-hover); color: var(--text); }
	}
	.back :global(svg) { width: 18px; height: 18px; stroke-width: 1.9; }
</style>
