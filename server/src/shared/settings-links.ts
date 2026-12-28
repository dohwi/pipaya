/**
 * Where a `pipaya://settings/<target>` chat link may lead. Navigation only: a link never carries a server id, a value or
 * a command. Shared so the links the server hands to agents and the ones the app opens come from one list; the app says
 * which section and row each one is (client/src/lib/settings-link.ts).
 */
export const SETTINGS_LINK_TARGETS = [
	// this device
	"general", "display", "input", "notifications", "advanced", "terminal", "footer", "limits", "keys", "backup",
	// server and models
	"info", "devices", "models", "defaults", "compaction", "system-model", "fallback-model", "image-model",
	"api", "pisdk", "acp", "acp:agy", "acp:claude", "acp:codex", "acp:copilot", "acp:opencode", "acp:pi",
	// agent and workflow
	"tools", "delegate", "guard", "mcp", "sessions", "workdir", "system-prompt", "notification-policy", "retention",
	"templates", "voice", "schedules", "srvext",
] as const;
export type SettingsLinkTarget = (typeof SETTINGS_LINK_TARGETS)[number];
export const settingsHref = (target: SettingsLinkTarget) => `pipaya://settings/${target}` as const;
