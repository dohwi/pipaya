<script lang="ts">
	import type { Snippet } from "svelte";
	import { t } from "../../lib/i18n";
	import Icon from "../ui/Icon.svelte";
	import ItemIcon from "../ui/ItemIcon.svelte";
	import Spinner from "../ui/Spinner.svelte";

	/**
	 * One extension in the list: a card whose open button shows its name, a small state line and a short description,
	 * with the on/off switch (or nothing) at the right. Warnings about it hang under the line.
	 *
	 *  id       DOM id of the card, so closing the detail page can bring focus back to it
	 *  meta     the small line next to the name
	 *  brief    one line under the name
	 *  busy     a task is running on it
	 *  dim      it cannot work right now (a missing half): mute only the name, not the reason or the controls
	 */
	let {
		id,
		name,
		logo,
		meta,
		brief,
		busy = false,
		dim = false,
		onopen,
		control,
		notices,
	}: {
		id: string;
		name: string;
		logo: { serverId: string | null; kind: "client" | "server"; id: string; off?: boolean };
		meta?: Snippet;
		brief?: string;
		busy?: boolean;
		/** The extension cannot work right now: the card reads as inactive. */
		dim?: boolean;
		onopen: () => void;
		control?: Snippet;
		notices?: Snippet;
	} = $props();
</script>

<!-- tabindex="-1": only so a link from elsewhere can focus this card by id; it is not in the Tab order. -->
<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
<article class="card" class:dim {id} tabindex="-1" aria-label={name}>
	<div class="line">
		<button type="button" class="expand wide" data-list-key={id} onclick={onopen}>
			<ItemIcon {...logo} large />
			<span class="who">
				<span class="top">
					<span class="ename">{name}</span>
					{#if meta}{@render meta()}{/if}
				</span>
				{#if brief}<span class="brief">{brief}</span>{/if}
			</span>
			<span class="chev"><Icon name="chevron-right" /></span>
		</button>
		<div class="controls">
			{#if busy}<Spinner label={t("처리 중")} />{/if}
			{#if control}{@render control()}{/if}
		</div>
	</div>
	{#if notices}{@render notices()}{/if}
</article>

<style>
	.card { display: flex; flex-direction: column; gap: 8px; min-width: 0; padding: 12px; border: 1px solid var(--border); border-radius: var(--radius); background: var(--bg-elev); }
	.card.dim .ename { color: var(--text-dim); }
	.line { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; }
	.controls { color: var(--text-dim); margin-left: auto; display: flex; align-items: center; gap: 12px; }
	.controls:not(:has(*)) { display: none; }
	/* Leave room for the logo, a normal version pair and the chevron, or move the controls together below. */
	.expand { flex: 1 0 min(100%, 216px); min-width: 0; min-height: 44px; display: flex; align-items: center; gap: 8px; padding: 4px; margin: -4px; /* 4px of room for the hover and focus ring, taken back: the name and the arrow sit on the card's 12px line */ border-radius: var(--radius-sm); text-align: left; color: var(--text); }
	@media (hover: hover) { .expand:hover .ename { text-decoration: underline; text-underline-offset: 3px; } } /* not on touch: a tap left the name underlined */
	.expand:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
	.who { margin-left: 4px; /* 8px gap + 4px = the list icon gutter */ display: flex; gap: 4px; flex-direction: column; min-width: 0; flex: 1; }
	.top { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 8px; min-width: 0; }
	.ename { font-size: var(--fs-md); line-height: 20px; /* whole-pixel line boxes (rule 3): 1.35 left the card 61.1px tall */ font-weight: 600; overflow-wrap: anywhere; text-wrap: balance; }
	.brief { font-size: var(--fs-xs); line-height: 16px; color: var(--text-dim); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.chev { flex: none; display: inline-flex; color: var(--text-faint); transition: transform var(--motion-fast) var(--ease-exit); }
	.chev :global(svg) { width: 16px; height: 16px; stroke-width: 2; }
</style>
