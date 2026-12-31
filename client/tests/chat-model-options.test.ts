import { expect, test } from "bun:test";
import { chatModelOptions, modelGroups, withModelLimits } from "../src/lib/chat-model-options";
import type { AccountLimits } from "../src/lib/account-limits";
import type { ModelInfo } from "../src/lib/types";

const m = (provider: string, id: string, name: string, extra: Partial<ModelInfo> = {}) => ({ provider, id, name, configured: true, ...extra }) as ModelInfo;
const cli = (id: string, name: string) => m("acp-agy", id, name);
const list = (models: ModelInfo[]) => chatModelOptions(models, id => id === "acp-agy" ? "Antigravity" : id);
const all = (models: ModelInfo[]) => chatModelOptions(models, id => id === "acp-agy" ? "Antigravity" : id, { all: true });
const includingUnavailable = (models: ModelInfo[]) => chatModelOptions(models, id => id === "acp-agy" ? "Antigravity" : id, { includeUnavailable: true });
/** The picker's group id of an agent CLI's models: the CLI alone, the same one its "any account" row uses. */
const CLI_GROUP = "acp-agy\0*";

test("shows all concrete CLI model types and no account entry, retaining dispatch IDs", () => {
	const rows = list([cli("agy-1", "agy-1"), cli("agy-1/hydrogen", "agy-1 · Gemini Hydrogen"), cli("agy-1/vendor/neon", "agy-1 · Gemini Neon"), m("proxy", "model", "API model")]);
	// an older server names the account by its internal id: that never shows, the models sit under the CLI
	expect(rows.map(r => [r.name, r.group, r.groupId, r.model.id])).toEqual([
		["Gemini Hydrogen", "Antigravity", CLI_GROUP, "agy-1/hydrogen"],
		["Gemini Neon", "Antigravity", CLI_GROUP, "agy-1/vendor/neon"],
		["API model", "proxy", "proxy", "model"],
	]);
});
test("empty catalogs, unusable and image models contribute no choices", () => {
	expect(list([cli("base", "Only an account"), m("proxy", "p", "", {configured:false}),m("proxy", "q", "gone", {available:false}),m("proxy", "i", "image", {imageGeneration:true})])).toEqual([]);
});
test("the picker keeps unavailable chat models disabled without adding them to commands", () => {
	const missing = m("cliproxy", "deepseek-4.1-flash", "DeepSeek", { available: false });
	const catalog = [missing, cli("base", "Account"), m("proxy", "i", "Image", { imageGeneration: true }), m("proxy", "k", "No key", { configured: false })];
	expect(chatModelOptions(catalog, id => id, { includeUnavailable: true }).map(r => r.model)).toEqual([missing]);
	expect(list(catalog)).toEqual([]);
});
test("one account's CLI is one group named by the CLI, without the account", () => {
	const rows = list([cli("agy-1", "me@x.test"), cli("agy-1/h", "me@x.test · Hydrogen")]);
	expect(rows.map(r => [r.name, r.group, r.groupId, r.model.id])).toEqual([["Hydrogen", "Antigravity", CLI_GROUP, "agy-1/h"]]);
});
test("models only one account offers sit under the CLI too, each value once, dispatching to that account", () => {
	// a legacy server lists a model twice; an account's unique model is not a group of its own
	const legacy = cli("a/x", "work · X");
	const rows = list([cli("a", "work"), cli("b", "work"), legacy, {...legacy}, cli("b/x", "work · X"), {...cli("b/only", "Only B"), account: "Antigravity - b@x.test"} as ModelInfo]);
	expect(rows.map(r => [r.name, r.group, r.groupId, r.model.id])).toEqual([["X", "Antigravity", CLI_GROUP, "a/x"], ["Only B", "Antigravity", CLI_GROUP, "b/only"]]);
});
test("the owner's catalog (accounts by email) is named by the CLI too", () => {
	const rows = list([cli("agy-1", "me@x.test"), cli("agy-1/neon", "me@x.test · Gemini Neon")]);
	expect(rows).toHaveLength(1);
	expect(rows[0]!.name).not.toContain("me@x.test");
	expect(rows.map(r => [r.name, r.group, r.groupId])).toEqual([["Gemini Neon", "Antigravity", CLI_GROUP]]);
});
test("a CLI model every account offers shows once, under the CLI", () => {
	const auto = (value: string, name: string) => m("acp-agy", `*/${value}`, name, { acpAuto: true });
	const rows = list([
		auto("neon", "Gemini Neon"),
		{ ...cli("agy-1/neon", "Neon"), account: "Antigravity - a@x.test" } as ModelInfo,
		{ ...cli("agy-2/neon", "Neon"), account: "Antigravity - b@x.test" } as ModelInfo,
		{ ...cli("agy-2/only", "Only B"), account: "Antigravity - b@x.test" } as ModelInfo,
	]);
	expect(rows.map(r => [r.name, r.group, r.groupId, r.model.id])).toEqual([["Gemini Neon", "Antigravity", CLI_GROUP, "*/neon"], ["Only B", "Antigravity", CLI_GROUP, "agy-2/only"]]);
});
test("an unusable 'any account' row does not hide the account row that can run the model", () => {
	const dead = m("acp-agy", "*/neon", "Neon", { acpAuto: true, available: false });
	const live = { ...cli("agy-1/neon", "Neon"), account: "Antigravity - a@x.test" } as ModelInfo;
	for (const rows of [list([dead, live]), includingUnavailable([dead, live])]) {
		expect(rows.map(r => [r.name, r.group, r.groupId, r.model.id])).toEqual([["Neon", "Antigravity", CLI_GROUP, "agy-1/neon"]]);
	}
	// nothing usable at all: the picker still lists the model once, disabled
	expect(all([dead]).map(r => [r.groupId, r.model.id])).toEqual([[CLI_GROUP, "*/neon"]]);
});

test("settings (all): unusable rows stay, and an account's own entry is never listed", () => {
	const one = all([cli("agy-1", "me@x.test"), cli("agy-1/neon", "me@x.test · Neon"), m("proxy", "p", "P", { configured: false })]);
	expect(one.map(r => [r.model.id, r.group, r.groupId])).toEqual([["agy-1/neon", "Antigravity", CLI_GROUP], ["p", "proxy", "proxy"]]);
	expect(all([cli("agy-1", "me@x.test")])).toEqual([]);
	const auto = m("acp-agy", "*/neon", "Neon", { acpAuto: true });
	const two = all([auto, cli("agy-1", "a"), cli("agy-1/neon", "a · Neon"), cli("agy-2", "b"), cli("agy-2/neon", "b · Neon")]);
	expect(two.map(r => [r.model.id, r.group])).toEqual([["*/neon", "Antigravity"]]);
});

test("groups actual CLIs together before APIs, then by configuration and name", () => {
	const groups = modelGroups(all([
		m("CLIProxy", "x", "X"), m("B", "profile/y", "Y", { api: "acp" }),
		m("A", "z", "Z", { configured: false }), m("acp-agy", "one/old", "Old", { available: false }),
		m("acp-codex", "one/w", "W", { configured: false }), cli("one/new", "New"),
	]), "en");
	expect(groups.map(g => g.name)).toEqual(["Antigravity", "B", "acp-codex", "CLIProxy", "A"]);
	expect(groups[0].models.map(m => m.name)).toEqual(["New", "Old"]);
});

test("picker and mentions use the same available accounts and restore them at reset", () => {
	const auto = m("acp-claude", "*/opus", "Opus", { acpAuto: true });
	const work = { ...auto, id: "work/opus", acpAuto: false };
	const home = { ...work, id: "home/opus" };
	const full = (profileId: string): [string, AccountLimits] => ["acp-claude\0" + profileId, { profileId, agent: "claude", status: "ok",
		windows: [{ id: "seven_day_opus", label: "Weekly · Opus", usedPercent: 100, windowMinutes: 10080, resetsAt: 1500 }] }];
	const readings = new Map([full("work")]);
	const rows = all([auto, work, home]);
	expect(withModelLimits(rows, readings, 1000)[0]).toMatchObject({ model: auto, ready: [home], blocked: undefined });
	expect(withModelLimits(all([work, home]), readings, 1000)[0]!.model.id).toBe(home.id);
	readings.set(...full("home"));
	expect(withModelLimits(rows, readings, 1000)[0]).toMatchObject({ ready: [], blocked: "잔량 없음" });
	expect(withModelLimits(rows, readings, 1500)[0]!.ready).toEqual([work, home]);
	expect(withModelLimits(all([auto, work, { ...home, available: false }]), readings, 1000)[0]!.blocked).toBe("잔량 없음");
	expect(withModelLimits(all([auto]))[0]!.blocked).toBeUndefined();
});

test("unavailable models retain distinct reasons and missing readings do not block a model", () => {
	const rows = all([m("api", "missing", "Missing", { available: false }), m("api", "key", "Key", { configured: false }),
		{ ...cli("a/x", "X"), accountSpent: { reason: "auth" as const, until: 2000 } }, cli("b/y", "Y")]);
	expect(withModelLimits(rows, undefined, 1000).map(o => o.blocked)).toEqual(["불러오지 못함", "키 없음", "로그인 필요", undefined]);
});
