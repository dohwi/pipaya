<script lang="ts">
	import { findChat, showWorkStatus } from "../../lib/commands";
	import ExtensionMount from "../extensions/ExtensionMount.svelte";
	import ExtensionPanels from "../extensions/ExtensionPanels.svelte";
	import { onDestroy, tick, untrack } from "svelte";
	import { schedule, unschedule } from "../../lib/frame";
	import { ms } from "../../lib/motion";
	import Pin from "../ui/Pin.svelte";
	import { updater } from "../../lib/updater.svelte";
	import { serverUpdater } from "../../lib/server-update.svelte";
	import { msg, t, tc } from "../../lib/i18n";
	import { liveNext } from "../../lib/minute-clock.svelte";
	import { slidingIndicator } from "../../lib/sliding-indicator";
	import { formatCombo } from "../../lib/keys";
	import Icon from "../ui/Icon.svelte";
	import IconButton from "../ui/IconButton.svelte";
	import { viewport } from "../../lib/viewport.svelte";
	import LimitStrip from "../limits/LimitStrip.svelte";
	import { hoverScope } from "../../lib/hover-scope";
	import { treeKeys } from "../../lib/tree-keys";
	import { windowMenu } from "../../lib/session-window-menu";
	import RowMenu, { type RowMenuItem } from "../ui/RowMenu.svelte";
	import PipayaMark from "../ui/PipayaMark.svelte";
	import Wordmark from "../ui/Wordmark.svelte";
	import { ACTIVITY_ICON, ACTIVITY_LABEL, ACTIVITY_TONE, URGENCY, activityOf, type Activity } from "../../lib/activity";
	import { canScheduleSession } from "../../lib/agent-family";
	import { app } from "../../lib/store.svelte";
	import { extensionUpdates } from "../../lib/extension-updates.svelte";
	import { tilde } from "../../lib/format";
	import { copyText } from "../../lib/clipboard";
	import { verticalFade } from "../../lib/edge-fade";
	import { released } from "../../lib/pointer";
	import { chooseGroup } from "../../lib/group-picker";
	import { chooseGroupLayout } from "../../lib/layout-picker";
	import { chooseWorkdir, worktreeOpener } from "../../lib/workdir-picker";
	import { pickProjectWorkdir, setManualProjectWorkdir } from "../../lib/project-workdir-picker";
	import type { Point } from "../../lib/press-menu";
	import { drag } from "../../lib/dnd.svelte";
	import { blockDrag, type DirSrc } from "../../lib/block-drag";
	import { applyDirDrop, leaveToStandalone, moveProjectBlock, includeClosedMembers, resolveDirDrop, resolveGapDrop, type BlockDrop, type DirDropHit, type TopBlockGeometry } from "../../lib/dir-drop";
	import { InlineRename } from "../../lib/inline-rename.svelte";
	import { registerRenamePlace } from "../../lib/rename-places";
	import { DragMarks } from "../../lib/drag-marks.svelte";
	import { dirPaneCount, isScheduledDir, tabOf, underOf, workDir, type DirBlock, type Tab } from "../../lib/nav";
	import { dissolveProject, flattenBlocks, isManualRoot, projectHomeDir, projectKey, type SidebarBlock } from "../../lib/projects";
	import { dirKey, connectionState, edgeOf, listingAction, headMenuEntries, leafName, newKey, newMenuEntries, orderServers, projectMenuEntries, rowMenuEntries, targetId, type RowActions } from "../../lib/sidebar-model";
	import type { Group, Session } from "../../lib/types";
	import { isTerminalId, platformName } from "../../lib/terminal";
	import { indexFolderLabels, indexProjectLabels } from "../../lib/sidebar-labels";
	import { setSidebarCtx, type MenuTarget, type SidebarNode } from "../../lib/sidebar-ctx";
	import Lazy from "../ui/Lazy.svelte";
	import { folderIconKey } from "@shared/sidebar-icons";
	import { markOf } from "../../lib/project-icons.svelte";
	import ServerBlock from "./sidebar/ServerBlock.svelte";
	const hint = $derived(app.prefs.bindings.toggleSidebar ? ` (${formatCombo(app.prefs.bindings.toggleSidebar)})` : "");
	/** The drawer's own close button: focus goes back to the header's menu button that opened it */
	function closeDrawer() {
		app.sidebar.open = false;
		document.querySelector<HTMLElement>("[data-part=header] .menu")?.focus({ preventScroll: true });
	}
	/** Desktop fold button: hand keyboard focus to the collapsed rail's expand button so it doesn't fall to body. */
	function foldSidebar(e: MouseEvent) {
		app.sidebar.toggleCollapsed();
		if (e.detail === 0) void tick().then(() => document.querySelector<HTMLElement>("[data-part=rail] .tools .iconbtn")?.focus({ preventScroll: true }));
	}
	/**
	 * The drawer just opened (phone): focus moves into it, to the open row if there is one, else its close button, so a
	 * keyboard or screen reader lands in the drawer instead of behind the scrim. Not on touch: no keyboard to serve.
	 */
	$effect(() => {
		if (!viewport.narrow || !app.sidebar.open || matchMedia("(pointer: coarse)").matches) return;
		const host = listEl;
		queueMicrotask(() => {
			if (!host || host.contains(document.activeElement)) return;
			const row = host.querySelector<HTMLElement>(".item.active .open, .dir.cur .dirtoggle, .proj.shown .projtoggle");
			(row ?? host.parentElement?.querySelector<HTMLElement>(".foldbtn"))?.focus({ preventScroll: false });
		});
	});

	/** The conversation or terminal being renamed in place, and the split tab (group) being renamed. */
	const rename = new InlineRename();
	const groupRename = new InlineRename();
	const dirRename = new InlineRename();
	/** Save the folder's new name; blank goes back to the default label */
	function commitDirRename(n: Node, path: string) {
		if (!dirRename.is(dirKey(n.server.id, path))) return;
		const name = dirRename.draft;
		dirRename.cancel();
		app.sidebar.setDirName(n.server.id, path, name);
	}
	/** What the sidebar draws while something is dragged (the row pulled onto, the drop lines, the carried block). */
	const marks = new DragMarks();

	type Node = SidebarNode;

	/** `~/workspace/x` for display; each server has its own home */
	const pretty = (n: Node, path: string) => tilde(path, n.home);
	/** A folder's label on server `n`: its own name, leaving `parentPath` to disambiguate twins. */
	const shortLabel = (n: Node, path: string) => app.sidebar.dirName(n.server.id, path) ?? leafName(path, n.home);

	const nodes = $derived.by<Node[]>(() => {
		const list = app.servers.map((server) => {
			const current = server.id === app.serverId;
			const link = app.links[server.id];
			const state = link ? connectionState(link.net) : "checking";
			const ws = link?.workspace ?? null;
			// The shared list (see app.blocksByServer): the rail and the shortcuts walk the same one.
			const blocks = app.blocksByServer[server.id] ?? [];
			const dirs = flattenBlocks(blocks);
			const paths = dirs.map(d => d.path);
			const repos = link?.repos ?? {};
			const projectLabels = indexProjectLabels(blocks, app.sidebar.projects[server.id] ?? [], ws?.home, root => app.sidebar.projectName(server.id, root));
			const folderLabels = indexFolderLabels(blocks, repos, ws?.home, path => app.sidebar.dirName(server.id, path));
			const scheduled = app.scheduledDirByServer[server.id] ?? null;
			const total = dirs.reduce((sum, x) => sum + dirPaneCount(x), 0) + (scheduled ? dirPaneCount(scheduled) : 0);
			return { server, local: server.local, current, state, loaded: Boolean(link?.listed || link?.cached), stale: Boolean(link?.cached), home: ws?.home, platform: link?.terminalSupport?.platform, repos, root: ws?.root, total, dirs, paths, folderLabels, projectLabels, scheduled, blocks };
		});
		// A server that is up rises above the ones still being checked, and both above the unreachable (shown only; the saved order is untouched).
		return orderServers(list);
	});

	// Carry local folds before the newly wrapped rows paint, without editing shared settings.
	$effect.pre(() => {
		for (const n of nodes) {
			if (n.loaded) untrack(() => app.sidebar.carryTreeFolds(n.server.id, n.dirs, n.repos));
		}
	});

	/* Freeze the order as listed, so nothing jumps when tabs close or group. */
	$effect(() => {
		for (const n of nodes)
			if (n.loaded && n.state === "online" && (n.dirs.length || n.scheduled)) {
				const allDirs = n.scheduled ? [...n.dirs, n.scheduled] : n.dirs;
				untrack(() => app.sidebar.pin(n.server.id, n.paths, allDirs.flatMap((d) => d.tabs.map((x) => x.id)), Object.fromEntries(n.dirs.flatMap((d) => d.tabs.filter((x) => x.kind === "group").map((x) => [x.id, d.path]))), n.blocks));
			}
	});
	/** Activity of a session, from its own server's live state. */
	const stateOfId = (n: Node, id: string): Activity => {
		const d = app.links[n.server.id]?.data;
		return d ? activityOf(d, id, n.server.id) : "idle";
	};
	const stateOf = (n: Node, x: Session): Activity => stateOfId(n, x.id);


	const isFolded = (key: string) => app.sidebar.folded.includes(key);
	const isDirFolded = (key: string, inProject = false) => app.sidebar.isDirFolded(key, inProject);

	/**
	 * Keep the open row in view: the list scrolls to it when something else opens (a new conversation in a folder far
	 * down, a terminal started from the "+"), so the row it belongs to is on screen and not merely unfolded. The folder
	 * is unfolded first (store `revealRow`), so the row exists by the time this runs.
	 */
	let listEl: HTMLElement | undefined = $state();
	/**
	 * The row that stands for what is open: the open tab, or, while its folder (or the project holding it) is folded, that
	 * folder's row. Only one of them is ever drawn: a folded row hides the tabs under it.
	 */
	const openRow = (tab: string) => `.srv:not(.off) :is(${tab}, .dir.folded.cur, .dir.empty.cur, .proj.shown):not(.fold[inert] *)`;
	const OPEN_ROW = openRow(".item.active");
	// An outro still owns its old active row. During a folder reflow, paint on the live row instead
	// of sliding a separate rectangle across the moving siblings. Resume with a fresh placement.
	const SLIDE_ROW = `:scope:not(:has(.folding)) ${openRow(".item.active > .selection")}`;
	/** The open row, when the list has it out of view (null while it is visible or missing). */
	function offscreen(host: HTMLElement, selector: string): HTMLElement | null {
		const row = host.querySelector<HTMLElement>(selector);
		if (!row) return null;
		const box = host.getBoundingClientRect();
		const r = row.getBoundingClientRect();
		// A row inside the viewport may still be hidden under its pinned server header.
		const head = row.closest(".srv")?.querySelector(":scope > .srvhead");
		const top = Math.max(box.top, head?.getBoundingClientRect().bottom ?? box.top);
		return r.top >= top && r.bottom <= box.bottom ? null : row;
	}
	// A late session_updated rebuilds activeTab. Only an actual change of location should restart scrolling.
	const activeLocation = $derived(JSON.stringify([app.serverId, app.activeTab?.dir.path ?? app.workdirAbs, app.activeTab?.tab.id, app.activeTab?.tab.kind === "session" && app.activeTab.tab.under]));
	let lastMove = untrack(() => app.movedRow);
	$effect(() => {
		// Follow the moved row through its opening transition, even if another chat is active.
		const moved = app.movedRow !== lastMove ? app.movedRow : null;
		void app.activeId;
		void app.tabProject;
		void activeLocation;
		void app.sidebar.revealTick;
		const host = listEl;
		if (!host) return;
		lastMove = app.movedRow;
		const selector = moved ? `:is(.dirblock, .projblock)[data-server="${CSS.escape(moved.server)}"] .item[data-sidebar-tab="${CSS.escape(moved.id)}"]:not(.fold[inert] *)` : OPEN_ROW;
		schedule(host, () => {
			const row = offscreen(host, selector);
			return row ? () => row.scrollIntoView({ block: "nearest" }) : undefined;
		});
		// A folder unfolds over `normal` and the open row keeps moving under it: look once more when it has settled. The
		// folds can start late (the new row lands with the server's reply) and a folder above can fold away meanwhile, so the
		// end of each (`introend` / `outroend`, caught on the way down since they do not bubble) is the real cue; the timer
		// covers a change with no transition. Only until the user takes the list in hand (or a few seconds pass): a folder
		// they open later must not pull the list back to the open row.
		const look = () => offscreen(host, selector)?.scrollIntoView({ block: "nearest" });
		// an outro ends before its block leaves the DOM (and the gaps around it change with it): look on the next frame
		let frame = 0;
		const later = () => {
			cancelAnimationFrame(frame);
			frame = requestAnimationFrame(look);
		};
		const settled = setTimeout(look, ms("normal") + 50);
		const ends = ["introend", "outroend"] as const;
		const hands = ["wheel", "pointerdown", "touchstart", "keydown"] as const;
		const off = () => {
			// A new press must not have the previous selection scrolled under it before pointerup.
			clearTimeout(settled);
			cancelAnimationFrame(frame);
			unschedule(host);
			for (const e of ends) host.removeEventListener(e, later, { capture: true });
			for (const e of hands) host.removeEventListener(e, off, { capture: true });
		};
		for (const e of ends) host.addEventListener(e, later, { capture: true });
		for (const e of hands) host.addEventListener(e, off, { capture: true, passive: true });
		const stop = setTimeout(off, 3000);
		return () => {
			clearTimeout(stop);
			off();
		};
	});

	let renameServer = $state<string | null>(null);
	let groupRenameServer = $state<string | null>(null);
	const startRename = (id: string, title: string, serverId?: string) => {
		renameServer = serverId ?? app.serverId;
		rename.start(id, title);
	};
	/**
	 * The sidebar's rows are where F2 renames the open thing (see `rename-places`): the row of the split tab while all of
	 * its panes show, otherwise the row of the open conversation or terminal. A folded sidebar has no row to show, so the
	 * header title takes the key instead.
	 */
	$effect(() =>
		registerRenamePlace({
			order: 0,
			zone: '[data-part="sidebar"]',
			open() {
				if (app.sidebar.collapsed) return null;
				const g = app.activeGroup;
				const id = app.activeId;
				if (g && !app.zoomId && !app.isFull(g.id)) return { id: g.id, title: g.name };
				if (!id) return null;
				const title = app.session(id)?.title ?? app.terminal(id)?.title;
				return title === undefined ? null : { id, title };
			},
			start(id, title) {
				if (app.groups.some((g) => g.id === id)) startGroupRename({ id, name: title } as Group, app.serverId ?? undefined);
				else startRename(id, title, app.serverId ?? undefined);
			},
		})
	);
	function commitRename() {
		const done = rename.commit();
		const sid = renameServer;
		renameServer = null;
		if (done) void (isTerminalId(done.id) ? app.renameTerminal(done.id, done.name, sid) : app.rename(done.id, done.name, sid));
	}
	const startGroupRename = (g: Group, serverId?: string) => {
		groupRenameServer = serverId ?? app.serverId;
		groupRename.start(g.id, g.name);
	};
	function commitGroupRename() {
		const done = groupRename.commit();
		const sid = groupRenameServer;
		groupRenameServer = null;
		if (done) void app.renameGroup(done.id, done.name, sid);
	}
	/** What a dragged session hovering over `key` highlights (and clears again when it leaves). */
	const hover = (key: string) => (pt: unknown) => marks.hover(key, !!pt);
	const isGroupId = (id: string | null) => !!id && app.groups.some((g) => g.id === id);
	/* ---- reordering the tabs of a directory by dragging them next to each other ---- */
	/**
	 * Over the top / bottom of a row = put it there; over the middle = put the two together (a group never goes into
	 * another group, so a carried group only ever reorders).
	 */
	function edgeAt(pt: { x: number; y: number }, whole: boolean): "before" | "after" | null {
		const el = document.elementFromPoint(pt.x, pt.y);
		// a split tab without a header row: its line stands for it, and a carried split tab measures against the whole block
		const r = ((whole && el?.closest<HTMLElement>(".grp.railed")) || el?.closest<HTMLElement>(".grprail, .item"))?.getBoundingClientRect();
		return r ? edgeOf(pt.y, r, whole) : null;
	}
	/** Can the carried thing become a tab of directory `d` beside its others: one of its tabs, or a pane of one of its groups. */
	const ofDir = (d: DirBlock, id: string) => d.tabs.some((x) => x.id === id || (x.kind === "group" && x.members.some((m) => m.id === id)));
	/** The edge a drag over tab `x` means, when it is a reorder. */
	const reorderEdge = (d: DirBlock, x: string, pt: { x: number; y: number }, carried: string | null = drag.id) =>
		carried && carried !== x && ofDir(d, carried) ? edgeAt(pt, isGroupId(carried) || isScheduledDir(d.path)) : null;
	/**
	 * A pinned tab always leads its folder, so a reorder across that border cannot happen (the list would sort it right
	 * back): dragging a lone tab to the edge of a row of the other kind opens no gap and drops nothing.
	 */
	const acrossPins = (n: Node, d: DirBlock, x: string, carried: string | null) =>
		!!carried && d.tabs.some((t) => t.id === carried) && app.sidebar.isTabPinned(n.server.id, carried) !== app.sidebar.isTabPinned(n.server.id, x);
	/** Tabs are ordered among those listed under the same conversation (or none): a drop elsewhere would be sorted straight back. */
	const acrossNest = (d: DirBlock, x: string, carried: string | null) =>
		!!carried && d.tabs.some((t) => t.id === carried) && underOf(d.tabs, carried) !== underOf(d.tabs, x);
	/** The slot right before / after the carried tab is where it already is: no gap there, letting go does nothing. */
	const inPlace = (d: DirBlock, x: string, carried: string | null, edge: "before" | "after") => {
		const ids = d.tabs.filter((t) => underOf(d.tabs, t.id) === underOf(d.tabs, x)).map((t) => t.id);
		const i = carried ? ids.indexOf(carried) : -1;
		const j = ids.indexOf(x);
		return i >= 0 && j >= 0 && (edge === "before" ? j === i + 1 : j === i - 1);
	};
	function listingAt(n: Node, x: Tab, id: string, pt: { x: number; y: number }) {
		const action = listingAction(tabOf(n.dirs, id)?.tab, x, app.sidebar.isTabPinned(n.server.id, id), (key) => app.session(key));
		if (!action) return null;
		const r = document.elementFromPoint(pt.x, pt.y)?.closest(".item")?.getBoundingClientRect();
		return r ? { action, split: pt.x >= r.left + r.width / 2 } : null;
	}
	const tabHover = (n: Node, d: DirBlock, x: Tab) => (pt: { x: number; y: number } | null) => {
		const raw = pt ? reorderEdge(d, x.id, pt) : null;
		const blocked = !!raw && (acrossPins(n, d, x.id, drag.id) || acrossNest(d, x.id, drag.id) || inPlace(d, x.id, drag.id, raw));
		const edge = blocked ? null : raw;
		marks.setTab(x.id, edge);
		const carriedScheduled = Boolean(drag.id && app.session(drag.id)?.scheduled);
		const pairs = !!pt && !raw && !isScheduledDir(d.path) && !carriedScheduled && !isGroupId(drag.id) && !(x.kind === "group" && x.members.some((m) => m.id === drag.id));
		marks.hover(x.id, pairs);
		marks.listing = pairs && pt && drag.id ? listingAt(n, x, drag.id, pt) : null;
	};
	const tabDropAt = (n: Node, d: DirBlock, x: Tab) => async (id: string, pt: { x: number; y: number }) => {
		// drag.id is already cleared when drop runs, so pass the dropped id explicitly
		const edge = reorderEdge(d, x.id, pt, id);
		marks.tab = null;
		if (edge && (acrossPins(n, d, x.id, id) || acrossNest(d, x.id, id) || inPlace(d, x.id, id, edge))) return;
		if (edge) {
			if (!d.tabs.some((t) => t.id === id)) await app.leaveGroup(id); // a pane steps out of its group into a tab
			const now = app.allDirs.find((y) => y.path === d.path)?.tabs.map((t) => t.id) ?? d.tabs.map((t) => t.id);
			app.sidebar.moveTab(n.server.id, now, id, x.id, edge === "after");
		} else if (isScheduledDir(d.path) || isGroupId(id) || app.session(id)?.scheduled) return;
		else if (x.kind === "group") void app.addToGroup(id, x.id);
		else {
			const action = listingAt(n, x, id, pt);
			if (action && !action.split) await app.setListedUnder(id, action.action === "nest" ? x.id : null, true, n.server.id);
			else void app.groupWith(id, x.id);
		}
	};
	/** A row inside a group: something dropped on it joins that group. */
	const memberTarget = (n: Node, m: { id: string }) => ({
		accepts: (id: string) => n.current && id !== m.id && !isGroupId(id) && !app.session(id)?.scheduled && app.groupOf(id)?.id !== app.groupOf(m.id)?.id,
		hover: hover(m.id),
		drop: (id: string) => void app.groupWith(id, m.id),
	});
	/* ---- reordering & merging directories by dragging their header ---- */
	const bid = (kind: DirSrc["kind"], key: string) => `${kind}:${key}`;
	function runDirDrop(serverId: string, dragPath: string, drop: BlockDrop, kind: DirSrc["kind"] = "dir") {
		const n = nodes.find((item) => item.server.id === serverId);
		if (!n) return;
		const sid = n.server.id;
		const rawDirOrder = (app.rawDirsByServer[sid] ?? n.dirs).map((d) => d.path);
		const withClosed = (order: string[]) => includeClosedMembers(order, bid(kind, dragPath), drop.id, app.sidebar.dirOrder[sid] ?? [], n.repos, app.sidebar.overrides(sid));
		if (kind === "project") {
			const members = n.projectLabels.get(dragPath)?.manual?.dirs ?? [];
			const order = moveProjectBlock(n.blocks, rawDirOrder, dragPath, drop, members);
			if (order) app.sidebar.setDirOrder(sid, withClosed(order));
			return;
		}
		const res = applyDirDrop(
			{
				blocks: n.blocks,
				dirOrder: rawDirOrder,
				repos: n.repos,
				overrides: app.sidebar.overrides(sid),
				labelOf: (p) => shortLabel(n, p),
				projectNameOf: (r) => projectName(n, r),
			},
			dragPath,
			drop,
		);
		if (!res) return;
		if (res.dirOrder) {
			// Only a project can bring back closed members at an earlier slot.
			const besideProject = drop.place !== "over" && drop.id.startsWith("project:") && !res.overrides;
			app.sidebar.setDirOrder(sid, besideProject ? withClosed(res.dirOrder) : res.dirOrder);
		}
		if (res.overrides) app.sidebar.setOverrides(sid, res.overrides);
		if (res.revealRoot) app.sidebar.reveal(projectKey(sid, res.revealRoot));
		if (res.promotedFrom && res.revealRoot && app.tabProject?.serverId === sid && app.tabProject.root === res.promotedFrom) {
			app.tabProject = { serverId: sid, root: res.revealRoot };
		}
	}
	/** Active server whose folder session lists are temporarily collapsed during a folder drag, plus scroll-anchor state. */
	let dragCollapse: { srv: HTMLElement; unabsorbed: number } | null = null;
	let dragCollapseGen = 0;
	function clearDragCollapse(anchor?: HTMLElement, unabsorbedOverride?: number) {
		const gen = ++dragCollapseGen;
		if (!dragCollapse) return;
		const { srv, unabsorbed } = dragCollapse;
		dragCollapse = null;
		const residual = unabsorbedOverride ?? unabsorbed;
		const canAnchor = !!listEl && !!anchor && anchor.isConnected;
		const topBefore = canAnchor ? anchor.getBoundingClientRect().top : 0;
		const scroller = listEl;
		// Keep Chromium's native scroll-anchoring disabled across the uncollapse frame so it never fights manual anchoring.
		if (scroller) scroller.style.overflowAnchor = "none";
		srv.classList.remove("dirdrag");
		if (canAnchor && scroller) {
			const delta = anchor.getBoundingClientRect().top - topBefore;
			const adjust = delta > 0 ? Math.max(0, delta - residual) : delta;
			if (adjust !== 0) scroller.scrollTop = Math.max(0, scroller.scrollTop + adjust);
		}
		if (scroller) {
			requestAnimationFrame(() => {
				if (dragCollapseGen === gen && scroller.isConnected) scroller.style.overflowAnchor = "";
			});
		}
	}
	onDestroy(() => {
		clearDragCollapse();
		if (listEl) listEl.style.overflowAnchor = "";
	});

	/** Parse a `.dirblock` or `.projblock` element into a `DirDropHit` and its header bounding box. */
	function dirHitFromEl(el: HTMLElement, y: number): { hit: DirDropHit; headerRect: { top: number; bottom: number; height: number } } {
		const raw = el.dataset.block!;
		if (raw.startsWith("project:")) {
			const folded = el.dataset.folded === "1" || !!el.querySelector(":scope > .single-tabs");
			const header = el.querySelector<HTMLElement>(":scope > .proj") ?? el;
			const rect = header.getBoundingClientRect();
			const firstChild = folded ? null : el.querySelector<HTMLElement>(":scope > .fold > .dirblock:first-child");
			const lastChild = folded ? null : el.querySelector<HTMLElement>(":scope > .fold > .dirblock:last-child");
			const atBottom = !!lastChild && y >= lastChild.getBoundingClientRect().bottom;
			// Bridge the 1px margin seam between an expanded project header and its first child folder so hovering it stays `over`.
			const firstTop = firstChild?.getBoundingClientRect().top;
			const bottom = firstTop !== undefined && firstTop > rect.bottom ? firstTop : rect.bottom;
			return {
				hit: { kind: "project", root: raw.slice("project:".length), folded, atBottom },
				headerRect: { top: rect.top, bottom, height: bottom - rect.top },
			};
		}
		const header = el.querySelector<HTMLElement>(":scope > .dir") ?? el;
		return {
			hit: { kind: "dir", path: raw.slice("dir:".length) },
			headerRect: header.getBoundingClientRect(),
		};
	}

	/** `use:dirSource`: drag a directory header to reorder or merge into a project (lib/block-drag.ts), drawn through `marks`. */
	const dirSource = blockDrag({
		set: (drag, drop, serverId) => marks.setBlock(drag, drop, serverId ?? null),
		get: () => marks.block,
		key: bid,
		onStart: (o, node) => {
			if (o.kind !== "dir" && o.kind !== "project") return;
			clearDragCollapse();
			const srv = node.closest<HTMLElement>(".srv");
			if (!srv) return;
			// If keyboard focus lives inside a session row that is about to be hidden, move focus to the carried folder header.
			const focused = document.activeElement;
			if (focused instanceof HTMLElement && srv.contains(focused) && focused.closest(".dirblock > .fold, .single-tabs")) {
				(node.querySelector<HTMLElement>("button") ?? node).focus({ preventScroll: true });
			}
			const beforeTop = node.getBoundingClientRect().top;
			if (listEl) listEl.style.overflowAnchor = "none";
			srv.classList.add("dirdrag");
			let unabsorbed = 0;
			if (listEl) {
				// Read scrollTop AFTER `.dirdrag` is applied so any browser max-scroll clamp is already accounted for.
				const curScroll = listEl.scrollTop;
				const afterTop = node.getBoundingClientRect().top;
				const shift = beforeTop - afterTop;
				if (shift !== 0) listEl.scrollTop = Math.max(0, curScroll - shift);
				unabsorbed = Math.max(0, beforeTop - node.getBoundingClientRect().top);
			}
			dragCollapse = { srv, unabsorbed };
		},
		onEnd: (o, node, drop) => {
			if (!dragCollapse) return;
			if (!drop) {
				clearDragCollapse(node);
				return;
			}
			// After a committed drop, keep sessions collapsed for one microtask so Svelte renders the new position/project
			// membership first, then expand around the moved folder (or target project header if folded) so it stays in view.
			const gen = ++dragCollapseGen;
			const srv = dragCollapse.srv;
			const blockSelector = (id: string) => {
				for (const el of srv.querySelectorAll<HTMLElement>("[data-block]")) {
					if (el.dataset.block === id && el.dataset.server === o.serverId) return el;
				}
				return null;
			};
			void tick().then(() => {
				if (dragCollapseGen !== gen || !dragCollapse) return;
				const landed = blockSelector(bid(o.kind, o.path)) ?? blockSelector(drop.id) ?? (node.isConnected ? node : null);
				clearDragCollapse(landed ?? undefined, 0);
			});
		},
		resolve: (o, x, y) => {
			if (o.kind !== "dir" && o.kind !== "project") return undefined; // servers/groups keep the default 50/50 fallback
			const n = nodes.find((item) => item.server.id === o.serverId);
			if (!n) return null;
			const ptEl = document.elementFromPoint(x, y);
			const directAt = (px: number, py: number) => {
				const el = document.elementFromPoint(px, py)?.closest<HTMLElement>('[data-block^="dir:"], [data-block^="project:"]');
				return el && el.dataset.server === o.serverId ? el : null;
			};
			let direct = ptEl?.closest<HTMLElement>('[data-block^="dir:"], [data-block^="project:"]') ?? null;
			if (direct && direct.dataset.server !== o.serverId) direct = null;

			if (!direct || o.kind === "project") {
				let srv = ptEl?.closest<HTMLElement>('[data-block^="server:"]') ?? null;
				if (srv && srv.dataset.block !== `server:${o.serverId}`) return null;
				if (srv && ptEl?.closest(".srvhead")) return null;
				if (!srv && listEl && ptEl && (ptEl === listEl || ptEl.closest(".list") === listEl)) {
					const own = Array.from(listEl.querySelectorAll<HTMLElement>('[data-block^="server:"]')).find(
						(el) => el.dataset.block === `server:${o.serverId}`,
					);
					if (own) {
						const r = own.getBoundingClientRect();
						const nextSrv = own.nextElementSibling instanceof HTMLElement ? own.nextElementSibling : null;
						const limit = nextSrv ? Math.min(r.bottom + 32, nextSrv.getBoundingClientRect().top) : r.bottom + 32;
						if (y >= r.top && y <= limit) srv = own;
					}
				}
				const fold = srv?.querySelector<HTMLElement>(":scope > .fold");
				if (!fold) return null;
				if (o.kind === "project") {
					// Treat expanded projects (including all their children) as one drop target.
					let previous: string | undefined;
					for (const child of fold.children) {
						if (!(child instanceof HTMLElement) || child.dataset.server !== o.serverId || child.classList.contains("nested")) continue;
						const id = child.dataset.block;
						if (!id || (!id.startsWith("dir:") && !id.startsWith("project:"))) continue;
						if (id.startsWith("dir:") && isScheduledDir(id.slice(4))) continue;
						const r = child.getBoundingClientRect();
						if (y < r.top + r.height / 2) {
							return id === bid(o.kind, o.path) || previous === bid(o.kind, o.path) ? null : { id, place: "before" };
						}
						previous = id;
					}
					return previous && previous !== bid(o.kind, o.path) ? { id: previous, place: "after" } : null;
				}
				const fr = fold.getBoundingClientRect();
				if (y >= fr.top && y <= fr.bottom && (x < fr.left + 1 || x > fr.right - 1)) {
					direct = directAt(Math.min(Math.max(x, fr.left + 4), fr.right - 4), y);
				}
				if (!direct) {
					const topBlocks: TopBlockGeometry[] = [];
					for (const child of fold.children) {
						if (!(child instanceof HTMLElement)) continue;
						const raw = child.dataset.block;
						if (!raw || (!raw.startsWith("dir:") && !raw.startsWith("project:")) || child.dataset.server !== o.serverId) continue;
						const r = child.getBoundingClientRect();
						const { hit, headerRect } = dirHitFromEl(child, y);
						topBlocks.push({ hit, top: r.top, bottom: r.bottom, headerRect });
					}
					return resolveGapDrop({ blocks: n.blocks, repos: n.repos, dragPath: o.path, topBlocks, y });
				}
			}

			const { hit, headerRect } = dirHitFromEl(direct, y);
			return resolveDirDrop({
				blocks: n.blocks,
				repos: n.repos,
				dragPath: o.path,
				hit,
				y,
				headerRect,
			});
		},
		move: (o, drop) => {
			if (o.kind === "server") {
				if (drop.place === "over" || !drop.id.startsWith("server:")) return;
				app.moveServer(o.path, drop.id.slice("server:".length), drop.place === "after");
				return;
			}
			if (o.kind !== "dir" && o.kind !== "project") return;
			runDirDrop(o.serverId, o.path, drop, o.kind);
		},
	});
	/**
	 * A lone conversation let go on another working tree (main checkout or worktree) of the repository it works in moves
	 * there: its agent works there from its next message. Not while it runs (the server refuses), and not a split-tab pane.
	 */
	const movesTo = (n: Node, id: string, path: string) => {
		const s = app.session(id);
		if (!s || s.scheduled || app.groupOf(id) || app.running[id]) return false;
		const from = n.repos[workDir(s)];
		const to = n.repos[path];
		return !!from && !!to && from.root === to.root && to.top === path && from.top !== path;
	};
	const detaches = (n: Node, path: string, id: string) => {
		const at = tabOf(n.dirs, id);
		return at?.tab.kind === "session" && !!at.tab.under && (at.dir.path === path || at.tab.session.cwd === path);
	};
	/** Let go on a folder: a split-tab pane steps out of its group, as a tab of its own; a lone conversation moves to work there. */
	const acceptsOnDir = (n: Node, path: string) => (id: string) => n.current && (!!app.groupOf(id) || detaches(n, path, id) || movesTo(n, id, path));
	const dropOnDir = (n: Node, path: string) => (id: string) => {
		if (app.groupOf(id)) void app.leaveGroup(id);
		else if (detaches(n, path, id)) void app.setListedUnder(id, null, true, n.server.id);
		else if (movesTo(n, id, path)) void app.moveWorkdir(id, path);
	};
	/** The "+" of a server or directory: a conversation or a terminal, both starting in that place. */
	const newItems = (n: Node, path: string, historyCwd?: string): RowMenuItem[] => {
		const items: RowMenuItem[] = newMenuEntries(platformName(n.platform), {
			prepareChat: () => app.prepareChat(n.server.id, path),
			chat: () => app.openIn(n.server.id, { workdir: path }),
			terminal: () => app.openIn(n.server.id, { workdir: path, terminal: true }),
		});
		// A touch drawer has one trailing folder action. The history filter always
		// uses the absolute path even when new conversations start in ".".
		if (historyCwd && matchMedia("(pointer: coarse)").matches) {
			items.push({ icon: "list", label: t("닫은 대화 목록"), title: t("이 폴더의 닫은 대화 목록"), run: () => app.openSessions(n.server.id, { cwd: historyCwd }) });
		}
		return items;
	};
	const hoverNew = (e: PointerEvent, n: Node, path: string, key: string, historyCwd?: string) => {
		rowMenu?.hover(e, newKey(key), () => newItems(n, path, historyCwd), () => {
			trackAnchor(e.currentTarget as Element | null);
			app.prepareChat(n.server.id, path, "menu");
		});
	};
	const clickNew = (e: MouseEvent, n: Node, path: string, key: string, historyCwd?: string) => {
		trackAnchor(e.currentTarget as Element | null);
		rowMenu?.click(e, newKey(key), () => newItems(n, path, historyCwd), () => app.prepareChat(n.server.id, path, "menu"));
	};
	/** The workdir value `openIn` expects: "." for the server default, else the absolute path */

	/** What the entries of a row's "more" menu do, scoped to that row's server so background servers work without switching. */
	const rowActionsFor = (n: Node, target: MenuTarget): RowActions => {
		const sid = n.server.id;
		const session = target.kind === "session" ? app.sessionAny(target.x.id, sid) : undefined;
		const arrangeShortcut = app.prefs.bindings.arrangePanes ? formatCombo(app.prefs.bindings.arrangePanes) : undefined;
		return {
			renameTab: (id, title) => startRename(id, title, sid),
			sessionSettings: (id) => app.openSessionSettings(id, sid),
			media: (id) => app.openChatMedia(id, sid),
			copySettings: (id) => void app.startWithSettings(id, sid),
			renameGroup: (g) => startGroupRename(g as Group, sid),
			groupWith: n.current ? chooseGroup : undefined,
			closeSession: (id) => void app.close(id, false, sid),
			closeTerminal: (id) => void app.closeTerminal(id, sid),
			dissolveGroup: (id) => void app.deleteGroup(id, sid),
			arrangeGroup: (id) => chooseGroupLayout(id, sid),
			arrangeShortcut,
			groupIdOf: (id) => app.groupOf(id, sid)?.id,
			leaveGroup: (id) => void app.leaveGroup(id, sid),
			togglePin: (id) => app.sidebar.toggleTabPinned(sid, id),
			isPinned: (id) => app.sidebar.isTabPinned(sid, id),
			schedule: n.current && canScheduleSession(session) ? (id) => app.openScheduleFor(id) : undefined,
			toggleScheduled: (session?.scheduled || canScheduleSession(session)) && app.scheduledSupported(sid) ? (id, scheduled) => void app.setSessionScheduled(id, scheduled, true, sid) : undefined,
			listSeparately: app.isNested(target.kind === "session" ? target.x.id : null, sid) ? (id) => void app.setListedUnder(id, null, true, sid) : undefined,
			moveWorkdir: (x) => void chooseWorkdir(x, sid),
		};
	};
	const menuItems = (n: Node, target: MenuTarget, member = false): RowMenuItem[] => [
		...windowMenu(n.server.id, target),
		...rowMenuEntries(target, rowActionsFor(n, target), member),
	];
	let rowMenu: ReturnType<typeof RowMenu> | undefined = $state();
	/** Id of the session or group whose menu is open (its button stays highlighted). */
	let menuId = $state<string | null>(null);
	/** Anchor element & scroll offset when the menu opened: background server fold/reorder scroll events do not close a stationary menu. */
	let menuAnchor: { el: Element; top: number } | null = null;
	let menuScrollTop = 0;
	const trackAnchor = (el: Element | null) => {
		menuScrollTop = listEl?.scrollTop ?? 0;
		menuAnchor = el ? { el, top: el.getBoundingClientRect().top } : null;
	};
	// The thumb lives inside the scroller so wheel, keyboard and touch still use native scrolling.
	let listHeight = $state(0);
	let treeHeight = $state(0);
	let scrollTop = $state(0);
	const range = $derived(treeHeight - listHeight);
	const thumbHeight = $derived(Math.max(24, listHeight * listHeight / treeHeight));
	const travel = $derived(listHeight - thumbHeight);
	const thumbTop = $derived(Math.max(0, Math.min(1, scrollTop / range)) * travel);
	let grab = 0;
	function dragThumb(e: PointerEvent & { currentTarget: HTMLElement }) {
		const track = e.currentTarget;
		if (e.type === "pointerdown") {
			if (e.button !== 0 || e.pointerType === "touch") return;
			e.preventDefault();
			track.setPointerCapture(e.pointerId);
		} else if (e.pointerType === "touch" || !track.hasPointerCapture(e.pointerId) || released(e)) return;
		const rect = track.getBoundingClientRect();
		const y = (e.clientY - rect.top) * listHeight / rect.height;
		if (e.type === "pointerdown") {
			if (y >= thumbTop && y <= thumbTop + thumbHeight) {
				grab = y - thumbTop;
				return;
			}
			grab = thumbHeight / 2;
		}
		if (listEl && travel > 0) listEl.scrollTop = (y - grab) * range / travel;
	}
	const onListScroll = () => {
		scrollTop = listEl?.scrollTop ?? 0;
		if (!menuId) return;
		if (menuAnchor && menuAnchor.el.isConnected && Math.abs(menuAnchor.el.getBoundingClientRect().top - menuAnchor.top) <= 2) return;
		if (!menuAnchor && listEl && Math.abs(listEl.scrollTop - menuScrollTop) <= 2) return;
		menuAnchor = null;
		rowMenu?.close();
	};
	const hoverMenu = (e: PointerEvent, n: Node, target: MenuTarget, member = false) => {
		rowMenu?.hover(e, targetId(target), menuItems(n, target, member), () => trackAnchor(e.currentTarget as Element | null));
	};
	const leaveMenu = (e: PointerEvent) => rowMenu?.leave(e);
	const clickMenu = (e: MouseEvent, n: Node, target: MenuTarget, member = false) => {
		trackAnchor(e.currentTarget as Element | null);
		rowMenu?.click(e, targetId(target), menuItems(n, target, member));
	};
	/** Right click / long press on a row: the same entries as its "more" button, where the pointer is. */
	function rowMenuAt(pt: Point, n: Node, target: MenuTarget, member: boolean) {
		const id = targetId(target);
		trackAnchor(null);
		rowMenu?.openAt(pt, id, menuItems(n, target, member));
		return () => menuId === id && rowMenu?.close();
	}
	/**
	 * Right click / long press on a folder header: pinning, renaming, the icon, its place in a project, its worktrees, its
	 * path. A server header has none of those (its "+" and fold-all button are on the row), so its menu is empty and opens
	 * nothing; the closer it returns is still valid.
	 */
	function headMenuAt(pt: Point, n: Node, path: string | null, key: string) {
		const id = newKey(key);
		if (path === null) return () => menuId === id && rowMenu?.close();
		const proj = projectOf(n, path);
		const manualProj = proj && isManualRoot(proj.root) ? proj : null;
		const manualId = manualProj ? manualProj.root.slice("manual:".length) : null;
		const manualEntry = manualProj ? n.projectLabels.get(manualProj.root)?.manual : undefined;
		const manualHome =
			manualProj && manualEntry
				? projectHomeDir({
						root: manualProj.root,
						dirs: manualProj.dirs,
						repos: n.repos,
						manualDirs: manualEntry.dirs,
						manualWorkdir: manualEntry.workdir,
						serverRoot: n.root,
					})
				: null;
		const items = headMenuEntries({
			openWorktree: worktreeOpener(n.server.id, n.dirs.filter((d) => d.path === path)),
			togglePin: () => app.sidebar.togglePinned(n.server.id, path),
			pinned: app.sidebar.isPinned(n.server.id, path),
			rename: () => dirRename.start(key, shortLabel(n, path)),
			// a git project's folders show their branch, not an icon
			setIcon: canSetIcon(n) && n.repos[path] !== undefined && (!proj || manualProj)
				? () => (iconEdit = { server: n.server.id, key: folderIconKey(path, n.repos[path]), title: shortLabel(n, path), face: markOf(path, n.repos[path]?.root, n.home, givenName(n)) })
				: undefined,
			copyPath: () => void copyText(path).then((ok) => app.toast(ok ? t("경로를 복사했습니다") : t("복사하지 못했습니다"), ok ? "ok" : "error")),
			joinProject: () => pickProject(n.server.id, path),
			setProjectWorkdir: manualId && manualHome !== path ? () => setManualProjectWorkdir(n.server.id, manualId, path) : undefined,
			leaveProject: proj
				? () => {
						const live = nodes.find((item) => item.server.id === n.server.id);
						const liveProj = live ? projectOf(live, path!) : null;
						if (!live || !liveProj) return;
						app.sidebar.setOverrides(live.server.id, leaveToStandalone(app.sidebar.overrides(live.server.id), path!, liveProj, live.blocks, live.repos));
					}
				: undefined,
		});
		trackAnchor(null);
		rowMenu?.openAt(pt, id, items, path);
		return () => menuId === id && rowMenu?.close();
	}
	/** The project or folder whose icon is being chosen. */
	let iconEdit = $state<{ server: string; key: string; title: string; face: { id: string; name: string; seed: string } } | null>(null);
	const loadIconDialog = () => import("./sidebar/IconDialog.svelte");
	const givenName = (n: Node) => (p: string) => app.sidebar.projectName(n.server.id, p) ?? app.sidebar.dirName(n.server.id, p);
	/** Icons are kept by the server: nothing to offer on one from before them, or while it cannot be reached. */
	const canSetIcon = (n: Node) => n.state === "online" && !!app.links[n.server.id]?.sidebarIcons;
	/** The project folder `path` is listed in, if any. */
	const projectOf = (n: Node, path: string) => {
		const b = n.blocks.find((x) => x.kind === "project" && x.dirs.some((d) => d.path === path));
		return b?.kind === "project" ? b : null;
	};
	/** A project's label: the name the user gave it, else the repository folder's short name. */
	const projectName = (n: Node, root: string) => n.projectLabels.get(root)?.name ?? "";
	/**
	 * "프로젝트로 묶기…": pick a project (or another folder, which starts a new project with this one) to list folder `path`
	 * under. A picker rather than dragging, so it works the same on touch.
	 */
	function pickProject(serverId: string, path: string) {
		const n = nodes.find((item) => item.server.id === serverId);
		if (!n || !n.dirs.some((d) => d.path === path)) return;
		const sid = n.server.id;
		const own = projectOf(n, path);
		const projects = n.blocks.filter((b) => b.kind === "project" && b !== own) as Extract<SidebarBlock, { kind: "project" }>[];
		const folders = n.blocks.flatMap(b => b.kind === "dir" && b.dir.path !== path ? [b.dir] : []);
		app.palette = {
			title: t("'{name}'를 묶을 곳", { name: shortLabel(n, path) }),
			empty: msg("묶을 다른 폴더가 없습니다"),
			items: [
				...projects.map((b) => ({ id: `p:${b.root}`, title: projectName(n, b.root), sub: t("프로젝트 · 폴더 {n}개", { n: b.dirs.length || (n.projectLabels.get(b.root)?.manual?.dirs.length ?? 0) }) })),
				...folders.map((d) => ({
					id: `d:${d.path}`,
					title: shortLabel(n, d.path),
					sub: t("새 프로젝트 · {path}", { path: pretty(n, d.path) }),
				})),
			],
			onpick: (it) => {
				if (it.id.startsWith("p:")) {
					runDirDrop(sid, path, { id: `project:${it.id.slice(2)}`, place: "over" });
				} else {
					runDirDrop(sid, path, { id: `dir:${it.id.slice(2)}`, place: "over" });
				}
			},
		};
	}
	/** Right click / long press on a project header. */
	function projectMenuAt(pt: Point, n: Node, root: string, key: string, workdir: string, home: string) {
		const id = newKey(key);
		const manual = isManualRoot(root);
		const block = n.blocks.find((b) => b.kind === "project" && b.root === root);
		const copyTarget = manual ? (home && home !== "." ? home : null) : root;
		const items = projectMenuEntries({
			openWorktree: !manual && block?.kind === "project" ? worktreeOpener(n.server.id, block.dirs) : undefined,
			rename: () => projectRename.start(key, projectName(n, root)),
			setIcon: canSetIcon(n)
				? () => {
						const name = projectName(n, root);
						iconEdit = { server: n.server.id, key: root, title: name, face: manual ? { id: root, name, seed: name } : markOf(root, root, n.home, givenName(n)) };
					}
				: undefined,
			setWorkdir: manual ? () => pickProjectWorkdir(n.server.id, root.slice("manual:".length), block?.kind === "project" ? block.dirs : undefined) : undefined,
			workdirHint: manual && home && home !== "." ? pretty(n, home) : undefined,
			dissolve: manual ? () => app.sidebar.setOverrides(n.server.id, dissolveProject(app.sidebar.overrides(n.server.id), root.slice("manual:".length))) : undefined,
			copyPath: copyTarget ? () => void copyText(copyTarget).then((ok) => app.toast(ok ? t("경로를 복사했습니다") : t("복사하지 못했습니다"), ok ? "ok" : "error")) : undefined,
		});
		trackAnchor(null);
		rowMenu?.openAt(pt, id, items, copyTarget ?? "");
		return () => menuId === id && rowMenu?.close();
	}
	const projectRename = new InlineRename();
	/** Save a project's new name: hand-made projects keep it in their own entry, repository projects in `projectNames` (separate from folder names). */
	function commitProjectRename(n: Node, root: string) {
		const key = projectKey(n.server.id, root);
		if (!projectRename.is(key)) return;
		const name = projectRename.draft;
		projectRename.cancel();
		if (isManualRoot(root)) app.sidebar.renameProject(n.server.id, root.slice("manual:".length), name);
		else app.sidebar.setProjectName(n.server.id, root, name);
	}
	// What the rows below share, handed down once instead of through a dozen props each.
	setSidebarCtx({
		marks,
		rename,
		groupRename,
		dirRename,
		commitDirRename,
		projectRename,
		commitProjectRename,
		projectMenuAt,
		get menuId() {
			return menuId;
		},
		isFolded,
		isDirFolded,
		stateOf,
		stateOfId,
		hoverMenu,
		clickMenu,
		rowMenuAt,
		headMenuAt,
		leaveMenu,
		hoverNew,
		clickNew,
		startRename,
		commitRename,
		startGroupRename,
		commitGroupRename,
		memberTarget,
		tabHover,
		tabDropAt,
		hover,
		dropOnDir,
		acceptsOnDir,
		dirSource,
		pretty,
		shortLabel,
	});
	$effect(() => { void app.configTick; void app.serverExtensionsTick; void extensionUpdates.refresh(Object.fromEntries(Object.entries(app.links).map(([id, l]) => [id, l?.api]))); });
	// Clear the project strip if its project dissolves, has no visible folders, or an active tab is outside it.
	// Deliberately ignores `workdirAbs` while `activeTab` is null (e.g. switching to another server's project before
	// `attach()` opens its session, or starting a new chat from "+"); `changeWorkdir` handles explicit folder switches.
	$effect(() => {
		const p = app.tabProject;
		if (!p || !app.links[p.serverId]?.listed) return;
		const dirs = app.projectDirs(p.serverId, p.root);
		if (!dirs?.length) {
			app.tabProject = null;
			return;
		}
		if (p.serverId === app.serverId && app.activeTab && !dirs.some((d) => d.path === app.activeTab!.dir.path)) {
			app.tabProject = null;
		}
	});
	const problems = $derived(app.problemCount);
	/** Scheduled tasks of the open server: the button shows for any server that has the feature, even with none (so it can be found). */
	const scheduled = $derived(app.schedules.all(app.serverId));
	const workTip = $derived([app.prefs.bindings.workStatus ? `${t("작업 현황")} (${formatCombo(app.prefs.bindings.workStatus)})` : t("작업 현황"), app.workSummary.label].filter(Boolean).join(" · "));
	// Measure the actual digits (including 99+). Idle alone may wrap out of view; keep the other glyphs even at 220px.
	let workW = $state(0);
	let workNameW = $state(0);
	let numberWidths = $state<Partial<Record<Activity, number>>>({});
	const workFit = $derived.by(() => {
		const digits = URGENCY.flatMap((s) => (s !== "idle" && app.workSummary.counts[s] ? [String(Math.min(app.workSummary.counts[s], 100)).length] : []));
		if (!workW) return "";
		if (!digits.length) return workW < workNameW + 48 ? "nameless" : "";
		const need = (icon: number) => digits.reduce((w, d) => w + 8 + icon + 2 + d * 7, (digits.length - 1) * 4);
		const room = workW - 44;
		if (need(12) <= room - workNameW - 4) return "";
		if (need(12) <= room) return "nameless";
		return need(10) <= room ? "nameless small-icons" : "nameless bare";
	});
	const schedulesShown = $derived(!!app.serverId && app.schedules.supported(app.serverId));
	// Measure the actual translation and optional count, even while labels are out of flow.
	let navWidth = $state(0);
	let graphWidth = $state(0);
	let scheduleWidth = $state(0);
	let settingsWidth = $state(0);
	let countWidth = $state(0);
	// Each cell reserves a 16px icon and 4px inner padding. Outer edges use the work row’s 12px inset.
	const navNeed = $derived(
		(schedulesShown ? 3 : 2) * (28 + Math.max(
			graphWidth + 8, settingsWidth + 8,
			schedulesShown ? scheduleWidth + (scheduled.count ? countWidth + 4 : 0) : 0,
		)) + (schedulesShown ? 16 : 8) + 2, // gaps and rounding allowance
	);
	const graphTip = $derived(app.prefs.bindings.openGraph ? `${t("그래프 뷰")} (${formatCombo(app.prefs.bindings.openGraph)})` : t("그래프 뷰"));
	const schedulesLabel = $derived([t("예약 작업"), scheduled.count || ""].filter(Boolean).join(" "));
	const schedulesTip = $derived(scheduled.next === null ? schedulesLabel : `${schedulesLabel} · ${t("다음 실행: {when}", { when: liveNext(scheduled.next) })}`);
	/** Only an optional update is green; a version mismatch (the app and server cannot work together) stays amber. A saved model that no longer works (`problems`) outranks an update. */
	const alertTone = $derived(problems ? "danger" : app.compat === "ok" ? "ok" : "warn");
	/** Something in settings needs the user: a newer app or server build, or the two out of step. Connection state is not here: the sidebar's server block already shows it. */
	const settingsAlert = $derived(problems ? t("설정 문제 {n}", { n: problems }) : app.compat !== "ok" ? t("업데이트 필요") : updater.visible ? t("업데이트 있음") : serverUpdater.available ? t("서버 업데이트 있음") : extensionUpdates.any ? t("업데이트 있음") : "");
	const settingsTip = $derived([t("설정"), settingsAlert, updater.current ? `v${updater.current}` : ""].filter(Boolean).join(" · "));
	/** Elements inside the sidebar whose hover state is tracked explicitly (avoids sticky CSS `:hover` across overlays/WebViews). */
	const SIDEBAR_HOVER_TARGETS = ".srvhead, .dir, .proj, .item, .grprow, .dirnew, .more, .gfold, .navbtn";
</script>


<aside class="side" id="app-sidebar" data-part="sidebar" use:hoverScope={SIDEBAR_HOVER_TARGETS}>
	<!-- the logo is the app's own: no extension part or style hook here (lib/pipaya-logo.ts) -->
	<div class="brandrow" data-logo-frame>
		<PipayaMark tone="color" size={26} />
		<span class="brandname"><Wordmark size={16} /></span>
		<!-- folds the sidebar into the rail; on a phone it closes the drawer instead (it had no visible way out but the scrim) -->
		<div class="brandactions">
			<IconButton icon="search" label={t("대화 찾기")} title={app.prefs.bindings.findChat ? `${t("대화 찾기")} (${formatCombo(app.prefs.bindings.findChat)})` : t("대화 찾기")} onclick={() => { app.sidebar.open = false; findChat(); }} />
			{#if viewport.narrow}
				<IconButton icon="x" label={t("사이드바 닫기")} title={t("사이드바 닫기") + hint} class="foldbtn" onclick={closeDrawer} />
			{:else}
				<IconButton icon="sidebar" label={t("사이드바 접기")} title={t("사이드바 접기") + hint} class="foldbtn" onclick={foldSidebar} />
			{/if}
		</div>
	</div>
	{#if app.prefs.limitStrip !== "off" && viewport.phone}<LimitStrip place="sidebar" />{/if}
	<ExtensionMount slot="sidebar.top" />

	<div class="listwrap vfade">
	<nav class="list" bind:this={listEl} bind:clientHeight={listHeight} use:verticalFade use:treeKeys use:slidingIndicator={{ selector: SLIDE_ROW, radius: "var(--radius-sm)" }} onscroll={onListScroll}>
		{#if range > 0 && travel > 0}
			<div class="scroll-anchor" aria-hidden="true">
				<div class="scroll-track" role="presentation" style:height="{listHeight}px" onpointerdown={dragThumb} onpointermove={dragThumb}>
					<div class="scroll-thumb" style:height="{thumbHeight}px" style:top="{thumbTop}px"></div>
				</div>
			</div>
		{/if}
		<div class="tree" bind:offsetHeight={treeHeight}>
			{#each nodes as n (n.server.id)}
				<ServerBlock {n} single={nodes.length < 2} />
			{/each}
		</div>
	</nav>
	</div>

	<div class="bottom" data-part="sidebar.bottom">
		<ExtensionPanels placement="sidebar" />
		<ExtensionMount slot="sidebar.bottom" />
		<!-- the work status takes a whole row: up to five states can count at once. The other three share the row under it -->
		<button class="navbtn wide work {workFit}" bind:clientWidth={workW} onclick={showWorkStatus} data-tip={workTip} aria-label={[t("작업 현황"), app.workSummary.label].filter(Boolean).join(" · ")}>
			<span class="sico"><Icon name="inbox" /></span> <span class="wname" bind:offsetWidth={workNameW}>{t("작업 현황")}</span>
			<!-- one badge per state, most urgent first: what does not fit wraps out of the one-line box, so the quietest goes first (the tooltip has them all) -->
			<span class="wcounts">
				{#each URGENCY as state (state)}
					{@const count = app.workSummary.counts[state]}
					{#if count}
						<span class="wcount {ACTIVITY_TONE[state]}" data-tip="{ACTIVITY_LABEL[state]} {count}">
							<Icon name={ACTIVITY_ICON[state]} /><span bind:offsetWidth={numberWidths[state]}>{count > 99 ? "99+" : count}</span>
						</span>
					{/if}
				{/each}
			</span>
		</button>
		<div class="navrow" class:compact={navWidth > 0 && navWidth < navNeed} bind:clientWidth={navWidth}>
			<button class="navbtn part wide" class:on={app.graphOpen} onclick={() => app.toggleGraph()} data-tip={graphTip} aria-label={t("그래프 뷰")} aria-pressed={app.graphOpen} aria-current={app.graphOpen ? "page" : undefined}>
				<span class="part-content">
					<span class="sico"><Icon name="fork" /></span><span class="nname" bind:offsetWidth={graphWidth}>{tc("nav", "그래프")}</span>
				</span>
			</button>
			{#if schedulesShown}
				<button class="navbtn part wide" onclick={() => ((app.schedulesDialog = true), (app.sidebar.open = false))} data-tip={schedulesTip} aria-label={schedulesLabel}>
					<span class="part-content">
						<span class="sico"><Icon name="clock" /></span><span class="nname" bind:offsetWidth={scheduleWidth}>{tc("nav", "예약")}</span>
						{#if scheduled.count}<span class="navcount" bind:offsetWidth={countWidth}>{scheduled.count > 99 ? "99+" : scheduled.count}</span>{/if}
					</span>
				</button>
			{/if}
			<!-- the phone drawer steps aside for the sheet (like the graph view does): it was left open behind it, two layers deep -->
			<button class="settings navbtn part wide" aria-label={settingsAlert ? `${t("설정")} · ${settingsAlert}` : t("설정")} data-tip={settingsTip} onclick={() => (app.openSettings(), (app.sidebar.open = false))}>
				<span class="part-content">
					<span class="sico"><Icon name="settings" />{#if settingsAlert}<Pin tone={alertTone} size="sm" />{/if}</span><span class="nname" bind:offsetWidth={settingsWidth}>{t("설정")}</span>
				</span>
			</button>
		</div>
	</div>
</aside>

<RowMenu bind:this={rowMenu} bind:open={menuId} />
{#if iconEdit}<Lazy load={loadIconDialog} {...iconEdit} onclose={() => (iconEdit = null)} />{/if}

<style>
	.side {
		display: flex;
		flex-direction: column;
		height: 100%;
		background: var(--bg-side);
		border-right: 1px solid var(--border);
		padding-top: var(--sat);
		padding-left: var(--sal);
	}
	.brandname { display: flex; }
	/* A zoomed drawer can be narrower than the desktop grip minimum. Keep both actions and the mark. */
	@container brand (max-width: 160px) {
		.brandname { display: none; }
	}
	.brandrow {
		container: brand / inline-size;
		display: flex;
		align-items: center;
		gap: 8px;
		/* same box as the header capsule (44px + 1px hairline), so the two lines meet across the sidebar edge */
		box-sizing: content-box;
		height: 44px;
		padding: 0 16px 0 12px; /* spacing scale: 4 / 8 / 12 / 16 / 24. The wordmark sits 12 in; on the right the 16px gutter, which the fold button's -9.5px margin turns into the glyph's edge */
		border-bottom: 1px solid var(--border);
		color: var(--text);
	}
	/* Over a tab strip the header's hairline is the strip's --tabbar-line (Header.svelte): take the same colour so the line
	   runs unbroken from under the logo to the window's right edge */
	@media (min-width: 601px) {
		:global(.app.has-tabbar) .brandrow {
			border-bottom-color: var(--tabbar-line);
		}
	}
	.navbtn :global(svg) {
		width: 16px;
		height: 16px;
		stroke-width: 2;
	}
	.brandactions {
		margin-left: auto;
		display: flex;
		align-items: center;
		margin-right: -9.5px; /* the last 38px box bleeds 9.5px into the 16px gutter: its 19px icon's right edge sits on the gutter line (x = 16 from the edge), like the server icon below */
	}
	/* 38px in a 44px row: an outer ring would run into the window's top edge, so it is drawn inside */
	.brandrow :global(.iconbtn:focus-visible) {
		outline-offset: -2px; /* like the other header buttons: the box now ends inside the sidebar's edge (16 - 9.5 = 6.5px in), so nothing is clipped */
	}
	@media (min-width: 861px) {
		.side {
			width: clamp(220px, var(--sidebar-w), 560px); /* the wrapper animates its width; the content must not reflow. SIDEBAR_W, like App.svelte */
		}
	}
	.listwrap {
		flex: 1;
		--fade-bg: var(--bg-side);
		--fade-h: 32px;
	}
	/* The pinned header replaces the top fade. Keep the bottom scroll cue. */
	.listwrap::before { display: none; }
	.list {
		--server-head-h: 36px;
		--mid: 16px;
		--folder-line: color-mix(in srgb, var(--tree-line) 84%, var(--bg));
		container: sidebar-list / inline-size;
		position: relative;
		flex: 1;
		min-height: 0;
		overflow-x: hidden;
		overflow-y: auto;
		scroll-padding-block: calc(var(--server-head-h) + 8px) 8px;
		overscroll-behavior: contain;
	}
	@media (pointer: coarse) {
		.list { --server-head-h: 44px; --mid: 20px; }
	}
	/* Each folder owns its direct tabs. Start below its icon and leave the
	   same gap before the child icon at either depth. */
	:global(:where(.side) .trunk) {
		position: absolute;
		pointer-events: none;
		z-index: 1;
		left: 31px;
		top: calc(var(--mid) + 12px);
		height: calc(var(--mid) - 12px);
		border-left: 1px solid var(--folder-line);
	}
	/* Only direct tabs have a folder elbow. Start their fill 6px after the
	   guide (6px before the icon), leaving 2px clear of the selected tip. */
	:global(:where(.side) .trunk ~ .fold > .item > .selection) {
		left: 33px;
	}
	:global(:where(.side) .trunk ~ .fold > .item > .selection::before),
	:global(:where(.side) .trunk ~ .fold > .item > .selection::after) {
		position: absolute;
		z-index: 1;
		left: -6px;
		border-left: 1px solid var(--folder-line);
	}
	:global(:where(.side) .trunk ~ .fold > .item > .selection::before) {
		content: "";
		top: -1px;
		bottom: 50%;
		width: 8px;
		border-bottom: 1px solid var(--folder-line);
		border-bottom-left-radius: var(--radius-xs);
		transition: width var(--motion-normal) var(--ease), border-bottom-left-radius var(--motion-normal) var(--ease);
	}
	:global(:where(.side) .trunk ~ .fold > .item.active > .selection::before) {
		width: 4px;
		border-bottom-left-radius: 2px;
	}
	/* A split bracket or peer fold starts its own tree. End this run at the elbow. */
	:global(:where(.side) .trunk ~ .fold > .item:has(+ .item) > .selection::after),
	:global(:where(.side) .trunk.through ~ .fold > .item:last-child > .selection::after) {
		content: "";
		top: calc(50% - 5px);
		bottom: -1px;
	}
	:global(:where(.side) .trunk.through ~ .fold > .item:last-child > .selection::after) {
		bottom: -5px; /* 1px row margin plus the 4px gap before a child folder */
	}
	/* Peer folds and split rails already own the same column. */
	:global(:where(.side) .srv:not(.dirdrag) .trunk:has(~ .fold > .grp:first-child)),
	:global(:where(.side) .srv.dirdrag .trunk:not(.through)) {
		display: none;
	}
	/* the line where a carried server, folder, project or tab would land: its own rules below only place it */
	:global(:where(.side) .srv.before::before),
	:global(:where(.side) .srv.after::after),
	:global(:where(.side) .dirblock.before::before),
	:global(:where(.side) .dirblock.after::after),
	:global(:where(.side) .projblock.before::before),
	:global(:where(.side) .projblock.after::after),
	:global(:where(.side) .item.before::before),
	:global(:where(.side) .item.after::after) {
		content: "";
		position: absolute;
		height: 2px;
		border-radius: 1px;
		background: var(--accent);
		z-index: 1;
		pointer-events: none;
	}
	/* Folder & project insertion line: a 6px left cap marks the exact nesting column (x 0 top-level vs x 20 inside a project). */
	:global(:where(.side) .dirblock.before::before),
	:global(:where(.side) .dirblock.after::after),
	:global(:where(.side) .projblock.before::before),
	:global(:where(.side) .projblock.after::after) {
		height: 6px;
		border-radius: 0;
		z-index: 2;
		background:
			radial-gradient(circle at 3px 3px, var(--accent) 2.5px, transparent 3px) left center / 6px 6px no-repeat,
			linear-gradient(var(--accent), var(--accent)) 4px center / calc(100% - 4px) 2px no-repeat;
	}
	/* While dragging a folder, collapse session lists so every drop target sits cleanly between folder/project headers. */
	:global(:where(.side) .srv.dirdrag .dirblock > .fold),
	:global(:where(.side) .srv.dirdrag .projblock > .fold.single-tabs) {
		display: none;
	}
	/* Breathing room below open projects and at the server's bottom while dragging a folder so top-level escape is effortless. */
	:global(:where(.side) .srv.dirdrag .projblock > .fold.projdirs) {
		padding-bottom: 8px;
	}
	:global(:where(.side) .srv.dirdrag > .fold) {
		padding-bottom: 12px;
	}
	/* Disable native scroll-anchoring while sessions are temporarily collapsed so manual scroll stabilization is deterministic across engines. */
	:global(:where(.side) .list:has(.srv.dirdrag)) {
		overflow-anchor: none;
	}
	/* Hide the active-tab sliding wash while sessions are collapsed so it never flashes at a stale position. */
	:global(:where(.side) .list:has(.srv.dirdrag) .slide-ind) {
		opacity: 0;
		pointer-events: none;
	}
	:global(:where(.side) .chev) {
		display: grid;
		flex: none;
		transition: rotate var(--motion-fast) var(--ease);
	}
	:global(:where(.side) .chev.folded) {
		rotate: -90deg;
	}
	:global(:where(.side) .chev svg) {
		width: 14px;
		height: 14px;
		stroke: var(--text-faint);
		stroke-width: 2;
	}
	/* a folded row's count: a small round badge pushed to the right edge */
	/* 20px wide, like the "+" / "⋯" / list buttons (x 246..266): one and two digits both centre on x 256, so the count and the button that replaces it share a column */
	:global(:where(.side) .cbadge) {
		margin-left: auto;
		min-width: 20px;
		padding: 0 3px 2px; /* same 1px lift as the base badge (measured at 3x: digits centred in the circle; 4px sat them 1px high) */
	}
	/* folded counts are bare numbers (muted while idle, coloured for working/done); only states needing attention (asking, failed) keep the tinted circle */
	:global(:where(.side) .cbadge.neutral),
	:global(:where(.side) .cbadge.tint:is(.working, .ok)) {
		background: transparent;
	}
	:global(:where(.side) .cbadge.neutral) {
		font-weight: 500;
	}
	:global(:where(.side) .dirnew) {
		display: grid;
		place-items: center;
		flex: none;
		width: 20px; /* grid: right-hand centres at x 256 and 236, 20px apart, so the buttons sit edge to edge */
		height: 20px;
		margin-right: 0; /* the button's right edge is the row's right edge: its centre is 32px from the sidebar's edge (x 256) */
		border-radius: 50%;
		color: var(--text-faint);
		opacity: 0;
	}
	:global(:where(.side) .dir:is([data-hovered], :has(:focus-visible)) .dirnew),
	:global(:where(.side) .srvhead:is([data-hovered], :has(:focus-visible)) .dirnew),
	:global(:where(.side) .dirnew:focus-visible) {
		opacity: 1;
	}
	@media (pointer: coarse) {
	:global(:where(.side) .dirnew) {
		opacity: 1;
	}
	/* Keep the + on its desktop axis. Give server actions separate touch targets. */
	:global(:where(.side) .dir .dirnew.listbtn) { display: none; }
	:global(:where(.side) .dirnew.tap) {
		width: 36px;
		height: 36px;
		border-radius: var(--radius-sm);
	}
	:global(:where(.side) .dirnew.tap:last-child) {
		margin-right: -8px; /* compensate for the wider touch target */
	}
	:global(:where(.side) .dirnew.tap::after) {
		width: 100%;
		height: 40px;
	}
	}
	:global(:where(.side) .dirnew.on) {
		background: color-mix(in srgb, var(--text) 14%, transparent);
		color: var(--text);
		opacity: 1;
	}
	/* hover only with a real pointer: after a tap the "+" kept its grey disc on a phone (sticky :hover) */
	@media (hover: hover) {
		:global(:where(.side) .dirnew[data-hovered]) {
			background: color-mix(in srgb, var(--text) 14%, transparent);
			color: var(--text);
			opacity: 1;
		}
	}
	/* one lead column: the model's logo, or the terminal / split icon */
	/* Centre a 16px tile on the same column as a 14px line icon without moving the name. */
	:global(.side .dicon:has(> :is(.pmark, .tile))) {
		width: 16px;
		margin-inline: -1px;
	}
	:global(:where(.side) .lead) {
		display: grid;
		place-items: center;
		flex: none;
		width: 16px;
		height: 16px;
		color: var(--text-faint);
		position: relative; /* hosts the pinned mark (PinMark, absolute): without it the mark lands on the row's corner */
	}
	/* only the line icons (terminal, split tab): a model logo keeps its own fill and colours */
	:global(:where(.side) .lead:has(> svg)) {
		--pinmark-inset: 1px; /* a 14px glyph centred in the 16px lead box: the pinned mark sits on the glyph's corner */
	}
	:global(:where(.side) .lead > svg) {
		width: 14px;
		height: 14px;
		stroke-width: 1.9;
	}
	:global(:where(.side) .dirnew svg) {
		width: 14px;
		height: 14px;
		stroke-width: 2;
	}
	:global(:where(.side) .list .item.nested .open) {
		padding-left: 39px; /* grid: the tab icon centres on x 68 (28 / 48 / 68, 20px apart) */
	}
	/* the sliding marker draws the selection; the row itself stays clear so the two never double up */
	:global(:where(.side) .list .item.active) {
		background: transparent;
	}
	/* The open tab gets one soft wash, not a second outline. */
	:global(:where(.side) .list .slide-ind),
	:global(:where(.side) .list:not([data-indicator-ready]) .srv:not(.off) :is(.item.active > .selection, .dir.folded.cur, .dir.empty.cur, .proj.shown):not(.fold[inert] *, .proj.shown ~ .fold *)) {
		border-radius: var(--radius-control) !important;
		background: color-mix(in srgb, var(--text) 9%, transparent);
	}
	:global(:where(.side) .list .slide-ind) {
		z-index: 1; /* keep the translucent wash above section dividers */
	}
	:global(:where(.side) .item.active .lead > svg) {
		color: var(--text);
	}
	/* stays here, not in RowOpen: scoped there it would out-rank the padding-left / touch min-height rules of the nested, member and touch rules in this sheet (specificity, measured as a 390px diff) */
	:global(:where(.side) .open:not(.acc):not(.chev)) {
		flex: 1;
		min-width: 0;
		display: flex;
		align-items: center;
		gap: 4px;
		--handle-max: 128px; /* keeps long @names from crowding out the title and row actions */
		min-height: 32px;
		padding: 0 8px 0 4px;
		text-align: left;
		outline-offset: -1px;
	}
	.navbtn.work {
		position: relative;
		overflow: clip;
		gap: 4px;
	}
	.wname {
		flex: none;
		padding-right: 4px; /* keep 8px between the name and the first badge */
		white-space: nowrap;
	}
	/* out of the row but still measured, so it comes back as soon as there is room */
	.nameless .wname {
		position: absolute;
		right: 0; /* a long translation must not extend the scrollable edge */
		visibility: hidden;
	}
	.wcounts {
		flex: 1;
		min-width: 0;
		height: 20px;
		overflow: hidden;
		display: flex;
		flex-wrap: wrap;
		justify-content: flex-end;
		gap: 4px;
	}
	.wcount {
		flex: none; /* The last count wraps out whole, never part of its icon. */
		display: inline-flex;
		align-items: center;
		justify-content: center;
		box-sizing: border-box;
		min-width: 20px;
		height: 20px;
		padding: 0 4px;
		border-radius: var(--radius-xs);
		background: var(--bg-active);
		color: var(--text-dim);
		font-size: var(--fs-2xs);
		font-weight: 600;
		font-variant-numeric: tabular-nums;
		line-height: 20px;
	}
	.wcount :global(svg) {
		width: 12px;
		height: 12px;
		margin-right: 2px; /* optical: leave about 4px between the glyph ink and digit */
		flex: none;
	}
	.wcount.working { background: var(--working-soft); color: var(--working); }
	.wcount.ok { background: var(--ok-soft); color: var(--ok); }
	.wcount.warn { background: var(--warn-soft); color: var(--warn); }
	.wcount.danger { background: var(--danger-soft); color: var(--danger); }
	.small-icons .wcount :global(svg) { width: 10px; height: 10px; }
	/* the last resort: until then the glyphs stay, so colour is never the only cue */
	.bare .wcount :global(svg) {
		display: none;
	}
	.bottom {
		padding: 8px 8px calc(8px + var(--sab));
		border-top: 1px solid var(--border);
	}
	.navrow {
		display: grid;
		grid-auto-flow: column;
		grid-auto-columns: minmax(0, 1fr);
		align-items: center;
		column-gap: 8px;
	}
	.navbtn.part {
		position: relative;
		min-width: 0;
		justify-content: center;
		gap: 4px;
		padding: 0 4px;
		font-size: var(--fs-sm);
		outline-offset: -2px;
	}
	.navbtn.part:first-child {
		justify-content: flex-start;
		padding-inline-start: 12px;
	}
	.navbtn.part:last-child {
		justify-content: flex-end;
		padding-inline-end: 12px;
	}
	.navbtn.part + .navbtn.part::before {
		content: "";
		position: absolute;
		inset-inline-start: -4px;
		width: 1px;
		height: 12px;
		background: var(--border);
		pointer-events: none;
	}
	.nname { flex: none; white-space: nowrap; }
	.navcount {
		flex: none;
		color: var(--text-dim);
		font-size: var(--fs-2xs);
		font-variant-numeric: tabular-nums;
	}
	.navrow.compact { position: relative; overflow: clip; }
	.compact .nname { position: absolute; visibility: hidden; }
	.part-content {
		isolation: isolate;
		display: inline-flex;
		align-items: center;
		gap: inherit;
		position: relative;
	}
	/* The highlight hugs the content without moving the dividers or shrinking the hit box. */
	@media (hover: hover) and (pointer: fine) {
		.navbtn.part:global([data-hovered]):not(.on, :active, [data-touch-press]) {
			background: transparent;
		}
		.navbtn.part:global([data-hovered]):not(.on, :active, [data-touch-press]) .part-content::before {
			z-index: -1;
			content: "";
			position: absolute;
			inset: -4px;
			border-radius: var(--radius-sm);
			background: var(--bg-hover);
			pointer-events: none;
		}
	}
	.part-content > .sico {
		flex: none;
	}
	.navbtn {
		outline-offset: -2px;
		display: flex;
		align-items: center;
		gap: 8px;
		width: 100%;
		height: 32px;
		padding: 0 12px;
		border-radius: var(--radius-sm);
		font-size: var(--fs-md);
		line-height: 20px;
		color: var(--text-dim);
		transition:
			background-color var(--motion-feedback) var(--ease-std),
			color var(--motion-feedback) var(--ease-std);
	}
	@media (hover: hover) {
		.navbtn:global([data-hovered]) {
			background: var(--bg-hover);
			color: var(--text);
		}
	}
	.navbtn:is(:active, :global([data-touch-press])) {
		background: var(--bg-press);
		color: var(--text);
	}
	.navbtn.on {
		background: var(--bg-active);
		color: var(--text);
	}
	.navbtn.work {
		height: 40px;
		margin-bottom: 4px;
	}
	.sico {
		position: relative;
		display: inline-flex;
	}
	:global(:where(.side) .grp .item.nested .open) {
		padding-left: 5px; /* chevron ends at x 55; the 16px lead starts at 60, centred at 68 */
	}
	:global(:where(.side) .grp .item.member .open) {
		padding-left: 39px; /* peer sessions share the tab column; their elbow uses the fold column */
		min-height: 32px;
	}
	:global(:where(.side) .grp .item.member .title) {
		color: var(--text-dim);
	}
	:global(:where(.side) .grp .item.member.active .title) {
		color: var(--text);
	}
	@container sidebar-list (width < 188px) {
		.list :global(.srvhead .sicon.online) { display: none; }
	}
	/* the row in the air: it keeps its place, faded (dropping it on itself does nothing) */
	:global(:where(.side) .item.carried),
	:global(:where(.side) .grp:has(> .item.carried) .members .item) {
		opacity: 0.45;
	}
	/* touch: tab rows are 40px too. Last in the sheet, so it wins over the 32px base rules above it with the same specificity. */
	@media (pointer: coarse) {
		:global(:where(.side) .open:not(.acc):not(.chev)),
		:global(:where(.side) .grp .item.member .open) {
			min-height: 40px;
		}
		.navbtn {
			height: 40px;
		}
		.navbtn.work {
			height: 44px;
		}
	}

	.tree { padding-bottom: 16px; }
	.scroll-anchor { display: none; }
	/* Classic scrollbars reserve an unpaintable strip beside every sticky header. Overlay the
	   thumb in the action gutter, just inside the sidebar resize grip. Touch keeps its OS bar. */
	@media (hover: hover) and (pointer: fine) and (forced-colors: none) {
		.list { scrollbar-width: none; }
		.list::-webkit-scrollbar { display: none; }
		.scroll-anchor {
			display: block;
			position: sticky;
			top: 0;
			height: 0;
			z-index: 6;
		}
		.scroll-track {
			position: absolute;
			right: 4px;
			width: 10px;
			user-select: none;
		}
		.scroll-thumb {
			position: absolute;
			inset-inline: 2px;
			border-radius: var(--radius-sm);
		}
		.list:is(:hover, :focus-within) .scroll-thumb { background: var(--border-strong); }
		.scroll-track:is(:hover, :active) .scroll-thumb { background: var(--text-faint); }
	}
</style>
