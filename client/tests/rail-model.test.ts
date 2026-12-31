import { describe, expect, test } from "bun:test";
import type { Activity } from "../src/lib/activity";
import type { DirBlock, Tab } from "../src/lib/nav";
import type { RepoMap } from "../src/lib/projects";
import { compactInitials, dirActive, dirLabel, dirsCount, dirsState, dirsTotal, gitDisplayRoot, memberActive, memberLabel, projectCur, projectExpandedInRail, projectHomeDir, projectLabel, projectShown, railInitial, railServerVisible, type RailView } from "../src/lib/rail-model";

const sess = (id: string): Tab => ({ kind: "session", id, session: { id } as never });
const term = (id: string): Tab => ({ kind: "terminal", id, terminal: { id } as never });
const group = (id: string, members: string[]): Tab => ({ kind: "group", id, group: { id, name: id } as never, members: members.map((m) => ({ id: m }) as never) });
const dir = (path: string, ...tabs: Tab[]): DirBlock => ({ path, tabs });
const HOME = "/home/u";

describe("railInitial", () => {
	test("first letter, upper-cased", () => expect(railInitial("app")).toBe("A"));
	test("Hangul and astral characters stay whole", () => {
		expect(railInitial("한글")).toBe("한");
		expect(railInitial("😀x")).toBe("😀");
	});
	test("blank gives ?", () => {
		expect(railInitial("")).toBe("?");
		expect(railInitial("   ")).toBe("?");
	});
	test("leading space is skipped", () => expect(railInitial("  b")).toBe("B"));
});

describe("compactInitials", () => {
	test("a path-like name uses its last segment", () => {
		expect(compactInitials("tmp/dev/workspace/shop-web")).toBe("SW");
		expect(compactInitials("tmp/dev/data")).toBe("D");
		expect(compactInitials("feat/x")).toBe("X");
		expect(compactInitials("pkg/a")).toBe("A");
		expect(compactInitials("shop-web/")).toBe("SW");
	});
	test("ASCII hyphen-separated words give their first two initials", () => {
		expect(compactInitials("shop-web")).toBe("SW");
		expect(compactInitials("shop-api")).toBe("SA");
		expect(compactInitials("empty-pinned")).toBe("EP");
		expect(compactInitials("a-b-c")).toBe("AB");
		expect(compactInitials("v2-api")).toBe("VA");
	});
	test("one word or one segment keeps a whole code point", () => {
		expect(compactInitials("docs")).toBe("D");
		expect(compactInitials("블로그")).toBe("블");
		expect(compactInitials("😀x")).toBe("😀");
		expect(compactInitials("-web")).toBe("W");
		expect(compactInitials("")).toBe("?");
	});
});

describe("labels", () => {
	test("standalone: custom name wins, else leaf", () => {
		expect(dirLabel("/home/u/work/app", HOME)).toEqual({ name: "app", initial: "A" });
		expect(dirLabel("/home/u/work/app", HOME, "블로그")).toEqual({ name: "블로그", initial: "블" });
		expect(dirLabel("/home/u/work/app", HOME, "   ")).toEqual({ name: "app", initial: "A" });
		expect(dirLabel(HOME, HOME).initial).toBe("~");
	});
	test("git members read as their branch; detached uses the folder name; subpath uses the path below", () => {
		const repos: RepoMap = {
			"/r": { root: "/r", top: "/r", branch: "feat/x", main: true },
			"/r-wt": { root: "/r", top: "/r-wt", branch: null },
			"/r/pkg/a": { root: "/r", top: "/r", branch: "main", main: true },
		};
		expect(memberLabel("/r", HOME, { git: true, repos })).toEqual({ name: "feat/x", initial: "X" });
		expect(memberLabel("/r-wt", HOME, { git: true, repos })).toEqual({ name: "r-wt", initial: "RW" });
		expect(memberLabel("/r/pkg/a", HOME, { git: true, repos })).toEqual({ name: "pkg/a", initial: "A" });
	});
	test("git member initials stay compact and distinguishing", () => {
		const repos: RepoMap = {
			"/w": { root: "/w", top: "/w", branch: "tmp/dev/data/workspace/shop-web", main: true },
			"/a": { root: "/w", top: "/a", branch: "shop-api" },
			"/d": { root: "/w", top: "/d", branch: "docs" },
			"/e": { root: "/w", top: "/e", branch: "empty-pinned" },
			"/h": { root: "/w", top: "/h", branch: "블로그" },
			"/s": { root: "/w", top: "/s", branch: "😀x" },
		};
		const shown = ["/w", "/a", "/d", "/e", "/h", "/s"].map((p) => memberLabel(p, HOME, { git: true, repos }));
		expect(shown).toEqual([
			{ name: "tmp/dev/data/workspace/shop-web", initial: "SW" },
			{ name: "shop-api", initial: "SA" },
			{ name: "docs", initial: "D" },
			{ name: "empty-pinned", initial: "EP" },
			{ name: "블로그", initial: "블" },
			{ name: "😀x", initial: "😀" },
		]);
		expect(new Set(shown.map((l) => l.initial)).size).toBe(shown.length);
	});
	test("manual siblings with the same prefix stay distinct", () => {
		const initials = ["shop-web", "shop-api"].map(name => memberLabel(`/r/${name}`, HOME, { git: false, repos: {} }).initial);
		expect(initials).toEqual(["SW", "SA"]);
	});
	test("custom dir name beats the branch; manual members use leaf", () => {
		const repos: RepoMap = { "/r": { root: "/r", top: "/r", branch: "dev" } };
		expect(memberLabel("/r", HOME, { git: true, repos, customName: "Main" })).toEqual({ name: "Main", initial: "M" });
		expect(memberLabel("/r", HOME, { git: true, repos, customName: "  " })).toEqual({ name: "dev", initial: "D" });
		expect(memberLabel("/home/u/missing", HOME, { git: true, repos })).toEqual({ name: "missing", initial: "M" });
		expect(memberLabel("/r", HOME, { git: false, repos })).toEqual({ name: "r", initial: "R" });
	});
	test("git project: custom name, else short name with leaf initial", () => {
		const dirs = [dir("/home/u/work/app")];
		const repos: RepoMap = {};
		expect(projectLabel({ root: "/home/u/work/app", dirs, repos, home: HOME })).toEqual({ name: "work/app", initial: "A" });
		expect(projectLabel({ root: "/home/u/work/app", dirs, repos, home: HOME, customName: "Zed" })).toEqual({ name: "Zed", initial: "Z" });
		expect(projectLabel({ root: "/home/u/work/app", dirs, repos, home: HOME, customName: "  " })).toEqual({ name: "work/app", initial: "A" });
	});
	test("symlinked main checkout keeps its visible path", () => {
		const repos: RepoMap = { "/home/u/link/app": { root: "/real/app", top: "/home/u/link/app", branch: "main", main: true } };
		const dirs = [dir("/home/u/link/app")];
		expect(gitDisplayRoot("/real/app", dirs, repos)).toBe("/home/u/link/app");
		expect(projectLabel({ root: "/real/app", dirs, repos, home: HOME }).name).toBe("link/app");
	});
	test("manual project: its name, else first folder's leaf", () => {
		const dirs = [dir("/home/u/x/api")];
		expect(projectLabel({ root: "manual:1", dirs, repos: {}, home: HOME, manualName: "Backend" })).toEqual({ name: "Backend", initial: "B" });
		expect(projectLabel({ root: "manual:1", dirs, repos: {}, home: HOME })).toEqual({ name: "api", initial: "A" });
		expect(projectLabel({ root: "manual:1", dirs, repos: {}, home: HOME, manualName: "   " })).toEqual({ name: "api", initial: "A" });
		expect(projectLabel({ root: "manual:1", dirs: [], repos: {}, home: HOME }).initial).toBe("?");
	});
});

describe("projectHomeDir", () => {
	test("git: sole visible checkout, else main checkout, bare top or display root", () => {
		const repos: RepoMap = {
			"/r": { root: "/r", top: "/r", branch: "main", main: true },
			"/r-wt": { root: "/r", top: "/r-wt", branch: "x", main: false },
		};
		expect(projectHomeDir({ root: "/r", dirs: [dir("/r-wt"), dir("/r")], repos, manualDirs: [] })).toBe("/r");
		const bare: RepoMap = { "/b/wt": { root: "/b/.bare", top: "/b/wt", branch: "x", main: false, bare: true } };
		expect(projectHomeDir({ root: "/b/.bare", dirs: [dir("/b/wt")], repos: bare, manualDirs: [] })).toBe("/b/wt");
		expect(projectHomeDir({ root: "/r", dirs: [dir("/r-wt")], repos: { "/r-wt": repos["/r-wt"] }, manualDirs: [] })).toBe("/r-wt");
		const symlinked: RepoMap = { "/link/app": { root: "/real/app", top: "/link/app", branch: "main", main: true } };
		expect(projectHomeDir({ root: "/real/app", dirs: [dir("/link/app")], repos: symlinked, manualDirs: [] })).toBe("/link/app");
		expect(projectHomeDir({ root: "/b/repo.git", dirs: [dir("/b/wt")], repos: {}, manualDirs: [] })).toBe("/b/wt");
		expect(projectHomeDir({ root: "/b/.bare", dirs: [dir("/b/wt")], repos: {}, manualDirs: [] })).toBe("/b/wt");
	});
	test("manual: explicit manualWorkdir wins, else first explicit folder that is listed", () => {
		expect(projectHomeDir({ root: "manual:1", dirs: [dir("/a"), dir("/b")], repos: {}, manualDirs: ["/a", "/b"], manualWorkdir: "/b" })).toBe("/b");
		expect(projectHomeDir({ root: "manual:1", dirs: [dir("/a"), dir("/b")], repos: {}, manualDirs: ["/a", "/b"], manualWorkdir: "/mono" })).toBe("/mono");
		expect(projectHomeDir({ root: "manual:1", dirs: [dir("/a"), dir("/b")], repos: {}, manualDirs: ["/b", "/a"] })).toBe("/a");
		expect(projectHomeDir({ root: "manual:1", dirs: [dir("/a")], repos: {}, manualDirs: ["/gone"] })).toBe("/gone");
		expect(projectHomeDir({ root: "manual:1", dirs: [], repos: {}, manualDirs: [], serverRoot: "/srv" })).toBe("/srv");
		expect(projectHomeDir({ root: "manual:1", dirs: [], repos: {}, manualDirs: [] })).toBe(".");
	});
});

describe("activity", () => {
	const state: Record<string, Activity> = { a: "working", b: "done", c: "idle", d: "asking", e: "failed" };
	test("urgency picks the most urgent over all folders", () => {
		expect(dirsState([dir("/1", sess("a"))], state)).toBe("working");
		expect(dirsState([dir("/1", sess("a")), dir("/2", sess("b"))], state)).toBe("done");
		expect(dirsState([dir("/1", sess("b")), dir("/2", sess("e"))], state)).toBe("failed");
		expect(dirsState([dir("/1", sess("e")), dir("/2", sess("d"))], state)).toBe("asking");
		expect(dirsState([dir("/1", sess("c")), dir("/2")], state)).toBe("idle");
		expect(dirsState([dir("/1", sess("zzz"))], state)).toBe("idle");
	});
	test("pane totals include split and terminal panes; badges count only the most urgent state", () => {
		const d = dir("/1", group("g", ["a", "b", "c"]), sess("d"), term("t1"));
		expect(dirsCount([d], state)).toBe(1);
		expect(dirsTotal([d])).toBe(5);
		expect(dirsCount([d, dir("/2", sess("f"))], { ...state, f: "asking" })).toBe(2);
		expect(dirsCount([dir("/x")], state)).toBe(0);
	});
});

describe("server visibility", () => {
	test("pinned-only servers (blocks, no tabs) show; unreachable and empty do not", () => {
		expect(railServerVisible("online", 1)).toBe(true);
		expect(railServerVisible("checking", 2)).toBe(true);
		expect(railServerVisible("online", 0)).toBe(false);
		expect(railServerVisible("offline", 3)).toBe(false);
		expect(railServerVisible("unauthorized", 3)).toBe(false);
		expect(railServerVisible("incompatible", 3)).toBe(false);
	});
});

describe("active states", () => {
	const dirs = [dir("/a"), dir("/b")];
	const v = (o: Partial<RailView> = {}): RailView => ({ graphOpen: false, current: true, activeDirPath: "/a", stripCount: 1, tabProject: null, ...o });
	test("folder active only on the current server and not in the graph", () => {
		expect(dirActive(v(), "/a")).toBe(true);
		expect(dirActive(v(), "/b")).toBe(false);
		expect(dirActive(v({ current: false }), "/a")).toBe(false);
		expect(dirActive(v({ graphOpen: true }), "/a")).toBe(false);
	});
	test("folded project is current when any member is open", () => {
		expect(projectCur(v(), dirs)).toBe(true);
		expect(projectCur(v({ activeDirPath: "/z" }), dirs)).toBe(false);
		expect(projectCur(v({ graphOpen: true }), dirs)).toBe(false);
		expect(projectCur(v({ current: false }), dirs)).toBe(false);
	});
	test("shown needs the project in the strip with more than one folder", () => {
		const tp = { serverId: "s", root: "/r" };
		expect(projectShown(v({ tabProject: tp, stripCount: 2 }), "s", "/r", dirs)).toBe(true);
		expect(projectShown(v({ tabProject: tp, stripCount: 1 }), "s", "/r", dirs)).toBe(false);
		expect(projectShown(v({ tabProject: tp, stripCount: 2 }), "s", "/other", dirs)).toBe(false);
		expect(projectShown(v({ tabProject: tp, stripCount: 2 }), "t", "/r", dirs)).toBe(false);
		expect(projectShown(v({ tabProject: null, stripCount: 2 }), "s", "/r", dirs)).toBe(false);
		expect(projectShown(v({ tabProject: tp, stripCount: 2, graphOpen: true }), "s", "/r", dirs)).toBe(false);
		expect(projectShown(v({ tabProject: tp, stripCount: 2, current: false }), "s", "/r", dirs)).toBe(false);
	});
	test("a member is not active while its project is shown; workdir fallback is the caller's activeDirPath", () => {
		expect(memberActive(v(), "/a", false)).toBe(true);
		expect(memberActive(v(), "/a", true)).toBe(false);
		expect(memberActive(v({ activeDirPath: "/b" }), "/a", false)).toBe(false);
	});
	test("collapsed rail expands only the currently focused project", () => {
		expect(projectExpandedInRail(v({ activeDirPath: "/a" }), dirs)).toBe(true);
		expect(projectExpandedInRail(v({ activeDirPath: "/b" }), dirs)).toBe(true);
		expect(projectExpandedInRail(v({ activeDirPath: "/other" }), dirs)).toBe(false);
		expect(projectExpandedInRail(v({ current: false }), dirs)).toBe(false);
		expect(projectExpandedInRail(v({ graphOpen: true }), dirs)).toBe(false);
	});
});
