import { describe, expect, test } from "bun:test";
import { createReplay, mapTool, newTurns, promptText, replayTurns, type AcpCallEntry } from "../src/acp/transcript.ts";

/**
 * What an agent CLI replays of a conversation on `session/load` becomes pi messages, so turns made in the CLI's own
 * terminal show in the chat afterwards; only the turns the transcript does not hold yet are added.
 */
const meta = { provider: "acp-claude", model: "claude1" };
const user = (text: string) => ({ sessionUpdate: "user_message_chunk", content: { type: "text", text } });
const agent = (text: string) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });

test("MCP icons use adapter metadata, not text in the heading or arguments", () => {
	const rawInput = { server: "web_hub", tool: "search", arguments: {} };
	expect(mapTool("t", { title: "web_hub: search", rawInput }, "acp-codex").details.acp.mcpServer).toBe("web_hub");
	expect(mapTool("t", { title: "web_hub: search", rawInput: { server: "web_hub" } }, "acp-codex").details.acp.mcpServer).toBeUndefined();
	expect(mapTool("t", { _meta: { claudeCode: { mcpServer: { name: "web_hub" } } } }, "acp-claude").details.acp.mcpServer).toBe("web_hub");
});

describe("Antigravity command outcomes", () => {
	const truncated = "The tool's output was truncated due to being too long. You can find the full output in a file at /example/log\n\nHere is a preview with the middle of the output truncated:\n";
	for (const [prefix, code] of [["", 0], ["", 127], ["Duration: 10s\n", 1], [truncated, 2], [`${truncated}Duration: 1m2s\n`, 4]] as const) {
		test(`exit ${code} after ${prefix.length} prefix chars, including late reports`, () => {
			const rawOutput = `${prefix}Command exited with code ${code}.\n\nCommand output:\nCommand exited with code 9.`;
			const [turn] = replayTurns([user("check"), { sessionUpdate: "tool_call", toolCallId: "s", name: "run_command", kind: "execute", content: [{ type: "content", content: { type: "text", text: "preview" } }] },
				agent("next"), { sessionUpdate: "tool_call_update", toolCallId: "s", status: "completed", rawOutput }], { ...meta, provider: "acp-agy" });
			expect(turn?.messages[2]).toMatchObject({ isError: code !== 0, content: [{ type: "text", text: rawOutput }], details: { acp: { status: "completed", exitCode: code } } });
		});
	}
	test("unknown reports, pending calls, other tools and other providers keep their ACP outcome", () => {
		const wire = { kind: "execute", status: "completed", rawOutput: "Command exited with code 1." };
		for (const patch of [{ rawOutput: "stdout\nCommand exited with code 1." }, { rawOutput: "" }, { rawOutput: null }, { rawOutput: false }, { rawOutput: 0 }, { kind: "read" }, { name: "unrelated" }, { status: "in_progress" }]) {
			expect(mapTool("s", { ...wire, ...patch }, "acp-agy").details.acp.exitCode).toBeUndefined();
		}
		expect(mapTool("s", wire, "acp-codex").details.acp.exitCode).toBeUndefined();
		// A sparse replay can be older than the persisted report. Use the text that stays on the card.
		expect(mapTool("s", wire, "acp-agy", undefined, [{ type: "text", text: "Command exited with code 0." }]).details.acp.exitCode).toBe(0);
	});
});

describe("bridge tool cards", () => {
	const args = { action: "create", title: "probe-x", prompt: "check", inMinutes: 5 };
	const rawInput = { ...args, toolSummary: "display only" };
	const codexBridgeName = "pipaya_1234567890abcdef1234567890abcdef";
	const cases = [
		["acp-claude", { kind: "other", name: "mcp__pipaya__schedule", title: "pipaya: schedule", rawInput }],
		["acp-claude", { title: "pipaya: schedule", _meta: { claudeCode: { toolName: "mcp__pipaya__schedule" } }, rawInput }],
		["acp-codex", { kind: "execute", title: `${codexBridgeName}: schedule`, rawInput: { server: codexBridgeName, tool: "schedule", arguments: rawInput } }],
	] as const;
	for (const [provider, wire] of cases) test(`${provider}: ${wire.title} keeps the original args in replay`, () => {
		const [turn] = replayTurns([
			user("schedule it"), { sessionUpdate: "tool_call", toolCallId: "t", ...wire },
			{ sessionUpdate: "tool_call_update", toolCallId: "t", status: "completed" },
		], { ...meta, provider, codexBridgeName });
		expect(turn?.messages[1]?.content).toEqual([{ type: "toolCall", id: "t", name: "schedule", arguments: args }]);
		expect(turn?.messages[2]).toMatchObject({ role: "toolResult", toolName: "schedule" });
	});

	test("Codex replay keeps MCP calls generic without a matching runtime registration", () => {
		for (const [server, expected] of [["pipaya", codexBridgeName], [codexBridgeName, undefined], ["pipaya_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", codexBridgeName]]) {
			const title = `${server}: schedule`;
			const [turn] = replayTurns([
				user("schedule it"), { sessionUpdate: "tool_call", toolCallId: "t", kind: "execute", title, rawInput: { server, tool: "schedule", arguments: args } },
			], { ...meta, provider: "acp-codex", codexBridgeName: expected });
			expect(turn?.messages[1]?.content).toEqual([{ type: "toolCall", id: "t", name: "acp_tool", arguments: { ...args, acpTitle: title } }]);
		}
	});

	test("Antigravity MCP calls: pipaya's own by server field, others generic and never a shell command", () => {
		const call = (ServerName: string, ToolName = "schedule", extra: Record<string, unknown> = {}) =>
			({ kind: "execute", name: "call_mcp_tool", title: `MCP Tool ${ToolName}`, rawInput: { ServerName, ToolName, Arguments: args }, ...extra });
		expect(mapTool("t", call("pipaya_session"), "acp-agy").call).toEqual({ type: "toolCall", id: "t", name: "schedule", arguments: args });
		// agy also reports the same envelope in `args` (no rawInput)
		const { rawInput, ...noRaw } = call("pipaya_session");
		expect(mapTool("t", { ...noRaw, args: rawInput }, "acp-agy").call.name).toBe("schedule");
		for (const wire of [call("pipaya"), call("pipaya_sessionx"), call("pipaya_session", "unknown"), call("linkwarden", "list_collections")]) {
			expect(mapTool("t", wire, "acp-agy").call).toEqual({ type: "toolCall", id: "t", name: "acp_tool", arguments: { ...args, acpTitle: wire.title } });
		}
		// a different or missing tool name or a non-object Arguments is not an MCP envelope
		expect(mapTool("t", call("pipaya_session", "schedule", { name: "run_command" }), "acp-agy").call.name).not.toBe("schedule");
		const { name: _, ...nameless } = call("pipaya_session");
		expect(mapTool("t", nameless, "acp-agy").call.name).not.toBe("schedule");
		expect(mapTool("t", { kind: "execute", name: "call_mcp_tool", title: "x", rawInput: { ServerName: "pipaya_session", ToolName: "schedule", Arguments: ["a"] } }, "acp-agy").call.name).not.toBe("schedule");
		// other CLIs never read the agy envelope
		expect(mapTool("t", call("pipaya_session"), "acp-claude").call.name).toBe("bash");
	});

	test("unknown or similar names stay generic; raw titles are never overwritten", () => {
		for (const title of ["Run mcp_pipaya_session_unknown", "Run mcp_pipaya_sessionx_schedule", "Run mcp_pipaya_session_schedule\n"]) {
			expect(mapTool("t", { title, rawInput }, "acp-agy").call).toMatchObject({ name: "acp_tool", arguments: { ...rawInput, acpTitle: title } });
		}
		for (const [provider, wire] of [
			["acp-claude", { title: "mcp__pipaya__schedule" }],
			["acp-claude", { title: "pipaya: schedule", name: "mcp__pipaya__schedule", _meta: { claudeCode: { mcpServer: { name: "other" } } } }],
			["acp-agy", { title: "Run mcp_pipaya_session_schedule", name: "mcp_pipaya_session_schedule" }],
		] as const) {
			expect(mapTool("t", { ...wire, rawInput }, provider).call).toMatchObject({ name: "acp_tool", arguments: { ...rawInput, acpTitle: wire.title } });
		}
		for (const title of ["", null, false, 0]) {
			expect(mapTool("t", { title: "CLI heading", rawInput: { title, acpTitle: "raw" } }).call.arguments).toEqual({ title, acpTitle: "CLI heading" });
		}
		expect(mapTool("t", { title: "CLI heading" }).call.arguments).toEqual({ acpTitle: "CLI heading" });
		expect(mapTool("t", { title: "mcp__pipaya__schedule", _meta: { claudeCode: { toolName: "Task" } } }, "acp-claude").call.name).toBe("subagent");
		expect(mapTool("t", { kind: "execute", title: "pipaya: schedule", rawInput: { command: "pipaya: schedule" } }, "acp-codex").call.name).toBe("bash");
	});
});

describe("replayTurns", () => {
	test("prompts, words, thoughts and tool calls become messages in the order a live turn records them", () => {
		const turns = replayTurns([
			{ sessionUpdate: "available_commands_update", availableCommands: [] },
			agent("before any prompt"),
			user("fix "), user("the bug"),
			{ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "hmm" } },
			agent("Looking."),
			{ sessionUpdate: "tool_call", toolCallId: "t1", kind: "read", title: "Read a", rawInput: { path: "a" }, status: "pending" },
			{ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", content: [{ type: "content", content: { type: "text", text: "abc" } }] },
			{ sessionUpdate: "plan", entries: [] },
			agent("Done"), agent("."),
			user("thanks"),
			agent("welcome"),
		], meta, 1000);
		expect(turns.map((t) => t.text)).toEqual(["fix ", "thanks"]);
		const [first, second] = turns;
		expect(first!.messages.map((m) => m.role)).toEqual(["user", "assistant", "toolResult", "assistant"]);
		const [u, a1, r, a2] = first!.messages as any[];
		expect(u.content).toEqual([{ type: "text", text: "fix the bug" }]);
		expect(a1.content).toEqual([{ type: "thinking", thinking: "hmm" }, { type: "text", text: "Looking." }, { type: "toolCall", id: "t1", name: "read", arguments: { path: "a" } }]);
		expect(a1.stopReason).toBe("toolUse");
		expect(a1.provider).toBe("acp-claude");
		expect(r).toMatchObject({ toolCallId: "t1", toolName: "read", isError: false, content: [{ type: "text", text: "abc" }] });
		expect(a2.content).toEqual([{ type: "text", text: "Done." }]);
		expect(a2.stopReason).toBe("stop");
		expect(second!.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
		// oldest first, each later than the one before
		const times = turns.flatMap((t) => t.messages.map((m) => m.timestamp));
		expect([...times].sort((x, y) => x - y)).toEqual(times);
	});

	test("a failed tool is an error result; a call never finished stays a call with its result as replayed", () => {
		const [turn] = replayTurns([
			user("run it"),
			{ sessionUpdate: "tool_call", toolCallId: "x", kind: "execute", title: "Run", rawInput: { command: "false" } },
			{ sessionUpdate: "tool_call_update", toolCallId: "x", status: "failed" },
			{ sessionUpdate: "tool_call", toolCallId: "y", kind: "execute", title: "Run", rawInput: { command: "sleep" } },
		], meta);
		const results = turn!.messages.filter((m) => m.role === "toolResult") as any[];
		expect(results.map((m) => [m.toolCallId, m.isError])).toEqual([["x", true], ["y", false]]);
		expect(turn!.messages.at(-1)!.role).toBe("toolResult");
	});

	test("an image prompt keeps its picture; an unanswered last prompt is still a turn; an empty one is not", () => {
		const turns = replayTurns([
			user(""),
			user("look"), { sessionUpdate: "user_message_chunk", content: { type: "image", data: "YQ==", mimeType: "image/png" } },
			agent("a cat"),
			user("and now?"),
		], meta);
		expect(turns.map((t) => t.text)).toEqual(["look", "and now?"]);
		expect((turns[0]!.messages[0] as any).content).toEqual([{ type: "text", text: "look" }, { type: "image", data: "YQ==", mimeType: "image/png" }]);
		expect(turns[1]!.messages.map((m) => m.role)).toEqual(["user"]);
	});

	test("interruption markers close unfinished tools, not the next prompt or prompt matching", () => {
		const turns = replayTurns([user("first"), { sessionUpdate: "tool_call", toolCallId: "incomplete", kind: "read", status: "in_progress" },
			user("[Request interrupted by user for tool use]"), user("second"), user("[Request interrupted by user]"),
			user("third"), agent("complete")], meta);
		expect(turns.map((t) => t.text)).toEqual(["first", "second", "third"]);
		expect(turns[0]?.messages.slice(1)).toMatchObject([
			{ role: "assistant", stopReason: "aborted" },
			{ role: "toolResult", isError: true, content: [{ text: "interrupted" }] },
		]);
		expect(turns[1]?.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "aborted" });
		expect(newTurns(turns, ["first", "second"])).toEqual([turns[2]!]);
	});

	test("consecutive message IDs separate prompts even when the first has no answer", () => {
		const turns = replayTurns([{ ...user("first"), messageId: "1" }, { ...user("second"), messageId: "2" }, agent("answer")], meta);
		expect(turns.map((t) => t.text)).toEqual(["first", "second"]);
		expect(turns[0]?.messages.map((m) => m.role)).toEqual(["user"]);
	});

	test("nothing replayed, or no prompt at all, is no turn", () => {
		expect(replayTurns([], meta)).toEqual([]);
		expect(replayTurns([agent("hello"), { sessionUpdate: "tool_call_update", toolCallId: "nope" }], meta)).toEqual([]);
	});
});

describe("newTurns", () => {
	const turns = (...texts: string[]) => texts.map((text) => ({ text, messages: [] }));

	test("turns after the newest prompt the transcript holds are new", () => {
		expect(newTurns(turns("a", "b", "c", "d"), ["a", "b"]).map((t) => t.text)).toEqual(["c", "d"]);
		expect(newTurns(turns("a", "b"), ["a", "b"])).toEqual([]);
	});

	test("a conversation started in the terminal is new as a whole", () => {
		expect(newTurns(turns("x", "y"), []).map((t) => t.text)).toEqual(["x", "y"]);
		expect(newTurns(turns("x", "y"), ["something else"]).map((t) => t.text)).toEqual(["x", "y"]);
	});

	test("a repeated prompt matches where the prompt before it agrees too", () => {
		// chat: a, continue; terminal: b, continue
		expect(newTurns(turns("a", "continue", "b", "continue"), ["a", "continue"]).map((t) => t.text)).toEqual(["b", "continue"]);
	});

	test("pipaya's own additions to a stored prompt (hints, notes) still match the CLI's copy", () => {
		expect(newTurns(turns("fix it\n<pipaya-hint>x</pipaya-hint>", "next"), ["fix it"]).map((t) => t.text)).toEqual(["next"]);
		expect(newTurns(turns("fix it", "next"), ["fix it\n\n[note]"]).map((t) => t.text)).toEqual(["next"]);
	});

	test("promptText reads the first text of a user message only", () => {
		expect(promptText({ role: "user", content: "plain" })).toBe("plain");
		expect(promptText({ role: "user", content: [{ type: "image" }, { type: "text", text: "t" }] })).toBe("t");
		expect(promptText({ role: "assistant", content: [{ type: "text", text: "t" }] })).toBe("");
		expect(promptText({ role: "user", content: [] })).toBe("");
	});
});

describe("newTurns, harder cases", () => {
	const turns = (...texts: string[]) => texts.map((text) => ({ text, messages: [] }));
	test("a newest prompt that never reached the CLI falls back to an older one lined up with its predecessor", () => {
		expect(newTurns(turns("a", "b", "t1", "t2"), ["a", "b", "failed send"]).map((t) => t.text)).toEqual(["t1", "t2"]);
	});
	test("an older prompt alone at the replay's start never matches a later stored copy", () => {
		// stored: hi, x, hi (newest not replayed); replay: hi, y — the first "hi" is stored prompt 0, not 2
		expect(newTurns(turns("hi", "y"), ["hi", "x", "hi", "lost"]).map((t) => t.text)).toEqual(["y"]);
	});
	test("prefix ancestors and extensions both compete for the latest position, not lexical order", () => {
		const replay = turns("open", "fix z", "open", "fix", "open", "fix ab", "next");
		expect(newTurns(replay, ["open", "fix a", "not sent"])).toEqual(replay.slice(6));
		expect(newTurns(replay, ["open", "fix y", "not sent"])).toEqual(replay.slice(4));
		expect(newTurns(replay, ["open", "fix", "not sent"])).toEqual(replay.slice(6));
	});
	test("a rare predecessor finds the right repeated prompt, even next to empty and last positions", () => {
		const replay = turns("", "again", "specific", "again", "other", "again", "specific");
		expect(newTurns(replay, ["specific", "again", "unseen"])).toEqual(replay.slice(4));
		expect(newTurns(replay, ["gone", "specific", "again", "other", "again", "unseen"])).toEqual(replay.slice(6));
	});
	test("a single letter does not collapse sibling prompts sharing long prefixes", () => {
		const prompts = ["r", ...Array.from({ length: 5000 }, (_, i) => `review this change and report the result: ${i}.`)];
		const replay = turns(...prompts.slice(0, 3000), "new turn");
		expect(newTurns(replay, prompts)).toEqual(replay.slice(3000));
	});
	test("nothing lines up: the chat's own conversation skips as many turns as it stored", () => {
		expect(newTurns(turns("A", "B", "C"), ["a", "b"], 2).map((t) => t.text)).toEqual(["C"]);
		expect(newTurns(turns("A"), ["a", "b"], 2)).toEqual([]);
	});
});

test("a newest prompt the CLI never got, equal to its first, does not bring the whole conversation again", () => {
	const turns = (...texts: string[]) => texts.map((text) => ({ text, messages: [] }));
	expect(newTurns(turns("say hello", "fix", "thanks"), ["say hello", "fix", "thanks", "say hello"], 4)).toEqual([]);
	// after a compaction the transcript starts mid-conversation
	expect(newTurns(turns("p1", "p2", "p3", "t1"), ["p2", "p3"]).map((t) => t.text)).toEqual(["t1"]);
});

test("indexed fallback matches the reference search across short prefixes, hints, repeated and missing prompts", () => {
	const choices = ["", "   ", "a", "ab", "ab\n[hint]", "start", " continue ", "continue", "한글", "한글로", "😀"];
	let seed = 48;
	const pick = () => choices[(seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % choices.length]!;
	const same = (a: string, b: string) => !!a && !!b && (a.startsWith(b) || b.startsWith(a));
	for (let n = 0; n < 400; n++) {
		const prompts = Array.from({ length: n % 13 }, pick);
		const turns = Array.from({ length: 15 }, () => ({ text: pick(), messages: [] }));
		const a = prompts.map(s => s.trim()).filter(Boolean), b = turns.map(t => t.text.trim());
		let cut = n % 7;
		outer: for (let s = a.length - 1; s >= 0; s--) for (let i = b.length - 1; i >= 0; i--) {
			if (same(a[s]!, b[i]!) && (!s || i > 0 && same(a[s - 1]!, b[i - 1]!))) { cut = i + 1; break outer; }
		}
		expect(newTurns(turns, prompts, n % 7)).toEqual(turns.slice(cut));
	}
});


test("replay charges retained content, not overwritten progress, and matches chunked user prompts", () => {
	const replay = createReplay(meta);
	replay.push(user("first ")); replay.push(user("question")); replay.push(agent("답"));
	expect(replay.retainedBytes).toBe(Buffer.byteLength("first question답"));
	const patch = { sessionUpdate: "tool_call_update", toolCallId: "x", rawOutput: "x".repeat(10000) };
	for (let i = 0; i < 100; i++) replay.push(patch);
	expect(replay.retainedBytes).toBeLessThan(11000);
	expect(newTurns(replay.finish(), ["first question"])).toHaveLength(0);
});

describe("tool merge during replay", () => {
	const calls = () => new Map<string, AcpCallEntry>();
	const block = (text: string) => [{ type: "content", content: { type: "text", text } }];
	const size = (wire: unknown) => Buffer.byteLength(JSON.stringify(wire));
	// Replay charges the prose it kept plus each tool's current merged payload, never every snapshot it replaced.
	const charged = (replay: ReturnType<typeof createReplay>, map: Map<string, AcpCallEntry>, prose: string, ids: string[]) =>
		expect(replay.retainedBytes).toBe(Buffer.byteLength(prose) + ids.reduce((sum, id) => sum + size(map.get(id)!.wire), 0));

	test("adding or omitting fields preserves the exact charge across the large-call threshold", () => {
		const map = calls();
		const replay = createReplay({ ...meta, calls: map });
		replay.push(user("a"));
		for (const patch of [
			{ rawInput: { value: "a".repeat(5000) } },
			{ ["\"\n번"]: { nested: ["\ud800", false, null] }, more: null },
			{ ["\"\n번"]: undefined, more: "now present", constructor: "test" },
			{ rawInput: { value: "b" } },
			{ status: "in_progress" },
		]) {
			replay.push({ sessionUpdate: "tool_call_update", toolCallId: "t", ...patch });
			charged(replay, map, "a", ["t"]);
		}
		replay.push(user("[Request interrupted by user]"));
		charged(replay, map, "a", ["t"]);
	});

	test("a large input preview survives status-only and sparse updates; a late report after agent text repairs the result", () => {
		const map = calls();
		const replay = createReplay({ ...meta, calls: map });
		const preview = `escaped "quotes" \\ back\\slash\n\ttab 😀 한글 ${"p".repeat(6000)}`;
		replay.push(user("deploy it 🤖"));
		replay.push({ sessionUpdate: "tool_call", toolCallId: "t", kind: "execute", title: "Run", rawInput: { command: "deploy" }, status: "pending", content: block(preview) });
		charged(replay, map, "deploy it 🤖", ["t"]);
		for (let i = 0; i < 20; i++) {
			replay.push({ sessionUpdate: "tool_call_update", toolCallId: "t", status: i % 2 ? "in_progress" : "pending" });
			charged(replay, map, "deploy it 🤖", ["t"]);
			expect(map.get("t")!.wire.content).toEqual(block(preview));
		}
		for (let i = 0; i < 20; i++) {
			// each streamed report replaces the last one; the CLI's own input preview still wins the display
			replay.push({ sessionUpdate: "tool_call_update", toolCallId: "t", rawOutput: `progress ${i} 😀 \\ "q"\n` });
			charged(replay, map, "deploy it 🤖", ["t"]);
			expect(map.get("t")!.wire.content).toEqual(block(preview));
		}
		// a missing and an explicitly null report leave the shown blocks and the arguments alone
		replay.push({ sessionUpdate: "tool_call_update", toolCallId: "t", rawOutput: null });
		replay.push({ sessionUpdate: "tool_call_update", toolCallId: "t" });
		charged(replay, map, "deploy it 🤖", ["t"]);
		expect(map.get("t")!.wire.rawOutput).toBeNull();
		expect(map.get("t")!.wire.rawInput).toEqual({ command: "deploy" });
		expect(map.get("t")!.wire.content).toEqual(block(preview));
		replay.push(agent("처리 중 ")); replay.push(agent("완료"));
		charged(replay, map, "deploy it 🤖처리 중 완료", ["t"]);
		// the report arrives after the prose: the result card written earlier is repaired, not duplicated
		replay.push({ sessionUpdate: "tool_call_update", toolCallId: "t", status: "completed", content: block("deployed 2 files ✅") });
		charged(replay, map, "deploy it 🤖처리 중 완료", ["t"]);
		const [turn] = replay.finish();
		expect(turn!.messages[1]).toMatchObject({ content: [{ type: "toolCall", id: "t", name: "bash", arguments: { command: "deploy" } }] });
		expect(turn!.messages[2]).toMatchObject({ role: "toolResult", toolCallId: "t", toolName: "bash", isError: false, content: [{ type: "text", text: "deployed 2 files ✅" }], details: { acp: { status: "completed" } } });
		expect(turn!.messages[3]).toMatchObject({ role: "assistant", content: [{ type: "text", text: "처리 중 완료" }] });
		expect(turn!.messages).toHaveLength(4);
	});

	test("agy: the streamed preview and every progress report are replaced, not retained; a late exit report repairs the result", () => {
		const map = calls();
		const replay = createReplay({ ...meta, provider: "acp-agy", calls: map });
		replay.push(user("run 한글"));
		replay.push({ sessionUpdate: "tool_call", toolCallId: "g", kind: "execute", name: "run_command", title: "Run", rawInput: { command: "build" }, content: block("preview ✨ \\ \"q\"") });
		charged(replay, map, "run 한글", ["g"]);
		for (let i = 0; i < 40; i++) {
			replay.push({ sessionUpdate: "tool_call_update", toolCallId: "g", status: "in_progress", rawOutput: `build step ${i} 😀 \\ "q"\n` });
			// a raw report drops the input preview, so only the newest report sits on the card and in the charge
			expect(map.get("g")!.wire.content).toBeUndefined();
			charged(replay, map, "run 한글", ["g"]);
		}
		replay.push(agent("다 됐어요"));
		replay.push({ sessionUpdate: "tool_call_update", toolCallId: "g", status: "completed", rawOutput: "Command exited with code 0.\n", content: null });
		charged(replay, map, "run 한글다 됐어요", ["g"]);
		const [turn] = replay.finish();
		expect(turn!.messages[1]).toMatchObject({ content: [{ type: "toolCall", id: "g", name: "bash", arguments: { command: "build" } }] });
		expect(turn!.messages[2]).toMatchObject({ role: "toolResult", toolCallId: "g", toolName: "bash", isError: false,
			content: [{ type: "text", text: "Command exited with code 0.\n" }], details: { acp: { status: "completed", exitCode: 0 } } });
	});

	test("Codex: sparse updates keep the spawn input, and a wait outcome repairs the spawn result with parented activity", () => {
		const map = calls();
		const replay = createReplay({ ...meta, provider: "acp-codex", calls: map });
		const thread = { senderThreadId: "root", receiverThreadIds: ["child"], model: "mini" };
		replay.push(user("spawn 🌱"));
		replay.push({ sessionUpdate: "tool_call", toolCallId: "s", title: "spawnAgent", rawInput: { ...thread, prompt: "look 👀" }, status: "pending" });
		replay.push({ sessionUpdate: "tool_call", toolCallId: "w", title: "wait", rawInput: { ...thread, agentsStates: {} }, status: "pending" });
		replay.push({ sessionUpdate: "tool_call", toolCallId: "r", kind: "read", rawInput: { agentThreadId: "child", path: "a" }, status: "pending" });
		charged(replay, map, "spawn 🌱", ["s", "w", "r"]);
		for (let i = 0; i < 30; i++) {
			replay.push({ sessionUpdate: "tool_call_update", toolCallId: i % 2 ? "s" : "w", status: "in_progress" });
			charged(replay, map, "spawn 🌱", ["s", "w", "r"]);
		}
		expect(map.get("s")!.wire).toMatchObject({ title: "spawnAgent", rawInput: { ...thread, prompt: "look 👀" } });
		replay.push(agent("기다리는 중"));
		// the wait's outcome revises the spawn card by receiver thread, after its result was already written
		replay.push({ sessionUpdate: "tool_call_update", toolCallId: "w", status: "completed",
			rawInput: { ...thread, agentsStates: { child: { status: "completed", message: "report ✅" } } } });
		expect(map.get("s")!.wire).toMatchObject({ status: "completed", rawOutput: "report ✅" });
		charged(replay, map, "spawn 🌱기다리는 중", ["s", "w", "r"]);
		const [turn] = replay.finish();
		expect(turn!.messages[1]).toMatchObject({ content: [
			{ type: "toolCall", id: "s", name: "subagent", arguments: { task: "look 👀", model: "mini" } },
			{ type: "toolCall", id: "w", name: "acp_tool" },
			{ type: "toolCall", id: "r", name: "read", arguments: { path: "a", acpParentId: "s" } },
		] });
		expect(turn!.messages[2]).toMatchObject({ role: "toolResult", toolCallId: "s", toolName: "subagent", isError: false, content: [{ type: "text", text: "report ✅" }] });
		expect(turn!.messages[5]).toMatchObject({ role: "assistant", content: [{ type: "text", text: "기다리는 중" }] });
	});
});
