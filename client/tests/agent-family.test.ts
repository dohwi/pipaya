import { describe, expect, test } from "bun:test";
import { agentFamily, isAcpProvider, isAgentLocked, sameAgentFamily } from "../src/lib/agent-family";

describe("agent family", () => {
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
