/**
 * Pure hit-resolution and drop-application rules for dragging folders in the sidebar:
 *  - dragging a folder onto the middle of another folder merges them into a new hand-made project
 *  - dragging a folder onto a project header (or onto a folder inside one) joins that project
 *    (promoting a git project into a hand-made one when an unrelated folder joins it)
 *  - dragging to the top/bottom edge reorders folders (within a project without jumping the project block,
 *    across top-level blocks, inserting into a project at a specific slot, or pulling a folder out of its project)
 */
import type { BlockDrop, BlockPlace } from "./drag-marks.svelte";
import { cleanManualProjects, flattenBlocks, isMainCheckout, isMainRepoFolder, isManualRoot, joinProject, leaveProject, manualRoot, newProjectId, sidebarTree, rejoinGit, reorderProjectDir, type ProjectOverrides, type RepoMap, type SidebarBlock } from "./projects";
import { edgeOf } from "./sidebar-model";

export type { BlockDrop, BlockPlace };

export type DirDropHit =
	| { kind: "dir"; path: string }
	| { kind: "project"; root: string; folded: boolean; atBottom?: boolean };

export interface DirResolveOpts {
	blocks: readonly SidebarBlock[];
	repos: RepoMap;
	dragPath: string;
	hit: DirDropHit;
	y: number;
	headerRect: { top: number; bottom: number; height: number };
}

export interface TopBlockGeometry {
	hit: DirDropHit;
	top: number;
	bottom: number;
	headerRect: { top: number; bottom: number; height: number };
}

export interface DirGapResolveOpts {
	blocks: readonly SidebarBlock[];
	repos: RepoMap;
	dragPath: string;
	topBlocks: readonly TopBlockGeometry[];
	y: number;
}

export interface DirDropContext {
	blocks: readonly SidebarBlock[];
	/** Pre-grouping visible folder paths in `dirOrder` sequence (`rawDirs.map(d => d.path)`). */
	dirOrder: readonly string[];
	repos: RepoMap;
	overrides: ProjectOverrides;
	labelOf: (path: string) => string;
	projectNameOf: (root: string) => string;
	newId?: () => string;
}

export interface DirDropResult {
	overrides?: Required<ProjectOverrides>;
	/** Updated visible folder order to persist via `sidebar.setDirOrder`, when order needs to change. */
	dirOrder?: string[];
	/** Project root to unfold so a newly created / promoted project is immediately visible. */
	revealRoot?: string;
	/** Previous git project root when a git project was promoted to a hand-made one, so UI selection can follow. */
	promotedFrom?: string;
}

type ProjectEntry = Extract<SidebarBlock, { kind: "project" }>;

function reorderList(items: readonly string[], id: string, target: string, after: boolean): string[] | null {
	const from = items.indexOf(id);
	if (from < 0 || id === target || !items.includes(target)) return null;
	const list = items.filter((x) => x !== id);
	const to = list.indexOf(target) + (after ? 1 : 0);
	if (to === from) return null;
	list.splice(to, 0, id);
	return list;
}

/** What stands for a project in the order: its visible folders, or its own root while it has none. */
const orderKeys = (p: ProjectEntry): string[] => (p.dirs.length ? p.dirs.map((d) => d.path) : [p.root]);

/** `dirOrder` with the root of each empty project at the place it is drawn, so drops beside it have something to move against. */
function orderWithEmptyProjects(dirOrder: readonly string[], blocks: readonly SidebarBlock[]): readonly string[] {
	if (!blocks.some((b) => b.kind === "project" && !b.dirs.length)) return dirOrder;
	const out = [...dirOrder];
	let next: string | undefined;
	for (const b of [...blocks].reverse()) {
		if (b.kind === "project" && !b.dirs.length) {
			out.splice(next === undefined ? out.length : out.indexOf(next), 0, b.root);
			next = b.root;
		} else {
			next = firstInOrder(out, b.kind === "dir" ? [b.dir.path] : orderKeys(b)) ?? next;
		}
	}
	return out;
}

/** First member of `paths` as ordered in `dirOrder` — this is the slot where `projectBlocks` anchors the project block. */
function firstInOrder(dirOrder: readonly string[], paths: readonly string[]): string | undefined {
	let best: string | undefined;
	let bestIdx = Infinity;
	for (const p of paths) {
		const idx = dirOrder.indexOf(p);
		if (idx >= 0 && idx < bestIdx) {
			bestIdx = idx;
			best = p;
		}
	}
	return best;
}

/** End of the contiguous member run starting at `firstInOrder`: placing a folder after a project keeps contiguous members together without crossing unrelated interleaved folders. */
function afterAnchorInOrder(dirOrder: readonly string[], paths: readonly string[]): string | undefined {
	const first = firstInOrder(dirOrder, paths);
	if (!first) return undefined;
	const memberSet = new Set(paths);
	let end = dirOrder.indexOf(first);
	while (end + 1 < dirOrder.length && memberSet.has(dirOrder[end + 1]!)) end++;
	return dirOrder[end];
}

/**
 * If any of `movingPaths` sits ahead of `anchor` in `dirOrder`, move those ahead-of-anchor paths right after `anchor`
 * so joining a project anchored at `anchor` (or merging onto `anchor`) keeps the project block at `anchor`'s position
 * instead of jumping upward.
 */
function anchorOrderAfter(dirOrder: readonly string[], dragPath: string, anchor: string, extraMoving: readonly string[] = []): string[] | undefined {
	const anchorIdx = dirOrder.indexOf(anchor);
	if (anchorIdx < 0) return undefined;
	const moving = new Set([dragPath, ...extraMoving]);
	moving.delete(anchor);
	const ahead = dirOrder.filter((p, i) => i < anchorIdx && moving.has(p));
	if (!ahead.length) return undefined;
	const aheadSet = new Set(ahead);
	const rest = dirOrder.filter((p) => !aheadSet.has(p));
	const at = rest.indexOf(anchor);
	if (at < 0) return undefined;
	rest.splice(at + 1, 0, ...ahead);
	return rest;
}

/** Visible folders newly placed into `dstRoot` by `overridesAfter`. */
function newlyJoinedPaths(
	ctx: DirDropContext,
	overridesAfter: ProjectOverrides,
	dstRoot: string,
	beforeMembers: readonly string[],
): string[] {
	const before = new Set(beforeMembers);
	const afterBlocks = sidebarTree(flattenBlocks(ctx.blocks), ctx.repos, overridesAfter);
	const dst = afterBlocks.find((b) => b.kind === "project" && b.root === dstRoot);
	if (!dst || dst.kind !== "project") return [];
	return dst.dirs.map((d) => d.path).filter((p) => !before.has(p));
}

/**
 * Reorder `dragPath` relative to `targetPath` strictly within the slots already occupied by `memberPaths` in `dirOrder`,
 * using the visual `memberPaths` order (so moving relative to a pinned main checkout matches what the user sees) without
 * shifting unrelated interleaved folders.
 */
function reorderWithinSlots(
	dirOrder: readonly string[],
	memberPaths: readonly string[],
	dragPath: string,
	targetPath: string,
	after: boolean,
): string[] | undefined {
	const memberSet = new Set(memberPaths);
	const slots: number[] = [];
	for (let i = 0; i < dirOrder.length; i++) {
		if (memberSet.has(dirOrder[i]!)) slots.push(i);
	}
	if (slots.length !== memberPaths.length) return undefined;
	const next = reorderList(memberPaths, dragPath, targetPath, after);
	if (!next) return undefined;
	const out = [...dirOrder];
	for (let k = 0; k < slots.length; k++) out[slots[k]!] = next[k]!;
	return out;
}

function hasPath(blocks: readonly SidebarBlock[], path: string): boolean {
	for (const b of blocks) {
		if (b.kind === "dir") {
			if (b.dir.path === path) return true;
		} else if (b.dirs.some((d) => d.path === path)) {
			return true;
		}
	}
	return false;
}

function projectOfPath(blocks: readonly SidebarBlock[], path: string): ProjectEntry | null {
	const found = blocks.find((b) => b.kind === "project" && b.dirs.some((d) => d.path === path));
	return found?.kind === "project" ? found : null;
}

/** A reorder changes sibling order, never the filesystem hierarchy. A centre drop is
 * still an explicit request to make or join a saved project. */
function parentOf(blocks: readonly SidebarBlock[], path: string) {
	const b = blocks.find(b => b.kind === "dir" && b.dir.path === path);
	return b?.kind === "dir" ? b.ancestors?.at(-1) : undefined;
}

function topBlockIndex(blocks: readonly SidebarBlock[], target: { kind: "dir"; path: string } | { kind: "project"; root: string }): number {
	return blocks.findIndex((b) => (target.kind === "dir" ? b.kind === "dir" && b.dir.path === target.path : b.kind === "project" && b.root === target.root));
}

/** Descendants do not separate siblings in the reorder lane. */
function adjacentBlocks(blocks: readonly SidebarBlock[], from: number, to: number, edge: "before" | "after") {
	if (from < 0 || to < 0) return false;
	const first = blocks[Math.min(from, to)];
	const span = first?.kind === "dir" ? first.descendants?.length ?? 0 : 0;
	return (edge === "before" ? to - from : from - to) === span + 1;
}

function isAdjacentInPlace(fromIdx: number, toIdx: number, edge: "before" | "after"): boolean {
	return fromIdx >= 0 && toIdx >= 0 && (edge === "before" ? toIdx === fromIdx + 1 : toIdx === fromIdx - 1);
}

/** Put closed members immediately after their visible siblings before setDirOrder merges
 * hidden slots. Otherwise reopening a member of either side can undo a header move.
 * Use the same ownership rules as the tree; unknown repos keep their saved slots. */
export function includeClosedMembers(order: string[], sourceId: string, targetId: string, saved: readonly string[], repos: RepoMap, over: ProjectOverrides): string[] {
	const placed = new Set(order);
	const folders = [...new Set([...saved, ...order])].filter((path) => !isManualRoot(path)).map((path) => ({ path, tabs: [] }));
	const after = new Map<string, string[]>();
	const moved = new Set([sourceId, targetId]);
	for (const b of sidebarTree(folders, repos, over)) {
		if (b.kind !== "project" || !moved.has(`project:${b.root}`)) continue;
		const anchor = b.manual && placed.has(b.root) ? b.root : b.dirs.find((d) => placed.has(d.path))?.path;
		if (!anchor) continue;
		const hidden = b.dirs.filter((d) => !placed.has(d.path)).map((d) => d.path);
		if (hidden.length) after.set(anchor, hidden);
	}
	return after.size ? order.flatMap((path) => [path, ...(after.get(path) ?? [])]) : order;
}

/** A project header only moves between top-level blocks, never into another project. */
export function moveProjectBlock(blocks: readonly SidebarBlock[], dirOrder: readonly string[], root: string, drop: BlockDrop, members: readonly string[]): string[] | null {
	if (drop.place === "over") return null;
	const from = topBlockIndex(blocks, { kind: "project", root });
	const source = blocks[from];
	if (source?.kind !== "project") return null;
	const to = blocks.findIndex((b) => drop.id === (b.kind === "dir" ? `dir:${b.dir.path}` : `project:${b.root}`));
	const target = blocks[to];
	if (!target || (target.kind === "dir" && target.ancestors?.length) || from === to || adjacentBlocks(blocks, from, to, drop.place)) return null;

	// Keep the raw order within the group, even when the displayed project sorts its members differently.
	const order = orderWithEmptyProjects(dirOrder, blocks);
	const keys = new Set(orderKeys(source));
	const moving = order.filter((p) => keys.has(p));
	const rest = order.filter((p) => !keys.has(p));
	const targets = target.kind === "dir" ? [target.dir.path] : orderKeys(target);
	const after = drop.place === "after";
	const anchor = after ? afterAnchorInOrder(rest, targets) : firstInOrder(rest, targets);
	if (!moving.length || !anchor) return null;
	// Move the slot and all saved members, not just the visible ones. Otherwise reopening a
	// closed folder at its old slot can pull the entire project back across the drop target.
	const run = source.manual ? new Set([root, ...moving, ...members]) : new Set([...moving, ...members]);
	rest.splice(rest.indexOf(anchor) + Number(after), 0, ...run);
	return rest;
}

/**
 * Decide which drop action (reorder line or merge highlight) applies when dragging `dragPath` over `hit`.
 * Returns `null` when dropping here would be a no-op (same slot, self, or blocked by git main-checkout pinning).
 */
export function resolveDirDrop(opts: DirResolveOpts): BlockDrop | null {
	const { blocks, repos, dragPath, hit, y, headerRect } = opts;
	const srcProj = projectOfPath(blocks, dragPath);

	if (hit.kind === "dir") {
		if (hit.path === dragPath) return null;
		const dstProj = projectOfPath(blocks, hit.path);
		const sameProj = !!srcProj && !!dstProj && srcProj.root === dstProj.root;

		let place: BlockPlace;
		if (y > headerRect.bottom) {
			// Over an expanded folder's tab list: treat as dropping after the folder block, never merge.
			place = "after";
		} else {
			const canMerge = !sameProj;
			const edge = edgeOf(y, headerRect, !canMerge);
			place = edge ?? "over";
		}

		if (place === "over") {
			return sameProj ? null : { id: `dir:${hit.path}`, place: "over" };
		}

		if (!dstProj && parentOf(blocks, dragPath) !== parentOf(blocks, hit.path)) return null;
		if (sameProj && dstProj) {
			if (!dstProj.manual) {
				// Git projects pin the main checkout first: moving it or placing anything before it would snap right back.
				if (isMainCheckout(dragPath, dstProj.root, repos)) return null;
				if (isMainCheckout(hit.path, dstProj.root, repos) && place === "before") return null;
			}
			const paths = dstProj.dirs.map((d) => d.path);
			if (isAdjacentInPlace(paths.indexOf(dragPath), paths.indexOf(hit.path), place)) return null;
			return { id: `dir:${hit.path}`, place };
		}

		if (!srcProj && !dstProj) {
			const fromIdx = topBlockIndex(blocks, { kind: "dir", path: dragPath });
			const toIdx = topBlockIndex(blocks, { kind: "dir", path: hit.path });
			if (adjacentBlocks(blocks, fromIdx, toIdx, place)) return null;
			return { id: `dir:${hit.path}`, place };
		}

		if (dstProj && !dstProj.manual && repos[dragPath]?.root === dstProj.root) {
			// Rejoining the same repository keeps it a git project where the main checkout stays first:
			// never show an impossible insertion line before main, or for main itself below worktrees.
			if (isMainCheckout(dragPath, dstProj.root, repos)) return null;
			if (isMainCheckout(hit.path, dstProj.root, repos) && place === "before") return null;
		}

		return { id: `dir:${hit.path}`, place };
	}

	// hit.kind === "project"
	const dstProj = blocks.find((b): b is ProjectEntry => b.kind === "project" && b.root === hit.root) ?? null;
	if (!dstProj) return null;
	const sameProj = srcProj?.root === dstProj.root;

	if (parentOf(blocks, dragPath) && (y > headerRect.bottom || edgeOf(y, headerRect, false))) return null;
	if (y > headerRect.bottom) {
		// Below an expanded project's child list (its bottom escape padding or a top-level gap below it):
		// place the carried folder at top level right after the project (pulling a member out if needed).
		if (!hit.atBottom) return null;
		if (!srcProj) {
			const fromIdx = topBlockIndex(blocks, { kind: "dir", path: dragPath });
			const toIdx = topBlockIndex(blocks, { kind: "project", root: hit.root });
			if (adjacentBlocks(blocks, fromIdx, toIdx, "after")) return null;
		}
		return { id: `project:${hit.root}`, place: "after" };
	}

	if (sameProj) {
		// Dragging a project's own folder onto the top half of its header pulls it out right above the project.
		return y < headerRect.top + headerRect.height / 2 ? { id: `project:${hit.root}`, place: "before" } : null;
	}

	const edge = edgeOf(y, headerRect, false);
	if (edge === null) return { id: `project:${hit.root}`, place: "over" };

	if (edge === "after" && !hit.folded) {
		// On an expanded project header, the bottom edge sits right above its first folder — treat it as joining the project
		// rather than drawing a line far away at the bottom of all child folders.
		return { id: `project:${hit.root}`, place: "over" };
	}

	if (!srcProj) {
		const fromIdx = topBlockIndex(blocks, { kind: "dir", path: dragPath });
		const toIdx = topBlockIndex(blocks, { kind: "project", root: hit.root });
		if (adjacentBlocks(blocks, fromIdx, toIdx, edge)) return null;
	}

	return { id: `project:${hit.root}`, place: edge };
}

/**
 * Resolve a folder drop when the pointer sits outside every folder/project block (in an inter-block gap, above the first
 * block, or in the bottom escape strip of the server list). Resolves to a top-level placement between blocks, or `null`
 * when dropping there would be a no-op.
 */
export function resolveGapDrop(opts: DirGapResolveOpts): BlockDrop | null {
	const { blocks, repos, dragPath, topBlocks, y } = opts;
	if (topBlocks.length === 0) return null;

	const beforeTop = (entry: TopBlockGeometry) =>
		resolveDirDrop({
			blocks,
			repos,
			dragPath,
			hit: entry.hit,
			y: entry.headerRect.top,
			headerRect: entry.headerRect,
		});
	const afterTop = (entry: TopBlockGeometry) => {
		// The last visible row may be several levels below the actual insertion slot.
		let hit = entry.hit;
		if (hit.kind === "dir") {
			const path = hit.path;
			const row = blocks.find(b => b.kind === "dir" && b.dir.path === path);
			const ancestors = row?.kind === "dir" ? row.ancestors : undefined;
			const parent = parentOf(blocks, dragPath);
			if (ancestors?.length && ancestors.at(-1) !== parent) {
				const level = parent === undefined ? 0 : ancestors.indexOf(parent) + 1;
				if (parent !== undefined && !level) return null;
				hit = { kind: "dir", path: ancestors[level]! };
			}
		}
		return resolveDirDrop({
			blocks,
			repos,
			dragPath,
			hit: hit.kind === "project" ? { ...hit, atBottom: true } : hit,
			y: entry.bottom + 1,
			headerRect: entry.headerRect,
		});
	};

	const first = topBlocks[0]!;
	if (y <= first.top) return beforeTop(first);

	const last = topBlocks[topBlocks.length - 1]!;
	if (y >= last.bottom) return afterTop(last);

	for (let i = 0; i < topBlocks.length - 1; i++) {
		const above = topBlocks[i]!;
		const below = topBlocks[i + 1]!;
		if (y >= above.bottom && y <= below.top) {
			return afterTop(above) ?? beforeTop(below);
		}
	}
	return null;
}

/**
 * Leave `srcProj` without rejoining a project. Only a deliberate top-level drop
 * also opts out of normal folder ancestry.
 * If it was in a hand-made project and would immediately snap back into any project (either an automatic git project
 * with sibling folders or a hand-made project via repository worktree inheritance), mark it `ungrouped` too so it
 * actually lands outside.
 */
export function leaveToStandalone(
	over: ProjectOverrides,
	dragPath: string,
	srcProj: ProjectEntry,
	blocks: readonly SidebarBlock[],
	repos: RepoMap,
	topLevelDrop = false,
): Required<ProjectOverrides> {
	const next = leaveProject(over, dragPath, !srcProj.manual);
	if (srcProj.manual) {
		const preview = sidebarTree(flattenBlocks(blocks), repos, next);
		const stillInProject = preview.some(b => b.kind === "project" ? b.dirs.some(d => d.path === dragPath) : topLevelDrop && b.dir.path === dragPath && b.ancestors?.length);
		if (stillInProject && !next.ungrouped.includes(dragPath)) {
			return { projects: next.projects, ungrouped: [...next.ungrouped, dragPath] };
		}
	}
	return next;
}

function joinIntoProject(
	ctx: DirDropContext,
	dragPath: string,
	dstProj: ProjectEntry,
	at?: { path: string; after: boolean },
): { overrides: Required<ProjectOverrides>; revealRoot?: string; promotedFrom?: string } | null {
	if (isManualRoot(dstProj.root)) {
		const id = dstProj.root.slice("manual:".length);
		if (!cleanManualProjects(ctx.overrides.projects ?? []).some((p) => p.id === id)) return null;
		return {
			overrides: joinProject(ctx.overrides, dragPath, {
				root: dstProj.root,
				at,
				visibleOrder: at ? dstProj.dirs.map((d) => d.path) : undefined,
			}),
			revealRoot: dstProj.root,
		};
	}
	const dragGitRoot = ctx.repos[dragPath]?.root;
	if (dragGitRoot === dstProj.root) {
		const candidate = joinProject(ctx.overrides, dragPath, { root: dstProj.root, gitRoot: dragGitRoot });
		// Verify that removing `dragPath` from its previous project leaves `dstProj.root` as an automatic git project
		// holding `dragPath` (e.g. not dissolving contested ownership so another manual project swallows the repo).
		const preview = sidebarTree(flattenBlocks(ctx.blocks), ctx.repos, candidate);
		const auto = preview.find((b) => b.kind === "project" && !b.manual && b.root === dstProj.root);
		if (!auto || auto.kind !== "project" || !auto.dirs.some((d) => d.path === dragPath)) return null;
		return { overrides: candidate };
	}
	const id = (ctx.newId ?? newProjectId)();
	const visibleMembers = dstProj.dirs.map((d) => d.path);
	// If a non-bare git project had only linked worktrees open when promoted, include its main checkout path so future
	// worktrees keep inheriting the promoted manual project — ONLY when `dstProj.root` is genuinely unassigned (never
	// pulling in an explicitly ungrouped main checkout, stealing from another manual project, or breaking a bare/legacy repo).
	const hasMain = visibleMembers.some((p) => isMainRepoFolder(ctx.repos[p]) || p === dstProj.root);
	const hasBareMetadata = dstProj.dirs.some((d) => ctx.repos[d.path]?.bare !== undefined || ctx.repos[d.path]?.main !== undefined);
	const isBare =
		dstProj.dirs.some((d) => ctx.repos[d.path]?.bare) ||
		(!hasBareMetadata && (dstProj.root.endsWith(".git") || dstProj.root.endsWith("/.bare")));
	const existingManual = cleanManualProjects(ctx.overrides.projects ?? []);
	const rootIsUngrouped = (ctx.overrides.ungrouped ?? []).includes(dstProj.root);
	const rootInOtherManual = existingManual.some((p) =>
		p.dirs.some((d) => d === dstProj.root || (ctx.repos[d]?.root === dstProj.root && isMainRepoFolder(ctx.repos[d]))),
	);
	const rootConfirmedNull = ctx.repos[dstProj.root] === null;
	const rootVisibleOutside = !visibleMembers.includes(dstProj.root) && hasPath(ctx.blocks, dstProj.root);
	const canIncludeRoot =
		!hasMain && !isBare && !rootIsUngrouped && !rootInOtherManual && !rootConfirmedNull && !rootVisibleOutside;
	const members = canIncludeRoot ? [dstProj.root, ...visibleMembers] : visibleMembers;
	const overrides = joinProject(ctx.overrides, dragPath, {
		root: dstProj.root,
		members,
		name: ctx.projectNameOf(dstProj.root),
		id,
		gitRoot: dragGitRoot,
		at,
	});
	return { overrides, revealRoot: manualRoot(id), promotedFrom: dstProj.root };
}

function orderForProjectJoin(ctx: DirDropContext, dragPath: string, dstProj: ProjectEntry, overridesAfter: ProjectOverrides, dstRootAfter: string): string[] | undefined {
	const isGitRejoin = !dstProj.manual && ctx.repos[dragPath]?.root === dstProj.root;
	if (isGitRejoin) {
		const tail = dstProj.dirs[dstProj.dirs.length - 1]?.path;
		return tail && tail !== dragPath ? (reorderList(ctx.dirOrder, dragPath, tail, true) ?? undefined) : undefined;
	}
	// The first folder of an empty project gives it its place: put it where the project stands.
	if (!dstProj.dirs.length) {
		const order = reorderList(ctx.dirOrder, dragPath, dstProj.root, true) ?? ctx.dirOrder;
		return anchorOrderAfter(order, dragPath, dragPath, newlyJoinedPaths(ctx, overridesAfter, dstRootAfter, [])) ?? [...order];
	}
	const beforeMembers = dstProj.dirs.map((d) => d.path);
	const anchor = firstInOrder(ctx.dirOrder, beforeMembers);
	const added = newlyJoinedPaths(ctx, overridesAfter, dstRootAfter, beforeMembers);
	return anchor && anchor !== dragPath ? anchorOrderAfter(ctx.dirOrder, dragPath, anchor, added) : undefined;
}

/**
 * Compute the state mutations for dropping `dragPath` at `drop`.
 * Returns `null` when the drop is invalid or produces no change.
 */
export function applyDirDrop(given: DirDropContext, dragPath: string, drop: BlockDrop): DirDropResult | null {
	const ctx: DirDropContext = { ...given, dirOrder: orderWithEmptyProjects(given.dirOrder, given.blocks) };
	if (!hasPath(ctx.blocks, dragPath)) return null;
	const srcProj = projectOfPath(ctx.blocks, dragPath);

	if (drop.id.startsWith("project:")) {
		const targetRoot = drop.id.slice("project:".length);
		const dstProj = ctx.blocks.find((b): b is ProjectEntry => b.kind === "project" && b.root === targetRoot) ?? null;
		if (!dstProj) return null;

		if (drop.place === "over") {
			if (srcProj?.root === dstProj.root) return null;
			const joined = joinIntoProject(ctx, dragPath, dstProj);
			if (!joined) return null;
			const { overrides, revealRoot, promotedFrom } = joined;
			const dirOrder = orderForProjectJoin(ctx, dragPath, dstProj, overrides, revealRoot ?? dstProj.root);
			return { overrides, dirOrder, revealRoot, promotedFrom };
		}

		if (parentOf(ctx.blocks, dragPath)) return null;
		const after = drop.place === "after";
		const overrides = srcProj ? leaveToStandalone(ctx.overrides, dragPath, srcProj, ctx.blocks, ctx.repos, true) : undefined;
		const allMembers = orderKeys(dstProj);
		if (srcProj?.root === dstProj.root && dstProj.manual && allMembers.length === 1) {
			// Its last visible folder leaves: the project stays as an empty row on the other side of it.
			const order = ctx.dirOrder.filter((p) => p !== dstProj.root);
			order.splice(order.indexOf(dragPath) + (after ? 0 : 1), 0, dstProj.root);
			return { overrides, dirOrder: order };
		}
		const remaining = allMembers.filter((p) => p !== dragPath);
		// If pulling out the project's earliest member in `dirOrder` while unrelated folders sit between it and the next
		// remaining member, pin that next member right behind `dragPath` first so the project stays in its original slot.
		let baseOrder: readonly string[] = ctx.dirOrder;
		if (srcProj?.root === dstProj.root && remaining.length > 0 && firstInOrder(ctx.dirOrder, allMembers) === dragPath) {
			const nextFirst = firstInOrder(ctx.dirOrder, remaining);
			if (nextFirst && ctx.dirOrder.indexOf(nextFirst) > ctx.dirOrder.indexOf(dragPath) + 1) {
				baseOrder = reorderList(ctx.dirOrder, nextFirst, dragPath, true) ?? ctx.dirOrder;
			}
		}
		const anchor = after ? afterAnchorInOrder(baseOrder, remaining) : firstInOrder(baseOrder, remaining);
		const reordered = anchor ? reorderList(baseOrder, dragPath, anchor, after) : null;
		const dirOrder = reordered ?? (baseOrder !== ctx.dirOrder ? [...baseOrder] : undefined);
		if (!overrides && !dirOrder) return null;
		return { overrides, dirOrder };
	}

	if (!drop.id.startsWith("dir:")) return null;
	const targetPath = drop.id.slice("dir:".length);
	if (!targetPath || targetPath === dragPath || !hasPath(ctx.blocks, targetPath)) return null;

	const dstProj = projectOfPath(ctx.blocks, targetPath);
	const sameProj = !!srcProj && !!dstProj && srcProj.root === dstProj.root;

	if (drop.place === "over") {
		if (sameProj) return null;
		if (dstProj) {
			const joined = joinIntoProject(ctx, dragPath, dstProj);
			if (!joined) return null;
			const { overrides, revealRoot, promotedFrom } = joined;
			const dirOrder = orderForProjectJoin(ctx, dragPath, dstProj, overrides, revealRoot ?? dstProj.root);
			return { overrides, dirOrder, revealRoot, promotedFrom };
		}
		// Reuniting two standalone folders from the same git repository restores their automatic git project ONLY when
		// neither is currently in another project AND clearing `ungrouped` actually produces that automatic git project
		// (e.g. not when another manual project owns the repo's main checkout and would swallow both worktrees).
		const dragGit = !srcProj ? ctx.repos[dragPath]?.root : null;
		const targetGit = !srcProj ? ctx.repos[targetPath]?.root : null;
		if (dragGit && dragGit === targetGit) {
			const candidate = rejoinGit(ctx.overrides, [dragPath, targetPath]);
			const preview = sidebarTree(flattenBlocks(ctx.blocks), ctx.repos, candidate);
			const auto = preview.find((b) => b.kind === "project" && !b.manual && b.root === dragGit);
			if (auto && auto.kind === "project" && auto.dirs.some((d) => d.path === dragPath) && auto.dirs.some((d) => d.path === targetPath)) {
				const dirOrder = anchorOrderAfter(ctx.dirOrder, dragPath, targetPath);
				return { overrides: candidate, dirOrder, revealRoot: dragGit };
			}
		}
		const id = (ctx.newId ?? newProjectId)();
		const overrides = joinProject(ctx.overrides, dragPath, {
			with: targetPath,
			id,
			name: ctx.labelOf(targetPath),
		});
		const joined = overrides.projects.find((p) => p.dirs.includes(targetPath));
		const nextRoot = manualRoot(joined?.id ?? id);
		const added = newlyJoinedPaths(ctx, overrides, nextRoot, [targetPath]);
		const dirOrder = anchorOrderAfter(ctx.dirOrder, dragPath, targetPath, added);
		return {
			overrides,
			dirOrder,
			revealRoot: nextRoot,
		};
	}

	const after = drop.place === "after";

	if (sameProj && dstProj) {
		if (dstProj.manual) {
			// Manual projects take their internal folder order from `overrides.projects[i].dirs`, so leaving `dirOrder`
			// untouched keeps the project block anchored in place relative to surrounding top-level folders.
			const overrides = reorderProjectDir(
				ctx.overrides,
				dstProj.root.slice("manual:".length),
				dragPath,
				targetPath,
				after,
				dstProj.dirs.map((d) => d.path),
			);
			if (!overrides) return null;
			return { overrides };
		}
		if (isMainCheckout(dragPath, dstProj.root, ctx.repos) || (isMainCheckout(targetPath, dstProj.root, ctx.repos) && !after)) return null;
		const dirOrder = reorderWithinSlots(
			ctx.dirOrder,
			dstProj.dirs.map((d) => d.path),
			dragPath,
			targetPath,
			after,
		);
		if (!dirOrder) return null;
		return { dirOrder };
	}

	if (dstProj) {
		const isGitRejoin = !dstProj.manual && ctx.repos[dragPath]?.root === dstProj.root;
		if (isGitRejoin) {
			if (isMainCheckout(dragPath, dstProj.root, ctx.repos)) return null;
			if (isMainCheckout(targetPath, dstProj.root, ctx.repos) && !after) return null;
		}
		const joined = joinIntoProject(ctx, dragPath, dstProj, { path: targetPath, after });
		if (!joined) return null;
		const { overrides, revealRoot, promotedFrom } = joined;
		if (isGitRejoin) {
			// When dropping right after a pinned main checkout whose raw position trails a worktree, place `dragPath`
			// right before the first non-main worktree so the visual result matches the drop line.
			const firstNonMain = after && isMainCheckout(targetPath, dstProj.root, ctx.repos)
				? dstProj.dirs.find((d) => !isMainCheckout(d.path, dstProj.root, ctx.repos))?.path
				: undefined;
			const dirOrder = firstNonMain
				? (reorderList(ctx.dirOrder, dragPath, firstNonMain, false) ?? undefined)
				: (reorderList(ctx.dirOrder, dragPath, targetPath, after) ?? undefined);
			return { overrides, dirOrder, revealRoot };
		}
		const beforeMembers = dstProj.dirs.map((d) => d.path);
		const anchor = firstInOrder(ctx.dirOrder, beforeMembers);
		const added = newlyJoinedPaths(ctx, overrides, revealRoot ?? dstProj.root, beforeMembers);
		const dirOrder = anchor && anchor !== dragPath ? anchorOrderAfter(ctx.dirOrder, dragPath, anchor, added) : undefined;
		return { overrides, dirOrder, revealRoot, promotedFrom };
	}

	if (parentOf(ctx.blocks, dragPath) !== parentOf(ctx.blocks, targetPath)) return null;
	const overrides = srcProj ? leaveToStandalone(ctx.overrides, dragPath, srcProj, ctx.blocks, ctx.repos, true) : undefined;
	const dirOrder = reorderList(ctx.dirOrder, dragPath, targetPath, after) ?? undefined;
	if (!overrides && !dirOrder) return null;
	return { overrides, dirOrder };
}
