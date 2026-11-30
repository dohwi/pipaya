import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { compileModule } from "svelte/compiler";
import ts from "typescript";
import type { DragMarks as DragMarksType } from "../src/lib/drag-marks.svelte";

// Compile the real rune module with Svelte, rather than substituting fake $state globals (as tests/store-parts.test.ts does).
let DragMarks: typeof DragMarksType;
let dir: string;
beforeAll(async () => {
	dir = await mkdtemp(join(process.cwd(), "tests", ".drag-marks-"));
	const source = ts.transpileModule(await Bun.file(resolve("src/lib/drag-marks.svelte.ts")).text(), { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext } }).outputText;
	await writeFile(join(dir, "drag-marks.mjs"), compileModule(source, { filename: "drag-marks.svelte.js", generate: "client" }).js.code);
	({ DragMarks } = await import(join(dir, "drag-marks.mjs")));
});
afterAll(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

describe("row highlight", () => {
	test("hovering a row marks it, leaving clears it", () => {
		const m = new DragMarks();
		m.hover("a", true);
		expect(m.over("a")).toBe(true);
		expect(m.over("b")).toBe(false);
		m.hover("a", false);
		expect(m.over("a")).toBe(false);
	});
	test("leaving a row does not clear the mark of the row that took over", () => {
		const m = new DragMarks();
		m.hover("a", true);
		m.hover("b", true);
		m.hover("a", false); // the old row's leave arrives after the new row's enter
		expect(m.over("b")).toBe(true);
	});
});

describe("tab drop line", () => {
	test("before and after sit on one row at a time", () => {
		const m = new DragMarks();
		m.setTab("a", "before");
		expect(m.tabLine("a")).toBe("before");
		expect(m.tabLine("b")).toBeNull();
		m.setTab("b", "after");
		expect(m.tabLine("a")).toBeNull();
		expect(m.tabLine("b")).toBe("after");
	});
	test("clearing a row that does not hold the line leaves it alone", () => {
		const m = new DragMarks();
		m.setTab("a", "after");
		m.setTab("b", null);
		expect(m.tabLine("a")).toBe("after");
		m.setTab("a", null);
		expect(m.tabLine("a")).toBeNull();
	});
});

describe("carried blocks", () => {
	test("the carried block fades and the block it would land beside shows a line", () => {
		const m = new DragMarks();
		m.setBlock("dir:/a", { id: "dir:/b", place: "after" });
		expect(m.blockMark("dir:/a")).toEqual({ carried: true, before: false, after: false, over: false });
		expect(m.blockMark("dir:/b")).toEqual({ carried: false, before: false, after: true, over: false });
		expect(m.blockMark("dir:/c")).toEqual({ carried: false, before: false, after: false, over: false });
	});
	test("hovering the middle of a block marks it as a merge target (`over`)", () => {
		const m = new DragMarks();
		m.setBlock("dir:/a", { id: "dir:/b", place: "over" });
		expect(m.blockMark("dir:/b")).toEqual({ carried: false, before: false, after: false, over: true });
		m.setBlock("dir:/a", { id: "project:manual:p1", place: "over" });
		expect(m.blockMark("dir:/b").over).toBe(false);
		expect(m.blockMark("project:manual:p1")).toEqual({ carried: false, before: false, after: false, over: true });
	});
	test("a block never draws a line or merge mark on itself", () => {
		const m = new DragMarks();
		m.setBlock("dir:/a", { id: "dir:/a", place: "before" });
		expect(m.blockMark("dir:/a")).toEqual({ carried: true, before: false, after: false, over: false });
		m.setBlock("dir:/a", { id: "dir:/a", place: "over" });
		expect(m.blockMark("dir:/a")).toEqual({ carried: true, before: false, after: false, over: false });
	});
	test("dropping clears everything", () => {
		const m = new DragMarks();
		m.setBlock("server:s", { id: "server:t", place: "before" });
		expect(m.blockMark("server:t").before).toBe(true);
		m.setBlock(null, null);
		expect(m.blockMark("server:s").carried).toBe(false);
		expect(m.blockMark("server:t").before).toBe(false);
	});
	test("server-scoped marks never highlight an identical path on another server", () => {
		const m = new DragMarks();
		m.setBlock("dir:/app", { id: "dir:/api", place: "over" }, "srv-a");
		expect(m.blockMark("dir:/app", "srv-a").carried).toBe(true);
		expect(m.blockMark("dir:/api", "srv-a").over).toBe(true);
		expect(m.blockMark("dir:/app", "srv-b")).toEqual({ carried: false, before: false, after: false, over: false });
		expect(m.blockMark("dir:/api", "srv-b")).toEqual({ carried: false, before: false, after: false, over: false });
	});
});

describe("projectDropIn", () => {
	test("lights up only when a carried folder lands inside the project (header over or beside/over a member)", () => {
		const m = new DragMarks();
		const members = ["/a", "/b"];

		// Hovering the project header's merge zone -> inside project
		m.setBlock("dir:/x", { id: "project:manual:p1", place: "over" }, "s1");
		expect(m.projectDropIn("manual:p1", members, "s1")).toBe(true);
		expect(m.projectDropIn("manual:p2", members, "s1")).toBe(false);

		// Hovering before/after the project itself -> outside (top-level reorder between blocks)
		m.setBlock("dir:/x", { id: "project:manual:p1", place: "before" }, "s1");
		expect(m.projectDropIn("manual:p1", members, "s1")).toBe(false);
		m.setBlock("dir:/x", { id: "project:manual:p1", place: "after" }, "s1");
		expect(m.projectDropIn("manual:p1", members, "s1")).toBe(false);

		// Hovering any member folder (before / after / over) -> inside project
		for (const place of ["before", "after", "over"] as const) {
			m.setBlock("dir:/x", { id: "dir:/b", place }, "s1");
			expect(m.projectDropIn("manual:p1", members, "s1")).toBe(true);
		}

		// Reordering a member within the same project keeps the project highlighted
		m.setBlock("dir:/a", { id: "dir:/b", place: "after" }, "s1");
		expect(m.projectDropIn("manual:p1", members, "s1")).toBe(true);

		// Hovering a standalone folder outside the project -> false
		m.setBlock("dir:/a", { id: "dir:/z", place: "after" }, "s1");
		expect(m.projectDropIn("manual:p1", members, "s1")).toBe(false);
	});

	test("ignores self-targets, non-folder drags, empty drops, and other servers", () => {
		const m = new DragMarks();
		const members = ["/a", "/b"];

		// Self target never lights up
		m.setBlock("dir:/a", { id: "dir:/a", place: "after" }, "s1");
		expect(m.projectDropIn("manual:p1", members, "s1")).toBe(false);

		// Different server never lights up
		m.setBlock("dir:/x", { id: "dir:/b", place: "after" }, "s1");
		expect(m.projectDropIn("manual:p1", members, "s2")).toBe(false);

		// Server drag never lights up a project
		m.setBlock("server:s1", { id: "project:manual:p1", place: "over" }, "s1");
		expect(m.projectDropIn("manual:p1", members, "s1")).toBe(false);

		// Cleared drag returns false
		m.setBlock(null, null, null);
		expect(m.projectDropIn("manual:p1", members, "s1")).toBe(false);
	});
});
