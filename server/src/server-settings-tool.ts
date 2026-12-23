import Type, { type Static } from "typebox";
import { parse } from "./errors.ts";
import type { ToolDef } from "./tools.ts";

export const SERVER_SETTINGS_TOOL = "server_settings";
export const SETTINGS_HELP = "Read or change pipaya server settings without a token. Read first; change only what the user requested. show(section?) lists sections or reads one. set(section, values) patches one section. CLI model picker: show cli, then set cli with {profile, value, hidden} using exact ids. For shortcuts and device settings use app_settings. See pipaya-usage for schemas and clickable [Settings](pipaya://settings/general) links.";
const sections = ["cli", "defaults", "endpoint", "system", "fallback", "image", "roles", "compaction", "workdir", "tools"] as const;
const parameters = Type.Object({
	action: Type.Unsafe<"show" | "set">({ type: "string", enum: ["show", "set"] }),
	section: Type.Optional(Type.Unsafe<typeof sections[number]>({ type: "string", enum: [...sections] })),
	values: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { minProperties: 1, description: "set only: see show for the current setting and write format" })),
}, { additionalProperties: false });
export type SettingsSection = NonNullable<Static<typeof parameters>["section"]>;
export type SettingsOps = (section: SettingsSection, values?: Record<string, unknown>) => Promise<unknown>;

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
				const result = section ? await ctx.serverSettings(section, values) : sections;
				return { content: [{ type: "text", text: JSON.stringify(result) }], details: { action, section } };
			},
		};
	},
};
