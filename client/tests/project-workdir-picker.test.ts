import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { setLang } from "../src/lib/i18n";
import type { DirBlock } from "../src/lib/nav";
import { buildProjectWorkdirItems } from "../src/lib/project-workdir-model";

const dir = (path: string): DirBlock => ({ path, tabs: [] });

beforeEach(() => setLang("ko"));
afterAll(() => setLang("en"));

describe("buildProjectWorkdirItems", () => {
	const dirLabel = (p: string) => p.split("/").filter(Boolean).at(-1) ?? p;

	test("marks automatic first folder as current and omits reset when no explicit workdir is set", () => {
		const res = buildProjectWorkdirItems({
			proj: { id: "p1", name: "Work", dirs: ["/home/u/a", "/home/u/b"] },
			visibleDirs: [dir("/home/u/a"), dir("/home/u/b")],
			repos: {},
			wsHome: "/home/u",
			dirLabel,
		});
		expect(res.home).toBe("/home/u/a");
		expect(res.autoHome).toBe("/home/u/a");
		expect(res.items.map((i) => ({ id: i.id, current: !!i.current }))).toEqual([
			{ id: "d:/home/u/a", current: true },
			{ id: "d:/home/u/b", current: false },
			{ id: "__browse__", current: false },
		]);
		expect(res.items[0]?.sub).toContain("~/a");
		expect(res.items[1]?.sub).toBe("~/b");
	});

	test("marks explicit member workdir as current and offers reset to automatic default", () => {
		const res = buildProjectWorkdirItems({
			proj: { id: "p1", name: "Work", dirs: ["/home/u/a", "/home/u/b"], workdir: "/home/u/b" },
			visibleDirs: [dir("/home/u/a"), dir("/home/u/b")],
			repos: {},
			wsHome: "/home/u",
			dirLabel,
		});
		expect(res.home).toBe("/home/u/b");
		expect(res.autoHome).toBe("/home/u/a");
		expect(res.items.map((i) => ({ id: i.id, current: !!i.current }))).toEqual([
			{ id: "d:/home/u/a", current: false },
			{ id: "d:/home/u/b", current: true },
			{ id: "__browse__", current: false },
			{ id: "__reset__", current: false },
		]);
		expect(res.items[3]?.sub).toBe("~/a");
	});

	test("lists an external explicit workdir first as current ahead of member folders", () => {
		const res = buildProjectWorkdirItems({
			proj: { id: "p1", name: "Mono", dirs: ["/home/u/mono/api", "/home/u/mono/web"], workdir: "/home/u/mono" },
			visibleDirs: [dir("/home/u/mono/api")],
			repos: {},
			wsHome: "/home/u",
			dirLabel,
		});
		expect(res.home).toBe("/home/u/mono");
		expect(res.autoHome).toBe("/home/u/mono/api");
		expect(res.items.map((i) => ({ id: i.id, current: !!i.current }))).toEqual([
			{ id: "d:/home/u/mono", current: true },
			{ id: "d:/home/u/mono/api", current: false },
			{ id: "d:/home/u/mono/web", current: false },
			{ id: "__browse__", current: false },
			{ id: "__reset__", current: false },
		]);
	});
});
