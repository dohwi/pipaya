<script lang="ts">
	import type { Snippet } from "svelte";

	/**
	 * One row of a PickerModal list: name, a muted meta line, and an optional trailing control
	 * (a star) that reveals on hover. `disabled` rows stay focusable-looking but dimmed and are skipped by the arrows.
	 */
	let {
		selected = false,
		disabled = false,
		onclick,
		tip,
		lead,
		name,
		meta,
		aside,
		trailing,
	}: {
		selected?: boolean;
		disabled?: boolean;
		onclick: () => void;
		/** the row's tooltip, like the status line's readouts: extra facts stay out of the row */
		tip?: string;
		/** a logo or icon before the name */
		lead?: Snippet;
		name: Snippet;
		meta?: Snippet;
		/** flush-right tags, so every row ends on the same line */
		aside?: Snippet;
		trailing?: Snippet;
	} = $props();
</script>

<div class="pk-row" class:sel={selected} class:choice-inset={selected}>
	<button type="button" class="pk-opt wide" data-tip={tip} class:has-aside={!!aside} class:dim={disabled} aria-pressed={selected} aria-disabled={disabled} onclick={() => !disabled && onclick()}>
		{#if lead}<span class="lead">{@render lead()}</span>{/if}
		<span class="main">
			<span class="name">{@render name()}</span>
			{#if meta}<span class="meta">{@render meta()}</span>{/if}
		</span>
		{#if aside}<span class="aside">{@render aside()}</span>{/if}
	</button>
	{@render trailing?.()}
</div>

<style>
	.pk-row {
		display: flex;
		align-items: center;
		padding: 0 12px;
		border-radius: var(--radius-sm);
		transition: background-color var(--motion-feedback) var(--ease-std);
	}
	@media (hover: hover) {
		.pk-row:hover:where(:has(.pk-opt:not(:disabled):not([aria-disabled="true"]))):not(.sel) {
			background: var(--bg-hover);
		}
	}
	/* pressing the row tints the whole line (trailing controls included); switch off .wide's inner tint */
	.pk-row:has(.pk-opt:is(:active, :global([data-touch-press])):not(:disabled):not([aria-disabled="true"])) {
		background: var(--bg-press);
	}
	.pk-opt {
		--row-press: transparent;
	}
	.pk-opt {
		flex: 1;
		min-width: 0;
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 8px 0;
		min-height: 44px;
		border-radius: var(--radius-sm);
		text-align: left;
		transition: opacity var(--motion-fast) var(--ease-std);
	}
	/* The keyboard highlight follows the same bounds as the selection, including trailing actions. */
	.pk-row:has(.pk-opt:focus-visible) {
		outline: 2px solid var(--accent);
		outline-offset: -2px;
	}
	.pk-opt:focus-visible {
		outline: none;
	}
	.pk-opt.dim {
		color: var(--disabled-fg);
		cursor: default;
	}
	.lead {
		flex: none;
		display: grid;
		place-items: center;
		width: 22px;
		color: var(--text-dim);
	}
	.pk-row.sel .lead {
		color: var(--text);
	}
	.main {
		display: flex;
		flex-direction: column;
		flex: 1;
		min-width: 0;
	}
	/* whole-pixel lines (rule 3): the body's 1.55 left every row 21.69px and the sheet off its whole-pixel centre */
	.name {
		font-size: var(--fs-md);
		line-height: 20px;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.meta {
		font-size: var(--fs-2xs);
		line-height: 16px;
		color: var(--text-faint);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.aside {
		flex: none;
		display: inline-flex;
		align-items: center;
	}
	/* narrow: the tags drop under the name */
	@media (max-width: 640px) {
		.pk-opt.has-aside {
			display: grid;
			grid-template-columns: auto minmax(0, 1fr);
			grid-template-areas:
				"lead main"
				". aside";
			column-gap: 8px;
			align-items: start;
		}
		.pk-opt.has-aside:not(:has(.lead)) {
			grid-template-columns: minmax(0, 1fr);
			grid-template-areas:
				"main"
				"aside";
		}
		.pk-opt.has-aside .lead {
			grid-area: lead;
		}
		.pk-opt.has-aside .main {
			grid-area: main;
		}
		.pk-opt.has-aside .aside {
			grid-area: aside;
			margin-top: 4px;
		}
	}
</style>
