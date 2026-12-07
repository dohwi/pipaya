import { describe, expect, test } from "bun:test";
import { nextProfile, planLabel, profileInput, withModelShown } from "../src/lib/acp-profiles";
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

import { capsFor, withModelOptions } from "../src/lib/acp-profiles";

describe("per-model settings of a CLI account", () => {
	const caps = { levels: ["low", "high"] as const, fast: true, known: true };
	test("a choice the model cannot take is dropped, an empty entry leaves, the account's own entry has no alias", () => {
		const all = { big: { name: "Old" }, other: { defaultThinkingLevel: "low" as const } };
		expect(withModelOptions(all, "big", { name: "  Opus ", defaultThinkingLevel: "high", defaultServiceTier: "priority" }, { ...caps, levels: [...caps.levels] }))
			.toEqual({ other: { defaultThinkingLevel: "low" }, big: { name: "Opus", defaultThinkingLevel: "high", defaultServiceTier: "priority" } });
		expect(withModelOptions(all, "big", { defaultThinkingLevel: "max", defaultServiceTier: "priority" }, { levels: [], fast: false, known: true })).toEqual({ other: { defaultThinkingLevel: "low" } });
		expect(withModelOptions(all, "big", { name: "   " }, { ...caps, levels: [...caps.levels] })).toEqual({ other: { defaultThinkingLevel: "low" } });
		expect(withModelOptions(undefined, "default", { name: "x", defaultThinkingLevel: "low" }, { ...caps, levels: [...caps.levels] })).toEqual({ default: { defaultThinkingLevel: "low" } });
		// a model not read yet keeps what was asked: the server checks it again once it knows
		expect(withModelOptions({}, "new", { defaultThinkingLevel: "max", defaultServiceTier: "priority" }, { levels: [], fast: false, known: false })).toEqual({ new: { defaultThinkingLevel: "max", defaultServiceTier: "priority" } });
	});
	test("an older server without per-model offers falls back to the account's efforts and no fast mode", () => {
		const p = { models: { list: [], efforts: ["low", "high", "none", "default"], fetchedAt: 1, loading: false } };
		expect(capsFor(p, undefined)).toEqual({ levels: ["off", "low", "high"], fast: false, known: false });
		expect(capsFor(p, { levels: [], fast: true, known: true })).toEqual({ levels: [], fast: true, known: true });
	});
});
