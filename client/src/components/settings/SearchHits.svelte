<script lang="ts">
	import { t } from "../../lib/i18n";
	import type { Hit } from "../../lib/settings-search";

	/** What a search of settings and shortcuts found: one line per hit (where it lives, and its key if it is a shortcut). */
	let { hits, resultsId, hitId, activeKey, onpick }: { hits: Hit[]; resultsId: string; hitId: (h: Hit) => string; activeKey?: string; onpick: (h: Hit) => void } = $props();
</script>

{#if !hits.length}<span class="hint" role="status">{t("검색 결과가 없습니다")}</span>{/if}
<ul class="hits" id={resultsId} role="listbox" aria-label={t("검색 결과")}>
	{#each hits as h (h.key)}
		<li role="presentation"><button type="button" class="wide" role="option" tabindex={-1} id={hitId(h)} aria-selected={h.key === activeKey} onclick={() => onpick(h)}>
			<span class="ht">{h.title}</span>
			{#if h.combo}<span class="hc">{h.combo}</span>{/if}
			<span class="hw">{h.where}</span>
		</button></li>
	{/each}
</ul>

<style>
	.hits {
		list-style: none;
		margin: 0;
		padding: 0;
	}
	.hits button {
		width: 100%;
		display: flex;
		align-items: center; /* where it lives on the title's centre line, not its baseline (design-system.md) */
		gap: 8px;
		padding: 8px 8px;
		border-top: 1px solid var(--border);
		text-align: left;
		border-radius: 0;
	}
	@media (pointer: coarse) {
		.hits button { min-height: 44px; }
	}
	.hits li:first-child button {
		border-top: 0;
	}
	.hits button[aria-selected="true"] {
		background: var(--bg-active);
	}
	@media (hover: hover) {
		.hits button:hover {
			background: var(--bg-hover);
		}
	}
	/* whole-pixel line boxes: with the body's 1.55 each hit was 37.69px and the list drifted off the pixel grid */
	.ht {
		min-width: 0;
		overflow-wrap: anywhere;
		font-size: var(--fs-md);
		line-height: 20px;
	}
	.hw {
		margin-left: auto;
		max-width: 46%;
		text-align: right;
		min-width: 0;
		font-size: var(--fs-xs);
		line-height: 16px;
		color: var(--text-faint);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.hc {
		overflow-wrap: anywhere;
		font-family: var(--mono);
		font-size: var(--fs-xs);
		line-height: 16px;
		color: var(--text-dim);
	}
</style>
