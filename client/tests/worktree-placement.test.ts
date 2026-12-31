import { expect, test } from "bun:test";
import { includeClosedMembers, moveProjectBlock } from "../src/lib/dir-drop";
import { pane, splitAt } from "../src/lib/layout";
import { sidebarDirs, workDir, type BlockOpts } from "../src/lib/nav";
import { flattenBlocks, projectBlocks, type ProjectOverrides, type RepoMap } from "../src/lib/projects";
import { findSessionNeighbour } from "../src/lib/store/groups-ops";
import type { Group, Session } from "../src/lib/types";

// The home checkout, one worktree of it, an unrelated folder and one more repository.
const home = "/app", wt = "/app-x", other = "/notes";
const lib = "/lib", libWt = "/lib-wt";
const repos: RepoMap = {
	[home]: { root: home, top: home, branch: "main" },
	[wt]: { root: home, top: wt, branch: "fix/sidebar" },
	[other]: null,
	[lib]: { root: lib, top: lib, branch: "main" },
	[libWt]: { root: lib, top: libWt, branch: "feat/lib" },
};
const session = (id: string, cwd: string, activeDir: string | null = null, createdAt = 1) =>
	({ id, title: id, cwd, activeDir, createdAt }) as unknown as Session;
const group = (id: string, ...ids: string[]) =>
	({ id, name: id, layout: ids.slice(1).reduce((l, x) => splitAt(l, ids[0]!, x, "right"), pane(ids[0]!)), createdAt: 1 }) as unknown as Group;

/** Sidebar rows and blocks for `sessions`, with the repository metadata the sidebar would have fetched. */
function draw(sessions: Session[], groups: Group[] = [], o: BlockOpts = {}, over: ProjectOverrides = {}) {
	const dirs = sidebarDirs(sessions, groups, [], o);
	const blocks = projectBlocks(dirs, repos, over);
	return { dirs, paths: dirs.map((d) => d.path), blocks, flat: flattenBlocks(blocks).map((d) => d.path) };
}

test("a conversation whose agent moved into a worktree stays under the folder it was made in; the worktree gets no row", () => {
	const a = session("a", home, wt, 1);
	const b = session("b", other, null, 2);
	for (const s of [a, { ...a, activeDir: null } as Session]) {
		const { paths, blocks } = draw([s, b]);
		expect(paths).toEqual([home, other]);
		expect(blocks.every((x) => x.kind === "dir")).toBe(true);
		expect(blocks.flatMap((x) => (x.kind === "dir" ? x.dir.tabs.map((t) => t.id) : []))).toEqual(["a", "b"]);
	}
	expect(workDir(a)).toBe(wt);
});

test("another repository's worktree is no row either, and the two repositories stay apart", () => {
	const a = session("a", home, wt, 1);
	const b = session("b", lib, libWt, 2); // a worktree of /lib
	const c = session("c", lib, other, 3); // moved into a folder of a different repository
	expect(draw([a, b, c]).paths).toEqual([home, lib]);
	const blocks = draw([a, b, c]).blocks;
	expect(blocks.every((x) => x.kind === "dir")).toBe(true);
	expect(blocks.flatMap((x) => (x.kind === "dir" ? x.dir.tabs.map((t) => t.id) : []))).toEqual(["a", "b", "c"]);
});

test("returning to the home folder changes no row, and leaves no leftover worktree folder", () => {
	const away = draw([session("a", home, wt, 1), session("b", other, null, 2)]);
	const back = draw([session("a", home, null, 1), session("b", other, null, 2)]);
	expect(back.paths).toEqual(away.paths);
	expect(back.flat).toEqual(away.flat);
	expect(back.paths).not.toContain(wt);
});

test("hand-moving a conversation to another folder still lists it under the folder it was made in", () => {
	// 작업 폴더 옮기기 sets activeDir; the workspace view follows it, the sidebar row does not.
	const a = session("a", home, other, 1);
	const b = session("b", other, null, 2);
	const { paths, dirs } = draw([a, b]);
	expect(paths).toEqual([home, other]);
	expect(dirs.find((d) => d.path === home)!.tabs.map((t) => t.id)).toEqual(["a"]);
	expect(dirs.find((d) => d.path === other)!.tabs.map((t) => t.id)).toEqual(["b"]);
	expect(workDir(a)).toBe(other);
	expect(workDir(b)).toBe(other);
	const adopted = draw([{ ...a, cwd: other, activeDir: null }, b]);
	expect(adopted.paths).toEqual([other]);
	expect(adopted.dirs[0]!.tabs.map(t => t.id)).toEqual(["a", "b"]);
});

test("pinned tabs lead their folder, and a pinned folder stays as an empty row", () => {
	const a = session("a", home, wt, 1);
	const b = session("b", home, null, 2);
	expect(draw([a, b], [], { pinnedTabs: ["a"] }).dirs[0]!.tabs.map((t) => t.id)).toEqual(["a", "b"]);
	expect(draw([a, b], [], { tabOrder: ["b", "a"] }).dirs[0]!.tabs.map((t) => t.id)).toEqual(["b", "a"]);
	const kept = draw([session("a", home, wt, 1)], [], { keep: [wt], dirOrder: [home, other] });
	expect(kept.paths).toEqual([home, wt]);
	expect(kept.dirs[1]!.tabs).toEqual([]);
	// Once the conversation is back, the worktree has no row to inherit a place from.
	expect(draw([session("a", home, null, 1)], [], { dirOrder: [home, wt] }).paths).toEqual([home]);
});

test("a group is placed at the cwd most of its panes were made in, ties at the first pane's", () => {
	const sessions = [session("a", home, null, 1), session("b", home, null, 2), session("c", other, null, 3), session("d", other, null, 4)];
	const majority = draw(sessions, [group("g", "a", "b", "c")]);
	expect(majority.paths).toEqual([home, other]);
	expect(majority.dirs[0]!.tabs.map((t) => t.id)).toEqual(["g"]);
	expect(majority.dirs[1]!.tabs.map((t) => t.id)).toEqual(["d"]);

	const tie = draw([session("a", home, null, 1), session("b", other, null, 2)], [group("g", "a", "b")]);
	expect(tie.paths).toEqual([home]);
	expect(tie.dirs[0]!.tabs.map((t) => t.id)).toEqual(["g"]);
});

test("closing a conversation follows the rows it is listed in, not its worktree", () => {
	const { paths, dirs } = draw([session("a", home, wt, 1), session("b", other, null, 2)]);
	expect(paths).toEqual([home, other]);
	expect(dirs[0]!.tabs.map((t) => t.id)).toEqual(["a"]);
	expect(findSessionNeighbour({ id: "a", dirs, group: undefined, lastPane: {}, shows: () => true })).toBe("b");
	expect(findSessionNeighbour({ id: "b", dirs, group: undefined, lastPane: {}, shows: () => true })).toBe("a");
});

test("a manual project keeps its folders and drawn place; no hidden worktree row jumps a drag", () => {
	const over: ProjectOverrides = { projects: [{ id: "work", name: "Work", dirs: [home, other] }] };
	const sessions = [session("a", home, wt, 1), session("b", other, null, 2), session("c", "/end", null, 3)];
	const { dirs, blocks, flat } = draw(sessions, [], {}, over);
	expect(flat).toEqual([home, other, "/end"]);
	const moved = moveProjectBlock(blocks, dirs.map((d) => d.path), "manual:work", { id: "dir:/end", place: "after" }, [home, other])!;
	const redrawn = draw(sessions, [], { dirOrder: moved }, over);
	expect(redrawn.flat).toEqual(["/end", home, other]);
	expect(redrawn.blocks[1]).toMatchObject({ kind: "project", root: "manual:work" });
	// A closed member rejoins next to its visible sibling, still without a worktree placeholder.
	const saved = includeClosedMembers(redrawn.dirs.map((d) => d.path), "project:manual:work", "dir:/end", moved, repos, over);
	expect(saved).not.toContain(wt);
});

test("a scheduled conversation stays out of the folder rows, whatever its workdir", () => {
	const job = { ...session("job", home, wt, 1), scheduled: true } as Session;
	expect(draw([job]).paths).toEqual([]);
	expect(draw([job, session("a", home, wt, 2)]).dirs[0]!.tabs.map((t) => t.id)).toEqual(["a"]);
});

test("separate folders of one repository keep their own rows and one project", () => {
	const sessions = [session("a", home, wt, 1), session("b", wt, null, 2), session("c", other, null, 3)];
	const { paths, blocks } = draw(sessions);
	expect(paths).toEqual([home, wt, other]);
	expect(blocks[0]).toMatchObject({ kind: "project", root: home });
	expect(blocks[0]!.kind === "project" && blocks[0]!.dirs.map((d) => d.path)).toEqual([home, wt]);
	// The moved conversation does not travel to /app-x: it is still listed under /app.
	expect(blocks[0]!.kind === "project" && blocks[0]!.dirs[0]!.tabs.map((t) => t.id)).toEqual(["a"]);
});
