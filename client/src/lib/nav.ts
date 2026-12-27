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

/**
 * The folder a conversation or terminal is listed under: where it works now. A conversation whose agent moved into
 * another git worktree of its repository goes by that worktree (`Session.activeDir`), not the folder it was made in.
 */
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
	/** Hidden home to move with this row on an explicit drag. */
	orderHome?: string;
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
	/** Whether an automatic worktree may borrow its home rank, even on a repeat visit. */
	mayFollowHome?: (home: string, path: string) => boolean;
	/** tabs (group / session / terminal ids) placed by hand, across all directories */
	tabOrder?: readonly string[];
	/** the folder each group was first listed under (group id -> cwd); kept while one of its panes still works there */
	groupDir?: Readonly<Record<string, string>>;
	/** pinned tabs: they come first in their folder, each group in its own hand-set / creation order */
	pinnedTabs?: readonly string[];
	/** pinned directories: listed even with no tab in them (an empty block) */
	keep?: readonly string[];
}

/** The folder a group belongs to: the one most of its panes work in (ties: the first pane's). */
function dirOf(members: Member[], pinned?: string): string {
	if (pinned && members.some((m) => workDir(m) === pinned)) return pinned;
	const n = new Map<string, number>();
	for (const m of members) n.set(workDir(m), (n.get(workDir(m)) ?? 0) + 1);
	let best = workDir(members[0]!);
	for (const m of members) if (n.get(workDir(m))! > n.get(best)!) best = workDir(m);
	return best;
}

/**
 * The conversation `s` is listed under: up the `listedUnder` chain to the top one, so there is only ever one level.
 * `own` conversations (pinned, or in a split tab) were placed by the user: they are listed as they are, and hold what is under them.
 */
function hostOf(s: Session, byId: ReadonlyMap<string, Member>, own: (id: string) => boolean): Session | null {
	if (own(s.id)) return null;
	const seen = new Set([s.id]);
	let cur = s;
	while (cur.listedUnder && (cur === s || !own(cur.id))) {
		if (seen.has(cur.listedUnder)) return null;
		const next = byId.get(cur.listedUnder);
		if (!next) break;
		seen.add(next.id);
		cur = next as Session;
	}
	return cur === s ? null : cur;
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
	for (const s of lone) {
		const host = s.listedUnder ? hostOf(s, byId, (id) => pinnedTabs.has(id) || grouped.has(id)) : null;
		const tab = host && (groupTab.get(host.id) ?? (loneIds.has(host.id) ? host.id : undefined));
		if (tab) under.set(s.id, tab);
	}
	const hosts = new Set(under.values());
	for (const s of lone) {
		const on = under.get(s.id);
		// one with others under it stays in its own folder when its agent moves between worktrees: the whole list would jump along
		all.push({ cwd: hosts.has(s.id) ? s.cwd : workDir(s), tab: { kind: "session", id: s.id, session: s, ...(on ? { under: on } : {}) }, created: s.createdAt ?? 0 });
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
		if (on) nested.set(on, [...(nested.get(on) ?? []), tab]);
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
	const rankOf = (path: string, tabs: readonly Tab[]): [number, number] => {
		const direct = dirRank.get(path);
		// A shared destination is already a place in its own right. A visitor must
		// not move its resident chats, terminals or split panes to another slot.
		const sessions = tabSessions(tabs.filter((t) => !under.has(t.id)));
		const resident = sessions.some((m) => m.activeDir !== path || m.cwd === path)
			|| tabs.some((t) => t.kind === "terminal" || (t.kind === "group" && t.members.some((m) => !("activeDir" in m))));
		if (resident) return direct !== undefined ? [direct, 0] : [Number.POSITIVE_INFINITY, 2];
		let inherited = Number.POSITIVE_INFINITY;
		for (const m of sessions) {
			if (m.activeDir !== path || !m.cwd || m.cwd === path) continue;
			if (o.mayFollowHome && !o.mayFollowHome(m.cwd, path)) continue;
			// New folders follow their home. A previously seen worktree only replaces a
			// missing home, never reorders siblings when the home is still visible.
			if (direct !== undefined && by.has(m.cwd)) continue;
			const homeRank = dirRank.get(m.cwd);
			if (homeRank !== undefined) inherited = Math.min(inherited, homeRank);
		}
		if (Number.isFinite(inherited)) return [inherited, 1];
		return direct !== undefined ? [direct, 0] : [Number.POSITIVE_INFINITY, 2];
	};
	return [...by.entries()]
		.map(([path, d]) => ({ path, d, rank: rankOf(path, d.tabs) }))
		.sort((a, b) => a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1] || a.d.first - b.d.first)
		.map(({ path, d, rank }) => {
			const home = rank[1] === 1 ? o.dirOrder?.[rank[0]] : undefined;
			return home && !by.has(home) ? { path, tabs: d.tabs, orderHome: home } : { path, tabs: d.tabs };
		});
}

/** Commit a drag against the slots the user actually sees, including temporarily hidden homes.
 * Otherwise moving a neighbour across a borrowed slot snaps back on the next render. */
export function orderWithHomes(order: string[], dirs: readonly DirBlock[]): string[] {
	const homes = new Map(dirs.filter((d) => d.orderHome).map((d) => [d.path, d.orderHome!]));
	if (!homes.size) return order;
	// A dragged manual project explicitly places even its closed members. A visitor borrowing
	// such a member's slot must not pull that home path out of the moved project.
	const placed = new Set(order);
	const result = new Set<string>();
	for (const path of order) {
		const home = homes.get(path);
		if (home && !placed.has(home)) result.add(home);
		result.add(path);
	}
	return [...result];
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
