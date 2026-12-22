import Type from "typebox";
import type { AcpProfiles } from "./acp/profiles.ts";
import { CompactionSettingsBody, type CompactionSettings } from "./compaction.ts";
import { DefaultSelection, EndpointDefaultBody, WorkdirBody, type Configuration } from "./configuration.ts";
import { badRequest, parse } from "./errors.ts";
import type { EventBus } from "./events.ts";
import { FallbackModelSchema, type FallbackModelSettings } from "./fallback-model.ts";
import { ImageModelSchema, type ImageModelSettings } from "./image-generation.ts";
import { ROLE_NAME, RoleSelection, type ModelRoles } from "./model-roles.ts";
import type { SettingsOps } from "./server-settings-tool.ts";
import { SystemModelBody, type SystemModelInput, type SystemModelSettings } from "./system-model.ts";

// Deliberately not an HTTP proxy. No tokens, account details, login folders, proxy URLs,
// prompts, executable configuration, approval policies or destructive operations.
const strict = { additionalProperties: false };
const Visibility = Type.Object({
	profile: Type.String(), value: Type.String({ minLength: 1, maxLength: 200 }), hidden: Type.Boolean(),
}, strict);
const Role = Type.Object({ role: Type.String({ pattern: ROLE_NAME.source }), model: Type.Union([RoleSelection, Type.Null()]) }, strict);
const Default = Type.Object({ model: Type.Union([DefaultSelection, Type.Null()]) }, strict);
const System = Type.Partial(Type.Omit(SystemModelBody, ["prompts"]), strict);
const Compact = Type.Partial(Type.Omit(CompactionSettingsBody, ["prompt"]), strict);

export function cliPicker(profiles: AcpProfiles, values?: Record<string, unknown>) {
	if (values) {
		const { profile, value, hidden } = parse(Visibility, values);
		profiles.setModelHidden(profile, value, hidden);
	}
	return profiles.list().map(p => {
		const catalog = profiles.catalogs.get(p.id)?.models ?? [];
		const known = new Map(catalog.map(m => [m.value, m.name]));
		const hidden = new Set(p.hiddenModels);
		const ids = new Set([...known.keys(), ...hidden]);
		ids.delete("default");
		return {
			profile: p.id, agent: p.agent, enabled: p.enabled,
			models: [...ids].map(value => ({
				value, name: known.get(value), alias: p.modelOptions?.[value]?.name, hidden: hidden.has(value), available: known.has(value),
			})),
		};
	});
}

export function settingsOps({ configuration: config, acpProfiles, systemModel, applySystem, fallbackModel, imageModel, modelRoles, compactionSettings, bus }: {
	configuration: Configuration; acpProfiles: AcpProfiles; systemModel: SystemModelSettings; applySystem: (input: SystemModelInput) => void;
	fallbackModel: FallbackModelSettings; imageModel: ImageModelSettings; modelRoles: ModelRoles; compactionSettings: CompactionSettings; bus: EventBus;
}): SettingsOps {
	return async (section, values) => {
		const changed = (scope: string, data = {}) => bus.publish(null, "configuration_updated", { scope, ...data });
		switch (section) {
			case "cli": return { set: "{profile, value, hidden}", accounts: cliPicker(acpProfiles, values) };
			case "defaults": {
				if (values) changed("defaults", await config.setDefaults(parse(Default, values).model));
				return { model: config.defaults(), effective: config.effectiveDefaults(), set: "{model: {provider, model, thinkingLevel?, serviceTier?} or null}" };
			}
			case "endpoint": {
				const endpoints = values ? (await config.setEndpointDefault(parse(EndpointDefaultBody, values))).endpointDefaults : await config.endpointDefaults();
				if (values) changed("endpoint-default");
				return { endpoints, set: "{provider, profile?, model: id or null, thinkingLevel?, serviceTier?}" };
			}
			case "system": {
				if (values) applySystem({ model: systemModel.get().model, ...parse(System, values) });
				const { model, tasks, refreshEvery } = systemModel.get();
				return { model, tasks, refreshEvery };
			}
			case "fallback":
				if (values) { fallbackModel.set(parse(FallbackModelSchema, values)); changed("fallback-model"); }
				return fallbackModel.get();
			case "image":
				if (values) { imageModel.set(parse(ImageModelSchema, values)); changed("image-model"); }
				return imageModel.get();
			case "roles": {
				let roles = modelRoles.list();
				if (values) {
					const { role, model } = parse(Role, values);
					roles = modelRoles.setOne(role, model);
					changed("model-roles", { roles });
				}
				return { roles, set: "{role, model: {provider, model} or null}" };
			}
			case "compaction": {
				const cur = compactionSettings.get();
				if (values) {
					compactionSettings.set({ model: cur.model, auto: cur.auto, ...parse(Compact, values) });
					changed("compaction");
				}
				const { model, auto, thresholdPercent, keepRecentTokens, summaryMaxTokens } = compactionSettings.get();
				return { model, auto, thresholdPercent, keepRecentTokens, summaryMaxTokens };
			}
			case "workdir":
				if (values) changed("workdir", config.setWorkdir(parse(WorkdirBody, values).path));
				return { ...config.workdirInfo(), set: "{path: absolute directory or null}" };
			case "tools":
				if (values) throw badRequest("Tool permissions are read-only. Use [Tools](pipaya://settings/tools).");
				return config.toolsInfo();
		}
	};
}
