import { expect, test } from "bun:test";
import { absolute, childOf, duplicateName, parentOf, snapshot, under, type TreeScope } from "../src/lib/tree-actions";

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
