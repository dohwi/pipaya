import { expect, test } from "bun:test";
import { chatModelOptions } from "../src/lib/chat-model-options";
import type { ModelInfo } from "../src/lib/types";

const m = (provider: string, id: string, name: string, extra: Partial<ModelInfo> = {}) => ({ provider, id, name, configured: true, ...extra }) as ModelInfo;
const cli = (id: string, name: string) => m("acp-agy", id, name);
const list = (models: ModelInfo[]) => chatModelOptions(models, id => id === "acp-agy" ? "Antigravity" : id);

test("shows all concrete CLI model types and no automatic profile row, retaining dispatch IDs", () => {
	const rows = list([cli("agy-1", "agy-1"), cli("agy-1/hydrogen", "agy-1 · Gemini Hydrogen"), cli("agy-1/vendor/neon", "agy-1 · Gemini Neon"), m("proxy", "model", "API model")]);
	// an older server names the account by its internal id: that never shows, the models sit under the CLI
	expect(rows.map(r => [r.name, r.group, r.model.id])).toEqual([["Gemini Hydrogen", "Antigravity", "agy-1/hydrogen"], ["Gemini Neon", "Antigravity", "agy-1/vendor/neon"], ["API model", "proxy", "model"]]);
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
test("two accounts offering the same named model remain distinct", () => {
	const rows = list([cli("a", "work"), cli("b", "work"), cli("a/x", "work · X"), cli("b/x", "work · X")]);
	// still two groups (by account), each named by the account, never by its id
	expect(rows.map(r => [r.name, r.group, r.groupId])).toEqual([["X", "Antigravity - work", "acp-agy\0a"], ["X", "Antigravity - work", "acp-agy\0b"]]);
});

test("an account-named model is grouped as '<CLI> - <account>'", () => {
	const rows = list([cli("agy-1", "me@x.test"), {...cli("agy-1/h", "Hydrogen"), account: "Antigravity - me@x.test"} as ModelInfo]);
	expect(rows.map(r => [r.name, r.group])).toEqual([["Hydrogen", "Antigravity - me@x.test"]]);
});

test("the owner's catalog (accounts by email) groups under '<CLI> - <email>' before the accounts are read", () => {
	const rows = list([cli("agy-1", "me@x.test"), cli("agy-1/neon", "me@x.test · Gemini Neon")]);
	expect(rows.map(r => [r.name, r.group])).toEqual([["Gemini Neon", "Antigravity - me@x.test"]]);
});

test("a CLI model every account offers shows once, under the CLI; one only some account offers keeps its account row", () => {
	const auto = (value: string, name: string) => m("acp-agy", `*/${value}`, name, { acpAuto: true });
	const rows = list([
		auto("neon", "Gemini Neon"),
		{ ...cli("agy-1/neon", "Neon"), account: "Antigravity - a@x.test" } as ModelInfo,
		{ ...cli("agy-2/neon", "Neon"), account: "Antigravity - b@x.test" } as ModelInfo,
		{ ...cli("agy-2/only", "Only B"), account: "Antigravity - b@x.test" } as ModelInfo,
	]);
	expect(rows.map(r => [r.name, r.group, r.model.id])).toEqual([["Gemini Neon", "Antigravity", "*/neon"], ["Only B", "Antigravity - b@x.test", "agy-2/only"]]);
});

test("settings (all): unusable rows stay, and an account's own entry stays while its CLI has no 'any account' rows", () => {
	const all = (models: ModelInfo[]) => chatModelOptions(models, id => id === "acp-agy" ? "Antigravity" : id, { all: true });
	const one = all([cli("agy-1", "me@x.test"), cli("agy-1/neon", "me@x.test · Neon"), m("proxy", "p", "P", { configured: false })]);
	expect(one.map(r => [r.model.id, r.group])).toEqual([["agy-1", "Antigravity - me@x.test"], ["agy-1/neon", "Antigravity - me@x.test"], ["p", "proxy"]]);
	const auto = m("acp-agy", "*/neon", "Neon", { acpAuto: true });
	const two = all([auto, cli("agy-1", "a"), cli("agy-1/neon", "a · Neon"), cli("agy-2", "b"), cli("agy-2/neon", "b · Neon")]);
	expect(two.map(r => [r.model.id, r.group])).toEqual([["*/neon", "Antigravity"]]);
});
