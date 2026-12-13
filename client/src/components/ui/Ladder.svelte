<script lang="ts" generics="T extends string">
	import { rovingKeys } from "../../lib/roving";

	/**
	 * Ordered steps (off → max, auto → fast) as a row of round nodes on a quiet rail ("○─○─●─○"), each node's name under
	 * it. One shape everywhere a strength or speed is set: the model picker's rows, a model's page, a sheet of its defaults.
	 *  - one choice (`value` + `onchange`): the chosen node fills, arrow keys move it (one Tab stop, like `Segmented`);
	 *  - several (`selected` + `ontoggle`): each node is its own toggle, filled when on.
	 * Colour: `level` sets `data-level` (the reasoning colours in app.css), `color` any other CSS colour; neither = the text colour.
	 * Only the chosen node (and the one under the pointer) shows its colour and the rail never does, so seven strengths stay calm.
	 * 36px tall, no frame: it sits beside a label in a row or under one in a settings group.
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
		autofocus = false,
	}: {
		options: Option[];
		label: string;
		value?: T | null;
		onchange?: (id: T) => void;
		selected?: readonly T[];
		ontoggle?: (id: T) => void;
		/** the whole row: shown, not pressable (nothing to apply it to yet) */
		disabled?: boolean;
		/** focus the chosen step on mount (a composer tag that stands for this choice was clicked) */
		autofocus?: boolean;
	} = $props();

	const multi = $derived(!!ontoggle);
	const on = (id: T) => (multi ? !!selected?.includes(id) : value === id);
	/** One Tab stop for a single choice: the chosen node, or the first one when nothing is chosen. */
	const stop = $derived(multi ? null : options.some((o) => o.id === value && !o.disabled) ? value : options.find((o) => !o.disabled)?.id);
	let root = $state<HTMLElement | null>(null);
	$effect(() => {
		if (!autofocus || !root) return;
		// after the dialog around it has placed itself
		const id = requestAnimationFrame(() => root?.querySelector<HTMLElement>('button[tabindex="0"]')?.focus());
		return () => cancelAnimationFrame(id);
	});
</script>

<!-- arrows move a single choice; in a set of toggles they would toggle as they pass, so there each node is its own Tab stop -->
<div class="ladder" class:off={disabled} class:dense={options.length > 6} role="group" aria-label={label} aria-disabled={disabled || undefined} style:--n={options.length} bind:this={root} use:rovingKeys={{ item: "button[data-roving]" }}>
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
			<span class="node" aria-hidden="true"></span>
			<span class="name">{o.label}</span>
		</button>
	{/each}
</div>

<style>
	/* Equal columns, each at most 80px, so three speeds do not spread over a whole dialog and the first node always sits
	   on the row's left edge (a strength row and a speed row under it start on one line). */
	.ladder {
		flex-shrink: 0;
		display: grid;
		grid-template-columns: repeat(var(--n), minmax(0, 1fr));
		width: min(100%, calc(var(--n) * 80px));
		transition: opacity var(--motion-fast) var(--ease-std);
	}
	.ladder.off {
		opacity: 0.5;
	}
	/* node (12), 4px, name (16), 2px above and below: 36px */
	.step {
		position: relative;
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 4px;
		min-width: 0;
		padding: 2px 0; /* 12 + 4 + 16 + 2 + 2 = 36px: the row stays on the 4px grid with a 12px node */
		background: none;
		border: 0;
		border-radius: var(--radius-control);
		color: var(--text-dim);
	}
	/* the rail: a 2px line from the node before to this one, stopping 4px short of both rings ("○─○"), so it needs no
	   background behind the nodes and reads the same on a dialog, a settings group or a chat */
	.step + .step::before {
		content: "";
		position: absolute;
		top: 7px; /* 2 padding + 6 (half the 12px node) - 1 (half the 2px rail) */
		left: calc(-50% + 10px); /* the previous column's centre, past its 6px ring and a 4px gap */
		right: calc(50% + 10px);
		height: 2px;
		border-radius: 1px;
		background: var(--border-strong);
		pointer-events: none;
	}
	.step:focus-visible {
		outline-offset: -2px; /* inside the cell: a neighbour's name would cover a ring outside it */
	}
	.node {
		flex: none;
		width: 12px;
		height: 12px;
		box-sizing: border-box;
		border-radius: 50%;
		border: 2px solid var(--border-strong);
		transition:
			background var(--motion-fast) var(--ease-std),
			border-color var(--motion-fast) var(--ease-std),
			scale var(--motion-fast) var(--ease-std);
	}
	/* a name may run a few px past its column ("minimal" in 11px on a phone); its neighbours' names are short enough
	   that they never meet, so it is never cut */
	.name {
		white-space: nowrap;
		line-height: 16px;
		font-size: var(--fs-xs);
		font-weight: 500;
		transition: color var(--motion-fast) var(--ease-std);
	}
	@media (hover: hover) {
		.step:hover:not(:disabled) {
			color: var(--text);
		}
		.step:hover:not(:disabled) .node {
			scale: 1.15;
		}
		.step[aria-pressed="false"]:hover:not(:disabled) .node {
			border-color: var(--lv);
		}
	}
	.step[aria-pressed="true"] {
		color: var(--lv);
	}
	.step[aria-pressed="true"] .name {
		font-weight: 600;
	}
	.step[aria-pressed="true"] .node {
		background: var(--lv);
		border-color: var(--lv);
	}
	.step.marked[aria-pressed="false"] {
		color: var(--warn);
	}
	.step.marked[aria-pressed="false"] .node {
		border-color: var(--warn);
	}
	/* a step that cannot change (the last one a model offers, a speed it no longer lists) stays as drawn, not greyed */
	.step:disabled {
		cursor: default;
	}
	/* seven or eight steps (the strengths, "자동" before them) on a phone: 11px names keep "minimal" and "medium" apart */
	@media (max-width: 640px) {
		.dense .name {
			font-size: var(--fs-2xs);
		}
	}
</style>
