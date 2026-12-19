import { expect, test } from "bun:test";
import { catalogIdError } from "../src/lib/catalog-id";
import type { McpServerInfo } from "../src/lib/types";
import { serverConfig, serverLabel } from "../src/lib/mcp-server";

test("catalog form hints match the new-ID limits and reject invalid input without rewriting it", () => {
	for (const [kind, max] of [["mcp", 32], ["subagent", 40], ["skill", 64], ["template", 64], ["extension", 80]] as const) {
		for (const valid of ["2", "team-tools-2", "my-mcp", "my-server", "a".repeat(max)]) expect(catalogIdError(kind, valid)).toBe("");
		for (const invalid of ["", "my_tool", "GitHub", "my.tool", "a b", "한글", " a", "a ", "-a", "a-", "a--b", "a".repeat(max + 1)]) {
			expect(catalogIdError(kind, invalid)).toContain(String(max));
		}
	}
});

test("free-form display labels never become server IDs, even when two servers share a label", () => {
	const displayName = "GitHub 도구 #1";
	for (const name of ["browser_hub", "browser-hub"]) {
		const info: McpServerInfo = { name, displayName, enabled: false, transport: "stdio", status: "off", tools: [] };
		expect(serverLabel(info)).toBe(displayName);
		expect(serverConfig(info)).toMatchObject({ name, displayName });
	}
});
