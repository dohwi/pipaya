import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { AcpAgent, concreteCliModel, singleRead, type AcpAgentOptions } from "../src/acp/agent.ts";

const launch = { command: process.execPath, args: [import.meta.dir + "/fixtures/fake-acp-agent.ts"], env: {} };
const agents: AcpAgent[] = [];
afterEach(async () => { for (const agent of agents.splice(0)) await agent.dispose(); });
function setup(opts: Partial<AcpAgentOptions> = {}) {
	const agent = new AcpAgent({ sessionId: "p1", cwd: import.meta.dir, kind: "agy", launch,
		model: { api: "acp", provider: `acp-${opts.kind ?? "agy"}`, id: "agy1", name: "AGY 1", baseUrl: "", reasoning: false, input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, maxTokens: 1000, contextWindow: 2000 },
		messages: [], mcpServers: [], askPermission: async () => null, ...opts });
	agents.push(agent); const events: AgentEvent[] = [];
	agent.subscribe(e => { events.push(e); });
	return { agent, events, last: () => agent.state.messages.at(-1) as AssistantMessage };
}
test("streams text deltas and emits ordered pi boundaries", async () => {
	const { agent, events, last } = setup(); await agent.prompt("say hello");
	expect(events.map(e => e.type)).toEqual(["agent_start", "turn_start", "message_start", "message_end", "message_start", ...Array(5).fill("message_update"), "message_end", "turn_end", "agent_end"]);
	const deltas = events.filter(e => e.type === "message_update").map(e => e.assistantMessageEvent);
	expect(deltas.map(e => e.type)).toEqual(["start", "text_start", "text_delta", "text_delta", "text_end"]);
	expect(deltas.filter(e => e.type === "text_delta").map(e => e.delta)).toEqual(["hel", "lo"]);
	expect(last()).toMatchObject({ role: "assistant", provider: "acp-agy", model: "agy1", api: "acp", stopReason: "stop", content: [{ type: "text", text: "hello" }], usage: { input: 0, totalTokens: 0 } });
});
test("native compact restores guidance once without passing hint text as command arguments", async () => {
	const { agent } = setup({ bridgeInstructions: () => "pipaya's peer" });
	for (const input of ["bridge guidance", "bridge guidance", "/compact", "bridge guidance"]) {
		await agent.prompt(input);
	}
	expect(agent.state.messages.filter(m => m.role === "assistant").map(m => (m as AssistantMessage).content[0])).toEqual(
		["<pipaya-hint>pipaya's peer</pipaya-hint>", "no hint", "/compact", "<pipaya-hint>pipaya's peer</pipaya-hint>"].map(text => ({ type: "text", text })),
	);
});
test("thinking blocks and session context usage", async () => {
	const { agent, last } = setup(); await agent.prompt("think"); expect(last().content).toEqual([{ type: "thinking", thinking: "thinking" }]);
	await agent.prompt("usage");
	expect(last()).toMatchObject({ acpContextTokens: 31, usage: { totalTokens: 0 } });
	expect(agent.acpState?.context).toEqual({ used: 31, size: 100 });
	await agent.prompt("say hello");
	expect(last()).not.toHaveProperty("acpContextTokens");
});
test("maps calls, results and subsequent assistant turn", async () => {
	const { agent, events } = setup(); await agent.prompt("use tool");
	expect(agent.state.messages[1]).toMatchObject({ role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "a", name: "read", arguments: { path: "a" } }] });
	expect(agent.state.messages[2]).toMatchObject({ role: "toolResult", toolName: "read", isError: false, content: [{ type: "text", text: "abc" }] });
	expect(events.filter(e => e.type.startsWith("tool_")).map(e => e.type)).toEqual(["tool_execution_start", "tool_execution_update", "tool_execution_end"]);
	expect(events.filter(e => e.type === "turn_end")[0]?.toolResults).toEqual(agent.state.messages.filter(m => m.role === "toolResult")); expect(agent.state.pendingToolCalls.size).toBe(0);
});
test("sparse progress omits start arguments but sends every real edit refinement", async () => {
	const { agent, events } = setup({ kind: "claude" });
	await agent.prompt("map tool updates");
	const patch = events.filter(e => e.type === "tool_execution_update" && e.toolCallId === "patch");
	expect(patch).toMatchObject([
		{ toolName: "edit", args: { path: "second", newText: "after", edits: [{ oldText: "x", newText: "y" }] } },
		{ toolName: "edit", args: undefined, partialResult: { details: { acp: { status: "completed" } } } },
	]);
});

test("diff updates keep the final status, invalidate a replaced preview and send revised nested hunks", () => {
	const { agent, events } = setup({ kind: "codex" });
	agent["controller"] = new AbortController();
	const diff = (text: string) => ["a", "b"].map(path => ({ type: "diff", path, newText: text }));
	const original = { sessionUpdate: "tool_call", toolCallId: "x", kind: "edit", content: diff("before") };
	agent["addCall"](original);
	const update = (patch: object) => agent["toolUpdate"]({ sessionUpdate: "tool_call_update", toolCallId: "x", ...patch });
	update({ status: "in_progress", rawOutput: "hidden" });
	update({ content: diff("after"), locations: [{ path: "b" }] });
	update({ status: "completed" });
	const changes = events.filter(e => e.type === "tool_execution_update");
	expect(changes.map(e => e.args?.edits?.[1].newText)).toEqual([undefined, undefined, "after", undefined]);
	expect(changes.map(e => e.partialResult.details.acp.status)).toEqual(["pending", "in_progress", "in_progress", "completed"]);
	expect(changes.at(-1)?.partialResult.content).toEqual([{ type: "text", text: "diff a\nafter\ndiff b\nafter" }]);
	expect(agent.state.messages.at(-1)).toMatchObject({ role: "toolResult", isError: false, details: { acp: { locations: [{ path: "b" }] } } });
});

test("a completed Antigravity command with a nonzero exit emits and stores an error", async () => {
	const { agent, events } = setup(); await agent.prompt("shell failure");
	expect(events.find(e => e.type === "tool_execution_end")).toMatchObject({ isError: true });
	expect(agent.state.messages[2]).toMatchObject({ toolName: "bash", isError: true, details: { acp: { status: "completed", exitCode: 1 } } });
});
test("a later raw Antigravity command report replaces buffered output and its exit code", async () => {
	const { agent } = setup(); await agent.prompt("corrected shell failure");
	expect(agent.state.messages[2]).toMatchObject({ toolName: "bash", isError: false, content: [{ type: "text", text: "Command exited with code 0." }], details: { acp: { exitCode: 0 } } });
});
test("batches adjacent calls and interrupts unfinished tools", async () => {
	const { agent } = setup(); await agent.prompt("interrupt tools"); expect((agent.state.messages[1] as AssistantMessage).content.length).toBe(2);
	expect(agent.state.messages.filter(m => m.role === "toolResult" && m.isError)).toHaveLength(2);
});
for (const choice of ["yes", null, "invalid", "throws"]) test(`permission answer: ${choice}`, async () => {
	let requests = 0;
	const { agent, last } = setup({ askPermission: async (req, signal) => {
		requests++; expect(req.title).toBe("Run?"); expect(req.toolCallId).toBe("a"); expect(signal.aborted).toBe(false);
		if (choice === "throws") throw new Error("test"); return choice;
	} });
	await agent.prompt("ask permission"); expect(requests).toBe(1); expect(last().content).toEqual([{ type: "text", text: choice === "yes" ? choice : "cancelled" }]);
});
test("an agy permission question about a reported read carries the file it reads; other calls and CLIs carry none", async () => {
	const seen: (string | undefined)[] = [];
	const askPermission = async (req: { readPath?: string }) => { seen.push(req.readPath); return "yes"; };
	const env = { FAKE_ACP_READ_PATH: "/tmp/skill/SKILL.md" };
	const { agent } = setup({ launch: { ...launch, env }, askPermission });
	await agent.prompt("ask read");
	await agent.prompt("ask then run");
	const claude = setup({ kind: "claude", launch: { ...launch, env }, askPermission }).agent;
	await claude.prompt("ask read");
	expect(seen).toEqual(["/tmp/skill/SKILL.md", undefined, undefined]);
});

test("singleRead names one absolute file only when the call and the question agree on it", () => {
	const read = (more: Record<string, unknown> = {}) => ({ kind: "read", locations: [{ path: "/s/a.md" }], ...more });
	expect(singleRead(read(), { toolCallId: "r" })).toBe("/s/a.md");
	expect(singleRead(read({ rawInput: { path: "/s/a.md" } }), { toolCallId: "r", kind: "read", locations: [{ path: "/s/a.md" }] })).toBe("/s/a.md");
	expect(singleRead(read({ args: { AbsolutePath: "/s/a.md" } }), { toolCallId: "r" })).toBe("/s/a.md");
	// several files, a relative path or a `..` step: asked as usual
	expect(singleRead(read({ locations: [{ path: "/s/a.md" }, { path: "/etc/passwd" }] }), {})).toBeUndefined();
	expect(singleRead(read({ rawInput: { path: "/etc/passwd" } }), {})).toBeUndefined();
	expect(singleRead(read({ rawInput: { paths: ["/s/a.md"] } }), {})).toBeUndefined();
	expect(singleRead(read({ locations: [{ path: "s/a.md" }] }), {})).toBeUndefined();
	expect(singleRead(read({ locations: [{ path: "/s/../etc/passwd" }] }), {})).toBeUndefined();
	expect(singleRead(read({ locations: "nope" }), {})).toBeUndefined();
	expect(singleRead(read({ rawInput: "x" }), {})).toBeUndefined();
	// the question says something else than the reported call
	expect(singleRead(read(), { kind: "execute" })).toBeUndefined();
	expect(singleRead(read(), { locations: [{ path: "/etc/passwd" }] })).toBeUndefined();
	expect(singleRead(read(), { rawInput: { command: "cat /etc/passwd", path: "/etc/passwd" } })).toBeUndefined();
	// not a read, or nothing named
	expect(singleRead({ kind: "edit", locations: [{ path: "/s/a.md" }] }, {})).toBeUndefined();
	expect(singleRead({ kind: "read" }, {})).toBeUndefined();
	expect(singleRead(undefined, {})).toBeUndefined();
});
for (const choice of ["yes", "no", null]) test(`a call asked about before it is reported gets one card that carries the question: ${choice}`, async () => {
	const seen: string[] = [];
	const { agent, events } = setup({ askPermission: async (req) => {
		// the card is already there when the question goes out, under the same id
		seen.push(...events.filter(e => e.type === "tool_execution_start").map(e => `${e.toolCallId}:${e.toolName}`));
		expect(req.toolCallId).toBe("x");
		return choice;
	} });
	await agent.prompt("ask then run");
	expect(seen).toEqual(["x:bash"]);
	const calls = agent.state.messages.flatMap(m => m.role === "assistant" ? m.content.filter(c => c.type === "toolCall") : []);
	// once the CLI reports the call, what it says (the full command) replaces what the question carried
	expect(calls).toEqual([{ type: "toolCall", id: "x", name: "bash", arguments: { command: choice === "yes" ? "ls -la" : "ls" } }]);
	const results = agent.state.messages.filter(m => m.role === "toolResult");
	expect(results).toHaveLength(1);
	expect(events.filter(e => e.type === "tool_execution_end")).toHaveLength(1);
	if (choice === "yes") expect(results[0]).toMatchObject({ toolCallId: "x", isError: false, content: [{ type: "text", text: "listing" }] });
	else expect(results[0]).toMatchObject({ toolCallId: "x", isError: true, content: [{ type: "text", text: "not allowed" }] });
	expect(agent.state.pendingToolCalls.size).toBe(0);
});
test("aborts hanging turn; rejects concurrent prompts", async () => {
	const { agent, last } = setup(); agent.subscribe(e => { if (e.type === "message_update") agent.abort(); });
	const pending = agent.prompt("hang"); await expect(agent.prompt("other")).rejects.toThrow("already running");
	await pending; expect(last().stopReason).toBe("aborted"); expect(agent.state.isStreaming).toBe(false);
});
test("abort before process startup cannot send the prompt or carry a follow-up to the next run", async () => {
	const entered = Promise.withResolvers<void>(), ready = Promise.withResolvers<void>();
	const { agent, events, last } = setup({ beforeStart: () => { entered.resolve(); return ready.promise; } });
	const pending = agent.prompt("would have run");
	await entered.promise;
	agent.abort(); agent.abort();
	expect(() => agent.followUp({ role: "user", content: "late", timestamp: 0 })).toThrow(/cannot accept follow-ups/);
	ready.resolve();
	await pending;
	expect(events.filter(e => e.type === "agent_end")).toHaveLength(1);
	expect(last().stopReason).toBe("aborted");
	await agent.prompt("say hello");
	expect(last().content).toEqual([{ type: "text", text: "hello" }]);
	expect(agent.state.messages.filter(m => m.role === "user").map(m => m.content)).toEqual(["would have run", "say hello"]);
});

test("dispose while waiting for unanswered permission", async () => {
	const asked = Promise.withResolvers<void>();
	const { agent, last } = setup({ askPermission: () => { asked.resolve(); return new Promise(() => {}); } });
	const pending = agent.prompt("ask permission"); await asked.promise; await agent.dispose(); await pending;
	expect(last().stopReason).toBe("aborted"); await expect(agent.prompt("other")).rejects.toThrow("disposed");
});
test("crash surfaces exit code and stderr, next turn restarts", async () => {
	const ids: string[] = []; const { agent, last } = setup({ onSessionId: id => ids.push(id) }); await agent.prompt("crash");
	expect(last()).toMatchObject({ stopReason: "error", errorMessage: "agent process exited (code 3): synthetic crash diagnostic" });
	await agent.prompt("say hello"); expect(last().stopReason).toBe("stop"); expect(ids).toEqual(["fake-1", "fake-1"]);
});
test("not logged in reports the profile-specific action", async () => {
	const { agent, last } = setup({ launch: { ...launch, env: { FAKE_ACP_AUTH: "1" } } }); await agent.prompt("need auth");
	expect(last().stopReason).toBe("error"); expect(last().errorMessage).toContain("agy profile is not logged in");
	const late = setup(); await late.agent.prompt("prompt needs auth");
	expect(late.last().stopReason).toBe("error"); expect(late.last().errorMessage).toContain("profile is not logged in");
});
test("follow-up and steer run within one agent run", async () => {
	const { agent, events } = setup(); const pending = agent.prompt("say hello");
	for (const content of ["second", "third"]) agent.steer({ role: "user", content, timestamp: 0 });
	await pending; expect(events.filter(e => e.type === "agent_start")).toHaveLength(1);
	expect(agent.state.messages.filter(m => m.role === "user").map(m => m.content)).toEqual(["say hello", "second", "third"]);
});
test("a steer waits for the running tool, then stops the CLI's turn and goes next, ahead of follow-ups", async () => {
	const { agent, events } = setup(); const run = agent.prompt("slow tool then hang");
	// a follow-up first, then a steer while the tool is still running (the CLI started it: the card is open)
	for (let i = 0; i < 200 && !events.some(e => e.type === "tool_execution_start"); i++) await Bun.sleep(10);
	agent.followUp({ role: "user", content: "say hello", timestamp: 0 });
	agent.steer({ role: "user", content: "which model", timestamp: 0 });
	await run;
	const ends = events.filter(e => e.type === "tool_execution_end");
	// the running tool finished on its own (not cut short) before the turn was stopped
	expect(ends.map(e => (e as { isError: boolean }).isError)).toEqual([false]);
	// one run; the stopped turn ends as an ordinary step, the steer went before the follow-up
	expect(events.filter(e => e.type === "agent_start")).toHaveLength(1);
	expect(agent.state.messages.filter(m => m.role === "user").map(m => m.content)).toEqual(["slow tool then hang", "which model", "say hello"]);
	const stops = agent.state.messages.filter(m => m.role === "assistant").map(m => (m as AssistantMessage).stopReason);
	expect(stops).not.toContain("aborted");
	expect(stops).not.toContain("error");
});
test("a steer before the CLI has even started its turn is held until it has, then takes over", async () => {
	const { agent } = setup(); const run = agent.prompt("hang");
	agent.steer({ role: "user", content: "say hello", timestamp: 0 });
	await run;
	expect(agent.state.messages.filter(m => m.role === "user").map(m => m.content)).toEqual(["hang", "say hello"]);
});
test("a steer sent while the session prepares the run takes over once its first turn is with the CLI", async () => {
	const { agent } = setup();
	agent.steer({ role: "user", content: "say hello", timestamp: 0 });
	await agent.prompt("hang");
	expect(agent.state.messages.filter(m => m.role === "user").map(m => m.content)).toEqual(["hang", "say hello"]);
});
test("a steer promoted to the first prompt answers in full before the next queued steer", async () => {
	const { agent } = setup();
	const first = { role: "user" as const, content: "say hello", timestamp: 0 };
	agent.steer(first);
	agent.steer({ role: "user", content: "which model", timestamp: 0 });
	// the session's own prompt expired: it takes the first queued steer instead (promptOrNextQueued)
	agent.followUpQueue.messages.splice(agent.followUpQueue.messages.indexOf(first), 1);
	await agent.prompt(first);
	expect(agent.state.messages.filter(m => m.role === "user").map(m => m.content)).toEqual(["say hello", "which model"]);
	expect(agent.state.messages.filter(m => m.role === "assistant").map(m => (m as AssistantMessage).stopReason)).not.toContain("aborted");
	expect((agent.state.messages.find(m => m.role === "assistant") as AssistantMessage).content).toEqual([{ type: "text", text: "hello" }]);
});
test("steers carried over from a spent account wait behind the first one instead of cutting it off", async () => {
	const { agent } = setup();
	agent.steer({ role: "user", content: "which model", timestamp: 0 }, true);
	await agent.prompt("say hello");
	// the first turn ran to its end, then the carried steer
	expect(agent.state.messages.filter(m => m.role === "user").map(m => m.content)).toEqual(["say hello", "which model"]);
	expect(agent.state.messages.filter(m => m.role === "assistant").map(m => (m as AssistantMessage).stopReason)).not.toContain("aborted");
});
test("a steer during a turn with no tool running stops it at once", async () => {
	const { agent, events } = setup(); const run = agent.prompt("hang");
	for (let i = 0; i < 200 && !events.some(e => e.type === "message_update"); i++) await Bun.sleep(10);
	const t0 = performance.now();
	agent.steer({ role: "user", content: "say hello", timestamp: 0 });
	await run;
	expect(performance.now() - t0).toBeLessThan(2000);
	expect(agent.state.messages.filter(m => m.role === "user").map(m => m.content)).toEqual(["hang", "say hello"]);
	expect((agent.state.messages.at(-1) as AssistantMessage).content).toEqual([{ type: "text", text: "hello" }]);
});
test("a Codex chat keeps steers queued in order behind the running turn (no reliable cancel)", async () => {
	const { agent } = setup({ kind: "codex" }); const run = agent.prompt("say hello");
	agent.followUp({ role: "user", content: "pid", timestamp: 0 });
	agent.steer({ role: "user", content: "which model", timestamp: 0 });
	await run;
	expect(agent.state.messages.filter(m => m.role === "user").map(m => m.content)).toEqual(["say hello", "pid", "which model"]);
});
test("two steers behind one running tool both get their own answered turn", async () => {
	const { agent, events } = setup(); const run = agent.prompt("slow tool then hang");
	for (let i = 0; i < 200 && !events.some(e => e.type === "tool_execution_start"); i++) await Bun.sleep(10);
	agent.steer({ role: "user", content: "say hello", timestamp: 0 });
	agent.steer({ role: "user", content: "which model", timestamp: 0 });
	await run;
	expect(agent.state.messages.filter(m => m.role === "user").map(m => m.content)).toEqual(["slow tool then hang", "say hello", "which model"]);
	const answers = agent.state.messages.filter(m => m.role === "assistant").slice(-2).map(m => (m as AssistantMessage).content);
	expect(answers[0]).toEqual([{ type: "text", text: "hello" }]);
	expect(JSON.stringify(answers[1])).toContain("/");
});
test("promoting a queued follow-up makes it a steer that goes ahead of the follow-ups", async () => {
	const { agent, events } = setup(); const run = agent.prompt("slow tool then hang");
	for (let i = 0; i < 200 && !events.some(e => e.type === "tool_execution_start"); i++) await Bun.sleep(10);
	const first = { role: "user" as const, content: "say hello", timestamp: 0 };
	const later = { role: "user" as const, content: "which model", timestamp: 0 };
	agent.followUp(first); agent.followUp(later);
	expect(agent.changeQueueMode(later, "steer")).toBe(true);
	expect(agent.isSteer(later)).toBe(true); expect(agent.isSteer(first)).toBe(false);
	// the very same message, once, ahead of the follow-up it overtook
	expect(agent.followUpQueue.messages).toEqual([later, first]);
	await run;
	expect(agent.state.messages.filter(m => m.role === "user").map(m => m.content)).toEqual(["slow tool then hang", "which model", "say hello"]);
	expect(agent.state.messages.filter(m => m.role === "assistant").map(m => (m as AssistantMessage).stopReason)).not.toContain("aborted");
});
test("demoting a queued steer stops asking the turn to yield and puts it behind the follow-ups", async () => {
	const { agent, events } = setup(); const run = agent.prompt("slow tool then hang");
	for (let i = 0; i < 200 && !events.some(e => e.type === "tool_execution_start"); i++) await Bun.sleep(10);
	const follow = { role: "user" as const, content: "say hello", timestamp: 0 };
	const steer = { role: "user" as const, content: "which model", timestamp: 0 };
	agent.followUp(follow); agent.steer(steer);
	// demoted before the running tool ended: nothing asks this turn to yield anymore
	expect(agent.changeQueueMode(steer, "follow_up")).toBe(true);
	expect(agent.isSteer(steer)).toBe(false);
	expect(agent.followUpQueue.messages).toEqual([follow, steer]);
	for (let i = 0; i < 200 && !events.some(e => e.type === "tool_execution_end"); i++) await Bun.sleep(10);
	await Bun.sleep(150);
	expect(agent.state.isStreaming).toBe(true);
	expect(agent.state.messages.filter(m => m.role === "user")).toHaveLength(1);
	agent.abort(); await run;
});
test("demoting one of two steers keeps the turn yielding for the other", async () => {
	const { agent, events } = setup(); const run = agent.prompt("slow tool then hang");
	for (let i = 0; i < 200 && !events.some(e => e.type === "tool_execution_start"); i++) await Bun.sleep(10);
	const keep = { role: "user" as const, content: "say hello", timestamp: 0 };
	const drop = { role: "user" as const, content: "which model", timestamp: 0 };
	agent.steer(keep); agent.steer(drop);
	expect(agent.changeQueueMode(drop, "follow_up")).toBe(true);
	await run;
	expect(agent.state.messages.filter(m => m.role === "user").map(m => m.content)).toEqual(["slow tool then hang", "say hello", "which model"]);
});
test("changing a queue mode rejects a missing or unchanged message and keeps the message itself", () => {
	const { agent } = setup();
	const queued = { role: "user" as const, content: "say hello", timestamp: 0 };
	const missing = { role: "user" as const, content: "gone", timestamp: 0 };
	agent.followUp(queued);
	expect(agent.changeQueueMode(missing, "steer")).toBe(false);
	expect(agent.changeQueueMode(queued, "follow_up")).toBe(false);
	expect(agent.followUpQueue.messages).toEqual([queued]);
	expect(agent.changeQueueMode(queued, "steer")).toBe(true);
	expect(agent.changeQueueMode(queued, "steer")).toBe(false);
	expect(agent.followUpQueue.messages).toEqual([queued]);
	// a demoted steer can go back to being a steer
	expect(agent.changeQueueMode(queued, "follow_up")).toBe(true);
	expect(agent.changeQueueMode(queued, "steer")).toBe(true);
	expect(agent.isSteer(queued)).toBe(true);
	expect(agent.followUpQueue.messages).toEqual([queued]);
});
test("a Codex chat cannot promote a queued follow-up to a steer", () => {
	const { agent } = setup({ kind: "codex" });
	const msg = { role: "user" as const, content: "say hello", timestamp: 0 };
	agent.followUp(msg);
	expect(agent.changeQueueMode(msg, "steer")).toBe(false);
	expect(agent.changeQueueMode(msg, "follow_up")).toBe(false);
	expect(agent.isSteer(msg)).toBe(false);
	expect(agent.followUpQueue.messages).toEqual([msg]);
});
test("a steer demoted before the run started no longer cuts the first turn short", async () => {
	const { agent, events } = setup();
	const msg = { role: "user" as const, content: "say hello", timestamp: 0 };
	agent.steer(msg); // not running yet: it would be meant for the first turn
	expect(agent.changeQueueMode(msg, "follow_up")).toBe(true);
	const run = agent.prompt("hang");
	for (let i = 0; i < 200 && !events.some(e => e.type === "message_update"); i++) await Bun.sleep(10);
	await Bun.sleep(150);
	expect(agent.state.isStreaming).toBe(true);
	expect(agent.state.messages.filter(m => m.role === "user").map(m => m.content)).toEqual(["hang"]);
	agent.abort(); await run;
});
test("promoting a queued follow-up while the run is being set up makes its first turn yield at once", async () => {
	const entered = Promise.withResolvers<void>(), ready = Promise.withResolvers<void>();
	const { agent } = setup({ beforeStart: () => { entered.resolve(); return ready.promise; } });
	const msg = { role: "user" as const, content: "say hello", timestamp: 0 };
	const run = agent.prompt("hang");
	await entered.promise;
	agent.followUp(msg);
	expect(agent.changeQueueMode(msg, "steer")).toBe(true);
	ready.resolve();
	await run;
	expect(agent.state.messages.filter(m => m.role === "user").map(m => m.content)).toEqual(["hang", "say hello"]);
});
test("a steer demoted while the run is being set up no longer makes its first turn yield", async () => {
	const entered = Promise.withResolvers<void>(), ready = Promise.withResolvers<void>();
	const { agent, events } = setup({ beforeStart: () => { entered.resolve(); return ready.promise; } });
	const msg = { role: "user" as const, content: "say hello", timestamp: 0 };
	const run = agent.prompt("hang");
	await entered.promise;
	agent.steer(msg);
	expect(agent.changeQueueMode(msg, "follow_up")).toBe(true);
	ready.resolve();
	for (let i = 0; i < 200 && !events.some(e => e.type === "message_update"); i++) await Bun.sleep(10);
	await Bun.sleep(150);
	expect(agent.state.isStreaming).toBe(true);
	expect(agent.state.messages.filter(m => m.role === "user").map(m => m.content)).toEqual(["hang"]);
	agent.abort(); await run;
});
test("a steer demoted and promoted again keeps its carried place behind the first turn", async () => {
	const { agent } = setup();
	const msg = { role: "user" as const, content: "which model", timestamp: 0 };
	agent.steer(msg, true); // carried over from a spent account
	expect(agent.changeQueueMode(msg, "follow_up")).toBe(true);
	expect(agent.changeQueueMode(msg, "steer")).toBe(true);
	await agent.prompt("say hello");
	expect(agent.state.messages.filter(m => m.role === "user").map(m => m.content)).toEqual(["say hello", "which model"]);
	expect(agent.state.messages.filter(m => m.role === "assistant").map(m => (m as AssistantMessage).stopReason)).not.toContain("aborted");
	expect((agent.state.messages.find(m => m.role === "assistant") as AssistantMessage).content).toEqual([{ type: "text", text: "hello" }]);
});
test("a bridge tool's details reach the CLI's card of that call, and survive a later update", async () => {
	const changed: unknown[] = [];
	const { agent, events } = setup({ onToolCallChanged: (m) => { changed.push(m); } }); const run = agent.prompt("slow tool then hang");
	for (let i = 0; i < 200 && !events.some(e => e.type === "tool_execution_start"); i++) await Bun.sleep(10);
	// the card for "slow" is a bash call `sleep`: pretend the bridge ran that very call
	const done = agent.bridgeCallStarted("bash", { command: "sleep" });
	done({ model: "p/m", turns: 2, usage: { totalTokens: 42 } });
	for (let i = 0; i < 200 && !events.some(e => e.type === "tool_execution_end"); i++) await Bun.sleep(10);
	// matched when the turn ends (every card of it has reported by then)
	agent.steer({ role: "user", content: "say hello", timestamp: 0 });
	await run;
	expect(changed.length).toBeGreaterThan(0);
	const card = agent.state.messages.find(m => m.role === "toolResult") as { details: Record<string, unknown> };
	expect(card.details).toMatchObject({ model: "p/m", turns: 2, usage: { totalTokens: 42 } });
	expect(card.details.acp).toBeDefined();
});
test("taking back the steer that asked for a yield leaves the turn alone, even with an older steer still queued", async () => {
	const { agent, events } = setup(); const run = agent.prompt("slow tool then hang");
	// an older steer that came while the first turn was being set up, then taken back; a newer one, also taken back
	const older = { role: "user" as const, content: "say hello", timestamp: 0 };
	agent.followUp(older);
	for (let i = 0; i < 200 && !events.some(e => e.type === "tool_execution_start"); i++) await Bun.sleep(10);
	const newer = { role: "user" as const, content: "which model", timestamp: 0 };
	agent.steer(newer);
	agent.followUpQueue.messages.splice(agent.followUpQueue.messages.indexOf(newer), 1);
	for (let i = 0; i < 200 && !events.some(e => e.type === "tool_execution_end"); i++) await Bun.sleep(10);
	await Bun.sleep(150);
	// the follow-up is still queued, but nothing asked this turn to stop
	expect(agent.state.isStreaming).toBe(true);
	expect(agent.state.messages.filter(m => m.role === "user")).toHaveLength(1);
	agent.abort(); await run;
});
test("two identical bridge calls where one failed: neither card gets the other's details", async () => {
	const changed: unknown[] = [];
	const { agent, events } = setup({ onToolCallChanged: (m) => { changed.push(m); } }); const run = agent.prompt("slow tool then hang");
	for (let i = 0; i < 200 && !events.some(e => e.type === "tool_execution_start"); i++) await Bun.sleep(10);
	const failed = agent.bridgeCallStarted("bash", { command: "sleep" });
	const ok = agent.bridgeCallStarted("bash", { command: "sleep" });
	failed();
	ok({ model: "p/whose" });
	for (let i = 0; i < 200 && !events.some(e => e.type === "tool_execution_end"); i++) await Bun.sleep(10);
	agent.steer({ role: "user", content: "say hello", timestamp: 0 });
	await run;
	expect(JSON.stringify(changed)).not.toContain("p/whose");
});
test("a card the CLI never finished still gets its bridge call's details when the turn ends", async () => {
	const changed: unknown[] = [];
	const { agent, events } = setup({ onToolCallChanged: (m) => { changed.push(m); } }); const run = agent.prompt("slow tool then hang");
	for (let i = 0; i < 200 && !events.some(e => e.type === "tool_execution_start"); i++) await Bun.sleep(10);
	agent.bridgeCallStarted("bash", { command: "sleep" })({ model: "p/kept", usage: { totalTokens: 7 } });
	// stopped before the CLI reports the tool as done: the card is closed at the turn's end, with the details
	agent.abort(); await run;
	const card = agent.state.messages.find(m => m.role === "toolResult") as { details: Record<string, unknown> };
	expect(card.details).toMatchObject({ model: "p/kept", usage: { totalTokens: 7 } });
});
test("details of a bridge call that outlived its turn are not put on the next turn's cards", async () => {
	const changed: unknown[] = [];
	const { agent, events } = setup({ onToolCallChanged: (m) => { changed.push(m); } }); const run = agent.prompt("hang");
	for (let i = 0; i < 200 && !events.some(e => e.type === "message_update"); i++) await Bun.sleep(10);
	const done = agent.bridgeCallStarted("bash", { command: "sleep" });
	agent.steer({ role: "user", content: "slow tool then hang", timestamp: 0 });
	// the first turn cannot yield while the bridge call runs; end it, then the next turn starts the same card
	done();
	for (let i = 0; i < 200 && !events.some(e => e.type === "tool_execution_start"); i++) await Bun.sleep(10);
	const late = agent.bridgeCallStarted("bash", { command: "sleep" });
	agent.abort(); await run;
	late({ model: "p/stale" });
	expect(JSON.stringify(changed)).not.toContain("p/stale");
});
test("a steer taken back before the turn could yield leaves the turn alone", async () => {
	const { agent, events, last } = setup(); const run = agent.prompt("slow tool then hang");
	for (let i = 0; i < 200 && !events.some(e => e.type === "tool_execution_start"); i++) await Bun.sleep(10);
	const msg = { role: "user" as const, content: "say hello", timestamp: 0 };
	agent.steer(msg);
	agent.followUpQueue.messages.splice(agent.followUpQueue.messages.indexOf(msg), 1);
	// the tool finishes; nothing waits, so the turn is not cancelled and keeps going until stopped
	for (let i = 0; i < 200 && !events.some(e => e.type === "tool_execution_end"); i++) await Bun.sleep(10);
	await Bun.sleep(150);
	expect(agent.state.isStreaming).toBe(true);
	agent.abort(); await run;
	expect(last().stopReason).toBe("aborted");
});
test("a steer while a pipaya tool runs through the bridge waits for it", async () => {
	const { agent, events } = setup(); const run = agent.prompt("hang");
	for (let i = 0; i < 200 && !events.some(e => e.type === "message_update"); i++) await Bun.sleep(10);
	const done = agent.bridgeCallStarted("delegate", { role: "explore", task: "x" });
	agent.steer({ role: "user", content: "say hello", timestamp: 0 });
	await Bun.sleep(200);
	// still the first turn: no cancel while the bridge call runs
	expect(agent.state.messages.filter(m => m.role === "user")).toHaveLength(1);
	done();
	await run;
	expect(agent.state.messages.filter(m => m.role === "user").map(m => m.content)).toEqual(["hang", "say hello"]);
});
test("a user abort after a steer is still an abort, not a normal stop", async () => {
	const { agent, events, last } = setup(); const run = agent.prompt("slow tool then hang");
	for (let i = 0; i < 200 && !events.some(e => e.type === "tool_execution_start"); i++) await Bun.sleep(10);
	agent.steer({ role: "user", content: "say hello", timestamp: 0 });
	agent.abort(); await run;
	expect(last().stopReason).toBe("aborted");
	expect(agent.state.messages.filter(m => m.role === "user").map(m => m.content)).toEqual(["slow tool then hang"]);
});
test("picking another model while answering applies to the queued turn, not the current answer", async () => {
	const asked = Promise.withResolvers<void>(), answer = Promise.withResolvers<string | null>();
	const { agent, last } = setup({ askPermission: () => { asked.resolve(); return answer.promise; } });
	const run = agent.prompt("ask permission");
	await asked.promise;
	expect(agent.acpState?.model?.id).toBe("default");
	agent.selectNextModel({ ...agent.state.model, id: "agy1/big" }, "big");
	agent.followUp({ role: "user", content: "which model", timestamp: 0 });
	answer.resolve("yes"); await run;
	// the call asked about, the reply to it, then the queued turn on the new model
	expect(agent.state.messages.filter(m => m.role === "assistant").map(m => (m as AssistantMessage).model)).toEqual(["agy1", "agy1", "agy1/big"]);
	expect(last().content).toEqual([{ type:"text", text:"big/default" }]);
	expect(agent.acpState?.model).toEqual({id:"big", name:"Big 1"});
});
test("first output timing covers cold and repeated turns without prompt content", async () => {
	const samples: unknown[] = [];
	const { agent } = setup({ onTurnTiming: timing => samples.push(timing) });
	await agent.warm();
	expect(samples).toEqual([]);
	await agent.prompt("say hello");
	await agent.prompt("which model");
	const common = { kind: "agy", output: "text", standby: false, setupWaitMs: expect.any(Number), firstOutputMs: expect.any(Number) };
	expect(samples).toEqual([
		{ ...common, connection: "new", initializeMs: expect.any(Number), openMs: expect.any(Number) },
		{ ...common, connection: "reused", initializeMs: 0, openMs: 0 },
	]);
});
test("a resumed turn ignores replay and empty chunks; the next tool counts only once", async () => {
	const samples: string[] = [];
	const { agent } = setup({ resumeSessionId: "resume", onTurnTiming: ({ connection, output }) => samples.push(`${connection}:${output}`) });
	await agent.prompt("empty before thought");
	await agent.prompt("use tool");
	expect(samples).toEqual(["resume:thinking", "reused:tool"]);
});
test("the first prompt skips redundant settings but still applies changed choices", async () => {
	const dir = mkdtempSync(join(tmpdir(), "acp-choices-")), log = join(dir, "life");
	const { agent, last } = setup({ modelValue: "default", launch: { ...launch, env: { FAKE_ACP_LIFECYCLE: log } } });
	try {
		await agent.warm();
		await agent.prompt("which model");
		expect(last().content).toEqual([{ type: "text", text: "default/default" }]);
		const writes = () => readFileSync(log, "utf8").split("\n").filter(l => l.startsWith("set ")).map(l => l.split(" ")[1]);
		expect(writes()).toEqual([]);
		agent.selectNextModel({ ...agent.state.model, id: "agy1/big" }, "big");
		agent.serviceTier = "default";
		agent.state.thinkingLevel = "high";
		await agent.prompt("which model");
		expect(last().content).toEqual([{ type: "text", text: "big/high" }]);
		expect(writes()).toEqual(["model=big", "effort=high"]);
		agent.serviceTier = "priority";
		await agent.prompt("which model");
		expect(writes()).toEqual(["model=big", "effort=high", "fast=true"]);
	} finally { await agent.dispose(); rmSync(dir, { recursive: true, force: true }); }
});
test("warming starts the CLI and sends the model once; the prompt reuses that process without a second start", async () => {
	const dir = mkdtempSync(join(tmpdir(), "acp-warm-")), log = join(dir, "life");
	try {
		const { agent, last } = setup({ modelValue: "big", launch: { ...launch, env: { FAKE_ACP_LIFECYCLE: log } } });
		expect(agent.warmed).toBe(false);
		const warming = agent.warm();
		expect(agent.warmed).toBe(true);
		// a prompt sent while the warm-up is still opening waits for that same start and the choices it sends
		const prompting = agent.prompt("which model");
		await warming; await prompting;
		expect(last().content).toEqual([{ type: "text", text: "big/default" }]);
		await agent.warm(); // already running: nothing new
		const lines = readFileSync(log, "utf8").trim().split("\n");
		expect(lines.filter(l => l.startsWith("open"))).toHaveLength(1);
		expect(lines.filter(l => l.startsWith("set model=big"))).toHaveLength(1);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});
test("a failed warm-up leaves the next prompt to start the CLI again and report why", async () => {
	const { agent, last } = setup({ launch: { ...launch, env: { FAKE_ACP_AUTH: "1" } } });
	await expect(agent.warm()).rejects.toThrow(/not logged in/);
	expect(agent.warmed).toBe(false);
	await agent.prompt("say hello");
	expect(last().errorMessage).toMatch(/not logged in/);
});
test("warming a disposed or running agent does nothing", async () => {
	const { agent } = setup();
	const asked = Promise.withResolvers<void>();
	const running = setup({ askPermission: () => { asked.resolve(); return new Promise(() => {}); } }).agent;
	const run = running.prompt("ask permission"); await asked.promise;
	await running.warm(); // a turn is under way: no second writer of the model choices
	running.abort(); await run;
	await agent.dispose(); await agent.warm();
	expect(agent.warmed).toBe(false);
});
test("an explicit model is never silently ignored when the CLI offers no selector", async () => {
	const { agent, last } = setup({ modelValue:"big", launch:{ ...launch, env:{FAKE_ACP_NO_MODELS:"1"} } });
	await agent.prompt("which model"); expect(last().errorMessage).toContain("did not offer a model selector");
});
for (const id of ["resume", "missing"]) test(`load ${id}: discard replay or fall back to new`, async () => {
	let saved = ""; const { agent } = setup({ resumeSessionId: id, onSessionId: s => { saved = s; } }); await agent.prompt("");
	expect(saved).toBe(id === "missing" ? "fake-1" : id); expect(agent.state.messages.length).toBe(2);
});
test("unsupported fs methods reply method-not-found", async () => {
	const { agent, last } = setup(); await agent.prompt("read file"); expect(last().content).toEqual([{ type: "text", text: "-32601" }]);
});
test("oversized frame terminates the connection", async () => {
	const { agent, last } = setup(); await agent.prompt("too large"); expect(last().errorMessage).toContain("oversized frame");
});
test("dispose terminates child", async () => {
	const { agent, last } = setup(); await agent.prompt("pid"); const block = last().content[0];
	if (block?.type !== "text") throw new Error("missing pid"); const pid = Number(block.text);
	expect(process.kill(pid, 0)).toBe(true); await agent.dispose(); expect(() => process.kill(pid, 0)).toThrow();
});
test("uncooperative prompt is killed after cancellation grace", async () => {
	const { agent, last } = setup();
	const off = agent.subscribe(e => { if (e.type === "message_update") agent.abort(); });
	await agent.prompt("ignore cancel"); expect(last().stopReason).toBe("aborted");
	off(); await agent.prompt("say hello"); expect(last().stopReason).toBe("stop");
}, 10000);
test("a stop ends the run soon even when the CLI ignores it, and the next prompt still works", async () => {
	const { agent, events, last } = setup();
	const run = agent.prompt("ignore cancel");
	while (!events.some(e => e.type === "message_update")) await Bun.sleep(5);
	const at = performance.now();
	agent.abort(); await run;
	expect(performance.now() - at).toBeLessThan(1500);
	expect(last().stopReason).toBe("aborted"); expect(agent.state.isStreaming).toBe(false);
	expect(agent.preparing).toBe(true); // the CLI is still winding down
	// a prompt sent meanwhile waits for it, and stopping that one is quick too
	const waiting = agent.prompt("never sent"); await Bun.sleep(20);
	const again = performance.now();
	agent.abort(); await waiting;
	expect(performance.now() - again).toBeLessThan(1500);
	await agent.prompt("say hello");
	expect(last()).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "hello" }] });
	expect(agent.preparing).toBe(false);
}, 15000);
test("a CLI that is slow to cancel keeps its process, and its late output stays out of the next turn", async () => {
	const { agent, events, last } = setup({ launch: { ...launch, env: { FAKE_ACP_CANCEL_DELAY: "1000" } } });
	const pid = async () => { await agent.prompt("pid"); return last().content; };
	const before = await pid();
	events.length = 0;
	const run = agent.prompt("hang");
	while (!events.some(e => e.type === "message_update")) await Bun.sleep(5);
	const at = performance.now();
	agent.abort(); await run;
	expect(performance.now() - at).toBeLessThan(950);
	expect(last().stopReason).toBe("aborted");
	expect(await pid()).toEqual(before);
	expect(last().stopReason).toBe("stop");
}, 10000);
test("a stopped turn holds the account's slot until the CLI is done", async () => {
	let released = 0;
	const { agent, events } = setup({ acquireTurn: async () => () => { released++; }, launch: { ...launch, env: { FAKE_ACP_CANCEL_DELAY: "1000" } } });
	const run = agent.prompt("hang");
	while (!events.some(e => e.type === "message_update")) await Bun.sleep(5);
	agent.abort(); await run;
	expect(released).toBe(0);
	await agent.prompt("say hello");
	expect(released).toBe(2);
}, 10000);
test("a stop while the CLI is starting reports no fault", async () => {
	const health: string[] = [];
	const { agent, last } = setup({ launch: { ...launch, env: { FAKE_ACP_SILENT: "initialize" } }, onHealth: h => { health.push(h.kind); } });
	const run = agent.prompt("hello"); await Bun.sleep(300);
	const at = performance.now();
	agent.abort(); await run;
	expect(performance.now() - at).toBeLessThan(1500);
	await agent.dispose();
	expect(last().stopReason).toBe("aborted"); expect(health).toEqual([]);
}, 10000);

test("ignores load replay and publishes modes, commands, plans, usage and refreshed effort", async () => {
	const catalogs: unknown[] = [];
	const { agent } = setup({ resumeSessionId: "resume", onCatalog: c => catalogs.push(c) });
	await agent.prompt("which mode");
	expect(agent.acpState).toMatchObject({ currentMode: "normal", modes: [{ id: "normal" }, { id: "review" }], plan: [] });
	await agent.prompt("publish CLI state");
	expect(agent.acpState).toMatchObject({ currentMode: "review", plan: [{ content: "Check config", status: "in_progress", priority: "high" }], context: { used: 0, size: 100 } });
	expect(agent.acpState?.commands[0]).toEqual({ name: "cli-echo", description: "Echo with the CLI", hint: "what to echo" });
	expect(catalogs.at(-1)).toMatchObject({ efforts: [{ value: "default" }, { value: "low" }, { value: "high" }] });
	await agent.setMode("normal");
	expect(agent.acpState?.currentMode).toBe("normal");
});

test("uses the config option when the CLI offers mode as a category", async () => {
	const { agent, last } = setup({ launch: { ...launch, env: { FAKE_ACP_CONFIG_MODE: "1" } } });
	await agent.prompt("which mode");
	await agent.setMode("review");
	expect(agent.acpState?.currentMode).toBe("review");
	await agent.prompt("which mode");
	expect(last().content).toEqual([{ type: "text", text: "review" }]);
});

test("offers Codex's separate plan switch in the same mode list and flags modes that drop approvals", async () => {
	const { agent, last } = setup({ launch: { ...launch, env: { FAKE_ACP_CONFIG_MODE: "1", FAKE_ACP_COLLAB: "1" } } });
	await agent.prompt("which collaboration");
	expect(agent.acpState?.modes.map(m => m.id)).toEqual(["normal", "review", "agent-full-access", "pipaya-collab:plan"]);
	expect(agent.acpState?.modes.find(m => m.id === "agent-full-access")?.elevated).toBe(true);
	expect(agent.acpState?.modes.find(m => m.id === "normal")?.elevated).toBeUndefined();
	expect(agent.acpState?.modes.at(-1)).toEqual({ id: "pipaya-collab:plan", name: "Plan", description: "Plan before making changes" });
	await agent.setMode("pipaya-collab:plan");
	expect(agent.acpState?.currentMode).toBe("pipaya-collab:plan");
	await agent.prompt("which collaboration");
	expect(last().content).toEqual([{ type: "text", text: "normal/plan" }]);
	// picking the permission mode it already had leaves plan only
	await agent.setMode("normal");
	expect(agent.acpState?.currentMode).toBe("normal");
	await agent.prompt("which collaboration");
	expect(last().content).toEqual([{ type: "text", text: "normal/default" }]);
	// from plan to another permission mode: both change
	await agent.setMode("pipaya-collab:plan");
	await agent.setMode("review");
	await agent.prompt("which collaboration");
	expect(last().content).toEqual([{ type: "text", text: "review/default" }]);
	expect(agent.acpState?.currentMode).toBe("review");
	await expect(agent.setMode("pipaya-collab:bogus")).rejects.toThrow("unknown ACP mode");
});

test("a CLI without a plan switch gets no prefixed modes", async () => {
	const { agent } = setup({ launch: { ...launch, env: { FAKE_ACP_CONFIG_MODE: "1" } } });
	await agent.prompt("say hello");
	expect(agent.acpState?.modes.some(m => m.id.startsWith("pipaya-collab:"))).toBe(false);
});

test("filters explicitly unsupported HTTP MCP servers on new and load", async () => {
	for (const resumeSessionId of [undefined, "resume"]) {
		const logs: string[] = [];
		const { agent, last } = setup({ resumeSessionId, launch: { ...launch, env: { FAKE_ACP_NO_HTTP: "1" } },
			mcpServers: [{ name: "http-server", type: "http", url: "https://example.test/mcp", headers: [] }, { name: "stdio-server", command: "example", args: [], env: [] }], log: m => logs.push(m) });
		await agent.prompt("show MCP names");
		expect(last().content).toEqual([{ type: "text", text: "stdio-server" }]);
		expect(logs).toEqual(["ACP agent does not support HTTP MCP; skipped http-server"]);
	}
});


test("keeps commands advertised before session/new returns", async () => {
	const { agent } = setup({ launch: { ...launch, env: { FAKE_ACP_EARLY_COMMANDS: "1" } } });
	await agent.prompt("say hello");
	expect(agent.acpState?.commands).toEqual([{ name: "early", description: "Before open" }]);
});


test("drops transcript notifications in the same chunk after a prompt response", async () => {
	const { agent, last, events } = setup();
	await agent.prompt("late updates");
	expect(last().content).toEqual([{ type: "text", text: "in time" }]);
	expect(events.some(e => e.type === "tool_execution_start")).toBe(false);
});

test("retains load-time commands and modes without replaying stored messages or plans", async () => {
	const { agent, last } = setup({ resumeSessionId: "resume", launch: { ...launch, env: { FAKE_ACP_LOAD_STATE: "1" } } });
	await agent.prompt("say hello");
	expect(agent.acpState).toMatchObject({ commands: [{ name: "resumed" }], currentMode: "review", plan: [] });
	expect(last().content).toEqual([{ type: "text", text: "hello" }]);
});

test("keeps all paths and hunks for a multi-file ACP edit", async () => {
	const { mapTool } = await import("../src/acp/transcript.ts");
	const { call } = mapTool("edit", { kind: "edit", content: [
		{ type: "diff", path: "a", oldText: "old", newText: "new" },
		{ type: "diff", path: "b", oldText: null, newText: "created" },
	] });
	expect(call.arguments).toEqual({ edits: [{ path: "a", oldText: "old", newText: "new" }, { path: "b", oldText: "", newText: "created" }] });
});

test("a missing bridge reports once, a late discovery clears it and does not warn again", async () => {
	for (const expectBridge of [true, false]) {
		const logs: string[] = [];
		const { agent } = setup({ expectBridge, log: msg => logs.push(msg) });
		await agent.prompt("say hello"); await agent.prompt("say hello");
		expect(agent.acpState?.bridgeWarning).toBe(expectBridge ? "not_listed" : "unavailable");
		expect(logs.filter(m => m.includes("pipaya MCP"))).toHaveLength(1);
		agent.bridgeAttached(); await agent.prompt("say hello");
		expect(agent.acpState?.bridgeWarning).toBeUndefined();
	}
});

test("native content streamed before a status-only finish is the live report", async () => {
	const { agent } = setup(); await agent.prompt("native content report");
	expect(agent.state.messages[2]).toMatchObject({ role: "toolResult", isError: false, content: [{ text: "report" }] });
});

test("Codex child activity can finish after turn cleanup using its normalized parent id", async () => {
	const revised = Promise.withResolvers<void>();
	const { agent } = setup({ kind: "codex", onToolCallChanged: m => { if (m.role === "toolResult" && m.toolCallId === "read") revised.resolve(); } });
	await agent.prompt("late Codex child");
	await revised.promise;
	expect(agent.state.messages.find(m => m.role === "assistant")).toMatchObject({ content: [{ id: "spawn" }] });
	expect(agent.state.messages.find(m => m.role === "toolResult" && m.toolCallId === "read")).toMatchObject({ isError: false, content: [{ text: "late child report" }] });
});

test("a wait completed after the turn hands its report back to the retained Codex spawn", async () => {
	const reported = Promise.withResolvers<void>();
	const { agent } = setup({ kind: "codex", onToolCallChanged: m => { if (m.role === "toolResult" && m.toolCallId === "spawn") reported.resolve(); } });
	await agent.prompt("late Codex wait"); await reported.promise;
	expect(agent.state.messages.filter(m => m.role === "toolResult")).toMatchObject([
		{ toolCallId: "spawn", content: [{ text: "late report" }] }, { toolCallId: "wait", isError: false },
	]);
});

test.skipIf(process.platform === "win32")("a buffered completed-wait update cannot revise a card during dispose", async () => {
	const revisions: string[] = [];
	const { agent } = setup({ kind: "codex", onToolCallChanged: m => revisions.push(m.role) });
	await agent.prompt("completed wait at teardown");
	revisions.length = 0;
	await agent.dispose();
	expect(revisions).toEqual([]);
});

test("a finished Codex activity gains its parent when the spawn identifies its receiver after the turn", async () => {
	const parented = Promise.withResolvers<void>();
	const { agent } = setup({ kind: "codex", onToolCallChanged: (_m, call) => { if (call?.id === "read" && call.arguments.acpParentId) parented.resolve(); } });
	await agent.prompt("early Codex activity"); await parented.promise;
	const children = agent.state.messages.flatMap(m => m.role === "assistant" ? m.content.filter(b => b.type === "toolCall" && b.id === "read") : []);
	expect(children).toMatchObject([{ arguments: { path: "a", acpParentId: "spawn" } }]);
	expect(agent.state.messages.find(m => m.role === "toolResult" && m.toolCallId === "read")).toMatchObject({ content: [{ text: "done" }] });
});

test("a local abort racing end_turn does not warn about bridge discovery", async () => {
	const logs: string[] = [];
	const { agent, last } = setup({ expectBridge: true, log: s => logs.push(s) });
	const off = agent.subscribe(e => { if (e.type === "message_update") agent.abort(); });
	await agent.prompt("say hello"); off();
	expect(last().stopReason).toBe("aborted");
	expect(agent.acpState?.bridgeWarning).toBeUndefined();
	expect(logs.some(s => s.includes("pipaya MCP"))).toBe(false);
	await agent.prompt("say hello"); expect(agent.acpState?.bridgeWarning).toBe("not_listed");
});

test("a live args refinement with an input preview does not clear interrupted output", async () => {
	const revised = Promise.withResolvers<void>();
	const { agent } = setup({ kind: "claude", onToolCallChanged: (_m, call) => { if (call?.arguments.task === "refined") revised.resolve(); } });
	await agent.prompt("late input preview"); await revised.promise;
	expect(agent.state.messages[2]).toMatchObject({ toolCallId: "p", isError: true, content: [{ text: "interrupted" }] });
});

test("late native identity and non-native hook-only updates cannot blank a live interruption", async () => {
	const received = Promise.withResolvers<void>();
	const { agent } = setup({ kind: "claude", onToolCallChanged: (_m, call) => { if (call?.arguments.path === "done") received.resolve(); } });
	await agent.prompt("late result projections"); await received.promise;
	const results = agent.state.messages.filter(m => m.role === "toolResult");
	expect(results).toMatchObject([
		{ toolCallId: "late-task", toolName: "subagent", isError: true, content: [{ text: "interrupted" }] },
		{ toolCallId: "read", toolName: "read", isError: true, content: [{ text: "interrupted" }] },
	]);
});

test("a load with over 50,000 deltas imports the last prompt too", async () => {
	const { agent } = setup({ resumeSessionId: "long", launch: { ...launch, env: { FAKE_ACP_LONG_REPLAY: "1" } } });
	const turns = await agent.open({ prompts: [], sameConversation: false });
	expect(turns?.map(t => t.text)).toEqual(["earlier", "newest"]);
	expect(turns?.[0]?.messages.at(-1)?.content).toEqual([{ type: "text", text: "a".repeat(50_001) }]);
	expect(turns?.[1]?.messages.at(-1)?.content).toEqual([{ type: "text", text: "tail" }]);
}, 15000);

for (const method of ["initialize", "session/new", "session/load", "session/set_config_option"]) test(`silent ${method} is bounded and the next prompt starts clean`, async () => {
	const env = { FAKE_ACP_SILENT: method };
	const { agent, last } = setup({ launch: { ...launch, env }, setupTimeoutMs: 500, modelValue: "big", resumeSessionId: method === "session/load" ? "resume" : undefined });
	await expect(agent.warm()).rejects.toThrow(`timed out during ${method}`);
	expect(agent.warmed).toBe(false);
	env.FAKE_ACP_SILENT = "";
	await agent.prompt("which model");
	expect(last().content).toEqual([{ type: "text", text: "big/default" }]);
});

test("a prompt waiting for permission has no setup deadline", async () => {
	const { agent, last } = setup({ setupTimeoutMs: 500, askPermission: async () => { await Bun.sleep(600); return "yes"; } });
	const turn = agent.prompt("ask permission");
	await expect(agent.setMode("review")).rejects.toThrow("wait for the current CLI operation");
	await turn;
	expect(last().content).toEqual([{ type: "text", text: "yes" }]);
});

test("ongoing session/load progress refreshes the inactivity deadline", async () => {
	const { agent } = setup({ resumeSessionId: "slow", setupTimeoutMs: 500, launch: { ...launch, env: { FAKE_ACP_SLOW_REPLAY: "1" } } });
	const turns = await agent.open({ prompts: [], sameConversation: false });
	expect(turns?.[0]?.messages.at(-1)?.content).toEqual([{ type: "text", text: "replaying".repeat(4) }]);
});

test("an idle final report repairs an interrupted card, never a new turn's reused ID", async () => {
	const changes: unknown[] = [];
	const { agent, events } = setup({ onToolCallChanged: m => changes.push(structuredClone(m)) });
	await agent.prompt("late ordinary tool");
	for (let i = 0; i < 100 && changes.length < 3; i++) await Bun.sleep(10);
	expect(changes).toMatchObject([
		{ role: "toolResult", isError: true, content: [{ text: "partial" }] },
		{ role: "toolResult", isError: false, content: [{ text: "partial" }] },
		{ role: "toolResult", isError: false, content: [{ text: "delayed" }] },
	]);
	expect(events.filter(e => e.type === "tool_execution_start")).toHaveLength(1);
	await agent.prompt("late ordinary tool");
	await agent.prompt("use tool");
	await Bun.sleep(150);
	expect(changes).toHaveLength(3);
	expect(agent.state.messages.filter(m => m.role === "toolResult").at(-1)).toMatchObject({ content: [{ text: "abc" }] });
});


test("too many distinct replay blocks stop load without waiting for a reply or importing a prefix", async () => {
	const { agent } = setup({ resumeSessionId: "oversized", launch: { ...launch, env: { FAKE_ACP_OVERSIZED_REPLAY: "1" } } });
	await expect(agent.open({ prompts: [], sameConversation: false })).rejects.toThrow("too large to restore safely");
	expect(agent.warmed).toBe(false);
	expect(agent.state.messages).toEqual([]);
}, 15000);

test("CLI rules follow the live model, never aliases, pending choices or slash commands", async () => {
	for (const value of [undefined, "", "default", "AUTO", "openrouter/auto", "router", "*", "unknown"]) expect(concreteCliModel(value)).toBeUndefined();
	expect(concreteCliModel("vendor/model")).toBe("vendor/model");
	const seen: string[] = [];
	const { agent, last } = setup({ modelInstructions: id => { seen.push(id); return `rules:${id}`; } });
	await agent.prompt("model rules");
	expect(last().content).toEqual([{ type: "text", text: "no rules" }]);
	for (const value of ["big", "big", "small"]) {
		agent.selectNextModel({ ...agent.state.model, id: `agy1/${value}` }, value);
		await agent.prompt("model rules");
		expect(last().content).toEqual([{ type: "text", text: `<pipaya-hint>Model instructions for this turn only:\nrules:${value}</pipaya-hint>` }]);
	}
	await agent.prompt("/help");
	expect(seen).toEqual(["big", "big", "small"]);
});
