import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { foldMenu } from "../src/lib/row-menu";
import { setLang } from "../src/lib/i18n";
import { collectSidebarFoldTargets, sidebarFoldSummary, type SidebarFoldServer } from "../src/lib/sidebar-model";
import { projectKey, type SidebarBlock } from "../src/lib/projects";
import type { DirBlock } from "../src/lib/nav";
import { asWorkdir, connectionState, dirKey, edgeOf, groupKey, headMenuEntries, leafName, newKey, newMenuEntries, orderServers, parentPath, projectMenuEntries, rowMenuEntries, shortName, targetId, unreachable, type MenuEntry, type RowActions, type ServerState } from "../src/lib/sidebar-model";

beforeEach(() => setLang("ko"));
afterAll(() => setLang("en"));

function foldedIcons(entries: MenuEntry[]) {
	return foldMenu<{ icon: string; extra?: boolean; footer?: boolean }>(entries, false, { icon: "more" }, { icon: "back" }).map((e) => e.icon);
}

describe("server state", () => {
	test("the app's connection state maps onto the sidebar's", () => {
		expect(connectionState("online")).toBe("online");
		expect(connectionState("unauthorized")).toBe("unauthorized");
		expect(connectionState("incompatible")).toBe("incompatible");
		expect(connectionState("connecting")).toBe("checking");
		expect(connectionState("offline")).toBe("offline");
		expect(connectionState("anything else")).toBe("offline");
	});
	test("only offline, rejected and incompatible servers are unreachable", () => {
		expect(["online", "checking"].some((s) => unreachable(s as never))).toBe(false);
		expect(["offline", "unauthorized", "incompatible"].every((s) => unreachable(s as never))).toBe(true);
	});
	test("the sidebar lists the servers that are up first, then those still checking, then the rest", () => {
		const s = (id: string, state: ServerState) => ({ id, state });
		const saved = [s("a", "offline"), s("b", "checking"), s("c", "online"), s("d", "unauthorized"), s("e", "online"), s("f", "incompatible")];
		expect(orderServers(saved).map((x) => x.id)).toEqual(["c", "e", "b", "a", "d", "f"]);
	});
	test("servers in the same state keep the order they were saved in, and the saved list is left alone", () => {
		const s = (id: string, state: ServerState) => ({ id, state });
		const saved = [s("z", "checking"), s("y", "online"), s("x", "online"), s("w", "checking")];
		expect(orderServers(saved).map((x) => x.id)).toEqual(["y", "x", "z", "w"]);
		expect(saved.map((x) => x.id)).toEqual(["z", "y", "x", "w"]);
	});
});

describe("folder labels", () => {
	test("shows the last two names", () => {
		expect(shortName("/h/a/lib", "/h")).toBe("a/lib");
		expect(shortName("/h/a/b/lib", "/h")).toBe("b/lib");
	});
	test("a folder right under home keeps the ~", () => {
		expect(shortName("/h/work", "/h")).toBe("~/work");
		expect(shortName("/h", "/h")).toBe("~");
	});
	test("Windows paths read the same as Linux ones", () => {
		expect(shortName("C:\\Users\\me\\work\\app", "C:\\Users\\me")).toBe("work/app");
		expect(shortName("c:\\users\\me\\work", "C:\\Users\\me")).toBe("~/work");
		expect(shortName("D:\\proj\\app", "C:\\Users\\me")).toBe("proj/app");
	});
	test("a path with no segments falls back to the path itself", () => {
		expect(shortName("/", undefined)).toBe("/");
	});
	test("leafName shows only the folder's own name and keeps ~ for home", () => {
		expect(leafName("/h/a/b/lib", "/h")).toBe("lib");
		expect(leafName("/h/work", "/h")).toBe("work");
		expect(leafName("/h", "/h")).toBe("~");
		expect(leafName("C:\\Users\\me\\work\\app", "C:\\Users\\me")).toBe("app");
		expect(leafName("C:\\Users\\me", "C:\\Users\\me")).toBe("~");
		expect(leafName("/", undefined)).toBe("/");
		expect(parentPath("/h/work/tools/widget", "/h", leafName("/h/work/tools/widget", "/h"))).toBe("~/work/tools");
		expect(parentPath("/h/work", "/h", leafName("/h/work", "/h"))).toBe("~");
		expect(parentPath("/h", "/h", leafName("/h", "/h"))).toBe("");
	});
	test("the dim path does not repeat the label: the folder's own tail is cut", () => {
		expect(parentPath("/h/work/meet-clone", "/h", shortName("/h/work/meet-clone", "/h"))).toBe("~");
		expect(parentPath("/h/a/b/lib", "/h", "b/lib")).toBe("~/a");
		// a folder right under home has nothing above it: the label (`~/work`) already says where it sits
		expect(parentPath("/h/work", "/h", "~/work")).toBe("");
		expect(parentPath("/h", "/h", "~")).toBe("");
	});
	test("the dim path keeps a name that only looks like the label's tail", () => {
		expect(parentPath("/h/a/meet-clone", "/h", "clone")).toBe("~/a/meet-clone");
		// a renamed folder: its label is nowhere in the path, so the whole path still says where it sits
		expect(parentPath("/h/a/meet-clone", "/h", "내 앱")).toBe("~/a/meet-clone");
	});
	test("the dim path cuts at the OS's own separator and keeps `/` for root children", () => {
		expect(parentPath("C:\\Users\\me\\work\\app", "C:\\Users\\me", "work/app")).toBe("C:\\Users\\me");
		expect(parentPath("C:\\Users\\me\\work\\app", "C:\\Users\\me", "me/work/app")).toBe("C:\\Users");
		expect(parentPath("C:\\app", "C:\\Users\\me", "app")).toBe("C:");
		expect(parentPath("/app", "/h", "app")).toBe("/");
		expect(parentPath("/app", undefined, "app")).toBe("/");
		expect(parentPath("/", undefined, "/")).toBe("");
	});
});

describe("drop position", () => {
	const r = { top: 100, bottom: 140, height: 40 };
	test("edges reorder, the middle pairs", () => {
		expect(edgeOf(104, r, false)).toBe("before");
		expect(edgeOf(136, r, false)).toBe("after");
		expect(edgeOf(120, r, false)).toBeNull();
	});
	test("a carried group has no middle", () => {
		expect(edgeOf(119, r, true)).toBe("before");
		expect(edgeOf(121, r, true)).toBe("after");
	});
});

describe("keys", () => {
	test("the server's default folder is '.', others are absolute", () => {
		expect(asWorkdir("/w", "/w")).toBe(".");
		expect(asWorkdir("/w/x", "/w")).toBe("/w/x");
	});
	test("combined keys cannot collide with plain ones", () => {
		expect(dirKey("s", "/p")).toBe("s\u0000/p");
		expect(groupKey("g")).toBe("group\u0000g");
		expect(newKey(dirKey("s", "."))).toBe("new\u0000s\u0000.");
	});
});

describe("row menu", () => {
	const calls: string[] = [];
	const act: RowActions = {
		renameTab: (id, title) => calls.push(`rename ${id} ${title}`),
		renameGroup: (g) => calls.push(`renameGroup ${g.id}`),
		groupWith: (x) => calls.push(`groupWith ${x.id}`),
		closeSession: (id) => calls.push(`close ${id}`),
		closeTerminal: (id) => calls.push(`closeTerminal ${id}`),
		dissolveGroup: (id) => calls.push(`dissolve ${id}`),
	};
	const run = (target: Parameters<typeof rowMenuEntries>[0]) => {
		calls.length = 0;
		const entries = rowMenuEntries(target, act);
		entries.forEach((e) => e.run());
		return { icons: entries.map((e) => e.icon), calls: [...calls] };
	};
	test("a conversation can be renamed, grouped and closed, in that order", () => {
		expect(run({ kind: "session", x: { id: "s1", title: "Chat" } })).toEqual({ icons: ["pencil", "columns", "x"], calls: ["rename s1 Chat", "groupWith s1", "close s1"] });
	});
	test("session settings use the clicked chat, including a split pane but never a terminal or group", () => {
		const actions = { ...act, sessionSettings: (id: string) => calls.push(`settings ${id}`) };
		const x = { id: "other", title: "Other" };
		for (const member of [false, true]) {
			const items = rowMenuEntries({ kind: "session", x }, actions, member);
			expect(items[1]?.icon).toBe("settings");
			items[1]!.run();
			expect(calls.pop()).toBe("settings other");
		}
		expect(rowMenuEntries({ kind: "terminal", x }, actions).some((item) => item.icon === "settings")).toBe(false);
		expect(rowMenuEntries({ kind: "group", g: { id: "g", name: "Group" } }, actions).some((item) => item.icon === "settings")).toBe(false);
	});
	test("a terminal closes as a terminal, not as a conversation", () => {
		expect(run({ kind: "terminal", x: { id: "t1", title: "sh" } })).toEqual({ icons: ["pencil", "columns", "x"], calls: ["rename t1 sh", "groupWith t1", "closeTerminal t1"] });
	});
	test("a pane of a split tab can also be taken out of it, before closing", () => {
		calls.length = 0;
		const entries = rowMenuEntries({ kind: "session", x: { id: "s1", title: "Chat" } }, { ...act, leaveGroup: (id) => calls.push(`leave ${id}`) }, true);
		expect(entries.map((e) => e.icon)).toEqual(["pencil", "unlink", "x"]);
		entries[1]!.run();
		expect(calls).toEqual(["leave s1"]);
	});
	test("a pane auto-arranges the split tab it sits in, before leaving it", () => {
		calls.length = 0;
		const entries = rowMenuEntries(
			{ kind: "session", x: { id: "s1", title: "Chat" } },
			{ ...act, leaveGroup: () => {}, arrangeGroup: (id) => calls.push(`arrange ${id}`), arrangeShortcut: "Ctrl+B+Space", groupIdOf: (id) => (id === "s1" ? "g1" : undefined) },
			true,
		);
		expect(entries.map((e) => e.icon)).toEqual(["pencil", "group-open", "unlink", "x"]);
		expect(entries[1]!.label).toBe("그룹 자동 정렬");
		expect(entries[1]!.title).toBe("창 개수에 맞는 레이아웃을 골라 정렬합니다 · Ctrl+B+Space");
		entries[1]!.run();
		expect(calls).toEqual(["arrange g1"]);
	});
	test("auto-arrange needs a pane, a known group and an arrange action", () => {
		const full = { ...act, arrangeGroup: () => {}, groupIdOf: () => "g1" };
		const x = { kind: "session", x: { id: "s1", title: "Chat" } } as const;
		expect(rowMenuEntries(x, full).map((e) => e.icon)).not.toContain("group-open");
		expect(rowMenuEntries(x, { ...full, groupIdOf: () => undefined }, true).map((e) => e.icon)).not.toContain("group-open");
		expect(rowMenuEntries(x, { ...full, groupIdOf: () => "" }, true).map((e) => e.icon)).not.toContain("group-open");
		const { arrangeGroup: _, ...noArrange } = full;
		expect(rowMenuEntries(x, noArrange, true).map((e) => e.icon)).not.toContain("group-open");
		expect(rowMenuEntries({ kind: "terminal", x: { id: "t1", title: "sh" } }, full, true).map((e) => e.icon)).toContain("group-open");
	});
	test("a conversation's full menu keeps renaming, settings, pinning and closing in front", () => {
		const no = () => {};
		const all = { ...act, sessionSettings: no, media: no, copySettings: no, togglePin: no, schedule: no, toggleScheduled: no, listSeparately: no, moveWorkdir: no, leaveGroup: no, arrangeGroup: no, groupIdOf: () => "g1" };
		const front = (member: boolean) => foldedIcons(rowMenuEntries({ kind: "session", x: { id: "s1", title: "Chat" } }, all, member));
		expect(front(false)).toEqual(["pencil", "settings", "pin", "more", "x"]);
		expect(front(true)).toEqual(["pencil", "settings", "unlink", "more", "x"]);
	});
	test("a lone tab has nothing to leave", () => {
		expect(rowMenuEntries({ kind: "session", x: { id: "s1", title: "" } }, { ...act, leaveGroup: () => {} }).map((e) => e.icon)).not.toContain("unlink");
	});
	test("a conversation's menu ends with closing it; nothing offers an archive", () => {
		const entries = rowMenuEntries({ kind: "session", x: { id: "s1", title: "Chat" } }, act);
		expect(entries.map((e) => e.icon)).toEqual(["pencil", "columns", "x"]);
		calls.length = 0;
		entries[2]!.run();
		expect(calls).toEqual(["close s1"]);
	});
	test("a split tab can be renamed or dissolved", () => {
		expect(run({ kind: "group", g: { id: "g1", name: "Work" } })).toEqual({ icons: ["pencil", "unlink"], calls: ["renameGroup g1", "dissolve g1"] });
	});
	test("a split tab with arrangeGroup offers a single auto-arrange picker entry before dissolve", () => {
		calls.length = 0;
		const entries = rowMenuEntries(
			{ kind: "group", g: { id: "g1", name: "Work" } },
			{
				...act,
				arrangeGroup: (id) => calls.push(`arrange ${id}`),
				arrangeShortcut: "Ctrl+B+Space",
			},
		);
		expect(entries.map((e) => e.icon)).toEqual(["pencil", "group-open", "unlink"]);
		expect(entries[1]!.label).toBe("자동 정렬");
		expect(entries[1]!.title).toBe("창 개수에 맞는 레이아웃을 골라 정렬합니다 · Ctrl+B+Space");
		entries[1]!.run();
		expect(calls).toEqual(["arrange g1"]);

		// Without a bound shortcut, the tooltip omits the trailing shortcut suffix
		const noShortcut = rowMenuEntries(
			{ kind: "group", g: { id: "g1", name: "Work" } },
			{
				...act,
				arrangeGroup: () => {},
			},
		);
		expect(noShortcut[1]!.title).toBe("창 개수에 맞는 레이아웃을 골라 정렬합니다");
	});
	test("a menu that cannot dissolve (the tab bar, chips, pane bars) never offers it", () => {
		const { dissolveGroup: _, ...plain } = act;
		expect(rowMenuEntries({ kind: "group", g: { id: "g1", name: "Work" } }, plain).map((e) => e.icon)).toEqual(["pencil"]);
	});
	test("only the split tab's own row dissolves it: its panes never do, even in the sidebar", () => {
		const entries = rowMenuEntries({ kind: "session", x: { id: "s1", title: "Chat" } }, { ...act, leaveGroup: () => {} }, true);
		expect(entries.map((e) => e.icon)).toEqual(["pencil", "unlink", "x"]);
		expect(entries.map((e) => e.label)).not.toContain("그룹 해제");
	});
	test("the target id is the group's own, else the tab's", () => {
		expect(targetId({ kind: "group", g: { id: "g1", name: "" } })).toBe("g1");
		expect(targetId({ kind: "session", x: { id: "s1", title: "" } })).toBe("s1");
		expect(targetId({ kind: "terminal", x: { id: "t1", title: "" } })).toBe("t1");
	});
});

describe("the + menu", () => {
	const calls: string[] = [];
	const act = { chat: () => calls.push("chat"), terminal: () => calls.push("terminal") };
	test("a conversation and a terminal, in that order", () => {
		calls.length = 0;
		const entries = newMenuEntries(undefined, act);
		expect(entries.map((e) => e.icon)).toEqual(["chat", "terminal"]);
		entries.forEach((e) => e.run());
		expect(calls).toEqual(["chat", "terminal"]);
	});
	test("the terminal names the server's OS when it is known", () => {
		expect(newMenuEntries("Linux", act)[1]!.label).toContain("Linux");
		expect(newMenuEntries(undefined, act)[1]!.label).not.toContain("(");
	});
});

describe("the folder context menu", () => {
	const calls: string[] = [];
	const act = { copyPath: () => calls.push("copy"), togglePin: () => calls.push("pin") };
	test("a folder: pin, copy path, in that order", () => {
		calls.length = 0;
		const entries = headMenuEntries(act);
		expect(entries.map((e) => e.icon)).toEqual(["pin", "copy"]);
		entries.forEach((e) => e.run());
		expect(calls).toEqual(["pin", "copy"]);
	});
	test("a server header (path null) has no folder actions left: nothing at all", () => {
		expect(headMenuEntries({})).toEqual([]);
		expect(headMenuEntries(act).some((e) => e.icon === "chat" || e.icon === "terminal" || e.icon.startsWith("chevron"))).toBe(false);
	});
	test("an empty action set yields no entries", () => {
		expect(headMenuEntries({})).toEqual([]);
	});
});

describe("pinning a folder", () => {
	test("the entry is offered for folders only and says which way it goes", () => {
		expect(headMenuEntries({}).some((e) => e.icon === "pin")).toBe(false);
		expect(headMenuEntries({ togglePin: () => {} }).some((e) => e.icon === "pin")).toBe(true);
	});
});

describe("the pin entry's lean", () => {
	const pin = (pinned: boolean) => headMenuEntries({ togglePin: () => {}, pinned }).find((e) => e.icon === "pin")!;
	test("pinning leans like the pinned folder's icon; unpinning stands upright", () => {
		expect(pin(false).tilt).toBe(35);
		expect(pin(true).tilt).toBe(0);
	});
});

describe("the desktop app's own server", () => {
	test("is listed first whatever its state", () => {
		const s = (id: string, state: ServerState, local?: boolean) => ({ id, state, local });
		expect(orderServers([s("a", "online"), s("l", "offline", true), s("b", "checking")]).map((x) => x.id)).toEqual(["l", "a", "b"]);
	});
});

describe("background server row menu", () => {
	test("omits groupWith when not provided while keeping rename, pin, moveWorkdir and close", () => {
		const calls: string[] = [];
		const act: RowActions = {
			renameTab: (id) => calls.push(`rename:${id}`),
			renameGroup: () => {},
			closeSession: (id) => calls.push(`close:${id}`),
			closeTerminal: () => {},
			togglePin: (id) => calls.push(`pin:${id}`),
			isPinned: () => false,
			moveWorkdir: (x) => calls.push(`move:${x.id}`),
		};
		const entries = rowMenuEntries({ kind: "session", x: { id: "s1", title: "Hello" } }, act);
		expect(entries.map((e) => e.icon)).toEqual(["pencil", "pin", "fork", "x"]);
		entries.forEach((e) => e.run());
		expect(calls).toEqual(["rename:s1", "pin:s1", "move:s1", "close:s1"]);
	});
});

describe("manual project workdir menu entries", () => {
	const base = {};
	test("headMenuEntries includes setProjectWorkdir only when supplied", () => {
		expect(headMenuEntries(base).some((e) => e.icon === "folder")).toBe(false);
		let ran = false;
		const entries = headMenuEntries({ ...base, setProjectWorkdir: () => { ran = true; } });
		const entry = entries.find((e) => e.icon === "folder")!;
		expect(entry).toBeTruthy();
		entry.run();
		expect(ran).toBe(true);
	});
	test("both menus offer the icon only when it can be set", () => {
		expect(headMenuEntries(base).some((e) => e.icon === "image")).toBe(false);
		expect(headMenuEntries({ ...base, setIcon: () => {} }).some((e) => e.icon === "image")).toBe(true);
		expect(projectMenuEntries(base).some((e) => e.icon === "image")).toBe(false);
		expect(projectMenuEntries({ ...base, setIcon: () => {} }).some((e) => e.icon === "image")).toBe(true);
	});

	test("projectMenuEntries includes setWorkdir with workdirHint tooltip when supplied", () => {
		expect(projectMenuEntries(base).some((e) => e.icon === "folder")).toBe(false);
		let ran = false;
		const entries = projectMenuEntries({ ...base, setWorkdir: () => { ran = true; }, workdirHint: "~/work/b" });
		const entry = entries.find((e) => e.icon === "folder")!;
		expect(entry).toBeTruthy();
		expect(entry.title).toContain("~/work/b");
		entry.run();
		expect(ran).toBe(true);
	});
});

describe("project context menu", () => {
	const calls: string[] = [];
	const rail = { chat: () => calls.push("chat"), terminal: () => calls.push("term") };
	test("the sidebar's header has no new chat or terminal (its + does), and no fold entry", () => {
		calls.length = 0;
		const entries = projectMenuEntries({ rename: () => calls.push("rename") });
		expect(entries.map((e) => e.icon)).toEqual(["pencil"]);
		entries.forEach((e) => e.run());
		expect(calls).toEqual(["rename"]);
		expect(entries.some((e) => e.icon === "chat" || e.icon === "terminal" || e.icon.startsWith("chevron"))).toBe(false);
	});
	test("the rail's tile keeps its own new chat and terminal, first", () => {
		calls.length = 0;
		const entries = projectMenuEntries({ create: rail, rename: () => calls.push("rename") }, "Linux");
		expect(entries.map((e) => e.icon)).toEqual(["chat", "terminal", "pencil"]);
		entries.slice(0, 2).forEach((e) => e.run());
		expect(calls).toEqual(["chat", "term"]);
	});
	test("an empty action set yields no entries", () => {
		expect(projectMenuEntries({})).toEqual([]);
	});
	test("ordering: create, rename, icon, workdir, worktree, copy, dissolve", () => {
		const all = { create: rail, rename: () => {}, setIcon: () => {}, setWorkdir: () => {}, openWorktree: () => {}, copyPath: () => {}, dissolve: () => {} };
		expect(projectMenuEntries(all).map((e) => e.icon)).toEqual(["chat", "terminal", "pencil", "image", "folder", "fork", "copy", "unlink"]);
		expect(foldedIcons(projectMenuEntries(all))).toEqual(["chat", "terminal", "pencil", "image", "copy", "more", "unlink"]);
	});
	test("a folder's order: pin, rename, icon, join, workdir, leave, worktree, copy", () => {
		const all = { togglePin: () => {}, rename: () => {}, setIcon: () => {}, joinProject: () => {}, setProjectWorkdir: () => {}, leaveProject: () => {}, openWorktree: () => {}, copyPath: () => {} };
		expect(headMenuEntries(all).map((e) => e.icon)).toEqual(["pin", "pencil", "image", "repo", "folder", "unlink", "fork", "copy"]);
		expect(foldedIcons(headMenuEntries(all))).toEqual(["pin", "pencil", "image", "copy", "more"]);
	});
});

describe("sidebar fold all", () => {
	const sess = (id: string) => ({ kind: "session", id, session: { id } }) as never;
	const grpTab = (id: string) => ({ kind: "group", id, group: { id }, members: [] }) as never;
	const dir = (path: string, tabs: unknown[] = [sess("x")]): DirBlock => ({ path, tabs: tabs as never });
	const srv = (serverId: string, blocks: SidebarBlock[], reachable = true): SidebarFoldServer => ({ serverId, reachable, blocks });
	const none = { folded: [], openDirs: [] };

	test("collects every foldable node of reachable servers and skips empty folders and unreachable servers", () => {
		const t = collectSidebarFoldTargets([
			srv("a", [
				{ kind: "dir", dir: dir("/one", [sess("1"), grpTab("g1")]) },
				{ kind: "dir", dir: dir("/empty", []) },
				{ kind: "project", root: "/r", dirs: [dir("/r/a", [grpTab("g2")]), dir("/r/b", [])] },
			]),
			srv("down", [{ kind: "dir", dir: dir("/x") }], false),
			srv("empty", []),
		]);
		expect(t.servers).toEqual(["a", "empty"]);
		expect(t.standaloneDirs).toEqual([dirKey("a", "/one")]);
		expect(t.projects).toEqual([projectKey("a", "/r")]);
		expect(t.projectDirs).toEqual([dirKey("a", "/r/a")]);
		expect(t.groups).toEqual([groupKey("g1"), groupKey("g2")]);
		expect(collectSidebarFoldTargets([])).toEqual({ servers: [], projects: [], standaloneDirs: [], projectDirs: [], groups: [] });
	});

	test("summary: nothing foldable for no, unreachable or empty-folder servers", () => {
		expect(sidebarFoldSummary([], none)).toEqual({ hasFoldable: false, anyExpanded: false });
		expect(sidebarFoldSummary([srv("a", [{ kind: "dir", dir: dir("/e", []) }]), srv("d", [{ kind: "dir", dir: dir("/x") }], false)], { ...none, openDirs: [dirKey("d", "/x")] })).toEqual({ hasFoldable: false, anyExpanded: false });
	});

	test("summary: folders start folded, open ones count as expanded", () => {
		const s = [srv("a", [{ kind: "dir", dir: dir("/one") }])];
		expect(sidebarFoldSummary(s, none)).toEqual({ hasFoldable: true, anyExpanded: false });
		expect(sidebarFoldSummary(s, { ...none, openDirs: [dirKey("a", "/one")] })).toEqual({ hasFoldable: true, anyExpanded: true });
	});

	test("inline checkouts have only a project fold, and no fold at all when pinned empty", () => {
		const rows = (d: DirBlock) => [srv("a", [{ kind: "project", root: "/r", inline: true, dirs: [d] }])];
		const empty = rows(dir("/r", []));
		expect(sidebarFoldSummary(empty, none)).toEqual({ hasFoldable: false, anyExpanded: false });
		expect(collectSidebarFoldTargets(empty).projects).toEqual([]);
		const targets = collectSidebarFoldTargets(rows(dir("/r")));
		expect(targets.projects).toEqual([projectKey("a", "/r")]);
		expect(targets.projectDirs).toEqual([]);
	});

	test("summary: a project is expanded unless folded", () => {
		const s = [srv("a", [{ kind: "project", root: "/r", dirs: [dir("/r/a")] }])];
		expect(sidebarFoldSummary(s, none)).toEqual({ hasFoldable: true, anyExpanded: true });
		expect(sidebarFoldSummary(s, { ...none, folded: [projectKey("a", "/r")] })).toEqual({ hasFoldable: true, anyExpanded: false });
	});

	test("summary: a folded server hides its open project and folder", () => {
		const s = [srv("a", [{ kind: "project", root: "/r", dirs: [dir("/r/a")] }, { kind: "dir", dir: dir("/one") }])];
		expect(sidebarFoldSummary(s, { folded: ["a"], openDirs: [dirKey("a", "/one")] })).toEqual({ hasFoldable: true, anyExpanded: false });
	});
});
