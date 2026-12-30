<script lang="ts">
	import type { Snippet } from "svelte";
	import { t } from "../../lib/i18n";

	/**
	 * The one "nothing here" / "loading" line inside a list or panel, so every empty list reads and sits the same.
	 *
	 *  loading  shows "불러오는 중…" (announced politely) instead of the children
	 *  tone     card = a tinted box (inside a dialog body), plain = bare centred text (inside a menu or a list that has its own frame),
	 *           dashed = an outlined slot (the page itself is empty)
	 *  compact  tighter padding (12px) for a line in a picker list or a small dialog list
	 * The greeting above the empty chat composer is `EmptyHero`, not this.
	 */
	let {
		loading = false,
		tone = "card",
		compact = false,
		alignStart = false,
		as = "div",
		children,
	}: {
		loading?: boolean;
		tone?: "card" | "plain" | "dashed";
		compact?: boolean;
		alignStart?: boolean;
		as?: "div" | "p" | "li";
		children?: Snippet;
	} = $props();
</script>

<svelte:element this={as} class="es {tone}" class:compact class:start={alignStart} role={loading ? "status" : undefined}>
	{#if loading}{t("불러오는 중…")}{:else}{@render children?.()}{/if}
</svelte:element>

<style>
	.es { margin: 0; color: var(--text-faint); font-size: var(--fs-sm); line-height: 20px; overflow-wrap: anywhere; }
	/* hairline tinted box on a dialog (--bg-side + 1px --border); borderless page-coloured box inside a bordered .set-group (no box-in-box) */
	.card { padding: 16px 12px; background: var(--item-bg, var(--bg-side)); border: 1px solid var(--item-border, var(--border)); border-radius: var(--radius-sm); }
	.plain { padding: 24px 12px; text-align: center; }
	.dashed { padding: 16px; border: 1px dashed var(--border); border-radius: var(--radius); text-align: center; }
	.dashed.start { padding-inline: 12px; text-align: start; }
	.compact { padding-block: 12px; }
	li.es { list-style: none; }
</style>
