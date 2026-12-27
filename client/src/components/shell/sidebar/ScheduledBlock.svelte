<script lang="ts">
	import { collapseIn, collapseOut } from "../../../lib/motion";
	import { t } from "../../../lib/i18n";
	import { ACTIVITY_TONE, activitySummary } from "../../../lib/activity";
	import { dirPaneCount, tabPanes, type DirBlock as Dir } from "../../../lib/nav";
	import { dropTarget } from "../../../lib/dnd.svelte";
	import { app } from "../../../lib/store.svelte";
	import { dirKey } from "../../../lib/sidebar-model";
	import { getSidebarCtx, type SidebarNode } from "../../../lib/sidebar-ctx";
	import Icon from "../../ui/Icon.svelte";
	import SessionRow from "./SessionRow.svelte";

	/**
	 * Dedicated scheduled-task sessions of one server: sits below regular working-directory folders with the same
	 * 32px row and column grid as `DirBlock`, folded by default so recurring automation stays out of the way until opened.
	 */
	let { n, d }: { n: SidebarNode; d: Dir } = $props();

	const sb = getSidebarCtx();
	const key = $derived(dirKey(n.server.id, d.path));
	const folded = $derived(sb.isDirFolded(key, false));
	const cur = $derived(!app.graphOpen && n.current && app.activeTab?.dir.path === d.path);
	const dstate = $derived(activitySummary(d.tabs.flatMap((x) => tabPanes(x)).map((id) => sb.stateOfId(n, id))));
	const dcount = $derived(dirPaneCount(d));
	/** A standalone regular session dropped on this header moves into the scheduled list. */
	const accepts = (id: string) => {
		if (!n.current) return false;
		const s = app.session(id);
		return Boolean(s && !s.scheduled && !app.groupOf(id));
	};
	const onDrop = (id: string) => {
		void app.setSessionScheduled(id, true, true, n.server.id);
	};
</script>

<div class="dirblock schedblock" data-block={`dir:${d.path}`} data-server={n.server.id}>
	<div
		class="dir"
		class:folded
		class:cur
		class:over={sb.marks.over(key)}
		use:dropTarget={{ accepts, hover: sb.hover(key), drop: onDrop }}
	>
		<button
			class="dirfold"
			onclick={() => app.sidebar.toggleDir(key, false)}
			aria-expanded={!folded}
			aria-label={folded ? t("탭 펼치기") : t("탭 접기")}
			data-tip={folded ? t("탭 펼치기") : t("탭 접기")}
		>
			<span class="chev" class:folded><Icon name="chevron-down" /></span>
		</button>
		<button
			class="dirtoggle wide"
			onclick={() => app.openDir(n.server.id, d.path)}
			aria-current={cur ? "true" : undefined}
			data-tip={t("예약 전용 대화 ({n}개)", { n: dcount })}
		>
			<span class="dicon"><Icon name="clock" /></span>
			<span class="dlabel">
				<span class="dname">{t("예약")}</span>
			</span>
			{#if folded && dcount}
				<span class="cbadge tint {ACTIVITY_TONE[dstate.state]}" data-tip={dstate.label || t("{n}개", { n: dcount })} aria-label={dstate.label || undefined}>{dstate.count}</span>
			{/if}
		</button>
		<button
			class="dirnew tap"
			onclick={() => app.openScheduleNew(n.server.id)}
			aria-label={t("예약 추가")}
			data-tip={t("새 예약 작업 추가")}
		>
			<Icon name="plus" />
		</button>
	</div>
	{#if !folded}
		<div class="fold" in:collapseIn out:collapseOut>
			{#each d.tabs as tab (tab.id)}
				{#if tab.kind === "session"}
					{@const drop = { accepts: (id: string) => n.current && id !== tab.id && d.tabs.some((x) => x.id === id), hover: sb.tabHover(n, d, tab), drop: sb.tabDropAt(n, d, tab) }}
					<SessionRow {n} x={tab.session} {drop} />
				{/if}
			{/each}
		</div>
	{/if}
</div>

<style>
	.dirblock {
		position: relative;
	}
	.dicon > :global(svg) {
		width: 14px;
		height: 14px;
		stroke-width: 1.9;
	}
	.dir {
		display: flex;
		align-items: center;
		margin-top: 4px; /* every folder header stays 4px below the block above so toggling never shifts the clicked row */
		margin-right: -8px; /* like DirBlock, the highlight runs 8px past the content and the padding gives it back: "+" keeps x 256 */
		padding-right: 8px;
		border-radius: var(--radius-sm);
	}
	.dirfold {
		flex: none;
		display: flex;
		align-items: center;
		height: 32px; /* every row is 32px tall */
		padding-left: 4px; /* chevron x 28, matching DirBlock */
		border-radius: var(--radius-sm);
	}
	.dirtoggle {
		flex: 1;
		min-width: 0;
		display: flex;
		align-items: center;
		gap: 6px; /* alignment, not spacing: icon 14 + 6 puts the label on DirBlock's x 68 line */
		height: 32px; /* every row is 32px tall */
		border-radius: var(--radius-sm);
		padding: 0 4px 0 6px; /* alignment: 14 + 6 = the 20px column step (x 28 -> 48) */
		text-align: left;
		color: var(--text-dim);
		transition: color var(--motion-fast) var(--ease-std);
	}
	.dir.cur .dname {
		font-weight: 700;
	}
	.dir.folded .dirtoggle {
		padding-right: 0;
	}
	.dir.cur .dirtoggle {
		color: var(--text);
	}
	@media (hover: hover) {
		.dir:global([data-hovered]) .dirtoggle {
			color: var(--text);
		}
	}
	.dicon {
		display: grid;
		flex: none;
		width: 14px;
		color: var(--text-faint);
	}
	.dlabel {
		flex: 1;
		min-width: 0;
		display: flex;
		align-items: center;
		gap: 4px;
		line-height: 1;
	}
	.dname {
		flex: 0 1 auto;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-size: var(--fs-sm);
		font-weight: 500;
		line-height: 20px; /* whole-pixel line box centred by the row (DESIGN.md rule 3) */
	}
	.dir.over {
		outline: 1px solid var(--accent);
		outline-offset: -1px;
		background: var(--accent-soft);
	}
	@media (pointer: coarse) {
		.dirtoggle,
		.dirfold {
			height: 40px;
		}
	}
	@media (hover: hover) {
		.dir.folded {
			position: relative;
		}
		.dir.folded .dirnew {
			position: absolute;
			top: 50%;
			translate: 0 -50%;
			right: 8px; /* the row's right padding: the same centre (x 256) as when unfolded */
		}
		.dir.folded .cbadge {
			transition: opacity var(--motion-fast) var(--ease-std);
		}
		.dir.folded:global([data-hovered]) .cbadge {
			opacity: 0;
		}
	}
</style>
