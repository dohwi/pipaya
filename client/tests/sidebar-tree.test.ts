/** The sidebar reflects listed folders; path ancestry is not project membership. */
import { describe, expect, test } from "bun:test";
import { applyDirDrop, leaveToStandalone, moveProjectBlock, includeClosedMembers, resolveGapDrop, type TopBlockGeometry } from "../src/lib/dir-drop";
import { loadRunes } from "./compile-runes";
import { branchKey, collectSidebarFoldTargets, dirKey, folderDropLine, hiddenByFolder, rowFolds, sidebarFoldSummary } from "../src/lib/sidebar-model";
import { stepRowTarget, stepWorkspaceTarget } from "../src/lib/step-session";
import { sidebarDirs, tabTree, type DirBlock } from "../src/lib/nav";
import type { Session } from "../src/lib/types";
import { flattenBlocks, sidebarTree, withEmptyProjects, type ProjectOverrides, type RepoMap } from "../src/lib/projects";

const tab = (id: string) => ({ kind: "session", id, session: { id } }) as never;
const dir = (path: string, ...ids: string[]): DirBlock => ({ path, tabs: ids.map(tab) });
const checkout = (root: string, top: string, branch: string | null, main: boolean) => ({ root, top, branch, main });

type Block = ReturnType<typeof sidebarTree>[number];
const norm = (path: string) => path.replace(/\\/g, "/");

/** Rows by shape: the bare path of a folder row, `G:` git project, `M:` hand-made one (root separators normalized, so a Windows group reads `C:/w`). */
const shape = (blocks: readonly Block[]) =>
	blocks.map((b) => {
		if (b.kind === "dir") return b.dir.path;
		const tag = b.manual ? "M" : "G";
		return `${tag}:${norm(b.root)}[${b.dirs.map((d) => d.path).join(",")}]`;
	});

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

	test("a folder taken out of its project keeps a folder row; a hand-made project wins over path nesting", () => {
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

const { SidebarState } = await loadRunes<typeof import("../src/lib/sidebar.svelte")>("sidebar.svelte");
const plainTree = (paths: string[], over: ProjectOverrides = {}) => sidebarTree(paths.map(p => dir(p, p)), Object.fromEntries(paths.map(p => [p, null])), over);
const ancestry = (blocks: Block[]) => blocks.map(b => b.kind === "dir" ? [...(b.section ? [b.section] : []), b.dir.path] : [b.root]);

describe("listed folder ancestry", () => {
	const home = "/home/u", work = `${home}/workspace`, app = `${work}/app`, other = `${work}/lib`;
	test("no invented home or sibling header; a real parent appears once with its own tabs before its children", () => {
		expect(ancestry(plainTree([app, other]))).toEqual([[app], [other]]);
		expect(ancestry(plainTree([work, app]))).toEqual([[work], [work, app]]);
		const blocks = plainTree([app, "/outside", other, work, home]);
		expect(ancestry(blocks)).toEqual([["/outside"], [home], [home, app], [home, other], [home, work]]);
		expect(flattenBlocks(blocks).flatMap(d => d.tabs.map(t => t.id))).toEqual(["/outside", home, app, other, work]);
		expect(blocks[1]).toMatchObject({ descendants: [{ path: app }, { path: other }, { path: work }] });
		expect(ancestry(plainTree([app, home]))).toEqual([[home], [home, app]]);
	});
	test("ten listed levels have one section and never hide siblings under intermediate folds", () => {
		const paths = Array.from({ length: 10 }, (_, i) => work + "/x".repeat(i));
		const blocks = plainTree(paths);
		expect(ancestry(blocks)).toEqual([[work], ...paths.slice(1).map(p => [work, p])]);
		expect(blocks.filter(b => hiddenByFolder(b, "s", [branchKey("s", paths[1]!)]))).toHaveLength(0);
		expect(blocks.filter(b => hiddenByFolder(b, "s", [branchKey("s", work)]))).toHaveLength(9);
	});
	test("only a sole checkout combines its branch with the repository heading", () => {
		const r = { [app]: checkout(app, app, "main", true), [other]: checkout(app, other, "feat", false), [work]: checkout(app, home, "main", true) };
		for (const path of [app, other]) expect(sidebarTree([dir(path)], r)[0]).toMatchObject({ kind: "project", inline: true });
		for (const paths of [[app, other], [work]]) expect(sidebarTree(paths.map(p => dir(p)), r)[0]).not.toHaveProperty("inline", true);
	});
	test("path boundaries, drives and UNC shares are respected", () => {
		expect(ancestry(plainTree(["/a", "/ab", "/a/b", "/a/../z", "relative", "relative/c"]))).toEqual([["/a"], ["/a", "/a/b"], ["/ab"], ["/a/../z"], ["relative"], ["relative/c"]]);
		const win = "C:\\Work\\", unc = "\\\\server\\share";
		expect(ancestry(plainTree([win, "c:/work/x", "D:/work/x", unc, `${unc}\\x`]))).toEqual([[win], [win, "c:/work/x"], ["D:/work/x"], [unc], [unc, `${unc}\\x`]]);
	});
	test("unknown, Git, manual and explicitly separate rows never become filesystem children", () => {
		const paths = [work, app, other];
		expect(ancestry(sidebarTree(paths.map(p => dir(p)), { [work]: null, [app]: checkout(app, app, "main", true) }))).toEqual([[work], [app], [other]]);
		expect(ancestry(plainTree(paths, { ungrouped: [app] }))).toEqual([[work], [work, other], [app]]);
		const project = { id: "p", name: "P", dirs: [app, other] };
		expect(shape(plainTree(paths, { projects: [project] }))).toEqual([work, `M:manual:p[${app},${other}]`]);
		expect(shape(withEmptyProjects(plainTree([work, app]), [{...project, dirs: ["/a", "/b"]}], [work, "manual:p", app]))).toEqual([work, app, "M:manual:p[]"]);
	});
	test("a pinned empty parent can fold the entire branch, and reveal opens just the ancestors", () => {
		const blocks = sidebarTree([dir(home), dir(work, "w"), dir(app, "a"), dir(other, "b")], { [home]: null, [work]: null, [app]: null, [other]: null });
		const servers = [{ serverId: "s", reachable: true, blocks }];
		const state = new SidebarState();
		const targets = collectSidebarFoldTargets(servers);
		expect(targets.projects).toEqual([branchKey("s", home)]);
		state.collapseAll(targets);
		expect(sidebarFoldSummary(servers, state).anyExpanded).toBe(false);
		expect(blocks.filter(b => !hiddenByFolder(b, "s", state.folded))).toHaveLength(1);
		state.expandAll(rowFolds("s", blocks, flattenBlocks(blocks), "a")!);
		expect(state.openDirs).toEqual([dirKey("s", app)]);
		expect(state.folded).toEqual([]);
		expect(sidebarFoldSummary(servers, state).anyExpanded).toBe(true);
	});
	test("row and workspace shortcuts skip the hidden subtree, not other servers", () => {
		const blocks = plainTree([work, app, other, "/end"]);
		const band = { id: "s", blocks, dirs: flattenBlocks(blocks) };
		const folds = [branchKey("s", work)];
		const current = { server: "s", id: work };
		expect(stepRowTarget([band], folds, () => true, current, 1)?.id).toBe("/end");
		expect(stepWorkspaceTarget([band], folds, current, 1)?.id).toBe("/end");
		expect(stepWorkspaceTarget([band, {...band, id: "other"}], folds, {server: "other", id: work}, 1)?.id).toBe(app);
	});
	test("bottom escape follows the dragged level even when the last row is a grandchild", () => {
		const paths = ["/x", "/a", "/b", work, other, app, `${app}/src`];
		const over = { projects: [{ id: "p", name: "P", dirs: ["/a", "/b"] }] };
		const blocks = plainTree(paths, over);
		const topBlocks: TopBlockGeometry[] = blocks.map((b, i) => ({
			hit: b.kind === "dir" ? { kind: "dir", path: b.dir.path } : { kind: "project", root: b.root, folded: false },
			top: i * 32, bottom: i * 32 + 32, headerRect: { top: i * 32, bottom: i * 32 + 32, height: 32 },
		}));
		const drop = (dragPath: string) => resolveGapDrop({ blocks, repos: {}, dragPath, topBlocks, y: 300 });
		for (const source of ["/x", "/a"]) expect(drop(source)).toEqual({ id: `dir:${work}`, place: "after" });
		expect(drop(other)).toEqual({ id: `dir:${app}/src`, place: "after" });
		expect(drop(`${app}/src`)).toBeNull();
		expect(folderDropLine(blocks, "s", [], work)).toBe(`${app}/src`);
		expect(folderDropLine(blocks, "s", [branchKey("s", app)], work)).toBe(`${app}/src`);
		expect(folderDropLine(blocks, "s", [branchKey("s", work)], work)).toBe(work);
	});
	test("leaving a project restores ordinary nesting unless pulled out to a root slot", () => {
		const over = { projects: [{ id: "p", name: "P", dirs: [app, other] }] };
		const blocks = plainTree([work, app, other], over);
		const project = blocks[1]!;
		if (project.kind !== "project") throw new Error("missing project");
		const repos = { [work]: null, [app]: null, [other]: null };
		expect(leaveToStandalone(over, app, project, blocks, repos).ungrouped).toEqual([]);
		expect(leaveToStandalone(over, app, project, blocks, repos, true).ungrouped).toEqual([app]);
	});
	test("sibling drags preserve ancestry; a cross-level edge does not silently change membership", () => {
		const paths = [work, app, "/end", other];
		const ctx = { blocks: plainTree(paths), dirOrder: paths, repos: Object.fromEntries(paths.map(p => [p, null])), overrides: {}, labelOf: String, projectNameOf: String, newId: () => "p" };
		const order = applyDirDrop(ctx, other, { id: `dir:${app}`, place: "before" })!.dirOrder!;
		expect(shape(plainTree(order))).toEqual([work, other, app, "/end"]);
		expect(applyDirDrop(ctx, app, { id: "dir:/end", place: "after" })).toBeNull();
		expect(applyDirDrop(ctx, app, { id: "dir:/end", place: "over" })?.overrides?.projects[0]?.dirs).toEqual(["/end", app]);
	});
});

/** A conversation listed under another one (`listedUnder`), all in one folder so only the nesting moves them. */
const row = (id: string, listedUnder?: string, createdAt = 0): Session => ({ id, title: id, cwd: "/w", activeDir: null, listedUnder, createdAt }) as unknown as Session;
const chain = (n: number) => Array.from({ length: n }, (_, i) => row(`n${i}`, i ? `n${i - 1}` : undefined, i));
/** `id` plus how many rows are listed right under it. */
const nestedShape = (tabs: DirBlock["tabs"]) => tabTree(tabs).map(({ tab, nested }) => tab.id + (nested.length ? `(${nested.length})` : ""));
const underOfTab = (tabs: DirBlock["tabs"]) => tabs.map((t) => (t.kind === "session" ? t.under : "group"));

describe("nested rows resolve their host once per folder list", () => {
	test("a long chain nests one level deep, right after its host and in creation order", () => {
		const rows = sidebarDirs(chain(500), []);
		expect(rows.map((d) => d.path)).toEqual(["/w"]);
		expect(rows[0]!.tabs.map((t) => t.id)).toEqual(chain(500).map((s) => s.id));
		expect(underOfTab(rows[0]!.tabs)).toEqual([undefined, ...Array<string>(499).fill("n0")]);
		expect(nestedShape(rows[0]!.tabs)[0]).toBe("n0(499)");
		expect(nestedShape(rows[0]!.tabs)).toHaveLength(1);
	});

	test("a loop leaves every row in its folder, also for a chain running into it", () => {
		const rows = sidebarDirs([row("a", "c"), row("b", "a"), row("c", "b"), row("x", "a"), row("y", "x")], []);
		const tabs = rows.flatMap((d) => d.tabs);
		expect(tabs.map((t) => t.id)).toEqual(["a", "b", "c", "x", "y"]);
		expect(underOfTab(tabs)).toEqual([undefined, undefined, undefined, undefined, undefined]);
	});

	test("a chain cut at a missing row keeps the nearest listed row above it", () => {
		const rows = sidebarDirs([row("r1", "ghost"), row("r2", "r1"), row("r3", "r2")], []);
		expect(rows[0]!.tabs.map((t) => t.id)).toEqual(["r1", "r2", "r3"]);
		expect(underOfTab(rows[0]!.tabs)).toEqual([undefined, "r1", "r1"]);
		expect(nestedShape(rows[0]!.tabs)).toEqual(["r1(2)"]);
	});

	test("a pinned row holds the rows under it and stops the walk above it", () => {
		const rows = sidebarDirs([row("a"), row("b", "a"), row("c", "b")], [], [], { pinnedTabs: ["b"] });
		expect(rows[0]!.tabs.map((t) => t.id)).toEqual(["b", "c", "a"]);
		expect(underOfTab(rows[0]!.tabs)).toEqual([undefined, "b", undefined]);
	});

	test("a search that leaves the host out still lists the row in its own folder", () => {
		const rows = sidebarDirs(chain(50), [], [], { match: (s) => s.id === "n49" });
		expect(rows.map((d) => d.path)).toEqual(["/w"]);
		expect(underOfTab(rows[0]!.tabs)).toEqual([undefined]);
	});
});

for (const place of ["before", "after"] as const) {
	test(`a moved Git header keeps its position ${place} a real parent when a checkout reopens`, () => {
		const visible = ["/s/a", "/w", "/w/x"];
		const saved = ["/s/c", ...visible, "/s/separate"];
		const repos = Object.fromEntries(saved.map(p => [p, p.startsWith("/s/") ? checkout("/s", p, "dev", false) : null]));
		const over = { ungrouped: ["/s/separate"] };
		const tree = (paths: string[]) => sidebarTree(paths.map(path => dir(path)), repos, over);
		const source = place === "before" ? "dir:/w" : "project:/s";
		const drop = { id: place === "before" ? "project:/s" : "dir:/w", place };
		const ctx = { blocks: tree(visible), dirOrder: visible, repos, overrides: over, labelOf: String, projectNameOf: String };
		const order = place === "before" ? applyDirDrop(ctx, "/w", drop)?.dirOrder : moveProjectBlock(ctx.blocks, visible, "/s", drop, []);
		const state = new SidebarState();
		state.dirOrder = { test: saved };
		state.setDirOrder("test", includeClosedMembers(order!, source, drop.id, saved, repos, over));
		expect(shape(tree(state.dirOrder.test!))).toEqual(["/w", "/w/x", "G:/s[/s/a,/s/c]", "/s/separate"]);
	});
}
