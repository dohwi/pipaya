import { expect, test } from "bun:test";
import { mcpSummary, serverConfig, serverLabel } from "../src/lib/mcp-server";

const config = { name: "render_node", enabled: true, transport: "stdio", command: "render" } as const;
const ready = { ...config, status: "ready" as const, tools: [], serverTitle: "Remote name" };

test("MCP labels prefer user settings, then a live server title, then the ID", () => {
	expect(serverLabel({ ...ready, displayName: "Local name" })).toBe("Local name");
	expect(serverLabel(ready)).toBe("Remote name");
	expect(serverLabel({ ...ready, serverTitle: "  " })).toBe(config.name);
	expect(serverLabel({ ...ready, serverTitle: undefined })).toBe(config.name);
	for (const status of ["off", "connecting", "error"] as const) {
		expect(serverLabel({ ...ready, status })).toBe(config.name);
	}
});

test("saving preserves the MCP ID and explicit label, never the advertised title", () => {
	expect(serverConfig(ready)).toEqual(config);
	expect(serverConfig({ ...ready, displayName: "Local" })).toEqual({ ...config, displayName: "Local" });
});

test("slash suggestions contain only connected IDs, display labels and counts", () => {
	const summary = mcpSummary({ ready: 1, tools: 0, servers: [
		ready, { ...ready, name: "disabled", enabled: false, status: "off" },
		{ ...ready, name: "waiting", status: "connecting" }, { ...ready, name: "failed", status: "error" },
	] });
	expect(summary).toEqual({ total: 4, failed: 1, ready: 1, tools: 0, servers: [{ name: "render_node", label: "Remote name", count: 0 }] });
});
