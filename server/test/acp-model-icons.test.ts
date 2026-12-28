import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acpAgentList, AcpProfiles } from "../src/acp/profiles.ts";
import { modelMakerOf } from "../src/shared/model-maker.ts";

const dir = mkdtempSync(join(tmpdir(), "pipaya-acp-icons-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function fresh() {
	const db = new Database(":memory:", { strict: true });
	db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE sessions (id TEXT PRIMARY KEY, provider TEXT, model TEXT)");
	const bin = join(dir, `bin-${Math.random().toString(36).slice(2)}`);
	mkdirSync(bin, { recursive: true });
	for (const name of ["claude-agent-acp", "codex-acp", "agy"]) {
		writeFileSync(join(bin, name), "#!/bin/sh\n");
		chmodSync(join(bin, name), 0o755);
	}
	return new AcpProfiles(db, join(dir, "data"), [bin]);
}

const AGY_MODELS = [
	{ value: "gemini-4-neon", name: "Gemini 4 Neon" },
	{ value: "claude-opus-5-5", name: "Claude Opus 5.5" },
	{ value: "orchestrator", name: "Orchestrator (Carbon)" },
	{ value: "x9", name: "Sonnet X9" },
];

describe("agent CLI model icons", () => {
	test("each model shows its own maker, whichever CLI runs it; an unnamed one keeps the CLI's maker", () => {
		const profiles = fresh();
		profiles.set([{ id: "agy1", label: "A", agent: "agy", enabled: true }, { id: "cc1", label: "Opus fan", agent: "claude", enabled: true }] as never);
		profiles.catalogs.set("agy1", { models: AGY_MODELS, efforts: [], currentModel: "claude-opus-5-5" }, true);
		const icons = profiles.icons();
		expect(icons.get("acp-agy/agy1/gemini-4-neon")).toBe("gemini");
		expect(icons.get("acp-agy/agy1/claude-opus-5-5")).toBe("claude");
		expect(icons.get("acp-agy/agy1/orchestrator")).toBe("gemini"); // no maker in the id or name: the CLI's
		expect(icons.get("acp-agy/agy1/x9")).toBe("claude"); // the CLI's own name for it says Sonnet
		// the account's default entry goes by the model the CLI starts on
		expect(icons.get("acp-agy/agy1")).toBe("claude");
		// an account's label never decides (it is the owner's name for the account, not the model's)
		expect(icons.get("acp-claude/cc1")).toBe("claude");
	});

	test("a default entry before any model list, and one whose start is \"default\", keep the CLI's maker", () => {
		const profiles = fresh();
		profiles.set([{ id: "agy1", label: "Claude box", agent: "agy", enabled: true }, { id: "cx1", label: "C", agent: "codex", enabled: true }] as never);
		expect(profiles.icons().get("acp-agy/agy1")).toBe("gemini");
		expect(profiles.icons().get("acp-codex/cx1")).toBe("openai");
		profiles.catalogs.set("agy1", { models: AGY_MODELS, efforts: [], currentModel: "default" }, true);
		expect(profiles.icons().get("acp-agy/agy1")).toBe("gemini");
	});

	test("the model listed once for every account goes by its model too", () => {
		const profiles = fresh();
		profiles.set([{ id: "agy1", label: "A", agent: "agy", enabled: true }, { id: "agy2", label: "B", agent: "agy", enabled: true }] as never);
		profiles.catalogs.set("agy1", { models: AGY_MODELS.slice(0, 1), efforts: [] });
		profiles.catalogs.set("agy2", { models: AGY_MODELS, efforts: [] });
		const icons = profiles.icons();
		expect(icons.get("acp-agy/*/gemini-4-neon")).toBe("gemini");
		expect(icons.get("acp-agy/*/claude-opus-5-5")).toBe("claude");
		expect(icons.get("acp-agy/*/orchestrator")).toBe("gemini");
	});

	test("an opaque \"any account\" model goes by the name of the account that supplies it, not a hidden or switched-off one", () => {
		const profiles = fresh();
		profiles.set([
			{ id: "agy1", label: "A", agent: "agy", enabled: true, hiddenModels: ["x9"] },
			{ id: "agy0", label: "Off", agent: "agy", enabled: false },
			{ id: "agy2", label: "B", agent: "agy", enabled: true },
			{ id: "agy3", label: "C", agent: "agy", enabled: true },
		] as never);
		profiles.catalogs.set("agy1", { models: [{ value: "x9", name: "GPT X9" }], efforts: [] });
		profiles.catalogs.set("agy0", { models: [{ value: "x9", name: "Grok X9" }], efforts: [] });
		profiles.catalogs.set("agy2", { models: [{ value: "x9", name: "Sonnet X9" }], efforts: [] });
		profiles.catalogs.set("agy3", { models: [{ value: "x9", name: "Qwen X9" }], efforts: [] });
		expect(profiles.icons().get("acp-agy/*/x9")).toBe("claude");
	});

	test("each CLI names its own logo, apart from its models' maker", () => {
		expect(acpAgentList().map((a) => [a.id, a.icon, a.logo])).toEqual([["claude", "claude", "claude-code"], ["codex", "openai", "codex"], ["agy", "gemini", "antigravity"], ["copilot", "pipaya", "copilot"], ["opencode", "pipaya", "opencode"], ["pi", "pipaya", "pi"]]);
	});

	test("the shared maker guess: the first text that names one decides", () => {
		expect(modelMakerOf("claude-opus-5-5")).toBe("claude");
		expect(modelMakerOf(undefined, null, "", "gpt-6")).toBe("openai");
		expect(modelMakerOf("orchestrator", "Gemini 4 Neon")).toBe("gemini");
		expect(modelMakerOf("orchestrator")).toBeNull();
		expect(modelMakerOf()).toBeNull();
	});
});

test("agent picker edits exactly one model, with no account configuration in the response", async () => {
	const { cliPicker } = await import("../src/server-settings.ts");
	const profiles = fresh();
	profiles.set(["one", "two"].map(id => ({ id, label: "private label", enabled: true, agent: "agy", hiddenModels: ["x9"], maxConcurrent: 2 })));
	for (const id of ["one", "two"]) profiles.catalogs.set(id, { models: AGY_MODELS, efforts: [] });
	const before = profiles.list();
	let changes = 0;
	profiles.listen(() => changes++);
	const input = { profile: "one", value: "orchestrator", hidden: true };
	for (const bad of [{ value: "default" }, { profile: "other" }, { value: "missing" }, { enabled: false }, { hidden: "false" }]) {
		expect(() => cliPicker(profiles, { ...input, ...bad })).toThrow();
	}
	expect(profiles.list()).toEqual(before);
	const view = cliPicker(profiles, input);
	expect(JSON.stringify(view)).not.toContain("private label");
	expect(view[0]?.models.find(m => m.value === input.value)?.hidden).toBe(true);
	expect(profiles.hiddenModelKeys().has("acp-agy/one/orchestrator")).toBe(true);
	cliPicker(profiles, input);
	expect(changes).toBe(1);
	cliPicker(profiles, { ...input, hidden: false });
	expect(profiles.list()).toEqual(before);
	profiles.catalogs.delete("one");
	expect(cliPicker(profiles)[0]?.models).toMatchObject([{ value: "x9", hidden: true, available: false }]);
	cliPicker(profiles, { profile: "one", value: "x9", hidden: false });
	expect(profiles.get("one")?.hiddenModels).toBeUndefined();
	expect(() => cliPicker(profiles, { profile: "one", value: "x9", hidden: true })).toThrow();
});
