import { describe, expect, test } from "bun:test";
import { agentFamily, isAcpProvider, isAgentLocked, sameAgentFamily } from "../src/lib/agent-family";

describe("agent family", () => {
	test("the server's own name for a model's family wins", () => {
		const models = [
			{ provider: "acp-claude", id: "work/sonnet", agentFamily: "acp:acp-claude:work" },
			{ provider: "acp-claude", id: "work/opus", agentFamily: "acp:acp-claude:work" },
			{ provider: "acp-codex", id: "home", agentFamily: "acp:acp-codex:home" },
			{ provider: "openai", id: "gpt-5", agentFamily: "pi" },
		];
		expect(agentFamily({ provider: "acp-claude", model: "work/sonnet" }, models)).toBe("acp:acp-claude:work");
		expect(sameAgentFamily({ provider: "acp-claude", model: "work/sonnet" }, { provider: "acp-claude", model: "work/opus" }, models)).toBe(true);
		expect(sameAgentFamily({ provider: "acp-claude", model: "work/sonnet" }, { provider: "acp-codex", model: "home" }, models)).toBe(false);
		expect(sameAgentFamily({ provider: "openai", model: "gpt-5" }, { provider: "acp-codex", model: "home" }, models)).toBe(false);
	});

	test("without it, the rule mirrors the server's isAcpProvider (provider exactly \"acp\")", () => {
		expect(agentFamily({ provider: "openai", model: "gpt-5" })).toBe("pi");
		expect(agentFamily({ provider: "openrouter", model: "anthropic/claude" })).toBe("pi");
		expect(agentFamily({ provider: "acp", model: "claude1" })).toBe("acp:acp:claude1");
		expect(agentFamily({ provider: "acp", model: "work/sonnet" })).toBe("acp:acp:work");
		expect(agentFamily({ provider: "acpx", model: "a" })).toBe("pi");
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
