#!/usr/bin/env bun
import { createInterface } from "node:readline";

const send = (msg: object) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
let sessionId = "fake-1", hanging: number | undefined;
const update = (sessionUpdate: string, fields: object) => send({ method: "session/update", params: { sessionId, update: { sessionUpdate, ...fields } } });
const text = (text: string, kind = "agent_message_chunk") => update(kind, { content: { type: "text", text } });
const done = (id: number, stopReason = "end_turn") => send({ id, result: { stopReason } });
for await (const line of createInterface({ input: process.stdin })) {
	const { id, method, params, result, error } = JSON.parse(line);
	if (!method && hanging !== undefined) {
		text(error ? String(error.code) : result.outcome.optionId ?? result.outcome.outcome);
		done(hanging); hanging = undefined; continue;
	}
	switch (method) {
		case "initialize": send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } }); break;
		case "session/new": send(process.env.FAKE_ACP_AUTH ? { id, error: { code: -32000, message: "Authentication required" } } : { id, result: { sessionId } }); break;
		case "session/load":
			if (params.sessionId === "missing") { send({ id, error: { code: -32602, message: "not found" } }); break; }
			sessionId = params.sessionId; text("replay", "user_message_chunk"); text("replay"); send({ id, result: {} }); break;
		case "session/cancel": if (hanging !== undefined) { done(hanging, "cancelled"); hanging = undefined; } break;
		case "session/prompt": {
			const input = params.prompt[0]?.text;
			switch (input) {
				case "say hello": text("hel"); text("lo"); break;
				case "think": text("thinking", "agent_thought_chunk"); break;
				case "use tool": case "interrupt tools":
					update("tool_call", { toolCallId: "a", kind: "read", title: "Read", rawInput: { path: "a" } });
					if (input === "interrupt tools") update("tool_call", { toolCallId: "b", title: "Another" });
					else {
						update("tool_call_update", { toolCallId: "a", status: "completed", content: [{ type: "content", content: { type: "text", text: "abc" } }] });
						text("finished");
					}
					break;
				case "ask permission":
					hanging = id; send({ method: "session/request_permission", id: "perm", params: { sessionId, toolCall: { toolCallId: "a", title: "Run?" }, options: [{ optionId: "yes", kind: "allow_once", name: "Allow" }] } }); continue;
				case "read file": hanging = id; send({ method: "fs/read_text_file", id: "read", params: { sessionId } }); continue;
				case "crash": process.stderr.write("synthetic crash diagnostic\n"); process.exit(3); break;
				case "ignore cancel": text("waiting"); continue;
				case "hang": hanging = id; text("waiting"); continue;
				case "pid": text(String(process.pid)); break;
				case "usage": update("usage_update", { used: 31, size: 100 }); break;
				case "too large": process.stdout.write("x".repeat(8 * 1024 * 1024 + 1)); continue;
				default: text(input ?? "");
			}
			done(id); break;
		}
	}
}
