<script lang="ts">
	import type { Snippet } from "svelte";
	import { sheetPull } from "../../lib/sheet";
	import Button from "./Button.svelte";
	import Icon, { type IconName } from "./Icon.svelte";
	import Modal from "./Modal.svelte";

	/**
	 * The one "are you sure?" dialog: a round mark, a title, one line of explanation, optional extra content, and the
	 * answers stacked full width unless `paired` puts the safe action first in a two-button row. Every confirmation in the app goes through it,
	 * so they all look, focus and stack the same. Use `ConfirmButton` instead for a plain delete on a row.
	 *
	 *  tone     warn (default, amber), danger (red, for deleting) or neutral (grey, for a plain question)
	 *  actions  the `primary` one takes focus (so Enter does it, Esc cancels), or whichever has `focus`; at most one
	 *  busy     disables every answer and the scrim, for an action that is running
	 * `layer` is the nesting depth of the modal it opens over (see Modal).
	 */
	export type ConfirmAction = {
		label: string;
		/** Alternate label occupying the same space when a switch changes the action. */
		reserveLabel?: string;
		onclick: () => void;
		variant?: "primary" | "danger" | "default" | "ghost";
		/** red text on a ghost button, for "close without saving" */
		destructive?: boolean;
		/** takes focus (Enter does it); defaults to the `primary` one. Give it to "cancel" when the other answers destroy something. */
		focus?: boolean;
	};
	let {
		title,
		description,
		reserveDescription,
		paired = false,
		icon = "alert",
		tone = "warn",
		actions,
		oncancel,
		busy = false,
		layer = 4,
		portal = true,
		sheet = false,
		id = "confirm",
		children,
	}: {
		title: string;
		description?: string;
		reserveDescription?: string;
		/** Two actions only, safe action first in DOM and keyboard order. */
		paired?: boolean;
		icon?: IconName;
		tone?: "warn" | "danger" | "neutral";
		actions: ConfirmAction[];
		oncancel: () => void;
		busy?: boolean;
		layer?: 1 | 2 | 3 | 4 | 5;
		portal?: boolean;
		/** Opt in only for a bottom action sheet. */
		sheet?: boolean;
		id?: string;
		children?: Snippet;
	} = $props();
	const pair = $derived(paired && actions.length === 2 && !sheet);
</script>

<Modal onclose={() => !busy && oncancel()} dismissible={!busy} role="alertdialog" labelledby="{id}-title" describedby={description ? `${id}-desc` : undefined} width="s" {layer} {portal} {sheet}>
	<div class="cd" class:pair class:sheet use:sheetPull={{ onclose: () => !busy && oncancel(), disabled: !sheet || busy }}>
		{#if !pair}<span class="mark {tone}"><Icon name={icon} /></span>{/if}
		<h3 id="{id}-title">{title}</h3>
		{#if description}
			<p id="{id}-desc" class:reserve={!!reserveDescription}>
				<span>{description}</span>
				{#if reserveDescription}<span class="spacer" aria-hidden="true">{reserveDescription}</span>{/if}
			</p>
		{/if}
		{@render children?.()}
		<div class="btns" aria-live={pair ? "polite" : undefined}>
			{#each actions as a, i (pair ? i : a.label)}
				<Button
					variant={a.variant === "default" ? undefined : a.variant}
					class={a.destructive ? "danger-text" : undefined}
					disabled={busy}
					focus={a.focus ?? a.variant === "primary"}
					onclick={a.onclick}
				>
					{#if a.reserveLabel}
						<span class="reserve"><span>{a.label}</span><span class="spacer" aria-hidden="true">{a.reserveLabel}</span></span>
					{:else}{a.label}{/if}
				</Button>
			{/each}
		</div>
	</div>
</Modal>

<style>
	.cd { overflow: auto; display: flex; flex-direction: column; align-items: center; gap: 8px; padding: 24px var(--dlg-px) var(--dlg-foot-b); text-align: center; }
	@media (max-width: 640px) {
		.cd.sheet { padding-bottom: calc(var(--dlg-foot-b) + var(--sab)); }
	}
	.mark { flex: none; display: grid; place-items: center; width: 44px; height: 44px; margin-bottom: 4px; border-radius: 50%; }
	.mark :global(svg) { width: 22px; height: 22px; stroke-width: 1.8; }
	.warn { background: var(--warn-soft); color: var(--warn); }
	.danger { background: var(--danger-soft); color: var(--danger); }
	.neutral { background: var(--bg-elev); border: 1px solid var(--border); color: var(--text-dim); }
	h3 { margin: 0; font-size: var(--fs-lg); line-height: 24px; overflow-wrap: anywhere; }
	p { margin: 0; color: var(--text-dim); font-size: var(--fs-sm); line-height: 20px; word-break: keep-all; overflow-wrap: anywhere; }
	.btns { display: flex; flex-direction: column; gap: 8px; align-self: stretch; margin-top: 16px; }
	.btns :global(.btn) { width: 100%; }
	/* Keep a changing label's maximum footprint without a second accessible name. */
	.reserve { display: grid; grid-template-columns: minmax(0, 1fr); align-items: center; }
	.reserve > span { grid-area: 1 / 1; }
	.spacer { visibility: hidden; }
	.pair { align-items: stretch; text-align: start; padding-block: 24px; }
	.pair p { font-size: var(--fs-md); text-wrap: pretty; }
	.pair .btns { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
	.pair .btns :global(.btn) {
		min-width: 0;
		min-height: var(--control-h);
		height: auto;
		padding: 8px;
		font-size: var(--fs-md);
		line-height: 20px;
		white-space: normal;
		word-break: keep-all;
		overflow-wrap: anywhere;
		text-wrap: balance;
	}
	@media (pointer: coarse) {
		.pair .btns :global(.btn) { min-height: 44px; }
	}
	.pair .btns :global(.btn:enabled) {
		background: var(--bg-active);
		border-color: transparent;
		color: var(--text);
	}
	.pair .btns :global(.btn:enabled:is(.danger-text, .danger)) {
		background: var(--danger-soft);
		color: color-mix(in srgb, var(--danger) 80%, var(--text));
	}
	@media (hover: hover) {
		.pair .btns :global(.btn:enabled:hover) { border-color: var(--border-strong); }
	}
	@media (max-height: 480px) {
		.pair { padding-block: 12px; }
		.pair .btns { margin-top: 4px; }
	}
</style>
