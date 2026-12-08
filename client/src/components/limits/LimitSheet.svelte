<script lang="ts">
	import { t } from "../../lib/i18n";
	import Modal from "../ui/Modal.svelte";
	import DialogBody from "../ui/DialogBody.svelte";
	import IconButton from "../ui/IconButton.svelte";
	import Notice from "../ui/Notice.svelte";
	import AccountLimits from "../models/AccountLimits.svelte";
	import { limitBoard } from "../../lib/limit-board.svelte";
	import { rememberAccountOpen, rememberView, viewMemory, type LimitTile } from "../../lib/limit-strip";
	import { scrollMemory } from "../../lib/scroll-memory";

	/**
	 * Every account behind the strip, grouped by tile: the same one-account rows as the model picker. A bottom sheet on a
	 * phone. Remembers per server where it was scrolled and which accounts were open; `focus` scrolls to one tile instead.
	 */
	let { tiles, server, focus = null, onclose }: { tiles: LimitTile[]; server: string; focus?: string | null; onclose: () => void } = $props();

	// svelte-ignore state_referenced_locally
	const memory = viewMemory(server);
	// svelte-ignore state_referenced_locally
	const home = server; // the strip re-keys the sheet on a server switch; this one's memory stays with its own server
	let open = $state<Record<string, boolean>>(Object.fromEntries(memory.open.map((k) => [k, true])));
	function toggled(key: string, on: boolean) {
		if (!!open[key] === on) return;
		open = { ...open, [key]: on };
		rememberAccountOpen(home, key, on);
	}

	let body = $state<HTMLElement | null>(null);
	$effect(() => {
		if (!focus || !body) return;
		const el = body.querySelector<HTMLElement>(`[data-tile="${CSS.escape(focus)}"]`);
		// the sheet's own scroller only (scrollIntoView would move the page behind it too)
		if (el) body.scrollTop = el.getBoundingClientRect().top - body.getBoundingClientRect().top + body.scrollTop;
	});
	const sub = $derived(t("계정 {n}개", { n: tiles.reduce((n, tile) => n + tile.accounts.length, 0) }));
</script>

<Modal {onclose} title={t("계정 잔량")} {sub} width="s" portal>
	{#snippet headerActions()}
		<IconButton icon="retry" size="sm" label={t("잔량 다시 조회")} tip disabled={limitBoard.refreshing} onclick={() => void limitBoard.retry()} />
	{/snippet}
	<div class="wrap" bind:this={body} use:scrollMemory={{ axis: "y", initial: focus ? 0 : memory.sheet, save: (sheet) => rememberView(home, { sheet }) }}>
		<DialogBody>
			{#if limitBoard.problem}<Notice tone="warn" size="sm" onretry={() => void limitBoard.retry()}>{limitBoard.problem}</Notice>{/if}
			{#each tiles as tile (tile.id)}
				<section class="tile" data-tile={tile.id}>
					<div class="section-label">{tile.label}</div>
					{#each tile.accounts as a (a.key)}
						<AccountLimits card name={a.name} reading={a} loading={limitBoard.loading} bind:open={() => !!open[a.key], (on) => toggled(a.key, on)} />
					{/each}
				</section>
			{/each}
		</DialogBody>
	</div>
</Modal>

<style>
	/* the sheet's own scroller (DialogBody's would be recreated with it), so its position can be kept */
	.wrap {
		min-height: 0;
		overflow-y: auto;
		overscroll-behavior: contain;
	}
	.wrap > :global(.dbody) {
		overflow: visible;
	}
	.tile {
		display: flex;
		flex-direction: column;
		gap: 4px;
	}
	.tile + .tile {
		margin-top: 16px;
	}
	.tile .section-label {
		position: sticky; /* the CLI's name stays on top while its accounts scroll under it */
		top: calc(-1 * var(--dlg-body-t));
		z-index: 1;
		padding-block: 4px;
		background: var(--bg-elev);
	}
</style>
