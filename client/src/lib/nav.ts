import { panesOf, type Layout } from "./layout";
import type { TerminalInfo } from "./terminal";
import type { Group, Session } from "./types";
import { uniqueBy } from "./unique";

/** Something a pane can show: a conversation or a terminal. */
export type Member = Session | TerminalInfo;

/**
 * Virtual directory path for sessions dedicated to scheduled tasks (`Session.scheduled === true`).
 * Starts with a NUL byte so it can never collide with a real filesystem path.
 */
export const SCHEDULED_DIR = "\u0000scheduled";
export const isScheduledDir = (path: string | null | undefined): boolean => path === SCHEDULED_DIR;

/** Effective execution folder. Navigation groups by home (`cwd`), never by this path. */
export const workDir = (m: Member): string => ("activeDir" in m && m.activeDir) || m.cwd;

/**
 * One tab of a working directory: a group (several panes laid out together), a lone conversation, or a lone terminal.
 * A session or terminal in a group is part of that group's tab only.
 */
export type Tab =
	| { kind: "group"; id: string; group: Group; members: Member[] }
	/** `under`: the tab (a conversation, or the split tab it is in) this one is listed under, right after it in the same folder */
	| { kind: "session"; id: string; session: Session; under?: string }
	| { kind: "terminal"; id: string; terminal: TerminalInfo };

export interface DirBlock {
	path: string;
	tabs: Tab[];
}

/** The panes a tab shows, in layout order. */
export const tabPanes = (t: Tab): string[] => (t.kind === "group" ? t.members.map((m) => m.id) : [t.id]);

/** The tab a nested conversation is listed under. Tabs are reordered among those with the same one. */
export const underOf = (tabs: readonly Tab[], id: string): string | undefined => {
	const tab = tabs.find((t) => t.id === id);
	return tab?.kind === "session" ? tab.under : undefined;
};

/** A folder's top-level tabs, each with the conversations listed under it. */
export function tabTree(tabs: readonly Tab[]): { tab: Tab; nested: (Tab & { kind: "session" })[] }[] {
	const out: { tab: Tab; nested: (Tab & { kind: "session" })[] }[] = [];
	for (const tab of tabs) {
		const last = out[out.length - 1];
		if (tab.kind === "session" && tab.under && last?.tab.id === tab.under) last.nested.push(tab);
		else out.push({ tab, nested: [] });
	}
	return out;
}

/** How many panes (conversations and terminals) a directory lists, counting each member of a group. */
export const dirPaneCount = (d: DirBlock): number => d.tabs.reduce((n, t) => n + tabPanes(t).length, 0);

/** The conversations inside a tab list (lone sessions plus session panes inside split groups). */
export function tabSessions(tabs: readonly Tab[]): Session[] {
	const out: Session[] = [];
	for (const tab of tabs) {
		if (tab.kind === "session") {
			if (tab.session) out.push(tab.session);
		} else if (tab.kind === "group") {
			for (const m of tab.members) {
				if ("activeDir" in m) out.push(m);
			}
		}
	}
	return out;
}

/** The conversations listed inside a directory block. */
export const dirSessions = (d: DirBlock): Session[] => tabSessions(d.tabs);

export interface BlockOpts {
	/** search on conversations */
	match?: (s: Session) => boolean;
	/** search on group names: a group that matches keeps all its members */
	matchGroup?: (g: Group) => boolean;
	matchTerminal?: (t: TerminalInfo) => boolean;
	/** directories placed by hand */
	dirOrder?: readonly string[];
	/** tabs (group / session / terminal ids) placed by hand, across all directories */
	tabOrder?: readonly string[];
	/** the folder each group was first listed under (group id -> cwd); kept while one of its panes still belongs there */
	groupDir?: Readonly<Record<string, string>>;
	/** pinned tabs: they come first in their folder, each group in its own hand-set / creation order */
	pinnedTabs?: readonly string[];
	/** pinned directories: listed even with no tab in them (an empty block) */
	keep?: readonly string[];
}

/** The folder a group belongs to: the one most of its panes belong to (ties: the first pane's). */
function dirOf(members: Member[], pinned?: string): string {
	if (pinned && members.some((m) => m.cwd === pinned)) return pinned;
	const n = new Map<string, number>();
	for (const m of members) n.set(m.cwd, (n.get(m.cwd) ?? 0) + 1);
	let best = members[0]!.cwd;
	for (const m of members) if (n.get(m.cwd)! > n.get(best)!) best = m.cwd;
	return best;
}

/** Flatten a parent chain once per sidebar build. A missing parent ends the chain;
 * a cycle has no host. A pinned/grouped conversation is a root even if it has a parent. */
function hostIndex(byId: ReadonlyMap<string, Member>, own: (id: string) => boolean) {
	const memo = new Map<Session, Session | null>();
	return (start: Session) => {
		if (own(start.id)) return null;
		if (memo.has(start)) {
			const host = memo.get(start)!;
			return host === start ? null : host;
		}
		const path: Session[] = [];
		const seen = new Set<string>();
		let root: Session | null = start;
		// A raced list and insert can contain two different rows for the same id.
		// Such a row is not canonical: its cycle detection depends on its own path.
		const canonical = byId.get(start.id) === start;
		while (root && !own(root.id)) {
			if (canonical && memo.has(root)) { root = memo.get(root)!; break; }
			path.push(root);
			seen.add(root.id);
			if (!root.listedUnder) break;
			if (seen.has(root.listedUnder)) { root = null; break; }
			const parent = byId.get(root.listedUnder) as Session | undefined;
			if (!parent) break;
			root = parent;
		}
		if (canonical) for (const row of path) memo.set(row, root);
		return root === start ? null : root;
	};
}

/**
 * The one place that decides how things are laid out: working directories (hand-ordered, else the order they were first opened in), each with its tabs (hand-ordered, the others after them in the order they were made). The sidebar, the tab
 * bar, the folded rail and the previous / next shortcuts all read this, so they can never disagree about the order.
 * Groups without any member left are skipped (the server dissolves them).
 */
export function sidebarDirs(sessions: readonly Session[], groups: readonly Group[], terminals: readonly TerminalInfo[] = [], o: BlockOpts = {}): DirBlock[] {
	const match = o.match ?? (() => true);
	const matchTerminal = o.matchTerminal ?? (() => true);
	const matchGroup = o.matchGroup ?? (() => false);
	const regular = sessions.filter((s) => !s.scheduled);
	const termIds = new Set(terminals.map((t) => t.id));
	const byId = new Map<string, Member>([...regular.map((s) => [s.id, s] as const), ...terminals.map((t) => [t.id, t] as const)]);
	const matches = (m: Member) => (termIds.has(m.id) ? matchTerminal(m as TerminalInfo) : match(m as Session));
	const grouped = new Set<string>();
	const groupTab = new Map<string, string>();
	const all: { cwd: string; tab: Tab; created: number }[] = [];
	for (const g of groups) {
		const members = panesOf(g.layout)
			.map((id) => byId.get(id))
			.filter((m): m is Member => !!m);
		if (!members.length) continue;
		members.forEach((m) => grouped.add(m.id));
		const shown = matchGroup(g) ? members : members.filter(matches);
		if (!shown.length) continue;
		members.forEach((m) => groupTab.set(m.id, g.id));
		all.push({ cwd: dirOf(members, o.groupDir?.[g.id]), tab: { kind: "group", id: g.id, group: g, members: shown }, created: g.createdAt ?? 0 });
	}
	const pinnedTabs = new Set(o.pinnedTabs ?? []);
	const lone = regular.filter((s) => !grouped.has(s.id) && match(s));
	const loneIds = new Set(lone.map((s) => s.id));
	const under = new Map<string, string>();
	const hostOf = hostIndex(byId, (id) => pinnedTabs.has(id) || grouped.has(id));
	for (const s of lone) {
		const host = s.listedUnder ? hostOf(s) : null;
		const tab = host && (groupTab.get(host.id) ?? (loneIds.has(host.id) ? host.id : undefined));
		if (tab) under.set(s.id, tab);
	}
	for (const s of lone) {
		const on = under.get(s.id);
		all.push({ cwd: s.cwd, tab: { kind: "session", id: s.id, session: s, ...(on ? { under: on } : {}) }, created: s.createdAt ?? 0 });
	}
	for (const t of terminals) {
		if (grouped.has(t.id) || !matchTerminal(t)) continue;
		all.push({ cwd: t.cwd, tab: { kind: "terminal", id: t.id, terminal: t }, created: t.createdAt ?? 0 });
	}
	// ranks looked up from a map: `indexOf` inside the sort comparator made the order O(n^2 log n) in the tab count
	const tabRank = new Map<string, number>();
	(o.tabOrder ?? []).forEach((id, i) => { if (!tabRank.has(id)) tabRank.set(id, i); });
	const trank = (id: string) => tabRank.get(id) ?? Number.MAX_SAFE_INTEGER;
	// placed tabs keep their place; new ones go after them, oldest first (a new tab lands at the end, like an editor's)
	// pinned tabs lead their folder; within each part the rule above applies
	const pin = (id: string) => (pinnedTabs.has(id) ? 0 : 1);
	all.sort((a, b) => pin(a.tab.id) - pin(b.tab.id) || trank(a.tab.id) - trank(b.tab.id) || a.created - b.created);
	const by = new Map<string, { tabs: Tab[]; first: number }>();
	// A session listed twice (a list read while an event added it too) gets one tab: every row is keyed by the tab id.
	const listed = uniqueBy(all, (y) => y.tab.id);
	const nested = new Map<string, Tab[]>();
	for (const { tab } of listed) {
		const on = under.get(tab.id);
		if (!on) continue;
		const children = nested.get(on);
		if (children) children.push(tab);
		else nested.set(on, [tab]);
	}
	for (const x of listed) {
		if (under.has(x.tab.id)) continue;
		const tabs = [x.tab, ...(nested.get(x.tab.id) ?? [])];
		const d = by.get(x.cwd);
		if (d) (d.tabs.push(...tabs), (d.first = Math.min(d.first, x.created)));
		else by.set(x.cwd, { tabs, first: x.created });
	}
	// a pinned folder with nothing open (or nothing matching) still gets its block; a new one sorts after the others until placed
	for (const p of o.keep ?? []) if (!by.has(p)) by.set(p, { tabs: [], first: Number.MAX_SAFE_INTEGER });
	const dirRank = new Map<string, number>();
	(o.dirOrder ?? []).forEach((p, i) => { if (!dirRank.has(p)) dirRank.set(p, i); });
	const rank = (path: string) => dirRank.get(path) ?? Number.POSITIVE_INFINITY;
	return [...by.entries()]
		.sort(([a, x], [b, y]) => rank(a) - rank(b) || x.first - y.first)
		.map(([path, { tabs }]) => ({ path, tabs }));
}

/** Follow actual nested rows, not fork ancestry or the flattened host (which may represent multiple split panes).
 * Use unfiltered sidebarDirs so folded/filtered rows count, but separately placed and pinned tabs stay open. */
export function nestedCloseIds(dirs: readonly DirBlock[], id: string): string[] {
	const parents = new Map<string, string>();
	for (const dir of dirs) for (const tab of dir.tabs) {
		if (tab.kind === "session" && tab.under && tab.session.listedUnder) parents.set(tab.id, tab.session.listedUnder);
	}
	const depth = new Map<string, number>();
	for (const child of parents.keys()) {
		const seen = new Set([child]);
		for (let at = parents.get(child); at && !seen.has(at); at = parents.get(at)) {
			if (at === id) {
				depth.set(child, seen.size);
				break;
			}
			seen.add(at);
		}
	}
	// Keep siblings in sidebar order, but close descendants before their host disappears.
	return [...depth.keys()].sort((a, b) => depth.get(b)! - depth.get(a)!);
}

/**
 * Sessions dedicated to scheduled tasks (`Session.scheduled === true`), ordered the same way tabs in a folder are:
 * pinned first, then hand-set `tabOrder`, then creation order. Returns null when none exist (or match).
 */
export function scheduledDir(
	sessions: readonly Session[],
	o: Pick<BlockOpts, "match" | "tabOrder" | "pinnedTabs"> = {},
): DirBlock | null {
	const match = o.match ?? (() => true);
	const list = uniqueBy(sessions.filter((s) => Boolean(s.scheduled) && match(s)), (s) => s.id);
	if (!list.length) return null;
	const tabRank = new Map<string, number>();
	(o.tabOrder ?? []).forEach((id, i) => { if (!tabRank.has(id)) tabRank.set(id, i); });
	const trank = (id: string) => tabRank.get(id) ?? Number.MAX_SAFE_INTEGER;
	const pinnedTabs = new Set(o.pinnedTabs ?? []);
	const pin = (id: string) => (pinnedTabs.has(id) ? 0 : 1);
	list.sort((a, b) => pin(a.id) - pin(b.id) || trank(a.id) - trank(b.id) || (a.createdAt ?? 0) - (b.createdAt ?? 0));
	return { path: SCHEDULED_DIR, tabs: list.map((session) => ({ kind: "session", id: session.id, session })) };
}

/** The tab showing pane `id` (a session or terminal id, or a group id), if any. */
export function tabOf(dirs: readonly DirBlock[], id: string | null | undefined): { dir: DirBlock; tab: Tab } | null {
	if (!id) return null;
	for (const dir of dirs) for (const tab of dir.tabs) if (tab.id === id || tabPanes(tab).includes(id)) return { dir, tab };
	return null;
}

/** Session and terminal ids in the order the sidebar lists them (including dedicated scheduled sessions last). "Go to a chat that needs a look" breaks ties with it. */
export function sessionOrder(sessions: readonly Session[], groups: readonly Group[], dirOrder: readonly string[] = [], tabOrder: readonly string[] = [], terminals: readonly TerminalInfo[] = [], pinnedTabs: readonly string[] = []): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	const dirs = sidebarDirs(sessions, groups, terminals, { dirOrder, tabOrder, pinnedTabs });
	const sched = scheduledDir(sessions, { tabOrder, pinnedTabs });
	for (const d of sched ? [...dirs, sched] : dirs)
		for (const t of d.tabs) for (const id of tabPanes(t)) if (!seen.has(id)) (seen.add(id), out.push(id));
	return out;
}

/**
 * The conversation that most needs the user, skipping the open one: one waiting for an answer first, then one that
 * failed, then one that finished unseen; ties go to sidebar order. Opening a session clears its mark, so pressing
 * again walks on to the next one.
 */
export function needsLook(
	order: readonly string[],
	marks: { awaiting: Record<string, number>; failed: Record<string, boolean>; unread: Record<string, boolean> },
	current: string | null,
): string | null {
	const rest = order.filter((id) => id !== current);
	return (
		rest.find((id) => (marks.awaiting[id] ?? 0) > 0) ??
		rest.find((id) => marks.failed[id]) ??
		rest.find((id) => marks.unread[id]) ??
		null
	);
}

/** The entry `step` places after `current` (wrapping). From nowhere (a new chat): forward starts at the first, back at the last. */
export function stepFrom(order: readonly string[], current: string | null, step: 1 | -1): string | null {
	if (!order.length) return null;
	const i = current ? order.indexOf(current) : -1;
	if (i < 0) return step === 1 ? order[0]! : order[order.length - 1]!;
	return order[(i + step + order.length) % order.length]!;
}


/** Focus and swap follow the same wrapping layout order, skipping unavailable panes. */
export function adjacentPane(layout: Layout, current: string, step: 1 | -1, shows: (id: string) => boolean): string | null {
	const ids = panesOf(layout).filter(shows);
	return ids.length > 1 && ids.includes(current) ? stepFrom(ids, current, step) : null;
}
