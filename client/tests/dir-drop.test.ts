import { describe, expect, test } from "bun:test";
import { applyDirDrop, leaveToStandalone, moveManualProject, resolveDirDrop, resolveGapDrop, type DirDropContext, type TopBlockGeometry } from "../src/lib/dir-drop";
import type { DirBlock } from "../src/lib/nav";
import { isManualRoot, projectBlocks, withEmptyProjects, type ProjectOverrides, type RepoMap, type SidebarBlock } from "../src/lib/projects";

const tab = (id: string) => ({ kind: "session", id, session: { id } }) as never;
const dir = (path: string, ...ids: string[]): DirBlock => ({ path, tabs: ids.map(tab) });
const repo = (root: string, top: string, branch: string | null) => ({ root, top, branch });

const RECT = { top: 100, bottom: 132, height: 32 }; // 32px row: before < 108.96, over [108.96, 123.04], after > 123.04

const shape = (blocks: readonly SidebarBlock[]) =>
	blocks.map((b) => (b.kind === "dir" ? b.dir.path : `${b.manual ? "M" : "G"}:${b.root}[${b.dirs.map((d) => d.path).join(",")}]`));

/** Apply a drop result onto an in-memory sidebar state and return the resulting rendered blocks. */
function runDrop(
	dirs: DirBlock[],
	repos: RepoMap,
	over: ProjectOverrides,
	dragPath: string,
	drop: NonNullable<ReturnType<typeof resolveDirDrop>>,
	id = "new1",
) {
	const blocks = projectBlocks(dirs, repos, over);
	const ctx: DirDropContext = {
		blocks,
		dirOrder: dirs.map((d) => d.path),
		repos,
		overrides: over,
		labelOf: (p) => p.slice(p.lastIndexOf("/") + 1),
		projectNameOf: (r) => (r.startsWith("manual:") ? (over.projects?.find((p) => `manual:${p.id}` === r)?.name ?? r) : r.slice(r.lastIndexOf("/") + 1)),
		newId: () => id,
	};
	const res = applyDirDrop(ctx, dragPath, drop);
	if (!res) return { res, blocks, over, dirs };
	const byPath = new Map(dirs.map((d) => [d.path, d]));
	const nextDirs = res.dirOrder ? res.dirOrder.map((p) => byPath.get(p)!) : dirs;
	const nextOver = res.overrides ?? over;
	return { res, blocks: projectBlocks(nextDirs, repos, nextOver), over: nextOver, dirs: nextDirs };
}

describe("resolveDirDrop", () => {
	test("plain folder over plain folder splits into before / over / after and skips adjacent in-place edges", () => {
		const blocks = projectBlocks([dir("/a"), dir("/b"), dir("/c")], {});
		// /a over /b: top edge is in-place (null), middle merges, bottom edge reorders after /b
		expect(resolveDirDrop({ blocks, repos: {}, dragPath: "/a", hit: { kind: "dir", path: "/b" }, y: 102, headerRect: RECT })).toBeNull();
		expect(resolveDirDrop({ blocks, repos: {}, dragPath: "/a", hit: { kind: "dir", path: "/b" }, y: 116, headerRect: RECT })).toEqual({ id: "dir:/b", place: "over" });
		expect(resolveDirDrop({ blocks, repos: {}, dragPath: "/a", hit: { kind: "dir", path: "/b" }, y: 130, headerRect: RECT })).toEqual({ id: "dir:/b", place: "after" });
		// /a over /c: top edge is not adjacent so before is valid
		expect(resolveDirDrop({ blocks, repos: {}, dragPath: "/a", hit: { kind: "dir", path: "/c" }, y: 102, headerRect: RECT })).toEqual({ id: "dir:/c", place: "before" });
		// self is always null
		expect(resolveDirDrop({ blocks, repos: {}, dragPath: "/a", hit: { kind: "dir", path: "/a" }, y: 116, headerRect: RECT })).toBeNull();
	});

	test("hovering below an expanded folder's header always targets `after` (never merges)", () => {
		const blocks = projectBlocks([dir("/a"), dir("/b"), dir("/c")], {});
		expect(resolveDirDrop({ blocks, repos: {}, dragPath: "/a", hit: { kind: "dir", path: "/b" }, y: 180, headerRect: RECT })).toEqual({ id: "dir:/b", place: "after" });
		// /b over /a's tab list is in-place (`after` /a where /b already sits) -> null
		expect(resolveDirDrop({ blocks, repos: {}, dragPath: "/b", hit: { kind: "dir", path: "/a" }, y: 180, headerRect: RECT })).toBeNull();
	});

	test("folders in the same project never show `over` and split 50/50 for reorder", () => {
		const over: ProjectOverrides = { projects: [{ id: "p1", name: "P1", dirs: ["/a", "/b", "/c"] }] };
		const blocks = projectBlocks([dir("/a"), dir("/b"), dir("/c")], {}, over);
		// /a -> /c middle-top (112 < 116) = before, middle-bottom (120 > 116) = after
		expect(resolveDirDrop({ blocks, repos: {}, dragPath: "/a", hit: { kind: "dir", path: "/c" }, y: 112, headerRect: RECT })).toEqual({ id: "dir:/c", place: "before" });
		expect(resolveDirDrop({ blocks, repos: {}, dragPath: "/a", hit: { kind: "dir", path: "/c" }, y: 120, headerRect: RECT })).toEqual({ id: "dir:/c", place: "after" });
		// adjacent in-place within same project -> null
		expect(resolveDirDrop({ blocks, repos: {}, dragPath: "/a", hit: { kind: "dir", path: "/b" }, y: 104, headerRect: RECT })).toBeNull();
	});

	test("git project pins main checkout first: dragging main or before main within the same git project is blocked", () => {
		const repos: RepoMap = {
			"/r": repo("/r", "/r", "main"),
			"/r-1": repo("/r", "/r-1", "f1"),
			"/r-2": repo("/r", "/r-2", "f2"),
		};
		const blocks = projectBlocks([dir("/r"), dir("/r-1"), dir("/r-2")], repos);
		expect(resolveDirDrop({ blocks, repos, dragPath: "/r", hit: { kind: "dir", path: "/r-2" }, y: 125, headerRect: RECT })).toBeNull();
		expect(resolveDirDrop({ blocks, repos, dragPath: "/r-2", hit: { kind: "dir", path: "/r" }, y: 105, headerRect: RECT })).toBeNull();
		expect(resolveDirDrop({ blocks, repos, dragPath: "/r-2", hit: { kind: "dir", path: "/r" }, y: 125, headerRect: RECT })).toEqual({ id: "dir:/r", place: "after" });
		expect(resolveDirDrop({ blocks, repos, dragPath: "/r-2", hit: { kind: "dir", path: "/r-1" }, y: 105, headerRect: RECT })).toEqual({ id: "dir:/r-1", place: "before" });
	});

	test("project header hit-testing distinguishes folded vs expanded and own vs external folders", () => {
		const over: ProjectOverrides = { projects: [{ id: "p1", name: "P1", dirs: ["/a", "/b"] }] };
		const blocks = projectBlocks([dir("/x"), dir("/a"), dir("/b"), dir("/y")], {}, over);
		// External /y over expanded project header: top = before, middle & bottom = over (join)
		expect(resolveDirDrop({ blocks, repos: {}, dragPath: "/y", hit: { kind: "project", root: "manual:p1", folded: false }, y: 102, headerRect: RECT })).toEqual({ id: "project:manual:p1", place: "before" });
		expect(resolveDirDrop({ blocks, repos: {}, dragPath: "/y", hit: { kind: "project", root: "manual:p1", folded: false }, y: 116, headerRect: RECT })).toEqual({ id: "project:manual:p1", place: "over" });
		expect(resolveDirDrop({ blocks, repos: {}, dragPath: "/y", hit: { kind: "project", root: "manual:p1", folded: false }, y: 130, headerRect: RECT })).toEqual({ id: "project:manual:p1", place: "over" });
		// External /x over folded project header: top = in-place (null), middle = over, bottom = after
		expect(resolveDirDrop({ blocks, repos: {}, dragPath: "/x", hit: { kind: "project", root: "manual:p1", folded: true }, y: 102, headerRect: RECT })).toBeNull();
		expect(resolveDirDrop({ blocks, repos: {}, dragPath: "/x", hit: { kind: "project", root: "manual:p1", folded: true }, y: 116, headerRect: RECT })).toEqual({ id: "project:manual:p1", place: "over" });
		expect(resolveDirDrop({ blocks, repos: {}, dragPath: "/x", hit: { kind: "project", root: "manual:p1", folded: true }, y: 130, headerRect: RECT })).toEqual({ id: "project:manual:p1", place: "after" });
		// Own member /b over its own project header: top half = before (pull out above project), bottom half = null
		expect(resolveDirDrop({ blocks, repos: {}, dragPath: "/b", hit: { kind: "project", root: "manual:p1", folded: false }, y: 105, headerRect: RECT })).toEqual({ id: "project:manual:p1", place: "before" });
		expect(resolveDirDrop({ blocks, repos: {}, dragPath: "/b", hit: { kind: "project", root: "manual:p1", folded: false }, y: 125, headerRect: RECT })).toBeNull();
		// Below project header without atBottom (e.g. 1px seam right under header) stays null
		expect(resolveDirDrop({ blocks, repos: {}, dragPath: "/x", hit: { kind: "project", root: "manual:p1", folded: false }, y: 133, headerRect: RECT })).toBeNull();
		// Below project children (atBottom: true) targets top-level `after` the project, respecting adjacent in-place no-ops
		expect(resolveDirDrop({ blocks, repos: {}, dragPath: "/x", hit: { kind: "project", root: "manual:p1", folded: false, atBottom: true }, y: 200, headerRect: RECT })).toEqual({ id: "project:manual:p1", place: "after" });
		expect(resolveDirDrop({ blocks, repos: {}, dragPath: "/y", hit: { kind: "project", root: "manual:p1", folded: false, atBottom: true }, y: 200, headerRect: RECT })).toBeNull();
		expect(resolveDirDrop({ blocks, repos: {}, dragPath: "/b", hit: { kind: "project", root: "manual:p1", folded: false, atBottom: true }, y: 200, headerRect: RECT })).toEqual({ id: "project:manual:p1", place: "after" });
	});
});

describe("resolveGapDrop", () => {
	test("maps inter-block gaps, top margin, and bottom escape strip to top-level placements outside projects", () => {
		const over: ProjectOverrides = { projects: [{ id: "p1", name: "P1", dirs: ["/a", "/b"] }] };
		const blocks = projectBlocks([dir("/x"), dir("/a"), dir("/b"), dir("/y")], {}, over);
		const topBlocks: TopBlockGeometry[] = [
			{ hit: { kind: "dir", path: "/x" }, top: 100, bottom: 132, headerRect: { top: 100, bottom: 132, height: 32 } },
			{ hit: { kind: "project", root: "manual:p1", folded: false }, top: 136, bottom: 241, headerRect: { top: 136, bottom: 168, height: 32 } },
			{ hit: { kind: "dir", path: "/y" }, top: 245, bottom: 277, headerRect: { top: 245, bottom: 277, height: 32 } },
		];

		// Gap between /x and P1: dragging /y moves between them; dragging /b pulls /b out between them; dragging /x is in-place (null)
		expect(resolveGapDrop({ blocks, repos: {}, dragPath: "/y", topBlocks, y: 134 })).toEqual({ id: "dir:/x", place: "after" });
		expect(resolveGapDrop({ blocks, repos: {}, dragPath: "/b", topBlocks, y: 134 })).toEqual({ id: "dir:/x", place: "after" });
		expect(resolveGapDrop({ blocks, repos: {}, dragPath: "/x", topBlocks, y: 134 })).toBeNull();

		// Gap between expanded P1 and /y: dragging /x lands outside P1 (project after); dragging /b pulls /b out after P1; dragging /y is in-place (null)
		expect(resolveGapDrop({ blocks, repos: {}, dragPath: "/x", topBlocks, y: 243 })).toEqual({ id: "project:manual:p1", place: "after" });
		expect(resolveGapDrop({ blocks, repos: {}, dragPath: "/b", topBlocks, y: 243 })).toEqual({ id: "project:manual:p1", place: "after" });
		expect(resolveGapDrop({ blocks, repos: {}, dragPath: "/y", topBlocks, y: 243 })).toBeNull();

		// Top margin above first block & bottom strip below last block
		expect(resolveGapDrop({ blocks, repos: {}, dragPath: "/y", topBlocks, y: 98 })).toEqual({ id: "dir:/x", place: "before" });
		expect(resolveGapDrop({ blocks, repos: {}, dragPath: "/x", topBlocks, y: 98 })).toBeNull();
		expect(resolveGapDrop({ blocks, repos: {}, dragPath: "/x", topBlocks, y: 290 })).toEqual({ id: "dir:/y", place: "after" });
		expect(resolveGapDrop({ blocks, repos: {}, dragPath: "/y", topBlocks, y: 290 })).toBeNull();

		// Exact top/bottom boundary pixels (DOM hit-boxes have exclusive bottom)
		expect(resolveGapDrop({ blocks, repos: {}, dragPath: "/y", topBlocks, y: 100 })).toEqual({ id: "dir:/x", place: "before" });
		expect(resolveGapDrop({ blocks, repos: {}, dragPath: "/x", topBlocks, y: 277 })).toEqual({ id: "dir:/y", place: "after" });

		// Empty list or y strictly inside a block returns null
		expect(resolveGapDrop({ blocks, repos: {}, dragPath: "/x", topBlocks: [], y: 120 })).toBeNull();
		expect(resolveGapDrop({ blocks, repos: {}, dragPath: "/x", topBlocks, y: 180 })).toBeNull();
	});

	test("pulling a project's earliest member out to before/after keeps the project anchored ahead of interleaved folders", () => {
		// Raw order [a, x, b, c] with P=[a, b, c] renders as [P[a,b,c], x].
		const over: ProjectOverrides = { projects: [{ id: "p1", name: "P1", dirs: ["/a", "/b", "/c"] }] };
		const dirs = [dir("/a"), dir("/x"), dir("/b"), dir("/c")];
		const blocks = projectBlocks(dirs, {}, over);
		expect(shape(blocks)).toEqual(["M:manual:p1[/a,/b,/c]", "/x"]);
		const topBlocks: TopBlockGeometry[] = [
			{ hit: { kind: "project", root: "manual:p1", folded: false }, top: 100, bottom: 205, headerRect: { top: 100, bottom: 132, height: 32 } },
			{ hit: { kind: "dir", path: "/x" }, top: 209, bottom: 241, headerRect: { top: 209, bottom: 241, height: 32 } },
		];

		// Drop /a into the gap directly after P -> [P[b,c], /a, /x], NOT [/x, P[b,c], /a]
		const afterDrop = resolveGapDrop({ blocks, repos: {}, dragPath: "/a", topBlocks, y: 207 });
		expect(afterDrop).toEqual({ id: "project:manual:p1", place: "after" });
		const afterApplied = runDrop(dirs, {}, over, "/a", afterDrop!);
		expect(shape(afterApplied.blocks)).toEqual(["M:manual:p1[/b,/c]", "/a", "/x"]);

		// Drop /a onto the top half of P's header (before P) -> [/a, P[b,c], /x], NOT [/x, /a, P[b,c]]
		const beforeDrop = resolveDirDrop({ blocks, repos: {}, dragPath: "/a", hit: { kind: "project", root: "manual:p1", folded: false }, y: 105, headerRect: { top: 100, bottom: 132, height: 32 } });
		expect(beforeDrop).toEqual({ id: "project:manual:p1", place: "before" });
		const beforeApplied = runDrop(dirs, {}, over, "/a", beforeDrop!);
		expect(shape(beforeApplied.blocks)).toEqual(["/a", "M:manual:p1[/b,/c]", "/x"]);

		// Same for a 2-member project [a, b] with interleaved raw [a, x, b]: dissolves cleanly ahead of /x
		const twoOver: ProjectOverrides = { projects: [{ id: "p2", name: "P2", dirs: ["/a", "/b"] }] };
		const twoDirs = [dir("/a"), dir("/x"), dir("/b")];
		const twoAfter = runDrop(twoDirs, {}, twoOver, "/a", { id: "project:manual:p2", place: "after" });
		expect(twoAfter.over.projects).toEqual([]);
		expect(shape(twoAfter.blocks)).toEqual(["/b", "/a", "/x"]);
	});

	test("git project gap drops and interleaved pull-out with pinned main checkout (#557)", () => {
		const repos: RepoMap = {
			"/repo": { ...repo("/repo", "/repo", "main"), main: true },
			"/repo-wt": { ...repo("/repo", "/repo-wt", "feat"), main: false },
			"/repo-wt2": { ...repo("/repo", "/repo-wt2", "fix"), main: false },
		};
		// Raw order [wt, u, main] with git project /repo -> rendered [G:/repo[/repo, /repo-wt], /u]
		const dirs2 = [dir("/repo-wt"), dir("/u"), dir("/repo")];
		const blocks2 = projectBlocks(dirs2, repos, {});
		expect(shape(blocks2)).toEqual(["G:/repo[/repo,/repo-wt]", "/u"]);
		const top2: TopBlockGeometry[] = [
			{ hit: { kind: "project", root: "/repo", folded: false }, top: 100, bottom: 173, headerRect: { top: 100, bottom: 132, height: 32 } },
			{ hit: { kind: "dir", path: "/u" }, top: 177, bottom: 209, headerRect: { top: 177, bottom: 209, height: 32 } },
		];

		// Pulling /repo-wt (earliest in raw dirOrder) to gap after git project keeps /repo pinned ahead of /u and dissolves 2-member git project
		const afterDrop = resolveGapDrop({ blocks: blocks2, repos, dragPath: "/repo-wt", topBlocks: top2, y: 175 });
		expect(afterDrop).toEqual({ id: "project:/repo", place: "after" });
		const afterRes = runDrop(dirs2, repos, {}, "/repo-wt", afterDrop!);
		expect(shape(afterRes.blocks)).toEqual(["/repo", "/repo-wt", "/u"]);

		// Pulling /repo-wt to top margin before git project -> [/repo-wt, /repo, /u]
		const beforeDrop = resolveGapDrop({ blocks: blocks2, repos, dragPath: "/repo-wt", topBlocks: top2, y: 98 });
		expect(beforeDrop).toEqual({ id: "project:/repo", place: "before" });
		const beforeRes = runDrop(dirs2, repos, {}, "/repo-wt", beforeDrop!);
		expect(shape(beforeRes.blocks)).toEqual(["/repo-wt", "/repo", "/u"]);

		// Dragging main checkout itself into gap below a 3-member git project pulls main out right after the remaining worktrees
		const dirs3 = [dir("/repo"), dir("/repo-wt"), dir("/repo-wt2"), dir("/u")];
		const blocks3 = projectBlocks(dirs3, repos, {});
		const top3: TopBlockGeometry[] = [
			{ hit: { kind: "project", root: "/repo", folded: false }, top: 100, bottom: 205, headerRect: { top: 100, bottom: 132, height: 32 } },
			{ hit: { kind: "dir", path: "/u" }, top: 209, bottom: 241, headerRect: { top: 209, bottom: 241, height: 32 } },
		];
		const mainOut = resolveGapDrop({ blocks: blocks3, repos, dragPath: "/repo", topBlocks: top3, y: 207 });
		expect(mainOut).toEqual({ id: "project:/repo", place: "after" });
		const mainOutRes = runDrop(dirs3, repos, {}, "/repo", mainOut!);
		expect(shape(mainOutRes.blocks)).toEqual(["G:/repo[/repo-wt,/repo-wt2]", "/repo", "/u"]);

		// Gap between standalone /x (carried) and a folded project below it: afterTop(above) is null, falls back to beforeTop(below) -> null (in-place);
		// when dragging a member of the folded project into the gap above it, afterTop(/x) returns /x after (same slot: pulls member out above project).
		const overF: ProjectOverrides = { projects: [{ id: "pf", name: "PF", dirs: ["/a", "/b"] }] };
		const dirsF = [dir("/x"), dir("/a"), dir("/b")];
		const blocksF = projectBlocks(dirsF, {}, overF);
		const topF: TopBlockGeometry[] = [
			{ hit: { kind: "dir", path: "/x" }, top: 100, bottom: 132, headerRect: { top: 100, bottom: 132, height: 32 } },
			{ hit: { kind: "project", root: "manual:pf", folded: true }, top: 136, bottom: 168, headerRect: { top: 136, bottom: 168, height: 32 } },
		];
		// Dragging /x into gap right below /x and above folded PF -> both afterTop(/x) and beforeTop(PF) are adjacent no-ops (null)
		expect(resolveGapDrop({ blocks: blocksF, repos: {}, dragPath: "/x", topBlocks: topF, y: 134 })).toBeNull();
		// Dragging /a (member of PF) into gap between /x and PF -> afterTop(/x) = dir:/x after (pulls /a out between /x and PF)
		expect(resolveGapDrop({ blocks: blocksF, repos: {}, dragPath: "/a", topBlocks: topF, y: 134 })).toEqual({ id: "dir:/x", place: "after" });
		// Dragging /a into gap when above is another project whose afterTop is null (adjacent), falling back to beforeTop(own project) -> project before
		const overTwo: ProjectOverrides = {
			projects: [
				{ id: "p1", name: "P1", dirs: ["/x", "/y"] },
				{ id: "p2", name: "P2", dirs: ["/a", "/b"] },
			],
		};
		const blocksTwo = projectBlocks([dir("/x"), dir("/y"), dir("/a"), dir("/b")], {}, overTwo);
		const topTwo: TopBlockGeometry[] = [
			{ hit: { kind: "project", root: "manual:p1", folded: true }, top: 100, bottom: 132, headerRect: { top: 100, bottom: 132, height: 32 } },
			{ hit: { kind: "project", root: "manual:p2", folded: false }, top: 136, bottom: 241, headerRect: { top: 136, bottom: 168, height: 32 } },
		];
		expect(resolveGapDrop({ blocks: blocksTwo, repos: {}, dragPath: "/a", topBlocks: topTwo, y: 134 })).toEqual({ id: "project:manual:p1", place: "after" });
	});

	test("bottom escape strip below a trailing expanded project pulls a member out to the very bottom", () => {
		const over: ProjectOverrides = { projects: [{ id: "p1", name: "P1", dirs: ["/a", "/b", "/c"] }] };
		const blocks = projectBlocks([dir("/x"), dir("/a"), dir("/b"), dir("/c")], {}, over);
		const topBlocks: TopBlockGeometry[] = [
			{ hit: { kind: "dir", path: "/x" }, top: 100, bottom: 132, headerRect: { top: 100, bottom: 132, height: 32 } },
			{ hit: { kind: "project", root: "manual:p1", folded: false }, top: 136, bottom: 273, headerRect: { top: 136, bottom: 168, height: 32 } },
		];
		const drop = resolveGapDrop({ blocks, repos: {}, dragPath: "/c", topBlocks, y: 285 });
		expect(drop).toEqual({ id: "project:manual:p1", place: "after" });
		const applied = runDrop([dir("/x"), dir("/a"), dir("/b"), dir("/c")], {}, over, "/c", drop!);
		expect(shape(applied.blocks)).toEqual(["/x", "M:manual:p1[/a,/b]", "/c"]);

		// Same for a 2-folder trailing project: dissolves cleanly and leaves the dragged folder at the bottom
		const two: ProjectOverrides = { projects: [{ id: "p2", name: "P2", dirs: ["/a", "/b"] }] };
		const twoBlocks = projectBlocks([dir("/a"), dir("/b")], {}, two);
		const singleTop: TopBlockGeometry[] = [
			{ hit: { kind: "project", root: "manual:p2", folded: false }, top: 100, bottom: 205, headerRect: { top: 100, bottom: 132, height: 32 } },
		];
		const dropTwo = resolveGapDrop({ blocks: twoBlocks, repos: {}, dragPath: "/a", topBlocks: singleTop, y: 215 });
		expect(dropTwo).toEqual({ id: "project:manual:p2", place: "after" });
		const appliedTwo = runDrop([dir("/a"), dir("/b")], {}, two, "/a", dropTwo!);
		expect(appliedTwo.over.projects).toEqual([]);
		expect(shape(appliedTwo.blocks)).toEqual(["/b", "/a"]);
	});
});

describe("applyDirDrop", () => {
	test("dropping folder A onto folder C merges them into a new hand-made project anchored at C's position", () => {
		const { res, blocks, over } = runDrop([dir("/a"), dir("/b"), dir("/c")], {}, {}, "/a", { id: "dir:/c", place: "over" }, "p9");
		expect(res?.revealRoot).toBe("manual:p9");
		expect(over.projects).toEqual([{ id: "p9", name: "c", dirs: ["/c", "/a"] }]);
		expect(shape(blocks)).toEqual(["/b", "M:manual:p9[/c,/a]"]);
	});

	test("dropping an earlier folder onto a manual project keeps the project in place", () => {
		const init: ProjectOverrides = { projects: [{ id: "p1", name: "P1", dirs: ["/c", "/d"] }] };
		const { blocks, over } = runDrop([dir("/a"), dir("/b"), dir("/c"), dir("/d")], {}, init, "/a", { id: "project:manual:p1", place: "over" });
		expect(over.projects).toEqual([{ id: "p1", name: "P1", dirs: ["/c", "/d", "/a"] }]);
		expect(shape(blocks)).toEqual(["/b", "M:manual:p1[/c,/d,/a]"]);
	});

	test("dropping an external folder between folders inside a manual project inserts at that exact slot", () => {
		const init: ProjectOverrides = { projects: [{ id: "p1", name: "P1", dirs: ["/c", "/d"] }] };
		const { blocks, over } = runDrop([dir("/a"), dir("/b"), dir("/c"), dir("/d")], {}, init, "/a", { id: "dir:/d", place: "before" });
		expect(over.projects).toEqual([{ id: "p1", name: "P1", dirs: ["/c", "/a", "/d"] }]);
		expect(shape(blocks)).toEqual(["/b", "M:manual:p1[/c,/a,/d]"]);
	});

	test("reordering folders within a manual project updates its stored order", () => {
		const init: ProjectOverrides = { projects: [{ id: "p1", name: "P1", dirs: ["/a", "/b", "/c"] }] };
		const { blocks, over } = runDrop([dir("/a"), dir("/b"), dir("/c")], {}, init, "/c", { id: "dir:/a", place: "before" });
		expect(over.projects).toEqual([{ id: "p1", name: "P1", dirs: ["/c", "/a", "/b"] }]);
		expect(shape(blocks)).toEqual(["M:manual:p1[/c,/a,/b]"]);
	});

	test("dropping an unrelated folder onto a git project promotes it into a hand-made project", () => {
		const repos: RepoMap = {
			"/r": repo("/r", "/r", "main"),
			"/r-wt": repo("/r", "/r-wt", "feat"),
			"/notes": null,
		};
		const { res, blocks, over } = runDrop([dir("/notes"), dir("/r"), dir("/r-wt")], repos, {}, "/notes", { id: "project:/r", place: "over" }, "g1");
		expect(res?.revealRoot).toBe("manual:g1");
		expect(over.projects).toEqual([{ id: "g1", name: "r", dirs: ["/r", "/r-wt", "/notes"] }]);
		expect(shape(blocks)).toEqual(["M:manual:g1[/r,/r-wt,/notes]"]);
	});

	test("dropping an ungrouped worktree back onto its git project rejoins without promoting", () => {
		const repos: RepoMap = {
			"/r": repo("/r", "/r", "main"),
			"/r-1": repo("/r", "/r-1", "f1"),
			"/r-2": repo("/r", "/r-2", "f2"),
		};
		const init: ProjectOverrides = { ungrouped: ["/r-2"] };
		const { res, blocks, over } = runDrop([dir("/r-2"), dir("/r"), dir("/r-1")], repos, init, "/r-2", { id: "project:/r", place: "over" }, "unused");
		expect(res?.revealRoot).toBeUndefined();
		expect(over).toEqual({ projects: [], ungrouped: [] });
		expect(shape(blocks)).toEqual(["G:/r[/r,/r-1,/r-2]"]);
	});

	test("pulling a folder out of a 2-folder project dissolves it; a 3-folder project keeps the remaining two", () => {
		const two: ProjectOverrides = { projects: [{ id: "p1", name: "P1", dirs: ["/a", "/b"] }] };
		// Pull /b out onto /x after -> p1 dissolves (only /a left)
		const r1 = runDrop([dir("/a"), dir("/b"), dir("/x")], {}, two, "/b", { id: "dir:/x", place: "after" });
		expect(r1.over.projects).toEqual([]);
		expect(shape(r1.blocks)).toEqual(["/a", "/x", "/b"]);
		// Pull /b out via its own project header top half -> p1 dissolves
		const r2 = runDrop([dir("/a"), dir("/b"), dir("/x")], {}, two, "/b", { id: "project:manual:p1", place: "before" });
		expect(r2.over.projects).toEqual([]);
		expect(shape(r2.blocks)).toEqual(["/b", "/a", "/x"]);
		// Pull /c out of a 3-folder project -> p1 stays with [/a, /b]
		const three: ProjectOverrides = { projects: [{ id: "p1", name: "P1", dirs: ["/a", "/b", "/c"] }] };
		const r3 = runDrop([dir("/a"), dir("/b"), dir("/c"), dir("/x")], {}, three, "/c", { id: "dir:/x", place: "after" });
		expect(r3.over.projects).toEqual([{ id: "p1", name: "P1", dirs: ["/a", "/b"] }]);
		expect(shape(r3.blocks)).toEqual(["M:manual:p1[/a,/b]", "/x", "/c"]);
	});

	test("pulling a git-repo folder out of a manual project dissolves a 2-folder project and keeps the pulled folder standalone", () => {
		const repos: RepoMap = {
			"/r": repo("/r", "/r", "main"),
			"/r-wt": repo("/r", "/r-wt", "feat"),
			"/notes": null,
			"/other": null,
		};
		const init: ProjectOverrides = { projects: [{ id: "p1", name: "P1", dirs: ["/notes", "/r-wt"] }] };
		// `/r` inherits P1 automatically, so pulling `/r-wt` outside targets `/other` (outside the project)
		const { blocks, over } = runDrop([dir("/notes"), dir("/r-wt"), dir("/r"), dir("/other")], repos, init, "/r-wt", { id: "dir:/other", place: "after" });
		expect(over.projects).toEqual([]);
		expect(over.ungrouped).toContain("/r-wt");
		expect(shape(blocks)).toEqual(["/notes", "/r", "/other", "/r-wt"]);

		// Pulling the non-git folder out instead dissolves p1 and lets /r-wt return to its git project with /r
		const r2 = runDrop([dir("/notes"), dir("/r-wt"), dir("/r"), dir("/other")], repos, init, "/notes", { id: "dir:/other", place: "after" });
		expect(r2.over).toEqual({ projects: [], ungrouped: [] });
		expect(shape(r2.blocks)).toEqual(["G:/r[/r,/r-wt]", "/other", "/notes"]);

		// leaveToStandalone on a 2-folder manual project of same-repo worktrees dissolves it and marks the leaving folder ungrouped
		const sameRepo: ProjectOverrides = { projects: [{ id: "p2", name: "P2", dirs: ["/r", "/r-wt"] }] };
		const sameBlocks = projectBlocks([dir("/r"), dir("/r-wt")], repos, sameRepo);
		const projBlock = sameBlocks[0]!;
		expect(projBlock.kind).toBe("project");
		if (projBlock.kind === "project") {
			const next = leaveToStandalone(sameRepo, "/r-wt", projBlock, sameBlocks, repos);
			expect(next).toEqual({ projects: [], ungrouped: ["/r-wt"] });
			expect(shape(projectBlocks([dir("/r"), dir("/r-wt")], repos, next))).toEqual(["/r", "/r-wt"]);
		}
	});

	test("moving a folder from a 2-folder project P1 onto P2 transfers it and dissolves P1", () => {
		const init: ProjectOverrides = {
			projects: [
				{ id: "p1", name: "P1", dirs: ["/a", "/d"] },
				{ id: "p2", name: "P2", dirs: ["/b", "/c"] },
			],
		};
		const { blocks, over } = runDrop([dir("/a"), dir("/d"), dir("/b"), dir("/c")], {}, init, "/a", { id: "dir:/b", place: "over" });
		expect(over.projects).toEqual([{ id: "p2", name: "P2", dirs: ["/b", "/c", "/a"] }]);
		expect(shape(blocks)).toEqual(["/d", "M:manual:p2[/b,/c,/a]"]);
	});

	test("dropping a folder onto the sole visible member of a collapsed manual project reuses and reveals that project", () => {
		const init: ProjectOverrides = { projects: [{ id: "p1", name: "회사", dirs: ["/a", "/hidden"] }] };
		const { res, blocks, over } = runDrop([dir("/a"), dir("/b")], {}, init, "/b", { id: "dir:/a", place: "over" }, "unused-new-id");
		expect(res?.revealRoot).toBe("manual:p1");
		expect(over.projects).toEqual([{ id: "p1", name: "회사", dirs: ["/a", "/hidden", "/b"] }]);
		expect(shape(blocks)).toEqual(["M:manual:p1[/a,/b]"]);
	});

	test("reordering a standalone folder past a folded project moves it cleanly around the whole project", () => {
		const init: ProjectOverrides = { projects: [{ id: "p1", name: "P1", dirs: ["/b", "/c"] }] };
		const { blocks } = runDrop([dir("/a"), dir("/b"), dir("/c"), dir("/d")], {}, init, "/a", { id: "project:manual:p1", place: "after" });
		expect(shape(blocks)).toEqual(["M:manual:p1[/b,/c]", "/a", "/d"]);
	});

	test("reordering within a manual project whose members are non-contiguous in dirOrder never jumps the project block", () => {
		// dirOrder has /x between /a and /b, so P1 is anchored at /a (index 0) above /x.
		const init: ProjectOverrides = { projects: [{ id: "p1", name: "P1", dirs: ["/a", "/b"] }] };
		const { res, blocks } = runDrop([dir("/a"), dir("/x"), dir("/b")], {}, init, "/a", { id: "dir:/b", place: "after" });
		expect(res?.dirOrder).toBeUndefined();
		expect(shape(blocks)).toEqual(["M:manual:p1[/b,/a]", "/x"]);
	});

	test("reordering within a git project without main checkout keeps the project block anchored above interleaved folders", () => {
		const repos: RepoMap = {
			"/r-1": repo("/r", "/r-1", "f1"),
			"/r-2": repo("/r", "/r-2", "f2"),
			"/x": null,
		};
		const { blocks } = runDrop([dir("/r-1"), dir("/x"), dir("/r-2")], repos, {}, "/r-1", { id: "dir:/r-2", place: "after" });
		expect(shape(blocks)).toEqual(["G:/r[/r-2,/r-1]", "/x"]);
	});

	test("dropping before/after a project anchors against its earliest member in dirOrder, not internal member order", () => {
		// dirOrder is [/a, /x, /b], P1 has internal order [/b, /a]: P1 renders at /a's slot (before /x).
		const init: ProjectOverrides = { projects: [{ id: "p1", name: "P1", dirs: ["/b", "/a"] }] };
		const afterRes = runDrop([dir("/a"), dir("/x"), dir("/b"), dir("/z")], {}, init, "/z", { id: "project:manual:p1", place: "after" });
		expect(shape(afterRes.blocks)).toEqual(["M:manual:p1[/b,/a]", "/z", "/x"]);
		const beforeRes = runDrop([dir("/a"), dir("/x"), dir("/b"), dir("/z")], {}, init, "/z", { id: "project:manual:p1", place: "before" });
		expect(shape(beforeRes.blocks)).toEqual(["/z", "M:manual:p1[/b,/a]", "/x"]);
	});

	test("inherited worktrees in a manual project can be pulled out, reordered, and used as drop slots", () => {
		const repos: RepoMap = {
			"/w/logo": null,
			"/w/studio": repo("/w/studio", "/w/studio", "main"),
			"/w/studio-wt": repo("/w/studio", "/w/studio-wt", "feat/mfa"),
			"/w/extra": null,
		};
		const init: ProjectOverrides = { projects: [{ id: "dg", name: "duckgul", dirs: ["/w/logo", "/w/studio"] }] };

		// Pulling an inherited worktree out marks it ungrouped without dissolving the underlying manual project
		const pulled = runDrop([dir("/w/logo"), dir("/w/studio-wt"), dir("/w/extra")], repos, init, "/w/studio-wt", { id: "dir:/w/extra", place: "after" });
		expect(pulled.over.projects).toEqual(init.projects);
		expect(pulled.over.ungrouped).toEqual(["/w/studio-wt"]);
		expect(shape(pulled.blocks)).toEqual(["M:manual:dg[/w/logo]", "/w/extra", "/w/studio-wt"]);

		// Reordering an inherited worktree inside the manual project persists its new order
		const reordered = runDrop([dir("/w/logo"), dir("/w/studio-wt")], repos, init, "/w/studio-wt", { id: "dir:/w/logo", place: "before" });
		expect(reordered.over.projects).toEqual([{ id: "dg", name: "duckgul", dirs: ["/w/studio-wt", "/w/logo", "/w/studio"] }]);
		expect(shape(reordered.blocks)).toEqual(["M:manual:dg[/w/studio-wt,/w/logo]"]);

		// Dropping an external folder before an inherited worktree inserts it right before that worktree
		const inserted = runDrop([dir("/w/logo"), dir("/w/studio-wt"), dir("/w/extra")], repos, init, "/w/extra", { id: "dir:/w/studio-wt", place: "before" });
		expect(shape(inserted.blocks)).toEqual(["M:manual:dg[/w/logo,/w/extra,/w/studio-wt]"]);

		// Pulling main checkout out of a 3-dir manual project leaves only the linked worktree in `dg`, so main stands
		// alone cleanly without needing an `ungrouped` entry; pulling the worktree out while main stays in `dg` DOES mark it ungrouped.
		const three: ProjectOverrides = { projects: [{ id: "dg", name: "duckgul", dirs: ["/w/logo", "/w/studio", "/w/studio-wt"] }] };
		const pulledMain = runDrop([dir("/w/logo"), dir("/w/studio"), dir("/w/studio-wt"), dir("/w/extra")], repos, three, "/w/studio", { id: "dir:/w/extra", place: "after" });
		expect(pulledMain.over.projects).toEqual([{ id: "dg", name: "duckgul", dirs: ["/w/logo", "/w/studio-wt"] }]);
		expect(pulledMain.over.ungrouped).toEqual([]);
		expect(shape(pulledMain.blocks)).toEqual(["M:manual:dg[/w/logo,/w/studio-wt]", "/w/extra", "/w/studio"]);

		const pulledWt = runDrop([dir("/w/logo"), dir("/w/studio"), dir("/w/studio-wt"), dir("/w/extra")], repos, three, "/w/studio-wt", { id: "dir:/w/extra", place: "after" });
		expect(pulledWt.over.projects).toEqual([{ id: "dg", name: "duckgul", dirs: ["/w/logo", "/w/studio"] }]);
		expect(pulledWt.over.ungrouped).toEqual(["/w/studio-wt"]);
		expect(shape(pulledWt.blocks)).toEqual(["M:manual:dg[/w/logo,/w/studio]", "/w/extra", "/w/studio-wt"]);

		// Context-menu leave (`leaveToStandalone` directly) on an inherited worktree keeps the manual project intact and marks only the worktree ungrouped
		const ctxBlocks = projectBlocks([dir("/w/logo"), dir("/w/studio-wt")], repos, init);
		const ctxProj = ctxBlocks[0]!;
		expect(ctxProj.kind).toBe("project");
		if (ctxProj.kind === "project") {
			const next = leaveToStandalone(init, "/w/studio-wt", ctxProj, ctxBlocks, repos);
			expect(next).toEqual({ projects: init.projects, ungrouped: ["/w/studio-wt"] });
			expect(shape(projectBlocks([dir("/w/logo"), dir("/w/studio-wt")], repos, next))).toEqual(["M:manual:dg[/w/logo]", "/w/studio-wt"]);
		}
	});

	test("pins symlinked main checkout using the main flag (consistent with projectBlocks)", () => {
		const repos: RepoMap = {
			"/link/app": { root: "/real/app", top: "/link/app", branch: "main", main: true },
			"/real/app-wt": { root: "/real/app", top: "/real/app-wt", branch: "feat/a", main: false },
		};
		const dirs = [dir("/real/app-wt"), dir("/link/app")];
		const blocks = projectBlocks(dirs, repos);
		expect(shape(blocks)).toEqual(["G:/real/app[/link/app,/real/app-wt]"]);

		// Dragging the symlinked main checkout itself is blocked
		expect(
			resolveDirDrop({
				blocks,
				repos,
				dragPath: "/link/app",
				hit: { kind: "dir", path: "/real/app-wt" },
				y: 128,
				headerRect: { top: 100, bottom: 132, height: 32 },
			}),
		).toBeNull();

		// Placing a worktree before the symlinked main checkout is blocked
		expect(
			resolveDirDrop({
				blocks,
				repos,
				dragPath: "/real/app-wt",
				hit: { kind: "dir", path: "/link/app" },
				y: 102,
				headerRect: { top: 100, bottom: 132, height: 32 },
			}),
		).toBeNull();

		// applyDirDrop also refuses both operations
		const ctx = {
			blocks,
			dirOrder: dirs.map((d) => d.path),
			repos,
			overrides: {},
			labelOf: (p: string) => p.slice(p.lastIndexOf("/") + 1),
			projectNameOf: (r: string) => r.slice(r.lastIndexOf("/") + 1),
		};
		expect(applyDirDrop(ctx, "/link/app", { id: "dir:/real/app-wt", place: "after" })).toBeNull();
		expect(applyDirDrop(ctx, "/real/app-wt", { id: "dir:/link/app", place: "before" })).toBeNull();
	});

	test("reuniting two standalone folders of the same git repo restores their automatic git project symmetrically in either drag direction", () => {
		const repos: RepoMap = {
			"/r": { root: "/r", top: "/r", branch: "main", main: true },
			"/r-wt": { root: "/r", top: "/r-wt", branch: "feat/a", main: false },
		};
		const init: ProjectOverrides = { ungrouped: ["/r-wt"] };
		// Drag main onto ungrouped worktree -> restores automatic git project, clears ungrouped
		const r1 = runDrop([dir("/r"), dir("/r-wt")], repos, init, "/r", { id: "dir:/r-wt", place: "over" }, "unused");
		expect(r1.over).toEqual({ projects: [], ungrouped: [] });
		expect(r1.res?.revealRoot).toBe("/r");
		expect(shape(r1.blocks)).toEqual(["G:/r[/r,/r-wt]"]);
		// Reverse direction: drag ungrouped worktree onto main -> same automatic git project
		const r2 = runDrop([dir("/r"), dir("/r-wt")], repos, init, "/r-wt", { id: "dir:/r", place: "over" }, "unused");
		expect(r2.over).toEqual({ projects: [], ungrouped: [] });
		expect(shape(r2.blocks)).toEqual(["G:/r[/r,/r-wt]"]);
		// Both ungrouped -> still reunites symmetrically
		const r3 = runDrop([dir("/r"), dir("/r-wt")], repos, { ungrouped: ["/r", "/r-wt"] }, "/r", { id: "dir:/r-wt", place: "over" }, "unused");
		expect(r3.over).toEqual({ projects: [], ungrouped: [] });
		expect(shape(r3.blocks)).toEqual(["G:/r[/r,/r-wt]"]);
	});

	test("git internal reorder works relative to pinned main checkout when raw dirOrder is interleaved, and dropping after a contiguous project keeps members together", () => {
		const repos: RepoMap = {
			"/r": { root: "/r", top: "/r", branch: "main", main: true },
			"/r-1": { root: "/r", top: "/r-1", branch: "f1", main: false },
			"/r-2": { root: "/r", top: "/r-2", branch: "f2", main: false },
			"/x": null,
			"/z": null,
		};
		// Raw dirOrder has /r-1 before /x before /r before /r-2; visually G:/r[/r, /r-1, /r-2], /x.
		// Dragging /r-2 right after /r must move /r-2 ahead of /r-1 while keeping /x in its original slot (index 1).
		const reordered = runDrop([dir("/r-1"), dir("/x"), dir("/r"), dir("/r-2")], repos, {}, "/r-2", { id: "dir:/r", place: "after" });
		expect(reordered.res?.dirOrder).toEqual(["/r", "/x", "/r-2", "/r-1"]);
		expect(shape(reordered.blocks)).toEqual(["G:/r[/r,/r-2,/r-1]", "/x"]);

		// Dropping /z after a contiguous project [/r, /r-1] places /z after /r-1 (not between /r and /r-1)
		const afterProj = runDrop([dir("/r"), dir("/r-1"), dir("/x"), dir("/z")], repos, {}, "/z", { id: "project:/r", place: "after" });
		expect(afterProj.res?.dirOrder).toEqual(["/r", "/r-1", "/z", "/x"]);
		expect(shape(afterProj.blocks)).toEqual(["G:/r[/r,/r-1]", "/z", "/x"]);
	});

	test("stale vanished manual target returns null without dissolving source, and git promotion reports promotedFrom", () => {
		const repos: RepoMap = {
			"/r": { root: "/r", top: "/r", branch: "main", main: true },
			"/r-wt": { root: "/r", top: "/r-wt", branch: "f1", main: false },
			"/notes": null,
		};
		// Stale blocks still reference manual:gone while live overrides no longer have it
		const staleBlocks = projectBlocks([dir("/a"), dir("/b"), dir("/c"), dir("/d")], {}, {
			projects: [
				{ id: "p1", name: "P1", dirs: ["/a", "/b"] },
				{ id: "gone", name: "Gone", dirs: ["/c", "/d"] },
			],
		});
		const liveOverrides: ProjectOverrides = { projects: [{ id: "p1", name: "P1", dirs: ["/a", "/b"] }] };
		expect(
			applyDirDrop(
				{
					blocks: staleBlocks,
					dirOrder: ["/a", "/b", "/c", "/d"],
					repos: {},
					overrides: liveOverrides,
					labelOf: (p) => p,
					projectNameOf: (r) => r,
				},
				"/a",
				{ id: "project:manual:gone", place: "over" },
			),
		).toBeNull();

		// Promoting a git project reports promotedFrom so tabProject can follow
		const promoted = runDrop([dir("/notes"), dir("/r"), dir("/r-wt")], repos, {}, "/notes", { id: "project:/r", place: "over" }, "m1");
		expect(promoted.res?.promotedFrom).toBe("/r");
		expect(promoted.res?.revealRoot).toBe("manual:m1");

		// Joining a main checkout whose inherited worktree sits ahead of target project keeps target anchored in place
		const repos2: RepoMap = {
			"/r1": { root: "/r1", top: "/r1", branch: "main", main: true },
			"/r1-wt": { root: "/r1", top: "/r1-wt", branch: "f1", main: false },
			"/r2": { root: "/r2", top: "/r2", branch: "main", main: true },
			"/r2-wt": { root: "/r2", top: "/r2-wt", branch: "f2", main: false },
			"/x": null,
		};
		const joinedMain = runDrop([dir("/r1-wt"), dir("/x"), dir("/r2"), dir("/r2-wt"), dir("/r1")], repos2, {}, "/r1", { id: "project:/r2", place: "over" }, "m2");
		expect(shape(joinedMain.blocks)).toEqual(["/x", "M:manual:m2[/r2,/r2-wt,/r1,/r1-wt]"]);

		// Unfetched moved worktree dropped onto its git project uses activeDir->cwd fallback to rejoin instead of promoting
		const partialRepos: RepoMap = {
			"/r": { root: "/r", top: "/r", branch: "main", main: true },
			"/r-1": { root: "/r", top: "/r-1", branch: "f1", main: false },
		};
		const movedWt: DirBlock = { path: "/r-2", tabs: [{ kind: "session", id: "s2", session: { id: "s2", cwd: "/r", activeDir: "/r-2" } } as never] };
		const rejoinedPending = runDrop([movedWt, dir("/r"), dir("/r-1")], partialRepos, { ungrouped: ["/r-2"] }, "/r-2", { id: "project:/r", place: "over" }, "unused");
		expect(rejoinedPending.over).toEqual({ projects: [], ungrouped: [] });
		expect(rejoinedPending.res?.promotedFrom).toBeUndefined();
	});

	test("same-repo standalone merge respects manual repo ownership and never dissolves an unrelated source project", () => {
		const repos: RepoMap = {
			"/r": { root: "/r", top: "/r", branch: "main", main: true },
			"/r-1": { root: "/r", top: "/r-1", branch: "f1", main: false },
			"/r-2": { root: "/r", top: "/r-2", branch: "f2", main: false },
			"/notes": null,
		};
		// When manual project P already owns main `/r`, dropping ungrouped /r-1 onto ungrouped /r-2 must form their own
		// manual project instead of ungrouping them into P.
		const owned: ProjectOverrides = {
			projects: [{ id: "p", name: "P", dirs: ["/notes", "/r"] }],
			ungrouped: ["/r-1", "/r-2"],
		};
		const merged = runDrop([dir("/notes"), dir("/r"), dir("/r-1"), dir("/r-2")], repos, owned, "/r-1", { id: "dir:/r-2", place: "over" }, "m-wt");
		expect(merged.res?.revealRoot).toBe("manual:m-wt");
		expect(shape(merged.blocks)).toEqual(["M:manual:p[/notes,/r]", "M:manual:m-wt[/r-2,/r-1]"]);

		// When /r-1 is inside a 2-folder manual project P=[notes, /r-1] and /r-2 is ungrouped, dragging /r-1 onto /r-2
		// forms a manual project [/r-2, /r-1] (not rejoinGit swallowing /r).
		const fromManual: ProjectOverrides = {
			projects: [{ id: "p", name: "P", dirs: ["/notes", "/r-1"] }],
			ungrouped: ["/r-2"],
		};
		const movedOut = runDrop([dir("/notes"), dir("/r-1"), dir("/r"), dir("/r-2")], repos, fromManual, "/r-1", { id: "dir:/r-2", place: "over" }, "m2");
		expect(movedOut.res?.revealRoot).toBe("manual:m2");
		expect(shape(movedOut.blocks)).toEqual(["/notes", "/r", "M:manual:m2[/r-2,/r-1]"]);
	});

	test("git rejoin after pinned main checkout matches drop line with interleaved raw order, and main checkout edge rejoin is blocked", () => {
		const repos: RepoMap = {
			"/r": { root: "/r", top: "/r", branch: "main", main: true },
			"/r-1": { root: "/r", top: "/r-1", branch: "f1", main: false },
			"/r-2": { root: "/r", top: "/r-2", branch: "f2", main: false },
			"/x": null,
		};
		// Raw order [/r-1, /x, /r, /r-2] with /r-2 ungrouped -> visual G:/r[/r, /r-1], /x, /r-2.
		// Dropping /r-2 right AFTER pinned /r must land visually at G:/r[/r, /r-2, /r-1] while /x stays put.
		const rejoined = runDrop([dir("/r-1"), dir("/x"), dir("/r"), dir("/r-2")], repos, { ungrouped: ["/r-2"] }, "/r-2", { id: "dir:/r", place: "after" });
		expect(shape(rejoined.blocks)).toEqual(["G:/r[/r,/r-2,/r-1]", "/x"]);

		// Ungrouped main checkout dropped onto edge of a worktree cannot show/apply a worktree-slot edge drop
		const blocksMainOut = projectBlocks([dir("/r"), dir("/r-1"), dir("/r-2")], repos, { ungrouped: ["/r"] });
		expect(
			applyDirDrop(
				{
					blocks: blocksMainOut,
					dirOrder: ["/r", "/r-1", "/r-2"],
					repos,
					overrides: { ungrouped: ["/r"] },
					labelOf: (p) => p,
					projectNameOf: (r) => r,
				},
				"/r",
				{ id: "dir:/r-1", place: "after" },
			),
		).toBeNull();
	});

	test("promoting a worktree-only non-bare git project preserves repo ownership for future worktrees; bare repo does not add bare gitdir; vanished targets are no-ops", () => {
		const repos: RepoMap = {
			"/r": { root: "/r", top: "/r", branch: "main", main: true },
			"/r-1": { root: "/r", top: "/r-1", branch: "f1", main: false },
			"/r-2": { root: "/r", top: "/r-2", branch: "f2", main: false },
			"/r-3": { root: "/r", top: "/r-3", branch: "f3", main: false },
			"/notes": null,
		};
		// Main `/r` has no open tabs when `/notes` is dropped onto G:/r[/r-1, /r-2]
		const promoted = runDrop([dir("/notes"), dir("/r-1"), dir("/r-2")], repos, {}, "/notes", { id: "project:/r", place: "over" }, "m1");
		expect(promoted.over.projects[0]?.dirs).toContain("/r");
		// Later when /r-3 opens, it inherits the promoted manual project anchored at `/r` (before `/notes`)!
		const later = projectBlocks([dir("/r-1"), dir("/r-2"), dir("/notes"), dir("/r-3")], repos, promoted.over);
		expect(shape(later)).toEqual(["M:manual:m1[/r-3,/r-1,/r-2,/notes]"]);

		// Bare repo promotion must NOT add the bare gitdir to ManualProject.dirs
		const bareRepos: RepoMap = {
			"/srv/bare-wt1": { root: "/srv/bare.git", top: "/srv/bare-wt1", branch: "f1", main: false, bare: true },
			"/srv/bare-wt2": { root: "/srv/bare.git", top: "/srv/bare-wt2", branch: "f2", main: false, bare: true },
			"/notes": null,
		};
		const barePromoted = runDrop([dir("/notes"), dir("/srv/bare-wt1"), dir("/srv/bare-wt2")], bareRepos, {}, "/notes", { id: "project:/srv/bare.git", place: "over" }, "mb");
		expect(barePromoted.over.projects[0]?.dirs).not.toContain("/srv/bare.git");

		// Unfetched activeDir->cwd sibling stays anchored after target when main joins target
		const partialRepos: RepoMap = {
			"/r": { root: "/r", top: "/r", branch: "main", main: true },
			"/x": null,
			"/t": null,
		};
		const movedWt: DirBlock = { path: "/r-w", tabs: [{ kind: "session", id: "sw", session: { id: "sw", cwd: "/r", activeDir: "/r-w" } } as never] };
		const anchored = runDrop([movedWt, dir("/x"), dir("/t"), dir("/r")], partialRepos, {}, "/r", { id: "dir:/t", place: "over" }, "ma");
		expect(shape(anchored.blocks)).toEqual(["/x", "M:manual:ma[/t,/r,/r-w]"]);

		// Vanished dragPath or targetPath returns null without mutating anything
		const liveBlocks = projectBlocks([dir("/a"), dir("/b")], {}, {});
		expect(
			applyDirDrop(
				{ blocks: liveBlocks, dirOrder: ["/a", "/b"], repos: {}, overrides: {}, labelOf: (p) => p, projectNameOf: (r) => r },
				"/a",
				{ id: "dir:/vanished", place: "over" },
			),
		).toBeNull();
		expect(
			applyDirDrop(
				{ blocks: liveBlocks, dirOrder: ["/a", "/b"], repos: {}, overrides: {}, labelOf: (p) => p, projectNameOf: (r) => r },
				"/vanished",
				{ id: "dir:/b", place: "over" },
			),
		).toBeNull();
	});

	test("worktree-only git promotion never pulls in an ungrouped main checkout or steals from a contested manual project, and git rejoin verifies automatic postcondition", () => {
		const repos: RepoMap = {
			"/r": { root: "/r", top: "/r", branch: "main", main: true },
			"/r/sub": { root: "/r", top: "/r", branch: "main", main: true },
			"/r-1": { root: "/r", top: "/r-1", branch: "f1", main: false },
			"/r-2": { root: "/r", top: "/r-2", branch: "f2", main: false },
			"/notes": null,
			"/docs": null,
			"/x": null,
		};
		// Case 1: R is explicitly ungrouped while W1/W2 form G:R. Dropping X onto G:R must NOT pull R back in!
		const ungroupedMain: ProjectOverrides = { ungrouped: ["/r"] };
		const p1 = runDrop([dir("/r"), dir("/r-1"), dir("/r-2"), dir("/x")], repos, ungroupedMain, "/x", { id: "project:/r", place: "over" }, "m1");
		expect(p1.over.projects[0]?.dirs).toEqual(["/r-1", "/r-2", "/x"]);
		expect(p1.over.ungrouped).toEqual(["/r"]);
		expect(shape(p1.blocks)).toEqual(["/r", "M:manual:m1[/r-1,/r-2,/x]"]);

		// Case 2: P=[/r, /notes], Q=[/r/sub, /docs] (contested), W1/W2 in G:R. Promoting G:R with /x must NOT steal /r or dissolve P!
		const contested: ProjectOverrides = {
			projects: [
				{ id: "p", name: "P", dirs: ["/r", "/notes"] },
				{ id: "q", name: "Q", dirs: ["/r/sub", "/docs"] },
			],
		};
		const p2 = runDrop([dir("/r"), dir("/notes"), dir("/r/sub"), dir("/docs"), dir("/r-1"), dir("/r-2"), dir("/x")], repos, contested, "/x", { id: "project:/r", place: "over" }, "m2");
		expect(p2.over.projects.find((p) => p.id === "p")?.dirs).toEqual(["/r", "/notes"]);
		expect(p2.over.projects.find((p) => p.id === "m2")?.dirs).toEqual(["/r-1", "/r-2", "/x"]);

		// Case 3: In the same contested setup, dropping /r from P onto G:R header would remove P's claim and let Q swallow G:R -> blocked as safe no-op!
		const blocksContested = projectBlocks([dir("/r"), dir("/notes"), dir("/r/sub"), dir("/docs"), dir("/r-1"), dir("/r-2")], repos, contested);
		expect(
			applyDirDrop(
				{
					blocks: blocksContested,
					dirOrder: ["/r", "/notes", "/r/sub", "/docs", "/r-1", "/r-2"],
					repos,
					overrides: contested,
					labelOf: (p) => p,
					projectNameOf: (r) => r,
				},
				"/r",
				{ id: "project:/r", place: "over" },
			),
		).toBeNull();
	});
});

describe("empty hand-made projects", () => {
	const over = { projects: [{ id: "m", name: "M", dirs: ["/x", "/y"] }] };
	const start = ["/a", "manual:m", "/b", "/c"];
	/** Drop on a list whose project has no visible folder; returns the list as drawn afterwards. */
	function drop(dirs: string[], order: string[], dragPath: string, at: { id: string; place: "before" | "after" | "over" }, overrides: ProjectOverrides = over) {
		const draw = (o: readonly string[], ov: ProjectOverrides) =>
			withEmptyProjects(projectBlocks(o.filter((p) => dirs.includes(p)).map((p) => dir(p, p)), {}, ov), ov.projects ?? [], o);
		const res = applyDirDrop({ blocks: draw(order, overrides), dirOrder: order.filter((p) => dirs.includes(p)), repos: {}, overrides, labelOf: (p) => p, projectNameOf: (r) => r }, dragPath, at);
		return res && shape(draw(res.dirOrder ?? order, res.overrides ?? overrides));
	}
	const three = ["/a", "/b", "/c"];
	test("a folder can be put before or after one", () => {
		expect(drop(three, start, "/c", { id: "project:manual:m", place: "before" })).toEqual(["/a", "/c", "M:manual:m[]", "/b"]);
		expect(drop(three, start, "/a", { id: "project:manual:m", place: "after" })).toEqual(["M:manual:m[]", "/a", "/b", "/c"]);
	});
	test("a folder dropped on one joins it and the project keeps its place", () => {
		expect(drop(three, start, "/c", { id: "project:manual:m", place: "over" })).toEqual(["/a", "M:manual:m[/c]", "/b"]);
		expect(drop(three, start, "/a", { id: "project:manual:m", place: "over" })).toEqual(["M:manual:m[/a]", "/b", "/c"]);
	});
	test("other folders move around it", () => {
		expect(drop(three, start, "/c", { id: "dir:/a", place: "before" })).toEqual(["/c", "/a", "M:manual:m[]", "/b"]);
	});
	test("pulling out the last visible folder leaves the project beside it", () => {
		const big = { projects: [{ id: "m", name: "M", dirs: ["/b", "/x", "/y"] }] };
		expect(drop(three, ["/a", "/b", "/c"], "/b", { id: "project:manual:m", place: "before" }, big)).toEqual(["/a", "/b", "M:manual:m[]", "/c"]);
		expect(drop(three, ["/a", "/b", "/c"], "/b", { id: "project:manual:m", place: "after" }, big)).toEqual(["/a", "M:manual:m[]", "/b", "/c"]);
	});
});

describe("moveManualProject", () => {
	const move = (blocks: readonly SidebarBlock[], order: readonly string[], root: string, drop: Parameters<typeof moveManualProject>[3]) =>
		moveManualProject(blocks, order, root, drop, []);
	/** Blocks as drawn for a raw `order`, which may also name an empty hand-made row the folder order itself never stores. */
	const drawn = (over: ProjectOverrides, order: readonly string[]) =>
		withEmptyProjects(projectBlocks(order.filter((p) => !isManualRoot(p)).map((p) => dir(p)), {}, over), over.projects ?? [], order);

	test("moves an interleaved manual project beside a top-level folder, keeping its raw member order", () => {
		// Raw order [/a, /t1, /b, /t2, /c] with P's stored order [/b, /a]: P draws at /a's slot as P[/b, /a].
		const over: ProjectOverrides = { projects: [{ id: "p1", name: "P1", dirs: ["/b", "/a"] }] };
		const order = ["/a", "/t1", "/b", "/t2", "/c"];
		const blocks = drawn(over, order);
		expect(shape(blocks)).toEqual(["M:manual:p1[/b,/a]", "/t1", "/t2", "/c"]);
		// The interleaved members move as one run in raw order (/a then /b), not in the stored /b, /a.
		expect(move(blocks, order, "manual:p1", { id: "dir:/t2", place: "before" })).toEqual(["/t1", "manual:p1", "/a", "/b", "/t2", "/c"]);
		expect(move(blocks, order, "manual:p1", { id: "dir:/c", place: "after" })).toEqual(["/t1", "/t2", "/c", "manual:p1", "/a", "/b"]);
		// Already right below /t1, a member of itself, or a merge: nothing to do.
		expect(move(blocks, order, "manual:p1", { id: "dir:/t1", place: "before" })).toBeNull();
		expect(move(blocks, order, "manual:p1", { id: "dir:/a", place: "before" })).toBeNull();
		expect(move(blocks, order, "manual:p1", { id: "dir:/t2", place: "over" })).toBeNull();
	});

	test("moves a manual project before/after another top-level project without crossing its interleaved folders", () => {
		const over: ProjectOverrides = {
			projects: [
				{ id: "p1", name: "P1", dirs: ["/a", "/b"] },
				{ id: "q1", name: "Q1", dirs: ["/c", "/e"] },
			],
		};
		// Raw [/a, /x, /b, /c, /y, /e]: P draws at /a, Q at /c, and /y sits between Q's members.
		const order = ["/a", "/x", "/b", "/c", "/y", "/e"];
		const blocks = drawn(over, order);
		expect(shape(blocks)).toEqual(["M:manual:p1[/a,/b]", "/x", "M:manual:q1[/c,/e]", "/y"]);
		// Before Q = Q's drawn slot at /c; after Q = right after it (ahead of /y), never past /e.
		expect(move(blocks, order, "manual:p1", { id: "project:manual:q1", place: "before" })).toEqual(["/x", "manual:p1", "/a", "/b", "/c", "/y", "/e"]);
		expect(move(blocks, order, "manual:p1", { id: "project:manual:q1", place: "after" })).toEqual(["/x", "/c", "manual:p1", "/a", "/b", "/y", "/e"]);
	});

	test("moves an empty manual project by keeping its root in the folder order", () => {
		const over: ProjectOverrides = { projects: [{ id: "m", name: "M", dirs: ["/gone", "/also-gone"] }] };
		// `dirOrder` holds folders only; the empty row is drawn from `manual:m`, which stood between /a and /b.
		const order = ["/a", "manual:m", "/b", "/c"];
		const paths = ["/a", "/b", "/c"];
		const blocks = drawn(over, order);
		expect(shape(blocks)).toEqual(["/a", "M:manual:m[]", "/b", "/c"]);
		expect(move(blocks, paths, "manual:m", { id: "dir:/c", place: "after" })).toEqual(["/a", "/b", "/c", "manual:m"]);
		expect(move(blocks, paths, "manual:m", { id: "dir:/a", place: "before" })).toEqual(["manual:m", "/a", "/b", "/c"]);
		// Already right after /a and right before /b.
		expect(move(blocks, paths, "manual:m", { id: "dir:/a", place: "after" })).toBeNull();
		expect(move(blocks, paths, "manual:m", { id: "dir:/b", place: "before" })).toBeNull();

		// A folder project moving around the empty row keeps the row's root once, in its new place.
		const two: ProjectOverrides = {
			projects: [
				{ id: "p1", name: "P1", dirs: ["/a", "/b"] },
				{ id: "m", name: "M", dirs: ["/gone", "/also-gone"] },
			],
		};
		const rows = drawn(two, ["/a", "/b", "/c", "manual:m"]);
		expect(shape(rows)).toEqual(["M:manual:p1[/a,/b]", "/c", "M:manual:m[]"]);
		expect(move(rows, ["/a", "/b", "/c"], "manual:p1", { id: "project:manual:m", place: "after" })).toEqual(["/c", "manual:m", "manual:p1", "/a", "/b"]);
	});

	test("a moved project stays put when a closed member returns, including when all were closed", () => {
		const project = { id: "p", name: "P", dirs: ["/closed", "/visible"] };
		const over = { projects: [project] };
		for (const paths of [["/visible", "/x"], ["/x"]]) {
			const blocks = drawn(over, ["manual:p", ...paths]);
			const saved = moveManualProject(blocks, paths, "manual:p", { id: "dir:/x", place: "after" }, project.dirs)!;
			expect(saved.slice(0, 2)).toEqual(["/x", "manual:p"]);
			expect(shape(drawn(over, saved))).toEqual(["/x", "M:manual:p[/closed,/visible]"]);
			expect(saved).toHaveLength(4);
		}
	});

	test("rejects merges, self drops, a project's own member, and folders owned by another project", () => {
		const over: ProjectOverrides = {
			projects: [
				{ id: "p1", name: "P1", dirs: ["/a", "/b"] },
				{ id: "q1", name: "Q1", dirs: ["/c", "/d"] },
			],
		};
		const order = ["/a", "/x", "/b", "/c", "/d"];
		const blocks = drawn(over, order);
		expect(shape(blocks)).toEqual(["M:manual:p1[/a,/b]", "/x", "M:manual:q1[/c,/d]"]);
		// A header never merges onto another block, nor onto itself.
		expect(move(blocks, order, "manual:p1", { id: "project:manual:q1", place: "over" })).toBeNull();
		expect(move(blocks, order, "manual:p1", { id: "project:manual:p1", place: "after" })).toBeNull();
		// /c lives inside Q1, so it is no top-level block: a project is never dropped inside another.
		expect(move(blocks, order, "manual:p1", { id: "dir:/c", place: "before" })).toBeNull();
		// Git projects and plain folders have no movable header.
		const repos: RepoMap = { "/r": repo("/r", "/r", "main"), "/r-1": repo("/r", "/r-1", "f1") };
		const gitBlocks = projectBlocks([dir("/r"), dir("/r-1"), dir("/x")], repos);
		expect(shape(gitBlocks)).toEqual(["G:/r[/r,/r-1]", "/x"]);
		expect(move(gitBlocks, ["/r", "/r-1", "/x"], "/r", { id: "dir:/x", place: "after" })).toBeNull();
		expect(move(blocks, order, "/x", { id: "dir:/c", place: "after" })).toBeNull();
		// A project no longer drawn (stale root) or a vanished target is a no-op.
		expect(move(blocks, order, "manual:gone", { id: "dir:/x", place: "after" })).toBeNull();
		expect(move(blocks, order, "manual:p1", { id: "dir:/vanished", place: "after" })).toBeNull();
	});
});
