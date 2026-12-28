/**
 * Projects in the sidebar: the folders of one git repository (its main checkout, its worktrees and folders inside them)
 * listed together under one header. sidebarTree also keeps single checkouts and groups non-repository siblings
 * by parent after the server resolves their repository status (POST /fs/repos).
 */
import { dirSessions, tabPanes, type DirBlock } from "./nav";
import { tilde } from "./format";
import { leafName, shortName } from "./sidebar-model";
import { cleanManualProjects, isManualRoot, manualRoot, type ManualProject, type ProjectOverrides } from "@shared/sidebar-projects";

export * from "@shared/sidebar-projects";
export { projectKey } from "./sidebar-model";

export interface RepoInfo {
	/** The repository's main working tree: one value for the main checkout and every worktree of it */
	root: string;
	/** The working tree this folder is in (the main checkout or a worktree) */
	top: string;
	/** The checked-out branch; null when HEAD is detached */
	branch: string | null;
	/** True for the repository's main checkout (including standalone submodules); false for linked worktrees */
	main?: boolean;
	/** True when `root` is a bare git repository with no main working tree */
	bare?: boolean;
}

/** Folder path -> its repository (null: not in one). A folder not looked up yet is missing. */
export type RepoMap = Readonly<Record<string, RepoInfo | null | undefined>>;

/** One entry of a server's list: a plain folder, or a project holding folders together. */
export type SidebarBlock = { kind: "dir"; dir: DirBlock } | { kind: "project"; root: string; dirs: DirBlock[]; manual?: boolean; parent?: boolean };

/** True when `path` is the repository's main checkout (matches `projectBlocks` leading-folder pinning, including symlinked checkouts). */
export function isMainCheckout(path: string, root: string, repos: RepoMap): boolean {
	const r = repos[path];
	return r?.main !== undefined ? r.main && path === r.top : path === root;
}

/** True when `info` belongs to the repository's main checkout (its root or a subfolder inside it), not a linked worktree. */
export function isMainRepoFolder(info: RepoInfo | null | undefined): boolean {
	if (!info) return false;
	return info.main !== undefined ? info.main : info.top === info.root;
}

/**
 * Fallback while `/fs/repos` has not answered for a newly moved worktree yet: if a session inside `d` moved here via
 * `workdir move` (`activeDir === d.path`), return its home folder's repository root when known.
 */
export function homeRepoRootOfDir(d: DirBlock, repos: RepoMap): string | null {
	for (const s of dirSessions(d)) {
		if (typeof s.activeDir !== "string" || s.activeDir !== d.path || typeof s.cwd !== "string" || !s.cwd) continue;
		const root = repos[s.cwd]?.root;
		if (root) return root;
	}
	return null;
}

/** Return to the last live pane in a project. A regrouped tab can move to another folder, and
 * the same pane id on a different server is never a match. Do not reorder the folders themselves. */
export function projectLanding(dirs: readonly DirBlock[], server: string, recent: readonly { server: string; id: string }[]) {
	const byPane = new Map<string, DirBlock>();
	for (const d of dirs) for (const tab of d.tabs) for (const id of tabPanes(tab)) byPane.set(id, d);
	for (const visit of recent) {
		if (visit.server !== server) continue;
		const dir = byPane.get(visit.id);
		if (dir) return { dir, pane: visit.id };
	}
	const first = dirs.find(d => d.tabs.length);
	return first ? { dir: first, pane: undefined } : null;
}

/** A symlinked main checkout keeps the path the user sees (its first folder) rather than the canonical root. */
export function gitDisplayRoot(root: string, dirs: readonly DirBlock[], repos: RepoMap): string {
	const first = dirs[0];
	const info = first ? repos[first.path] : null;
	return first && info?.main && first.path === info.top ? first.path : root;
}

/**
 * Where a project's "new chat / terminal" starts: a hand-made project's explicit `manualWorkdir` if set, else its first
 * explicit folder; a git project's visible main checkout, else (bare repository) the first folder's working tree, else
 * the repository root.
 */
export function projectHomeDir(o: {
	root: string;
	dirs: readonly DirBlock[];
	repos: RepoMap;
	manualDirs: readonly string[];
	parent?: boolean;
	manualWorkdir?: string;
	serverRoot?: string;
}): string {
	const { root, dirs, repos } = o;
	if (o.parent && dirs[0]) return dirs[0].path;
	if (isManualRoot(root)) {
		const explicit = o.manualWorkdir?.trim();
		if (explicit) return explicit;
		return dirs.find((d) => o.manualDirs.includes(d.path))?.path ?? o.manualDirs[0] ?? dirs[0]?.path ?? o.serverRoot ?? ".";
	}
	const display = gitDisplayRoot(root, dirs, repos);
	const main = dirs.find((d) => isMainCheckout(d.path, root, repos))?.path;
	if (main) return main;
	const hasMeta = dirs.some((d) => repos[d.path]?.bare !== undefined || repos[d.path]?.main !== undefined);
	const bare = dirs.some((d) => repos[d.path]?.bare) || (!hasMeta && (display.endsWith(".git") || display.endsWith("/.bare")));
	return bare && dirs[0] ? (repos[dirs[0].path]?.top ?? dirs[0].path) : display;
}

/**
 * Fallback while `/fs/repos` has not answered for a newly moved worktree yet: if a session inside `d` moved here via
 * `workdir move` (`activeDir === d.path`), inherit its home folder's hand-made project so the worktree never flashes
 * outside the project before repo metadata arrives.
 */
function homeManualOfDir(
	d: DirBlock,
	manualOf: ReadonlyMap<string, ManualProject>,
	ownerOfRepo: (repoRoot: string) => ManualProject | null,
	repos: RepoMap,
): { project: ManualProject; anchor: string } | null {
	for (const s of dirSessions(d)) {
		if (typeof s.activeDir !== "string" || s.activeDir !== d.path || typeof s.cwd !== "string" || !s.cwd) continue;
		const cwdInfo = repos[s.cwd];
		if (cwdInfo) {
			const owned = ownerOfRepo(cwdInfo.root);
			if (owned) return { project: owned, anchor: s.cwd };
			continue;
		}
		if (cwdInfo === undefined) {
			const direct = manualOf.get(s.cwd);
			if (direct) return { project: direct, anchor: s.cwd };
		}
	}
	return null;
}

function manualOwners(repos: RepoMap, over: ProjectOverrides) {
	const cleaned = cleanManualProjects(over.projects ?? []);
	const manualOf = new Map<string, ManualProject>();
	const manualByRepoRoot = new Map<string, ManualProject | null>();
	for (const p of cleaned) {
		for (const d of p.dirs) {
			if (!manualOf.has(d)) manualOf.set(d, p);
			const info = repos[d];
			if (info && isMainRepoFolder(info)) {
				const prev = manualByRepoRoot.get(info.root);
				if (prev === undefined) manualByRepoRoot.set(info.root, p);
				else if (prev && prev.id !== p.id) manualByRepoRoot.set(info.root, null);
			}
		}
	}
	const ownerOfRepo = (repoRoot: string): ManualProject | null => {
		const known = manualByRepoRoot.has(repoRoot) ? manualByRepoRoot.get(repoRoot)! : undefined;
		// When `repos[repoRoot]` itself has not loaded yet (never when confirmed `null`), an explicit path matching
		// `repoRoot` also counts as a main-checkout candidate — and contests ownership if another project holds a subfolder.
		const unfetchedRoot = !(repoRoot in repos) ? (manualOf.get(repoRoot) ?? null) : null;
		if (known === null) return null;
		if (known && unfetchedRoot && known.id !== unfetchedRoot.id) return null;
		return known ?? unfetchedRoot;
	};
	return { manualOf, ownerOfRepo };
}

/** A returning worktree can have a stale saved slot. When it replaces its home row,
 * borrow the home slot without changing saved order or explicit project membership. */
export function worktreePlacement(repos: RepoMap, over: ProjectOverrides, pinned: readonly string[] = []) {
	const detached = new Set(over.ungrouped);
	const { manualOf, ownerOfRepo } = manualOwners(repos, over);
	const fixed = new Set([...pinned, ...detached, ...manualOf.keys()]);
	return (home: string, path: string) => {
		if (fixed.has(path) || detached.has(home)) return false;
		const from = repos[home];
		const to = repos[path];
		if (from === null || to === null || (from && to && from.root !== to.root)) return false;
		// A manually placed checkout may belong to a different block than its repository.
		// Don't let a sibling borrow that project's rank and undo a header drag on redraw.
		const project = manualOf.get(home);
		const root = from?.root ?? to?.root;
		return !project || !root || ownerOfRepo(root)?.id === project.id;
	};
}

/**
 * Group `dirs` (already in sidebar order) into projects, in this order of precedence:
 *  1. a project the user made (`over.projects`, at least two stored folders): its explicit folders plus any linked
 *     worktree of a repository whose main checkout belongs to that project (unless explicitly placed elsewhere or in
 *     `over.ungrouped`). Placing only a linked worktree in a manual project never hijacks the main checkout or sibling
 *     worktrees. A hand-made project keeps its header even when only one of its folders is currently visible.
 *  2. the git repository of the folder, unless the user took the folder out (`over.ungrouped`); the main checkout leads.
 *     A lone moved worktree keeps the repository header so the home name is still visible.
 *  3. otherwise the folder alone.
 * A project takes the place of its first folder.
 */
export function projectBlocks(dirs: readonly DirBlock[], repos: RepoMap, over: ProjectOverrides = {}): SidebarBlock[] {
	const { manualOf, ownerOfRepo } = manualOwners(repos, over);
	const out = new Set(over.ungrouped ?? []);
	const resolvedManual = new Map<string, { project: ManualProject; anchor: string | null } | null>();
	const manualFor = (d: DirBlock): { project: ManualProject; anchor: string | null } | null => {
		if (resolvedManual.has(d.path)) return resolvedManual.get(d.path)!;
		const direct = manualOf.get(d.path);
		if (direct) {
			const hit = { project: direct, anchor: d.path };
			resolvedManual.set(d.path, hit);
			return hit;
		}
		if (out.has(d.path)) {
			resolvedManual.set(d.path, null);
			return null;
		}
		const info = repos[d.path];
		if (info) {
			const inherited = ownerOfRepo(info.root);
			const hit = inherited ? { project: inherited, anchor: null } : null;
			resolvedManual.set(d.path, hit);
			return hit;
		}
		if (info === undefined) {
			const hit = homeManualOfDir(d, manualOf, ownerOfRepo, repos);
			resolvedManual.set(d.path, hit);
			return hit;
		}
		resolvedManual.set(d.path, null);
		return null;
	};
	const gitRoot = (d: DirBlock) => {
		if (manualFor(d) || out.has(d.path)) return null;
		const info = repos[d.path];
		if (info) return info.root;
		if (info === undefined) return homeRepoRootOfDir(d, repos);
		return null;
	};
	const byRoot = new Map<string, DirBlock[]>();
	for (const d of dirs) {
		const m = manualFor(d)?.project ?? null;
		const root = m ? manualRoot(m.id) : gitRoot(d);
		if (!root) continue;
		const members = byRoot.get(root);
		if (members) members.push(d);
		else byRoot.set(root, [d]);
	}
	const blocks: SidebarBlock[] = [];
	const placed = new Set<string>();
	for (const d of dirs) {
		const m = manualFor(d)?.project ?? null;
		const root = m ? manualRoot(m.id) : gitRoot(d);
		const members = root ? byRoot.get(root)! : null;
		if (!root || !members || (!m && members.length < 2 && !dirSessions(d).some((s) => s.activeDir === d.path && s.cwd !== d.path))) {
			blocks.push({ kind: "dir", dir: d });
			continue;
		}
		if (placed.has(root)) continue;
		placed.add(root);
		if (m) {
			const anchorForRoot = (rootPath: string) => {
				// Anchor inherited worktrees to the repository's main checkout folder in `m.dirs` so moving a single
				// linked worktree earlier in `m.dirs` never drags unrelated sibling worktrees ahead of the main checkout.
				const mainIdx = m.dirs.findIndex((p) => p === rootPath || (repos[p]?.root === rootPath && isMainRepoFolder(repos[p])));
				if (mainIdx >= 0) return mainIdx;
				return m.dirs.findIndex((p) => repos[p]?.root === rootPath);
			};
			const sortKey = (x: DirBlock, orig: number): [number, number, number] => {
				const direct = m.dirs.indexOf(x.path);
				if (direct >= 0) return [direct, 0, orig];
				const repoRoot = repos[x.path]?.root ?? homeRepoRootOfDir(x, repos);
				let anchorIdx = repoRoot ? anchorForRoot(repoRoot) : -1;
				if (anchorIdx < 0) {
					const homeAnchor = resolvedManual.get(x.path)?.anchor ?? null;
					if (homeAnchor) {
						const homeRoot = repos[homeAnchor]?.root ?? null;
						anchorIdx = homeRoot ? anchorForRoot(homeRoot) : m.dirs.indexOf(homeAnchor);
						if (anchorIdx < 0) anchorIdx = m.dirs.indexOf(homeAnchor);
					}
				}
				return [anchorIdx >= 0 ? anchorIdx : m.dirs.length, 1, orig];
			};
			const keyed = members.map((x, orig) => ({ x, k: sortKey(x, orig) }));
			keyed.sort((a, b) => a.k[0] - b.k[0] || a.k[1] - b.k[1] || a.k[2] - b.k[2]);
			blocks.push({ kind: "project", root, dirs: keyed.map((e) => e.x), manual: true });
		} else {
			const isMain = (x: DirBlock) => isMainCheckout(x.path, root, repos);
			const main = members.filter(isMain);
			blocks.push({ kind: "project", root, dirs: [...main, ...members.filter((x) => !isMain(x))] });
		}
	}
	return blocks;
}

/** Keep automatic headers out of saved manual membership. A pending repo lookup, an explicit
 * opt-out or a path without a real parent stays standalone. Git owns its root on collisions. */
export function sidebarTree(dirs: readonly DirBlock[], repos: RepoMap, over: ProjectOverrides = {}): SidebarBlock[] {
	const blocks = projectBlocks(dirs, repos, over);
	const separate = new Set(over.ungrouped);
	const roots = new Set(blocks.flatMap((b) => b.kind === "project" ? [b.root] : repos[b.dir.path]?.root ?? []));
	const parents = new Map<string, DirBlock[]>();
	const tree: SidebarBlock[] = [];
	for (const b of blocks) {
		if (b.kind === "project" || separate.has(b.dir.path)) {
			tree.push(b);
			continue;
		}
		const { path } = b.dir;
		const repo = repos[path];
		if (repo) {
			tree.push({ kind: "project", root: repo.root, dirs: [b.dir] });
			continue;
		}
		const parent = repo === null && /^(?:[A-Za-z]:[\\/]|\/|\\\\)/.test(path)
			? path.replace(/[\\/]+$/, "").replace(/[\\/]+[^\\/]+$/, "") : "";
		if (!parent || /^[A-Za-z]:$/.test(parent) || roots.has(parent)) {
			tree.push(b);
			continue;
		}
		const members = parents.get(parent);
		if (members) members.push(b.dir);
		else {
			const siblings = [b.dir];
			parents.set(parent, siblings);
			tree.push({ kind: "project", root: parent, parent: true, dirs: siblings });
		}
	}
	return tree;
}

/** Where a block stands in the saved order: the earliest place of its folders (a borrowed home's for a moved worktree). */
function slotOf(dirs: readonly DirBlock[], rank: ReadonlyMap<string, number>): number {
	return Math.min(...dirs.map((d) => rank.get(d.orderHome ?? d.path) ?? Number.POSITIVE_INFINITY));
}

const ranksOf = (order: readonly string[]): Map<string, number> => {
	const rank = new Map<string, number>();
	order.forEach((p, i) => { if (!rank.has(p)) rank.set(p, i); });
	return rank;
};

/**
 * A hand-made project stays listed until the user undoes it, even with no folder to show: add the missing ones to
 * `blocks` as empty projects. Each stands where it was last seen (its own root in `order`, see `placeProjects`), else at
 * the earliest place of its stored folders, else at the end.
 */
export function withEmptyProjects(blocks: readonly SidebarBlock[], projects: readonly ManualProject[], order: readonly string[] = []): SidebarBlock[] {
	const out = [...blocks];
	const shown = new Set(blocks.flatMap((b) => (b.kind === "project" ? [b.root] : [])));
	const missing = cleanManualProjects(projects).filter((p) => !shown.has(manualRoot(p.id)));
	if (!missing.length) return out;
	const rank = ranksOf(order);
	const slots = out.map((b) => slotOf(b.kind === "dir" ? [b.dir] : b.dirs, rank));
	for (const p of missing) {
		const root = manualRoot(p.id);
		const slot = rank.get(root) ?? Math.min(...p.dirs.map((d) => rank.get(d) ?? Number.POSITIVE_INFINITY));
		const at = Number.isFinite(slot) ? slots.reduce((k, s, i) => (s < slot ? i + 1 : k), 0) : out.length;
		out.splice(at, 0, { kind: "project", root, dirs: [], manual: true });
		slots.splice(at, 0, slot);
	}
	return out;
}

/**
 * Keep each listed hand-made project's root right before its first folder in the saved folder order, so the project
 * keeps that place once its last folder is gone. Null when nothing moves.
 */
export function placeProjects(order: readonly string[], blocks: readonly SidebarBlock[]): string[] | null {
	let next: string[] | null = null;
	for (const b of blocks) {
		if (b.kind !== "project" || !b.manual || !b.dirs.length) continue;
		const cur: readonly string[] = next ?? order;
		const first = slotOf(b.dirs, ranksOf(cur));
		if (!Number.isFinite(first)) continue;
		// Other projects' roots may stand between (two projects can borrow one home): do not trade places forever.
		let at = first - 1;
		while (at >= 0 && isManualRoot(cur[at]!) && cur[at] !== b.root) at--;
		if (cur[at] === b.root) continue;
		const anchor = cur[first]!;
		const rest = cur.filter((p) => p !== b.root);
		rest.splice(rest.indexOf(anchor), 0, b.root);
		next = rest;
	}
	return next;
}

/** The folders in the order the sidebar draws them once grouped: what the tab bar and the shortcuts must walk too. */
export const flattenBlocks = (blocks: readonly SidebarBlock[]): DirBlock[] => blocks.flatMap((b) => (b.kind === "dir" ? [b.dir] : b.dirs));

/** `path` below `top`, with `/` between parts ("" when it is `top` itself, or not under it). */
export function subPath(path: string, top: string): string {
	const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
	const p = norm(path);
	const t = norm(top);
	return p.startsWith(`${t}/`) ? p.slice(t.length + 1) : "";
}

/**
 * How a folder inside a project is labelled. A working tree's own folder is named by the branch checked out there (the
 * folder's name when HEAD is detached). A folder below it is named by its path inside the working tree, with the branch
 * after it: several folders of one worktree would otherwise all read as the same branch.
 */
export function branchLabel(path: string, repo: RepoInfo): { name: string; sub: string } {
	const top = repo.top.replace(/\\/g, "/").replace(/\/+$/, "");
	const branch = repo.branch ?? (top.slice(top.lastIndexOf("/") + 1) || top);
	const below = subPath(path, repo.top);
	return below ? { name: below, sub: branch } : { name: branch, sub: "" };
}

/** The icon-only marker before a folder's run of tabs; `title` is its hover tooltip. */
export interface TabLead {
	icon: "fork" | "folder";
	title: string;
}

export interface TabLeadOpts {
	manual: boolean;
	customName?: string | null;
	repo?: RepoInfo | null;
	home?: string;
}

/**
 * The marker before a folder's run of tabs in a project's tab strip: a fork icon for a folder of a git project, a folder
 * icon for a hand-made project's folder (always, even when it sits in a repository). Icon only; the name is the tooltip.
 */
export function tabLead(path: string, opts: TabLeadOpts): TabLead {
	const fallback = shortName(path, opts.home);
	const custom = opts.customName || null;
	if (opts.manual) {
		const full = tilde(path, opts.home);
		return { icon: "folder", title: custom && full && custom !== full ? `${custom} · ${full}` : full || fallback };
	}
	const repo = opts.repo ?? null;
	const br = repo ? branchLabel(path, repo) : null;
	const name = custom ?? (br ? br.name : fallback);
	return { icon: repo ? "fork" : "folder", title: br?.sub ? `${name} (${br.sub})` : name };
}

/**
 * Markers for a multi-folder strip, keyed by the id of each folder's first tab. `sep` is false for the first non-empty
 * folder and true for the rest (a hairline sits between runs, never before the first). Empty folders are skipped; one
 * folder or none gives `{}`.
 */
export function tabLeads(
	dirs: readonly DirBlock[],
	leadOf: (d: DirBlock) => TabLead,
): Record<string, TabLead & { sep: boolean }> {
	const out: Record<string, TabLead & { sep: boolean }> = {};
	if (dirs.length <= 1) return out;
	let seen = false;
	for (const d of dirs) {
		const first = d.tabs[0];
		if (!first) continue;
		out[first.id] = { ...leadOf(d), sep: seen };
		seen = true;
	}
	return out;
}

/** Where a conversation listed under another one works, short: its branch without the `feat/` part, or its folder outside git. The title has it in full. */
export function placeMark(path: string, repo: RepoInfo | null | undefined, home?: string): { icon: "fork" | "folder"; text: string; title: string } {
	const full = tilde(path, home);
	if (!repo?.branch) return { icon: "folder", text: leafName(path, home), title: full };
	const { name, sub } = branchLabel(path, repo);
	const branch = sub || name;
	return { icon: "fork", text: branch.slice(branch.lastIndexOf("/") + 1) || branch, title: `${branch} · ${full}` };
}
