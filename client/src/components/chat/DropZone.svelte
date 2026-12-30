<script lang="ts">
	import { MAX_FILES, MAX_FILES_TOTAL, MAX_FILE_BYTES } from "../../lib/files";
	import { t } from "../../lib/i18n";
	import { fadeIn, fadeOut } from "../../lib/motion";
	import Icon from "../ui/Icon.svelte";

	/** Shown where a dragged file would attach. `pane`: over the whole pane (conversation and input), rendered outside
	 *  the input box so it resolves to the pane; otherwise over the input box alone. */
	let { pane = false }: { pane?: boolean } = $props();
</script>

<div class="zone" class:pane role="status" in:fadeIn|global out:fadeOut|global>
	<div class="prompt">
		<div class="label"><Icon name="attach" /><span>{t("파일을 놓아서 첨부")}</span></div>
		{#if pane}
			<span class="limits">{t("일반 파일 최대 {n}개 · 개당 {each}MB · 총 {total}MB", {
				n: MAX_FILES, each: MAX_FILE_BYTES / 1024 / 1024, total: MAX_FILES_TOTAL / 1024 / 1024,
			})}</span>
		{/if}
	</div>
</div>

<style>
	.zone {
		position: absolute;
		inset: 0;
		z-index: var(--z-droplayer);
		display: grid;
		place-items: center;
		border: 2px dashed var(--primary);
		border-radius: inherit;
		background: color-mix(in srgb, var(--bg) 94%, transparent);
		pointer-events: none;
	}
	.zone.pane {
		inset: 12px;
		border-radius: var(--radius-panel);
	}
	.prompt {
		min-width: 0;
		padding: 8px;
		text-align: center;
		word-break: keep-all;
		overflow-wrap: anywhere;
	}
	.limits {
		display: block;
		margin-top: 4px;
		font-size: var(--fs-sm);
		line-height: 20px;
		color: var(--text-dim);
		text-wrap: balance;
	}
	.pane .label {
		flex-direction: column;
		font-size: var(--fs-lg);
	}
	.pane .label :global(.ic) {
		width: 32px;
		height: 32px;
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
		color: var(--primary);
	}
</style>
