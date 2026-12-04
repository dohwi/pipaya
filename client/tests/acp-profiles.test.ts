import { describe, expect, test } from "bun:test";
import { cleanProfileId, nextProfile, planLabel, profileIdProblem, profileInput, renamedModelId, withModelShown } from "../src/lib/acp-profiles";
import type { AcpProfile } from "../src/lib/types";

describe("new agent CLI account", () => {
	test("takes the next free id across every CLI and a default name that follows the account", () => {
		expect(nextProfile("claude", "Claude Code", [])).toEqual({ id: "claude-1", label: "Claude 1", agent: "claude", enabled: true, autoLabel: true });
		expect(nextProfile("claude", "Claude Code", ["claude-1", "codex-2"]).id).toBe("claude-2");
		// ids from before (claude1) are not taken twice
		expect(nextProfile("claude", "Claude Code", ["claude1", "claude-2"]).id).toBe("claude-3");
		expect(nextProfile("agy", "Antigravity", ["claude-1"]).label).toBe("Antigravity 1");
	});
});

describe("model visibility", () => {
	test("show and hide toggle one value, keeping the others", () => {
		expect(withModelShown([], "big", false)).toEqual(["big"]);
		expect(withModelShown(["big", "small"], "big", true)).toEqual(["small"]);
		expect(withModelShown(["big"], "big", false)).toEqual(["big"]);
		expect(withModelShown([], "big", true)).toEqual([]);
	});
	test("a save carries the hidden list and the naming choice, not what the server worked out", () => {
		const p = { id: "c", label: "me@x.com", agent: "claude", configDir: "/custom/c", configDirOverride: "/custom/c", enabled: true, autoLabel: true, hiddenModels: ["big"], publicLabel: "c", accountAlias: "claude-me", account: { email: "me@x.com" }, sameAccountAs: [] } as unknown as AcpProfile;
		expect(profileInput(p)).toEqual({ id: "c", label: "me@x.com", agent: "claude", configDir: "/custom/c", enabled: true, autoLabel: true, hiddenModels: ["big"] });
		expect(profileInput({ ...p, hiddenModels: [] })).not.toHaveProperty("hiddenModels");
		expect(profileInput({ ...p, configDirOverride: undefined })).not.toHaveProperty("configDir");
	});
});

describe("plan label", () => {
	test("reads the CLI's plan words", () => {
		expect(planLabel("max_20x")).toBe("Max 20x");
		expect(planLabel("plus")).toBe("Plus");
		expect(planLabel("pro")).toBe("Pro");
		expect(planLabel("")).toBeNull();
		expect(planLabel(undefined)).toBeNull();
		expect(planLabel("___")).toBeNull();
	});
});

describe("profile id edits", () => {
	test("a typed id is cleaned, then checked against the server's rule and the other ids", () => {
		expect(cleanProfileId("  Work Gemini_2 ")).toBe("work-gemini-2");
		expect(profileIdProblem("", "agy-1", [])).toBe("empty");
		for (const bad of ["-x", "a/b", "a.b", "a".repeat(32), "한글"]) expect(profileIdProblem(bad, "agy-1", [])).toBe("format");
		expect(profileIdProblem("a".repeat(31), "agy-1", [])).toBeNull();
		expect(profileIdProblem("codex-1", "agy-1", ["agy-1", "codex-1"])).toBe("taken");
		expect(profileIdProblem("agy-1", "agy-1", ["agy-1"])).toBeNull();
		expect(profileIdProblem("0", "agy-1", ["agy-1"])).toBeNull();
	});
	test("only the renamed profile's model ids change", () => {
		expect(renamedModelId("agy-1", "agy-1", "work")).toBe("work");
		expect(renamedModelId("agy-1/vendor/neon", "agy-1", "work")).toBe("work/vendor/neon");
		expect(renamedModelId("agy-10", "agy-1", "work")).toBe("agy-10");
		expect(renamedModelId("agy-1x/y", "agy-1", "work")).toBe("agy-1x/y");
	});
});
