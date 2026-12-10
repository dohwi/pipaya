import { expect, test } from "bun:test";
import { mapTool, replayTurns } from "../src/acp/transcript.ts";
import { CodexOutcomes, mergeTool } from "../src/acp/native-tools.ts";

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

test("replay reparents finished activities on the announced receiver thread only", () => {
	const read = (id: string, thread: string) => ({ sessionUpdate: "tool_call", toolCallId: id, kind: "read", rawInput: { agentThreadId: thread, path: id }, status: "completed" });
	const [turn] = replayTurns([prompt, read("a", "child"), read("b", "other"), read("c", "child"),
		{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "parent" } },
		{ sessionUpdate: "tool_call", toolCallId: "spawn", title: "spawnAgent", rawInput: { senderThreadId: "root", receiverThreadIds: ["child"] } }], { provider: "acp-codex", model: "m" });
	const message = turn?.messages[1];
	expect(message?.role === "assistant" && message.content.map(b => b.type === "toolCall" && b.arguments)).toEqual([
		{ path: "a", acpParentId: "spawn" }, { path: "b" }, { path: "c", acpParentId: "spawn" },
	]);
});

test("a raw confirmation does not replace a previously reported edit diff", () => {
	const wire = mergeTool(provider, { kind: "edit", content: [{ type: "diff", path: "a", oldText: "a", newText: "b" }] }, { status: "completed", rawOutput: "ok" });
	expect(mapTool("e", wire, provider).call).toMatchObject({ name: "edit", arguments: { oldText: "a", newText: "b" } });
	expect(mapTool("e", { name: "unrelated", rawInput: { Subagents: [{ Prompt: "x" }] } }, "acp-agy").call.name).toBe("acp_tool");
});

test("replay keeps report content across a status-only finish but never promotes the launch preview", () => {
	for (const report of [false, true, "initial"]) {
		const result = replayTurns([prompt, { sessionUpdate: "tool_call", toolCallId: "p", name: "Task", rawInput: { prompt: "inspect" }, content: [block(report === "initial" ? "report" : "inspect")] },
			...(report === true ? [{ sessionUpdate: "tool_call_update", toolCallId: "p", content: [block("report")] }] : []),
			{ sessionUpdate: "tool_call_update", toolCallId: "p", status: "completed" }], { provider, model: "m" })[0]!.messages[2];
		expect(result).toMatchObject({ role: "toolResult", isError: false, content: [{ text: report ? "report" : "" }] });
	}
});

test("thread shutdown and notFound cannot revise a completed or errored Codex task", () => {
	for (const status of ["completed", "errored"]) {
		const thread = { senderThreadId: "root", receiverThreadIds: ["child"] };
		const tool = (title: string, state?: object) => ({ sessionUpdate: "tool_call", status: "completed", title, toolCallId: title,
			rawInput: { ...thread, agentsStates: state ? { child: state } : {} } });
		const [turn] = replayTurns([prompt, tool("spawnAgent"), tool("wait", { status, message: "final" }), tool("closeAgent", { status: "shutdown" }), tool("waitAgain", { status: "notFound" })], { provider: "acp-codex", model: "m" });
		expect(turn?.messages[2]).toMatchObject({ toolCallId: "spawnAgent", isError: status === "errored", content: [{ text: "final" }] });
	}
});

test("after an interrupt replay repairs known calls without opening a turn for unknown ids", () => {
	const [turn, extra] = replayTurns([prompt, { sessionUpdate: "tool_call", toolCallId: "p", name: "Task" },
		{ sessionUpdate: "user_message_chunk", content: { type: "text", text: "[Request interrupted by user]" } },
		{ sessionUpdate: "tool_call_update", toolCallId: "unknown", status: "completed", rawOutput: "ignored" },
		{ sessionUpdate: "tool_call_update", toolCallId: "p", status: "completed", rawOutput: "late" }], { provider, model: "m" });
	expect(extra).toBeUndefined();
	expect(turn?.messages).toMatchObject([{}, { stopReason: "aborted" }, { toolCallId: "p", isError: false, content: [{ text: "late" }] }]);
});

test("an args-only revision of an interrupted call keeps its displayed interruption", () => {
	const [turn] = replayTurns([prompt, { sessionUpdate: "tool_call", toolCallId: "p", name: "Agent" },
		{ sessionUpdate: "user_message_chunk", content: { type: "text", text: "[Request interrupted by user]" } },
		{ sessionUpdate: "tool_call_update", toolCallId: "p", rawInput: { prompt: "refined" } }], { provider, model: "m" });
	expect(turn?.messages[2]).toMatchObject({ isError: true, content: [{ text: "interrupted" }] });
});

test("Codex thread disappearance before a report is a failure, but a later task report wins", () => {
	for (const status of ["shutdown", "notFound"]) for (const handback of [false, true]) {
		const report = (title: string, child?: object) => ({ sessionUpdate: "tool_call", toolCallId: title, title, status: "completed",
			rawInput: { senderThreadId: "root", receiverThreadIds: ["child"], agentsStates: child ? { child } : {} } });
		const [turn] = replayTurns([prompt, report("spawnAgent"), report("closeAgent", { status }), ...(handback ? [report("wait", { status: "completed", message: "restored" })] : [])], { provider: "acp-codex", model: "m" });
		expect(turn?.messages[2]).toMatchObject({ toolCallId: "spawnAgent", isError: !handback, content: [{ text: handback ? "restored" : status }] });
	}
});

test("late native identity reclassifies buffered input, never a content-only report (even the same text)", () => {
	for (const output of [undefined, "report", "inspect"]) {
		const patch = { sessionUpdate: "tool_call_update", toolCallId: "p" };
		const [turn] = replayTurns([prompt, { ...patch, sessionUpdate: "tool_call", content: [block("inspect")] },
			{ ...patch, rawInput: { prompt: "inspect" } }, ...(output ? [{ ...patch, content: [block(output)] }] : []),
			{ ...patch, _meta: { claudeCode: { toolName: "Task" } } }, { ...patch, status: "completed" }], { provider, model: "m" });
		expect(turn?.messages[2]).toMatchObject({ toolName: "subagent", isError: false, content: [{ text: output ?? "" }] });
	}
});

test("replay ignores repeated input display when revising an interrupted call", () => {
	const [turn] = replayTurns([prompt, { sessionUpdate: "tool_call", toolCallId: "p", name: "Task" },
		{ sessionUpdate: "user_message_chunk", content: { type: "text", text: "[Request interrupted by user]" } },
		{ sessionUpdate: "tool_call_update", toolCallId: "p", rawInput: { prompt: "refined" }, content: [block("refined")] }], { provider, model: "m" });
	expect(turn?.messages[2]).toMatchObject({ toolCallId: "p", isError: true, content: [{ text: "interrupted" }] });
});

test("replay derives interrupted from the final rendered result, not patch arrival order", () => {
	const patch = { sessionUpdate: "tool_call_update", toolCallId: "child" };
	for (const lateIdentity of [false, true]) {
		const [turn] = replayTurns([prompt, { ...patch, sessionUpdate: "tool_call", kind: "other" },
			{ sessionUpdate: "user_message_chunk", content: { type: "text", text: "[Request interrupted by user]" } },
			...(lateIdentity ? [{ ...patch, rawInput: { prompt: "inspect" }, content: [block("inspect")] },
				{ ...patch, _meta: { claudeCode: { toolName: "Task" } } }] : [
				{ ...patch, _meta: { claudeCode: { toolName: "Read", toolResponse: { content: "hook-only" } } } }])], { provider, model: "m" });
		expect(turn?.messages[2]).toMatchObject({ toolName: lateIdentity ? "subagent" : "acp_tool", isError: true, content: [{ text: "interrupted" }] });
	}
});

test("only empty rendered failure text gets an interruption label; keep images and real reports", () => {
	const image = { type: "image" as const, mimeType: "image/png", data: "YQ==" };
	const shown = (status: string, text: string) => mapTool("c", { status, content: [{ type: "content", content: image }, block(text)] }).content;
	expect(shown("failed", " \n")).toEqual([image, { type: "text", text: "interrupted" }]);
	expect(shown("failed", "reason")).toEqual([image, { type: "text", text: "reason" }]);
	expect(shown("completed", "")).toEqual([image]);
});

test("raw output supplies text beside images or instead of whitespace, but never replaces display text", () => {
	const image = { type: "image" as const, mimeType: "image/png", data: "YQ==" };
	const img = { type: "content", content: image };
	for (const status of ["completed", "failed"]) {
		const show = (content: unknown[]) => mapTool("c", { status, content, rawOutput: "CLI diagnostics" }).content;
		const raw = { type: "text" as const, text: "CLI diagnostics" };
		expect(show([img])).toEqual([image, raw]);
		expect(show([block(" \t\n")])).toEqual([raw]);
		expect(show([block(" "), img, block("\n")])).toEqual([image, raw]);
		expect(show([img, block("display")])).toEqual([image, { type: "text", text: "display" }]);
	}
});

test("unmatched activity has a bounded oldest-first window across receiver threads", () => {
	const codex = new CodexOutcomes();
	for (let i = 0; i < 257; i++) codex.withParent({ toolCallId: String(i), rawInput: { agentThreadId: i % 2 ? "a" : "b" } });
	const repaired: string[] = [];
	codex.observe({ title: "spawnAgent", toolCallId: "spawn", rawInput: { senderThreadId: "root", receiverThreadIds: ["a", "b"] } }, id => repaired.push(id));
	expect(repaired).toHaveLength(256);
	expect(repaired).not.toContain("0");
	expect(repaired).toContain("256");
	expect(codex.unmatchedActivity("256")).toBe(false);
});
