import { describe, expect, test } from "bun:test";
import { cliFaults, modelProblem, settingsProblems } from "../src/lib/settings-problems";

const model = (provider: string, id: string) => ({ provider, id }) as never;
const prov = (id: string, configured: boolean) => ({ id, name: id, configured, storedCredential: null });

describe("settings problems", () => {
	const models = [model("a", "m1")];
	const providers = [prov("a", true), prov("b", false)];

	test("nothing chosen, or a working model, is no problem", () => {
		expect(modelProblem(null, models, providers)).toBeNull();
		expect(modelProblem({ provider: "a", model: "m1" }, models, providers)).toBeNull();
	});
	test("a connection without a key, a removed model and a removed connection are told apart", () => {
		expect(modelProblem({ provider: "b", model: "x" }, models, providers)).toBe("no-key");
		expect(modelProblem({ provider: "a", model: "gone" }, models, providers)).toBe("missing");
		expect(modelProblem({ provider: "z", model: "x" }, models, providers)).toBe("missing");
	});
	test("each of the roles is listed on its own", () => {
		const list = settingsProblems({
			defaults: { provider: "b", model: "x" },
			compaction: { model: { provider: "a", model: "gone" } },
			system: { model: null },
			fallback: { model: { provider: "b", model: "x" } },
			models,
			providers,
		});
		expect(list.map((p) => [p.role, p.kind])).toEqual([["default", "no-key"], ["compaction", "missing"], ["fallback", "no-key"]]);
	});
});

describe("agent CLI faults", () => {
	const profile = (id: string, over: Partial<{ enabled: boolean; installed: boolean; fault: { message: string; at: number } }> = {}) => ({
		id, provider: "acp-claude", agentName: "Claude Code", enabled: over.enabled ?? true,
		setup: { installed: over.installed ?? true, ...(over.fault ? { fault: over.fault } : {}) },
	});
	test("a switched-on, installed account with a fault is listed under its CLI", () => {
		expect(cliFaults([profile("a", { fault: { message: "boom", at: 1 } }), profile("b")])).toEqual([
			{ id: "a", agent: "claude", agentName: "Claude Code", message: "boom" },
		]);
	});
	test("a switched-off or uninstalled account does not count; no accounts is no fault", () => {
		expect(cliFaults([profile("a", { enabled: false, fault: { message: "boom", at: 1 } }), profile("b", { installed: false, fault: { message: "x", at: 1 } })])).toEqual([]);
		expect(cliFaults([])).toEqual([]);
		expect(cliFaults(["acp-opencode", "acp-pi"].map(provider => ({ ...profile("old", { fault: { message: "boom", at: 1 } }), provider })))).toEqual([]);
	});
});
