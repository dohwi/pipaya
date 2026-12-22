import { ACP_AGENT_KINDS } from "@shared/cli-kinds";
import type { SettingsSectionAlias, SettingsTabId } from "./settings-search";

// Chat navigation only. Never forward a custom URI to the OS or accept server ids or mutations.
const targets = [
	"general", "keys", "backup", "info", "models", "tools", "mcp", "sessions", "schedules", "srvext",
	"devices", "guard", "defaults", "pisdk", "api", "acp", ...ACP_AGENT_KINDS.map(id => `acp:${id}` as const), "templates", "voice",
] as const satisfies readonly (SettingsTabId | SettingsSectionAlias)[];

export function settingsLink(href: string) {
	return targets.find(tab => href === `pipaya://settings/${tab}`);
}
