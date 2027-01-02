import type { AgentMessage } from "@earendil-works/pi-agent-core";

export const BUILTIN_LOAD = "builtin_load";

export const management: ReadonlyMap<string, string> = new Map([
	["schedule", "scheduled prompts"],
	["sidebar", "projects, folders, icons, tab pins"],
	["app_settings", "device preferences and shortcuts"],
	["server_settings", "models and server configuration"],
	["mcp", "manage MCP servers, not their tools"],
]);

/** Only successful loader results in the retained transcript count, never model arguments. */
export function collectBuiltinReceipt(active: Set<string>, message: AgentMessage): void {
	if (message.role !== "toolResult" || message.toolName !== BUILTIN_LOAD || message.isError) return;
	const loaded = (message.details as { loaded?: unknown } | undefined)?.loaded;
	if (Array.isArray(loaded)) for (const name of loaded) if (management.has(name)) active.add(name);
}

export function loadedBuiltins(messages: readonly AgentMessage[]): Set<string> {
	const active = new Set<string>();
	for (const m of messages) collectBuiltinReceipt(active, m);
	return active;
}
