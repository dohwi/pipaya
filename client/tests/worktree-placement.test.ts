import { expect, test } from "bun:test";
import { findSessionNeighbour } from "../src/lib/store/groups-ops";
import { orderWithHomes, sidebarDirs } from "../src/lib/nav";
import { flattenBlocks, projectBlocks, worktreePlacement, type ProjectOverrides, type RepoMap } from "../src/lib/projects";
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

test("closing a conversation follows the rendered order, including a separated worktree", () => {
	const dirs = [...flattenBlocks(view({ ungrouped: [wt] }).blocks), dirForLast()];
	expect(findSessionNeighbour({ id: home, dirs, group: undefined, lastPane: {}, shows: () => true })).toBe("/last");
});

function dirForLast() {
	return sidebarDirs([session("/last")], [])[0]!;
}
