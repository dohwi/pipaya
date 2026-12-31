import type { McpInfo, McpServer, McpServerInfo } from "./types";

export function serverLabel(s: McpServerInfo): string {
	return s.displayName?.trim() || (s.status === "ready" && s.serverTitle?.trim()) || s.name;
}

/** Never write a remote server's presentation metadata back to local settings. */
export function serverConfig(s: McpServerInfo): McpServer {
	const { serverTitle: _title, status: _s, error: _e, tools: _t, ...rest } = s;
	return rest;
}

/** Share the footer request with the slash menu. Keep only public labels and counts, not transport settings. */
export function mcpSummary(info: McpInfo) {
	return {
		ready: info.ready, tools: info.tools, total: info.servers.length,
		failed: info.servers.filter(s => s.status === "error").length,
		servers: info.servers.filter(s => s.enabled && s.status === "ready").map(s => ({
			name: s.name, label: serverLabel(s), count: s.tools.length,
		})),
	};
}
