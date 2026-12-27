import { describe, expect, test } from "bun:test";
import { accountNamedModels, DEFAULT_LAUNCH_PREFS, endpointModels, fetchNamedModels, launchChoices, launchConnection, launchKey, launchProfileOf, needsLaunchProfiles, readLaunchPrefs, resolveLaunch, type LaunchProfile } from "../src/lib/session-launch";
import { launchPreview } from "../src/components/settings/launch-preview";
import { newMenuEntries } from "../src/lib/sidebar-model";
import type { AcpProfile, ModelInfo } from "../src/lib/types";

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
const apiEndpoint = launchConnection(api), cliEndpoint = launchConnection(cli);
const serverDefault = { ...api, thinkingLevel: "off" as const, serviceTier: null };

describe("launch choices", () => {
	test("endpoint settings show missing models without launching them or mixing connections", () => {
		const missing = model("studio", "deepseek-4.1-flash", { available: false });
		const catalog = [missing, ...models, model("studio", "image", { imageGeneration: true }), model("studio", "key", { configured: false })];
		expect(endpointModels(apiEndpoint, catalog, { includeUnavailable: true })).toEqual([missing, models[0], models[2]]);
		expect(resolveLaunch({ default: "server" }, choices, catalog, null, apiEndpoint, [{ ...apiEndpoint, model: missing.id }])).toMatchObject(api);
	});
	test("groups by endpoint even with interleaved models; names each CLI profile once", () => {
		expect(choices.map((c) => [c.group.label, c.label])).toEqual([
			["Studio API", "Studio API"], ["Antigravity", "Personal profile"],
		]);
	});
	test("providers with the same saved name still open their own endpoint", () => {
		const two = launchChoices([...models,model("second","other")],[...providers,{id:"second",name:"Studio API"}],profiles).filter(c=>!c.cli);
		expect(two.map(c=>[c.ref.provider,c.label])).toEqual([["studio","studio · Studio API"],["second","second · Studio API"]]);
	});
	test("omits unavailable, image, unconfigured and stale CLI models; allows unknown status", () => {
		const bad = [model("studio", "image", { imageGeneration: true }), model("studio", "down", { available: false }), model("none", "key", { configured: false })];
		const onlyCli = models.filter((m) => m.api === "acp");
		for (const p of [undefined, account("agy-1", "x", { enabled: false }), account("agy-1", "x", { setup: { installed: false, loggedIn: null } }), account("agy-1", "x", { setup: { installed: true, loggedIn: false } })]) {
			expect(launchChoices([...bad, ...onlyCli], providers, p ? [p] : [])).toEqual([]);
		}
		expect(launchChoices(onlyCli, providers, [account("agy-1", " ")])[0]?.label).toBe("Antigravity");
	});

	test("names an account by its name (its email), else the public label, else its CLI; never the id", () => {
		const named = { ...account("agy-1", "Custom profile"), label: "owner@example.test", accountAlias: "agy-personal" };
		expect(launchChoices(models, providers, [named]).at(-1)?.label).toBe("owner@example.test");
		expect(launchChoices(models, providers, [{ ...named, label: undefined }]).at(-1)?.label).toBe("Custom profile");
		expect(launchChoices(models, providers, [{ ...named, label: " ", publicLabel: undefined }]).at(-1)?.label).toBe("Antigravity");
	});

	test("duplicate names are numbered in order and keep their own endpoint", () => {
		const pairedProfiles = [account("agy-1", "Personal profile"), account("agy-2", "Personal profile")];
		const two = launchChoices([...models, model(cli.provider, "agy-2", { api: "acp" })], providers, pairedProfiles).filter((c) => c.cli);
		expect(two.map((c) => [c.label, c.ref.profile])).toEqual([["Personal profile", "agy-1"], ["Personal profile (2)", "agy-2"]]);
	});

	// the "+" menu starts a chat on the device's launch default: no connection (or account) rows of its own
	test("the new chat menu lists a conversation and a terminal only", () => {
		expect(newMenuEntries(undefined, { chat() {}, terminal() {} }).map((item) => item.icon)).toEqual(["chat", "terminal"]);
	});

	test("a name that already looks numbered does not collide", () => {
		const accounts = [account("agy-1", "Personal"), account("agy-2", "Personal"), account("agy-3", "Personal (2)")];
		const listed = [...models, ...["agy-2", "agy-3"].map((id) => model(cli.provider, id, { api: "acp" }))];
		expect(launchChoices(listed, providers, accounts).filter((x) => x.cli).map((x) => x.label)).toEqual(["Personal", "Personal (3)", "Personal (2)"]);
	});
});

describe("account-named models", () => {
	test("a pending login cannot name or launch a previous account's models on an older server", () => {
		const waiting = launchProfileOf({ ...account("agy-1", "Antigravity 1"), label: "gone@example.test",
			setup: { installed: true, loggedIn: true, pending: true } } as AcpProfile);
		expect(waiting.label).toBeUndefined();
		expect(launchChoices(models, providers, [waiting]).filter((c) => c.cli)).toEqual([]);
		expect(accountNamedModels(models, [waiting])).toEqual([models[0], models[2]]);
	});

	test("an account's models carry its name and the picker group '<CLI> - <name>'; ids and other models stay", () => {
		const list = [model("studio", "x"), model(cli.provider, "agy-1", { api: "acp", name: "agy-1" }), model(cli.provider, "agy-1/fast", { api: "acp", name: "agy-1 · Fast" }),
			model(cli.provider, "agy-2", { api: "acp", name: "agy-2" }), model(cli.provider, "agy-2/fast", { api: "acp", name: "agy-2 · Fast" }), model(cli.provider, "gone", { api: "acp" })];
		const out = accountNamedModels(list, [{ ...account("agy-1", "agy-1"), label: "me@x.test" }, { ...account("agy-2", "agy-2"), label: "me@x.test" }]);
		expect(out.map((m) => [m.id, m.name, m.account])).toEqual([
			["x", "x", undefined], ["agy-1", "me@x.test", "Antigravity - me@x.test"], ["agy-1/fast", "Fast", "Antigravity - me@x.test"],
			["agy-2", "me@x.test (2)", "Antigravity - me@x.test (2)"], ["agy-2/fast", "Fast", "Antigravity - me@x.test (2)"], ["gone", "gone", undefined],
		]);
		expect(accountNamedModels(list, [])).toBe(list);
	});

	// settings read another server directly, not through its link: the same names, never "agy1 · Gemini"
	test("a directly read catalog is named by account; no profile read without CLI models; a failed read keeps names", async () => {
		const list = [model("studio", "x"), model(cli.provider, "agy1", { api: "acp", name: "agy1" }), model(cli.provider, "agy1/neon", { api: "acp", name: "agy1 · Gemini Neon" })];
		const profile = { ...account("agy1", "agy1"), label: "me@x.test", account: { email: "me@x.test" }, models: { defaultModel: { id: "neon", name: "Gemini Neon" } } } as unknown as AcpProfile;
		let reads = 0;
		const server = (models: ModelInfo[], profiles: () => Promise<{ profiles: AcpProfile[] }>) => ({ models: async () => models, acpProfiles: () => (reads++, profiles()) });
		const named = await fetchNamedModels(server(list, async () => ({ profiles: [profile] })));
		expect(named.map((m) => [m.name, m.account])).toEqual([["x", undefined], ["me@x.test", "Antigravity - me@x.test"], ["Gemini Neon", "Antigravity - me@x.test"]]);
		expect(named[1]!.cliDefaultModel).toEqual({ id: "neon", name: "Gemini Neon" });
		reads = 0;
		const apiOnly = [model("studio", "x")];
		expect(await fetchNamedModels(server(apiOnly, async () => ({ profiles: [] })))).toBe(apiOnly);
		expect(reads).toBe(0);
		expect(await fetchNamedModels(server(list, () => Promise.reject(new Error("down"))))).toBe(list);
		expect(await fetchNamedModels(server([], async () => ({ profiles: [] })))).toEqual([]);
	});
});

describe("launch defaults", () => {
	test("a refreshing catalog waits only for missing CLI accounts, not a usable pin, recent or default", () => {
		const pending = launchChoices(models, providers, []);
		expect(needsLaunchProfiles({ default: cliEndpoint }, choices, models, serverDefault)).toBe(false);
		expect(needsLaunchProfiles({ default: "recent", recent: cliEndpoint }, choices, models, null)).toBe(false);
		expect(needsLaunchProfiles(DEFAULT_LAUNCH_PREFS, choices, models, cli)).toBe(false);
		expect(needsLaunchProfiles({ default: apiEndpoint }, pending, models, cli)).toBe(false);
		expect(needsLaunchProfiles({ default: cliEndpoint }, pending, models, serverDefault)).toBe(true);
		expect(needsLaunchProfiles(DEFAULT_LAUNCH_PREFS, pending, models, cli)).toBe(true);
		expect(needsLaunchProfiles(DEFAULT_LAUNCH_PREFS, [], models, null)).toBe(true);
		// An ACP settings event invalidates the cached CLI accounts, but never the API endpoint.
		expect(needsLaunchProfiles({ default: apiEndpoint }, choices, models, cli, true)).toBe(false);
		expect(needsLaunchProfiles({ default: cliEndpoint }, choices, models, serverDefault, true)).toBe(true);
		expect(needsLaunchProfiles(DEFAULT_LAUNCH_PREFS, choices, models, cli, true)).toBe(true);
	});

	test("server, recent, pinned and explicit choices share one resolver", () => {
		expect(resolveLaunch(DEFAULT_LAUNCH_PREFS, choices, models, serverDefault)).toEqual(serverDefault);
		expect(resolveLaunch({ default: "recent", recent: cliEndpoint }, choices, models, serverDefault)).toMatchObject(cli);
		expect(resolveLaunch({ default: cliEndpoint }, choices, models, serverDefault)).toMatchObject(cli);
		expect(resolveLaunch({ default: cliEndpoint }, choices, models, serverDefault, apiEndpoint)).toEqual(serverDefault);
	});

	test("empty or stale preferences fall back without changing the pin; no choice returns null", () => {
		const missing = launchChoices(models, providers, []);
		const pinned = { default: cliEndpoint };
		expect(resolveLaunch(pinned, missing, models, serverDefault)).toEqual(serverDefault);
		expect(pinned.default).toBe(cliEndpoint);
		expect(resolveLaunch({ default: "recent" }, missing, models, serverDefault)).toEqual(serverDefault);
		expect(resolveLaunch(pinned, [], models, serverDefault)).toBeNull();
		expect(resolveLaunch(pinned, missing, models, { provider: "gone", model: "gone" })).toMatchObject(api);
	});

	test("keeps usable server CLI variant, but recent is profile-scoped and preserves API slashes", () => {
		const variant = { ...cli, model: "agy-1/fast" };
		expect(resolveLaunch(DEFAULT_LAUNCH_PREFS, choices, models, variant)).toMatchObject(variant);
		expect(launchConnection(variant)).toEqual(cliEndpoint);
		expect(launchConnection(api)).toEqual(apiEndpoint);
		expect(launchKey({ provider: "a/b", profile: "c" })).not.toBe(launchKey({ provider: "a", profile: "b/c" }));
	});

	test("an 'any account' server default launches as itself; on one account of its CLI it is that account's same model", () => {
		const two = [...models, model(cli.provider, "agy-2", { api: "acp" }), model(cli.provider, "agy-2/fast", { api: "acp" }), model(cli.provider, "*/fast", { api: "acp", acpAuto: true })];
		const list = launchChoices(two, providers, [...profiles, account("agy-2", "Work")]);
		const anyDefault = { provider: cli.provider, model: "*/fast", thinkingLevel: "high" as const, serviceTier: null };
		expect(needsLaunchProfiles(DEFAULT_LAUNCH_PREFS, [], two, anyDefault)).toBe(false);
		expect(needsLaunchProfiles(DEFAULT_LAUNCH_PREFS, choices, models, anyDefault)).toBe(true);
		expect(resolveLaunch(DEFAULT_LAUNCH_PREFS, list, two, anyDefault)).toEqual(anyDefault);
		expect(resolveLaunch({ default: { provider: cli.provider, profile: "agy-2" } }, list, two, anyDefault)).toEqual({ ...anyDefault, model: "agy-2/fast" });
		expect(resolveLaunch({ default: apiEndpoint }, list, two, anyDefault)?.provider).toBe("studio");
		// gone from the catalog (accounts down to one): the usual fallback
		expect(resolveLaunch(DEFAULT_LAUNCH_PREFS, choices, models, anyDefault)).toMatchObject({ provider: "studio" });
	});

	test("uses a per-endpoint default for explicit and pinned launches without changing the server default", () => {
		const defaults = [{...apiEndpoint, model:"other"}, {...cliEndpoint, model:"agy-1/fast"}];
		const resolve = (prefs = DEFAULT_LAUNCH_PREFS, explicit?: typeof apiEndpoint) => resolveLaunch(prefs, choices, models, serverDefault, explicit, defaults);
		expect(resolve()).toEqual(serverDefault);
		expect(resolve(DEFAULT_LAUNCH_PREFS, apiEndpoint)?.model).toBe("other");
		expect(resolve({default:cliEndpoint})?.model).toBe("agy-1/fast");
		expect(resolve({default:"recent", recent:cliEndpoint})?.model).toBe("agy-1/fast");
	});
	test("an endpoint default's own strength starts its model, never another endpoint's", () => {
		const ms = [...models, model("studio", "deep", { reasoning: true, thinkingLevels: ["low", "high"], defaultThinkingLevel: "low" })];
		const cs = launchChoices(ms, providers, profiles);
		const resolve = (defaults: Parameters<typeof resolveLaunch>[5], explicit?: typeof apiEndpoint) => resolveLaunch(DEFAULT_LAUNCH_PREFS, cs, ms, serverDefault, explicit, defaults);
		expect(resolve([{ ...apiEndpoint, model: "deep", thinkingLevel: "high" }], apiEndpoint)).toMatchObject({ model: "deep", thinkingLevel: "high" });
		// no strength saved: the model's own default, as before
		expect(resolve([{ ...apiEndpoint, model: "deep" }], apiEndpoint)).toMatchObject({ model: "deep", thinkingLevel: "low" });
		// the server default wins when nothing is chosen: its strength, not the endpoint's
		expect(resolve([{ ...apiEndpoint, model: api.model, thinkingLevel: "high" }])).toEqual(serverDefault);
		// explicitly opening the endpoint whose default equals the server default uses the endpoint's strength
		expect(resolve([{ ...apiEndpoint, model: api.model, thinkingLevel: "high" }], apiEndpoint)).toMatchObject({ model: api.model, thinkingLevel: "high" });
		// its saved speed too, and without one the model's own speed, never the server default's
		expect(resolve([{ ...apiEndpoint, model: "deep", serviceTier: "priority" }], apiEndpoint)).toMatchObject({ model: "deep", thinkingLevel: "low", serviceTier: "priority" });
		expect(resolve([{ ...apiEndpoint, model: api.model, thinkingLevel: "high" }], apiEndpoint)?.serviceTier).toBeNull();
		// a saved model that is gone falls back without carrying its strength over
		expect(resolve([{ ...apiEndpoint, model: "gone", thinkingLevel: "high" }], apiEndpoint)).toEqual(serverDefault);
	});
	test("invalid or removed endpoint models never dispatch to a sibling CLI account", () => {
		const other = {provider:cli.provider, profile:"agy-2"};
		const ms = [...models, model(cli.provider, other.profile), model(cli.provider,"agy-2/fast"), model(cli.provider,"agy-1/gone",{available:false})];
		const endpoints = launchChoices(ms,providers,[...profiles,account(other.profile,"Other")]);
		for (const invalid of ["agy-2/fast","agy-1/gone","missing"]) expect(resolveLaunch(DEFAULT_LAUNCH_PREFS,endpoints,ms,serverDefault,cliEndpoint,[{...cliEndpoint,model:invalid}])?.model).toBe(cli.model);
		expect(resolveLaunch(DEFAULT_LAUNCH_PREFS,choices,models,serverDefault,other)).toBeNull();
	});
	test("reads only stable ids and tolerates invalid stored values", () => {
		for (const value of [null, false, "", 0, [], { default: { ...cli, model: "" }, recent: false }]) expect(readLaunchPrefs(value)).toEqual(DEFAULT_LAUNCH_PREFS);
		expect(readLaunchPrefs({ default: { ...cli, label: "not stored" }, recent: api })).toEqual({ default: cliEndpoint, recent: apiEndpoint });
		// an old "any account" pair names no account: no pin to a "*" account
		expect(readLaunchPrefs({ default: { provider: cli.provider, model: "*/fast" } })).toEqual(DEFAULT_LAUNCH_PREFS);
	});
});


test("launch previews reflect the resolved connection, CLI model and options", () => {
	const cliModels = models.map(m => m.id === cli.model ? { ...m, cliDefaultModel: { id: "actual", name: "Effective CLI model" } } : m);
	const actual = resolveLaunch({ default: cliEndpoint }, choices, cliModels, serverDefault);
	const label = launchPreview(actual!, cliModels, choices);
	expect(label).toContain("Personal profile");
	expect(label).toContain("Effective CLI model");
	const fallback = resolveLaunch({ default: { provider: "gone" } }, choices, models, serverDefault);
	expect(launchPreview(fallback!, models, choices)).toContain("Studio API");
	expect(launchPreview({ ...api, thinkingLevel: "high", serviceTier: "priority" }, models, choices)).toContain("high · fast");
});
