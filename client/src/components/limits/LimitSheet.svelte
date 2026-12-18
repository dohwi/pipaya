<script lang="ts">
	import { t } from "../../lib/i18n";
	import { pastLabel } from "../../lib/format";
	import Modal from "../ui/Modal.svelte";
	import DialogBody from "../ui/DialogBody.svelte";
	import IconButton from "../ui/IconButton.svelte";
	import Notice from "../ui/Notice.svelte";
	import Badge from "../ui/Badge.svelte";
	import LimitRows from "./LimitRows.svelte";
	import { limitBoard } from "../../lib/limit-board.svelte";
	import { lastChecked, summaryRows, tileMark, usedUp } from "../../lib/limit-meter";
	import { accountTiles, planLabel, rememberView, viewMemory, type LimitTile } from "../../lib/limit-strip";
	import { scrollMemory } from "../../lib/scroll-memory";

	/**
	 * "전체 보기": every account behind the strip, a card each, drawn like the meter's popover (the maker's bars per window,
	 * when it fills up again) so the two read as one thing. Grouped by tile under the maker's mark; usable accounts first,
	 * then used-up ones, then those without a reading. A bottom sheet on a phone. Remembers per server where it was
	 * scrolled; `focus` scrolls to one tile instead. The model picker keeps its plain numbers; this is the place for bars.
	 */
	let { tiles, server, active = new Set(), focus = null, onclose }: { tiles: LimitTile[]; server: string; active?: ReadonlySet<string>; focus?: string | null; onclose: () => void } = $props();

	// svelte-ignore state_referenced_locally
	const memory = viewMemory(server);
	// svelte-ignore state_referenced_locally
	const home = server; // the strip re-keys the sheet on a server switch; this one's memory stays with its own server

	let now = $state(Date.now());
	$effect(() => {
		const id = setInterval(() => (now = Date.now()), 30_000);
		return () => clearInterval(id);
	});
	const groups = $derived(
		tiles.map((tile) => {
			const mark = tileMark(tile);
			return {
				tile,
				mark,
				accounts: accountTiles(tile, active).map((one) => {
					const a = one.accounts[0]!;
					const inUse = tile.accounts.length > 1 && active.has(a.key);
					return { key: a.key, name: a.name, plan: planLabel(a.plan), status: a.status, off: usedUp(a), inUse, checked: lastChecked(one), rows: summaryRows(one, mark, now) };
				}),
			};
		}),
	);
	const status = (s: string) =>
		limitBoard.loading ? t("잔량 조회 중…") : s === "auth" ? t("로그인 필요") : s === "error" ? t("잔량 조회 실패") : t("잔량 정보 없음");

	let body = $state<HTMLElement | null>(null);
	$effect(() => {
		if (!focus || !body) return;
		const el = body.querySelector<HTMLElement>(`[data-tile="${CSS.escape(focus)}"]`);
		// the sheet's own scroller only (scrollIntoView would move the page behind it too)
		if (el) body.scrollTop = el.getBoundingClientRect().top - body.getBoundingClientRect().top + body.scrollTop;
	});
	/** The newest reading, said once in the title line; a card names its own time only when it lags that by over 10 minutes. */
	const newest = $derived(Math.max(0, ...groups.flatMap((g) => g.accounts.map((a) => a.checked ?? 0))));
	const STALE_MS = 10 * 60_000;
	const sub = $derived(
		[t("계정 {n}개", { n: tiles.reduce((n, tile) => n + tile.accounts.length, 0) }), newest ? t("{when} 업데이트", { when: pastLabel(newest, now) }) : ""]
			.filter(Boolean)
			.join(" · "),
	);
</script>

<Modal {onclose} title={t("계정 잔량")} {sub} width="xl" maxHeight="760px" portal>
	{#snippet headerActions()}
		<IconButton icon="retry" size="sm" label={t("잔량 다시 조회")} tip disabled={limitBoard.refreshing} onclick={() => void limitBoard.retry()} />
	{/snippet}
	<div class="wrap" bind:this={body} use:scrollMemory={{ axis: "y", initial: focus ? 0 : memory.sheet, save: (sheet) => rememberView(home, { sheet }) }}>
		<DialogBody>
			{#if limitBoard.problem}<div class="problem"><Notice tone="warn" size="sm" onretry={() => void limitBoard.retry()}>{limitBoard.problem}</Notice></div>{/if}
			{#each groups as g (g.tile.id)}
				<section class="tile" data-tile={g.tile.id} aria-label={g.tile.label}>
					<div class="head">
						{#if g.mark}
							{#if g.mark.image}
							<img class="glyph" src={g.mark.image} alt="" aria-hidden="true" draggable="false" />
							{:else}
							<svg class="glyph" viewBox="0 0 24 24" aria-hidden="true" fill={g.mark.color} fill-rule={g.mark.mark.evenodd ? "evenodd" : "nonzero"}>
								{#each g.mark.mark.d as d}<path {d} />{/each}
							</svg>
							{/if}
						{:else}
							<span class="glyph letter" aria-hidden="true">{g.tile.label.replace(/^CLIProxy · /, "").slice(0, 1)}</span>
						{/if}
						<h3 class="label" title={g.tile.label}>{g.tile.label}</h3>
						{#if g.accounts.length > 1 && groups.length > 1}<span class="count">{t("계정 {n}개", { n: g.accounts.length })}</span>{/if}
					</div>
					<div class="accts">
					{#each g.accounts as a (a.key)}
						<div class="acct" class:off={a.off} role="group" aria-label={a.name} title={a.off ? t("한도 중 하나가 0%라 초기화될 때까지 쓸 수 없습니다") : undefined}>
							<div class="who">
								<span class="name" title={a.name}>{a.name}</span>
								{#if a.inUse}<Badge size="sm" tone="ok">{t("사용 중")}</Badge>{/if}
								{#if a.plan}<span class="plan" title={a.plan}>{a.plan}</span>{/if}
								{#if a.off}<span class="sr-only">{t("소진")}: {t("한도 중 하나가 0%라 초기화될 때까지 쓸 수 없습니다")}</span>{/if}
								{#if a.checked && newest - a.checked > STALE_MS}<span class="when">{t("{when} 업데이트", { when: pastLabel(a.checked, now) })}</span>{/if}
							</div>
							{#if a.rows.length}
								<LimitRows rows={a.rows} {now} wide off={a.off} />
							{:else}
								<div class="status">{status(a.status)}</div>
							{/if}
						</div>
					{/each}
					</div>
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
	.problem {
		margin-bottom: 16px;
	}
	.tile {
		display: flex;
		flex-direction: column;
		gap: 8px;
	}
	.tile + .tile {
		margin-top: 24px;
	}
	/* the maker's mark and the tile's name, kept on top while its accounts scroll under it */
	.head {
		position: sticky;
		top: calc(-1 * var(--dlg-body-t));
		z-index: 1;
		display: flex;
		align-items: center;
		gap: 8px;
		padding-block: 4px;
		background: var(--bg-elev);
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
	.label {
		min-width: 0;
		margin: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-size: var(--fs-sm);
		line-height: 20px;
		font-weight: 600;
	}
	.count {
		margin-left: auto;
		flex: none;
		font-size: var(--fs-2xs);
		line-height: 16px;
		font-variant-numeric: tabular-nums;
		color: var(--text-faint);
	}
	/* accounts side by side once the dialog is wide enough (two at XL, more on big screens); one column on phones */
	.accts {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(min(100%, 320px), 1fr));
		gap: 8px;
		align-items: start;
	}
	/* one account: the dialog's hairline tinted card (ListItem's), 12px inside its border */
	.acct {
		display: flex;
		flex-direction: column;
		gap: 8px;
		padding: 12px;
		border: 1px solid var(--border);
		border-radius: var(--radius-sm);
		background: var(--bg-side);
		font-size: var(--fs-xs);
		line-height: 16px;
	}
	.who {
		display: flex;
		align-items: center;
		gap: 8px;
		min-width: 0;
		line-height: 20px;
	}
	.name,
	.plan {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.plan {
		flex: none;
		max-width: 35%;
		color: var(--text-dim);
	}
	.name {
		font-size: var(--fs-sm);
		font-weight: 600;
	}
	/* used up: switched off (name and bars in grey, red included) and sorted under the usable ones. It keeps the card's
	   tint: a bare card read brighter than the live ones on a light theme. */
	.acct.off .name {
		color: var(--text-faint);
	}
	.who:has(.when) {
		flex-wrap: wrap;
		row-gap: 4px;
	}
	.when {
		margin-left: auto;
		flex: none;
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
