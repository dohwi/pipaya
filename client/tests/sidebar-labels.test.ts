import { expect, test } from "bun:test";
import { indexFolderLabels, indexProjectLabels, subsectionLabel } from "../src/lib/sidebar-labels";
import type { SidebarBlock } from "../src/lib/projects";

const dir = (path: string) => ({ path, tabs: [] });
const git = (root: string, ...paths: string[]): SidebarBlock => ({ kind: "project", root, dirs: paths.map(dir) });
const repo = (top: string, branch = "main") => ({ top, root: top, branch });

test("plain names, manual projects and renamed worktrees share one label scope", () => {
	const labels = indexFolderLabels([
		{ kind: "dir", dir: dir("/w/one/app") },
		{ kind: "project", manual: true, root: "manual:a", dirs: [dir("/w/two/app"), dir("/w/two/else")] },
		git("/w/repo", "/w/fork", "/w/repo"),
	], { "/w/two/app": repo("/w/two/app"), "/w/fork": repo("/w/fork"), "/w/repo": repo("/w/repo", "app") }, "/w", path => path === "/w/fork" ? "app" : undefined);
	const group = labels.get("/w/one/app")!.parents;
	expect(group.map(p => p.above)).toEqual(["~/one", "~/two", "~/fork"]);
	expect(labels.get("/w/fork")!.parents).toBe(group);
	expect(labels.get("/w/repo")!.parents).toHaveLength(1);
});

test("branch twins are local to a project; subfolders participate only in subpath shortening", () => {
	const index = indexFolderLabels([git("/a", "/a", "/b", "/a/packages/app"), git("/other", "/other", "/other-wt")], {
		"/a": repo("/a"), "/b": repo("/b"), "/a/packages/app": repo("/a"), "/other": repo("/other"), "/other-wt": null,
	}, undefined, () => undefined);
	expect(index.get("/a")!.parents.map(p => p.path)).toEqual(["/a", "/b"]);
	expect(index.get("/a/packages/app")!.parents).toEqual([]);
	expect(index.get("/a")!.branchNames).toEqual(["main", "main", "packages/app"]);
	expect(index.get("/other")!.branchNames).toEqual(["main"]);
});

test("each folder is looked up once, regardless of the number of other folders", () => {
	const blocks = Array.from({ length: 200 }, (_, i) => ({ kind: "dir" as const, dir: dir(`C:\\dev\\p${i}`) }));
	let calls = 0;
	const index = indexFolderLabels(blocks, {}, "C:\\dev", () => { calls++; return undefined; });
	expect(index.size).toBe(200);
	expect(calls).toBe(200);
});

test("project names are indexed once, with aliases but without manual or standalone folder collisions", () => {
	const roots = Array.from({ length: 1000 }, (_, i) => `/w/${i}/src/app${i}`);
	let reads = 0;
	const manual = { id: "custom", name: "src/app0", dirs: ["/w/x", "/w/y"], workdir: "/w/x" };
	const index = indexProjectLabels([
		...roots.map(root => git(root, root)),
		{ kind: "project", root: "manual:custom", manual: true, dirs: manual.dirs.map(dir) },
		{ kind: "dir", dir: dir("/w/other/src/app0") },
	], [manual], "/w", root => { reads++; return root === roots[1] ? "src/app0" : undefined; });
	expect(reads).toBe(roots.length);
	expect(index.get(roots[0]!)!.parents.map(p => p.above)).toEqual(["~/0", "~/1"]);
	expect(index.get(roots[1]!)!.parents).toBe(index.get(roots[0]!)!.parents);
	expect(index.get(roots[2]!)!.parents).toHaveLength(1);
	expect(index.get("manual:custom")).toEqual({ name: "src/app0", parents: [], manual });
});

test("a nested row reads as its concise path below the top listed ancestor, not as its whole path", () => {
	// `/x/lab` is listed too, yet the header above is `/x`: one sheet of `x` names a place once
	expect(subsectionLabel("/x/lab/icons", "/x")).toBe("lab/icons");
	expect(subsectionLabel("/x/lab/icons", "/x/lab")).toBe("icons");
	expect(subsectionLabel("/x/lab/icons", "/")).toBe("x/lab/icons");
	expect(subsectionLabel("/x/a/b/c", "/x")).toBe("a/b/c");
	expect(subsectionLabel("C:\\x\\lab\\icons", "C:\\x")).toBe("lab/icons");
});

test("a folder outside the ancestor falls back to its alias, else its own last name", () => {
	expect(subsectionLabel("/other/lab/icons", "/x")).toBe("icons");
	expect(subsectionLabel("/other/lab/icons", "/x", "Icons")).toBe("Icons");
	expect(subsectionLabel("/x/lab/icons", "/x/lab/icons", "Icons")).toBe("Icons");
	expect(subsectionLabel("/", "/x")).toBe("/");
});

test("the alias replaces the leaf only, keeping the relative parent", () => {
	expect(subsectionLabel("/x/lab/icons", "/x", "Icons")).toBe("lab/Icons");
	expect(subsectionLabel("/x/lab/icons", "/x", "lab/Icons")).toBe("lab/Icons");
	expect(subsectionLabel("/x/lab/icons", "/x", " ")).toBe("lab/icons");
	expect(subsectionLabel("/x/icons", "/x", "Icons")).toBe("Icons");
	expect(subsectionLabel("/x/lab/icons", "/x", "lab\\Icons")).toBe("lab/Icons");
});

test("prefixes, trailing slashes, Windows case, UNC and root never confuse the ancestor", () => {
	expect(subsectionLabel("/xylophone/lab", "/x")).toBe("lab");
	expect(subsectionLabel("/x/lab/", "/x/")).toBe("lab");
	expect(subsectionLabel("/x", "/x/")).toBe("x");
	expect(subsectionLabel("C:\\Work\\Lab\\Icons", "c:\\work")).toBe("Lab/Icons");
	expect(subsectionLabel("C:\\work\\lab", "C:\\Work\\Lab")).toBe("lab");
	expect(subsectionLabel("C:\\work\\lab", "/x")).toBe("lab");
	expect(subsectionLabel("\\\\host\\share\\lab\\icons", "\\\\HOST\\Share")).toBe("lab/icons");
	expect(subsectionLabel("\\\\host\\share\\lab\\icons", "//host/share/lab")).toBe("icons");
	expect(subsectionLabel("/lab/icons", "/")).toBe("lab/icons");
	expect(subsectionLabel("/", "/")).toBe("/");
	expect(subsectionLabel("", "/x")).toBe("");
});

const nested = (section: string, path: string): SidebarBlock => ({ kind: "dir", dir: dir(`${section}/${path}`), section });

test("a section shows only the nearest parent unless the result would be ambiguous", () => {
	const rows = [nested("/x", "draw"), nested("/x", "lab/icons/tools"), nested("/x", "web/ui/preview"), nested("/x", "app/ui/preview"), nested("/y", "lab/web/ui/preview")];
	const labels = indexFolderLabels(rows, {}, undefined, () => undefined);
	expect(labels.get("/x/draw")?.subsection).toEqual({ full: "draw", prefix: "", name: "draw" });
	expect(labels.get("/x/lab/icons/tools")?.subsection).toEqual({ full: "lab/icons/tools", prefix: "icons/", name: "tools" });
	expect(labels.get("/x/web/ui/preview")?.subsection?.prefix).toBe("web/ui/");
	expect(labels.get("/x/app/ui/preview")?.subsection?.prefix).toBe("app/ui/");
	expect(labels.get("/y/lab/web/ui/preview")?.subsection?.prefix).toBe("ui/");
});

test("shared aliases keep the real names without leaking into other sections or standalone labels", () => {
	const labels = indexFolderLabels([nested("/w", "one"), nested("/w", "two"), nested("/z", "one"), { kind: "dir", dir: dir("/other/one") }], {}, undefined, () => "문서");
	expect(labels.get("/w/one")?.subsection).toEqual({ full: "문서", prefix: "one · ", name: "문서" });
	expect(labels.get("/w/two")?.subsection?.prefix).toBe("two · ");
	expect(labels.get("/z/one")?.subsection?.prefix).toBe("");
	expect(labels.get("/other/one")?.parents).toHaveLength(1);
});
