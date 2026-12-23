import { describe, expect, test } from "bun:test";
import type { DirBlock } from "../src/lib/nav";
import type { SidebarBlock } from "../src/lib/projects";
import { barProjectRoot } from "../src/lib/bar-dirs";

const dir = (path: string): DirBlock => ({ path, tabs: [] });
const proj = (root: string, ...paths: string[]): SidebarBlock => ({ kind: "project", root, dirs: paths.map(dir) });
const lone = (path: string): SidebarBlock => ({ kind: "dir", dir: dir(path) });

const APP = proj("/r/app", "/r/app", "/r/app-web");
const OTHER = proj("/r/other", "/r/other");
const blocks: SidebarBlock[] = [APP, lone("/r/solo"), OTHER];

describe("barProjectRoot", () => {
	test("picked project holding the open folder", () => {
		expect(barProjectRoot(blocks, "/r/app-web", "/r/app", false)).toBe("/r/app");
		expect(barProjectRoot(blocks, "/r/app-web", "/r/app", true)).toBe("/r/app");
	});
	test("unpicked on a phone: the project around the open folder", () => {
		expect(barProjectRoot(blocks, "/r/app-web", null, true)).toBe("/r/app");
	});
	test("unpicked on a wider screen: one folder's tabs", () => {
		expect(barProjectRoot(blocks, "/r/app-web", null, false)).toBeNull();
	});
	test("lone folder: no project, on a phone either", () => {
		expect(barProjectRoot(blocks, "/r/solo", null, true)).toBeNull();
		expect(barProjectRoot(blocks, "/r/solo", null, false)).toBeNull();
	});
	test("no current path: the picked project, else nothing", () => {
		expect(barProjectRoot(blocks, null, "/r/app", false)).toBe("/r/app");
		expect(barProjectRoot(blocks, undefined, "/r/other", true)).toBe("/r/other");
		expect(barProjectRoot(blocks, null, null, true)).toBeNull();
	});
	test("picked project that does not hold the current folder", () => {
		expect(barProjectRoot(blocks, "/r/other", "/r/app", false)).toBeNull();
		// on a phone the project around the open folder stands in for it
		expect(barProjectRoot(blocks, "/r/other", "/r/app", true)).toBe("/r/other");
		expect(barProjectRoot(blocks, "/r/solo", "/r/app", true)).toBeNull();
	});
});
