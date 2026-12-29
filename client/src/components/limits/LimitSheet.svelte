<script lang="ts">
	import { t } from "../../lib/i18n";
	import { pastLabel } from "../../lib/format";
	import Modal from "../ui/Modal.svelte";
	import DialogBody from "../ui/DialogBody.svelte";
	import IconButton from "../ui/IconButton.svelte";
	import Notice from "../ui/Notice.svelte";
	import Badge from "../ui/Badge.svelte";
	import { limitStatus } from "./limit-status";
	import LimitRows from "./LimitRows.svelte";
	import { limitBoard } from "../../lib/limit-board.svelte";
	import { tileInitial } from "../../lib/limit-meter";
	import { rememberView, viewMemory, type LimitTile } from "../../lib/limit-strip";
	import { limitGroups } from "../../lib/limit-layout";
	import { scrollMemory } from "../../lib/scroll-memory";

	/** All accounts by provider, usable first. Keep the scroll position per server unless opened at a specific tile. */
	let { tiles, server, active = new Set(), focus = null, account, onclose }: { tiles: LimitTile[]; server: string; active?: ReadonlySet<string>; focus?: string | null; account?: string; onclose: () => void } = $props();

	// svelte-ignore state_referenced_locally
	const memory = viewMemory(server);
	// svelte-ignore state_referenced_locally
	const home = server; // the strip re-keys the sheet on a server switch; this one's memory stays with its own server

	let now = $state(Date.now());
	$effect(() => {
		const id = setInterval(() => (now = Date.now()), 30_000);
		return () => clearInterval(id);
	});
	const groups = $derived(limitGroups(tiles, active, now));
	const busy = $derived(limitBoard.loading || limitBoard.refreshing);

	let body = $state<HTMLElement | null>(null);
	$effect(() => {
		if (!focus || !body) return;
		const el = body.querySelector<HTMLElement>(`[data-tile="${CSS.escape(focus)}"]`);
		// the sheet's own scroller only (scrollIntoView would move the page behind it too)
		const first = body.querySelector<HTMLElement>("[data-tile]");
		if (el && first) body.scrollTop = el.offsetTop - first.offsetTop;
	});
	/** The newest reading, said once in the title line; a row names its own time only when it lags that by over 10 minutes. */
	const newest = $derived(Math.max(0, ...groups.flatMap((g) => g.accounts.map((a) => a.checked ?? 0))));
	const STALE_MS = 10 * 60_000;
	const count = $derived(tiles.reduce((n, tile) => n + tile.accounts.length, 0));
	const sub = $derived(
		busy ? t("잔량 조회 중…") : [count > 1 ? t("계정 {n}개", { n: count }) : "", newest ? t("{when} 업데이트", { when: pastLabel(newest, now) }) : ""]
			.filter(Boolean)
			.join(" · "),
	);
</script>

<Modal {onclose} title={t("계정 잔량")} {sub} width={count <= 1 ? "s" : "552px"} compact maxHeight="760px" safeArea portal>
	{#snippet headerActions()}
		<IconButton icon="retry" size="sm" label={t("잔량 다시 조회")} tip disabled={busy} onclick={() => void limitBoard.retry()} />
	{/snippet}
	<span class="sr-only" role="status">{busy ? t("잔량 조회 중…") : ""}</span>
	<!-- Keep a failed refresh in view even when the chosen account is far down the list. -->
	{#if limitBoard.problem}
		<div class="problem"><Notice tone="warn" role="alert" size="sm" onretry={busy ? undefined : () => void limitBoard.retry()}>{limitBoard.problem}</Notice></div>
	{/if}
	<div class="wrap" bind:this={body} use:scrollMemory={{ axis: "y", initial: focus ? 0 : memory.sheet, save: (sheet) => rememberView(home, { sheet }) }}>
		<DialogBody {busy}>
			{#if !groups.length && !limitBoard.problem && !busy}<div class="status" role="status">{t("잔량 정보 없음")}</div>{/if}
			{#each groups as g (g.tile.id)}
				<section class="tile" data-tile={g.tile.id} aria-label={g.tile.label}>
					{#each g.accounts as a (a.key)}
						<div class="acct" aria-current={a.key === account && count > 1 ? "true" : undefined} class:off={a.off} role="group" aria-label={a.name} data-tip={a.off ? t("한도 중 하나가 0%라 초기화될 때까지 쓸 수 없습니다") : undefined}>
							<div class="who">
								<div class="mark">
									{#if g.mark}
										{#if g.mark.image}
											<img class="glyph" src={g.mark.image} alt="" aria-hidden="true" draggable="false" />
										{:else}
											<svg class="glyph" viewBox="0 0 24 24" aria-hidden="true" fill={g.mark.color} fill-rule={g.mark.mark.evenodd ? "evenodd" : "nonzero"}>
												{#each g.mark.mark.d as d}<path {d} />{/each}
											</svg>
										{/if}
									{:else}
										<span class="glyph letter" aria-hidden="true">{tileInitial(g.tile.label)}</span>
									{/if}
								</div>
								<h3 class="identity">
									<span class="name" data-tip={a.name}>{a.name}</span>
									{#if a.off}<Badge size="sm">{t("소진")}</Badge>{/if}
								</h3>
								<div class="meta">{g.tile.label}{#if a.plan}{` · ${a.plan}`}{/if}</div>
								{#if a.off}<span class="sr-only">{t("한도 중 하나가 0%라 초기화될 때까지 쓸 수 없습니다")}</span>{/if}
								{#if a.checked && newest - a.checked > STALE_MS}<span class="when">{t("{when} 업데이트", { when: pastLabel(a.checked, now) })}</span>{/if}
							</div>
							{#if a.rows.length}
								<LimitRows rows={a.rows} {now} wide off={a.off} />
							{:else}
								<div class="status" class:issue={a.status === "auth" || a.status === "error"}>{limitStatus(a.status, limitBoard.loading)}</div>
							{/if}
						</div>
					{/each}
				</section>
			{/each}
		</DialogBody>
	</div>
</Modal>

<style>
	/* the sheet's own scroller (DialogBody's would be recreated with it), so its position can be kept */
	.wrap {
		position: relative;
		min-height: 0;
		overflow-y: auto;
		overscroll-behavior: contain;
	}
	.wrap > :global(.dbody) {
		overflow: visible;
		--dlg-px: 16px;
	}
	.tile + .tile {
		margin-top: 8px;
	}
	.problem {
		flex: none;
		max-height: calc(var(--dvh) * 0.3);
		overflow-y: auto;
		margin: var(--dlg-gap-sm) 16px;
	}
	.status.issue { color: var(--warn); }
	.tile {
		container-type: inline-size;
		display: grid;
		gap: 8px;
	}
	.mark {
		grid-row: 1 / span 2; /* Center on the name and plan, excluding any stale timestamp. */
		grid-column: 1;
		align-self: center;
	}
	.glyph {
		display: block;
		flex: none;
		width: 16px;
		height: 16px;
	}
	.letter {
		font-size: var(--fs-xs);
		line-height: 16px;
		font-weight: 600;
		text-align: center;
		color: var(--text-dim);
	}
	.acct {
		display: grid;
		grid-template-columns: minmax(0, 1fr) minmax(0, 1.2fr);
		align-items: center;
		gap: 16px;
		padding: 12px;
		background: var(--bg-set);
		border-radius: var(--radius-sm);
		font-size: var(--fs-xs);
		line-height: 16px;
	}
	.who {
		display: grid;
		grid-template-columns: 16px minmax(0, 1fr);
		column-gap: 8px;
	}
	.acct .status { text-align: right; overflow-wrap: anywhere; }
	@container (width < 496px) {
		.acct {
			grid-template-columns: minmax(0, 1fr);
			gap: 8px;
		}
		.acct .status { text-align: left; }
	}
	.identity, .meta, .when { grid-column: 2; }
	.identity {
		display: flex;
		align-items: center;
		margin: 0;
		gap: 8px;
		line-height: 20px;
	}
	.meta {
		overflow-wrap: anywhere;
		color: var(--text-dim);
	}
	.name {
		min-width: 0;
		overflow-wrap: anywhere;
		text-wrap: balance;
		font-size: var(--fs-sm);
		font-weight: 600;
	}
	.acct.off .name {
		color: var(--text-faint);
	}
	.when {
		font-size: var(--fs-2xs);
		line-height: 16px;
		font-variant-numeric: tabular-nums;
		color: var(--text-faint);
	}
	.status {
		line-height: 20px;
		color: var(--text-faint);
	}
</style>
