import { describe, expect, test } from "bun:test";
import { agentFamily, isAcpProvider, isAgentLocked, sameAgentFamily } from "../src/lib/agent-family";

describe("agent family", () => {
	test("API models are one family; each agent CLI profile is its own", () => {
		expect(agentFamily("openai", "gpt-5")).toBe("pi");
		expect(agentFamily("openrouter", "anthropic/claude")).toBe("pi");
		expect(agentFamily("acp", "claude1")).toBe("acp:acp:claude1");
		expect(agentFamily("acp-claude", "work/sonnet")).toBe("acp:acp-claude:work");
		expect(sameAgentFamily({ provider: "acp", model: "a/x" }, { provider: "acp", model: "a/y" })).toBe(true);
		expect(sameAgentFamily({ provider: "acp", model: "a" }, { provider: "acp", model: "b" })).toBe(false);
		expect(sameAgentFamily({ provider: "openai", model: "x" }, { provider: "acp", model: "x" })).toBe(false);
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
