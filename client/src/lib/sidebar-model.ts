import { nameSegs, tilde } from "./format";
import { tabOf, tabTree, type DirBlock, type Tab } from "./nav";
import type { SidebarBlock } from "./projects";

export type ServerState = "online" | "offline" | "unauthorized" | "incompatible" | "checking";

/** How the app's own connection state reads as a server's state in the sidebar. */
export function connectionState(net: string): ServerState {
	if (net === "online") return "online";
	if (net === "unauthorized" || net === "incompatible") return net;
	return net === "connecting" ? "checking" : "offline";
}

/** The states in which the server cannot be read, so its list is whatever was last seen. */
export const unreachable = (state: ServerState) => state === "offline" || state === "unauthorized" || state === "incompatible";

/**
 * Where a server sits in the sidebar: the ones that are up first, then those still being checked (they may yet come up),
 * then the unreachable. Equal ranks keep the saved order (the sort is stable; the saved order is never rewritten).
 */
const serverRank = (x: { state: ServerState; local?: boolean }) => (x.local ? -1 : x.state === "online" ? 0 : x.state === "checking" ? 1 : 2);

/**
 * The sidebar's server order: the desktop app's own server first whatever its state, then up, checking, unreachable;
 * servers in the same state keep the order they were saved in.
 */
export const orderServers = <T extends { state: ServerState; local?: boolean }>(servers: T[]): T[] => [...servers].sort((a, b) => serverRank(a) - serverRank(b));

/** A folder's label: its last two names (`~/work/app` -> `work/app`), the same on every OS; each server has its own home. */
export function shortName(path: string, home?: string): string {
	return nameSegs(path, home).slice(-2).join("/") || tilde(path, home);
}

/** A folder's concise sidebar label: its own final segment (`~/work/app` -> `app`, home -> `~`), letting `parentPath` disambiguate twins. */
export function leafName(path: string, home?: string): string {
	const segs = nameSegs(path, home);
	return segs[segs.length - 1] || tilde(path, home);
}

/**
 * The dim path after a folder's label: where the folder sits, with the label's own tail cut off the end (`~/work/app`
 * shows `work/app` and then `~`), so the two never repeat the same text and read as one smeared, overlapping line.
 * A renamed folder's label is nowhere in its path, so it keeps the whole path: the pair still says two different things.
 */
export function parentPath(path: string, home: string | undefined, label: string): string {
	const pretty = tilde(path, home);
	const sep = pretty.includes("\\") ? "\\" : "/";
	const tail = label.replace(/[\\/]/g, sep);
	const cut = pretty.length - tail.length;
	if (!tail) return pretty;
	// the label is the whole path: nothing above it to show
	if (cut === 0) return "";
	// only a whole-segment match: a label that merely ends the path (`clone` in `meet-clone`) is not that folder's name
	if (!/[\\/]/.test(pretty[cut - 1]!)) return pretty;
	const head = pretty.slice(0, cut).replace(/[\\/]+$/, "");
	// a folder right under `/` (`parentPath("/app", ..., "app")`) keeps the root slash as its parent
	return head || (pretty[0] === "/" ? "/" : "");
}

/**
 * Where over a row a drag lands. The top and bottom of a row put the carried tab before / after it; the middle puts the
 * two together (`whole`: a carried group never goes into another group, so its middle counts as an edge too).
 */
export function edgeOf(y: number, rect: { top: number; bottom: number; height: number }, whole: boolean): "before" | "after" | null {
	const f = whole ? 0.5 : 0.28;
	if (y < rect.top + rect.height * f) return "before";
	if (y > rect.bottom - rect.height * f) return "after";
	return null;
}

/** The workdir value `openIn` expects: "." for the server default, else the absolute path. */
export const asWorkdir = (path: string, root: string | undefined) => (path === root ? "." : path);

/** Separator that cannot occur in a path or id, for keys that combine two of them. */
export const SEP = "\u0000";
export const dirKey = (serverId: string, path: string) => `${serverId}${SEP}${path}`;
/** Fold key of a project header (servers and split tabs have their own). */
export const projectKey = (serverId: string, root: string) => `project${SEP}${serverId}${SEP}${root}`;
/** A real folder with children starts expanded. Its fold is independent of projects and leaf tab lists. */
export const branchKey = (server: string, path: string) => `branch${SEP}${dirKey(server, path)}`;
export function hiddenByFolder(block: SidebarBlock, server: string, folded: readonly string[]): boolean {
	return block.kind === "dir" && !!block.ancestors?.some(path => folded.includes(branchKey(server, path)));
}
/** Draw an after-line below the last visible descendant, at the target's depth. */
export function folderDropLine(blocks: readonly SidebarBlock[], server: string, folded: readonly string[], path: string) {
	const start = blocks.findIndex(b => b.kind === "dir" && b.dir.path === path);
	const row = blocks[start];
	if (row?.kind !== "dir") return;
	const depth = row.ancestors?.length ?? 0;
	let last = row;
	for (let i = start + 1; i < blocks.length; i++) {
		const b = blocks[i]!;
		if (b.kind !== "dir" || (b.ancestors?.length ?? 0) <= depth) break;
		if (!hiddenByFolder(b, server, folded)) last = b;
	}
	return { path: last.dir.path, depth };
}
export const groupKey = (id: string) => `group${SEP}${id}`;
/** Fold key of the conversations listed under conversation `id`. */
export const nestKey = (id: string) => `nest${SEP}${id}`;
export const newKey = (key: string) => `new${SEP}${key}`;

import { t } from "./i18n";

/** The icons a row's menu uses (a subset of the app's icon names, so no component import is needed here). */
export type MenuIcon = "settings" | "clock" | "columns" | "folder" | "group-open" | "pencil" | "x" | "unlink" | "chat" | "terminal" | "copy" | "chevron-down" | "chevron-right" | "pin" | "repo" | "fork" | "bot" | "image";

/** One entry of a row's "more" menu. */
export interface MenuEntry {
	prepare?: () => void;
	icon: MenuIcon;
	label: string;
	/** Tooltip; "" for none */
	title: string;
	/** Degrees to turn the icon (see RowMenuItem) */
	tilt?: number;
	/** Lesser used: a long menu keeps it behind "more" (`foldMenu`) */
	extra?: boolean;
	/** Final action, separated from the main list and kept below More. */
	footer?: boolean;
	run: () => void;
}

/** What a row's menu can act on: a conversation, a terminal, or a split tab (group). */
export type RowTarget = { kind: "session"; x: { id: string; title: string; scheduled?: boolean } } | { kind: "terminal"; x: { id: string; title: string } } | { kind: "group"; g: { id: string; name: string } };

/** What the menu entries do; the sidebar supplies these, so the entries themselves are plain data. */
export interface RowActions {
	renameTab(id: string, title: string): void;
	sessionSettings?(id: string): void;
	/** Every picture and video of the conversation */
	media?(id: string): void;
	copySettings?(id: string): void;
	renameGroup(group: { id: string; name: string }): void;
	/** Only offered for the open server (grouping opens a palette of its sessions) */
	groupWith?(tab: { id: string; title: string }): void;
	closeSession(id: string): void;
	closeTerminal(id: string): void;
	/** Dissolve a split tab. Only the sidebar passes it, and only the split tab's own row offers it: not its panes, the tab bar, the chips or the pane bars. */
	dissolveGroup?(id: string): void;
	/** Open the layout picker to auto-arrange a split tab's panes. */
	arrangeGroup?(id: string): void;
	/** Formatted shortcut hint for auto-arrange (e.g. "Ctrl+B+Space"). */
	arrangeShortcut?: string;
	/** The id of the split tab a pane belongs to, so a `member`'s menu can auto-arrange its whole tab. */
	groupIdOf?(id: string): string | undefined;
	/** Take a pane out of its split tab (only offered for a `member`) */
	leaveGroup?(id: string): void;
	/** Pin or unpin a tab (a conversation, terminal or whole split tab; the panes of a split tab follow it); `isPinned` says which the entry offers */
	togglePin?(id: string): void;
	isPinned?(id: string): boolean;
	/** Open the scheduled-tasks page with a new task for this conversation (offered for conversations only, not terminals or split tabs) */
	schedule?(id: string): void;
	/** Move a standalone conversation between its working directory and the dedicated scheduled-sessions list (conversations only, not split members) */
	toggleScheduled?(id: string, scheduled: boolean): void;
	/** List a conversation that sits under another one in its own folder instead (only given for one that does) */
	listSeparately?(id: string): void;
	/** Pick another working tree of the conversation's repository to move it to (conversations only) */
	moveWorkdir?(x: { id: string; title: string }): void;
}

/** The pin entry of a tab's menu: a pinned tab stands upright, pinning drives the pin in at the slant a pinned folder's icon has. */
function pinEntry(id: string, act: RowActions): MenuEntry[] {
	const pin = act.togglePin;
	if (!pin) return [];
	const on = !!act.isPinned?.(id);
	return [{ icon: "pin", label: on ? t("고정 해제") : t("탭 고정"), title: t("고정하면 폴더의 맨 위에 남습니다"), tilt: on ? 0 : 35, run: () => pin(id) }];
}

/** The id the menu is open for, so the row's "more" button can stay highlighted. */
export const targetId = (target: RowTarget) => (target.kind === "group" ? target.g.id : target.x.id);

/**
 * The entries of a row's "more" menu (and its context menu): a split tab can be renamed or dissolved; a conversation or
 * terminal can be grouped, renamed and closed, and a pane of a split tab (`member`) taken out of it.
 */
export function rowMenuEntries(target: RowTarget, act: RowActions, member = false): MenuEntry[] {
	const arrangeBase = t("창 개수에 맞는 레이아웃을 골라 정렬합니다");
	const arrangeTitle = act.arrangeShortcut ? `${arrangeBase} · ${act.arrangeShortcut}` : arrangeBase;
	if (target.kind === "group") {
		const g = target.g;
		return [
			...pinEntry(g.id, act),
			{ icon: "pencil", label: t("그룹 이름 바꾸기"), title: "", run: () => act.renameGroup(g) },
			...(act.arrangeGroup ? [{ icon: "group-open", label: t("자동 정렬"), title: arrangeTitle, run: () => act.arrangeGroup!(g.id) } satisfies MenuEntry] : []),
			...(act.dissolveGroup ? [{ icon: "unlink", label: t("그룹 해제"), footer: true, title: t("그룹 해제 (대화는 그대로 남습니다)"), run: () => act.dissolveGroup!(g.id) } satisfies MenuEntry] : []),
		];
	}
	const x = target.x;
	const close: MenuEntry =
		target.kind === "terminal"
			? { icon: "x", label: t("터미널 닫기"), footer: true, title: t("셸을 종료합니다"), run: () => act.closeTerminal(x.id) }
			: { icon: "x", label: t("닫기"), footer: true, title: t("닫기 (/resume 으로 다시 열기)"), run: () => act.closeSession(x.id) };
	const leave = act.leaveGroup;
	// a pane arranges the split tab it sits in, the same picker as the tab's own menu
	const arrange = act.arrangeGroup;
	const gid = member ? act.groupIdOf?.(x.id) : undefined;
	const scheduled = target.kind === "session" && Boolean(target.x.scheduled);
	const toggleSched: MenuEntry[] =
		target.kind === "session" && !member && act.toggleScheduled
			? [
					scheduled
						? { icon: "folder", label: t("작업 폴더로 이동"), extra: true, title: t("원래 작업 폴더로 되돌립니다"), run: () => act.toggleScheduled!(x.id, false) }
						: { icon: "clock", label: t("예약 목록으로 이동"), extra: true, title: t("작업 폴더와 따로 예약 목록에 둡니다"), run: () => act.toggleScheduled!(x.id, true) },
				]
			: [];
	// most used first, grouping in the middle, and the way out (close) last; `extra` ones fold behind "more"
	return [
		{ icon: "pencil", label: t("이름 바꾸기"), title: "", run: () => act.renameTab(x.id, x.title) },
		...(target.kind === "session" && act.sessionSettings ? [{ icon: "settings", label: t("세션 설정"), title: "", run: () => act.sessionSettings!(x.id) } satisfies MenuEntry] : []),
		...(target.kind === "session" && act.media ? [{ icon: "image", label: t("미디어 모아보기"), extra: true, title: "", run: () => act.media!(x.id) } satisfies MenuEntry] : []),
		...(target.kind === "session" && act.copySettings ? [{ icon: "copy", label: t("이 설정으로 새 대화"), extra: true, title: t("대화 기록 없이 모델·역할·도구·작업 폴더를 복사합니다"), run: () => act.copySettings!(x.id) } satisfies MenuEntry] : []),
		// a pane of a split tab is pinned with its tab, not alone
		...(member ? [] : pinEntry(x.id, act)),
		// a pane is already grouped: it changes groups by dragging, or by leaving first
		...(!member && !scheduled && act.groupWith ? [{ icon: "columns", label: t("다른 대화와 묶기"), extra: true, title: "", run: () => act.groupWith!(x) } satisfies MenuEntry] : []),
		...(target.kind === "session" && act.schedule ? [{ icon: "clock", label: t("예약 추가"), extra: true, title: t("이 대화에 정해진 때 프롬프트를 보냅니다"), run: () => act.schedule!(x.id) } satisfies MenuEntry] : []),
		...toggleSched,
		...(target.kind === "session" && !member && act.listSeparately ? [{ icon: "unlink", label: t("따로 두기"), extra: true, title: t("자기 작업 폴더에 표시합니다"), run: () => act.listSeparately!(x.id) } satisfies MenuEntry] : []),
		...(target.kind === "session" && act.moveWorkdir ? [{ icon: "fork", label: t("작업 폴더 옮기기"), extra: true, title: "", run: () => act.moveWorkdir!(x) } satisfies MenuEntry] : []),
		...(gid && arrange ? [{ icon: "group-open", label: t("그룹 자동 정렬"), extra: true, title: arrangeTitle, run: () => arrange(gid) } satisfies MenuEntry] : []),
		...(member && leave ? [{ icon: "unlink", label: t("그룹에서 빼기"), title: "", run: () => leave(x.id) } satisfies MenuEntry] : []),
		close,
	];
}

/** What the "+" of a server or folder does: start a conversation or a terminal, both in that place on that server. */
export interface NewActions {
	prepareChat?(): void;
	chat(): void;
	terminal(): void;
}

/** The "+" menu: a new conversation, and a new terminal named for the server's OS when it says what it runs. */
export function newMenuEntries(os: string | undefined, act: NewActions): MenuEntry[] {
	return [
		{ icon: "chat", label: t("새 대화"), title: "", run: act.chat, ...(act.prepareChat ? { prepare: act.prepareChat } : {}) },
		{
			icon: "terminal",
			label: os ? t("새 터미널 ({os})", { os }) : t("새 터미널"),
			title: t("서버의 셸을 이 폴더에서 엽니다 (Windows는 PowerShell)"),
			run: act.terminal,
		},
	];
}

/**
 * What a folder or server header's context menu does. No new chat, new terminal or fold: the row's "+" and chevron already
 * offer those, so the menu holds only what has no visible control of its own on the row.
 */
export interface HeadActions {
	/** Copy the folder's path (servers have none) */
	copyPath?(): void;
	/** Pin or unpin the folder (servers cannot be pinned); `pinned` says which the entry offers */
	togglePin?(): void;
	pinned?: boolean;
	/** Rename the folder in place (any folder) */
	rename?(): void;
	/** Choose its icon (a server that keeps icons) */
	setIcon?(): void;
	/** Put the folder in a project with other folders (a picker) */
	joinProject?(): void;
	/** Make this folder the main working folder of its hand-made project */
	setProjectWorkdir?(): void;
	/** Take the folder out of the project it is listed in */
	leaveProject?(): void;
	/** Open the folder's worktrees: not in the sidebar's "+", so it belongs here */
	openWorktree?(): void;
}

/**
 * A folder header's context menu: pinning, renaming, the icon, its place in a project, its worktrees, its path. A server
 * header (no folder) has nothing left to offer, so its menu is empty and a right click or long press there opens nothing.
 */
export function headMenuEntries(act: HeadActions): MenuEntry[] {
	const copy = act.copyPath;
	const pin = act.togglePin;
	return [
		...(pin ? [{ icon: "pin", label: act.pinned ? t("고정 해제") : t("폴더 고정"), title: t("고정하면 안에 대화가 없어도 사이드바에 남습니다"), tilt: act.pinned ? 0 : 35, /* pinning drives the pin in at the same slant as a pinned folder's icon; unpinning stands it upright */ run: pin } satisfies MenuEntry] : []),
		...(act.rename ? [{ icon: "pencil", label: t("이름 바꾸기"), title: t("경로 대신 보일 이름을 붙입니다"), run: act.rename } satisfies MenuEntry] : []),
		...(act.setIcon ? [{ icon: "image", label: t("아이콘 바꾸기"), title: "", run: act.setIcon } satisfies MenuEntry] : []),
		...(act.joinProject ? [{ icon: "repo", label: t("프로젝트로 묶기"), extra: true, title: t("다른 폴더와 한 프로젝트 아래에 둡니다"), run: act.joinProject } satisfies MenuEntry] : []),
		...(act.setProjectWorkdir ? [{ icon: "folder", label: t("기본 작업 폴더로 지정"), extra: true, title: t("이 프로젝트에서 새 대화 또는 터미널을 열 때 이 폴더를 씁니다"), run: act.setProjectWorkdir } satisfies MenuEntry] : []),
		...(act.leaveProject ? [{ icon: "unlink", label: t("프로젝트에서 빼기"), extra: true, title: t("이 폴더를 프로젝트 밖에 따로 둡니다"), run: act.leaveProject } satisfies MenuEntry] : []),
		...(act.openWorktree ? [{ icon: "fork", label: t("워크트리 열기"), extra: true, title: "", run: act.openWorktree } satisfies MenuEntry] : []),
		...(copy ? [{ icon: "copy", label: t("경로 복사"), title: "", run: copy } satisfies MenuEntry] : []),
	];
}

/** What a project header's context menu does. */
export interface ProjectActions {
	/**
	 * What the collapsed rail's tile may offer, which has no "+" of its own: a new chat or terminal in the project's home
	 * folder (the entries come first). The sidebar's project header has a "+", so it leaves this out.
	 */
	create?: NewActions;
	/** Rename the project (hand-made projects keep it in their entry, git projects in `projectNames`) */
	rename?(): void;
	/** Choose its icon (a server that keeps icons) */
	setIcon?(): void;
	/** Change the main working folder of a hand-made project */
	setWorkdir?(): void;
	/** Formatted current main working folder shown as tooltip for `setWorkdir` */
	workdirHint?: string;
	/** Undo a hand-made project, its folders going back to the automatic grouping */
	dissolve?(): void;
	copyPath?(): void;
	/** Open the project's worktrees: not in the sidebar's "+", so it belongs here */
	openWorktree?(): void;
}

/** A project header's context menu: the rail's new chat / terminal first when it supplies them, then renaming, the icon, its main folder, its worktrees, its path, undoing it. */
export function projectMenuEntries(act: ProjectActions, os?: string): MenuEntry[] {
	return [
		...(act.create ? newMenuEntries(os, act.create) : []),
		...(act.rename ? [{ icon: "pencil", label: t("이름 바꾸기"), title: "", run: act.rename } satisfies MenuEntry] : []),
		...(act.setIcon ? [{ icon: "image", label: t("아이콘 바꾸기"), title: "", run: act.setIcon } satisfies MenuEntry] : []),
		...(act.setWorkdir ? [{ icon: "folder", label: t("기본 작업 폴더 변경"), extra: true, title: act.workdirHint ? t("현재 기본 · {path}", { path: act.workdirHint }) : t("이 프로젝트에서 새 대화 또는 터미널을 열 때 쓸 폴더를 바꿉니다"), run: act.setWorkdir } satisfies MenuEntry] : []),
		...(act.openWorktree ? [{ icon: "fork", label: t("워크트리 열기"), extra: true, title: "", run: act.openWorktree } satisfies MenuEntry] : []),
		...(act.copyPath ? [{ icon: "copy", label: t("경로 복사"), title: "", run: act.copyPath } satisfies MenuEntry] : []),
		...(act.dissolve ? [{ icon: "unlink", label: t("프로젝트 풀기"), footer: true, title: t("폴더들을 자동 묶기로 되돌립니다"), run: act.dissolve } satisfies MenuEntry] : []),
	];
}

/** What the fold-all buttons read of one server: its id, whether its list can be read, and its blocks. */
export interface SidebarFoldServer {
	serverId: string;
	reachable: boolean;
	blocks: readonly SidebarBlock[];
}

/** The fold keys that "collapse all / expand all" act on, by kind (they live in different lists of the sidebar state). */
export interface SidebarFoldTargets {
	servers: string[];
	/** All expanded-by-default containers: project headers and real parent folders. */
	projects: string[];
	standaloneDirs: string[];
	projectDirs: string[];
	groups: string[];
}

/** Split tabs, and conversations with others listed under them. */
const tabFoldKeys = (tabs: readonly Tab[]): string[] =>
	tabTree(tabs).flatMap(({ tab, nested }) => (tab.kind === "group" ? [groupKey(tab.id)] : nested.length ? [nestKey(tab.id)] : []));

/** Only the ancestors of the moved row, using its actual post-move worktree and visible host. */
export function rowFolds(server: string, blocks: readonly SidebarBlock[], dirs: readonly DirBlock[], id: string): SidebarFoldTargets | null {
	const at = tabOf(dirs, id);
	if (!at) return null;
	const { dir, tab } = at;
	const block = blocks.find(b => b.kind === "dir" ? b.dir.path === dir.path : b.dirs.some(d => d.path === dir.path));
	const root = block?.kind === "project" ? block.root : undefined;
	const parents = block?.kind === "dir" ? (block.ancestors ?? []).map(path => branchKey(server, path)) : [];
	const branch = block?.kind === "dir" && block.descendants?.length;
	if (branch) parents.push(branchKey(server, dir.path));
	const key = dirKey(server, dir.path);
	const host = tab.kind === "session" && tab.under ? dir.tabs.find(t => t.id === tab.under) : undefined;
	return {
		servers: [server], projects: root ? [projectKey(server, root)] : parents,
		standaloneDirs: root || branch ? [] : [key], projectDirs: root ? [key] : [],
		groups: host ? [host.kind === "group" ? groupKey(host.id) : nestKey(host.id)] : [],
	};
}

/** The body of a session row offers listing on the left and the existing split on the right. */
export function listingAction(source: Tab | undefined, target: Tab, pinned: boolean, session: (id: string) => { listedUnder?: string | null } | undefined): "nest" | "detach" | null {
	if (source?.kind !== "session" || target.kind !== "session" || pinned || source.id === target.id || target.under || target.session.scheduled || source.session.scheduled) return null;
	if (source.under === target.id) return "detach";
	// A pinned target looks top-level even when the persisted link points back to the source.
	const seen = new Set([source.id, target.id]);
	for (let id = target.session.listedUnder; id; id = session(id)?.listedUnder) {
		if (seen.has(id)) return null;
		seen.add(id);
	}
	return "nest";
}

/** Every foldable node of the reachable servers; a folder with no tabs, or a project with no folders, has nothing to fold. */
export function collectSidebarFoldTargets(servers: readonly SidebarFoldServer[]): SidebarFoldTargets {
	const out: SidebarFoldTargets = { servers: [], projects: [], standaloneDirs: [], projectDirs: [], groups: [] };
	for (const s of servers) {
		if (!s.reachable) continue;
		out.servers.push(s.serverId);
		for (const block of s.blocks) {
			if (block.kind === "dir") {
				if (block.descendants?.length) out.projects.push(branchKey(s.serverId, block.dir.path));
				else if (block.dir.tabs.length) out.standaloneDirs.push(dirKey(s.serverId, block.dir.path));
				out.groups.push(...tabFoldKeys(block.dir.tabs));
			} else {
				if (!block.dirs.length) continue;
				out.projects.push(projectKey(s.serverId, block.root));
				for (const d of block.dirs) {
					if (d.tabs.length === 0) continue;
					out.projectDirs.push(dirKey(s.serverId, d.path));
					out.groups.push(...tabFoldKeys(d.tabs));
				}
			}
		}
	}
	return out;
}

/** Whether there is anything to fold, and whether any of it is open now (decides the button's icon and action). */
export function sidebarFoldSummary(
	servers: readonly SidebarFoldServer[],
	state: { folded: readonly string[]; openDirs: readonly string[] },
): { hasFoldable: boolean; anyExpanded: boolean } {
	let hasFoldable = false;
	let anyExpanded = false;
	for (const s of servers) {
		if (!s.reachable) continue;
		if (state.folded.includes(s.serverId)) {
			hasFoldable = true;
			continue;
		}
		for (const block of s.blocks) {
			if (block.kind === "dir") {
				if (hiddenByFolder(block, s.serverId, state.folded)) continue;
				if (block.descendants?.length) {
					hasFoldable = true;
					if (!state.folded.includes(branchKey(s.serverId, block.dir.path))) anyExpanded = true;
					continue;
				}
				if (block.dir.tabs.length === 0) continue;
				hasFoldable = true;
				if (state.openDirs.includes(dirKey(s.serverId, block.dir.path))) anyExpanded = true;
			} else {
				if (!block.dirs.length) continue;
				hasFoldable = true;
				if (!state.folded.includes(projectKey(s.serverId, block.root))) anyExpanded = true;
			}
		}
	}
	return { hasFoldable, anyExpanded };
}
