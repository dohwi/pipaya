<script lang="ts">
	import { t } from "../../lib/i18n";
	import { portal } from "../../lib/dialog";
	import { surfaceIn, surfaceOut } from "../../lib/motion";
	import { pastLabel } from "../../lib/format";
	import { lastChecked, summaryRows, tileMark, usedUp } from "../../lib/limit-meter";
	import type { LimitTile } from "../../lib/limit-strip";
	import Badge from "../ui/Badge.svelte";
	import LimitRows from "./LimitRows.svelte";

	/**
	 * One meter's details next to it: the tile's name, who reports it ("Relay 제공", "Alpha CLI 제공"), which account
	 * of how many it is (a CLI with several accounts has a meter per account), one bar per window with when it fills up
	 * again, and how old the reading is. Hover shows it with a mouse; a click pins it (touch, keyboard). "전체 보기" opens
	 * the full sheet.
	 */
	let {
		tile,
		source = "",
		inUse = false,
		index,
		total = 1,
		anchor,
		onenter,
		onleave,
		onall,
	}: {
		tile: LimitTile;
		/** Who reports the tile (an agent CLI or an extension); its prefix is dropped from the title. */
		source?: string;
		/** The account is the one its CLI works on now. */
		inUse?: boolean;
		/** Which of the CLI's accounts this meter is (0-based), when it has several; `total` counts them. */
		index?: number;
		total?: number;
		anchor: DOMRect;
		onenter: () => void;
		onleave: (e: PointerEvent) => void;
		onall: () => void;
	} = $props();

	const WIDTH = 296;
	const GAP = 4;
	const MARGIN = 8;
	const mark = $derived(tileMark(tile));
	let now = $state(Date.now());
	$effect(() => {
		const id = setInterval(() => (now = Date.now()), 30_000);
		return () => clearInterval(id);
	});
	const checked = $derived(lastChecked(tile));
	const summary = $derived(summaryRows(tile, mark, now));
	const account = $derived(index !== undefined ? tile.accounts[0] : undefined);
	/** A main window at 0%: the account cannot take work until it resets. */
	const exhausted = $derived(!!account && usedUp(account));
	/** "Relay · Alpha" under "Relay" reads as "Alpha": the source line says the rest. */
	const name = $derived(source && tile.label.startsWith(`${source} · `) ? tile.label.slice(source.length + 3) : tile.label);

	let el = $state<HTMLElement | null>(null);
	let pos = $state<{ left: number; top: number; max: number; above: boolean }>({ left: -9999, top: 0, max: 400, above: false });
	$effect(() => {
		if (!el) return;
		void tile; // re-place when the content changes
		const vw = window.innerWidth;
		const vh = window.innerHeight;
		const below = vh - anchor.bottom - GAP - MARGIN;
		const above = anchor.top - GAP - MARGIN;
		const h = el.scrollHeight;
		const up = below < h && above > below;
		const max = Math.max(120, Math.floor(up ? above : below));
		const left = Math.max(MARGIN, Math.min(anchor.left + anchor.width / 2 - WIDTH / 2, vw - WIDTH - MARGIN));
		const top = up ? Math.max(MARGIN, anchor.top - GAP - Math.min(h, max)) : anchor.bottom + GAP;
		pos = { left: Math.round(left), top: Math.round(top), max, above: up };
	});
	const status = (s: string) => (s === "auth" ? t("로그인 필요") : s === "error" ? t("잔량 조회 실패") : t("잔량 정보 없음"));
</script>

<div
	bind:this={el}
	class="lpop"
	class:above={pos.above}
	use:portal
	role="dialog"
	tabindex="-1"
	aria-label={[t("{name} 잔량", { name: tile.label }), account?.name, source ? t("{name} 제공", { name: source }) : ""].filter(Boolean).join(", ")}
	style:left="{pos.left}px"
	style:top="{pos.top}px"
	style:max-height="{pos.max}px"
	in:surfaceIn={{ y: pos.above ? 4 : -4 }}
	out:surfaceOut={{ y: pos.above ? 4 : -4 }}
	onpointerenter={onenter}
	onpointerleave={onleave}
>
	<div class="head">
		<div class="titles">
			<span class="title" title={tile.label}>{t("{name} 잔량", { name })}</span>
			{#if source}<span class="source" title={source}>{t("{name} 제공", { name: source })}</span>{/if}
		</div>
		<span class="count">{index !== undefined ? t("계정 {i}/{n}", { i: index + 1, n: total }) : t("계정 {n}개", { n: tile.accounts.length })}</span>
	</div>
	<div class="body" class:off={exhausted} title={exhausted ? t("한도 중 하나가 0%라 초기화될 때까지 쓸 수 없습니다") : undefined}>
		{#if account}
			<div class="who">
				<span class="name" title={account.name}>{account.name}</span>
				{#if inUse}<Badge size="sm" tone="ok">{t("사용 중")}</Badge>{/if}
				{#if exhausted}<span class="sr-only">{t("소진")}: {t("한도 중 하나가 0%라 초기화될 때까지 쓸 수 없습니다")}</span>{/if}
			</div>
		{/if}
		{#if summary.length}
			<LimitRows rows={summary} {now} off={exhausted} />
		{:else}
			<div class="status">{status(tile.accounts[0]?.status ?? "unavailable")}</div>
		{/if}
	</div>
	<div class="foot">
		<span class="updated">{checked ? t("{when} 업데이트", { when: pastLabel(checked, now) }) : ""}</span>
		<button type="button" class="all" onclick={onall}>{t("전체 보기")}</button>
	</div>
</div>

<style>
	.lpop {
		position: fixed;
		z-index: var(--z-tooltip);
		width: 296px;
		max-width: calc(var(--vw) - 16px);
		display: flex;
		flex-direction: column;
		border: 1px solid var(--border-strong);
		border-radius: var(--radius);
		background: var(--bg-elev);
		color: var(--text);
		box-shadow: var(--shadow-overlay);
		font-size: var(--fs-xs);
		line-height: 16px;
		overflow: hidden;
	}
	.head {
		flex: none;
		display: flex;
		align-items: baseline;
		justify-content: space-between;
		gap: 8px;
		padding: 8px 12px;
		border-bottom: 1px solid var(--border);
	}
	.titles {
		min-width: 0;
		display: flex;
		flex-direction: column;
	}
	.source {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-size: var(--fs-2xs);
		color: var(--text-faint);
	}
	.title {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-size: var(--fs-sm);
		line-height: 20px;
		font-weight: 600;
	}
	.count {
		flex: none;
		font-size: var(--fs-2xs);
		font-variant-numeric: tabular-nums;
		color: var(--text-faint);
	}
	.body {
		min-height: 0;
		overflow-y: auto;
		overscroll-behavior: contain;
		padding: 8px 12px;
	}
	/* the account this meter stands for, over its bars */
	.who {
		display: flex;
		align-items: center;
		gap: 8px;
		margin-bottom: 8px;
		line-height: 20px;
	}
	.name {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-weight: 600;
	}
	/* a used-up account: switched off, its name and bars in grey (red included) until it resets */
	.body.off .name {
		color: var(--text-faint);
	}
	.status {
		color: var(--text-faint);
		line-height: 20px;
	}
	.foot {
		flex: none;
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 8px;
		padding: 4px 12px;
		border-top: 1px solid var(--border);
		font-size: var(--fs-2xs);
		color: var(--text-faint);
		font-variant-numeric: tabular-nums;
	}
	.all {
		flex: none;
		height: 24px;
		margin-right: -8px; /* the label's ink on the 12px gutter: the button's own 8px padding bleeds out */
		padding: 0 8px;
		border-radius: var(--radius-sm);
		font-size: var(--fs-2xs);
		line-height: 16px;
		color: var(--text-dim);
	}
	@media (hover: hover) {
		.all:hover {
			background: var(--bg-hover);
			color: var(--text);
		}
	}
</style>
