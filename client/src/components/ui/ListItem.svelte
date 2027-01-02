<script lang="ts">
	import type { Snippet } from "svelte";
	import Icon from "./Icon.svelte";

	/**
	 * One card row of a list dialog (a skill, an MCP server, a subagent role, a schedule, an extension command):
	 * an optional leading slot (e.g. a large ItemIcon), the identity block (title + optional sub, clickable
	 * when `onopen` is given), optional trailing actions, an optional trailing control (a Switch) at the far right,
	 * and full-width detail lines underneath.
	 *
	 *  lead     leading element, vertically centred in the header row (e.g. a 40px ItemIcon)
	 *  onopen   turns the lead and identity area into a button with a trailing chevron to open the item's detail/edit view
	 *  listKey  stable key of the opener for listDetail (when the list is replaced by the detail)
	 *  title    the first line: the name followed by facts or state (wraps on a narrow screen)
	 *  sub      subtitle under the title; wrap under the opener on narrow switch rows
	 *  actions  trailing buttons on the header row, right-aligned (last row on a phone)
	 *  trail    far-right control (a Switch); stays on the header row on desktop and phone alike
	 *  off      fades the identity text (a switched-off item)
	 *  children full-width detail lines under the header (`<p class="meta">`, `<p class="desc">` …)
	 * The row is a <div> inside the caller's keyed <li>: `animate:reflow` and `in:/out:` only work on the direct child of an
	 * {#each}, so a list that animates puts them on its own <li> and drops this component inside.
	 */
	let {
		off = false,
		onopen,
		listKey,
		lead,
		title,
		sub,
		actions,
		trail,
		children,
	}: {
		off?: boolean;
		onopen?: () => void;
		listKey?: string;
		lead?: Snippet;
		title: Snippet;
		sub?: Snippet;
		actions?: Snippet;
		trail?: Snippet;
		children?: Snippet;
	} = $props();
</script>

<div class="item" class:off class:clickable={!!onopen} class:has-lead={!!lead} class:separate-lead={!!lead && !onopen} class:act={!!actions} class:has-trail={!!trail}>
	{#if onopen}
		<button type="button" class="expand wide" data-list-key={listKey} onclick={onopen}>
			{#if lead}<span class="lead">{@render lead()}</span>{/if}
			<span class="ident">
				<span class="line">{@render title()}</span>
				{#if sub}<span class="sub">{@render sub()}</span>{/if}
			</span>
			<span class="chev" aria-hidden="true"><Icon name="chevron-right" /></span>
		</button>
	{:else}
		{#if lead}<span class="lead">{@render lead()}</span>{/if}
		<div class="ident">
			<div class="line">{@render title()}</div>
			{#if sub}<div class="sub">{@render sub()}</div>{/if}
		</div>
	{/if}
	{#if actions}<div class="side">{@render actions()}</div>{/if}
	{#if trail}<span class="trail">{@render trail()}</span>{/if}
	{#if children}<div class="body">{@render children()}</div>{/if}
</div>

<style>
	.item {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: 0 12px; /* no row gap: body lines keep their own 4 / 8 / 12px margins */
		align-items: start;
		padding: 12px;
		/* hairline tinted card on a dialog (--bg-side + 1px --border); borderless page-coloured row inside a bordered .set-group (no box-in-box) */
		background: var(--item-bg, var(--bg-side));
		border: 1px solid var(--item-border, var(--border));
		border-radius: var(--radius-sm);
		transition: border-color var(--motion-fast) var(--ease);
		/* The header row shares one centre line: as tall as its tallest part — 40px with a large icon, 34px with actions, 28px with a regular icon, or 22px with a switch. */
		--row: 22px;
	}
	.item:has(.lead > :global(.item-icon)) {
		--row: 28px;
	}
	.item.act {
		--row: 34px;
	}
	.item:has(.lead > :global(.item-icon.large)) {
		--row: 40px;
	}
	.item.separate-lead {
		grid-template-columns: auto minmax(0, 1fr);
	}
	.item.act,
	.item.has-trail {
		grid-template-columns: minmax(0, 1fr) auto;
	}
	.item.separate-lead.act,
	.item.separate-lead.has-trail {
		grid-template-columns: auto minmax(0, 1fr) auto;
	}
	.item.act.has-trail {
		grid-template-columns: minmax(0, 1fr) auto auto;
	}
	.item.separate-lead.act.has-trail {
		grid-template-columns: auto minmax(0, 1fr) auto auto;
	}
	.lead,
	.ident,
	.expand,
	.side,
	.trail {
		grid-row: 1;
	}
	.lead,
	.trail {
		/* Wrapped badges can make the header taller than --row. Centre within it, excluding details below. */
		align-self: center;
		flex: none;
		display: inline-flex;
		align-items: center;
		min-height: var(--row);
	}
	.item.clickable:has(> .expand:is(:active, :global([data-touch-press]))) {
		background: var(--bg-press);
	}
	.expand {
		--row-press: transparent;
		min-width: 0;
		width: 100%;
		display: flex;
		align-items: center;
		gap: 8px;
		/* Borrow 4px from each gutter: the 40px artwork keeps its centre in a 48px hit target. */
		padding: 4px 0;
		margin: -4px 0;
		min-height: 44px;
		border-radius: var(--radius-xs);
		text-align: left;
		color: inherit;
	}
	.expand:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: 2px;
	}
	.expand > .lead {
		margin-right: 4px; /* 8px button gap + 4px = the same 12px as a separate lead */
	}
	.expand > .ident {
		flex: 1;
	}
	.chev {
		flex: none;
		display: inline-flex;
		color: var(--text-faint);
		transition: color var(--motion-fast) var(--ease);
	}
	.chev :global(svg) {
		width: 16px;
		height: 16px;
		stroke-width: 2;
	}
	@media (hover: hover) {
		.item.clickable:has(> .expand:hover) {
			border-color: var(--border-strong);
		}
		.expand:hover :global(.name) {
			text-decoration: underline;
			text-underline-offset: 3px;
		}
		.expand:hover .chev {
			color: var(--text-dim);
		}
	}
	.ident {
		min-width: 0;
		display: flex;
		flex-direction: column;
		justify-content: center;
		gap: 4px;
		min-height: var(--row);
		transition: color var(--motion-fast) var(--ease);
	}
	/* a switched-off item steps its text down a colour instead of fading to 0.55, which took small badges and the path
	   line under it to 2.3:1: the name from --text to --text-faint at normal weight, so on and off still read apart at a
	   glance; the faint lines under it stay as they are. Badges keep their colours. The switch says "off": no "꺼짐" badge beside it. */
	.off .ident {
		color: var(--text-faint);
	}
	.off .ident :global(.name) {
		font-weight: 500;
	}
	.line {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 4px 8px;
	}
	.sub {
		display: block;
		font-size: var(--fs-2xs);
		line-height: 16px;
		color: var(--text-faint);
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	/* Long summaries and addresses can also exceed a wide pane. Allow them to wrap in place. */
	.item.clickable.has-lead.has-trail:not(.act) .sub {
		white-space: normal;
		overflow-wrap: anywhere;
		word-break: keep-all;
		text-overflow: clip;
	}
	/* On narrow cards, borrow the icon and chevron columns but never the switch's hit area. */
	.item.clickable.has-lead.has-trail:not(.act) { container: identity / inline-size; }
	@container identity (max-width: 480px) {
		.expand {
			grid-column: 1;
			grid-row: 1 / span 2;
			display: grid;
			grid-template-rows: subgrid; /* centre the switch on the header, even for a multi-line name */
			grid-template-columns: auto minmax(0, 1fr) auto;
			row-gap: 0;
		}
		.expand .ident { display: contents; }
		.expand .chev { grid-area: 1 / 3; }
		.expand .line { grid-area: 1 / 2; }
		.expand .sub {
			grid-column: 1 / -1;
			grid-row: 2;
			margin-top: 4px;
		}
	}
	.side {
		display: flex;
		align-items: center;
		gap: 4px;
		flex: none;
		justify-content: flex-end;
		min-height: var(--row);
	}
	/* Details below the header span the card's full width so a leading icon never leaves a dead column beneath it. */
	.body {
		grid-column: 1 / -1;
		min-width: 0;
	}
	.body:not(:has(*)) {
		display: none;
	}
	/* With a leading icon header, separate the full-width details cleanly by a quiet hairline. */
	.has-lead > .body {
		margin-top: 12px;
		padding-top: 8px;
		border-top: 1px solid var(--border);
	}
	.has-lead > .body > :global(:first-child) {
		margin-top: 0;
	}
	/* whole-pixel line boxes (the body's 1.55 would make 13px text 20.15px tall) so a list's height stays an integer */
	.item :global(.name) {
		font-size: var(--fs-sm);
		line-height: 20px;
		font-weight: 600;
		overflow-wrap: anywhere;
	}
	.item :global(.meta) {
		margin: 4px 0 0;
		font-size: var(--fs-2xs);
		line-height: 16px;
		color: var(--text-faint);
		overflow-wrap: anywhere;
	}
	.item :global(.desc) {
		margin: 8px 0 0;
		font-size: var(--fs-xs);
		line-height: 18px;
		color: var(--text);
		display: -webkit-box;
		-webkit-line-clamp: 3;
		line-clamp: 3;
		-webkit-box-orient: vertical;
		overflow: hidden;
		overflow-wrap: anywhere;
	}
	/* what the entry is (desc) and the facts about it (meta: path, model, limits) are two different things: a hairline between them */
	.item :global(.desc + .meta) {
		margin-top: 8px;
		padding-top: 8px;
		border-top: 1px solid var(--border);
	}
	/* A phone: the header row is too narrow for the name, its badges and action buttons, so the actions become the card's last
	   row, right-aligned like a dialog's footer, while the leading icon and trailing switch stay on the header row. */
	@media (max-width: 640px) {
		.item.act {
			--row: 22px;
			grid-template-columns: minmax(0, 1fr);
		}
		.item.act:has(.lead > :global(.item-icon)) {
			--row: 28px;
		}
		.item.act:has(.lead > :global(.item-icon.large)) {
			--row: 40px;
		}
		.item.separate-lead.act {
			grid-template-columns: auto minmax(0, 1fr);
		}
		.item.act.has-trail {
			grid-template-columns: minmax(0, 1fr) auto;
		}
		.item.separate-lead.act.has-trail {
			grid-template-columns: auto minmax(0, 1fr) auto;
		}
		.act > .body {
			grid-row: 2;
		}
		.act > .side {
			flex-wrap: wrap;
			grid-row: 3;
			grid-column: 1 / -1;
			min-height: 0;
			margin-top: 12px;
		}
	}
</style>
