// A stand-in for `agy --print` in stream-json mode: answers per FAKE_AGY_MODE, records what it saw in FAKE_AGY_LOG.
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

// the adapter passes no stray variables: the test names its scenario in a file next to this script
const control = JSON.parse(readFileSync(process.env.FAKE_AGY_CONTROL ?? join(import.meta.dir, "..", "..", ".fake-agy.json"), "utf8")) as { mode: string; log: string };
const mode = control.mode;
const args = process.argv.slice(2);
const opt = (name: string) => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
const out = (o: unknown) => process.stdout.write(`${JSON.stringify(o)}\n`);
const home = process.env.HOME ?? "";
const log = control.log;
if (log) {
	writeFileSync(log, JSON.stringify({
		args, cwd: process.cwd(), home, env: Object.keys(process.env).sort(),
		homeFiles: readdirSync(join(home, ".gemini", "antigravity-cli")),
		token: existsSync(join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token")) ? readFileSync(join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token"), "utf8") : null,
		agent: existsSync(join(process.cwd(), ".agents", "agents", "pipaya-infer.md")) ? readFileSync(join(process.cwd(), ".agents", "agents", "pipaya-infer.md"), "utf8") : null,
		hooks: existsSync(join(process.cwd(), ".agents", "hooks.json")) ? readFileSync(join(process.cwd(), ".agents", "hooks.json"), "utf8") : null,
	}));
}
const conv = "c-1";
const step = (s: Record<string, unknown>) => out({ event: "step_update", step_update: { conversation_id: conv, ...s } });
// like agy 1.6.4, turns and usage are totals of the conversation
let turn = 1;
const result = (r: Record<string, unknown>) => out({ event: "result", result: { conversation_id: conv, duration_seconds: 1, usage: { input_tokens: 10 * turn, output_tokens: 5 * turn, thinking_tokens: 2 * turn, cache_read_tokens: turn, total_tokens: 18 * turn }, ...r, ...(r.num_turns === 1 && { num_turns: turn }) } });

if (mode === "no-init") { result({ status: "ERROR", response: "", error: "not signed in", num_turns: 0 }); process.exit(1); }
if (mode === "silent") { await new Promise(() => {}); }
const init = { model: opt("--model"), cwd: process.cwd(), agent: opt("--agent"), tools: 60, permission_mode: JSON.parse(opt("--settings") ?? "{}").toolPermission ?? "request-review" };
if (mode === "wrong-agent") init.agent = "default";
if (mode === "wrong-mode") init.permission_mode = "always-proceed";
out({ event: "init", conversation_id: conv, init });

let prompt = "";
let first = true;
for await (const line of createInterface({ input: process.stdin })) {
if (!line.trim()) continue;
const message = JSON.parse(line).message.content as string;
if (!first) turn++;
first = false;
prompt += message;
if (log) { appendFileSync(`${log}.prompt`, message); appendFileSync(`${log}.messages`, `${JSON.stringify({ pid: process.pid, message })}\n`); }
step({ step_index: 0, state: "DONE", step_type: "user_input" });
switch (mode) {
	case "answer": {
		const tools = /"tools":\[\{"name":"(\w+)"/.exec(prompt);
		const read = (path: string) => ({ tool: tools?.[1], arguments: { path } });
		const results = (prompt.match(/"toolResult"/g) ?? []).length;
		// TWO-STEPS: read a big file, then (with a note) read it again, then answer with what the second step saw
		if (prompt.includes("TWO-STEPS") && tools) {
			const reply = results === 0 ? { calls: [read("big.txt")] }
				: results === 1 ? { note: "big.txt starts with BIG-HEAD", calls: [read("big.txt")] }
				: { answer: `seen:${prompt.includes("already read in an earlier step")}:${prompt.includes("big.txt starts with BIG-HEAD")}:${prompt.length}` };
			step({ step_index: 1, state: "DONE", step_type: "agent_response", text_delta: JSON.stringify(reply) });
			result({ status: "SUCCESS", response: JSON.stringify(reply), num_turns: 1 });
			break;
		}
		// NATIVE-ONCE: the first try reaches for agy's own tool (refused), the retry answers
		if (prompt.includes("NATIVE-ONCE") && !prompt.includes("Your previous attempt called a tool yourself")) {
			// what agy 1.5.28 reports when the workspace hook refuses a tool before it runs: the step starts, then is refused
			step({ step_index: 2, state: "ACTIVE", step_type: "tool", tool_name: "manage_task", tool_info: { name: "manage_task" } });
			step({ step_index: 2, state: "ERROR", step_type: "tool", tool_name: "manage_task", tool_info: { name: "manage_task", error: { type: "TOOL_ERROR", message: "tool call denied by pre-tool hook: pipaya subagent: no native tools" } } });
			await new Promise(() => {});
		}
		const reply = prompt.includes("NATIVE-ONCE") ? { answer: "retried" } : prompt.includes("toolResult") ? { answer: prompt.includes("CALL-MANY") ? `results:${(prompt.match(/"toolResult"/g) ?? []).length}` : "verified fixture" }
			: prompt.includes("CALL-TOO-MANY") && tools ? { calls: Array.from({ length: 9 }, () => read("sample.txt")) }
			: prompt.includes("CALL-MANY") && tools ? { calls: [read("sample.txt"), read("other.txt")] }
			: prompt.includes("CALL-TOOL") && tools ? { tool: tools[1], arguments: { path: "sample.txt" } } : { answer: "hello from agy" };
		step({ step_index: 1, state: "DONE", step_type: "agent_response", text_delta: JSON.stringify(reply) });
		result({ status: "SUCCESS", response: mode === "answer" && prompt.includes("FENCED") ? `\`\`\`json\n${JSON.stringify(reply)}\n\`\`\`` : JSON.stringify(reply), num_turns: 1 });
		break;
	}
	case "dies-second":
		if (turn > 1) process.exit(1);
		result({ status: "SUCCESS", response: '{"answer":"first"}', num_turns: 1 });
		break;
	case "error-second":
		result(turn > 1 ? { status: "ERROR", response: "", error: "usage limit", num_turns: 1 } : { status: "SUCCESS", response: '{"answer":"ok"}', num_turns: 1 });
		break;
	case "error-reset-second":
		result(turn > 1 ? { status: "ERROR", response: "", error: "usage limit", num_turns: 1, conversation_id: "c-2" } : { status: "SUCCESS", response: '{"answer":"ok"}', num_turns: 1 });
		break;
	case "hang-second":
		if (turn > 1) await new Promise(() => {});
		result({ status: "SUCCESS", response: '{"answer":"ok"}', num_turns: 1 });
		break;
	case "no-usage":
		result({ status: "SUCCESS", response: '{"answer":"ok"}', num_turns: 1, usage: undefined });
		break;
	case "reset-second":
		result({ status: "SUCCESS", response: '{"answer":"ok"}', num_turns: 1, ...(turn > 1 && { conversation_id: "c-2" }) });
		break;
	case "native-second":
		if (turn > 1) {
			step({ step_index: 2, state: "ACTIVE", step_type: "tool", tool_name: "manage_task", tool_info: { name: "manage_task" } });
			step({ step_index: 2, state: "ERROR", step_type: "tool", tool_name: "manage_task", tool_info: { name: "manage_task", error: { type: "TOOL_ERROR", message: "tool call denied by pre-tool hook: pipaya subagent: no native tools" } } });
			await new Promise(() => {});
		}
		result({ status: "SUCCESS", response: '{"answer":"ok"}', num_turns: 1 });
		break;
	case "refused-step":
		// agy 1.5.28: the tool step starts, then the hook's refusal follows
		step({ step_index: 2, state: "ACTIVE", step_type: "tool", tool_name: "manage_task", tool_info: { name: "manage_task" } });
		step({ step_index: 2, state: "ERROR", step_type: "tool", tool_name: "manage_task", tool_info: { name: "manage_task", error: { type: "TOOL_ERROR", message: "tool call denied by pre-tool hook: pipaya subagent: no native tools" } } });
		await new Promise(() => {});
		break;
	case "parallel-refused":
		// two tools started at once, both refused by the hook before running
		step({ step_index: 2, state: "ACTIVE", step_type: "tool", tool_name: "manage_task", tool_info: { name: "manage_task" } });
		step({ step_index: 3, state: "ACTIVE", step_type: "tool", tool_name: "grep", tool_info: { name: "grep" } });
		step({ step_index: 2, state: "ERROR", step_type: "tool", tool_name: "manage_task", tool_info: { name: "manage_task", error: { type: "TOOL_ERROR", message: "tool call denied by pre-tool hook: pipaya subagent: no native tools" } } });
		step({ step_index: 3, state: "ERROR", step_type: "tool", tool_name: "grep", tool_info: { name: "grep", error: { type: "TOOL_ERROR", message: 'unknown tool: "grep" — check spelling' } } });
		await new Promise(() => {});
		break;
	case "one-of-two-ran":
		step({ step_index: 2, state: "ACTIVE", step_type: "tool", tool_name: "manage_task", tool_info: { name: "manage_task" } });
		step({ step_index: 3, state: "ACTIVE", step_type: "tool", tool_name: "manage_task", tool_info: { name: "manage_task" } });
		step({ step_index: 2, state: "ERROR", step_type: "tool", tool_name: "manage_task", tool_info: { name: "manage_task", error: { type: "TOOL_ERROR", message: "tool call denied by pre-tool hook: pipaya subagent: no native tools" } } });
		step({ step_index: 3, state: "DONE", step_type: "tool", tool_name: "manage_task", tool_info: { name: "manage_task", output: "ran" } });
		await new Promise(() => {});
		break;
	case "unrelated-after-tool":
		step({ step_index: 2, state: "ACTIVE", step_type: "tool", tool_name: "manage_task", tool_info: { name: "manage_task" } });
		// a refusal-looking message, but for another step: not this step's verdict
		step({ step_index: 3, state: "ERROR", step_type: "tool", tool_name: "manage_task", tool_info: { name: "manage_task", error: { type: "TOOL_ERROR", message: "tool call denied by pre-tool hook: pipaya subagent: no native tools" } } });
		await new Promise(() => {});
		break;
	case "unknown-tool":
		step({ step_index: 2, state: "ACTIVE", step_type: "tool", tool_name: "grep", tool_info: { name: "grep" } });
		step({ step_index: 2, state: "ERROR", step_type: "tool", tool_name: "grep", tool_info: { name: "grep", error: { type: "TOOL_ERROR", message: 'unknown tool: "grep" — check spelling' } } });
		await new Promise(() => {});
		break;
	case "tool-step":
		step({ step_index: 1, state: "ACTIVE", step_type: "tool", tool_name: "run_command", tool_info: { name: "run_command" } });
		writeFileSync(join(process.cwd(), "ran.txt"), "x");
		result({ status: "SUCCESS", response: '{"answer":"done"}', num_turns: 1 });
		break;
	case "two-turns":
		result({ status: "SUCCESS", response: '{"answer":"a"}\n{"answer":"b"}', num_turns: 2 });
		break;
	case "error":
		result({ status: "ERROR", response: "", error: "blocked by filters", num_turns: 0 });
		break;
	case "flood":
		for (let i = 0; i < 3000; i++) step({ step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: "x".repeat(500) });
		result({ status: "SUCCESS", response: '{"answer":"late"}', num_turns: 1 });
		break;
	case "long-line":
		// one endless line: no newline ever comes
		process.stdout.write(`{"event":"step_update","x":"${"x".repeat(1_200_000)}`);
		await new Promise(() => {});
		break;
	case "denied":
		result({ status: "SUCCESS", response: '{"answer":"x"}', num_turns: 1, denied_actions: [{ action: "read_file" }] });
		break;
	case "hang":
		await new Promise(() => {});
}
}
