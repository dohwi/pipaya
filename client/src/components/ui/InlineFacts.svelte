<script lang="ts">
	/** Read-only details beside a title. Keep separators attached to the preceding fact when wrapping. */
	let { items, title }: { items: (string | false | null | undefined)[]; title?: string } = $props();
	const text = $derived(items.filter(Boolean).join("\u00a0· "));
</script>

{#if text}
	<span class="inline-facts" data-tip={title}>{text}</span>
{/if}

<style>
	.inline-facts {
		min-width: 0;
		max-width: 100%;
		font-size: var(--fs-2xs);
		font-weight: 400;
		line-height: 16px;
		color: var(--text-faint);
		white-space: normal;
		word-break: keep-all;
		overflow-wrap: anywhere;
	}
</style>
