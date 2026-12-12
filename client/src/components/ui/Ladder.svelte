<script lang="ts" generics="T extends string">
	import { rovingKeys } from "../../lib/roving";

	/**
	 * Ordered steps (off → max, auto → fast) as one framed bar of equal cells, the shape of `Segmented` and the model
	 * picker's option bar, so every choice in the app reads alike. Each cell is a button with its name centred.
	 *  - one choice (`value` + `onchange`): the chosen cell fills in its colour, arrow keys move it (one Tab stop, like `Segmented`);
	 *  - several (`selected` + `ontoggle`): each cell is its own toggle, filled when on.
	 * Colour: `level` sets `data-level` (the reasoning colours in app.css), `color` any other CSS colour; neither = the text colour.
	 * Only the chosen cell (and the one under the pointer) shows its colour, so a row of seven strengths stays calm.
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
			class="step wide tap"
			class:marked={o.marked}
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
	/* The same quiet bar as `Segmented` (app.css .seg): a --border frame, equal cells, a short hairline between them,
	   32px tall. Names stay quiet until chosen; the chosen cell fills softly in its colour and names itself in it. */
	.ladder {
		flex-shrink: 0;
		display: grid;
		grid-template-columns: repeat(var(--n), minmax(0, 1fr));
		border: 1px solid var(--border);
		border-radius: var(--radius-control);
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
		height: 30px; /* 32 less the 1px frame top and bottom */
		padding: 0 4px;
		background: none;
		border: 0;
		border-radius: 0;
		color: var(--text-dim);
		transition: background var(--motion-fast) var(--ease-std), color var(--motion-fast) var(--ease-std);
	}
	/* a short hairline between cells, gone beside the chosen one (it would only cut its fill) */
	.step + .step::before {
		content: "";
		position: absolute;
		inset-block: 0;
		left: -1px;
		width: 1px;
		height: 16px;
		margin-block: auto; /* the middle 16px of the cell */
		background: var(--border);
		pointer-events: none;
	}
	.step[aria-pressed="true"]::before,
	.step[aria-pressed="true"] + .step::before {
		opacity: 0;
	}
	.step:focus-visible {
		outline-offset: -2px; /* inside the cell: the frame clips anything outside it */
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
			color: var(--lv);
		}
	}
	.step[aria-pressed="true"] {
		background: color-mix(in srgb, var(--lv) 12%, transparent);
		color: var(--lv);
	}
	.step[aria-pressed="true"]:active:not(:disabled) {
		background: color-mix(in srgb, var(--lv) 16%, transparent);
	}
	.step[aria-pressed="true"] .name {
		font-weight: 600;
	}
	.step.marked[aria-pressed="false"] {
		color: var(--warn);
	}
	/* a step that cannot change (the last one a model offers, a speed it no longer lists) stays as drawn, not greyed */
	.step:disabled {
		cursor: default;
	}
	@media (max-width: 640px) {
		.name {
			font-size: var(--fs-xs);
		}
		/* seven or eight steps (the strengths, "자동" before them) on a 390px phone: 11px names in cells as wide as their
		   names ("minimal" wider than "off"), still filling the row */
		.dense {
			grid-template-columns: repeat(var(--n), auto);
		}
		.dense .name {
			font-size: var(--fs-2xs);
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
