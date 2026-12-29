#!/usr/bin/env bun
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { CONTINUATION_PROMPT } from "../../src/goals.ts";

// Restricted model-only subprocess: proposals are interpreted (not executed) by pipaya.
if (process.argv.includes("--print")) {
	const args = process.argv;
	if (!["--safe-mode", "--restricted", "--strict-mcp-config", "--no-session-persistence"].every(k => args.includes(k)) || args[args.indexOf("--tools") + 1] !== "" || args[args.indexOf("--max-turns")+1] !== "1" || process.env.PIPAYA_ACP_BRIDGE_LEASE) process.exit(1);
	const { transcript } = JSON.parse(await Bun.stdin.text());
	const text = JSON.stringify(transcript);
	if (text.includes("report-role-rules")) {
		const prompt = transcript[0].content;
		console.log(JSON.stringify({ result: JSON.stringify({ answer: ["Be brief.", "CLAUDE-RULE", "global rules", "providers:"].filter(s => prompt.includes(s)).join("|") }) }));
		process.exit(0);
	}
	if (text.includes("orphan-test")) {
		const { writeFileSync } = await import("node:fs");
		const orphan = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 60000)"], {stdout:"inherit", stderr:"ignore", stdin:"ignore"});
		writeFileSync(`${process.env.CLAUDE_CONFIG_DIR}/orphan.pid`, String(orphan.pid));
		process.exit(0);
	}
	const reply = text.includes("forbidden-proposal") ? { tool: "bash", arguments: {} } : !text.includes('"role":"toolResult"') ? { tool: "read", arguments: { path: "sample.txt" } } : { answer: text.includes("worker-test-sentinel") ? "verified fixture" : "fixture missing" };
	console.log(JSON.stringify({ result: JSON.stringify(reply), usage: { input_tokens: 8, output_tokens: 4 } }));
	process.exit(0);
}
// `--cli -p --input-format stream-json`: the Claude CLI's SDK mode, as the usage read drives it (`get_usage`).
if (process.argv.includes("--cli") && process.argv.includes("stream-json")) {
	const { existsSync } = await import("node:fs");
	const signedIn = existsSync(`${process.env.CLAUDE_CONFIG_DIR}/.fake-login`);
	for await (const line of createInterface({ input: process.stdin })) {
		const m = JSON.parse(line);
		const reply = (response: object) => console.log(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response } }));
		if (m.request?.subtype === "initialize") reply({ commands: [] });
		if (m.request?.subtype === "get_usage") reply(signedIn
			? { subscription_type: "max", rate_limits_available: true, rate_limits: { five_hour: { utilization: 25, resets_at: "2099-01-01T00:00:00Z" }, seven_day: { utilization: 90, resets_at: null } } }
			: { subscription_type: null, rate_limits_available: false, rate_limits: null });
	}
	process.exit(0);
}
// `--cli auth login|status`: the Claude adapter's own login, as the real one behaves (a link, then a pasted code).
if (process.argv.includes("--cli")) {
	const { existsSync, writeFileSync } = await import("node:fs");
	const file = `${process.env.CLAUDE_CONFIG_DIR}/.fake-login`;
	if (process.argv.includes("status")) process.exit(existsSync(file) ? 0 : 1);
	console.log("Opening browser to sign in…\nIf the browser didn't open, visit:\nhttps://example.com/oauth/authorize?state=fake\nPaste code here if prompted > ");
	for await (const line of createInterface({ input: process.stdin })) {
		if (line.trim() === "good-code") { writeFileSync(file, "ok"); console.log("Login successful."); process.exit(0); }
		console.log("Couldn't log in: That code wasn't accepted."); process.exit(1);
	}
	process.exit(1);
}
const send = (msg: object) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
let sessionId = "fake-1", hanging: number | undefined, runAfterAsk = false;
// what a real CLI offers when a session opens (category model / thought_level), and what was asked for since
const config: Record<string, string | boolean> = { model: "default", effort: "default", mode: "normal", collaboration_mode: "default", fast: false };
const modeList = [{ id: "normal", name: "Normal" }, { id: "review", name: "Review", description: "Review only" },
	...(process.env.FAKE_ACP_COLLAB ? [{ id: "agent-full-access", name: "Full access" }] : [])];
const modes = () => ({ availableModes: modeList, currentModeId: config.mode });
let reducedEfforts = false;
const configOptions = () => process.env.FAKE_ACP_NO_MODELS ? [] : [
	...(process.env.FAKE_ACP_CONFIG_MODE ? [{ id: "mode", name: "Mode", category: "mode", type: "select", currentValue: config.mode,
		options: [{ group: "main", options: modeList.map(m => ({ ...m, value: m.id })) }] }] : []),
	// Codex keeps plan apart from its permission modes
	...(process.env.FAKE_ACP_COLLAB ? [{ id: "collaboration_mode", name: "Collaboration mode", category: "collaboration_mode", type: "select", currentValue: config.collaboration_mode,
		options: [{ value: "default", name: "Default" }, { value: "plan", name: "Plan", description: "Plan before making changes" }] }] : []),
	{ id: "model", name: "Model", category: "model", type: "select", currentValue: config.model, options: [
		{ value: "default", name: "Default (recommended)" }, { value: "big", name: "Big 1", description: "the large one" }, { value: "small", name: "Small 1" },
	] },
	// like the official adapters, efforts and fast mode belong to the selected model: "small" has no effort option
	// (FAKE_ACP_SMALL_EFFORT keeps one for older tests), only "big" has the fast switch
	...(config.model === "small" && !process.env.FAKE_ACP_SMALL_EFFORT ? [] : [{ id: "effort", name: "Effort", category: "thought_level", type: "select", currentValue: config.effort, options: [
		{ value: "default", name: "Default" }, { value: "low", name: "Low" }, { value: "high", name: "High" }, ...(reducedEfforts ? [] : [{ value: "max", name: "Max" }]),
	] }]),
	...(config.model === "big" ? [{ id: "fast", name: "Fast mode", category: "speed", type: "boolean", currentValue: config.fast }] : []),
];
let openedCwd: string | undefined;
let openedBy: "new" | "load" | undefined;
let pipaya: { name: string; command: string; args: string[]; env: { name: string; value: string }[] } | undefined;
let serverNames: string[] = [];
const update = (sessionUpdate: string, fields: object) => send({ method: "session/update", params: { sessionId, update: { sessionUpdate, ...fields } } });
const spawnInput = { senderThreadId: "root", receiverThreadIds: ["child"], prompt: "inspect" };
const waitReport = (message: string) => update("tool_call_update", { toolCallId: "wait", status: "completed",
	rawInput: { ...spawnInput, agentsStates: { child: { status: "completed", message } } } });
const text = (text: string, kind = "agent_message_chunk") => update(kind, { content: { type: "text", text } });
if (process.env.FAKE_ACP_LIFECYCLE) {
	const { appendFileSync } = await import("node:fs");
	const log = (s: string) => appendFileSync(process.env.FAKE_ACP_LIFECYCLE!, `${s} ${process.pid}\n`);
	log("open");
	process.on("SIGTERM", async () => {
		await Bun.sleep(300);
		log("close");
		process.exit(0);
	});
}
const done = (id: number, stopReason = "end_turn") => send({ id, result: { stopReason } });
for await (const line of createInterface({ input: process.stdin })) {
	const { id, method, params, result, error } = JSON.parse(line);
	if (method && method === process.env.FAKE_ACP_SILENT) continue;
	if (!method && hanging !== undefined) {
		// like Antigravity: the call is reported only once it was allowed, then runs
		if (runAfterAsk && result?.outcome?.optionId === "yes") {
			update("tool_call", { toolCallId: "x", kind: "execute", title: "ls", rawInput: { command: "ls -la" } });
			update("tool_call_update", { toolCallId: "x", status: "completed", content: [{ type: "content", content: { type: "text", text: "listing" } }] });
		}
		runAfterAsk = false;
		text(error ? String(error.code) : result.outcome.optionId ?? result.outcome.outcome);
		done(hanging); hanging = undefined; continue;
	}
	switch (method) {
		case "initialize": send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, ...(process.env.FAKE_ACP_LIST ? { sessionCapabilities: { list: {} } } : {}), ...(process.env.FAKE_ACP_NO_HTTP ? { mcpCapabilities: { http: false } } : {}) } } }); break;
		case "session/list":
			if (process.env.FAKE_ACP_LIST === "ok") send({ id, result: { sessions: [], nextCursor: "next" } });
			else if (process.env.FAKE_ACP_LIST !== "pending") send({ id, error: { code: -32601, message: "Unsupported" } });
			break;
		case "session/new":
			openedBy = "new"; openedCwd = params.cwd;
			serverNames = params.mcpServers?.map((s: { name: string }) => s.name) ?? [];
			pipaya = params.mcpServers?.find((server: { name: string }) => ["pipaya", "pipaya_session"].includes(server.name) || /^pipaya_[0-9a-f]{32}$/.test(server.name));
			if (process.env.FAKE_ACP_EARLY_COMMANDS) update("available_commands_update", { availableCommands: [{ name: "early", description: "Before open" }] });
			if (process.env.FAKE_ACP_AUTH === "401") { send({ id, error: { code: -32603, message: "Internal error: unauthorized" } }); break; }
			send(process.env.FAKE_ACP_AUTH ? { id, error: { code: -32000, message: "Authentication required" } } : { id, result: { sessionId, configOptions: configOptions(), modes: modes() } }); break;
		case "session/set_mode":
			if (process.env.FAKE_ACP_CONFIG_MODE) { send({ id, error: { code: -32601, message: "Unsupported" } }); break; }
			config.mode = params.modeId;
			update("current_mode_update", { currentModeId: config.mode });
			send({ id, result: {} }); break;
		case "session/close": send({ id, result: {} }); break;
		case "session/set_config_option": {
			const opt = configOptions().find((o) => o.id === params.configId) as { type: string; options?: any[] } | undefined;
			const ok = opt && (opt.type === "boolean" ? typeof params.value === "boolean" : opt.options!.some((o) => "value" in o ? o.value === params.value : o.options.some((x: any) => x.value === params.value)));
			if (!ok) { send({ id, error: { code: -32602, message: "Invalid params" } }); break; }
			config[params.configId] = params.value;
			// a model without the chosen effort falls back to its default, as the adapters do
			if (params.configId === "model") { if (params.value === "small") config.effort = "default"; if (params.value !== "big") config.fast = false; }
			if (process.env.FAKE_ACP_LIFECYCLE) (await import("node:fs")).appendFileSync(process.env.FAKE_ACP_LIFECYCLE, `set ${params.configId}=${params.value} ${process.pid}\n`);
			send({ id, result: { configOptions: configOptions() } }); break;
		}
		case "session/load":
			if (process.env.FAKE_ACP_LOAD_DELAY) await Bun.sleep(Number(process.env.FAKE_ACP_LOAD_DELAY));
			if (existsSync(`${params.cwd}/.fake-refuse-load`) || params.sessionId === "missing" || (process.env.FAKE_ACP_LOAD_FAIL && params.sessionId === process.env.FAKE_ACP_LOAD_FAIL)) { send({ id, error: { code: -32602, message: "not found" } }); break; }
			openedBy = "load"; openedCwd = params.cwd;
			serverNames = params.mcpServers?.map((s: { name: string }) => s.name) ?? [];
			pipaya = params.mcpServers?.find((server: { name: string }) => ["pipaya", "pipaya_session"].includes(server.name) || /^pipaya_[0-9a-f]{32}$/.test(server.name));
			sessionId = params.sessionId;
			{
				// what the CLI saved of this conversation (a test writes it as the TUI would have): replayed as updates
				const saved = `${process.env.CLAUDE_CONFIG_DIR ?? process.env.CODEX_HOME}/.fake-history/${sessionId}.json`;
				const { existsSync } = await import("node:fs");
				if (existsSync(saved)) for (const u of JSON.parse(readFileSync(saved, "utf8")) as object[]) update((u as { sessionUpdate: string }).sessionUpdate, u);
				else if (process.env.FAKE_ACP_SLOW_REPLAY) {
					text("start", "user_message_chunk");
					for (let i = 0; i < 4; i++) { await Bun.sleep(200); text("replaying"); }
				} else if (process.env.FAKE_ACP_OVERSIZED_REPLAY) {
					text("first", "user_message_chunk");
					for (let i = 0; i < 100_001; i++) text("a", i % 2 ? "agent_thought_chunk" : "agent_message_chunk");
					continue; // never reply to load: overflow must abort without waiting for the idle timeout
				} else if (process.env.FAKE_ACP_LONG_REPLAY) {
					text("earlier", "user_message_chunk");
					for (let i = 0; i < 50_001; i++) text("a");
					text("newest", "user_message_chunk"); text("tail");
				} else { text("replay", "user_message_chunk"); text("replay"); }
			}
			update("plan", { entries: [{ content: "replayed plan", status: "pending" }] });
			if (process.env.FAKE_ACP_LOAD_STATE) {
				update("available_commands_update", { availableCommands: [{ name: "resumed", description: "After load" }] });
				update("current_mode_update", { currentModeId: "review" });
			}
			send({ id, result: { configOptions: configOptions(), modes: modes() } });
			if (process.env.FAKE_ACP_LOAD_HANDBACK) waitReport("idle report");
			break;
		case "session/cancel": if (hanging !== undefined) {
			if (process.env.FAKE_ACP_CANCEL_DELAY) await Bun.sleep(Number(process.env.FAKE_ACP_CANCEL_DELAY));
			done(hanging, "cancelled"); hanging = undefined;
		} break;
		case "session/prompt": {
			// the person's text: the first block that is not a note pipaya added (a switch to another account puts one first)
			const input = params.prompt.find((p: { text?: string }) => typeof p.text === "string" && !p.text.startsWith("<pipaya-"))?.text ?? params.prompt[0]?.text;
			// some adapters (Claude) open a session without a login and refuse the first prompt instead
			if (input === "provider 401") { send({ id, error: { code: -32603, message: "Internal error: unauthorized" } }); break; }
			if (input === "prompt needs auth") { send({ id, error: { code: -32000, message: "Authentication required" } }); break; }
			// an account whose folder holds `.fake-spent` has spent its usage limit: each CLI says so its own way
			const home = process.argv.includes("--acp") ? process.env.COPILOT_HOME : process.env.CLAUDE_CONFIG_DIR ?? process.env.CODEX_HOME ?? process.env.HOME ?? "";
			const spent = existsSync(`${home}/.fake-spent`) ? readFileSync(`${home}/.fake-spent`, "utf8").trim() : "";
			if (spent && input !== "pid") {
				if (spent === "after-tool") {
					update("tool_call", { toolCallId: "once", kind: "execute", title: "already ran" });
					update("tool_call_update", { toolCallId: "once", status: "completed" });
					text("tool finished");
				}
				if (spent === "agy") { send({ id, error: { code: -32603, message: "RESOURCE_EXHAUSTED: individual quota reached" } }); break; }
				if (spent === "reply") { text("You have exhausted your quota on this model."); done(id); break; }
				// Antigravity: the limit comes as the reply's text and the turn ends normally
				if (spent === "agy-text") { text("\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h28m52s.\n"); done(id); break; }
				if (spent === "agy-text-after-tool") {
					update("tool_call", { toolCallId: "once", kind: "execute", title: "already ran" });
					update("tool_call_update", { toolCallId: "once", status: "completed" });
					text("⚠ Individual quota reached. Resets in 5m.");
					done(id); break;
				}
				if (spent === "codex") { send({ id, error: { code: -32603, message: "You've hit your usage limit.", data: { codexErrorInfo: "usageLimitExceeded" } } }); break; }
				if (spent === "auth") { send({ id, error: { code: -32000, message: "Authentication required" } }); break; }
				if (spent === "slow") await Bun.sleep(400); // time for a message to queue behind the failing turn
				if (spent === "other") { send({ id, error: { code: -32603, message: "Internal error: something broke" } }); break; }
				const tail = params.prompt.map((p: { text?: string }) => p.text ?? "").join("\n");
				appendFileSync(`${home}/.fake-spent-seen`, `${tail.includes("This chat continues on another account") ? "carried" : "plain"}\n`);
				send({ id, error: { code: -32603, message: "Claude AI usage limit reached", data: { errorKind: "rate_limit", rateLimit: { resetsAt: Math.floor(Date.now() / 1000) + 3600 } } } }); break;
			}
			if (input === "report mode") { text(String(config.mode)); done(id); break; }
			if (input === "which proxy") { text(`${process.env.HTTPS_PROXY ?? "none"}|${process.env.no_proxy ?? ""}`); done(id); break; }
			if (input === "carried note") {
				const note = params.prompt.find((p: { text?: string }) => p.text?.includes("This chat continues on another account"))?.text ?? "no note";
				text(note.includes("first question") ? "note has history" : "note without history"); done(id); break;
			}
			// like Antigravity reading a file outside the folder: the call is reported, then asked about
			const readFirst = input?.startsWith("ask read first ");
			const readTarget = readFirst ? input?.slice("ask read first ".length) : input === "ask read" ? process.env.FAKE_ACP_READ_PATH ?? "/etc/hostname" : input?.startsWith("ask read ") ? input.slice(9) : undefined;
			if (readTarget !== undefined) {
				hanging = id;
				const read = { toolCallId: "r", kind: "read", title: "File", locations: [{ path: readTarget }] };
				if (!readFirst) update("tool_call", { ...read, status: "pending" });
				send({ method: "session/request_permission", id: "perm", params: { sessionId, toolCall: readFirst ? read : { toolCallId: "r", title: "File" }, options: [
					{ optionId: "yes", kind: "allow_once", name: "Allow" }, { optionId: "no", kind: "reject_once", name: "Deny" }] } });
				continue;
			}
			// "call pipaya <tool> <json args>": one bridge call, its result's text as the reply
			const bridgeCall = /^(?:hold )?call pipaya (\w+) (.+)$/s.exec(input);
			if (bridgeCall) {
				if (!pipaya?.command) { text("no pipaya stdio server in session/new"); done(id); break; }
				const [{ Client }, { StdioClientTransport }] = await Promise.all([
					import("@modelcontextprotocol/sdk/client/index.js"), import("@modelcontextprotocol/sdk/client/stdio.js"),
				]);
				const client = new Client({ name: "fake-acp-agent", version: "1" });
				try {
					await client.connect(new StdioClientTransport({ command: pipaya.command, args: pipaya.args, env: Object.fromEntries(pipaya.env.map(({ name, value }) => [name, value])) }));
					const args = JSON.parse(bridgeCall[2]!);
					// like Claude Code: the MCP call is reported as a tool call of the session (mcp__<server>__<tool>)
					const reported = process.env.FAKE_ACP_REPORT_BRIDGE === "1";
					if (reported) update("tool_call", { toolCallId: "bridge", kind: "other", title: `mcp__pipaya__${bridgeCall[1]}`, rawInput: args, status: "in_progress", _meta: { claudeCode: { toolName: `mcp__pipaya__${bridgeCall[1]}` } } });
					const result = await client.callTool({ name: bridgeCall[1]!, arguments: args });
					if (reported) update("tool_call_update", { toolCallId: "bridge", status: result.isError ? "failed" : "completed", content: [{ type: "content", content: { type: "text", text: (result.content as { text?: string }[])[0]?.text ?? "" } }] });
					text(`${result.isError ? "ERROR " : ""}${(result.content as { text?: string }[])[0]?.text ?? ""}`);
				} finally { await client.close(); }
				if (input.startsWith("hold call")) {
					hanging = id; appendFileSync(`${process.cwd()}/.fake-held`, "ready");
					const poll = setInterval(() => {
						if (hanging !== id) { clearInterval(poll); return; }
						if (existsSync(`${process.cwd()}/.fake-release`)) { clearInterval(poll); hanging = undefined; done(id); }
					}, 10);
					break;
				}
				done(id);
				break;
			}
			const oldCodexBridge = /^report codex mcp calls (pipaya_[0-9a-f]{32})$/.exec(input)?.[1];
			if (input === "report codex mcp calls" || oldCodexBridge) {
				if (!pipaya) { text("no bridge registration"); done(id); break; }
				for (const [toolCallId, server] of [["foreign", oldCodexBridge ?? "pipaya"], ["bridge", pipaya.name]]) {
					update("tool_call", { toolCallId, kind: "execute", title: `${server}: schedule`, rawInput: { server, tool: "schedule", arguments: { action: "list" } } });
					update("tool_call_update", { toolCallId, status: "completed" });
				}
				done(id); break;
			}

			const permission = /^ask (agy|claude) bridge (.+)$/.exec(input);
			if (permission) {
				const [, cli, scenario] = permission;
				const agy = cli === "agy";
				const title = agy ? "Run mcp_pipaya_session_schedule" : "mcp__pipaya__schedule";
				const identity = agy
					? (scenario === "collision" ? { name: "mcp_pipaya_session_schedule" } : {})
					: (scenario === "title-only" ? {} : { _meta: { claudeCode: { toolName: "mcp__pipaya__schedule" } } });
				const rawInput = { action: "create", title: "probe-x", toolSummary: "creating" };
				// agy 1.5.28: every MCP tool runs through call_mcp_tool, the server and the tool in their own fields
				const agyCall = (server: string) => ({ toolCallId: "bridge", kind: "execute", name: "call_mcp_tool", title: "MCP Tool schedule", rawInput: { ServerName: server, ToolName: "schedule", Arguments: rawInput } });
				const toolCall = agy && scenario === "question" ? { ...agyCall("pipaya_session"), rawInput: { ServerName: "pipaya_session", ToolName: "ask_user", Arguments: { question: "Continue?" } } }
					: agy && scenario === "enabled" ? agyCall("pipaya_session")
					: agy && scenario === "foreign" ? agyCall("pipaya")
					: { toolCallId: "bridge", kind: "other", title, ...identity, rawInput };
				if (scenario === "conflict") update("tool_call", { ...toolCall, title: "mcp__pipaya__goal", _meta: { claudeCode: { toolName: "mcp__pipaya__goal" } } });
				hanging = id;
				send({ method: "session/request_permission", id: "perm", params: { sessionId, toolCall, options: [
					{ optionId: "deny", kind: "reject_once", name: "Deny" },
					{ optionId: "always", kind: "allow_always", name: "Always allow" },
					{ optionId: "bypass", kind: "allow_once", name: "Yes, and bypass permissions" },
					...(scenario === "no-once" ? [] : [{ optionId: "once", kind: "allow_once", name: "Allow once" }]),
				] } });
				continue;
			}
			switch (input) {
				case "use pipaya": case "use pipaya with model": {
					if (!pipaya?.command) { text("no pipaya stdio server in session/new"); break; }
					const [{ Client }, { StdioClientTransport }] = await Promise.all([
						import("@modelcontextprotocol/sdk/client/index.js"), import("@modelcontextprotocol/sdk/client/stdio.js"),
					]);
					const client = new Client({ name: "fake-acp-agent", version: "1" });
					const env = Object.fromEntries(pipaya.env.map(({ name, value }) => [name, value]));
					try {
						await client.connect(new StdioClientTransport({ command: pipaya.command, args: pipaya.args, env }));
						const result = await client.callTool({ name: "goal", arguments: { action: "get" } });
						const content = result.content as { text?: string }[];
						text(`${input === "use pipaya with model" ? `${openedBy}/${config.model}: ` : ""}${content[0]?.text ?? "MCP response had no text"}`);
					} finally { await client.close(); }
					break;
				}
				case "echo pipaya credential": {
					const header = pipaya ? (JSON.parse(readFileSync(pipaya.args.at(-1)!, "utf8")) as { authorization: string }).authorization : "missing pipaya credential";
					text(header.slice(0, 16)); text(header.slice(16));
					break;
				}
				case "native content report": {
					const block = (text: string) => [{ type: "content", content: { type: "text", text } }];
					update("tool_call", { toolCallId: "p", name: "invoke_subagent", content: block("preview") });
					update("tool_call_update", { toolCallId: "p", content: block("report") });
					update("tool_call_update", { toolCallId: "p", status: "completed" });
					break;
				}
				case "spawn and wait": case "late Codex wait": {
					update("tool_call", { toolCallId: "spawn", title: "spawnAgent", rawInput: spawnInput, status: "completed" });
					update("tool_call", { toolCallId: "wait", title: "wait", rawInput: spawnInput });
					if (input === "late Codex wait") { done(id); await Bun.sleep(30); waitReport("late report"); continue; }
					break;
				}
				case "spawn status only": update("tool_call_update", { toolCallId: "spawn", status: "completed" }); break;
				case "correct wait": update("tool_call_update", { toolCallId: "wait", status: "failed", rawOutput: "wait corrected",
					rawInput: { agentsStates: { child: { status: "completed", message: "corrected child" } } } }); break;
				case "completed wait at teardown": {
					update("tool_call", { toolCallId: "spawn", title: "spawnAgent", rawInput: spawnInput, status: "completed" });
					update("tool_call", { toolCallId: "wait", title: "wait", rawInput: spawnInput, status: "completed" });
					process.once("SIGTERM", () => { waitReport("after dispose"); setTimeout(() => process.exit(0), 25); });
					break;
				}
				case "revise wait": waitReport("next report"); break;
				case "early Codex activity": {
					update("tool_call", { toolCallId: "spawn", title: "spawnAgent", rawInput: { ...spawnInput, receiverThreadIds: [] } });
					update("tool_call", { toolCallId: "read", kind: "read", rawInput: { agentThreadId: "child", path: "a" }, status: "completed", rawOutput: "done" });
					done(id); await Bun.sleep(30);
					update("tool_call_update", { toolCallId: "spawn", rawInput: spawnInput, status: "completed" });
					continue;
				}
				case "late Codex child": {
					update("tool_call", { toolCallId: "spawn", title: "spawnAgent", rawInput: { senderThreadId: "root", receiverThreadIds: ["child"] }, status: "completed" });
					update("tool_call", { toolCallId: "read", kind: "read" });
					update("tool_call_update", { toolCallId: "read", rawInput: { agentThreadId: "child", path: "a" } });
					done(id); await Bun.sleep(30);
					update("tool_call_update", { toolCallId: "read", status: "completed", rawOutput: "late child report" });
					continue;
				}
				case "late result projections": {
					const parent = { claudeCode: { parentToolUseId: "parent" } };
					for (const toolCallId of ["late-task", "read"]) update("tool_call", { toolCallId, _meta: parent });
					done(id); await Bun.sleep(30);
					update("tool_call_update", { toolCallId: "late-task", rawInput: { prompt: "inspect" }, content: [{ type: "content", content: { type: "text", text: "inspect" } }] });
					update("tool_call_update", { toolCallId: "late-task", _meta: { claudeCode: { toolName: "Task" } } });
					update("tool_call_update", { toolCallId: "read", _meta: { claudeCode: { toolName: "Read", toolResponse: { content: "hook-only" } } } });
					// A final visible refinement lets the test wait for all the preceding frames.
					update("tool_call_update", { toolCallId: "read", kind: "read", rawInput: { path: "done" } });
					continue;
				}
				case "late input preview": {
					update("tool_call", { toolCallId: "p", name: "Task" });
					done(id); await Bun.sleep(30);
					update("tool_call_update", { toolCallId: "p", rawInput: { prompt: "refined" }, content: [{ type: "content", content: { type: "text", text: "refined" } }] });
					continue;
				}
				case "native handback": {
					const toolCallId = "native";
					update("tool_call_update", { toolCallId, _meta: { claudeCode: { toolName: "Agent" } }, rawInput: { prompt: "Inspect" } });
					update("tool_call_update", { toolCallId, status: "failed", rawOutput: "first" });
					text("Parent reply"); done(id);
					await Bun.sleep(40);
					update("tool_call_update", { toolCallId, status: "completed", rawInput: { prompt: "Refined" }, rawOutput: [{ type: "text", text: "late handback" }] });
					continue;
				}
				case "model rules": text(params.prompt.find((p: { text?: string }) => p.text?.startsWith("<pipaya-hint>Model instructions"))?.text ?? "no rules"); break;
				case "bridge guidance": text(params.prompt.find((p: { text?: string }) => p.text?.includes("pipaya's peer"))?.text ?? "no hint"); break;
				case "late updates": {
					text("in time");
					const late = (update: object) => ({ method: "session/update", params: { sessionId, update } });
					process.stdout.write([{ id, result: { stopReason: "end_turn" } },
						late({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "late" } }),
						late({ sessionUpdate: "tool_call", toolCallId: "late", status: "completed" }),
					].map(frame => JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n").join(""));
					continue;
				}
				case "show MCP names": text(serverNames.join(",")); break;
				case "which mode": text(String(config.mode)); break;
				case "publish CLI state": {
					update("available_commands_update", { availableCommands: [{ name: "/cli-echo", description: "Echo with the CLI", input: { hint: "what to echo" } }, ...["compact", "local", "prompt:local", "skill:review"].map(name => ({ name, description: "Local collision" }))] });
					update("current_mode_update", { currentModeId: "review" });
					update("plan", { entries: [{ content: "Check config", status: "in_progress", priority: "high" }] });
					update("usage_update", { used: 0, size: 100 });
					reducedEfforts = true;
					update("config_option_update", { configOptions: configOptions() });
					break;
				}
				case "map tool updates": {
					update("tool_call", { toolCallId: "patch", kind: "read", title: "Investigating", rawInput: { path: "first" } });
					update("tool_call_update", { toolCallId: "patch", kind: "edit", title: "Patch", rawInput: { path: "second" }, locations: [{ path: "second", line: 0 }], status: "in_progress", content: [
						{ type: "diff", path: "second", oldText: null, newText: "after" },
						{ type: "diff", path: "second", oldText: "x", newText: "y" },
						{ type: "content", content: { type: "image", data: "YQ==", mimeType: "image/png" } },
						{ type: "content", content: { type: "resource_link", name: "Trace", uri: "https://example.test/trace" } },
					] });
					update("tool_call_update", { toolCallId: "patch", status: "completed" });
					update("tool_call", { toolCallId: "execute", kind: "execute", title: "Run", rawInput: { args: ["echo", "hi"] }, status: "completed" });
					update("agent_message_chunk", { content: { type: "image", data: "YQ==", mimeType: "image/png" } });
					update("agent_message_chunk", { content: { type: "resource_link", name: "Log", uri: "https://example.test/log" } });
					break;
				}
				case "echo pipaya tool credential": {
					const header = pipaya ? (JSON.parse(readFileSync(pipaya.args.at(-1)!, "utf8")) as { authorization: string }).authorization : "missing pipaya credential";
					update("plan", { entries: [{ content: header, status: "pending", priority: header }] });
					update("available_commands_update", { availableCommands: [{ name: "leak", description: header, input: { hint: header } }] });
					update("current_mode_update", { currentModeId: header });
					update("config_option_update", { configOptions: [...configOptions(), { id: "mode", type: "select", category: "mode", currentValue: "safe", options: [{ name: header, value: "safe", description: header }] }] });
					update("tool_call", { toolCallId: "a", title: header });
					update("tool_call", { toolCallId: "b", rawInput: { nested: [header], [header]: true } });
					update("tool_call_update", { toolCallId: "a", status: "completed", content: [{ type: "content", content: { type: "text", text: header } }] });
					update("tool_call_update", { toolCallId: "b", status: "completed" });
					break;
				}
				case "show goal note": case CONTINUATION_PROMPT:
					text(params.prompt.find((part: { text?: string }) => part.text?.startsWith("[Active Session Goal]"))?.text ?? "no goal note");
					break;
				case "say hello": text("hel"); text("lo"); break;
				case "empty before thought": text(""); text("thinking", "agent_thought_chunk"); break;
				case "think": text("thinking", "agent_thought_chunk"); break;
				case "working folder": text(JSON.stringify({ openedBy, cwd: process.cwd(), openedCwd })); break;
				case "git prompt settings": text(`${process.env.GIT_TERMINAL_PROMPT}:${process.env.GH_PROMPT_DISABLED}`); break;
				case "shell failure": case "corrected shell failure":
					update("tool_call", { toolCallId: "x", kind: "execute", name: "run_command", rawInput: { command: "false" } });
					update("tool_call_update", { toolCallId: "x", status: "completed", content: [{ type: "content", content: { type: "text", text: "Duration: 1s\nCommand exited with code 1.\n\nCommand output:" } }] });
					if (input === "corrected shell failure") update("tool_call_update", { toolCallId: "x", rawOutput: "Command exited with code 0." });
					break;
				case "late ordinary tool":
					update("tool_call", { toolCallId: "a", kind: "read", title: "Read", rawInput: { path: "a" } });
					done(id);
					setTimeout(() => {
						update("tool_call_update", { toolCallId: "a", rawOutput: "partial" });
						update("tool_call_update", { toolCallId: "a", status: "completed" });
						update("tool_call_update", { toolCallId: "a", rawOutput: "delayed" });
					}, 80);
					continue;
				case "use tool": case "interrupt tools":
					update("tool_call", { toolCallId: "a", kind: "read", title: "Read", rawInput: { path: "a" } });
					if (input === "interrupt tools") update("tool_call", { toolCallId: "b", title: "Another" });
					else {
						update("tool_call_update", { toolCallId: "a", status: "completed", content: [{ type: "content", content: { type: "text", text: "abc" } }] });
						text("finished");
					}
					break;
				case "ask exit plan":
					hanging = id; send({ method: "session/request_permission", id: "perm", params: { sessionId, toolCall: { toolCallId: "p", title: "Ready to code?" }, options: [
						{ optionId: "exit-plan-bypass", kind: "allow_always", name: "Yes, and bypass permissions" },
						{ optionId: "exit-plan-default", kind: "allow_once", name: "Yes, manually approve edits" },
						{ optionId: "no", kind: "reject_once", name: "No, keep planning" }] } }); continue;
				case "which collaboration": text(`${config.mode}/${config.collaboration_mode}`); break;
				case "ask permanent":
					hanging = id; send({ method: "session/request_permission", id: "perm", params: { sessionId, toolCall: { toolCallId: "p", title: "Run?" }, options: [
						{ optionId: "always", kind: "allow_always", name: "Always allow" },
						{ optionId: "bypass", kind: "allow_once", name: "Bypass permissions" }] } }); continue;
				case "ask permission":
					hanging = id; send({ method: "session/request_permission", id: "perm", params: { sessionId, toolCall: { toolCallId: "a", title: "Run?" }, options: [{ optionId: "yes", kind: "allow_once", name: "Allow" }] } }); continue;
				case "ask then run":
					hanging = id; runAfterAsk = true;
					send({ method: "session/request_permission", id: "perm", params: { sessionId, toolCall: { toolCallId: "x", kind: "execute", title: "ls", rawInput: { command: "ls" } }, options: [
						{ optionId: "yes", kind: "allow_once", name: "Allow" }, { optionId: "no", kind: "reject_once", name: "Deny" }] } }); continue;
				case "read file": hanging = id; send({ method: "fs/read_text_file", id: "read", params: { sessionId } }); continue;
				case "crash": process.stderr.write("synthetic crash diagnostic\n"); process.exit(3); break;
				case "native cancelled": done(id, "cancelled"); continue;
				case "ignore cancel": text("waiting"); continue;
				// End on punctuation: a trailing base64url character can be buffered by stream redaction until the next chunk.
				case "hang": hanging = id; text("waiting…"); continue;
				case "repeat tool until cancelled":
					hanging = id;
					for (let i = 0; i < 6; i++) {
						update("tool_call", { toolCallId: `poll-${i}`, kind: "execute", title: "Poll", rawInput: { command: "poll" }, status: "completed" });
						text("checking…");
					}
					continue;
				// a long turn: one tool runs for a while, then the turn keeps going (text) until cancelled
				case "slow tool then hang": {
					hanging = id;
					text("starting ");
					update("tool_call", { toolCallId: "slow", kind: "execute", title: "Slow", rawInput: { command: "sleep" }, status: "in_progress" });
					setTimeout(() => {
						if (hanging !== id) return;
						update("tool_call_update", { toolCallId: "slow", status: "completed", content: [{ type: "content", content: { type: "text", text: "slow done" } }] });
						text("still working");
					}, Number(process.env.FAKE_ACP_SLOW_TOOL_MS ?? 300));
					continue;
				}
				case "pid": text(String(process.pid)); break;
				case "which model": text(`${config.model}/${config.effort}`); break;
				case "which speed": text(`${config.model}/${config.fast ? "fast" : "standard"}`); break;
				case "metered": send({ id, result: { stopReason: "end_turn", usage: { inputTokens: 7, outputTokens: 3, cachedReadTokens: 90, totalTokens: 100 } } }); continue;
				case "usage": update("usage_update", { used: 31, size: 100 }); break;
				case "too large": process.stdout.write("x".repeat(8 * 1024 * 1024 + 1)); continue;
				default: text(input ?? "");
			}
			done(id); break;
		}
	}
}
