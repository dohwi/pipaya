import { expect, test } from "bun:test";
import { indexFolderLabels, indexProjectLabels } from "../src/lib/sidebar-labels";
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
