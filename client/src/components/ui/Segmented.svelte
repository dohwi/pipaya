<script lang="ts" generics="T extends string">
	import type { Snippet } from "svelte";
	import { fromAction } from "svelte/attachments";
	import { slidingIndicator } from "../../lib/sliding-indicator";
	import { rovingKeys } from "../../lib/roving";

	/**
	 * Single choices slide and activate on arrow keys. An array value means independent toggles:
	 * each has its own Tab stop and the callback receives the id to toggle, not a replacement set.
	 *  - `variant="fill"`: one framed bar of cells with hairlines between them (`.seg` in app.css), the chosen cell filled;
	 *  - `variant="ring"`: the same bar with a hairline around the chosen cell;
	 *  - `variant="cards"`: equal-width outlined cards, for a setting (language, theme);
	 *  - `variant="underline"`: text tabs over a hairline with a sliding 2px bar, for the sections of a page (use with `tabs`).
	 * `size="toolbar"`: compact fill/ring for mode switches next to icon actions.
	 * `tabs`: the options switch what is shown below (role=tablist/tab); otherwise they are a pressed-button group.
	 * `option` renders an option's inside when it needs more than its label (an icon).
	 */
	let {
		options,
		value,
		onchange,
		label,
		variant = "fill",
		tabs = false,
		scale = false,
		manual = false,
		disabled = false,
		full = true,
		size = "md",
		columns,
		autofocus = false,
		option,
	}: {
		options: { id: T; label: string; disabled?: boolean; lang?: string; tone?: "danger" | "warn" | "text-dim" | "info" | "primary" | "ok"; level?: string; /** the button's DOM id */ domId?: string; /** tabs: the id of the panel it shows */ controls?: string; title?: string }[];
		value: T | readonly T[] | null;
		/** Dense, ordered choices share the model picker’s sizing and wrap in narrow panels. */
		scale?: boolean;
		/** When choosing sends an answer, arrows must only move focus. */
		manual?: boolean;
		disabled?: boolean;
		/** Focus the current choice when opened from a shortcut. */
		autofocus?: boolean;
		onchange: (id: T) => void;
		label: string;
		variant?: "fill" | "ring" | "cards" | "underline";
		tabs?: boolean;
		/** fill, underline: stretch to the container's width (underline: equal tabs; otherwise each as wide as its label) */
		full?: boolean;
		size?: "sm" | "md" | "toolbar";
		/** cards: how many per row (default: all options in one row) */
		columns?: number;
		option?: Snippet<[{ id: T; label: string }]>;
	} = $props();

	const multi = $derived(Array.isArray(value));
	const active = (id: T) => Array.isArray(value) ? value.includes(id) : value === id;
	// Manual activation separates focus from the saved answer. Shift+Tab must still leave in one step.
	let focused = $state<T | null>(null);
	// A saved choice can be unavailable. Keep the group reachable without changing the saved value.
	const stop = $derived(options.find(o => o.id === (manual ? focused ?? value : value) && !o.disabled) ?? options.find(o => !o.disabled));
	function focusChoice(node: HTMLElement) {
		if (!autofocus) return;
		const frame = requestAnimationFrame(() => node.querySelector<HTMLElement>('button[tabindex="0"]')?.focus());
		return { destroy: () => cancelAnimationFrame(frame) };
	}

	const indicator = $derived(
		variant === "cards"
			? { selector: "button.on", variant: "outline" as const, radius: "var(--radius-control)", mirror: ["data-tone"] }
			: variant === "underline"
				? { selector: "button.on", revealX: full, variant, edge: "bottom" as const, thickness: 2 }
				: { selector: "button.on", variant: variant === "ring" ? ("ring" as const) : ("fill" as const), radius: "0" }, // a cell's fill: square, the frame clips its outer corners
	);
	const box = $derived(variant === "cards" ? "cards" : variant === "underline" ? "utabs" : "seg");
</script>

<div
	class={box}
	class:full={variant !== "cards" && full}
	class:ring={variant === "ring"}
	class:sm={size === "sm"}
	class:multi
	class:scale
	class:toolbar={size === "toolbar"}
	style:--cols={columns ?? options.length}
	role={tabs ? "tablist" : "group"}
	aria-label={label}
	aria-disabled={disabled || undefined}
	use:focusChoice
	{@attach multi ? undefined : fromAction(slidingIndicator, () => indicator)}
	{@attach multi ? undefined : fromAction(rovingKeys, () => ({ item: "button", manual }))}
>
	{#each options as o (o.id)}
		{@const pressed = active(o.id)}
		<button
			type="button"
			class="wide"
			id={o.domId}
			data-tip={o.title}
			aria-controls={tabs ? o.controls : undefined}
			class:on={pressed}
			role={tabs ? "tab" : undefined}
			aria-selected={tabs ? pressed : undefined}
			aria-pressed={tabs ? undefined : pressed}
			tabindex={multi || stop?.id === o.id ? 0 : -1}
			disabled={disabled || o.disabled}
			data-level={o.level}
			lang={o.lang}
			data-tone={o.tone}
			onfocus={manual && !multi ? () => (focused = o.id) : undefined}
			onblur={manual && !multi ? () => (focused = null) : undefined}
			onclick={() => (multi || !pressed) && onchange(o.id)}
		>
			{#if option}{@render option(o)}{:else}{o.label}{/if}
		</button>
	{/each}
</div>

<style>
	/* Equal cells on wide rows; a long label may borrow space before the bar wraps. */
	.seg.scale {
		container-type: inline-size;
		display: flex;
		flex-wrap: wrap;
		min-width: 0;
	}
	.seg.scale > button {
		flex: 1 0 0;
		min-width: min-content;
		max-width: 100%;
		padding-inline: 4px;
		gap: 4px;
		font-size: var(--fs-sm);
	}
	.seg.scale > button.on[data-level]:not(:disabled) { color: var(--lv); }
	.seg.scale > button.on[data-tone="text-dim"]:not(:disabled) { color: var(--text-dim); }
	.seg.scale > button.on[data-tone="info"]:not(:disabled) { color: var(--info); }
	.seg.scale > button.on[data-tone="primary"]:not(:disabled) { color: var(--primary); }
	.seg.scale > button.on[data-tone="ok"]:not(:disabled) { color: var(--ok); }
	.seg.scale > button.on[data-tone="warn"]:not(:disabled) { color: var(--warn); }
	/* Two adjacent toggles can both be on: keep a boundary between their fills. */
	.seg.multi > button.on + button.on::before { opacity: 1; background: var(--border-strong); }
	/* The frame clips .tap's invisible padding. Give touch rows real height instead. */
	@media (pointer: coarse) {
		.seg.scale > button { min-height: 44px; }
	}
	@container (max-width: 440px) {
		.seg.scale > button { font-size: var(--fs-xs); }
	}
	@container (max-width: 360px) {
		.seg.scale:has(button:nth-of-type(6)) > button {
			font-size: var(--fs-2xs);
			padding-inline: 2px; /* 4px between neighbouring names */
		}
	}

	/* Keep the static ring until the sliding marker has measured its first position. */
	.ring:not(:global([data-indicator-ready])) > button.on {
		box-shadow: inset 0 0 0 1px var(--text-faint);
	}
	/* underline: the page's section tabs. The bar is the sliding marker; before it has measured, the selected tab draws its own. */
	.utabs {
		position: relative;
		flex-shrink: 0;
		display: flex;
		gap: 4px;
		overflow-x: auto;
		overflow-y: hidden;
		scrollbar-width: none;
		box-shadow: inset 0 -1px 0 var(--border); /* the hairline under the tabs, drawn inside so a scrolling row does not clip the bar over it */
	}
	.utabs::-webkit-scrollbar {
		display: none;
	}
	.utabs > button {
		position: relative;
		z-index: 1;
		flex: none;
		display: inline-flex;
		align-items: center;
		justify-content: center;
		height: 40px;
		padding: 0 12px;
		border-top: 2px solid transparent; /* mirrors the bottom bar so the label centres on the 40px tab */
		border-bottom: 2px solid transparent; /* the selected tab's bar covers the hairline */
		color: var(--text-dim);
		font-size: var(--fs-sm);
		line-height: 20px;
		font-weight: 550;
		white-space: nowrap;
		transition: color var(--motion-feedback) var(--ease-std);
	}
	.utabs > button:focus-visible {
		outline-offset: -2px;
	}
	.utabs.full > button {
		flex: 1 0 0;
		min-width: max-content; /* equal when they fit; long translations keep the strip scrollable */
	}
	@media (hover: hover) {
		.utabs > button:hover:not(:disabled) {
			color: var(--text);
		}
	}
	.utabs > button.on {
		color: var(--text);
		border-bottom-color: var(--ind-color, var(--text));
	}
	.utabs:global([data-indicator-ready]) > button.on {
		border-bottom-color: transparent;
	}
	.utabs > button:disabled {
		color: var(--disabled-fg);
	}
	.cards {
		position: relative;
		flex-shrink: 0;
		display: grid;
		grid-template-columns: repeat(var(--cols), minmax(0, 1fr));
		gap: 8px;
	}
	.cards > button {
		display: flex;
		align-items: center;
		justify-content: center;
		gap: 8px;
		height: var(--control-h);
		padding: 0 8px;
		line-height: 20px;
		border-radius: var(--radius-control);
		border: 1px solid var(--card-border, var(--border));
		background: var(--card-bg, var(--bg-elev));
		transition:
			border-color var(--motion-feedback) var(--ease-std),
			background-color var(--motion-feedback) var(--ease-std);
	}
	@media (hover: hover) {
		.cards > button:hover:not(:disabled):not(.on) {
			border-color: var(--border-strong);
		}
	}
	.cards > button.on {
		border-color: var(--text);
		background: var(--card-on-bg, var(--bg-active));
		font-weight: 600;
	}
	/* a risky choice (tone) turns its card red/amber when selected, so the danger is visible at a glance */
	.cards > button.on[data-tone="danger"],
	.cards > button.on[data-tone="danger"]:is(:active, :global([data-touch-press])):not(:disabled) {
		color: var(--danger);
		background: var(--danger-soft);
	}
	.cards > button.on[data-tone="warn"],
	.cards > button.on[data-tone="warn"]:is(:active, :global([data-touch-press])):not(:disabled) {
		color: var(--warn);
		background: var(--warn-soft);
	}
	/* Declared after .on and tone variants so disabled cards never keep active fills/borders. */
	.cards > button:disabled {
		background: var(--disabled-bg);
		border-color: var(--disabled-border);
		color: var(--disabled-fg);
	}
	/* the sliding ring (drawn over the card) replaces the card's own border; the fill still cross-fades */
	.cards:global([data-indicator-ready]) > button.on {
		border-color: var(--border);
	}
	.cards > button :global(svg) {
		width: 16px;
		height: 16px;
		stroke-width: 1.9;
	}
</style>
