import Type from "typebox";
import { parse } from "./errors.ts";
import { settingsHref, type SettingsLinkTarget } from "./shared/settings-links.ts";
import type { ToolDef } from "./tools.ts";

export const SERVER_SETTINGS_TOOL = "server_settings";
export const SETTINGS_HELP = "Use this tool for pipaya server settings, including model selection. No HTTP request or admin token needed. Stable import has no agent tool: chat approval cannot enable it. The server owner uses [Backup](pipaya://settings/backup) → Import from stable. show() lists sections. Read show(section), set(section, values) only as requested, then verify with show(section). Select an existing model via system (internal helper), defaults (new chats), endpoint, fallback, image, roles or compaction. Section models manages custom API models: add, patch (including id), delete or refresh, not selection. Writes follow the server owner approval policy, not ask_user. Section cli also shows or hides models in the CLI picker: set {profile, value, hidden} with exact ids from show. Section icons sets the icon of an MCP server, skill or subagent role. For shortcuts and device settings use app_settings. When a result has `link`, give it to the user as [label](link) if they should look or finish by hand. Weakening the command guard or deleting more chats or task history is refused; the user does that in Settings. See pipaya-usage for schemas and more links.";
/** Every section and the place in Settings that shows it (null: no single place, or managed from the chat). */
export const SECTION_LINKS = {
	models: "api", cli: "acp", cliCompaction: "acp", failover: "acp", defaults: "defaults", endpoint: "api", system: "system-model", fallback: "fallback-model",
	image: "image-model", roles: "defaults", compaction: "compaction", workdir: "workdir", tools: "tools", delegate: "delegate", subagents: "tools", skills: null,
	guard: "guard", notifications: "notification-policy", retention: "retention", schedules: "schedules", voice: "voice", icons: null,
} as const satisfies Record<string, SettingsLinkTarget | null>;
export type SettingsSection = keyof typeof SECTION_LINKS;
const sections = Object.keys(SECTION_LINKS) as SettingsSection[];
const parameters = Type.Object({
	action: Type.Unsafe<"show" | "set">({ type: "string", enum: ["show", "set"] }),
	section: Type.Optional(Type.Unsafe<SettingsSection>({ type: "string", enum: [...sections] })),
	values: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { minProperties: 1, description: "set only: read the section first; see pipaya-usage for write formats" })),
}, { additionalProperties: false });
/** Where the call comes from: `icons` resolves project items and picture files from the session's folder. */
export interface SettingsCaller { cwd: string; pictureAllowed(real: string): boolean; signal?: AbortSignal; confirmModels?: (question: string) => Promise<() => void> }
export type SettingsOps = (section: SettingsSection, values?: Record<string, unknown>, caller?: SettingsCaller) => Promise<object>;

export const serverSettingsTool: ToolDef = {
	name: SERVER_SETTINGS_TOOL, description: SETTINGS_HELP,
	create(cwd, _roots, ctx) {
		return {
			name: SERVER_SETTINGS_TOOL, label: "Server settings", description: SETTINGS_HELP, parameters, executionMode: "sequential",
			async execute(_id, input, signal) {
				if (!ctx?.serverSettings) throw new Error("Server settings unavailable in this session");
				const { action, section, values } = parse(parameters, input);
				if (action !== "show" && action !== "set" || section !== undefined && !sections.includes(section)) throw new Error("Unknown server settings action or section");
				if (action === "set" ? !section || !values : values !== undefined) throw new Error("Use show(section?) or set(section, values)");
				const here = ctx.getCwd?.() ?? cwd;
				const caller = { signal, cwd: here, pictureAllowed: (real: string) => ctx.sidebar?.pictureAllowed(here, real) ?? false };
				const target = section && SECTION_LINKS[section];
				const result = section ? { ...await ctx.serverSettings(section, values, caller), ...(target ? { link: settingsHref(target) } : {}) } : sections;
				return { content: [{ type: "text", text: JSON.stringify(result) }], details: { action, section } };
			},
		};
	},
};
