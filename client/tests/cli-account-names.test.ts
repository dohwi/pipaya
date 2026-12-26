import { describe, expect, test } from "bun:test";
import { chatModelOptions } from "../src/lib/chat-model-options";
import { buildGraph, endpointKey, modelCardId, providerCardId, type GraphServer } from "../src/lib/graph";
import { bareModelId, modelArgument, modelDisplayName, modelRefHint, modelRefHintOf, modelRefName, providerDisplayName } from "../src/lib/model-name";
import { accountName, accountNamedModels, type LaunchProfile } from "../src/lib/session-launch";
import type { ModelInfo, Session } from "../src/lib/types";

/**
 * An agent CLI account has an internal id (`agy-1`) that routes its chats and sits in its model ids, and one name the
 * app shows (its email). No name the app renders may be the id, hold it, or show the raw `acp-*` provider id.
 */
const IDS = ["agy-1", "agy-2", "claude-1"];
const leaks = (text: string) => IDS.some((id) => text === id || text.includes(`${id}/`) || text.includes(`${id} `) || text.startsWith(id)) || text.includes("acp-");

const cli = (provider: string, id: string, name: string): ModelInfo =>
	({ provider, id, name, api: "acp", configured: true, available: true, reasoning: false, thinkingLevels: [], contextWindow: 1, maxTokens: 1 }) as unknown as ModelInfo;
const profile = (id: string, provider: string, label: string | undefined, publicLabel?: string): LaunchProfile =>
	({ id, provider, agentName: provider === "acp-agy" ? "Antigravity" : "Claude Code", label, publicLabel, enabled: true, setup: { installed: true, loggedIn: true } }) as LaunchProfile;

// the owner's catalog names models by account; an older server or a paired device by its id or public name
const catalog = [
	cli("acp-agy", "agy-1", "me@x.test"), cli("acp-agy", "agy-1/neon", "me@x.test · Gemini Neon"),
	cli("acp-agy", "agy-2", "Antigravity 2"), cli("acp-agy", "agy-2/neon", "Antigravity 2 · Gemini Neon"),
	cli("acp-claude", "claude-1", "claude-1"), cli("acp-claude", "claude-1/opus", "claude-1 · Opus"),
];
const profiles = [profile("agy-1", "acp-agy", "me@x.test", "Antigravity 1"), profile("agy-2", "acp-agy", "me@x.test", "Antigravity 2"), profile("claude-1", "acp-claude", undefined, undefined)];
const named = accountNamedModels(catalog, profiles);

describe("agent CLI accounts are named by their account, never their id", () => {
	test("model names, accounts and groups", () => {
		expect(named.map((m) => [m.name, m.account])).toEqual([
			["me@x.test", "Antigravity - me@x.test"], ["Gemini Neon", "Antigravity - me@x.test"],
			["me@x.test (2)", "Antigravity - me@x.test (2)"], ["Gemini Neon", "Antigravity - me@x.test (2)"],
			["Claude Code", "Claude Code - Claude Code"], ["Opus", "Claude Code - Claude Code"],
		]);
		for (const m of named) for (const text of [m.name, m.account ?? "", m.accountName ?? ""]) expect(leaks(text)).toBe(false);
		for (const o of chatModelOptions(named, (id) => providerDisplayName([], id))) expect(leaks(o.group) || leaks(o.name)).toBe(false);
		// accounts not read yet: grouped under the CLI alone
		for (const o of chatModelOptions(catalog, (id) => providerDisplayName([], id))) expect(leaks(o.group)).toBe(false);
		expect(accountName({ id: "agy-9", agentName: "Antigravity" })).toBe("Antigravity");
	});

	test("a model the catalog does not name (an account since removed) shows the CLI's value, not the id", () => {
		expect(bareModelId("acp-agy", "agy-9/gemini-neon")).toBe("gemini-neon");
		expect(leaks(bareModelId("acp-agy", "agy-9"))).toBe(false);
		expect(bareModelId("openrouter", "vendor/model")).toBe("vendor/model");
		expect(modelDisplayName([], "acp-agy", "agy-1/neon")).toBe("neon");
		expect(modelRefName([], "acp-agy/agy-1/neon")).toBe("neon");
		// a reply on the account's own entry names the CLI's default model, never the account
		const withDefault = named.map((m) => (m.id === "agy-1" ? { ...m, cliDefaultModel: { id: "neon", name: "Gemini Neon" } } : m));
		expect(modelDisplayName(withDefault, "acp-agy", "agy-1")).toBe("Gemini Neon");
		expect(modelDisplayName(named, "acp-agy", "agy-2")).toBe(bareModelId("acp-agy", "agy-2"));
		expect(modelDisplayName(named, "acp-agy", "agy-1/neon")).toBe("Gemini Neon");
		expect(providerDisplayName([], "acp-agy")).not.toContain("acp-");
		expect(providerDisplayName([{ id: "acp-agy", name: "Antigravity CLI" }], "acp-agy")).toBe("Antigravity CLI");
		// API models keep their id as the hint that tells two same-named ones apart; CLI models give none
		expect(modelRefHint("echo", "m")).toBe("echo/m");
		expect(modelRefHint("acp-agy", "agy-1/neon")).toBe("");
		expect(modelRefHintOf("acp-agy/agy-1/neon")).toBe("");
		expect(modelRefHintOf("echo/m")).toBe("echo/m");
	});

	test("the /model argument names a CLI model by its name, without an account, qualifying names shared by CLIs", () => {
		const usable = named.filter((m) => m.id.includes("/"));
		expect(usable.map((m) => modelArgument(m, usable))).toEqual(["Gemini Neon", "Gemini Neon", "Opus"]);
		const other = cli("acp-claude", "*/neon", "Gemini Neon");
		expect(modelArgument(other, [...usable, other], [{ id: other.provider, name: "Claude Code" }])).toBe("Claude Code · Gemini Neon");
		for (const m of usable) expect(leaks(modelArgument(m, usable))).toBe(false);
	});

	test("graph cards name a CLI model and its connection without the ids", () => {
		const session = (id: string, model: string): Session =>
			({ id, title: id, name: id, purpose: "", cwd: "/w", provider: "acp-agy", model, thinkingLevel: "off", systemPrompt: "", tools: [], parentId: null, closed: false, createdAt: 1, updatedAt: 1 }) as Session;
		const byKey = new Map(named.map((m) => [`${m.provider}\0${m.id}`, m]));
		const v: GraphServer = {
			id: "a", name: "a", host: "a.local", online: true, activity: () => "idle", queued: () => 0, runs: null,
			sessions: [session("s1", "agy-1/neon"), session("s2", "agy-9/gone")],
			modelName: (p, id) => byKey.get(`${p}\0${id}`)?.name ?? "",
			providerName: (id) => providerDisplayName([], id),
			accountName: (p, id) => byKey.get(`${p}\0${id}`)?.accountName,
		};
		const g = buildGraph([v]);
		const ek = endpointKey("acp-agy");
		expect(g.cards.get(modelCardId(ek, "agy-1/neon"))).toMatchObject({ name: "Gemini Neon", account: "me@x.test" });
		expect(g.cards.get(modelCardId(ek, "agy-9/gone"))).toMatchObject({ name: "gone", account: undefined });
		expect(leaks(g.cards.get(providerCardId(ek))!.name)).toBe(false);
		// without any names at all (an older app wiring), still no id
		const bare = buildGraph([{ ...v, modelName: undefined, providerName: undefined, accountName: undefined }]);
		for (const c of bare.cards.values()) if (c.kind === "model" || c.kind === "provider") expect(leaks(c.name)).toBe(false);
	});
});
