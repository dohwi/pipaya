import { describe, expect, test } from "bun:test";
import type { DirBlock } from "../src/lib/nav";
import type { SidebarBlock } from "../src/lib/projects";
import { barProjectRoot } from "../src/lib/bar-dirs";

const dir = (path: string): DirBlock => ({ path, tabs: [] });
const proj = (root: string, ...paths: string[]): SidebarBlock => ({ kind: "project", root, dirs: paths.map(dir) });
const lone = (path: string): SidebarBlock => ({ kind: "dir", dir: dir(path) });
/** A plain folder row carrying the folders above it: block metadata, never a project of its own. */
const nested = (path: string, ...ancestors: string[]): SidebarBlock => ({ kind: "dir", dir: dir(path), ancestors });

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

describe("barProjectRoot: plain nested folders", () => {
	const ONE = nested("/r/plain/one", "/r/plain");
	const TWO = nested("/r/plain/two", "/r/plain");
	const tree: SidebarBlock[] = [lone("/r/plain"), ONE, TWO, APP, lone("/r/solo")];

	test("one folder's ancestors never pull its siblings into the bar, on a phone either", () => {
		expect(barProjectRoot(tree, "/r/plain/two", null, true)).toBeNull();
		expect(barProjectRoot(tree, "/r/plain/two", null, false)).toBeNull();
	});
	test("a stale pick of the shared ancestor joins nothing, desktop or phone", () => {
		expect(barProjectRoot(tree, "/r/plain/two", "/r/plain", true)).toBeNull();
		expect(barProjectRoot(tree, "/r/plain/one", "/r/plain", false)).toBeNull();
	});
	test("a stale pick leaves the project around the open folder in charge", () => {
		expect(barProjectRoot(tree, "/r/app-web", "/r/plain", true)).toBe("/r/app");
		expect(barProjectRoot(tree, "/r/plain/gone", "/r/plain", true)).toBeNull();
	});
	test("leaves the git project around another open folder in charge", () => {
		expect(barProjectRoot(tree, "/r/app-web", null, true)).toBe("/r/app");
		expect(barProjectRoot(tree, null, null, true)).toBeNull();
	});
	test("a manual project still groups its tabs on phones", () => {
		const manual: SidebarBlock = { kind: "project", root: "manual:m", manual: true, dirs: [dir("/r/m1"), dir("/r/m2")] };
		expect(barProjectRoot([manual], "/r/m2", null, true)).toBe("manual:m");
		expect(barProjectRoot([manual], "/r/m2", null, false)).toBeNull();
	});
});
