import { expect, test } from "bun:test";
import { mcpMentions } from "../src/shared/mcp-mentions.ts";

test("MCP server identifiers preserve case, underscores, hyphens and trailing particles", () => {
	const text = "/mcp:Dev_2로 확인하고 /mcp:docs-3.\n/mcp:1";
	expect(mcpMentions(text).map(m => m.ref)).toEqual(["Dev_2", "docs-3", "1"]);
	for (const m of mcpMentions(text)) expect(text.slice(m.start, m.start + m.text.length)).toBe(`/mcp:${m.ref}`);
});

test("MCP references skip code, paths and invalid or partial names", () => {
	for (const text of ["/mcp:", "a/mcp:docs", "/mcp:docs/foo", "/mcp:docs.ext", "/mcp:docs:tool", `/mcp:${"s".repeat(33)}`, "` /mcp:docs `", "```\n/mcp:docs\n```", "~~~\n/mcp:docs"]) {
		expect(mcpMentions(text)).toEqual([]);
	}
});
