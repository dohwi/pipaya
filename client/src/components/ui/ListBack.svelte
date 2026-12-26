<script lang="ts">
	import type { Snippet } from "svelte";
	import { t } from "../../lib/i18n";
	import { getListHost } from "../../lib/list-heading";
	import IconButton from "./IconButton.svelte";

	/** The same single Back + title, inline in a pane or in the dialog header. */
	let { title, onclick, disabled = false, meta, actions }: {
		title: string;
		onclick: () => void;
		disabled?: boolean;
		meta?: Snippet;
		actions?: Snippet;
	} = $props();
	const host = getListHost();
	// Snapshot props while mounted: during teardown the header must not read a form that is already gone.
	$effect.pre(() => host.show({ title, onback: onclick, disabled }));
</script>

{#if !host.inHeader || meta || actions}
	<div class="detail-heading" class:inline={!host.inHeader}>
		{#if !host.inHeader}
			<IconButton icon="chevron-left" size="sm" label={t("뒤로")} tip data-detail-start {onclick} {disabled} />
		{/if}
		<div class="identity">
			{#if !host.inHeader}<h3>{title}</h3>{/if}
			{@render meta?.()}
		</div>
		{#if actions}<div class="actions">{@render actions()}</div>{/if}
	</div>
{/if}

<style>
	.detail-heading {
		display: flex;
		align-items: center;
		gap: 4px;
	}
	.inline { margin-left: -8px; /* the 16px chevron in a 32px button lands on the pane gutter */ }
	.identity {
		flex: 1;
		min-width: 0;
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 4px 8px;
	}
	h3 {
		margin: 0;
		font-size: var(--fs-xl);
		line-height: 28px;
		overflow-wrap: anywhere;
	}
	.actions { flex: none; display: flex; align-items: center; gap: 8px; margin-left: 8px; }
</style>
