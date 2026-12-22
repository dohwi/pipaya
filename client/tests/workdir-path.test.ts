import { describe, expect, test } from "bun:test";
import { workdirKey, isAbs, isWinAbs, sepOf, trimSep, absoluteWorkdir, breadcrumbs, cdArgOf, cdCompletion, cdHint, cdRowsOf, cdTab, commonPrefix, expandHome, filterDirs, relativeToRoot, splitTyped, tabComplete, typedMatches } from "../src/lib/workdir-path";

const ctx = { root: "/home/u/workspace", home: "/home/u" };

describe("expandHome", () => {
	test("expands ~ and ~/x only", () => {
		expect(expandHome("~", "/home/u")).toBe("/home/u");
		expect(expandHome("~/work/a", "/home/u/")).toBe("/home/u/work/a");
		expect(expandHome("~bob/x", "/home/u")).toBe("~bob/x");
		expect(expandHome("a/~/b", "/home/u")).toBe("a/~/b");
		expect(expandHome("~/x", undefined)).toBe("~/x");
	});
});

describe("cdArgOf", () => {
	test("reads the argument of /cd", () => {
		expect(cdArgOf("/cd ~/wo")).toBe("~/wo");
		expect(cdArgOf("/cd ")).toBe("");
		expect(cdArgOf("/cd")).toBeNull();
		expect(cdArgOf("/cdx a")).toBeNull();
		expect(cdArgOf("/cd a\nb")).toBeNull();
	});
});

describe("cdHint", () => {
	test("home", () => {
		expect(cdHint("~", ctx)).toEqual({ dir: "/home/u", prefix: "~/", filter: "" });
		expect(cdHint("~/wo", ctx)).toEqual({ dir: "/home/u", prefix: "~/", filter: "wo" });
		expect(cdHint("~/workspace/pi", ctx)).toEqual({ dir: "/home/u/workspace", prefix: "~/workspace/", filter: "pi" });
		expect(cdHint("~/", { root: ctx.root })).toBeNull();
	});
	test("absolute", () => {
		expect(cdHint("/", ctx)).toEqual({ dir: "/", prefix: "/", filter: "" });
		expect(cdHint("/etc/ng", ctx)).toEqual({ dir: "/etc", prefix: "/etc/", filter: "ng" });
	});
	test("relative to the workspace root", () => {
		expect(cdHint("", ctx)).toEqual({ dir: "/home/u/workspace", prefix: "", filter: "" });
		expect(cdHint("pr", ctx)).toEqual({ dir: "/home/u/workspace", prefix: "", filter: "pr" });
		expect(cdHint("./a/b", ctx)).toEqual({ dir: "/home/u/workspace/a", prefix: "./a/", filter: "b" });
		expect(cdHint("../x", ctx)).toBeNull();
	});
});

describe("filterDirs / commonPrefix", () => {
	const e = [".git", "pipaya", "pipaya-wiki", "app", "Pipe"].map((name) => ({ name }));
	test("hides dot folders unless typed", () => {
		expect(filterDirs(e, "").map((x) => x.name)).toEqual(["pipaya", "pipaya-wiki", "app", "Pipe"]);
		expect(filterDirs(e, ".g").map((x) => x.name)).toEqual([".git"]);
	});
	test("prefix matches first, then contains", () => {
		expect(filterDirs(e, "pip").map((x) => x.name)).toEqual(["pipaya", "pipaya-wiki", "Pipe"]);
		expect(filterDirs(e, "ap").map((x) => x.name)).toEqual(["app"]);
		expect(filterDirs(e, "ya").map((x) => x.name)).toEqual(["pipaya", "pipaya-wiki"]);
	});
	test("common prefix", () => {
		expect(commonPrefix(["pipaya", "pipaya-wiki"])).toBe("pipaya");
		expect(commonPrefix([])).toBe("");
	});
});

describe("typing a path", () => {
	test("the directory to list and the part to filter by", () => {
		expect(splitTyped("/a/b/par")).toEqual({ dir: "/a/b", part: "par" });
		expect(splitTyped("/a/b/")).toEqual({ dir: "/a/b", part: "" });
		expect(splitTyped("/par")).toEqual({ dir: "/", part: "par" });
		expect(splitTyped("par")).toEqual({ dir: "", part: "par" });
	});
	test("breadcrumbs climb from the root", () => {
		expect(breadcrumbs("/")).toEqual([{ name: "/", path: "/" }]);
		expect(breadcrumbs("/a/b")).toEqual([{ name: "/", path: "/" }, { name: "a", path: "/a" }, { name: "b", path: "/a/b" }]);
		expect(breadcrumbs("")).toEqual([{ name: "/", path: "/" }]);
	});
	test("workspace entries become absolute", () => {
		expect(absoluteWorkdir("/x", "/w")).toBe("/x");
		expect(absoluteWorkdir(".", "/w")).toBe("/w");
		expect(absoluteWorkdir("a/b", "/w")).toBe("/w/a/b");
		expect(absoluteWorkdir(".", undefined)).toBe("");
	});
	test("matches only filter once the list belongs to the folder being typed", () => {
		const list = [{ name: "src" }, { name: "Spec" }, { name: "docs" }];
		expect(typedMatches(list, "/w/s", "/w").map((d) => d.name)).toEqual(["src", "Spec"]);
		expect(typedMatches(list, "/w/s", "/other").length).toBe(3);
		expect(typedMatches(list, "/w/", "/w").length).toBe(3);
	});
});

describe("Tab completion", () => {
	test("the only match is finished with a slash", () => {
		expect(tabComplete("/w", ["src"], undefined)).toEqual({ text: "/w/src/", whole: true });
	});
	test("several matches complete to their shared start and stay open", () => {
		expect(tabComplete("/w", ["src", "srv"], undefined)).toEqual({ text: "/w/sr", whole: false });
	});
	test("a highlighted folder wins and is finished", () => {
		expect(tabComplete("/w", ["src", "srv"], "srv")).toEqual({ text: "/w/srv/", whole: true });
	});
	test("at the root there is no doubled slash", () => {
		expect(tabComplete("/", ["etc"], undefined)).toEqual({ text: "/etc/", whole: true });
	});
});

describe("the /cd menu", () => {
	const target = { dir: "/w", prefix: "~/w/", filter: "s" };
	const listed = [{ name: "src" }, { name: "docs" }, { name: "scripts" }, { name: ".git" }];
	test("rows are the listing filtered by what is typed", () => {
		expect(cdRowsOf(target, listed, "/w").map((d) => d.name)).toEqual(["src", "scripts", "docs"]);
	});
	test("a listing of another folder shows nothing, and so does no target", () => {
		expect(cdRowsOf(target, listed, "/other")).toEqual([]);
		expect(cdRowsOf(target, listed, null)).toEqual([]);
		expect(cdRowsOf(null, listed, "/w")).toEqual([]);
	});
	test("at most a hundred rows", () => {
		const many = Array.from({ length: 150 }, (_, i) => ({ name: `d${i}` }));
		expect(cdRowsOf({ dir: "/w", prefix: "", filter: "" }, many, "/w")).toHaveLength(100);
	});
	test("completing a folder keeps the typed prefix and ends with a slash", () => {
		expect(cdCompletion(target, "src")).toBe("~/w/src/");
		expect(cdCompletion(null, "src")).toBe("src/");
	});
	test("Tab: arrows or a single match complete that row", () => {
		expect(cdTab(target, ["src", "scripts"], true)).toEqual({ do: "row" });
		expect(cdTab(target, ["src"], false)).toEqual({ do: "row" });
	});
	test("Tab: several matches extend to their shared start, else complete the row", () => {
		expect(cdTab({ ...target, filter: "" }, ["src", "srv"], false)).toEqual({ do: "text", text: "~/w/sr" });
		expect(cdTab({ ...target, filter: "sr" }, ["src", "srv"], false)).toEqual({ do: "row" });
	});
	test("Tab with no target does nothing", () => {
		expect(cdTab(null, ["a"], false)).toEqual({ do: "none" });
	});
});

describe("Windows paths", () => {
	test("detects drive and UNC paths", () => {
		expect(isWinAbs("C:\\Users\\a")).toBe(true);
		expect(isWinAbs("c:/x")).toBe(true);
		expect(isWinAbs("\\\\host\\share")).toBe(true);
		expect(isWinAbs("/home/u")).toBe(false);
		expect(isAbs("/home/u")).toBe(true);
		expect(isAbs("proj/a")).toBe(false);
		expect(sepOf("C:\\x")).toBe("\\");
		expect(sepOf("/x")).toBe("/");
	});
	test("trimSep keeps roots", () => {
		expect(trimSep("C:\\a\\b\\")).toBe("C:\\a\\b");
		expect(trimSep("C:\\")).toBe("C:\\");
		expect(trimSep("C:\\a/")).toBe("C:\\a");
		expect(trimSep("/")).toBe("/");
		expect(trimSep("/a//")).toBe("/a");
	});
	test("splitTyped handles both separators", () => {
		expect(splitTyped("C:\\Users\\do")).toEqual({ dir: "C:\\Users", part: "do" });
		expect(splitTyped("C:\\Users\\")).toEqual({ dir: "C:\\Users", part: "" });
		expect(splitTyped("C:\\x")).toEqual({ dir: "C:\\", part: "x" });
		expect(splitTyped("C:/Users/a")).toEqual({ dir: "C:/Users", part: "a" });
	});
	test("tabComplete uses the path's separator", () => {
		expect(tabComplete("C:\\Users", ["alice"], undefined)).toEqual({ text: "C:\\Users\\alice\\", whole: true });
		expect(tabComplete("C:\\", ["Users"], undefined).text).toBe("C:\\Users\\");
	});
});

describe("relativeToRoot", () => {
	test("a folder under the root is relative, the root itself is '.', anything else is kept", () => {
		expect(relativeToRoot("/w/proj/a", "/w")).toBe("proj/a");
		expect(relativeToRoot("/w", "/w")).toBe(".");
		expect(relativeToRoot("/other", "/w")).toBe("/other");
		expect(relativeToRoot("/wx/a", "/w")).toBe("/wx/a");
		expect(relativeToRoot("/w/a", null)).toBe("/w/a");
	});
	test("Windows roots match either slash and any letter case", () => {
		expect(relativeToRoot("c:/Work/Proj", "C:\\work\\")).toBe("Proj");
		expect(relativeToRoot("C:\\work", "C:\\work")).toBe(".");
		expect(relativeToRoot("D:\\x", "C:\\work")).toBe("D:\\x");
	});
});

test("worktree lookup recognizes Git-style Windows paths but preserves POSIX case", () => {
	expect(workdirKey("D:/Code/topic/")).toBe(workdirKey("d:\\Code\\topic"));
	expect(workdirKey("/code/topic")).not.toBe(workdirKey("/Code/topic"));
});
