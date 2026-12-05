import { describe, expect, test } from "bun:test";
import { agentFamily, handoffOrSwitch, isAcpProvider, isAgentLocked, isEmptyHandoffSource, sameAgentFamily } from "../src/lib/agent-family";
import { canScheduleSession, isAcpChat, isCliSession, runtimeSwitch } from "../src/lib/agent-family";

describe("agent family", () => {
	test("member menus target the clicked session and only offer a switch for a live, reported runtime", () => {
		const ids: string[] = [];
		const run = (id: string) => { ids.push(id); };
		for (const runtime of ["acp-tty", "acp"] as const) {
			const action = runtimeSwitch({ runtime, closed: false }, run);
			expect(action?.to).toBe(runtime === "acp-tty" ? "chat" : "terminal");
			action?.run("background-member");
			expect(runtimeSwitch({ runtime, closed: true }, run)).toBeUndefined();
		}
		expect(ids).toEqual(["background-member", "background-member"]);
		expect(runtimeSwitch(undefined, run)).toBeUndefined();
		expect(runtimeSwitch({ closed: false }, run)).toBeUndefined();
	});
	test("the server's own name for a model's family wins", () => {
		const models = [
			{ provider: "acp-claude", id: "work/sonnet", agentFamily: "acp:work" },
			{ provider: "acp-claude", id: "work/opus", agentFamily: "acp:work" },
			{ provider: "acp-codex", id: "home", agentFamily: "acp:home" },
			{ provider: "openai", id: "gpt-5", agentFamily: "pi" },
		];
		expect(agentFamily({ provider: "acp-claude", model: "work/sonnet" }, models)).toBe("acp:work");
		expect(sameAgentFamily({ provider: "acp-claude", model: "work/sonnet" }, { provider: "acp-claude", model: "work/opus" }, models)).toBe(true);
		expect(sameAgentFamily({ provider: "acp-claude", model: "work/sonnet" }, { provider: "acp-codex", model: "home" }, models)).toBe(false);
		expect(sameAgentFamily({ provider: "openai", model: "gpt-5" }, { provider: "acp-codex", model: "home" }, models)).toBe(false);
	});

	test("without it, the rule mirrors the server's isAcpProvider (\"acp\" or one per CLI)", () => {
		expect(agentFamily({ provider: "openai", model: "gpt-5" })).toBe("pi");
		expect(agentFamily({ provider: "openrouter", model: "anthropic/claude" })).toBe("pi");
		expect(agentFamily({ provider: "acp-claude", model: "claude1" })).toBe("acp:claude1");
		expect(agentFamily({ provider: "acp-claude", model: "work/vendor/sonnet" })).toBe("acp:work");
		// the legacy provider and its migrated form are one family
		expect(agentFamily({ provider: "acp", model: "work" })).toBe(agentFamily({ provider: "acp-claude", model: "work/opus" }));
		expect(agentFamily({ provider: "acpx", model: "a" })).toBe("pi");
		expect(isAcpProvider("acp-codex")).toBe(true);
		expect(isAcpProvider("acp-agy")).toBe(true);
		expect(isAcpProvider("acp-")).toBe(false);
		expect(isAcpProvider("acp-x/y")).toBe(false);
		expect(sameAgentFamily({ provider: "acp", model: "a/x" }, { provider: "acp", model: "a/y" })).toBe(true);
		expect(sameAgentFamily({ provider: "acp", model: "a" }, { provider: "acp", model: "b" })).toBe(false);
		expect(isAcpProvider("acp")).toBe(true);
		expect(isAcpProvider("")).toBe(false);
		expect(isAcpProvider(null)).toBe(false);
	});

	test("the server's refusal is recognised by code or message", () => {
		expect(isAgentLocked({ code: "agent_locked", message: "" })).toBe(true);
		expect(isAgentLocked({ code: "invalid_request", message: "agent_locked: no" })).toBe(true);
		expect(isAgentLocked({ code: "invalid_request", message: "unknown model" })).toBe(false);
		expect(isAgentLocked(null)).toBe(false);
	});
});

describe("continue in another agent", () => {
	const target = { provider: "acp-x", model: "p1", requestId: "r1" };
	const fakeApi = (handoff: () => Promise<string>) => {
		const calls: string[] = [];
		return {
			calls,
			api: {
				handoffSession: async (id: string, t: object) => { calls.push(`handoff ${id} ${JSON.stringify(t)}`); return handoff(); },
				patchSession: async (id: string, p: object) => { calls.push(`patch ${id} ${JSON.stringify(p)}`); return "same"; },
			},
		};
	};

	test("a conversation with messages gets a new session", async () => {
		const { api, calls } = fakeApi(async () => "new");
		expect(await handoffOrSwitch(api, "s1", target)).toEqual({ kind: "handedOff", session: "new" });
		expect(calls).toEqual([`handoff s1 ${JSON.stringify(target)}`]);
	});

	test("an empty one (empty_source) takes the chosen model itself, without the request id", async () => {
		const { api, calls } = fakeApi(async () => { throw Object.assign(new Error("the session has no messages yet"), { code: "empty_source" }); });
		expect(await handoffOrSwitch(api, "s1", { ...target, thinkingLevel: "high" })).toEqual({ kind: "switched", session: "same" });
		expect(calls[1]).toBe(`patch s1 ${JSON.stringify({ provider: "acp-x", model: "p1", thinkingLevel: "high" })}`);
	});

	test("any other refusal is the caller's to show, and nothing is switched", async () => {
		const { api, calls } = fakeApi(async () => { throw Object.assign(new Error("working"), { code: "conflict" }); });
		await expect(handoffOrSwitch(api, "s1", target)).rejects.toThrow("working");
		expect(calls.length).toBe(1);
		expect(isEmptyHandoffSource({ code: "invalid_request" })).toBe(false);
		expect(isEmptyHandoffSource(null)).toBe(false);
	});
});


test("only ACP TTY sessions use the terminal, including ACP providers from legacy servers", () => {
	expect(isCliSession({ provider: "acp-codex", runtime: "acp" })).toBe(false);
	expect(isCliSession({ provider: "acp-codex", runtime: "acp-tty" })).toBe(true);
	expect(isCliSession({ provider: "acp-claude" })).toBe(true);
	expect(isCliSession({ provider: "openai" })).toBe(false);
	expect(isCliSession(undefined)).toBe(false);
	expect(isAcpChat({ runtime: "acp" })).toBe(true);
	expect(canScheduleSession({ provider: "acp-codex", runtime: "acp" })).toBe(false);
	expect(canScheduleSession({ provider: "acp-codex" })).toBe(false);
	expect(canScheduleSession({ provider: "openai" })).toBe(true);
});
