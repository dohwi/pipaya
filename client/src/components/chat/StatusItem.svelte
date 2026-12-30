<script lang="ts">
	import type { Snippet } from "svelte";
	import Icon from "../ui/Icon.svelte";
	import { tapTitle } from "../../lib/touch-hints";

	/**
	 * One item of the line under the input: an icon (or a ring, via `icon`), a value and a tooltip, all on one baseline.
	 * With `onclick` it is a button that opens something (AGENTS.md, skills, MCP, commands); without it, plain text.
	 *
	 *  icon     name of the 12px line icon (10px in a narrow pane); a ring or other custom mark goes in `mark`
	 *  level    context warning or server failure
	 *  empty    nothing to show yet: dimmed
	 *  label    accessible name of a button (the visible text is only the value)
	 *  unit     small suffix after the value (`tps`)
	 *  popup    what a press opens, for screen readers; `expanded` says a menu is open
	 * Every item is the same 24px-tall box with a 4px icon/value gap, so the row aligns whatever it holds.
	 */
	let {
		icon,
		level = "",
		empty = false,
		title,
		label,
		unit,
		popup = "dialog",
		expanded,
		onclick,
		mark,
		children,
	}: {
		icon?: string;
		level?: "" | "warn" | "danger";
		empty?: boolean;
		title?: string;
		label?: string;
		unit?: string;
		popup?: "dialog" | "menu";
		expanded?: boolean;
		onclick?: (e: MouseEvent) => void;
		mark?: Snippet;
		children: Snippet;
	} = $props();
</script>

{#if onclick}
	<button class="b tap {level}" class:empty data-icon={icon} onclick={onclick} aria-haspopup={popup} aria-expanded={expanded} aria-label={label} data-tip={title}>
		{@render inner()}
	</button>
{:else}
	<!-- touch has no hover: a tap shows the tooltip (context, cache, speed details) as a toast -->
	<span class="b {level}" class:empty data-icon={icon} role={label ? "group" : undefined} aria-label={label} data-tip={title} use:tapTitle>
		{@render inner()}
	</span>
{/if}

{#snippet inner()}
	{#if mark}{@render mark()}{:else if icon}<Icon name={icon as never} />{/if}
	<span class="v">{@render children()}</span>{#if unit}<span class="unit">{unit}</span>{/if}
{/snippet}

<style>
	.b {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		padding: 4px 8px;
		border-radius: calc(var(--radius) / 2);
		background: var(--bg-group);
		font: inherit;
		color: inherit;
		white-space: nowrap;
		cursor: default;
		transition: color var(--motion-feedback) var(--ease-std), background-color var(--motion-feedback) var(--ease-std);
	}
	.b[data-icon="dollar"] {
		gap: 0; /* The narrow dollar stroke leaves extra space inside the SVG. */
	}
	button.b {
		cursor: pointer;
	}
	@media (hover: hover) {
		button.b:hover {
			background-color: var(--bg-active);
		}
		button.b:hover:not(.warn, .danger) {
			color: var(--text);
		}
	}
	button.b:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: 2px;
		color: var(--text); /* a focused item reads like a hovered one, so the ring is not the only cue */
	}
	/* no value yet: the dimmer token, not opacity (opacity .6 took the value to 2.3:1); --text-faint stays above 4.5:1 on the page */
	.empty {
		color: var(--text-faint);
	}
	button.b[aria-expanded="true"] {
		background: var(--bg-active);
		color: var(--text);
	}
	.warn {
		color: var(--warn);
	}
	.danger {
		color: var(--danger);
	}
	.v {
		font-variant-numeric: tabular-nums;
		/* an extension's status text has no length limit: cut it so one item cannot push the rest off the row */
		max-width: 160px;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.unit {
		font-size: var(--fs-xs);
	}
	/* an even size on the 16px line: a 13px glyph centred there sat on a half pixel and its ink landed 1-2.6px off the value
	   (measured over every item at 1x/2x/4x); 12px keeps it on whole pixels, worst case 0.7px */
	.b :global(svg:not(.ring)) {
		width: 12px;
		height: 12px;
		flex: none;
		stroke: currentColor;
		fill: none;
		stroke-width: 1.7;
		/* Align painted strokes to the digits, not the line box (4× ink measurement). */
		transform: translateY(-0.375px);
		stroke-linecap: round;
		stroke-linejoin: round;
	}
	.b[data-icon="gauge"] :global(svg),
	.b[data-icon="plug"] :global(svg) {
		transform: translateY(-0.75px); /* asymmetric paths sit lower in their viewBox */
	}
	/* narrow pane: smaller marks so the line stays on as few rows as possible */
	@container (max-width: 420px) {
		/* the same selector as the base rule: a lower specificity would lose to it and leave 13px marks in a narrow pane */
		.b :global(svg:not(.ring)) {
			width: 10px; /* even, like the 12px above */
			height: 10px;
		}
	}
</style>
