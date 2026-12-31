<script lang="ts">
	import { collapseIn, collapseOut } from "../../../lib/motion";
	import { msg, t } from "../../../lib/i18n";
	import { app } from "../../../lib/store.svelte";
	import { ACTIVITY_TONE, activitySummary } from "../../../lib/activity";
	import { tabPanes } from "../../../lib/nav";
	import { folderDropLine, hiddenByFolder, unreachable } from "../../../lib/sidebar-model";
	import { getSidebarCtx, type SidebarNode } from "../../../lib/sidebar-ctx";
	import Icon from "../../ui/Icon.svelte";
	import DirBlockView from "./DirBlock.svelte";
	import ProjectBlock from "./ProjectBlock.svelte";
	import ScheduledBlock from "./ScheduledBlock.svelte";
	import ListButton from "./ListButton.svelte";
	import FoldAllButton from "./FoldAllButton.svelte";
	import NewButton from "./NewButton.svelte";
	import { skeletonGate } from "../../../lib/skeleton-gate.svelte";

	/**
	 * One server's band in the sidebar: its header (fold, status, name, the conversation list and "+") and the folders under it.
	 * The header can be dragged to reorder servers (`single`: there is nothing to reorder).
	 */
	let { n, single }: { n: SidebarNode; single: boolean } = $props();

	const sb = getSidebarCtx();
	const afterLine = $derived.by(() => {
		const drop = sb.marks.block;
		if (sb.marks.carriedServer !== n.server.id || drop?.place !== "after" || !drop.id.startsWith("dir:")) return;
		return folderDropLine(n.blocks, n.server.id, app.sidebar.folded, drop.id.slice(4));
	});
	const statusText = { online: "", offline: msg("연결 안 됨"), unauthorized: msg("토큰 거부됨"), incompatible: msg("앱 업데이트 필요"), checking: msg("확인 중") };
	/** Cannot be read: the header stays but is locked, folded and dimmed (the sidebar also lists it last) */
	const off = $derived(unreachable(n.state));
	const sfold = $derived(off || sb.isFolded(n.server.id));
	/** The most urgent state among the server's conversations: tints the count while folded */
	const sstate = $derived(sfold ? activitySummary([...n.dirs, ...(n.scheduled ? [n.scheduled] : [])].flatMap((d) => d.tabs.flatMap((x) => tabPanes(x))).map((id) => sb.stateOfId(n, id))) : activitySummary([]));
	const srvMark = $derived(sb.marks.blockMark(`server:${n.server.id}`));
	/** The bones stay a moment once they were seen, so a list that lands just after they appeared does not flash them */
	const sk = skeletonGate(() => !n.loaded);
	/**
	 * Rows as they were at the last visit: per entry its header and the rows that were open under it (`shape`, capped).
	 * Folders start folded, so a device that never saw the server draws three folder rows.
	 */
	const BONE_W = [128, 88, 112, 72];
	const bones = $derived((app.links[n.server.id]?.shape ?? [1, 1, 1]).map((rows, d) => ({ dir: [96, 80, 112][d] ?? 96, tabs: BONE_W.slice(0, rows - 1) })));
</script>

	<section class="srv band" data-block={`server:${n.server.id}`} data-server="" class:carried={srvMark.carried} class:before={srvMark.before} class:after={srvMark.after} class:cur={n.current} class:off class:stale={n.stale && !off}>
		<div class="srvhead grabbable" class:folded={sfold} use:sb.dirSource={{ kind: "server", serverId: "", path: n.server.id, paths: [], disabled: single || off || Boolean(n.server.local), menu: (pt) => sb.headMenuAt(pt, n, null, n.server.id) }}>
			<button class="srvtoggle" disabled={off} onclick={() => app.sidebar.toggleFolded(n.server.id)} aria-expanded={!sfold} data-tip={(n.state === "online" ? "" : `${t(statusText[n.state])}\n`) + (n.root ? `${n.server.baseUrl}\n${n.root}` : n.server.baseUrl)}>
				<span class="sicon {n.state}"><Icon name="server" /></span>
				<span class="sname">{app.serverLabel(n.server)}</span>
				{#if off}
					<span class="sstat {n.state}">{t(statusText[n.state])}</span>
				{:else}
					<span class="chev" class:folded={sfold}><Icon name="chevron-down" /></span>
				{/if}
				{#if sfold && !off && (n.state === "online" || n.loaded)}<span class="cbadge tint {ACTIVITY_TONE[sstate.state]}" data-tip={sstate.label || t("{n}개", { n: n.total })} aria-label={sstate.label || undefined}>{sstate.count}</span>{/if}
			</button>
			{#if !off}
				<FoldAllButton serverId={n.server.id} />
				<ListButton serverId={n.server.id} name={t("닫은 대화 목록")} tip={t("닫은 대화 목록 (다시 열기·영구 삭제)")} />
				<NewButton {n} workdir="." key={n.server.id} name={app.serverLabel(n.server)} tip={t("이 서버에서 새 대화 또는 터미널")} />
			{/if}
		</div>

		{#if !sfold}
		<div class="fold" class:skeleton-out={sk.revealed} in:collapseIn out:collapseOut>
			{#if sk.showing}
				<!-- folders and tabs as bones on the sidebar's columns (folder icon 48, titles from x 80), 32px rows like the real ones -->
				<div class="sklist skeleton-in" aria-busy="true" aria-label={t("불러오는 중…")}>
					{#each bones as b, d (d)}
						<div class="skrow skdir"><i class="skeleton-bar skbar" style:width="{b.dir + 20}px"></i></div>
						{#each b.tabs as w, i (i)}
							<div class="skrow sktab"><i class="skeleton-bar skbar" style:width="{w}px" style:--sk-i={d * 2 + i + 1}></i></div>
						{/each}
					{/each}
				</div>
			{:else if n.total === 0}
				{#if n.blocks.length === 0 && !n.scheduled}
					<div class="nosess">{t("활성 대화 없음")}</div>
				{/if}
			{/if}

			{#if !sk.showing}
				{#each n.blocks as b (b.kind === "dir" ? b.dir.path : `project:${b.root}`)}
					{#if b.kind === "dir"}
						{#if !hiddenByFolder(b, n.server.id, app.sidebar.folded)}
							<DirBlockView {n} d={b.dir} section={b.section} descendants={b.descendants} {afterLine} />
						{/if}
					{:else}
						<ProjectBlock {n} root={b.root} dirs={b.dirs} inline={b.inline} />
					{/if}
				{/each}
				{#if n.scheduled}
					<ScheduledBlock {n} d={n.scheduled} />
				{/if}
			{/if}
		</div>
		{/if}
	</section>

<style>

	/* Bleed the header to both edges without changing the tree's column origins. */
	.srv.band {
		--start: 17px;
		--end: 21px;
		position: relative;
		padding: 0 var(--end) 8px var(--start);
	}
	/* There is no gap between consecutive folded headers. Paint the drop line inside the edge. */
	.srv.before::before,
	.srv.after::after {
		left: 0;
		right: 0;
		z-index: 6;
	}
	.srv.before::before { top: 0; }
	.srv.after::after { bottom: 0; }
	/* the rows are the copy kept from the last visit: drawn at once, a step quieter until the server confirms them */
	.srv.stale > .fold {
		color: var(--text-dim);
	}
	.srv > .fold {
		transition: opacity var(--motion-fast) var(--ease-std);
	}
	/* unreachable: the header steps its name down a colour and is locked. Fading the whole strip to 0.55 took the name to
	   2.6:1 and the red icon to 2.3:1 on the band, so it read as half gone rather than "down"; the icon's colour still says why */
	:global(:where(.side) .srv.off .sname) {
		font-weight: 500;
	}
	.srvtoggle:disabled {
		cursor: default;
	}
	.srvhead {
		display: flex;
		align-items: center;
		margin: 0 calc(-1 * var(--end)) 4px calc(-1 * var(--start));
		position: sticky;
		top: 0;
		z-index: 5; /* above tree guides, selection and the scroll fade */
		padding: 0 var(--end) 0 12px;
		background: color-mix(in srgb, var(--text) 4%, var(--bg-side));
		box-shadow: inset 0 -1px var(--border);
	}
	/* At high zoom trim the section gutters, never the tree steps. */
	@container sidebar-list (width < 212px) {
		.srv.band { --start: 9px; --end: 13px; }
		.srvhead { padding-left: 4px; }
		.srvhead .sicon { margin-right: 0; }
	}
	@container sidebar-list (width < 168px) {
		.srv.band { --start: 1px; --end: 9px; }
	}
	.srvhead:last-child { margin-bottom: 0; }
	.srv:has(> .srvhead:last-child) { padding-bottom: 0; }
	@media (pointer: coarse) {
		@container sidebar-list (width < 212px) {
			/* Keep the server name readable beside three distinct touch controls at high zoom. */
			.srvhead :global(.dirnew.tap) { width: 28px; }
			.srvhead :global(.dirnew.tap:last-child) { margin-right: -4px; } /* keep + centred on the same axis at the smaller touch size */
			.srvhead .sicon.online { display: none; }
		}
	}
	@media (hover: hover) {
		.srvhead:global([data-hovered]) {
			background: color-mix(in srgb, var(--text) 7%, var(--bg-side));
		}
	}
	/* pressing the name or the "+" darkens the whole strip one more step; the global row tint (a lighter square inside the strip) is switched off here */
	.srvhead:has(.srvtoggle:is(:active, :global([data-touch-press])):enabled),
	:global(:where(.side) .srvhead:has(.dirnew:is(:active, [data-touch-press]):enabled)) {
		background: color-mix(in srgb, var(--text) 9%, var(--bg-side));
	}
	.srvtoggle {
		--row-press: transparent;
	}
	:global(:where(.side) .srvhead .dirnew.on) {
		background: color-mix(in srgb, var(--text) 15%, var(--bg-side));
	}
	@media (hover: hover) {
		:global(:where(.side) .srvhead .dirnew[data-hovered]) {
			background: color-mix(in srgb, var(--text) 15%, var(--bg-side));
		}
	}
	.srvtoggle {
		flex: 1;
		min-width: 0;
		display: flex;
		align-items: center;
		gap: 4px;
		height: var(--server-head-h);
		padding: 0 4px;
		text-align: left;
		color: var(--text);
	}
	/* Folded: leave room only for the count and the new-chat button. */
	:global(:where(.side) .srvhead.folded .srvtoggle) {
		padding-right: 0;
	}
	.srv.off .srvtoggle {
		color: var(--text-dim);
	}
	.sicon {
		display: grid;
		flex: none;
		width: 16px;
		height: 16px;
		margin-right: 4px; /* 8px to the title, 4px from the title to the chevron */
		color: var(--text-dim);
	}
	.srv.cur .sicon.online {
		color: var(--text);
	}
	.sicon.offline {
		color: var(--danger);
	}
	.sicon.unauthorized,
	.sicon.incompatible {
		color: var(--warn);
	}
	.sicon.checking {
		animation: blink-cursor 1s ease-in-out infinite;
	}
	.sname {
		flex: 0 1 auto;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-size: var(--fs-md);
		font-weight: 650;
		line-height: 20px;
	}
	.sstat {
		flex: none;
		margin-left: 4px;
		max-width: 70%; /* leave room for the name beside a translated error */
		overflow: hidden;
		text-overflow: ellipsis;
		font-size: var(--fs-2xs);
		font-weight: 600;
		line-height: 16px; /* whole-pixel line box, centred on the name like the handle (ui/Handle) */
		white-space: nowrap;
	}
	.sstat.offline {
		color: var(--danger);
	}
	.sstat.unauthorized,
	.sstat.incompatible {
		color: var(--warn);
	}
	.nosess {
		padding: 4px 8px 4px 48px;
		font-size: var(--fs-xs);
		line-height: 20px; /* whole-pixel row (the body's 1.55 gave 26.59 and a 68.59px server card) */
		color: var(--text-faint);
	}
	.skrow {
		display: flex;
		align-items: center;
		height: 32px;
		margin: 1px 0; /* rows sit 1px apart, like .item */
	}
	.skdir {
		margin-top: 4px; /* folded folders sit 4 apart, like .dir */
		padding-left: 24px; /* the bone starts where the folder glyph does (.dirtoggle's 4 + the chevron's 14 + 6) and covers its name too */
	}
	.skdir:first-child {
		margin-top: 4px; /* the folder sits 4 under the header, like .dirblock:first-child > .dir */
	}
	@media (pointer: coarse) {
		.skrow {
			height: 40px; /* touch rows are 40px, like .dirtoggle and .item */
		}
	}
	.sktab {
		padding-left: 63px; /* the bone starts where a row's text does, after its icon (x 80: .item 4 + .open 39 + the 16px lead + its 4 gap, measured) */
	}
	/* one blunt block per row (a folder's glyph and name are a single bone), thick enough to read as a row, not a hairline */
	.skbar {
		height: 16px;
		max-width: 100%;
	}
	.sicon :global(svg) {
		width: 16px;
		height: 16px;
		stroke-width: 1.9;
	}
	/* a block being dragged fades */
	.srv.carried {
		opacity: 0.45;
	}
	.srvhead.grabbable {
		cursor: grab;
		-webkit-user-select: none;
		user-select: none;
		-webkit-touch-callout: none;
	}
	@media (hover: hover) {
	:global(:where(.side) .srvhead.folded .dirnew) {
		position: absolute;
		top: 50%;
		translate: 0 -50%;
		right: var(--end);
	}
	.srvhead.folded .cbadge {
		transition: opacity var(--motion-fast) var(--ease-std);
	}
	.srvhead.folded:is(:global([data-hovered]), :has(:global(:focus-visible))) .cbadge,
	.srvhead.folded:has(:global(.dirnew.on)) .cbadge {
		opacity: 0;
	}
	}
</style>
