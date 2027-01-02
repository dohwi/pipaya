<script lang="ts">
	/**
	 * An on/off switch. A button with role="switch" rather than a checkbox: the state is only what the caller says it
	 * is, so when an action fails (an extension that cannot start) the switch simply stays where it was.
	 */
	let {
		id,
		checked,
		disabled = false,
		label,
		describedby,
		onchange,
	}: {
		id?: string;
		checked: boolean;
		disabled?: boolean;
		label: string;
		describedby?: string;
		onchange: (on: boolean) => void;
	} = $props();
</script>

<button
	type="button"
	{id}
	role="switch"
	class="sw tap"
	aria-checked={checked}
	aria-label={label}
	aria-describedby={describedby}
	{disabled}
	onclick={() => onchange(!checked)}
>
	<span class="knob"></span>
</button>

<style>
	.sw {
		flex: none;
		position: relative;
		width: 38px;
		height: 22px;
		padding: 0;
		border: 1px solid var(--border-strong);
		border-radius: var(--radius-pill);
		background: var(--bg-active);
		transition:
			background var(--motion-fast) var(--ease-std),
			border-color var(--motion-fast) var(--ease-std),
			opacity var(--motion-fast) var(--ease-std);
	}
	.knob {
		position: absolute;
		top: 2px;
		left: 2px;
		width: 16px;
		height: 16px;
		border-radius: 50%;
		background: var(--text-dim);
		transition:
			width var(--motion-normal) var(--ease),
			transform var(--motion-normal) var(--ease),
			background-color var(--motion-fast) var(--ease-std);
	}
	.sw[aria-checked="true"] {
		background: var(--text);
		border-color: var(--text);
	}
	.sw[aria-checked="true"] .knob {
		transform: translateX(16px);
		background: var(--bg);
	}
	@media (hover: hover) {
		.sw:hover:not(:disabled) {
			border-color: var(--text-dim);
		}
		.sw[aria-checked="true"]:hover:not(:disabled) {
			background: color-mix(in srgb, var(--text) 85%, var(--bg));
		}
	}
	.sw:is(:active, :global([data-touch-press])):not(:disabled) .knob {
		width: 20px;
		border-radius: var(--radius-pill);
	}
	.sw[aria-checked="true"]:is(:active, :global([data-touch-press])):not(:disabled) .knob {
		transform: translateX(12px);
	}
	.sw:disabled {
		cursor: default;
	}
	.sw[aria-checked="false"]:disabled {
		background: var(--disabled-bg);
		border-color: var(--disabled-border);
	}
	.sw[aria-checked="false"]:disabled .knob {
		background: var(--disabled-fg);
	}
	/* Locked/busy while ON: keep the lit ON fill and contrasting knob at lower opacity so it reads as "on, cannot change" rather than "off". */
	.sw[aria-checked="true"]:disabled {
		opacity: 0.48;
	}
	.sw:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: 2px;
	}
	@media (prefers-reduced-motion: reduce) {
		.sw,
		.knob {
			transition: none;
		}
	}
</style>
