<script lang="ts">
	import { app } from "../../lib/store.svelte";
	import { t } from "../../lib/i18n";
	import { edgeFade } from "../../lib/edge-fade";
	import { scrollMemory } from "../../lib/scroll-memory";
	import { limitBoard } from "../../lib/limit-board.svelte";
	import { limitTiles, rememberView, viewMemory } from "../../lib/limit-strip";
	import LimitSheet from "./LimitSheet.svelte";

	/**
	 * The always-visible account limits: one tile per CLI (and per source an extension reports), its name and the tightest
	 * window's remaining percent, coloured only when low. Scrolls sideways when the tiles do not fit, remembering where it
	 * was per server; a tile opens every account in a sheet. `place`: the header's right end, or the phone sidebar's top.
	 */
	let { place }: { place: "header" | "sidebar" } = $props();

	const tiles = $derived(limitTiles(limitBoard.accounts, app.prefs.limitHidden, app.link?.agentNames));
	const server = $derived(app.serverId ?? "");
	let sheet = $state<{ focus: string | null } | null>(null);
	/** Pinned per keyed block: a late save after a server switch still lands under the server it was made on. */
	const saver = (s: string) => (strip: number) => rememberView(s, { strip });
	const pct = (n: number) => `${Math.round(n)}%`;
</script>

{#if tiles.length && server}
	{#key server}
		<div class="strip edge-fade {place}" role="group" aria-label={t("계정 잔량")} use:edgeFade use:scrollMemory={{ axis: "x", initial: viewMemory(server).strip, save: saver(server) }}>
			{#each tiles as tile (tile.id)}
				<button
					type="button"
					class="tile tap"
					data-tone={tile.tone}
					title={tile.remaining === null ? `${tile.label} · ${t("잔량 정보 없음")}` : `${tile.label} · ${tile.window} ${pct(tile.remaining)}`}
					aria-haspopup="dialog"
					aria-label={tile.remaining === null ? `${tile.label} ${t("잔량 정보 없음")}` : `${tile.label} ${tile.window} ${t("잔량")} ${pct(tile.remaining)}${tile.tone === "danger" || tile.tone === "warn" ? ` · ${t("부족")}` : ""}`}
					onclick={() => (sheet = { focus: tile.id })}
				>
					<span class="name">{tile.label}</span>
					<span class="pct">{tile.remaining === null ? "–" : pct(tile.remaining)}</span>
				</button>
			{/each}
		</div>
	{/key}
{/if}
{#if sheet && server}
	<!-- a server switch closes it: what it remembers belongs to the server it opened on -->
	{#key server}<LimitSheet {tiles} {server} focus={sheet.focus} onclose={() => (sheet = null)} />{/key}
{/if}

<style>
	.strip {
		display: flex;
		align-items: center;
		gap: 4px;
		min-width: 0;
		overflow-x: auto;
		overscroll-behavior-x: contain;
		scroll-snap-type: x proximity;
		scrollbar-width: none;
	}
	.strip::-webkit-scrollbar {
		display: none;
	}
	/* header: shares the row with the title, never wider than it can spare */
	.header {
		flex: 0 1 auto;
		max-width: min(50%, 560px); /* room for about six tiles; the title (flex 1, min-width in Header) keeps the rest */
	}
	/* phone sidebar: its own row under the logo, on the 12px gutter the wordmark starts on */
	.sidebar {
		flex: none;
		padding: 8px 12px;
		scroll-padding-inline: 12px; /* snap the first tile to the gutter, not to the pane edge */
		border-bottom: 1px solid var(--border);
	}
	.tile {
		flex: none;
		display: inline-flex;
		align-items: center;
		gap: 4px;
		height: 28px;
		padding: 0 8px;
		border-radius: var(--radius-sm);
		font-size: var(--fs-xs);
		line-height: 16px;
		color: var(--text-dim);
		white-space: nowrap;
		scroll-snap-align: start;
	}
	.name {
		color: var(--text-faint);
	}
	.pct {
		font-variant-numeric: tabular-nums;
		color: var(--text);
	}
	.tile[data-tone="warn"] .pct {
		color: var(--warn);
	}
	.tile[data-tone="danger"] .pct {
		color: var(--danger);
	}
	.tile[data-tone="none"] .pct {
		color: var(--text-faint);
	}
	@media (hover: hover) {
		.tile:hover {
			background: var(--bg-hover);
		}
		.tile:hover .name {
			color: var(--text-dim);
		}
	}
</style>
