<script lang="ts">
	import { t } from "../../lib/i18n";
	import { fadeIn, fadeOut } from "../../lib/motion";
	import Icon from "../ui/Icon.svelte";

	/** Shown where a dragged file would attach. `pane`: over the whole pane (conversation and input), rendered outside
	 *  the input box so it resolves to the pane; otherwise over the input box alone. */
	let { pane = false }: { pane?: boolean } = $props();
</script>

<div class="zone" class:pane in:fadeIn|global out:fadeOut|global>
	<div class="label"><Icon name="attach" /><span>{t("파일을 놓아서 첨부")}</span></div>
</div>

<style>
	.zone {
		position: absolute;
		inset: 0;
		z-index: var(--z-droplayer);
		display: grid;
		place-items: center;
		border: 2px dashed var(--accent);
		border-radius: inherit;
		background: color-mix(in srgb, var(--bg) 94%, transparent);
		pointer-events: none;
	}
	.zone.pane {
		inset: 12px;
		border-radius: var(--radius-panel);
	}
	.label {
		display: flex;
		justify-content: center;
		align-items: center;
		gap: 8px;
		padding: 4px 8px;
		line-height: 24px;
		font-size: var(--fs-sm);
		font-weight: 600;
		color: var(--text);
	}
	.label :global(.ic) {
		width: 16px;
		height: 16px;
		stroke-width: 1.6;
		color: var(--text-dim);
	}
</style>
