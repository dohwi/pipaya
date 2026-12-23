import { expect, test } from "bun:test";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { bashJobTool } from "../src/bg-bash.ts";
import { buildTools } from "../src/tools.ts";

test("string enums in tool schemas still accept only their values", () => {
	const check = (tool: string, args: Record<string, unknown>) => {
		const t = tool === "bash_job" ? bashJobTool.create(process.cwd(), [], {}) : buildTools([tool], process.cwd(), [], {})[0]!;
		return () => validateToolArguments(t as never, { type: "toolCall", id: "1", name: tool, arguments: args } as never);
	};
	expect(check("goal", { action: "get" })).not.toThrow();
	expect(check("goal", { action: "update", status: "complete" })).not.toThrow();
	expect(check("goal", { action: "update", status: "done" })).toThrow();
	expect(check("goal", { action: "nope" })).toThrow();
	expect(check("workdir", { action: "sideways" })).toThrow();
	expect(check("bash_job", { action: "wait" })).not.toThrow();
	expect(check("bash_job", { action: "kill" })).toThrow();
	expect(check("mcp", { action: "add", name: "x", transport: "sse" })).toThrow();
	expect(check("peer", { action: "send", to: "a", message: "b", mode: "now" })).toThrow();
	expect(check("delegate", { role: "r", task: "t", thinking: "high", more: [{ task: "u", thinking: "low" }] })).not.toThrow();
	expect(check("delegate", { role: "r", task: "t", thinking: "huge" })).toThrow();
	expect(check("delegate", { role: "r", task: "t", more: [{ task: "u", thinking: "huge" }] })).toThrow();
});
