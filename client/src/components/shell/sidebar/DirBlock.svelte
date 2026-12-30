<script lang="ts">
	import { folderFold } from "../../../lib/motion";
	import { tail, tailKeepLast, twinParentCandidates } from "../../../lib/fit-text";
	import { t } from "../../../lib/i18n";
	import { ACTIVITY_TONE, activitySummary } from "../../../lib/activity";
	import { dirPaneCount, tabPanes } from "../../../lib/nav";
	import { app } from "../../../lib/store.svelte";
	import { dropTarget } from "../../../lib/dnd.svelte";
	import type { DirBlock as Dir } from "../../../lib/nav";
	import { asWorkdir, branchKey, dirKey, parentPath } from "../../../lib/sidebar-model";
	import FolderTabs from "./FolderTabs.svelte";
	import { branchLabel } from "../../../lib/projects";
	import { getSidebarCtx, type SidebarNode } from "../../../lib/sidebar-ctx";
	import Icon from "../../ui/Icon.svelte";
	import InlineRenameField from "../../ui/InlineRenameField.svelte";
	import PinMark from "../../ui/PinMark.svelte";
	import ListButton from "./ListButton.svelte";
	import NewButton from "./NewButton.svelte";
	import ProjectMark from "./ProjectMark.svelte";
	import { folderIcon } from "@shared/sidebar-icons";
	import { markOf } from "../../../lib/project-icons.svelte";

	/**
	 * One folder of a server: its header (fold, name, "+") and, once opened, its tabs. Folders start folded: the tab bar
	 * lists the open folder's tabs, so the sidebar is a list of places. Inside a project they start open: the project header
	 * already folds them all. The chevron opens or folds the list; the name shows
	 * the folder (its last used tab). Inside a project the folder is named by its branch. The header can be dragged to
	 * reorder folders, and a split-tab pane dropped on it steps out of its group.
	 */
	/** `inProject`: listed under a project header; "git" names the folder by its branch, "manual" (hand-made) by its own label */
	let { n, d, inProject = false, section, descendants, afterLine }: { n: SidebarNode; d: Dir; inProject?: false | "git" | "manual"; section?: string; descendants?: Dir[]; afterLine?: string } = $props();

	const sb = getSidebarCtx();
	const key = $derived(dirKey(n.server.id, d.path));
	const branchFold = $derived(branchKey(n.server.id, d.path));
	const folded = $derived(descendants ? sb.isFolded(branchFold) : sb.isDirFolded(key, !!inProject));
	const foldLabel = $derived(descendants ? (folded ? t("펼치기") : t("접기")) : (folded ? t("탭 펼치기") : t("탭 접기")));
	function toggle() {
		if (descendants) app.sidebar.toggleFolded(branchFold);
		else app.sidebar.toggleDir(key, !!inProject);
	}
	/** Inside a project: the folder is named by the branch checked out there (a project lists one repository's worktrees) */
	const repo = $derived(inProject === "git" ? n.repos[d.path] ?? null : null);
	const branch = $derived(repo ? branchLabel(d.path, repo) : null);
	/** The folder whose tabs the tab bar shows */
	/** (while the tab bar lists its whole project, the project's row is the open one instead) */
	const activePath = $derived(app.activeTab?.dir.path ?? app.workdirAbs);
	const cur = $derived(!app.graphOpen && n.current && (d.path === activePath || !!(folded && descendants?.some(child => child.path === activePath))) && !(inProject && app.stripDirs.length > 1));
	const mark = $derived(sb.marks.blockMark(`dir:${d.path}`, n.server.id));
	const pinned = $derived(app.sidebar.isPinned(n.server.id, d.path));
	const siblings = $derived(n.folderLabels.get(d.path));
	const sub = $derived(siblings?.subsection);
	const label = $derived(sub?.full ?? sb.shortLabel(n, d.path));
	const face = $derived(markOf(d.path, n.repos[d.path]?.root, n.home, (p) => app.sidebar.projectName(n.server.id, p) ?? app.sidebar.dirName(n.server.id, p)));
	const custom = $derived(folderIcon(app.links[n.server.id]?.sidebarIcons ?? {}, d.path, n.repos[d.path]));
	const parent = $derived(sb.pretty(n, d.path));
	const alias = $derived(app.sidebar.dirName(n.server.id, d.path));
	const usesBranch = $derived(Boolean(branch && !alias));
	/** What shows dim after the name: the path above it, without the part the name already says */
	const above = $derived(parentPath(d.path, n.home, usesBranch ? branch!.name : label));
	const peerAboves = $derived(siblings?.parents.filter(p => p.path !== d.path).map(p => p.above) ?? []);
	const peerBranchNames = $derived(siblings?.branchNames.filter(name => name !== branch?.name) ?? []);
	const branchNameHints = $derived(
		usesBranch && branch ? twinParentCandidates(branch.name, peerBranchNames, { compact: false }) : [],
	);
	const twin = $derived(peerAboves.length > 0);
	const twinHints = $derived(twin && above ? twinParentCandidates(above, peerAboves) : []);
	/** The most urgent state among the folder's tabs: tints the count while folded */
	const counted = $derived(folded && descendants ? [d, ...descendants] : [d]);
	const dstate = $derived(activitySummary(counted.flatMap(dir => dir.tabs.flatMap(x => tabPanes(x))).map(id => sb.stateOfId(n, id))));
	const dcount = $derived(counted.reduce((count, dir) => count + dirPaneCount(dir), 0));
	/** No tabs inside: keep the chevron's column for alignment, but hide the arrow and never mount an empty fold block */
	const empty = $derived(d.tabs.length === 0);
</script>

{#snippet folderMark()}
	<span class="dicon">
		{#if inProject === "git" || ((inProject || section) && !custom)}
			<Icon name={branch ? "fork" : "folder"} />
		{:else}
			<ProjectMark {custom} name={face.name} seed={face.seed} server={n.server.id} id={face.id} dirs={[d]} fallback="folder" />
		{/if}
		{#if pinned}<PinMark />{/if}
	</span>
{/snippet}

<!-- A drop and drag target for folders; the folder toggle inside is a real button. -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="dirblock" class:nested={!!section} class:subhead={!!section || !!inProject} class:inproj={!!inProject} data-block={`dir:${d.path}`} data-server={n.server.id} class:carried={mark.carried} class:before={mark.before} class:after={afterLine ? afterLine === d.path : mark.after} class:sectionAfter={!!section && afterLine === d.path && !mark.after}>
	{#if section || inProject}
		<span class="guide" aria-hidden="true"></span>
	{:else if descendants && !folded}
		<span class="trunk" aria-hidden="true"></span>
	{/if}
	<div
		class="dir grabbable"
		class:folded
		class:empty={empty && !descendants}
		class:cur
		class:over={sb.marks.over(key) || mark.over}
		use:dropTarget={{ accepts: sb.acceptsOnDir(n, d.path), hover: sb.hover(key), drop: sb.dropOnDir(n, d.path) }}
		use:sb.dirSource={{ kind: "dir", serverId: n.server.id, path: d.path, paths: n.paths, disabled: n.dirs.length < 2 && n.blocks.length < 2, menu: (pt) => sb.headMenuAt(pt, n, d.path, key) }}
	>
		{#if empty && !descendants}
			<span class="dirfold" aria-hidden="true"><span class="chev hidden"><Icon name="chevron-down" /></span></span>
		{:else}
			<button class="dirfold" onclick={toggle} aria-expanded={!folded} aria-label={descendants || sub ? `${label} · ${foldLabel}` : foldLabel} data-tip={foldLabel}>
				<span class="chev" class:folded><Icon name="chevron-down" /></span>
			</button>
		{/if}
		{#if sb.dirRename.is(key)}
			<div class="dirtoggle">
				{@render folderMark()}
				<span class="dlabel">
					<InlineRenameField
						variant="heading"
						value={sb.dirRename.draft}
						maxlength={60}
						oninput={(v) => (sb.dirRename.draft = v)}
						oncommit={() => sb.commitDirRename(n, d.path)}
						oncancel={() => sb.dirRename.cancel()}
						stopClick
						stopKeys
					/>
				</span>
			</div>
		{:else}
			<button class="dirtoggle wide" onclick={() => d.tabs.length ? app.openDir(n.server.id, d.path) : descendants ? toggle() : undefined} aria-disabled={empty && !descendants ? "true" : undefined} aria-current={cur ? "true" : undefined} data-tip={parent}>
				{@render folderMark()}
				<span class="dlabel">
					{#if usesBranch && branch}
						<!-- a path inside the worktree keeps its distinguishing folder (`…/alpha/app` instead of collapsing twins to `…/app`) -->
						<span class="dname mono" data-tip={branch.name} use:tailKeepLast={branchNameHints}></span>
						{#if branch.sub}
							<span class="dparent mono" use:tail={branch.sub}></span>
						{/if}
					{:else if sub}
						<span class="sr-only">{alias ? `${label} · ${parent}` : parent}</span>
						<span class="dname relative" aria-hidden="true">
							{#if sub.prefix}<span class="prefix">{sub.prefix}</span>{/if}
							<span class="leaf">{sub.name}</span>
						</span>
					{:else}
						<span class="dname">{label}</span>
					{/if}
					{#if twin && above && !(usesBranch && branch?.sub)}
						<span class="dparent mono twin" use:tailKeepLast={twinHints}></span>
					{/if}
				</span>
				{#if folded && dcount}<span class="cbadge tint {ACTIVITY_TONE[dstate.state]}" data-tip={dstate.label || t("{n}개", { n: dcount })} aria-label={dstate.label || undefined}>{dstate.count}</span>{/if}
			</button>
		{/if}
		<ListButton serverId={n.server.id} filter={{ cwd: d.path }} name={t("닫은 대화 목록")} tip={t("이 폴더의 닫은 대화 목록")} />
		<NewButton {n} workdir={asWorkdir(d.path, n.root)} {key} name={parent} tip={t("이 폴더에서 새 대화 또는 터미널")} />
	</div>
	{#if !folded && !empty}
		<div class="fold" transition:folderFold>
			<FolderTabs {n} {d} />
		</div>
	{/if}
</div>

<style>
	.dicon > :global(svg) { /* the folder glyph only: the pinned mark (PinMark) keeps its own 9px pin */
		width: 14px;
		height: 14px;
		stroke-width: 1.9;
	}
	.dir {
		display: flex;
		align-items: center;
		margin-top: 4px; /* every folder header stays 4px below the block above so toggling never shifts the clicked row */
		margin-right: -8px; /* like a tab row, the highlight (open, drop) runs 8px past the content and the padding gives it back: the count and "+" keep x 256, 8px inside its edge */
		padding-right: 8px;
		border-radius: var(--radius-sm);
	}
	.dirblock:first-child > .dir {
		margin-top: 4px;
	}
	/* Include the first and last row's 1px margins in the measured height, even at the ends of the fold. */
	.fold {
		display: flow-root;
		margin-right: -8px; /* the row wash extends 8px past the content; keep it inside the animated clip */
		padding-right: 8px;
		padding-bottom: var(--section-gap, 0px);
	}
	/* Reveal a lone chat from its centre so the clip reaches the icon and text together. */
	.fold:has(> :global(.tab:only-child)) {
		align-content: unsafe center;
	}
	/* An open folder keeps 8px before the next block (this 4px + the next header's 4px). */
	.dirblock:not(.inproj):not(:last-child):not(:has(+ :global(.dirblock.nested))) {
		--section-gap: 4px;
	}
	.dir.grabbable {
		cursor: grab;
		-webkit-user-select: none;
		user-select: none;
		-webkit-touch-callout: none;
	}
	.dirblock {
		position: relative;
	}
	.dirblock.before::before,
	.dirblock.after::after {
		left: 0;
		right: 0; /* ends at the card content edge (8px inside the row highlight, matching docs/design-system.md) */
	}
	.dirblock.before::before {
		top: -5px; /* centres the 6px drop-line cap in the 4px gap above the block */
	}
	.dirblock.after::after {
		bottom: -5px; /* centres the 6px drop-line cap in the 4px gap below the block */
	}
	.dirblock.sectionAfter::after {
		left: -20px; /* a whole-section drop belongs on the parent axis */
	}
	.dirblock.inproj.before::before {
		top: -3px; /* centres the 6px drop-line cap on the 0px seam between project folders */
	}
	.dirblock.inproj.after::after {
		bottom: -3px; /* centres the 6px drop-line cap on the 0px seam between project folders */
	}
	/* the chevron is its own button (it opens the tab list); the rest of the row shows the folder. Together they keep the old
	   columns: chevron x 28, folder icon x 48 */
	.dirfold {
		flex: none;
		display: flex;
		align-items: center;
		height: 32px; /* every row is 32px tall */
		padding-left: 4px; /* the chevron's column, as when it sat inside the toggle */
		border-radius: var(--radius-sm);
	}
	.chev.hidden {
		visibility: hidden;
	}
	.dir.empty .dirtoggle {
		cursor: default;
	}
	.dirtoggle {
		flex: 1;
		min-width: 0;
		display: flex;
		align-items: center;
		gap: 6px; /* alignment, not spacing: the icon 14 + 6 puts the name where it was */
		height: 32px; /* every row is 32px tall */
		border-radius: var(--radius-sm);
		padding: 0 4px 0 6px; /* alignment: the gap the chevron used to keep to the icon (14 + 6 = the 20px column step, x 28 -> 48) */
		text-align: left;
		color: var(--text-dim);
		transition: color var(--motion-fast) var(--ease-std);
	}
	/* the open folder while its tabs are folded: the selection marker sits on it (see Sidebar OPEN_ROW) */
	.dir.cur .dname {
		font-weight: 700;
	}
	/* folded, the list button is hidden, so the toggle runs to the "+" and its count takes the column it gives up: x 256 on a mouse
	   (the "+" is out of the flow there), x 236 on touch (the "+" keeps x 256, so the count lands on the list column) — both measured */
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
	/* name and parent path are centred on the same horizontal line, which is the icons' centre (line-height 1 drops the uneven leading) */
	.dlabel {
		flex: 1;
		min-width: 0;
		display: flex;
		align-items: center;
		gap: 4px;
		line-height: 1;
	}
	/* where the folder sits, dim after its name; the full path is the tooltip */
	.dparent {
		flex: 1;
		min-width: 0;
		overflow: hidden;
		white-space: nowrap; /* no ellipsis: `tail` cuts at folder boundaries or hides the path, never mid-name */
		font-size: var(--fs-2xs);
		line-height: 16px; /* whole-pixel line box centred against the 20px folder name */
		color: var(--text-faint);
		transition: opacity var(--motion-fast) var(--ease-std);
	}
	.dparent.twin {
		min-width: min(32px, 100%); /* the distinguishing path must not run into the list button */
		text-overflow: ellipsis;
	}
	@container sidebar-list (width < 188px) {
		.dlabel:has(.twin) .dname { display: none; } /* the repeated name yields to the distinguishing path */
	}
	/* Branch subpaths reveal the branch on hover; disambiguating paths stay visible. */
	@media (hover: hover) {
		.dparent:not(.twin) {
			opacity: 0;
		}
		.dir:global([data-hovered]) .dparent,
		.dir:has(:focus-visible) .dparent {
			opacity: 1;
		}
	}
	.dname {
		flex: 0 1 auto; /* the name takes what it needs; only when it alone is too long does it shrink (the parent path, flex 1 from 0, gives way first) */
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-size: var(--fs-sm);
		font-weight: 500;
		line-height: 20px; /* a whole-pixel line box centred by the row (rule 3): line-height 1 left a plain name's ink 1.5px below the folder glyph, and clipped its descenders */
	}
	/* a pinned row's mark (PinMark) is set into its icon's corner: the icon boxes are its hosts */
	.dicon {
		position: relative;
	}
	.dir.over {
		outline: 1px solid var(--accent); /* the row has no border: a drop target is outlined inside its box */
		outline-offset: -1px;
		background: var(--accent-soft);
	}
	/* a block being dragged fades */
	.dirblock.carried {
		opacity: 0.45;
	}
	@media (pointer: coarse) {
	.dirtoggle,
	.dirfold {
		height: 40px;
	}
	}
	/* One step for the entire child block. A deeper path changes only its label. */
	.dirblock.subhead {
		margin-left: 20px;
	}
	/* The guide runs from the parent chevron (x 28) to each child chevron (x 48).
	   Keep it independent of the folding body and the drag insertion lines. */
	.guide,
	.trunk {
		--mid: 16px; /* half the header height */
		--bridge: 0px;
		position: absolute;
		z-index: 1; /* above opaque row hover washes, below drag indicators */
		pointer-events: none;
		border-left: 1px solid var(--tree-line);
		bottom: 0;
	}
	.trunk {
		left: 11px; /* parent chevron centre relative to the 17px content edge */
		top: calc(var(--mid) + 12px);
	}
	.guide {
		left: -9px; /* same axis after the single 20px step */
		top: calc(-1 * var(--bridge));
		height: calc(var(--mid) + var(--bridge) - 4px); /* empty or folded: stop at the heading elbow */
	}
	.dirblock:has(+ :global(.dirblock.subhead)) > .guide {
		height: auto;
	}
	/* Turn into the final conversation, one column beyond the heading elbow.
	   Its 1px row margin and any section gap are outside the connector. */
	:global(.srv:not(.dirdrag)) .dirblock:not(:has(+ :global(.dirblock.subhead))):has(> .fold) > .guide {
		height: auto;
		width: 30px; /* heading elbow (10px) + one child step (20px) */
		bottom: calc(var(--mid) + 1px + var(--section-gap, 0px));
		border-bottom: 1px solid var(--tree-line);
		border-bottom-left-radius: var(--radius-xs);
	}
	.guide::after {
		content: "";
		position: absolute;
		left: -1px; /* share the trunk stroke */
		top: calc(var(--mid) + var(--bridge) - 8px);
		height: 8px;
		width: 10px;
		border-left: 1px solid var(--tree-line);
		border-bottom: 1px solid var(--tree-line);
		border-bottom-left-radius: var(--radius-xs);
	}
	@media (pointer: coarse) {
		.guide, .trunk { --mid: 20px; }
	}
	.dirblock.subhead > .dir {
		margin-top: 0;
	}
	.dirblock:not(.subhead) .dir:not(.cur) .dname {
		font-weight: 600;
	}
	.dirblock.subhead .dname {
		font-size: var(--fs-xs);
	}
	/* Preserve the leaf and give only the remaining width to its path. */
	.relative {
		--context-min: min(32px, 40%);
		display: flex;
		align-items: baseline;
	}
	.relative .prefix,
	.relative .leaf {
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.relative .prefix {
		color: var(--text-faint);
		font-weight: 400;
		min-width: var(--context-min);
	}
	.relative .leaf {
		flex-shrink: 0;
		max-width: 100%;
		font-weight: 600;
		color: var(--text);
	}
	.prefix + .leaf {
		max-width: calc(100% - var(--context-min));
	}
	.dirblock.subhead .dicon {
		color: var(--text-dim);
	}
	.dirblock.inproj:first-child > .guide {
		--bridge: calc(var(--mid) - 12px); /* start 12px below the project chevron */
	}
	@media (hover: hover) {
	.dir.folded {
		position: relative;
	}
	:global(:where(.side) .dir.folded .dirnew) {
		position: absolute;
		top: 50%;
		translate: 0 -50%;
	}
	:global(:where(.side) .dir.folded .dirnew) {
		right: 8px; /* the row's right padding: the same centre (x 256) as when unfolded */
	}
	.dir.folded .cbadge {
		transition: opacity var(--motion-fast) var(--ease-std);
	}
	.dir.folded:is(:global([data-hovered]), :has(:global(:focus-visible))) .cbadge,
	.dir.folded:has(:global(.dirnew.on)) .cbadge {
		opacity: 0;
	}
	}
</style>
