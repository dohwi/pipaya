import { expect, test } from "bun:test";
import { includeClosedMembers, moveProjectBlock } from "../src/lib/dir-drop";
import { findSessionNeighbour } from "../src/lib/store/groups-ops";
import { orderWithHomes, sidebarDirs } from "../src/lib/nav";
import { flattenBlocks, projectBlocks, sidebarTree, worktreePlacement, type ProjectOverrides, type RepoMap } from "../src/lib/projects";
import type { Session } from "../src/lib/types";

const home = "/app", wt = "/app-x", other = "/notes";
const repos: RepoMap = {
	[home]: { root: home, top: home, branch: "main" },
	[wt]: { root: home, top: wt, branch: "fix/sidebar" },
};
const session = (cwd: string, activeDir: string | null = null) => ({ id: cwd, cwd, activeDir } as Session);
function view(over: ProjectOverrides = {}, keep: string[] = [], info = repos, activeDir: string | null = wt) {
	const dirs = sidebarDirs([session(home, activeDir), session(other)], [], [], {
		dirOrder: [home, other, wt], keep, mayFollowHome: worktreePlacement(info, over, keep),
	});
	const blocks = projectBlocks(dirs, info, over);
	return { blocks, paths: flattenBlocks(blocks).map((d) => d.path) };
}

test("a repeat move keeps the project slot and branch before and after lookup; back restores the plain row", () => {
	for (const info of [{ [home]: repos[home] }, repos]) {
		const { blocks, paths } = view({}, [], info);
		expect(paths).toEqual([wt, other]);
		expect(blocks[0]).toMatchObject({ kind: "project", root: home });
	}
	const back = view({}, [], repos, null);
	expect(back.paths).toEqual([home, other]);
	expect(back.blocks[0]?.kind).toBe("dir");
});

test("manual home still owns the moved task, without taking over an explicitly placed destination", () => {
	const project = { id: "work", name: "Work", dirs: [home, "/docs"] };
	expect(view({ projects: [project] }).blocks[0]).toMatchObject({ root: "manual:work" });
	const placed = view({ projects: [project, { id: "qa", name: "QA", dirs: [wt, "/qa"] }] });
	expect(placed.paths).toEqual([other, wt]);
	expect(placed.blocks[1]).toMatchObject({ root: "manual:qa" });
});

test("a pinned or separated destination, detached home and inconsistent metadata do not borrow order", () => {
	expect(view({}, [wt]).paths).toEqual([other, wt]);
	expect(view({ ungrouped: [home] }).paths).toEqual([other, wt]);
	const detached = view({ ungrouped: [wt] });
	expect(detached.paths).toEqual([other, wt]);
	expect(detached.blocks[1]?.kind).toBe("dir");
	expect(view({}, [], { ...repos, [wt]: null }).paths).toEqual([other, wt]);
	expect(view({}, [], { ...repos, [wt]: { root: wt, top: wt, branch: "main" } }).paths).toEqual([other, wt]);
});

test("a visitor cannot move a resident conversation or an existing project sibling", () => {
	const options = { dirOrder: [home, other, wt], mayFollowHome: worktreePlacement(repos, {}) };
	const visitor = session(home, wt);
	const resident = sidebarDirs([visitor, session(wt), session(other)], [], [], options);
	expect(resident.map((d) => d.path)).toEqual([other, wt]);
	const sibling = sidebarDirs([visitor, { ...session(home), id: "second" }, session(other)], [], [], options);
	expect(sibling.map((d) => d.path)).toEqual([home, other, wt]);
	expect(flattenBlocks(projectBlocks(sibling, repos)).map((d) => d.path)).toEqual([home, wt, other]);
});

test("dragging a neighbour before a moved project survives a render and the return trip", () => {
	const visible = flattenBlocks(view().blocks);
	const dirOrder = orderWithHomes([other, wt], visible);
	expect(dirOrder).toEqual([other, home, wt]);
	for (const active of [wt, null]) {
		const dirs = sidebarDirs([session(home, active), session(other)], [], [], { dirOrder });
		expect(dirs.map((d) => d.path)).toEqual([other, active ?? home]);
	}
});

test("a visible worktree cannot pull its closed home out of an explicitly moved project", () => {
	const holding = [{ path: wt, orderHome: home, tabs: [] }];
	const moved = [wt, "manual:work", other, home];
	expect(orderWithHomes(moved, holding)).toEqual(moved);
	expect(orderWithHomes([other, wt], holding)).toEqual([other, home, wt]);
});

test("dragging a manual project past a visitor to a sibling checkout survives redraw and return", () => {
	const sibling = "/app-y";
	const info = { ...repos, [sibling]: { root: home, top: sibling, branch: "feat/y" } };
	const members = [other, wt];
	const over = { projects: [{ id: "work", name: "Work", dirs: members }] };
	function draw(dirOrder: string[], active: string | null) {
		const dirs = sidebarDirs([session(other), session(wt, active), session("/end")], [], [], {
			dirOrder, mayFollowHome: worktreePlacement(info, over),
		});
		return { dirs, blocks: projectBlocks(dirs, info, over) };
	}
	const { dirs, blocks } = draw([other, wt, sibling, "/end"], sibling);
	const moved = moveProjectBlock(blocks, dirs.map(d => d.path), "manual:work", { id: `project:${home}`, place: "after" }, members)!;
	const saved = orderWithHomes(moved, dirs);
	expect(flattenBlocks(draw(saved, sibling).blocks).map(d => d.path)).toEqual([sibling, other, "/end"]);
	expect(flattenBlocks(draw(saved, null).blocks).map(d => d.path)).toEqual([other, wt, "/end"]);
});

test("closing a conversation follows the rendered order, including a separated worktree", () => {
	const dirs = [...flattenBlocks(view({ ungrouped: [wt] }).blocks), dirForLast()];
	expect(findSessionNeighbour({ id: home, dirs, group: undefined, lastPane: {}, shows: () => true })).toBe("/last");
});

function dirForLast() {
	return sidebarDirs([session("/last")], [])[0]!;
}

test("a closed home stays with its visitor when moving either header", () => {
	const sibling = "/app-y", src = "/src/a";
	const info = { ...repos, [sibling]: { root: home, top: sibling, branch: "feature" }, [src]: null };
	function draw(dirOrder: string[]) {
		const dirs = sidebarDirs([session(home, wt), session(sibling), session(other), session(src)], [], [], {
			dirOrder, mayFollowHome: worktreePlacement(info, {}),
		});
		return { dirs, blocks: sidebarTree(dirs, info) };
	}
	function drag(saved: string[], root: string, id: string) {
		const { dirs, blocks } = draw(saved);
		const order = moveProjectBlock(blocks, dirs.map(d => d.path), root, { id, place: "after" }, [])!;
		const result = includeClosedMembers(orderWithHomes(order, dirs), root, id, saved, info, {});
		return flattenBlocks(draw(result).blocks).map(d => d.path);
	}
	expect(drag([home, other, sibling, wt, src], "/src", `project:${home}`)).toEqual([wt, sibling, src, other]);
	expect(drag([home, sibling, wt, other, src], home, `dir:${other}`)).toEqual([other, wt, sibling, src]);
});
