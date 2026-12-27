import { expect, test } from "bun:test";
import { absolute, childOf, duplicateName, parentOf, snapshot, treeLinkPath, under, type TreeScope } from "../src/lib/tree-actions";

test("tree paths: root, nested, UTF-8, Windows, and prefix collisions", () => {
	expect(absolute("/", "src/a")).toBe("/src/a");
	expect(absolute("C:\\repo\\", "src/a")).toBe("C:\\repo\\src\\a");
	expect(parentOf("a")).toBe("");
	expect(childOf("", "한 글")).toBe("한 글");
	expect(under("src/a", "src")).toBe(true);
	expect(under("src-old/a", "src")).toBe(false);
});

test("duplicates preserve the final extension without turning dotfiles into extensions", () => {
	expect(duplicateName("dir/.profile")).toBe("dir/.profile (1)");
	expect(duplicateName("dir/a.tar.gz", 2)).toBe("dir/a.tar (2).gz");
	expect(duplicateName("README")).toBe("README (1)");
	expect(duplicateName("src/docs.v2", 2, true)).toBe("src/docs.v2 (2)");
});

test("refuse an action if the selected entry changed type before confirmation", async () => {
	const s = { api: { workspaceStat: async () => ({ dir: true, version: "changed" }) } } as unknown as TreeScope;
	await expect(snapshot(s, "file", false)).rejects.toThrow();
});

test("chat links map to tree rows, preserving names and excluding ambiguous and out-of-tree paths", () => {
	const root = "/home/u/repo";
	for (const path of [".", "./", root, `${root}/`]) expect(treeLinkPath(root, path)).toBe("");
	for (const path of ["./src/./한 글/", `${root}/src/한 글`, "src/한 글"]) expect(treeLinkPath(root, path)).toBe("src/한 글");
	expect(treeLinkPath(root, " dir /a b ")).toBe(" dir /a b ");
	expect(treeLinkPath("/", "/.github/x")).toBe(".github/x");
	for (const path of ["", "../x", "a/../b", "/home/u/repo-old/foo", "/else", "a//b", "x\\y", "//host/a", "https://x", "javascript:foo", "file:///x", "C:/x", "a\nb", "a\0b", "src/.GIT/config"]) {
		expect(treeLinkPath(root, path), path).toBeNull();
	}
	expect(treeLinkPath("", "a")).toBeNull();
});

test("Windows tree links accept both separators, never a different drive, drive-relative path or share", () => {
	const root = "C:\\repo\\";
	for (const path of ["src/a.ts", "src\\a.ts", "C:\\repo\\src\\a.ts", "c:/REPO/src/a.ts"]) expect(treeLinkPath(root, path)).toBe("src/a.ts");
	expect(treeLinkPath("C:\\", "c:/src")).toBe("src");
	for (const path of ["D:/repo/x", "C:/repo-old/x", "C:repo", "C:/repo/../x", "/repo/a", "\\x", "\\\\host\\share"]) expect(treeLinkPath(root, path), path).toBeNull();
});
