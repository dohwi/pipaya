import { describe, expect, it } from "bun:test";
import { buildContextBreakdown, isMcpToolName, measureHistoryBytes } from "../src/context.ts";

describe("context breakdown", () => {
	it("distinguishes MCP tools from built-in tools and sums enabled tool bytes", () => {
		expect(isMcpToolName("mcp_search")).toBe(true);
		expect(isMcpToolName("mcp_docmost_get_page")).toBe(true);
		expect(isMcpToolName("read")).toBe(false);
		expect(isMcpToolName("bash")).toBe(false);

		const breakdown = buildContextBreakdown({
			systemPrompt: "hello",
			envContext: "env",
			skillsPrompt: "<skills/>",
			instructions: [{ bytes: 100 }, { bytes: 50 }],
			toolSpecs: [
				{ name: "read", enabled: true, bytes: 200 },
				{ name: "edit", enabled: false, bytes: 999 }, // disabled: excluded
				{ name: "mcp_search", enabled: true, bytes: 120 },
				{ name: "mcp_github_pr", enabled: true, bytes: 380 },
			],
			historyBytes: 1234,
		});

		expect(breakdown.systemPromptBytes).toBe(Buffer.byteLength("hello") + Buffer.byteLength("env") + Buffer.byteLength("<skills/>"));
		expect(breakdown.instructionsBytes).toBe(150);
		expect(breakdown.builtinToolsBytes).toBe(200);
		expect(breakdown.mcpToolsBytes).toBe(500);
		expect(breakdown.historyBytes).toBe(1234);
	});

	it("handles zero/empty inputs safely", () => {
		const breakdown = buildContextBreakdown({
			systemPrompt: "",
			skillsPrompt: "",
			instructions: [],
			toolSpecs: [],
			historyBytes: -10,
		});
		expect(breakdown).toEqual({
			systemPromptBytes: 0,
			instructionsBytes: 0,
			builtinToolsBytes: 0,
			mcpToolsBytes: 0,
			historyBytes: 0,
		});
	});

	it("measures UTF-8 history bytes across text, thinking, and tool calls", () => {
		const msgs = [
			{ role: "user", content: "안녕" }, // 6 bytes in UTF-8
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "hmm" }, // 3 bytes
					{ type: "text", text: "ok" }, // 2 bytes
					{ type: "toolCall", name: "read", arguments: { path: "a.ts" } }, // 4 + 15 = 19 bytes
				],
			},
			null,
			{ role: "user" },
		];
		expect(measureHistoryBytes(msgs)).toBe(6 + 3 + 2 + 4 + Buffer.byteLength(JSON.stringify({ path: "a.ts" })));
	});
});
