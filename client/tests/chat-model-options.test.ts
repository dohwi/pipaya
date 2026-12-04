import { expect, test } from "bun:test";
import { chatModelOptions, composerModelScope } from "../src/lib/chat-model-options";
import type { ModelInfo } from "../src/lib/types";

const m = (provider: string, id: string, name: string, extra: Partial<ModelInfo> = {}) => ({ provider, id, name, configured: true, ...extra }) as ModelInfo;
const cli = (id: string, name: string) => m("acp-agy", id, name);
const list = (models: ModelInfo[]) => chatModelOptions(models, id => id === "acp-agy" ? "Antigravity" : id);

test("shows all concrete CLI model types and no automatic profile row, retaining dispatch IDs", () => {
	const rows = list([cli("agy-1", "agy-1"), cli("agy-1/hydrogen", "agy-1 · Gemini Hydrogen"), cli("agy-1/vendor/neon", "agy-1 · Gemini Neon"), m("proxy", "model", "API model")]);
	expect(rows.map(r => [r.name, r.group, r.model.id])).toEqual([["Gemini Hydrogen", "Antigravity · agy-1", "agy-1/hydrogen"], ["Gemini Neon", "Antigravity · agy-1", "agy-1/vendor/neon"], ["API model", "proxy", "model"]]);
});
test("empty catalogs, unusable and image models contribute no choices", () => {
	expect(list([cli("base", "Only an account"), m("proxy", "p", "", {configured:false}),m("proxy", "q", "gone", {available:false}),m("proxy", "i", "image", {imageGeneration:true})])).toEqual([]);
});
test("two accounts offering the same named model remain distinct", () => {
	const rows = list([cli("a", "work"), cli("b", "work"), cli("a/x", "work · X"), cli("b/x", "work · X")]);
	expect(rows.map(r=>r.group)).toEqual(["Antigravity · work (a)","Antigravity · work (b)"]);
});

test("an existing CLI chat sees only its account, even for starred models, nested ids and overlapping names", () => {
	const catalog = [cli("a", "Work"), cli("a/vendor/x", "Work · X"), cli("aa/vendor/x", "Work · X"), m("acp-codex", "b/x", "X"), m("api", "vendor/x", "X")];
	for (const model of ["a", "a/vendor/x", "a/no-longer-listed"]) {
		const scoped = composerModelScope(catalog, {provider:"acp-agy", model});
		expect(scoped.scoped && scoped.canHandoff).toBe(true);
		expect(list(scoped.models).map(o=>o.model.id)).toEqual(["a/vendor/x"]);
	}
	expect(list(composerModelScope(catalog, null).models)).toHaveLength(4);
	expect(list(composerModelScope(catalog, {provider:"api", model:"vendor/x"}).models)).toHaveLength(4);
});
test("a removed CLI account never falls back to other accounts in the switch list", () => {
	const disabled = {...cli("b/x","Other"),available:false};
	const scope = composerModelScope([disabled,m("api","im","Image",{imageGeneration:true})],{provider:"acp-agy",model:"a/x"});
	expect(scope.models).toEqual([]); expect(scope.canHandoff).toBe(false);
});
test("an account-named model is grouped as '<CLI> - <account>'", () => {
	const rows = list([cli("agy-1", "me@x.test"), {...cli("agy-1/h", "me@x.test · Hydrogen"), account: "Antigravity - me@x.test"} as ModelInfo]);
	expect(rows.map(r => [r.name, r.group])).toEqual([["Hydrogen", "Antigravity - me@x.test"]]);
});
