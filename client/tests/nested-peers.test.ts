import { describe, expect, it } from "bun:test";
import { pane, splitAt } from "../src/lib/layout";
import { sidebarDirs, tabTree, underOf, type BlockOpts } from "../src/lib/nav";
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
