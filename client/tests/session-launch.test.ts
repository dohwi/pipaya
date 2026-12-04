import { describe, expect, test } from "bun:test";
import { DEFAULT_LAUNCH_PREFS, launchChoices, launchConnection, launchKey, readLaunchPrefs, resolveLaunch, type LaunchProfile } from "../src/lib/session-launch";
import { newMenuEntries } from "../src/lib/sidebar-model";
import type { ModelInfo } from "../src/lib/types";

const model = (provider: string, id: string, more: Partial<ModelInfo> = {}): ModelInfo => ({
	provider, id, name: id, api: "openai-completions", reasoning: false, thinkingLevels: [],
	contextWindow: 128_000, maxTokens: 4096, vision: false, imageGeneration: false, configured: true, available: true, ...more,
});
const account = (id: string, label: string, more: Partial<LaunchProfile> = {}): LaunchProfile => ({
	id, publicLabel: label, provider: "acp-agy", agentName: "Antigravity", enabled: true, setup: { installed: true, loggedIn: null }, ...more,
});
const api = { provider: "studio", model: "studio/default" };
const cli = { provider: "acp-agy", model: "agy-1" };
const models = [model(api.provider, api.model), model(cli.provider, cli.model, { api: "acp" }), model("studio", "other"), model(cli.provider, "agy-1/fast", { api: "acp" })];
const providers = [{ id: "studio", name: "Studio API" }];
const profiles = [account("agy-1", "Personal profile")];
const choices = launchChoices(models, providers, profiles);
const serverDefault = { ...api, thinkingLevel: "off" as const, serviceTier: null };

describe("launch choices", () => {
	test("groups by endpoint even with interleaved models; names each CLI profile once", () => {
		expect(choices.map((c) => [c.group.label, c.label])).toEqual([
			["Studio API", api.model], ["Studio API", "other"], ["Antigravity", "Personal profile"],
		]);
	});
	test("omits unavailable, image, unconfigured and stale CLI models; allows unknown status", () => {
		const bad = [model("studio", "image", { imageGeneration: true }), model("studio", "down", { available: false }), model("none", "key", { configured: false })];
		const onlyCli = models.filter((m) => m.api === "acp");
		for (const p of [undefined, account("agy-1", "x", { enabled: false }), account("agy-1", "x", { setup: { installed: false, loggedIn: null } }), account("agy-1", "x", { setup: { installed: true, loggedIn: false } })]) {
			expect(launchChoices([...bad, ...onlyCli], providers, p ? [p] : [])).toEqual([]);
		}
		expect(launchChoices(onlyCli, providers, [account("agy-1", " ")])[0]?.label).toBe("agy-1");
	});

	test("prefers the owner alias, then public label, then profile id; ignores private names", () => {
		const privateLabel = { label: "owner@example.test" };
		const named = account("agy-1", "Custom profile", { accountAlias: "agy-personal" });
		expect(launchChoices(models, providers, [named]).at(-1)?.label).toBe("agy-personal");
		expect(launchChoices(models, providers, [{ ...named, accountAlias: undefined }]).at(-1)?.label).toBe("Custom profile");
		const older = { ...named, ...privateLabel, publicLabel: undefined, accountAlias: undefined };
		expect(launchChoices(models, providers, [older]).at(-1)?.label).toBe("agy-1");
	});

	test("duplicate public labels or owner aliases remain distinct menu actions", () => {
		for (const alias of [undefined, "agy-personal"]) {
			const pairedProfiles = [account("agy-1", "Personal profile", { accountAlias: alias }), account("agy-2", "Personal profile", { accountAlias: alias })];
			const two = launchChoices([...models, model(cli.provider, "agy-2", { api: "acp" })], providers, pairedProfiles);
			const picks: string[] = [];
			const entries = newMenuEntries(undefined, { chat() {}, terminal() {}, launch: { choices: two, pick: (ref) => picks.push(ref.model) } });
			const accounts = entries.filter((item) => item.group?.id === cli.provider);
			expect(accounts.map((item) => item.label)).toEqual([`agy-1 · ${alias ?? "Personal profile"}`, `agy-2 · ${alias ?? "Personal profile"}`]);
			expect(new Set(accounts.map((item) => item.key)).size).toBe(2);
			accounts.forEach((item) => item.run());
			expect(picks).toEqual(["agy-1", "agy-2"]);
		}
	});

	test("a custom label matching a decorated label does not reintroduce ambiguity", () => {
		const accounts = [account("agy-1", "Personal"), account("agy-2", "Personal"), account("agy-3", "agy-1 · Personal")];
		const listed = [...models, ...["agy-2", "agy-3"].map((id) => model(cli.provider, id, { api: "acp" }))];
		expect(launchChoices(listed, providers, accounts).filter((x) => x.cli).map((x) => x.label)).toEqual([
			"agy-1 · Personal", "agy-2 · Personal", "agy-3 · agy-1 · Personal",
		]);
	});
});

describe("launch defaults", () => {
	test("server, recent, pinned and explicit choices share one resolver", () => {
		expect(resolveLaunch(DEFAULT_LAUNCH_PREFS, choices, models, serverDefault)).toEqual(serverDefault);
		expect(resolveLaunch({ default: "recent", recent: cli }, choices, models, serverDefault)).toMatchObject(cli);
		expect(resolveLaunch({ default: cli }, choices, models, serverDefault)).toMatchObject(cli);
		expect(resolveLaunch({ default: cli }, choices, models, serverDefault, api)).toEqual(serverDefault);
	});

	test("empty or stale preferences fall back without changing the pin; no choice returns null", () => {
		const missing = launchChoices(models, providers, []);
		const pinned = { default: cli };
		expect(resolveLaunch(pinned, missing, models, serverDefault)).toEqual(serverDefault);
		expect(pinned.default).toBe(cli);
		expect(resolveLaunch({ default: "recent" }, missing, models, serverDefault)).toEqual(serverDefault);
		expect(resolveLaunch(pinned, [], models, serverDefault)).toBeNull();
		expect(resolveLaunch(pinned, missing, models, { provider: "gone", model: "gone" })).toMatchObject(api);
	});

	test("keeps usable server CLI variant, but recent is profile-scoped and preserves API slashes", () => {
		const variant = { ...cli, model: "agy-1/fast" };
		expect(resolveLaunch(DEFAULT_LAUNCH_PREFS, choices, models, variant)).toMatchObject(variant);
		expect(launchConnection(variant)).toEqual(cli);
		expect(launchConnection(api)).toEqual(api);
		expect(launchKey({ provider: "a/b", model: "c" })).not.toBe(launchKey({ provider: "a", model: "b/c" }));
	});

	test("reads only stable ids and tolerates invalid stored values", () => {
		for (const value of [null, false, "", 0, [], { default: { ...cli, model: "" }, recent: false }]) expect(readLaunchPrefs(value)).toEqual(DEFAULT_LAUNCH_PREFS);
		expect(readLaunchPrefs({ default: { ...cli, label: "not stored" }, recent: api })).toEqual({ default: cli, recent: api });
	});
});
