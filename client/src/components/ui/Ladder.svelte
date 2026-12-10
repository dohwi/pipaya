<script lang="ts" generics="T extends string">
	import { rovingKeys } from "../../lib/roving";

	/**
	 * Ordered steps (off → max, auto → fast) as one framed bar of equal cells, the shape of `Segmented` and the model
	 * picker's option bar, so every choice in the app reads alike. Each cell is a button with its name centred.
	 *  - one choice (`value` + `onchange`): the chosen cell fills in its colour, arrow keys move it (one Tab stop, like `Segmented`);
	 *  - several (`selected` + `ontoggle`): each cell is its own toggle, filled when on.
	 * Colour: `level` sets `data-level` (the reasoning colours in app.css), `color` any other CSS colour; neither = the text colour.
	 * The name carries the colour on every cell, so the order still reads as a scale before anything is chosen.
	 */
	/** `marked`: a step to point at without choosing it (the agent's recommendation): a warn-coloured ring and name until it is chosen. */
	type Option = { id: T; label: string; level?: string; color?: string; disabled?: boolean; title?: string; marked?: boolean };
	let {
		options,
		label,
		value,
		onchange,
		selected,
		ontoggle,
		disabled = false,
	}: {
		options: Option[];
		label: string;
		value?: T | null;
		onchange?: (id: T) => void;
		selected?: readonly T[];
		ontoggle?: (id: T) => void;
		/** the whole row: shown, not pressable (nothing to apply it to yet) */
		disabled?: boolean;
	} = $props();

	const multi = $derived(!!ontoggle);
	const on = (id: T) => (multi ? !!selected?.includes(id) : value === id);
	/** One Tab stop for a single choice: the chosen node, or the first one when nothing is chosen. */
	const stop = $derived(multi ? null : options.some((o) => o.id === value && !o.disabled) ? value : options.find((o) => !o.disabled)?.id);
</script>

<!-- arrows move a single choice; in a set of toggles they would toggle as they pass, so there each node is its own Tab stop -->
<div class="ladder" class:off={disabled} class:dense={options.length > 6} role="group" aria-label={label} aria-disabled={disabled || undefined} style:--n={options.length} use:rovingKeys={{ item: "button[data-roving]" }}>
	{#each options as o (o.id)}
		<button
			type="button"
			class="step tap"
			class:marked={o.marked}
			class:tinted={!!o.color}
			data-level={o.level}
			data-roving={multi ? undefined : ""}
			style:--lv={o.color ?? (o.level ? undefined : "var(--text)")}
			aria-pressed={on(o.id)}
			tabindex={multi || stop === o.id ? 0 : -1}
			disabled={disabled || o.disabled}
			title={o.title}
			onclick={() => (multi ? ontoggle?.(o.id) : value !== o.id && onchange?.(o.id))}
		>
			<span class="name">{o.label}</span>
		</button>
	{/each}
</div>

<style>
	/* Equal cells on every width (390px phone, eight steps: 44px each, "minimal" in 11px fits), so nothing wraps or scrolls. */
	.ladder {
		display: grid;
		grid-template-columns: repeat(var(--n), minmax(0, 1fr));
		border: 1px solid var(--border-strong);
		border-radius: var(--radius-control);
		background: var(--bg);
		overflow: hidden; /* the outer cells' fills keep to the frame's corners */
		transition: opacity var(--motion-fast) var(--ease-std);
	}
	.ladder.off {
		background: var(--disabled-bg);
		border-color: var(--disabled-border);
		color: var(--disabled-fg);
	}
	.step {
		position: relative;
		display: flex;
		align-items: center;
		justify-content: center;
		min-width: 0;
		height: 38px; /* a field's 40 less the 1px frame top and bottom */
		padding: 0 4px;
		background: none;
		border: 0;
		border-radius: 0;
		color: var(--text-dim);
		transition: background var(--motion-fast) var(--ease-std), color var(--motion-fast) var(--ease-std);
	}
	/* the hairline between cells, over both fills so it never vanishes beside a chosen one */
	.step + .step::before {
		content: "";
		position: absolute;
		inset-block: 0;
		left: -1px;
		width: 1px;
		background: var(--border);
		pointer-events: none;
	}
	.step:focus-visible {
		outline-offset: -2px; /* inside the cell: the frame clips anything outside it */
	}
	/* a strength or a costly speed names itself in its colour on every cell; a plain step (auto, standard) stays quiet */
	.step[data-level],
	.step.tinted {
		color: color-mix(in srgb, var(--lv) 80%, var(--text-dim));
	}
	.name {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		line-height: 20px;
		font-size: var(--fs-sm);
		font-weight: 500;
	}
	@media (hover: hover) {
		.step:hover:not(:disabled) {
			background: var(--bg-hover);
			color: var(--lv);
		}
	}
	.step[aria-pressed="true"] {
		background: color-mix(in srgb, var(--lv) 16%, transparent);
		color: var(--lv);
	}
	.step[aria-pressed="true"] .name {
		font-weight: 650;
	}
	.step.marked[aria-pressed="false"] {
		color: var(--warn);
		box-shadow: inset 0 0 0 1px var(--warn);
	}
	/* a step that cannot change (the last one a model offers, a speed it no longer lists) stays as drawn, not greyed */
	.step:disabled {
		cursor: default;
	}
	@media (max-width: 640px) {
		.name {
			font-size: var(--fs-xs);
		}
		/* seven or eight steps (the strengths, "자동" before them) on a 390px phone: 11px names */
		.dense .name {
			font-size: var(--fs-2xs);
			letter-spacing: -0.01em;
		}
		/* cells as wide as their names need ("minimal" wider than "off"), still filling the row, so the long ones breathe */
		.dense {
			grid-template-columns: repeat(var(--n), auto);
		}
		.dense .step {
			padding: 0 4px;
		}
	}
	@media (max-width: 380px) {
		.name {
			font-size: var(--fs-2xs);
		}
	}
</style>
