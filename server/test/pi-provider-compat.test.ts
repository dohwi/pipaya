import { expect, test } from "bun:test";
import { cleanupSessionResources, normalizeContext, type Message, type Model, type Tool } from "@earendil-works/pi-ai";
import { streamSimple as messages } from "@earendil-works/pi-ai/api/anthropic-messages";
import { streamSimple as google } from "@earendil-works/pi-ai/api/google-generative-ai";
import { streamSimple as chat } from "@earendil-works/pi-ai/api/openai-completions";
import { ANTHROPIC_MODELS } from "@earendil-works/pi-ai/providers/anthropic.models";
import { OPENCODE_MODELS } from "@earendil-works/pi-ai/providers/opencode.models";
import { reasoningOption } from "../src/models.ts";
import { GOOGLE_MODELS } from "@earendil-works/pi-ai/providers/google.models";
import { pruneOldToolResults } from "../src/context-pruning.ts";
import { classifyUpstreamError, isCommittedMidStreamError, withUpstreamRetry } from "../src/upstream-retry.ts";

const claude = ANTHROPIC_MODELS["claude-opus-5-6"];
const user: Message = { role: "user", content: "test", timestamp: 1 };
const tool: Tool = { name: "lookup", description: "Find", parameters: { type: "object", properties: { q: { type: "string" } }, required: ["q"] } };
const strict = (name: string, mode: "prefer" | "require"): Tool => ({ ...tool, name, constrainedSampling: { type: "json_schema", strict: mode } });
const reason = "schema_enforcement_failed";
const retry = { maxRetries: 3, baseDelayMs: 0, maxDelayMs: 0, sleep: async () => {}, onUnknown: () => {} };
const opts = { apiKey: "fixture", env: {}, maxRetries: 0 };

function sse(stop: string, partial = false) {
	const events = [
		{ type: "message_start", message: { id: "msg_test", role: "assistant", model: claude.id, content: [], usage: { input_tokens: 1, output_tokens: 0 } } },
		...(partial ? [
			{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
			{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "partial" } },
			{ type: "content_block_stop", index: 0 },
		] : []),
		{ type: "message_delta", delta: { stop_reason: stop }, usage: { output_tokens: 1 } },
		{ type: "message_stop" },
	];
	return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}

function history(model: Model<any>): Message[] {
	const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	return [user, {
		role: "assistant", provider: model.provider, model: model.id, api: model.api, timestamp: 2, stopReason: "toolUse", providerThinkingLevel: "low",
		usage: { ...zero, totalTokens: 1, cost: { ...zero, total: 0 } },
		content: [
			{ type: "thinking", thinking: "summary", thinkingSignature: "c2ln" },
			{ type: "toolCall", id: "call1", name: tool.name, arguments: { q: "test" }, thoughtSignature: "c2ln" },
		],
	}, { role: "toolResult", toolCallId: "call1", toolName: tool.name, isError: false, timestamp: 3, content: [{ type: "text", text: "x".repeat(3000) }] }];
}

test("managed OpenCode Messages use low effort even when their map leaves low implicit", async () => {
	for (const id of ["claude-opus-5-6", "claude-sonnet-5-6"] as const) {
		const model = OPENCODE_MODELS[id];
		for (const level of [undefined, "off", "minimal", "max"] as const) {
			let wire: any;
			await messages(model, normalizeContext({ messages: [user] }), {
				...opts, ...reasoningOption(level, model),
				fetch: (async (_, init) => { wire = JSON.parse(String(init?.body)); return sse("end_turn"); }) as typeof fetch,
			}).result();
			expect(wire.messages.at(-1).output_config.effort).toBe(level === "max" ? "max" : "low");
		}
	}
});

test("Messages replay after pruning retains signed history, effort markers and a non-strict inline MCP schema", async () => {
	const mcp: Tool = { name: "mcp_docs_get", description: "Get", parameters: { type: "object", properties: { path: { $ref: "#/$defs/path" } }, $defs: { path: { type: "string" } } } };
	const transcript = history(claude);
	transcript.push({ role: "system", content: "added", toolsAdded: [mcp], timestamp: 4 }, { ...user, timestamp: 5 });
	const pruned = pruneOldToolResults(transcript, { keepRecentTurns: 0 });
	expect(pruned.prunedIds).toHaveLength(1);
	let wire: any;
	await messages(claude, normalizeContext({ messages: pruned.messages as Message[], tools: [tool] }), {
		...opts, reasoning: "high", fetch: (async (_, init) => { wire = JSON.parse(String(init?.body)); return sse("end_turn"); }) as typeof fetch,
	}).result();
	expect(wire.thinking.block_binding.prefix_mismatch_behavior).toBe("drop_block");
	expect(wire.tools[0].strict).toBeUndefined();
	expect(wire.messages.find((m: any) => m.role === "assistant").content[0]).toMatchObject({ type: "thinking", signature: "c2ln" });
	expect(wire.messages.flatMap((m: any) => m.output_config?.effort ?? [])).toEqual(["low", "high"]);
	const addition = wire.messages.flatMap((m: any) => m.content).find((b: any) => b.type === "tool_addition");
	expect(addition.tool.definition).toMatchObject({ name: mcp.name, input_schema: mcp.parameters });
	expect(addition.tool.definition.strict).toBeUndefined();
	expect(JSON.stringify(wire.messages)).not.toContain("x".repeat(3000));
});

test("schema failure retries preferred strict tools non-strict only in the failed session, never relaxing required tools", async () => {
	const sessionId = crypto.randomUUID();
	const ctx = normalizeContext({ messages: [user], tools: [strict("optional", "prefer"), strict("mandatory", "require")] });
	const sent: boolean[][] = [];
	const mock = (async (_, init) => {
		const wire = JSON.parse(String(init?.body));
		sent.push(wire.tools.filter((t: any) => !t.defer_loading).map((t: any) => !!t.strict));
		return sse(sent.length === 1 ? reason : "end_turn");
	}) as typeof fetch;
	try {
		const run = withUpstreamRetry(messages, retry);
		const result = await (await run(claude, ctx, { ...opts, sessionId, fetch: mock })).result();
		expect(result.stopReason).toBe("stop");
		await messages(claude, ctx, { ...opts, fetch: mock }).result();
		expect(sent).toEqual([[true, true], [false, true], [true, true]]);
	} finally { cleanupSessionResources(sessionId); }
});

test("a schema failure after streamed output is surfaced for turn-level recovery, not replayed by the request wrapper", async () => {
	let calls = 0;
	const run = withUpstreamRetry(messages, retry);
	const result = await (await run(claude, normalizeContext({ messages: [user] }), {
		...opts, fetch: (async (_input, _init) => { calls++; return sse(reason, true); }) as typeof fetch,
	})).result();
	expect(calls).toBe(1);
	expect(result).toMatchObject({ stopReason: "error", rawStopReason: reason });
	expect(result.errorMessage).not.toContain("Unhandled");
	expect(classifyUpstreamError(result)).toBe("transient");
	expect(isCommittedMidStreamError(result)).toBe(true);
});

test("a Chat alias forwarding the same finish_reason keeps the single unknown-error retry", async () => {
	const model: Model<"openai-completions"> = { ...claude, id: "claude-sonnet-5.6", api: "openai-completions", provider: "cliproxy", baseUrl: "https://test.invalid/v1", compat: undefined };
	let calls = 0;
	const run = withUpstreamRetry(chat, retry);
	const result = await (await run(model, normalizeContext({ messages: [user] }), {
		...opts, fetch: (async (_input, _init) => {
			calls++;
			const chunk = { id: "test", choices: [{ index: 0, delta: {}, finish_reason: reason }] };
			return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
		}) as typeof fetch,
	})).result();
	expect(result.rawStopReason).toBe(reason);
	expect(calls).toBe(2);
});

test("direct Gemini Helium uses level thinking, validated strict tools and matching call/response IDs", async () => {
	const model = GOOGLE_MODELS["gemini-helium"];
	let wire: any;
	await google(model, normalizeContext({ messages: history(model), tools: [strict(tool.name, "require")] }), {
		...opts, reasoning: "xhigh", fetch: (async (_input, _init): Promise<Response> => { throw Error("unexpected request"); }) as typeof fetch,
		onPayload: (p) => { wire = p; throw Error("captured"); },
	}).result();
	expect(wire.config.thinkingConfig.thinkingLevel).toBe("XHIGH");
	expect(wire.config.thinkingConfig.thinkingBudget).toBeUndefined();
	expect(wire.config.toolConfig.functionCallingConfig.mode).toBe("VALIDATED");
	const parts = wire.contents.flatMap((c: any) => c.parts);
	expect(parts.find((p: any) => p.functionCall)).toMatchObject({ functionCall: { id: "call1" }, thoughtSignature: "c2ln" });
	expect(parts.find((p: any) => p.functionResponse).functionResponse.id).toBe("call1");
});
