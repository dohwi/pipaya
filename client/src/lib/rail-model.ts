import { URGENCY, type Activity } from "./activity";
import { dirPaneCount, tabPanes, type DirBlock } from "./nav";
import { branchLabel, gitDisplayRoot, isManualRoot, projectHomeDir, type RepoMap } from "./projects";
export { gitDisplayRoot, projectHomeDir };
import { leafName, shortName, unreachable, type ServerState } from "./sidebar-model";

/** The collapsed rail's pure decisions (labels, initials, activity, active states), kept out of Rail.svelte so they can be tested. */

/** The first character (a whole code point, so Hangul and emoji survive) of a label in capitals; "?" for a blank one. */
export const railInitial = (source: string): string => [...source.trim()][0]?.toUpperCase() ?? "?";

/** Printed words inside a hyphenated name: letters and digits only, so other scripts and emoji keep one whole letter. */
const ASCII_WORD = /^[A-Za-z0-9]+$/;

/**
 * The tile letters of a git member's branch name: its last path segment (`tmp/dev/workspace/shop-web`), and for ASCII
 * hyphen-separated words the first letter of the first two (`shop-web` -> `SW`, `shop-api` -> `SA`) so sibling worktrees
 * stop sharing one letter. A single word, Hangul or emoji still gives one whole code point; the full name stays the tooltip.
 */
export function compactInitials(source: string): string {
	const segs = source.replace(/\\/g, "/").split("/").filter(Boolean);
	const last = segs[segs.length - 1] ?? "";
	const words = last.split("-").filter(Boolean);
	if (words.length > 1 && words.every((w) => ASCII_WORD.test(w))) return words.slice(0, 2).map(railInitial).join("");
	return railInitial(words[0] ?? last);
}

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

/** A folder inside a project: git members read as their branch (unless renamed) with compact initials, manual ones as a standalone folder does. */
export function memberLabel(path: string, home: string | undefined, o: { git: boolean; repos: RepoMap; customName?: string }): RailLabel {
	const custom = o.customName?.trim();
	if (custom) return label(custom);
	const repo = o.git ? o.repos[path] : null;
	if (repo) {
		const name = branchLabel(path, repo).name;
		return { name, initial: compactInitials(name) };
	}
	return label(leafName(path, home));
}

/** A project's label: a git one by its (custom or short) repository name and folder initial, a manual one by its own name. */
export function projectLabel(o: { root: string; dirs: readonly DirBlock[]; repos: RepoMap; home: string | undefined; customName?: string; manualName?: string; parent?: boolean }): RailLabel {
	if (isManualRoot(o.root)) {
		const name = o.manualName?.trim() || (o.dirs[0] ? leafName(o.dirs[0].path, o.home) : "");
		return label(name);
	}
	const shown = gitDisplayRoot(o.root, o.dirs, o.repos);
	const custom = o.customName?.trim();
	return custom ? label(custom) : label((o.parent ? leafName : shortName)(shown, o.home), leafName(shown, o.home));
}

type States = Readonly<Record<string, Activity>>;

/** The most urgent state among the sessions of these folders. */
export function dirsState(dirs: readonly DirBlock[], state: States): Activity {
	const ids = dirs.flatMap((d) => d.tabs.flatMap((x) => tabPanes(x)));
	return URGENCY.find((a) => ids.some((id) => (state[id] ?? "idle") === a)) ?? "idle";
}

/** The count matches the most urgent colour, just as it does on a folded folder. No marker at rest. */
export const dirsCount = (dirs: readonly DirBlock[], state: States, shown = dirsState(dirs, state)): number =>
	shown === "idle" ? 0 : dirs.reduce((n, d) => n + d.tabs.reduce((k, x) => k + tabPanes(x).filter(id => state[id] === shown).length, 0), 0);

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

/** In the collapsed rail, only the currently focused project expands to show its folders; every other project stays folded. */
export const projectExpandedInRail = (v: RailView, dirs: readonly DirBlock[]): boolean => projectCur(v, dirs);

/** A standalone folder is the open one. */
export const dirActive = (v: RailView, path: string): boolean => !v.graphOpen && v.current && v.activeDirPath === path;

/** A folder inside a project is the open one, unless the project as a whole is shown (then its header is). */
export const memberActive = (v: RailView, path: string, shown: boolean): boolean => dirActive(v, path) && !shown;
