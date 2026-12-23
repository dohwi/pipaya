import { expect, test } from "bun:test";
import { letterMark, pickIcon } from "../src/lib/project-icons.svelte";

test("picks a plain favicon over variants, tiny sizes and unrelated files", () => {
	expect(pickIcon(["client/public/brand/canary/favicon-64.png", "client/public/brand/stable/favicon-16.png", "client/public/brand/stable/favicon-64.png"])).toBe("client/public/brand/stable/favicon-64.png");
	expect(pickIcon(["public/projects/x/icon.png", "public/favicon.ico", "public/favicon.svg"])).toBe("public/favicon.svg");
	expect(pickIcon(["src/icons.ts", "src/IconButton.svelte", "docs/logo-guide.md"])).toBeNull();
});

test("letter tile: the name's first letter, the same hue for the same name", () => {
	expect(letterMark("pipaya/app").letter).toBe("P");
	expect(letterMark("홈서버").letter).toBe("홈");
	expect(letterMark("...").letter).toBe("·");
	expect(letterMark("notes")).toEqual(letterMark("notes"));
});
