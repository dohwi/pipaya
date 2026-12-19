import { expect, test } from "bun:test";
import { catalogIdError } from "../src/lib/catalog-id";

test("catalog form hints match the new-ID limits and reject invalid input without rewriting it", () => {
	for (const [kind, max] of [["subagent", 40], ["skill", 64], ["template", 64], ["extension", 80]] as const) {
		for (const valid of ["2", "team-tools-2", "my-server", "a".repeat(max)]) expect(catalogIdError(kind, valid)).toBe("");
		for (const invalid of ["", "my_tool", "GitHub", "my.tool", "a b", "한글", " a", "a ", "-a", "a-", "a--b", "a".repeat(max + 1)]) {
			expect(catalogIdError(kind, invalid)).toContain(String(max));
		}
	}
});
