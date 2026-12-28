<script lang="ts">
	import { collapseIn, collapseOut } from "../../../lib/motion";
	import { treePath } from "../../../lib/tree-path";
	import { groupKey } from "../../../lib/sidebar-model";
	import { isTerminalId, type TerminalInfo } from "../../../lib/terminal";
	import { getSidebarCtx, type SidebarNode } from "../../../lib/sidebar-ctx";
	import { drag, dragSource, dropTarget, type DropOpts } from "../../../lib/dnd.svelte";
	import { t } from "../../../lib/i18n";
	import { app } from "../../../lib/store.svelte";
	import Icon from "../../ui/Icon.svelte";
	import type { Tab } from "../../../lib/nav";
	import type { Group, Session } from "../../../lib/types";
	import GroupRow from "./GroupRow.svelte";
	import SessionRow from "./SessionRow.svelte";
	import TerminalRow from "./TerminalRow.svelte";

	/**
	 * A split tab in a folder. Open, it has no row of its own: its panes stand in the tabs' column, tied by a line at their
	 * left. The line is the split tab's handle: a click folds it, a drag moves it, a right click (or long press) opens its
	 * menu, its tooltip is the name. Folded, or while it is renamed, it is a header row (`GroupRow`). Something dropped on a
	 * pane joins the group. `nested`: conversations made by one of its panes, listed after them.
	 */
	let { n, g, members, drop, nested = [], dropOf }: { n: SidebarNode; g: Group; members: (Session | TerminalInfo)[]; drop: DropOpts; nested?: readonly Tab[]; dropOf: (x: Tab) => DropOpts } = $props();

	const kids = $derived(nested.flatMap((x) => (x.kind === "session" ? [x] : [])));
	const sb = getSidebarCtx();
	const folded = $derived(sb.isFolded(groupKey(g.id)));
	const railed = $derived(!folded && !sb.groupRename.is(g.id));
	const pinned = $derived(app.sidebar.isTabPinned(n.server.id, g.id));
	const interactive = $derived(n.state === "online" && !n.stale);
	const line = $derived(railed ? sb.marks.tabLine(g.id) : null);
	const name = $derived(t("{name} 그룹 접기", { name: g.name }));
	/** Between the panes only another split tab lands beside this one; a lone tab dropped on a pane joins it (memberTarget) */
	const blockDrop = $derived<DropOpts>({ ...drop, accepts: (id) => railed && app.groups.some((x) => x.id === id) && (drop.accepts?.(id) ?? true) });
</script>

<div
	class="grp"
	class:railed
	class:over={sb.marks.over(g.id)}
	class:before={line === "before"}
	class:after={line === "after"}
	class:carried={railed && drag.id === g.id}
	use:dragSource={{ id: g.id, origin: "sidebar", disabled: !railed || !n.current, menu: railed && interactive ? (pt) => sb.rowMenuAt(pt, n, { kind: "group", g }, false) : undefined }}
	use:dropTarget={blockDrop}
>
	{#if !railed}<GroupRow {n} {g} members={kids.length ? [...members, ...kids.map((x) => x.session)] : members} {drop} />{/if}
	{#if !folded}
		<div class="members fold" in:collapseIn out:collapseOut use:treePath={{ row: ".item.active", lead: 2 }}>
			<div class="panes">
				{#if railed}
					<button class="grprail" onclick={() => app.sidebar.toggleFolded(groupKey(g.id))} aria-expanded="true" aria-label={name} data-tip={pinned ? `${name} · ${t("고정됨")}` : name} use:dropTarget={drop}>
						<span class="tie" aria-hidden="true"></span>
						{#if pinned}<span class="gpin" aria-hidden="true"><Icon name="pin" /></span>{/if}
					</button>
				{/if}
				{#each members as m (m.id)}
					{#if isTerminalId(m.id)}
						<TerminalRow {n} x={m as TerminalInfo} drop={sb.memberTarget(n, m)} member />
					{:else}
						<SessionRow {n} x={m as Session} drop={sb.memberTarget(n, m)} member />
					{/if}
				{/each}
			</div>
			{#each kids as x (x.id)}<SessionRow {n} x={x.session} drop={dropOf(x)} under />{/each}
		</div>
	{/if}
</div>

<style>
	/* hairline between workspaces / groups */

	/* A split tab and its panes read as one tree: the book row on top, its panes hanging off a line under the book. */
	.grp {
		margin: 1px 0; /* full width like the other tabs, so the book sits where their icons do; 1px between rows like every other row */
		border-radius: var(--radius-sm);
	}
	.grp.over {
		background: var(--accent-soft);
	}
	.panes {
		position: relative;
	}
	/* open: no header, no tree. The panes' icons stand in the tabs' column (x 68) and a bracket ties the first to the last in
	   the chevron's (x 48) */
	.railed :global(.tree-path),
	.railed > .members > .panes :global(.branch) {
		display: none;
	}
	:global(:where(.side) .grp.railed > .members > .panes .item.member .open) {
		padding-left: 39px; /* grid: the pane icon centres on x 68, like a lone tab's */
	}
	.grprail {
		position: absolute;
		left: 24px; /* a 14px column centred where the fold chevrons are */
		top: 0;
		bottom: 0;
		z-index: 3; /* over the rows' open buttons and the selection wash */
		width: 14px;
		padding: 0;
		border-radius: var(--radius-xs);
		cursor: pointer;
	}
	.grprail:focus-visible {
		outline-offset: -2px;
	}
	.tie {
		position: absolute;
		left: 6px;
		right: 0;
		top: 16px; /* the middle of a 32px row */
		bottom: 16px;
		border: 1.5px solid var(--tree-line);
		border-right: 0;
		border-radius: 3px 0 0 3px;
		transition: border-color var(--motion-fast) var(--ease-std);
	}
	.grprail:focus-visible .tie {
		border-color: var(--text-dim);
	}
	@media (hover: hover) {
		.grprail:hover .tie {
			border-color: var(--text-dim);
		}
	}
	.gpin {
		position: absolute;
		left: 0;
		top: calc(50% - 7px);
		display: grid;
		place-items: center;
		width: 14px;
		height: 14px;
		background: var(--bg-side);
		border-radius: 50%;
		color: var(--pinned);
	}
	.gpin :global(svg) {
		width: 10px;
		height: 10px;
	}
	@media (pointer: coarse) {
		.tie {
			top: 20px; /* 40px rows */
			bottom: 20px;
		}
		.grprail::after {
			content: "";
			position: absolute;
			inset: 0 -9px; /* 32px wide for a finger */
		}
	}
	/* where a carried tab would land beside the whole split tab, as RowShell draws it for a row */
	.railed {
		position: relative;
		transition: margin var(--motion-fast) var(--ease-std);
	}
	.railed.before {
		margin-top: 25px; /* 24 gap + the usual 1px between rows */
	}
	.railed.after {
		margin-bottom: 25px; /* 24 gap + the usual 1px between rows */
	}
	.railed.before::before,
	.railed.after::after {
		content: "";
		position: absolute;
		left: 12px;
		right: 8px;
		height: 24px;
		background: linear-gradient(var(--accent), var(--accent)) center / 100% 2px no-repeat;
	}
	.railed.before::before {
		top: -24px;
	}
	.railed.after::after {
		bottom: -24px;
	}
	.railed.carried {
		opacity: 0.45;
	}
	/* the open pane's path: one element from the group down to its elbow, one step darker than the quiet rule. Only its height
	   moves (lib/tree-path), on the selection marker's time and curve, so the two travel together */
	.members {
		position: relative;
	}
	/* the quiet rules draw above the selection wash, so the open row no longer tints the rule that runs behind it */
	:global(:where(.side) .members .item .branch) {
		z-index: 2;
	}
	:global(:where(.side) .members .tree-path) {
		position: absolute;
		left: 50.25px; /* the rule's column: x 68 like .branch (46.25px from a row's left, x 21); .members starts 4px further left, at x 17 */
		top: -2px; /* up into the gap under the group row, where the first pane's rule starts */
		z-index: 3; /* above the rows' quiet rules (z 2, which overlap each other by 1px), which are above the selection wash (z 1) */
		width: 12px;
		height: var(--path-h, 0px); /* already counts the 2px lead above the first row (lib/tree-path) */
		box-sizing: border-box;
		border-left: 1.5px solid var(--text-dim);
		border-bottom: 1.5px solid var(--text-dim);
		border-bottom-left-radius: 3px;
		opacity: 1;
		pointer-events: none;
		transition: height var(--motion-normal) var(--ease), opacity var(--motion-fast) var(--ease-std);
	}
	:global(:where(.side) .members .tree-path[data-empty]) {
		opacity: 0;
	}
	:global(:where(.side) .members .item:last-child .branch::before) {
		bottom: calc(50% + 8px);
	}
	:global(:where(.side) .members .item:first-child .branch::before) {
		top: -2px; /* the first pane also reaches up into the gap under the book row */
	}
	/* a split tab being dragged takes its panes along */
	:global(:where(.side) .grp:has(> .item.carried) .members .item) {
		opacity: 0.45;
	}
</style>
