import { URGENCY, type Activity } from "./activity";
import { dirPaneCount, tabPanes, type DirBlock } from "./nav";
import { branchLabel, isMainCheckout, isManualRoot, type RepoMap } from "./projects";
import { leafName, shortName, unreachable, type ServerState } from "./sidebar-model";

/** The collapsed rail's pure decisions (labels, initials, activity, active states), kept out of Rail.svelte so they can be tested. */

/** The first character (a whole code point, so Hangul and emoji survive) of a label in capitals; "?" for a blank one. */
export const railInitial = (source: string): string => [...source.trim()][0]?.toUpperCase() ?? "?";

/** A rail server is listed when it can be read and has at least one block (pinned folders with no tabs count). */
export const railServerVisible = (state: ServerState, blockCount: number): boolean => !unreachable(state) && blockCount > 0;

export interface RailLabel {
	/** the full name (tooltip, accessible name) */
	name: string;
	/** what the tile's letter is taken from */
	initial: string;
}

const label = (name: string, initialSource = name): RailLabel => ({ name, initial: railInitial(initialSource) });

/** A standalone folder: its own name, else its last path segment. */
export function dirLabel(path: string, home: string | undefined, customName?: string): RailLabel {
	const base = customName?.trim() || leafName(path, home);
	return label(base);
}

/** A folder inside a project: git members read as their branch (unless renamed), manual ones as a standalone folder does. */
export function memberLabel(path: string, home: string | undefined, o: { git: boolean; repos: RepoMap; customName?: string }): RailLabel {
	const custom = o.customName?.trim();
	if (custom) return label(custom);
	const repo = o.git ? o.repos[path] : null;
	if (repo) return label(branchLabel(path, repo).name);
	return label(leafName(path, home));
}

/** A symlinked main checkout keeps the path the user sees (its first folder) rather than the canonical root. */
export function gitDisplayRoot(root: string, dirs: readonly DirBlock[], repos: RepoMap): string {
	const first = dirs[0];
	const info = first ? repos[first.path] : null;
	return first && info?.main && first.path === info.top ? first.path : root;
}

/** A project's label: a git one by its (custom or short) repository name and folder initial, a manual one by its own name. */
export function projectLabel(o: { root: string; dirs: readonly DirBlock[]; repos: RepoMap; home: string | undefined; customName?: string; manualName?: string }): RailLabel {
	if (isManualRoot(o.root)) {
		const name = o.manualName?.trim() || (o.dirs[0] ? leafName(o.dirs[0].path, o.home) : "");
		return label(name);
	}
	const shown = gitDisplayRoot(o.root, o.dirs, o.repos);
	const custom = o.customName?.trim();
	return custom ? label(custom) : label(shortName(shown, o.home), leafName(shown, o.home));
}

/**
 * Where a project's "new chat / terminal" starts, as in the sidebar: a hand-made project's first explicit folder; a git
 * one's visible main checkout, else (bare repository) the first folder's working tree, else the repository root.
 */
export function projectHomeDir(o: { root: string; dirs: readonly DirBlock[]; repos: RepoMap; manualDirs: readonly string[]; serverRoot?: string }): string {
	const { root, dirs, repos } = o;
	if (isManualRoot(root)) return dirs.find((d) => o.manualDirs.includes(d.path))?.path ?? o.manualDirs[0] ?? dirs[0]?.path ?? o.serverRoot ?? ".";
	const display = gitDisplayRoot(root, dirs, repos);
	const main = dirs.find((d) => isMainCheckout(d.path, root, repos))?.path;
	if (main) return main;
	const hasMeta = dirs.some((d) => repos[d.path]?.bare !== undefined || repos[d.path]?.main !== undefined);
	const bare = dirs.some((d) => repos[d.path]?.bare) || (!hasMeta && (display.endsWith(".git") || display.endsWith("/.bare")));
	return bare && dirs[0] ? (repos[dirs[0].path]?.top ?? dirs[0].path) : display;
}

type States = Readonly<Record<string, Activity>>;

/** The most urgent state among the sessions of these folders. */
export function dirsState(dirs: readonly DirBlock[], state: States): Activity {
	const ids = dirs.flatMap((d) => d.tabs.flatMap((x) => tabPanes(x)));
	return URGENCY.find((a) => ids.some((id) => (state[id] ?? "idle") === a)) ?? "idle";
}

/** How many panes (each member of a split group counts) have something going on; idle ones are not counted. */
export const dirsCount = (dirs: readonly DirBlock[], state: States): number =>
	dirs.reduce((n, d) => n + d.tabs.reduce((k, x) => k + tabPanes(x).filter((id) => (state[id] ?? "idle") !== "idle").length, 0), 0);

/** All panes of the folders, idle or not (zero: nothing to open). */
export const dirsTotal = (dirs: readonly DirBlock[]): number => dirs.reduce((n, d) => n + dirPaneCount(d), 0);

export interface RailView {
	graphOpen: boolean;
	/** the section's server is the open one */
	current: boolean;
	/** the open tab's folder, else the folder a new chat starts in */
	activeDirPath: string;
	/** the strip lists a project: `tabProject` is this one and more than one folder shows */
	stripCount: number;
	tabProject: { serverId: string; root: string } | null;
}

/** The project's whole tab list is the open place. */
export function projectShown(v: RailView, serverId: string, root: string, dirs: readonly DirBlock[]): boolean {
	return projectCur(v, dirs) && v.tabProject?.serverId === serverId && v.tabProject.root === root && v.stripCount > 1;
}

/** One of the project's folders is the open one. */
export const projectCur = (v: RailView, dirs: readonly DirBlock[]): boolean => !v.graphOpen && v.current && dirs.some((d) => d.path === v.activeDirPath);

/** A standalone folder is the open one. */
export const dirActive = (v: RailView, path: string): boolean => !v.graphOpen && v.current && v.activeDirPath === path;

/** A folder inside a project is the open one, unless the project as a whole is shown (then its header is). */
export const memberActive = (v: RailView, path: string, shown: boolean): boolean => dirActive(v, path) && !shown;
