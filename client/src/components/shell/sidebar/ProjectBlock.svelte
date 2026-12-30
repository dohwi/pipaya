<script lang="ts">
	import { collapseIn, collapseOut } from "../../../lib/motion";
	import { tailKeepLast, twinParentCandidates } from "../../../lib/fit-text";
	import { t } from "../../../lib/i18n";
	import { ACTIVITY_TONE, activitySummary } from "../../../lib/activity";
	import { dirPaneCount, tabPanes, type DirBlock as Dir } from "../../../lib/nav";
	import { app } from "../../../lib/store.svelte";
	import { gitDisplayRoot, isManualRoot, projectHomeDir, projectKey } from "../../../lib/projects";
	import { dropTarget } from "../../../lib/dnd.svelte";
	import ListButton from "./ListButton.svelte";
	import FolderTabs from "./FolderTabs.svelte";
	import PinMark from "../../ui/PinMark.svelte";
	import { asWorkdir, dirKey, parentPath } from "../../../lib/sidebar-model";
	import { getSidebarCtx, type SidebarNode } from "../../../lib/sidebar-ctx";
	import Icon from "../../ui/Icon.svelte";
	import InlineRenameField from "../../ui/InlineRenameField.svelte";
	import DirBlockView from "./DirBlock.svelte";
	import NewButton from "./NewButton.svelte";
	import ProjectMark from "./ProjectMark.svelte";
	import { markOf } from "../../../lib/project-icons.svelte";

	/**
	 * A project: a git repository (its main checkout and worktrees under one header, each
	 * named by its branch), or folders the user put together by hand (`manual`, each under its own name). The header folds
	 * the whole project; "+" uses the displayed checkout or the project home. Right click
	 * or a long press opens its menu (rename, undo a hand-made one). A hand-made project stays listed until it is undone:
	 * with no folder to show it is a lone header, like an empty pinned folder.
	 */
	let { n, root, dirs, inline = false }: { n: SidebarNode; root: string; dirs: Dir[]; inline?: boolean } = $props();

	const sb = getSidebarCtx();
	const key = $derived(projectKey(n.server.id, root));
	const single = $derived(inline ? dirs[0] : undefined);
	const empty = $derived(!dirs.length || single?.tabs.length === 0);
	const folderKey = $derived(single ? dirKey(n.server.id, single.path) : "");
	const branch = $derived(single && (n.repos[single.path]?.branch || sb.shortLabel(n, single.path)));
	const folderName = $derived(single && (app.sidebar.dirName(n.server.id, single.path) || branch));
	const pinned = $derived(single && app.sidebar.isPinned(n.server.id, single.path));
	function folderMenu(e: MouseEvent, path: string) {
		const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
		sb.headMenuAt({ x: rect.left, y: rect.bottom, key: !e.detail }, n, path, folderKey);
	}
	const folded = $derived(empty || sb.isFolded(key));
	const manual = $derived(isManualRoot(root));
	const label = $derived(n.projectLabels.get(root));
	const manualProject = $derived(label?.manual);
	const manualDirs = $derived(manualProject?.dirs ?? []);
	const manualWorkdir = $derived(manualProject?.workdir);
	/** Keep a symlinked main checkout's user-facing path when available, falling back to canonical `root`. */
	const displayRoot = $derived(manual ? root : gitDisplayRoot(root, dirs, n.repos));
	const name = $derived(label?.name ?? "");
	/** The same mark the repository's folder had while it was listed alone; a hand-made project has its name's letter, never one member's logo */
	const face = $derived(manual ? { id: root, name, seed: name } : markOf(root, root, n.home, (p) => app.sidebar.projectName(n.server.id, p) ?? app.sidebar.dirName(n.server.id, p)));
	const custom = $derived(app.links[n.server.id]?.sidebarIcons?.[root]);
	/** Where "+" starts: a hand-made project's chosen workdir (or first explicit folder), else the visible checkout or the git repo's main checkout. */
	const home = $derived(
		projectHomeDir({
			root,
			dirs,
			repos: n.repos,
			manualDirs,
			manualWorkdir,
			serverRoot: n.root,
		}),
	);
	const above = $derived(manual ? "" : parentPath(displayRoot, n.home, name));
	/** Another automatic project on this server shares the same header name (`shortName`): keep a distinguishing parent visible */
	const peerAboves = $derived(label?.parents.filter(p => p.path !== root).map(p => p.above) ?? []);
	const twin = $derived(peerAboves.length > 0);
	const twinHints = $derived(twin && above ? twinParentCandidates(above, peerAboves) : []);
	const workdir = $derived(asWorkdir(home, n.root));
	const total = $derived(dirs.reduce((k, d) => k + dirPaneCount(d), 0));
	const pstate = $derived(activitySummary(dirs.flatMap((d) => d.tabs.flatMap((x) => tabPanes(x))).map((id) => sb.stateOfId(n, id))));
	/** One of its folders is the open one: the header reads as current, like a folder's */
	const cur = $derived(!app.graphOpen && n.current && dirs.some((d) => d.path === (app.activeTab?.dir.path ?? app.workdirAbs)));
	/** The tab bar lists the whole project (its name was clicked) */
	const shown = $derived(cur && app.tabProject?.serverId === n.server.id && app.tabProject.root === root && app.stripDirs.length > 1);
	const mark = $derived(sb.marks.blockMark(`project:${root}`, n.server.id));
	const memberPaths = $derived(dirs.map((d) => d.path));
	/** True while a dragged folder would land inside this project (header merge or beside a member folder). */
	const dropIn = $derived(sb.marks.projectDropIn(root, memberPaths, n.server.id));
</script>

<div class="projblock" data-block={`project:${root}`} data-server={n.server.id} data-folded={folded ? "1" : undefined} class:carried={mark.carried} class:before={mark.before} class:after={mark.after} class:over={mark.over} class:drop-in={dropIn}>
	<div class="dir proj grabbable" class:over={!!single && sb.marks.over(folderKey)} use:dropTarget={{ accepts: single ? sb.acceptsOnDir(n, single.path) : () => false, hover: sb.hover(folderKey), drop: sb.dropOnDir(n, home) }} class:folded class:empty class:cur={cur && folded} class:shown use:sb.dirSource={{ kind: "project", serverId: n.server.id, path: root, paths: [], disabled: n.blocks.length < 2, menu: (pt) => sb.projectMenuAt(pt, n, root, key, workdir, home) }}>
		{#if empty}
			<span class="projfold" aria-hidden="true"><span class="chev hidden"><Icon name="chevron-down" /></span></span>
		{:else}
			<button class="projfold" onclick={() => app.sidebar.toggleFolded(key)} aria-expanded={!folded} aria-label={folded ? t("프로젝트 펼치기") : t("프로젝트 접기")} data-tip={folded ? t("프로젝트 펼치기") : t("프로젝트 접기")}>
				<span class="chev" class:folded><Icon name="chevron-down" /></span>
			</button>
		{/if}
		{#if single && sb.dirRename.is(folderKey)}
			<div class="dirtoggle projtoggle">
				<span class="dicon"><Icon name="fork" /></span>
				<InlineRenameField variant="heading" value={sb.dirRename.draft} maxlength={60}
					oninput={(v) => (sb.dirRename.draft = v)} oncommit={() => sb.commitDirRename(n, home)}
					oncancel={() => sb.dirRename.cancel()} stopClick stopKeys />
			</div>
		{:else if sb.projectRename.is(key)}
			<div class="dirtoggle projtoggle">
				<span class="dicon"><ProjectMark {custom} name={face.name} seed={face.seed} server={n.server.id} id={root} dirs={manual ? [] : dirs} fallback="repo" />{#if pinned}<PinMark />{/if}</span>
				<span class="dlabel">
					<InlineRenameField
						variant="heading"
						value={sb.projectRename.draft}
						maxlength={60}
						oninput={(v) => (sb.projectRename.draft = v)}
						oncommit={() => sb.commitProjectRename(n, root)}
						oncancel={() => sb.projectRename.cancel()}
						stopClick
						stopKeys
					/>
				</span>
			</div>
		{:else}
			<button class="dirtoggle projtoggle wide" onclick={() => (total ? app.openProject(n.server.id, root) : empty ? undefined : app.sidebar.toggleFolded(key))} aria-disabled={empty ? "true" : undefined} aria-current={shown ? "true" : undefined} data-tip={single ? sb.pretty(n, home) : manual ? (total ? `${sb.pretty(n, home)} · ${t("{name}의 탭 모두 보기", { name })}` : sb.pretty(n, home)) : total ? `${sb.pretty(n, root)} · ${t("탭 모두 보기")}` : sb.pretty(n, root)}>
				<span class="dicon"><ProjectMark {custom} name={face.name} seed={face.seed} server={n.server.id} id={root} dirs={manual ? [] : dirs} fallback="repo" />{#if pinned}<PinMark />{/if}</span>
				<span class="dlabel">
					<span class="dname">{name}</span>
					{#if twin && above}
						<span class="dparent mono twin" use:tailKeepLast={twinHints}></span>
					{/if}
				</span>
			</button>
			{#if single}
				<button class="checkout mono"
					use:sb.dirSource={{ kind: "dir", serverId: n.server.id, path: single.path, paths: n.paths, disabled: n.blocks.length < 2, menu: (pt) => sb.headMenuAt(pt, n, home, folderKey) }}
					onclick={(e) => folderMenu(e, home)} aria-haspopup="menu" aria-label={`${folderName} · ${sb.pretty(n, home)}`}
					data-tip={`${branch} · ${sb.pretty(n, home)}`}>
					<Icon name="fork" /><span use:tailKeepLast={folderName ?? ""}></span>
				</button>
				<ListButton serverId={n.server.id} filter={{ cwd: single.path }} name={t("닫은 대화 목록")} tip={t("이 폴더의 닫은 대화 목록")} />
			{/if}
			{#if folded && total}<span class="cbadge tint {ACTIVITY_TONE[pstate.state]}" data-tip={pstate.label || t("{n}개", { n: total })} aria-label={pstate.label || undefined}>{pstate.count}</span>{/if}
		{/if}
		<NewButton {n} {workdir} key={key} name={name} tip={home && home !== "." ? t("이 프로젝트에서 새 대화 또는 터미널 ({path})", { path: sb.pretty(n, home) }) : t("이 프로젝트에서 새 대화 또는 터미널")} />
	</div>
	{#if !folded}
		<div class="fold" class:single-tabs={!!single} class:projdirs={!single} in:collapseIn out:collapseOut>
			{#if single}
				<FolderTabs {n} d={single} />
			{:else}
				{#each dirs as d (d.path)}
					<DirBlockView {n} {d} inProject={manual ? "manual" : "git"} />
				{/each}
			{/if}
		</div>
	{/if}
</div>

<style>
	.projblock {
		position: relative;
		margin-right: -8px; /* spans to the row highlight's right edge so .drop-in / .over frames align with row highlights */
		padding-right: 8px;
		border-radius: var(--radius-sm);
		transition: background var(--motion-fast) var(--ease-std);
	}
	.projblock.carried {
		opacity: 0.45;
	}
	.projblock.drop-in {
		background: var(--accent-soft);
		outline: 1px solid color-mix(in srgb, var(--accent) 35%, transparent);
		outline-offset: -1px;
	}
	.projblock.over {
		background: var(--accent-soft);
		outline: 1px solid var(--accent); /* the block has no border: a drop target is outlined inside its box */
		outline-offset: -1px;
	}
	.projblock.before::before,
	.projblock.after::after {
		left: 0;
		right: 8px; /* ends at the card content edge (8px inside the block highlight, matching .dirblock) */
	}
	.projblock.before::before {
		top: -5px; /* centres the 6px drop-line cap in the 4px gap above the project */
	}
	.projblock.after::after {
		bottom: -5px; /* centres the 6px drop-line cap in the 4px gap below the project */
	}
	.proj {
		display: flex;
		align-items: center;
		margin-top: 4px; /* every project header stays 4px below the block above so toggling never shifts the clicked row */
		margin-right: -8px; /* the highlight runs 8px past the content, like .dir and tab rows */
		padding-right: 8px;
		border-radius: var(--radius-sm);
	}
	.projblock:first-child > .proj {
		margin-top: 4px;
	}
	/* an open project keeps 8px before the next block (this 4px + the next header's 4px), animated with .fold */
	.projblock:not(:last-child) > .fold {
		padding-bottom: 4px;
	}
	/* the chevron is its own button (it folds the project); the rest of the row lists the whole project in the tab bar.
	   Together they keep the old columns, as in a folder row: chevron x 28, repo icon x 48 */
	.projfold {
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
	.proj.empty .projtoggle {
		cursor: default;
	}
	.projtoggle {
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
	.proj.grabbable {
		-webkit-user-select: none;
		user-select: none;
		-webkit-touch-callout: none;
	}
	.proj.folded .projtoggle {
		padding-right: 0; /* the count takes the "+" column, as on a folded folder */
	}
	.proj.cur .projtoggle,
	.proj.shown .projtoggle {
		color: var(--text);
	}
	/* the tab bar lists the whole project (or its folded row holds the open tab): its name reads as the open place */
	.proj.cur .dname,
	.proj.shown .dname {
		font-weight: 700;
	}
	@media (hover: hover) {
		.proj:global([data-hovered]) .projtoggle {
			color: var(--text);
		}
	}
	.dicon {
		position: relative;
		display: grid;
		flex: none;
		width: 14px;
		color: var(--text-faint);
	}
	.dicon > :global(svg) {
		width: 14px;
		height: 14px;
		stroke-width: 1.9;
	}
	.dlabel {
		flex: 1;
		min-width: 0;
		display: flex;
		align-items: center;
		gap: 4px;
		line-height: 1;
	}
	.dparent {
		flex: 1;
		overflow: hidden;
		white-space: nowrap;
		font-size: var(--fs-2xs);
		line-height: 16px; /* whole-pixel line box centred against the 20px project name */
		color: var(--text-faint);
		min-width: min(32px, 100%); /* preserve the path without pushing out the trailing button */
		text-overflow: ellipsis;
	}
	.dname {
		flex: 0 1 auto;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-size: var(--fs-sm);
		font-weight: 600;
		line-height: 20px; /* whole-pixel line box */
	}
	.single-tabs {
		display: flow-root;
		margin-right: -8px; /* contain the tab highlight inside the fold */
		padding-right: 8px;
	}
	.proj.over {
		outline: 1px solid var(--accent);
		outline-offset: -1px;
		background: var(--accent-soft);
	}
	.checkout {
		display: flex;
		align-items: center;
		gap: 4px;
		min-width: 0;
		max-width: 38%;
		padding: 0 4px;
		align-self: stretch;
		font-size: var(--fs-xs);
		color: var(--text-dim);
		border-radius: var(--radius-sm);
	}
	.checkout > :global(svg) { flex: none; width: 12px; height: 12px; }
	.checkout span { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
	@media (hover: hover) {
		.checkout:hover { color: var(--text); background: var(--bg-hover); }
	}
	.checkout:active { background: var(--bg-press); }
	.proj > :global(.cbadge) { flex: none; }
	@media (pointer: coarse) {
		.projtoggle,
		.projfold {
			height: 40px;
		}
	}
	@media (hover: hover) {
		.proj.folded {
			position: relative;
		}
		:global(:where(.side) .proj.folded .dirnew) {
			position: absolute;
			top: 50%;
			translate: 0 -50%;
			right: 8px; /* the row's right padding: the same centre (x 256) as when unfolded */
		}
		.proj.folded .cbadge {
			transition: opacity var(--motion-fast) var(--ease-std);
		}
		.proj.folded:is(:global([data-hovered]), :has(:global(:focus-visible))) .cbadge,
		.proj.folded:has(:global(.dirnew.on)) .cbadge {
			opacity: 0;
		}
	}
</style>
