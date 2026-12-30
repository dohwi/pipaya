/**
 * `sidebarTree`: the rows of `projectBlocks`, with two rules on top — a lone folder of a repository is still a project at
 * its repository root, and non-repository siblings share an unlisted parent header (`parent: true`) where their
 * first folder stands. Hand-made projects still win, and a folder taken out of its project keeps its own row.
 */
import { describe, expect, test } from "bun:test";
import { applyDirDrop, moveProjectBlock, includeClosedMembers } from "../src/lib/dir-drop";
import { loadRunes } from "./compile-runes";
import { indexProjectLabels } from "../src/lib/sidebar-labels";
import type { DirBlock } from "../src/lib/nav";
import { projectHomeDir, sidebarTree, type ProjectOverrides, type RepoMap } from "../src/lib/projects";

const tab = (id: string) => ({ kind: "session", id, session: { id } }) as never;
const dir = (path: string, ...ids: string[]): DirBlock => ({ path, tabs: ids.map(tab) });
const checkout = (root: string, top: string, branch: string | null, main: boolean) => ({ root, top, branch, main });

type Block = ReturnType<typeof sidebarTree>[number];
type ProjectBlock = Extract<Block, { kind: "project" }>;
const isParentBlock = (b: Block): b is ProjectBlock & { parent: true } => b.kind === "project" && b.parent === true;

const norm = (path: string) => path.replace(/\\/g, "/");

/** Rows by shape: the bare path of a folder row, `G:` git project, `P:` parent group, `M:` hand-made one (root separators normalized, so a Windows group reads `C:/w`). */
const shape = (blocks: readonly Block[]) =>
	blocks.map((b) => {
		if (b.kind === "dir") return b.dir.path;
		const tag = b.manual ? "M" : b.parent ? "P" : "G";
		return `${tag}:${norm(b.root)}[${b.dirs.map((d) => d.path).join(",")}]`;
	});

const parentGroup = (blocks: readonly Block[]): ProjectBlock | null => blocks.find(isParentBlock) ?? null;

/** A folder of a repository: `main` marks the repository's main checkout, not a linked worktree. */
const repo: RepoMap = {
	"/w/app": checkout("/w/app", "/w/app", "main", true),
	"/w/app-x": checkout("/w/app", "/w/app-x", "feat/x", false),
	"/w/app/client": checkout("/w/app", "/w/app", "main", true),
	"/w/api": checkout("/w/api", "/w/api", "main", true),
	"/w/api-x": checkout("/w/api", "/w/api-x", "feat/api", false),
	"/w/notes": null,
	"/m/docs": null,
};
const rows = [dir("/w/notes", "n"), dir("/w/app-x", "x"), dir("/w/api", "b"), dir("/w/app", "a"), dir("/w/app/client", "c"), dir("/m/docs", "d"), dir("/w/api-x", "y")];

describe("sidebarTree precedence", () => {
	test("repositories and hand-made projects retain their members", () => {
		expect(shape(sidebarTree(rows, repo))).toEqual(["/w/notes", "G:/w/app[/w/app,/w/app-x,/w/app/client]", "G:/w/api[/w/api,/w/api-x]", "/m/docs"]);

		// A hand-made project keeps its explicit order and inherits the worktrees of the repository it holds
		const over: ProjectOverrides = { projects: [{ id: "p", name: "P", dirs: ["/w/app", "/m/docs"] }] };
		expect(shape(sidebarTree(rows, repo, over))).toEqual(["/w/notes", "M:manual:p[/w/app,/w/app-x,/w/app/client,/m/docs]", "G:/w/api[/w/api,/w/api-x]"]);
	});

	test("a folder taken out of its project keeps a folder row; a hand-made project wins over a parent group", () => {
		const r: RepoMap = { "/w/app": checkout("/w/app", "/w/app", "main", true), "/w/app-x": checkout("/w/app", "/w/app-x", "feat/x", false) };
		expect(shape(sidebarTree([dir("/w/app", "a"), dir("/w/app-x", "x")], r, { ungrouped: ["/w/app-x"] }))).toEqual(["G:/w/app[/w/app]", "/w/app-x"]);

		const plain: RepoMap = { "/s/a": null, "/s/b": null };
		const over: ProjectOverrides = { projects: [{ id: "m", name: "M", dirs: ["/s/a", "/s/b"] }] };
		expect(shape(sidebarTree([dir("/s/a", "1"), dir("/s/b", "2")], plain, over))).toEqual(["M:manual:m[/s/a,/s/b]"]);
	});
});

describe("sidebarTree: a single folder of a repository is a project at its repository root", () => {
	const r: RepoMap = {
		"/w/app": checkout("/w/app", "/w/app", "main", true),
		"/w/app/client": checkout("/w/app", "/w/app", "main", true),
		"/w/app-wt": checkout("/w/app", "/w/app-wt", "feat/wt", false),
	};

	test("the main checkout, a folder inside it, and a linked worktree each head their repository", () => {
		expect(shape(sidebarTree([dir("/w/app", "a")], r))).toEqual(["G:/w/app[/w/app]"]);
		expect(shape(sidebarTree([dir("/w/app/client", "c")], r))).toEqual(["G:/w/app[/w/app/client]"]);
		expect(shape(sidebarTree([dir("/w/app-wt", "w")], r))).toEqual(["G:/w/app[/w/app-wt]"]);
	});

	test("a folder the server has not looked up yet stays a plain folder", () => {
		expect(shape(sidebarTree([dir("/w/unknown", "u")], r))).toEqual(["/w/unknown"]);
		expect(shape(sidebarTree([dir("/w/unknown", "u")], {}))).toEqual(["/w/unknown"]);
	});
});

describe("sidebarTree: folders outside any repository group under their real parent", () => {
	const r: RepoMap = { "/s/a": null, "/s/b": null, "/w/app": checkout("/w/app", "/w/app", "main", true), "/w/notes": null };

	test("siblings become one parent project where the first of them stood", () => {
		const blocks = sidebarTree([dir("/s/a", "1"), dir("/w/app", "m"), dir("/s/b", "2")], r);
		expect(shape(blocks)).toEqual(["P:/s[/s/a,/s/b]", "G:/w/app[/w/app]"]);
		const group = parentGroup(blocks)!;
		expect(group.root).toBe("/s");
		expect(group.parent).toBe(true);
		expect(group.manual).toBeFalsy();
		expect(group.dirs.map((d) => d.path)).toEqual(["/s/a", "/s/b"]);
	});

	test("members keep their listed order; a nested parent is its own root; each group keeps its own slot", () => {
		expect(shape(sidebarTree([dir("/s/b", "2"), dir("/s/a", "1")], r))).toEqual(["P:/s[/s/b,/s/a]"]);
		expect(shape(sidebarTree([dir("/s/a/x", "x"), dir("/s/a/y", "y")], { "/s/a/x": null, "/s/a/y": null }))).toEqual(["P:/s/a[/s/a/x,/s/a/y]"]);
		const two = { "/p/a": null, "/p/b": null, "/q/x": null, "/q/y": null };
		expect(shape(sidebarTree([dir("/p/a", "1"), dir("/q/x", "2"), dir("/p/b", "3"), dir("/q/y", "4")], two))).toEqual(["P:/p[/p/a,/p/b]", "P:/q[/q/x,/q/y]"]);
	});

	test("a lone folder, and folders under different parents, stay standalone", () => {
		expect(shape(sidebarTree([dir("/p/one", "o")], { "/p/one": null }))).toEqual(["/p/one"]);
		expect(shape(sidebarTree([dir("/p/one", "o"), dir("/q/two", "t")], { "/p/one": null, "/q/two": null }))).toEqual(["/p/one", "/q/two"]);
	});

	test("a listed parent is never repeated as a header, even after more children appear", () => {
		const paths = ["/home/u/workspace", "/home/u/workspace/app", "/home/u/workspace/lib"];
		const r = Object.fromEntries(paths.map((p) => [p, null]));
		for (const order of [paths.slice(0, 2), paths, [...paths].reverse()]) {
			expect(shape(sidebarTree(order.map(p => dir(p)), r))).toEqual(order);
		}
	});

	test("only confirmed non-repository siblings count toward the header", () => {
		const dirs = [dir("/s/a"), dir("/s/b"), dir("/s/pending")];
		expect(shape(sidebarTree(dirs, { "/s/a": null }))).toEqual(["/s/a", "/s/b", "/s/pending"]);
		expect(shape(sidebarTree(dirs, r))).toEqual(["P:/s[/s/a,/s/b]", "/s/pending"]);
	});

	test("a repository folder and a plain sister under the same parent are no parent group", () => {
		expect(shape(sidebarTree([dir("/w/notes", "n"), dir("/w/app", "a")], r))).toEqual(["/w/notes", "G:/w/app[/w/app]"]);
	});

	test("an explicitly ungrouped folder keeps its own row and leaves its sister alone", () => {
		const plain: RepoMap = { "/s/a": null, "/s/b": null };
		expect(shape(sidebarTree([dir("/s/a", "1"), dir("/s/b", "2")], plain, { ungrouped: ["/s/b"] }))).toEqual(["/s/a", "/s/b"]);
		expect(shape(sidebarTree([dir("/s/a", "1"), dir("/s/b", "2")], plain, { ungrouped: ["/s/a", "/s/b"] }))).toEqual(["/s/a", "/s/b"]);
	});

	test("Windows siblings group under their parent path", () => {
		const win: RepoMap = { "C:\\w\\app": null, "C:\\w\\docs": null };
		expect(shape(sidebarTree([dir("C:\\w\\docs", "d"), dir("C:\\w\\app", "a")], win))).toEqual(["P:C:/w[C:\\w\\docs,C:\\w\\app]"]);
		expect(shape(sidebarTree([dir("C:\\w\\docs", "d")], win))).toEqual(["C:\\w\\docs"]);
	});
});

describe("projectHomeDir of a parent group", () => {
	const r: RepoMap = { "/s/a": null, "/s/b": null };

	test("starts in the group's first folder, not in the bare parent path", () => {
		const group = parentGroup(sidebarTree([dir("/s/b", "2"), dir("/s/a", "1")], r))!;
		expect(projectHomeDir({ root: group.root, dirs: group.dirs, repos: r, manualDirs: [], parent: true })).toBe("/s/b");
		// Without the flag the bare parent path is all there is to start in
		expect(projectHomeDir({ root: "/s", dirs: [dir("/s/b"), dir("/s/a")], repos: r, manualDirs: [] })).toBe("/s");
	});
});

test("automatic headers use the parent leaf and never add it to membership or saved order", () => {
	const paths = ["/work/home/lab", "/work/home/web", "/work/other/wiki", "/work/other/docs"];
	const repos = Object.fromEntries(paths.map((p) => [p, null]));
	const blocks = sidebarTree(paths.map((path) => dir(path)), repos);
	expect(indexProjectLabels(blocks, [], undefined, () => undefined).get("/work/home")?.name).toBe("home");
	expect(moveProjectBlock(blocks, paths, "/work/home", { id: "project:/work/other", place: "after" }, [])).toEqual([...paths.slice(2), ...paths.slice(0, 2)]);
	const ctx = { blocks, repos, overrides: {}, dirOrder: paths, labelOf: String, projectNameOf: String, newId: () => "combined" };
	const joined = applyDirDrop(ctx, paths[2]!, { id: "project:/work/home", place: "over" });
	expect(joined?.overrides?.projects[0]?.dirs).toEqual(paths.slice(0, 3));
});

const { SidebarState } = await loadRunes<typeof import("../src/lib/sidebar.svelte")>("sidebar.svelte");

for (const git of [false, true]) {
	for (const place of ["before", "after"] as const) {
		test(`reopening a closed ${git ? "checkout" : "sibling"} after moving ${place} another header retains the new order`, () => {
			const visible = ["/s/a", "/s/b", "/w/x", "/w/y"];
			const saved = ["/s/c", ...visible, "/s", "/s/separate", "/s/manual"];
			const repos = Object.fromEntries(saved.map((p) => [p, git && p.startsWith("/s/") ? checkout("/s", p, "dev", false) : null]));
			const over = { ungrouped: ["/s/separate"], projects: [{ id: "m", name: "M", dirs: ["/s/manual", "/other"] }] };
			const tree = (paths: string[]) => sidebarTree(paths.map((path) => dir(path)), repos, over);
			const source = place === "before" ? "/w" : "/s";
			const target = place === "before" ? "/s" : "/w";
			const order = moveProjectBlock(tree(visible), visible, source, { id: `project:${target}`, place }, [])!;
			const placed = includeClosedMembers(order, `project:${source}`, `project:${target}`, saved, repos, over);
			expect(placed).toEqual(["/w/x", "/w/y", "/s/a", "/s/c", "/s/b"]);
			const state = new SidebarState();
			state.dirOrder = { test: saved };
			state.setDirOrder("test", placed);
			expect(state.dirOrder.test).toEqual([...placed, "/s", "/s/separate", "/s/manual"]);
			expect(shape(tree(state.dirOrder.test!.filter(p => p !== "/s")))[0]).toBe("P:/w[/w/x,/w/y]");
		});
	}
}

for (const grouped of [false, true]) {
	for (const place of ["before", "after"] as const) {
		test(`closed siblings keep their slot when a lone folder moves ${place} a ${grouped ? "project" : "folder"} or vice versa`, () => {
			const visible = grouped ? ["/s/a", "/s/b", "/w/x"] : ["/s/a", "/w/x"];
			const saved = ["/s/c", "/w/y", ...visible];
			const repos = Object.fromEntries(saved.map(p => [p, null]));
			const tree = (paths: string[]) => sidebarTree(paths.map(p => dir(p)), repos);
			const blocks = tree(visible);
			const s = grouped ? "project:/s" : "dir:/s/a";
			const source = place === "before" ? "dir:/w/x" : s;
			const drop = { id: place === "before" ? s : "dir:/w/x", place };
			const ctx = { blocks, dirOrder: visible, repos, overrides: {}, labelOf: String, projectNameOf: String };
			const order = source === "project:/s" ? moveProjectBlock(blocks, visible, "/s", drop, []) : applyDirDrop(ctx, source.slice(4), drop)?.dirOrder;
			const placed = includeClosedMembers(order!, source, drop.id, saved, repos, {});
			expect(shape(tree(placed))).toEqual(["P:/w[/w/x,/w/y]", grouped ? "P:/s[/s/a,/s/c,/s/b]" : "P:/s[/s/a,/s/c]"]);
		});
	}
}
