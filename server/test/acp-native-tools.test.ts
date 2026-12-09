import { expect, test } from "bun:test";
import { mapTool, replayTurns } from "../src/acp/transcript.ts";
import { mergeTool } from "../src/acp/native-tools.ts";

const block = (text: string) => ({ type: "content", content: { type: "text", text } });
const provider = "acp-claude";
for (const name of ["Task", "Agent"]) test(`${name}: keeps the full report, not the initial prompt preview`, () => {
	const start = { toolCallId: "p", _meta: { claudeCode: { toolName: name } }, rawInput: { prompt: "inspect", subagent_type: "Explore", model: "sonnet" }, title: "inspect", content: [block("inspect")] };
	const report = "x".repeat(25000) + "end";
	for (const status of ["failed", "completed"]) {
		const wire = mergeTool(provider, start, { status, rawOutput: [{ type: "text", text: report }] });
		expect(mapTool("p", wire, provider)).toMatchObject({ call: { name: "subagent", arguments: { task: "inspect", role: "Explore", model: "sonnet" } }, content: [{ text: report }] });
		expect(mapTool("p", mergeTool(provider, wire, { content: [block("formatted report")] }), provider).content).toEqual([{ type: "text", text: "formatted report" }]);
	}
});
test("agy preserves concurrent task descriptions and optional roles/models; words in unrelated titles don't match", () => {
	const wire = { title: "invoke_subagent", rawInput: { Subagents: [{ Prompt: "one", Model: "inherit" }, { Prompt: "two", TypeName: "review" }] } };
	expect(mapTool("a", { name: "invoke_subagent", args: wire.rawInput }, "acp-agy").call.arguments.task).toBe("one\n\ntwo");
	expect(mapTool("a", wire, "acp-agy").call).toMatchObject({ name: "subagent", arguments: { task: "one\n\ntwo", model: "inherit", role: "review" } });
	expect(mapTool("a", { title: "invoke_subagent", rawInput: null }, "acp-agy").call.name).toBe("subagent");
	expect(mapTool("a", { title: "search invoke_subagent" }, "acp-agy").call.name).toBe("acp_tool");
});
test("empty ACP content falls back to raw output including falsy values", () => {
	for (const [rawOutput, text] of [[false, "false"], [0, "0"], ["", ""], [null, ""], [{ ok: 0 }, "[structured tool output]"]]) {
		expect(mapTool("a", { content: [], rawOutput }).content).toEqual([{ type: "text", text: String(text) }]);
	}
});
const prompt = { sessionUpdate: "user_message_chunk", content: { type: "text", text: "start" } };
test("replay accepts update-first calls, retains parent metadata and repairs a result even after assistant text", () => {
	const parent = { _meta: { claudeCode: { parentToolUseId: "p" } } };
	const turn = replayTurns([prompt, { sessionUpdate: "tool_call_update", toolCallId: "p", name: "Task", rawInput: { prompt: "look" } },
		{ ...parent, sessionUpdate: "tool_call", toolCallId: "child", kind: "read" },
		{ ...parent, sessionUpdate: "agent_message_chunk", content: { type: "text", text: "inner" } },
		{ sessionUpdate: "tool_call_update", toolCallId: "child", _meta: { claudeCode: { toolName: "Read" } }, status: "completed" },
		{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "outer" } },
		{ sessionUpdate: "tool_call_update", toolCallId: "p", status: "failed", rawOutput: "error" }], { provider, model: "m" })[0]!;
	expect(turn.messages).toMatchObject([{}, { content: [{ name: "subagent" }, { arguments: { acpParentId: "p" } }] }, { isError: true, content: [{ text: "error" }] }, { isError: false }, { content: [{ text: "outer" }] }]);
});
test("Codex spawn and wait correlate a result by receiver, not the wait tool id", () => {
	const thread = { senderThreadId: "root", receiverThreadIds: ["child"], model: "mini" };
	const [turn] = replayTurns([prompt, { sessionUpdate: "tool_call", toolCallId: "p", title: "spawnAgent", rawInput: { ...thread, prompt: "look" }, status: "completed" },
		{ sessionUpdate: "tool_call", toolCallId: "w", title: "wait", rawInput: { ...thread, agentsStates: { child: { status: "completed", message: "report" } } }, status: "completed" }], { provider: "acp-codex", model: "m" });
	expect(turn?.messages).toMatchObject([{}, { content: [{ name: "subagent", arguments: { task: "look", model: "mini" } }, {}] }, { toolCallId: "p", content: [{ text: "report" }] }, {}]);
});

test("a raw confirmation does not replace a previously reported edit diff", () => {
	const wire = mergeTool(provider, { kind: "edit", content: [{ type: "diff", path: "a", oldText: "a", newText: "b" }] }, { status: "completed", rawOutput: "ok" });
	expect(mapTool("e", wire, provider).call).toMatchObject({ name: "edit", arguments: { oldText: "a", newText: "b" } });
	expect(mapTool("e", { name: "unrelated", rawInput: { Subagents: [{ Prompt: "x" }] } }, "acp-agy").call.name).toBe("acp_tool");
});
