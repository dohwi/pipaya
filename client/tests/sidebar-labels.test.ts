import { expect, test } from "bun:test";
import { indexFolderLabels } from "../src/lib/sidebar-labels";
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
