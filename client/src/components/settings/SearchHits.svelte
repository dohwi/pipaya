<script lang="ts">
	import { t } from "../../lib/i18n";
	import type { Hit } from "../../lib/settings-search";

	/** What a search of settings and shortcuts found: one row per hit (where it lives, and its key if it is a shortcut). */
	let { hits, resultsId, hitId, activeKey, onpick }: { hits: Hit[]; resultsId: string; hitId: (h: Hit) => string; activeKey?: string; onpick: (h: Hit) => void } = $props();
</script>

{#if !hits.length}<span class="hint" role="status">{t("검색 결과가 없습니다")}</span>{/if}
<ul class="hits" id={resultsId} role="listbox" aria-label={t("검색 결과")}>
	{#each hits as h (h.key)}
		<li role="presentation"><button type="button" class="wide" role="option" tabindex={-1} id={hitId(h)} aria-selected={h.key === activeKey} onclick={() => onpick(h)}>
			<span class="ht">{h.title}</span>
			<span class="hw">{h.where}</span>
			{#if h.combo}<kbd class="hc">{h.combo}</kbd>
			{:else if h.combo === ""}<span class="hc unassigned"><span aria-hidden="true">{h.where}{" "}</span>{t("미지정")}</span>{/if}
		</button></li>
	{/each}
</ul>

<style>
	.hits {
		list-style: none;
		margin: 0;
		padding: 0;
		container: results / inline-size;
	}
	.hits button {
		width: 100%;
		display: grid;
		grid-template-columns: minmax(0, 1fr) fit-content(46%);
		position: relative;
		align-items: center;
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
		word-break: keep-all;
		overflow-wrap: anywhere;
		font-size: var(--fs-md);
		line-height: 20px;
	}
	.hw {
		justify-self: end;
		text-align: right;
		min-width: 0;
		font-size: var(--fs-xs);
		line-height: 16px;
		color: var(--text-faint);
		word-break: keep-all;
		overflow-wrap: anywhere;
	}
	.hits button:has(.hc) { grid-template-columns: minmax(0, 1fr) fit-content(44%) minmax(0, 6em); }
	.hc { grid-area: 1 / 2; justify-self: end; white-space: normal; overflow-wrap: anywhere; }
	.hc.unassigned > span { display: none; }
	.hc.unassigned { font-size: var(--fs-xs); line-height: 16px; color: var(--text-faint); }
	.hits button:has(.hc) .hw { grid-area: 1 / 3; }
	@container results (max-width: 500px) {
		.hits button:has(.hc) { grid-template-columns: minmax(0, 1fr) fit-content(48%); }
		/* A visible keycap already identifies a shortcut. Preserve its context for speech. */
		.hits button:has(.hc) .hw { grid-area: auto; position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
		.hc { min-width: 0; }
		.hc.unassigned > span { display: inline; }
	}
</style>
