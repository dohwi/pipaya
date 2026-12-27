import { describe, expect, test } from "bun:test";
import { ACP_COMPACT, ProfileLoadOrder, profileLogin, compactPercentOf, groupProfilesByAgent, pendingProfile, percentToCompact, planLabel, profileInput, swapProfileInAgent, tokenLimitOf, withModelShown } from "../src/lib/acp-profiles";
import type { AcpProfile } from "../src/lib/types";

test("pending accounts from older servers ignore an old login, even on a save or a retry", () => {
	const p = {
		id: "claude-2", agent: "claude", agentName: "Claude Code", enabled: true, autoLabel: true,
		label: "old@example.test", publicLabel: "Claude 2", account: { email: "old@example.test" }, accountAlias: "claude-old",
		sameAccountAs: ["claude-1"], setup: { pending: true, loggedIn: true, login: "flow" }, spent: { reason: "auth", until: 1 },
		models: { list: [{ id: "old" }], fetchedAt: 1 }, hiddenModels: [],
	} as unknown as AcpProfile;
	const waiting = pendingProfile(p);
	expect(waiting).toMatchObject({ label: "Claude 2", account: null, sameAccountAs: [], models: { list: [] }, setup: { loggedIn: false, login: "flow" } });
	expect(waiting.accountAlias).toBeUndefined();
	expect(profileInput(waiting).label).toBe("Claude 2");
	expect(profileLogin(p, "ok")).toBe("first");
	expect(pendingProfile({ ...p, publicLabel: undefined }).label).toBe("Claude Code");
	expect(pendingProfile({ ...p, autoLabel: false, label: "Work" }).label).toBe("Work");
	delete p.setup.pending;
	expect(pendingProfile(p)).toBe(p);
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
	test("a save carries the proxy as shown (masked) and leaving switching out, nothing when they are the defaults", () => {
		const p = { id: "c", label: "c", agent: "claude", enabled: true, autoLabel: false, hiddenModels: [], account: null, sameAccountAs: [] } as unknown as AcpProfile;
		expect(profileInput(p)).not.toHaveProperty("proxy");
		expect(profileInput(p)).not.toHaveProperty("autoSwitch");
		expect(profileInput({ ...p, autoSwitch: true })).not.toHaveProperty("autoSwitch");
		expect(profileInput({ ...p, proxy: "socks5://u:********@h:1", autoSwitch: false, spent: { until: 1, reason: "limit" } })).toEqual({ id: "c", label: "c", agent: "claude", enabled: true, autoLabel: false, proxy: "socks5://u:********@h:1", autoSwitch: false });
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

describe("CLI compaction settings", () => {
	test("the Claude slider's far end is the CLI's own threshold, and a saved percent sits where it was", () => {
		expect(compactPercentOf(null)).toBe(ACP_COMPACT.percentDefault);
		expect(compactPercentOf(70)).toBe(70);
		expect(percentToCompact(ACP_COMPACT.percentDefault)).toBeNull();
		expect(percentToCompact(96)).toBeNull();
		expect(percentToCompact(95)).toBe(95);
		expect(percentToCompact(30)).toBe(30);
		expect(percentToCompact(0)).toBe(30);
		expect(percentToCompact(72.4)).toBe(72);
	});

	test("the Codex token field: empty is Codex's own, separators are ignored, anything else is refused", () => {
		expect(tokenLimitOf("")).toBeNull();
		expect(tokenLimitOf("   ")).toBeNull();
		expect(tokenLimitOf("150000")).toBe(150_000);
		expect(tokenLimitOf("150,000")).toBe(150_000);
		expect(tokenLimitOf(" 20_000 ")).toBe(20_000);
		expect(tokenLimitOf("2000000")).toBe(2_000_000);
		for (const bad of ["0", "19999", "2000001", "1.5e5", "-150000", "150000.5", "abc", "1e5"]) expect(tokenLimitOf(bad)).toBeUndefined();
	});
});

describe("unified agent grouping and per-CLI ordering", () => {
	const agents = [
		{ id: "claude", name: "Claude Code", provider: "acp-claude", icon: "claude" },
		{ id: "codex", name: "Codex", provider: "acp-codex", icon: "openai" },
		{ id: "agy", name: "Antigravity", provider: "acp-agy", icon: "antigravity" },
	];
	const prof = (id: string, agent: string, agentName = agent) => ({ id, agent, agentName, provider: `acp-${agent}` }) as unknown as AcpProfile;

	test("groups profiles in canonical CLI order, skips empty CLIs, and preserves unknown CLIs", () => {
		expect(groupProfilesByAgent(agents, [])).toEqual([]);
		const grouped = groupProfilesByAgent(agents, [
			prof("agy-1", "agy", "Antigravity"),
			prof("claude-1", "claude", "Claude Code"),
			prof("claude-2", "claude", "Claude Code"),
			prof("custom-1", "other", "Other CLI"),
		]);
		expect(grouped.map((g) => [g.agent.id, g.profiles.map((p) => p.id)])).toEqual([
			["claude", ["claude-1", "claude-2"]],
			["agy", ["agy-1"]],
			["other", ["custom-1"]],
		]);
		expect(grouped[2]!.agent.name).toBe("Other CLI");
	});

	test("swaps adjacent accounts within the same CLI without moving other CLIs", () => {
		const list = [
			{ id: "claude-1", agent: "claude" },
			{ id: "codex-1", agent: "codex" },
			{ id: "claude-2", agent: "claude" },
			{ id: "agy-1", agent: "agy" },
		];
		expect(swapProfileInAgent(list, "claude-1", 1)?.map((x) => x.id)).toEqual(["claude-2", "codex-1", "claude-1", "agy-1"]);
		expect(swapProfileInAgent(list, "claude-2", -1)?.map((x) => x.id)).toEqual(["claude-2", "codex-1", "claude-1", "agy-1"]);
		// edges and missing ids return null
		expect(swapProfileInAgent(list, "claude-1", -1)).toBeNull();
		expect(swapProfileInAgent(list, "claude-2", 1)).toBeNull();
		expect(swapProfileInAgent(list, "codex-1", 1)).toBeNull();
		expect(swapProfileInAgent(list, "missing", 1)).toBeNull();
	});

	test("a delayed background fetch started before a write is rejected after the write commits", () => {
		const order = new ProfileLoadOrder();
		const read1 = order.startRead();
		const refresh = order.current; // a failed refresh doesn't invalidate a pending GET
		expect(order.acceptRead(read1)).toBe(true);
		// A write (save/add/delete) commits while read1 is still in flight
		order.invalidate();
		expect(order.acceptRead(read1)).toBe(false);
		expect(order.acceptRead(refresh)).toBe(false);
		// A subsequent read after the write is accepted, invalidating any earlier read
		const read2 = order.startRead();
		const read3 = order.startRead();
		expect(order.acceptRead(read2)).toBe(false);
		expect(order.acceptRead(read3)).toBe(true);
	});
});

for (const agent of ["agy", "copilot"]) test(`${agent} login: distinguish first login, stale local evidence, explicit refusals and quota limits`, () => {
	const p = { agent, setup: { loggedIn: true }, models: { list: [], fetchedAt: null } } as unknown as AcpProfile;
	expect(profileLogin(p)).toBe("local");
	expect(profileLogin(p, "error")).toBe("local");
	expect(profileLogin(p, "ok")).toBe("ready");
	expect(profileLogin(p, "auth")).toBe("again");
	p.spent = { reason: "auth", until: 1 };
	expect(profileLogin(p, "ok")).toBe("again");
	p.spent.reason = "limit";
	expect(profileLogin(p)).not.toBe("again");
	delete p.spent;
	p.setup.loggedIn = null;
	expect(profileLogin(p)).toBe("unknown");
	p.setup.loggedIn = false;
	expect(profileLogin(p)).toBe("first");
	p.models.fetchedAt = 1;
	expect(profileLogin(p, "ok")).toBe("again");
	p.setup.pending = true;
	expect(profileLogin(p)).toBe("first");
});
