import { describe, expect, test } from "bun:test";
import { chatSearchMatches } from "../src/lib/chat-search";

describe("chat search", () => {
	const fields = ["Release review", "@ux-lead", "품질 검토", "Remote Server", "Sonnet", "/work/pipaya"];
	test("matches all words across fields, case-insensitively and in any order", () => {
		expect(chatSearchMatches(" SONNET\t검토 @ux remote  ", ...fields)).toBe(true);
		expect(chatSearchMatches("pipaya @ux missing", ...fields)).toBe(false);
	});
	test("ignores empty terms and optional fields", () => {
		expect(chatSearchMatches("  \t ", undefined)).toBe(true);
		expect(chatSearchMatches("@unknown", undefined)).toBe(false);
	});
});
