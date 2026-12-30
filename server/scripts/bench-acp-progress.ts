/** Offline: run `bun scripts/bench-acp-progress.ts [KiB] [updates] [samples]` in server/ on both revisions. */
import { ACP_AGENT_KINDS } from "../src/shared/cli-kinds.ts";
import { AcpAgent } from "../src/acp/agent.ts";
import { createReplay } from "../src/acp/transcript.ts";
import { strictEqual } from "node:assert";

const kb = Number(process.argv[2] ?? 256), count = Number(process.argv[3] ?? 100), samples = Number(process.argv[4] ?? 7);
if (![kb, count, samples].every(n => Number.isSafeInteger(n) && n > 0)) throw Error("expected positive integers");
const bytes = kb * 1024;
const line = "const result = calculate(input);\n";
const text = line.repeat(Math.ceil(bytes / line.length)).slice(0, bytes);
const initial = { sessionUpdate: "tool_call", toolCallId: "write", kind: "edit", title: "Write", status: "pending", content: [{ type: "diff", path: "example.ts", oldText: "", newText: text }] };
const progress = Array.from({ length: count }, (_, i) => ({ sessionUpdate: "tool_call_update", toolCallId: "write", status: "in_progress", rawOutput: `processed ${i} blocks` }));
const final = { ...progress[0]!, status: "completed", rawOutput: "done" };
const median = (values: number[]) => {
	values.sort((a, b) => a - b);
	const mid = values.length >> 1;
	return values.length % 2 ? values[mid]! : (values[mid - 1]! + values[mid]!) / 2;
};
for (const kind of ACP_AGENT_KINDS) {
	const provider = `acp-${kind}`;
	const timings: number[][] = [];
	for (let i = -1; i < samples; i++) {
		const agent = new AcpAgent({ sessionId: "bench", cwd: process.cwd(), kind, launch: { command: "unused", args: [], env: {} },
			model: { api: "acp", provider, id: "mock", name: "mock", baseUrl: "", reasoning: false, input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, maxTokens: 1000, contextWindow: 2000 },
			messages: [], mcpServers: [], askPermission: async () => null });
		// Deliver the same decoded notifications as the RPC transport, without launching a CLI or writing a database.
		let updates = 0;
		agent["controller"] = new AbortController();
		agent.subscribe(e => { if (e.type === "tool_execution_update") updates++; });
		const a = performance.now();
		agent["addCall"](initial);
		const b = performance.now();
		for (const u of progress) agent["toolUpdate"](u);
		const c = performance.now();
		agent["toolUpdate"](final);
		const d = performance.now();
		strictEqual(updates, count + 2);
		const replay = createReplay({ provider, model: "mock" });
		const e = performance.now();
		replay.push({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "write" } });
		replay.push(initial);
		const f = performance.now();
		for (const u of progress) replay.push(u);
		const g = performance.now();
		replay.push(final);
		const messages = replay.finish()[0]!.messages;
		const h = performance.now();
		strictEqual(replay.retainedBytes, 5 + Buffer.byteLength(JSON.stringify({ ...initial, ...final })));
		for (const m of [messages, agent.state.messages]) {
			const call = m.find(x => x.role === "assistant");
			const result = m.find(x => x.role === "toolResult");
			strictEqual(call?.role === "assistant" && call.content[0]?.type === "toolCall" && call.content[0].arguments.newText === text, true);
			strictEqual(result?.role === "toolResult" && result.content[0]?.type === "text" && result.content[0].text === `diff example.ts\n${text.slice(0, 4000)}`, true);
		}
		await agent.dispose();
		if (i >= 0) timings.push([c - b, d - a, g - f, h - e]);
	}
	const ms = Object.fromEntries(["liveProgress", "liveTotal", "replayProgress", "replayTotal"].map((name, k) => [name, median(timings.map(row => row[k]!))]));
	console.log(JSON.stringify({ kind, kb, count, samples, ms }));
}
