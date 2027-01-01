import { describe, expect, it } from "bun:test";
import { pane, splitAt } from "../src/lib/layout";
import { nestedCloseIds, sidebarDirs, tabTree, underOf, type BlockOpts, type DirBlock } from "../src/lib/nav";
import { collectSidebarFoldTargets, dirKey, groupKey, listingAction, nestKey, projectKey, rowFolds, rowMenuEntries } from "../src/lib/sidebar-model";
import { placeMark } from "../src/lib/projects";
import { stepRowTarget } from "../src/lib/step-session";
import type { Group, Session } from "../src/lib/types";

const s = (id: string, cwd: string, listedUnder?: string, activeDir: string | null = null): Session => ({ id, title: id, cwd, activeDir, listedUnder, createdAt: id.charCodeAt(0) }) as unknown as Session;
const view = (sessions: Session[], groups: Group[] = [], o: BlockOpts = {}) =>
	sidebarDirs(sessions, groups, [], o).map((d) => [d.path, tabTree(d.tabs).map(({ tab, nested }) => (nested.length ? `${tab.id}(${nested.map((x) => x.id)})` : tab.id)).join(" ")]);
const split = { id: "g", name: "g", layout: splitAt(pane("a"), "a", "x", "right"), createdAt: 1 } as unknown as Group;

describe("conversations made by another one", () => {
	const a = s("a", "/app"), b = s("b", "/app-b", "a"), c = s("c", "/app-c", "a");

	it("are listed under it, whatever folder they work in, right after it", () => {
		expect(view([c, s("d", "/app"), b, a])).toEqual([["/app", "a(b,c) d"]]);
	});
	it("stay with it when its agent moves to another worktree, and it stays in its own folder", () => {
		// The row still comes from the folder the conversation was made in; only `workDir` follows the move.
		expect(view([s("a", "/app", undefined, "/app-x"), b])).toEqual([["/app", "a(b)"]]);
		expect(view([s("a", "/app", undefined, "/app-x")])).toEqual([["/app", "a"]]);
		expect(view([s("a", "/app", undefined, "/app-x"), s("b", "/app", "a"), s("c", "/app-c", "a")])).toEqual([["/app", "a(b,c)"]]);
	});
	it("return to their own folders once it is gone", () => expect(view([b, c])).toEqual([["/app-b", "b"], ["/app-c", "c"]]));
	it("are one level deep, also through a chain", () => expect(view([a, b, s("d", "/app-d", "b")])).toEqual([["/app", "a(b,d)"]]));
	it("ignore a loop", () => expect(view([s("a", "/1", "b"), s("b", "/2", "a")])).toEqual([["/1", "a"], ["/2", "b"]]));
	it("stay where the user put them: pinned, or in a split tab", () => {
		expect(view([a, b, c], [], { pinnedTabs: ["b"] })).toEqual([["/app", "a(c)"], ["/app-b", "b"]]);
		const g = { ...split, layout: splitAt(pane("b"), "b", "x", "right") } as Group;
		expect(view([a, b, c, s("x", "/app-b")], [g])).toEqual([["/app-b", "g"], ["/app", "a(c)"]]); // folders by their oldest tab
	});
	it("hang under the split tab their maker is in", () => expect(view([a, b, s("x", "/app")], [split])).toEqual([["/app", "g(b)"]]));
	it("show in their own folder when a search leaves their maker out", () => expect(view([a, b], [], { match: (x) => x.id === "b" })).toEqual([["/app-b", "b"]]));
	it("keep a pinned folder they work in, empty", () => expect(view([a, b], [], { keep: ["/app-b"] })).toEqual([["/app", "a(b)"], ["/app-b", ""]]));
	it("follow the hand-set order among themselves only", () => {
		const [dir] = sidebarDirs([a, b, c, s("d", "/app")], [], [], { tabOrder: ["c", "d", "b", "a"] });
		expect(dir!.tabs.map((x) => x.id)).toEqual(["d", "a", "c", "b"]);
		expect(underOf(dir!.tabs, "c")).toBe("a");
		expect(underOf(dir!.tabs, "d")).toBeUndefined();
	});
	it("fold with it: skipped by previous / next, and by fold-all's keys", () => {
		const dirs = sidebarDirs([a, b, s("d", "/app")], []);
		const step = (folded: string[]) => stepRowTarget([{ id: "s", dirs }], folded, () => false, { server: "s", id: "a" }, 1)?.id;
		expect(step([])).toBe("b");
		expect(step([nestKey("a")])).toBe("d");
		const keys = (d: typeof dirs) => collectSidebarFoldTargets([{ serverId: "s", reachable: true, blocks: d.map((dir) => ({ kind: "dir" as const, dir })) }]).groups;
		expect(keys(dirs)).toEqual([nestKey("a")]);
		expect(keys(sidebarDirs([a, b, s("x", "/app")], [split]))).toEqual([groupKey("g")]);
	});
});

describe("closing an open conversation", () => {
	const dirs = (sessions: Session[], groups: Group[] = [], o: BlockOpts = {}) => sidebarDirs(sessions, groups, [], o);
	const forked = (id: string, cwd: string, parentId: string, listedUnder?: string) => ({ ...s(id, cwd, listedUnder), parentId }) as Session;

	it("closes the rows the sidebar lists under it, in sidebar order, and nothing for a leaf or an unknown id", () => {
		const d = dirs([s("a", "/app"), s("b", "/app-b", "a"), s("c", "/app-c", "a"), s("d", "/app")]);
		expect(nestedCloseIds(d, "a")).toEqual(["b", "c"]);
		expect(nestedCloseIds(d, "d")).toEqual([]);
		expect(nestedCloseIds(d, "gone")).toEqual([]);
	});

	it("follows listedUnder, never the fork's parentId", () => {
		const d = dirs([s("a", "/app"), s("x", "/app"), forked("b", "/app-b", "a", "x"), forked("c", "/app-c", "a", "a")]);
		expect(nestedCloseIds(d, "a")).toEqual(["c"]);
		expect(nestedCloseIds(d, "x")).toEqual(["b"]);
		expect(nestedCloseIds(dirs([s("a", "/app"), forked("b", "/app-b", "a")]), "a")).toEqual([]);
	});

	it("closes deeper rows before the row they are listed under", () => {
		const d = dirs([s("a", "/app"), s("b", "/app-b", "a"), s("c", "/app-c", "a"), s("e", "/app-e", "b")]);
		expect(d[0]!.tabs.map((t) => t.id)).toEqual(["a", "b", "c", "e"]); // one level in the sidebar
		expect(nestedCloseIds(d, "a")).toEqual(["e", "b", "c"]);
		expect(nestedCloseIds(d, "b")).toEqual(["e"]);
	});

	it("closes each branch of the same host, its own rows with it", () => {
		const d = dirs([s("h", "/h"), s("a", "/a", "h"), s("a1", "/a1", "a"), s("b", "/b", "h"), s("b1", "/b1", "b")]);
		expect(nestedCloseIds(d, "h")).toEqual(["a1", "b1", "a", "b"]);
		expect(nestedCloseIds(d, "a")).toEqual(["a1"]);
		expect(nestedCloseIds(d, "b")).toEqual(["b1"]);
	});

	it("leaves rows the user placed by hand: pinned, separately listed, scheduled", () => {
		const pinned = dirs([s("a", "/app"), s("b", "/app-b", "a"), s("c", "/app-c", "a")], [], { pinnedTabs: ["b"] });
		expect(nestedCloseIds(pinned, "a")).toEqual(["c"]);
		expect(nestedCloseIds(pinned, "b")).toEqual([]);
		// a pinned conversation holds the rows listed under it, even though the link above it points elsewhere
		const own = dirs([s("a", "/app"), s("b", "/app-b", "a"), s("d", "/app-d", "b")], [], { pinnedTabs: ["b"] });
		expect(own.flatMap((x) => x.tabs).map((t) => t.id)).toEqual(["a", "b", "d"]);
		expect(nestedCloseIds(own, "b")).toEqual(["d"]);
		expect(nestedCloseIds(own, "a")).toEqual([]);
		expect(nestedCloseIds(dirs([s("a", "/app"), { ...s("b", "/app-b", "a"), scheduled: true }]), "a")).toEqual([]);
	});

	it("closes only the given pane's rows in a split tab", () => {
		const g = { ...split, layout: splitAt(pane("a"), "a", "x", "right") } as Group;
		const d = dirs([s("a", "/app"), s("x", "/app"), s("b", "/app-b", "a"), s("c", "/app-c", "x")], [g]);
		expect(d[0]!.tabs.map((t) => t.id)).toEqual(["g", "b", "c"]);
		expect(nestedCloseIds(d, "a")).toEqual(["b"]);
		expect(nestedCloseIds(d, "x")).toEqual(["c"]);
	});

	it("stops on a loop and closes a row listed twice once", () => {
		const row = (id: string, listedUnder: string, under: string) => ({ kind: "session" as const, id, session: s(id, "/x", listedUnder), under });
		const loop: DirBlock = {
			path: "/x",
			tabs: [{ kind: "session", id: "h", session: s("h", "/x") }, row("a", "b", "h"), row("b", "a", "h"), row("a", "b", "h"), row("c", "h", "h")],
		};
		expect(nestedCloseIds([loop], "h")).toEqual(["c"]);
		const self: DirBlock = { path: "/x", tabs: [{ kind: "session", id: "h", session: s("h", "/x") }, row("a", "a", "h")] };
		expect(nestedCloseIds([self], "h")).toEqual([]);
	});
});

it("a nested row names its branch, or its folder outside git", () => {
	const repo = { root: "/app", top: "/app-b", branch: "feat/settings-api" };
	expect(placeMark("/app-b", repo)).toEqual({ icon: "fork", text: "settings-api", title: "feat/settings-api · /app-b" });
	expect(placeMark("/app-b/server", repo).text).toBe("settings-api");
	expect(placeMark("/notes", null)).toMatchObject({ icon: "folder", text: "notes" });
});

it("only a nested row's menu offers to list it separately", () => {
	const act = { renameTab() {}, renameGroup() {}, closeSession() {}, closeTerminal() {} };
	const icons = (x: object) => rowMenuEntries({ kind: "session", x: { id: "b", title: "b" } }, { ...act, ...x }).map((e) => e.icon);
	expect(icons({})).not.toContain("unlink");
	expect(icons({ listSeparately() {} })).toContain("unlink");
});

it("offers nesting on another host, detaching on the current host, and leaves pinned and split tabs alone", () => {
	const dirs = sidebarDirs([s("a", "/"), s("b", "/b", "a"), s("c", "/")], []);
	const [a, b, c] = dirs[0]!.tabs;
	const lookup = (id: string) => dirs[0]!.tabs.find(t => t.id === id && t.kind === "session");
	const session = (id: string) => { const t = lookup(id); return t?.kind === "session" ? t.session : undefined; };
	const pinned = sidebarDirs([s("a", "/"), s("b", "/b", "a")], [], [], { pinnedTabs: ["b"] });
	expect(listingAction(a, pinned.find(d => d.path === "/b")!.tabs[0]!, false, session)).toBeNull();
	expect(listingAction(b, a!, false, session)).toBe("detach");
	expect(listingAction(b, c!, false, session)).toBe("nest");
	expect(listingAction(c, a!, false, session)).toBe("nest");
	expect(listingAction(c, a!, true, session)).toBeNull();
	expect(listingAction(a, b!, false, session)).toBeNull();
	expect(listingAction(a, a!, false, session)).toBeNull();
	expect(listingAction({ kind: "group", id: "g", members: [], group: split }, c!, false, session)).toBeNull();
});

it("reveals only the destination of a move, including a moved workdir row and a folded project on undo", () => {
	const a = s("a", "/app"), b = s("b", "/b", undefined, "/tree");
	const dirs = sidebarDirs([a, b], []);
	expect(dirs.map((d) => d.path)).toEqual(["/app", "/b"]);
	expect(rowFolds("srv", dirs.map(dir => ({ kind: "dir", dir })), dirs, "b")).toEqual({
		servers: ["srv"], projects: [], standaloneDirs: [dirKey("srv", "/b")], projectDirs: [], groups: [],
	});
	const nested = sidebarDirs([a, { ...b, listedUnder: "a" }], []);
	expect(rowFolds("srv", [{ kind: "project", root: "/repo", dirs: nested }], nested, "b")).toEqual({
		servers: ["srv"], projects: [projectKey("srv", "/repo")], standaloneDirs: [], projectDirs: [dirKey("srv", "/app")], groups: [nestKey("a")],
	});
	const grouped = sidebarDirs([a, s("x", "/app"), { ...b, listedUnder: "a" }], [split]);
	expect(rowFolds("srv", [], grouped, "b")?.groups).toEqual([groupKey("g")]);
	expect(rowFolds("srv", [], dirs, "closed")).toBeNull();
});
