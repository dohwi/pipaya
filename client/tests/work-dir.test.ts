import { describe, expect, it } from "bun:test";
import { pane, splitAt } from "../src/lib/layout";
import { sidebarDirs, workDir } from "../src/lib/nav";
import { flattenBlocks, projectBlocks } from "../src/lib/projects";
import { pinDirOrder } from "../src/lib/sidebar.svelte";
import { rowMenuEntries } from "../src/lib/sidebar-model";
import type { TerminalInfo } from "../src/lib/terminal";
import type { Group, Session } from "../src/lib/types";

const s = (id: string, cwd: string, activeDir?: string | null): Session => ({ id, title: id, cwd, activeDir, createdAt: 1 }) as unknown as Session;

describe("workDir", () => {
	it("is where the agent works now, not what decides the sidebar row", () => {
		expect(workDir(s("a", "/w/app", "/w/app-x"))).toBe("/w/app-x");
		expect(workDir(s("a", "/w/app", null))).toBe("/w/app");
		expect(workDir(s("a", "/w/app"))).toBe("/w/app"); // an older server sends no activeDir
		expect(workDir({ id: "t:1", cwd: "/w/t" } as unknown as TerminalInfo)).toBe("/w/t");
	});
});

const repo = (top: string, branch: string) => ({ root: "/w/app", top, branch });
const repos = {
	"/w/app": repo("/w/app", "main"),
	"/w/app-x": repo("/w/app-x", "feat/x"),
	"/w/app-y": repo("/w/app-y", "feat/y"),
};

describe("sessions whose agent moved into a worktree", () => {
	const sessions = [s("a", "/w/app"), s("b", "/w/app", "/w/app-x"), s("c", "/w/app", "/w/app-y")];

	it("stay under the folder they were made in, and no worktree becomes a row", () => {
		expect(sidebarDirs(sessions, [], []).map((d) => [d.path, d.tabs.map((t) => t.id)])).toEqual([["/w/app", ["a", "b", "c"]]]);
	});

	it("keep the project of that folder, never joining their worktrees to it", () => {
		const dirs = sidebarDirs([...sessions, s("d", "/w/app-y")], [], []);
		expect(dirs.map((d) => d.path)).toEqual(["/w/app", "/w/app-y"]);
		const blocks = projectBlocks(dirs, repos);
		expect(blocks).toHaveLength(1);
		expect(blocks[0]!.kind === "project" && blocks[0]!.dirs.map((d) => d.path)).toEqual(["/w/app", "/w/app-y"]);
		expect(flattenBlocks(blocks).map((d) => d.path)).toEqual(["/w/app", "/w/app-y"]);
	});

	it("carry a group to the folder most of its panes were made in", () => {
		const g = { id: "g", name: "g", layout: splitAt(splitAt(pane("b"), "b", "c", "right"), "c", "d", "right"), createdAt: 1 } as unknown as Group;
		const dirs = sidebarDirs([...sessions, s("d", "/w/app", "/w/app-x")], [g], []);
		expect(dirs.map((d) => d.path)).toEqual(["/w/app"]);
		expect(dirs[0]!.tabs.map((t) => t.id)).toContain("g");
	});
});

describe("a folder order pinned by hand", () => {
	it("keeps its slots, and an unseen folder lands after the placed ones", () => {
		const moved = [s("a", "/w/first"), s("b", "/w/studio", "/w/studio-wt"), s("c", "/w/last"), s("d", "/w/brand-new")];
		const dirOrder = ["/w/first", "/w/logo", "/w/studio", "/w/last"];
		const dirs = sidebarDirs(moved, [], [], { dirOrder });
		expect(dirs.map((d) => d.path)).toEqual(["/w/first", "/w/studio", "/w/last", "/w/brand-new"]);

		expect(pinDirOrder(dirOrder, dirs.map((d) => d.path))).toEqual(["/w/first", "/w/logo", "/w/studio", "/w/last", "/w/brand-new"]);
		// Consecutive unseen folders before a placed folder preserve their relative order
		expect(pinDirOrder(["/w/a", "/w/b"], ["/w/a", "/w/wt1", "/w/wt2", "/w/b", "/w/new1", "/w/new2"])).toEqual([
			"/w/a",
			"/w/wt1",
			"/w/wt2",
			"/w/b",
			"/w/new1",
			"/w/new2",
		]);
		// Already pinned list returns null (no-op)
		expect(pinDirOrder(["/w/first", "/w/last"], ["/w/first", "/w/last"])).toBeNull();
	});
});

describe("the row menu's 작업 폴더 옮기기", () => {
	it("is offered for conversations when the sidebar can pick, never for terminals or split tabs", () => {
		const picked: string[] = [];
		const act = { renameTab: () => {}, renameGroup: () => {}, groupWith: () => {}, closeSession: () => {}, closeTerminal: () => {}, moveWorkdir: (x: { id: string }) => picked.push(x.id) };
		const chat = rowMenuEntries({ kind: "session", x: { id: "s1", title: "Chat" } }, act);
		expect(chat.map((e) => e.icon)).toEqual(["pencil", "columns", "fork", "x"]);
		chat.find((e) => e.icon === "fork")!.run();
		expect(picked).toEqual(["s1"]);
		expect(rowMenuEntries({ kind: "terminal", x: { id: "t1", title: "sh" } }, act).map((e) => e.icon)).not.toContain("fork");
		expect(rowMenuEntries({ kind: "group", g: { id: "g1", name: "G" } }, act).map((e) => e.icon)).not.toContain("fork");
		const { moveWorkdir: _, ...without } = act;
		expect(rowMenuEntries({ kind: "session", x: { id: "s1", title: "Chat" } }, without).map((e) => e.icon)).not.toContain("fork");
	});
});
