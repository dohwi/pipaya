import type { McpServer, McpServerInfo } from "./types";

export function serverLabel(s: McpServerInfo): string {
	return s.displayName?.trim() || (s.status === "ready" && s.serverTitle?.trim()) || s.name;
}

/** Never write a remote server's presentation metadata back to local settings. */
export function serverConfig(s: McpServerInfo): McpServer {
	const { serverTitle: _title, status: _s, error: _e, tools: _t, ...rest } = s;
	return rest;
}
