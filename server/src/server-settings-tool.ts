import Type from "typebox";
import { parse } from "./errors.ts";
import { settingsHref, type SettingsLinkTarget } from "./shared/settings-links.ts";
import type { ToolDef } from "./tools.ts";

export const SERVER_SETTINGS_TOOL = "server_settings";
export const SETTINGS_HELP = "Read or change pipaya server settings without a token. Read first; change only what the user requested. show(section?) lists sections or reads one. set(section, values) patches one section. Section cli also shows or hides models in the CLI picker: set {profile, value, hidden} with exact ids from show. For shortcuts and device settings use app_settings. When a result has `link`, give it to the user as [label](link) if they should look or finish by hand. Weakening the command guard or deleting more chats or task history is refused; the user does that in Settings. See pipaya-usage for schemas and more links.";
/** Every section and the place in Settings that shows it (null: skills are managed from the chat, not in Settings). */
export const SECTION_LINKS = {
	cli: "acp", cliCompaction: "acp", failover: "acp", defaults: "defaults", endpoint: "api", system: "system-model", fallback: "fallback-model",
	image: "image-model", roles: "defaults", compaction: "compaction", workdir: "workdir", tools: "tools", delegate: "delegate", subagents: "tools", skills: null,
	guard: "guard", notifications: "notification-policy", retention: "retention", schedules: "schedules", voice: "voice",
} as const satisfies Record<string, SettingsLinkTarget | null>;
export type SettingsSection = keyof typeof SECTION_LINKS;
const sections = Object.keys(SECTION_LINKS) as SettingsSection[];
const parameters = Type.Object({
	action: Type.Unsafe<"show" | "set">({ type: "string", enum: ["show", "set"] }),
	section: Type.Optional(Type.Unsafe<SettingsSection>({ type: "string", enum: [...sections] })),
	values: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { minProperties: 1, description: "set only: see show for the current setting and write format" })),
}, { additionalProperties: false });
export type SettingsOps = (section: SettingsSection, values?: Record<string, unknown>) => Promise<object>;

export const serverSettingsTool: ToolDef = {
	name: SERVER_SETTINGS_TOOL, description: SETTINGS_HELP,
	create(_cwd, _roots, ctx) {
		return {
			name: SERVER_SETTINGS_TOOL, label: "Server settings", description: SETTINGS_HELP, parameters, executionMode: "sequential",
			async execute(_id, input) {
				if (!ctx?.serverSettings) throw new Error("Server settings unavailable in this session");
				const { action, section, values } = parse(parameters, input);
				if (action !== "show" && action !== "set" || section !== undefined && !sections.includes(section)) throw new Error("Unknown server settings action or section");
				if (action === "set" ? !section || !values : values !== undefined) throw new Error("Use show(section?) or set(section, values)");
				const target = section && SECTION_LINKS[section];
				const result = section ? { ...await ctx.serverSettings(section, values), ...(target ? { link: settingsHref(target) } : {}) } : sections;
				return { content: [{ type: "text", text: JSON.stringify(result) }], details: { action, section } };
			},
		};
	},
};
