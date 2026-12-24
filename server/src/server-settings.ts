import { homedir } from "node:os";
import Type from "typebox";
import { AcpFailoverBody, type AcpFailover } from "./acp/failover.ts";
import { AcpCompactionBody, acpAgentList, type AcpProfiles } from "./acp/profiles.ts";
import { ESCALATE_MINUTES, type ClientSettings } from "./client-settings.ts";
import { CompactionSettingsBody, type CompactionSettings } from "./compaction.ts";
import { DefaultSelection, DelegatePolicy, EndpointDefaultBody, WorkdirBody, type Configuration } from "./configuration.ts";
import { badRequest, notFound, parse } from "./errors.ts";
import type { EventBus } from "./events.ts";
import { FallbackModelSchema, type FallbackModelSettings } from "./fallback-model.ts";
import { GuardUpdateSchema, type GuardSettings } from "./guard.ts";
import { ImageModelSchema, type ImageModelSettings } from "./image-generation.ts";
import { ROLE_NAME, RoleSelection, type ModelRoles } from "./model-roles.ts";
import { RetentionSettingsSchema, type Retention } from "./retention.ts";
import { ScheduleSettingsBody, type Scheduler } from "./scheduler.ts";
import type { SettingsOps } from "./server-settings-tool.ts";
import { settingsHref, type SettingsLinkTarget } from "./shared/settings-links.ts";
import type { SkillService } from "./skills.ts";
import { listSubagents, subagentKey } from "./subagents.ts";
import { SystemModelBody, type SystemModelInput, type SystemModelSettings } from "./system-model.ts";
import { endpointOf, realtimeSocketOf, RealtimeSettingsSchema, VoiceSettingsSchema, type VoiceSettings } from "./voice-input.ts";

// Deliberately not an HTTP proxy. No tokens, account details, login folders, proxy URLs,
// prompts, executable configuration or approval policies. A change that weakens the command guard or lets the server
// delete more is refused with a link: the user makes it in Settings, where the consequences are shown.
const strict = { additionalProperties: false };
const Visibility = Type.Object({
	profile: Type.String(), value: Type.String({ minLength: 1, maxLength: 200 }), hidden: Type.Boolean(),
}, strict);
const Role = Type.Object({ role: Type.String({ pattern: ROLE_NAME.source }), model: Type.Union([RoleSelection, Type.Null()]) }, strict);
const Default = Type.Object({ model: Type.Union([DefaultSelection, Type.Null()]) }, strict);
const System = Type.Partial(Type.Omit(SystemModelBody, ["prompts"]), strict);
const Compact = Type.Partial(Type.Omit(CompactionSettingsBody, ["prompt"]), strict);
// Which models and roles agents may pick stays with the user; the counts are plain limits.
const DelegateLimits = Type.Partial(Type.Pick(DelegatePolicy, ["maxConcurrent", "maxCalls", "maxTurns", "maxMinutes", "stallMinutes"]), strict);
const Switch = Type.Object({ name: Type.String({ minLength: 1, maxLength: 100 }), enabled: Type.Boolean() }, strict);
const RetentionPatch = Type.Partial(RetentionSettingsSchema, strict);
const Notify = Type.Object({ escalateMinutes: Type.Optional(Type.Integer()), quietPeers: Type.Optional(Type.Boolean()) }, strict);
// Addresses and keys decide where recordings go: Settings only.
const Voice = Type.Partial(Type.Object({
	...Type.Pick(VoiceSettingsSchema, ["enabled", "model", "language", "mode"]).properties,
	realtime: Type.Partial(Type.Omit(RealtimeSettingsSchema, ["url"]), strict),
}), strict);
const byHand = (what: string, target: SettingsLinkTarget) => badRequest(`${what} is left to the user: give them [Settings](${settingsHref(target)})`);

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

export function settingsOps({ configuration: config, acpProfiles, systemModel, applySystem, fallbackModel, imageModel, modelRoles, compactionSettings, bus, guard, retention, scheduler, voice, failover, clientSettings, skills, home = homedir() }: {
	configuration: Configuration; acpProfiles: AcpProfiles; systemModel: SystemModelSettings; applySystem: (input: Partial<SystemModelInput>) => void;
	fallbackModel: FallbackModelSettings; imageModel: ImageModelSettings; modelRoles: ModelRoles; compactionSettings: CompactionSettings; bus: EventBus;
	guard: GuardSettings; retention: Retention; scheduler: Scheduler; voice: VoiceSettings; failover: AcpFailover; clientSettings: ClientSettings; skills: SkillService; home?: string;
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
				if (values) applySystem(parse(System, values));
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
				if (values) {
					compactionSettings.set(parse(Compact, values));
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
			case "delegate": {
				if (values) {
					config.setDelegatePolicy({ ...config.delegatePolicy(), ...parse(DelegateLimits, values) });
					changed("tools", config.toolsInfo());
				}
				return { ...config.delegatePolicy(), set: "{maxConcurrent?, maxCalls?, maxTurns?, maxMinutes?, stallMinutes?} (maxCalls, maxTurns, maxMinutes: 0 = no limit)" };
			}
			case "subagents": {
				const list = () => listSubagents(config.defaultWorkdir(), home, config.disabledSubagents()).filter((r) => r.scope === "global");
				if (values) {
					const { name, enabled } = parse(Switch, values);
					if (!list().some((r) => r.name === name)) throw notFound(`global subagent role "${name}"`);
					config.setSubagentEnabled(subagentKey({ scope: "global", name }), enabled);
					bus.publish(null, "skills_updated", { name: "", scope: "global", project: "", source: "files" });
				}
				return { roles: list().map(({ name, enabled }) => ({ name, enabled })), set: "{name, enabled}" };
			}
			case "skills": {
				if (values) {
					const { name, enabled } = parse(Switch, values);
					const { project } = skills.set(name, { scope: "global", enabled });
					bus.publish(null, "skills_updated", { name, scope: "global", project });
				}
				return { skills: skills.list().skills.map((s) => ({ name: s.name, scope: s.scope, enabled: s.globalEnabled })), set: "{name, enabled}: the default for every folder" };
			}
			case "cliCompaction":
				if (values) { acpProfiles.setCompaction(parse(AcpCompactionBody, values)); changed("acp"); }
				return { ...acpProfiles.compaction(), supports: Object.fromEntries(acpAgentList().map((a) => [a.id, a.compaction])), set: "{claude|codex: {auto?, thresholdPercent?, tokenLimit?}}; applies to CLIs started from now on" };
			case "failover":
				if (values) { failover.set(parse(AcpFailoverBody, values)); changed("acp"); }
				return { ...failover.get(), set: "{claude|codex|agy: {enabled?, onSignedOut?}}" };
			case "guard":
				if (values) {
					const patch = parse(GuardUpdateSchema, values);
					if (Object.values(patch).includes(false)) throw byHand("Turning a command guard off", "guard");
					guard.set(patch);
					changed("guard");
				}
				return { ...guard.get(), set: "{<name>: true}" };
			case "notifications": {
				const get = () => ({ escalateMinutes: clientSettings.escalateMs() / 60_000, quietPeers: clientSettings.quietPeers() });
				if (values) {
					const { updatedAt } = clientSettings.put("notificationPolicy", { ...get(), ...parse(Notify, values) }, undefined);
					bus.publish(null, "client_settings_updated", { key: "notificationPolicy", updatedAt, origin: "agent" });
				}
				return { ...get(), set: `{escalateMinutes?: ${ESCALATE_MINUTES.join("|")}, quietPeers?}` };
			}
			case "retention": {
				if (values) {
					const cur = retention.get();
					const next = { ...cur, ...parse(RetentionPatch, values) };
					if (next.enabled && (!cur.enabled || next.days < cur.days || (cur.onlyClosed && !next.onlyClosed))) throw byHand("Deleting more chats automatically", "retention");
					retention.set(next);
					changed("retention");
				}
				return { ...retention.get(), set: "{enabled?, days?, onlyClosed?}" };
			}
			case "schedules": {
				if (values) {
					const { historyDays } = parse(ScheduleSettingsBody, values);
					const cur = scheduler.historyDays();
					if (historyDays > 0 && (cur === 0 || historyDays < cur)) throw byHand("Deleting finished tasks sooner", "schedules");
					scheduler.setHistoryDays(historyDays);
				}
				return { historyDays: scheduler.historyDays(), set: "{historyDays} (0 = keep forever)" };
			}
			case "voice": {
				if (values) {
					const patch = parse(Voice, values);
					const cur = voice.get();
					voice.set({ ...cur, ...patch, realtime: { ...cur.realtime, ...patch.realtime } });
					// the switch alone says nothing about the connection; anything else needs a new check
					if (Object.keys(patch).some((k) => k !== "enabled")) voice.clearTest();
					changed("voice");
				}
				const { enabled, model, language, mode, realtime } = voice.get();
				const { url: _url, ...live } = realtime;
				const addressSet = (mode === "realtime" ? realtimeSocketOf(realtime) : endpointOf(voice.get())) !== null;
				return { enabled, mode, model, language, realtime: live, addressSet, connectionChecked: voice.getTest()?.ok ?? null, note: "The microphone shows only after Check connection passes in Settings. Address and API key are set there too." };
			}
		}
	};
}
