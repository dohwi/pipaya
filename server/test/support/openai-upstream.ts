/**
 * Test-only local OpenAI-compatible upstream (chat completions, streaming SSE).
 * The server under test reaches it through a normal custom provider
 * (PUT /configuration/providers/:id), exactly like any real endpoint.
 *
 *   "hello"            -> streams "Echo: hello"
 *   "!bash <command>"  -> streams a bash tool call, then summarises the tool result
 *   "!<tool> {json}"   -> streams a call to any other tool with JSON args
 *   "!overflow ..."    -> 400 "maximum context length" until the request carries a compaction summary
 *   "!thought"         -> a long synthetic reasoning block for scroll checks
 *   "!cut ..."         -> streams "Echo: ..." and ends it with finish_reason "length" (the output limit cut it off)
 *   "!drop ..."        -> streams the first frames of the reply, then the body ends without a finish reason
 *                         (the first time only, so the retry of the same request succeeds)
 */
export interface UpstreamRequest {
	path: string;
	authorization: string | null;
	body: any;
}

export interface EchoUpstream {
	/** Base URL to register as a provider (`.../v1`). */
	baseUrl: string;
	requests: UpstreamRequest[];
	stop(): void;
}

/** 1x1 PNG the fixture answers image requests with. */
export const ECHO_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

export const ECHO_MODEL = {
	id: "echo-model",
	name: "Echo",
	contextWindow: 8192,
	maxTokens: 1024,
	reasoning: false,
	vision: false,
};

/** Provider payload for PUT /configuration/providers/:id pointing at the fixture. */
export const echoProviderBody = (baseUrl: string, name = "Echo upstream") => ({
	name,
	baseUrl,
	api: "openai-completions" as const,
	authRequired: false,
	models: [ECHO_MODEL],
});

const textOf = (content: unknown): string => {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) return content.map((c: any) => (c?.type === "text" ? c.text : "")).join("");
	return "";
};

/** `tools`: several calls in one assistant message (sibling calls); `tool` is the single-call shorthand. */
export type Plan = { text: string; thought?: string; tool?: { name: string; args: string }; tools?: { name: string; args: string }[]; cut?: boolean };

function plan(messages: any[], tools: any[]): Plan {
	const last = messages[messages.length - 1];
	const input = textOf(last?.content);
	if (last?.role === "tool") {
		const call = messages
			.filter((m) => m.role === "assistant" && Array.isArray(m.tool_calls))
			.flatMap((m) => m.tool_calls)
			.find((c: any) => c.id === last.tool_call_id);
		const name = call?.function?.name ?? last.name ?? "tool";
		// Follow the advertised load protocol once, just as a model would. Never retry a rejected load.
		if (name === "builtin_load" && input.startsWith("Requested for next step:")) {
			const user = messages.findLast(m => m.role === "user");
			const target = /^!(\w+)\s/.exec(textOf(user?.content))?.[1];
			if (target && target !== name && tools.some(t => t.function?.name === target)) return plan([user], tools);
		}
		return { text: `Tool ${name} finished:\n${input.slice(0, 500)}` };
	}
	if (input === "!thought") return { text: "Thought complete", thought: Array.from({ length: 80 }, (_, i) => `Step ${i + 1}`).join("\n\n") };
	if (input === "!long") return { text: Array.from({ length: 100 }, (_, i) => `Paragraph ${i + 1}`).join("\n\n") };
	// "!drop ..." only asks the fixture to cut the stream; the reply itself is a plain echo.
	if (input.startsWith("!drop")) return { text: `Echo: ${input.replace(/^!drop\s*/, "")}` };
	if (last?.role === "user" && input.startsWith("!cut")) return { text: `Echo: ${input.replace(/^!cut\s*/, "")}`, cut: true };
	const m = /^!(\w+)\s+(.*)$/s.exec(input);
	if (last?.role === "user" && m) {
		const [, name, rest] = m as unknown as [string, string, string];
		try {
			const args = name === "bash" && !rest.trimStart().startsWith("{") ? { command: rest } : JSON.parse(rest);
			const catalog = tools.find(t => t.function?.name === "builtin_load")?.function.parameters?.properties?.names?.items?.enum;
			if (!tools.some(t => t.function?.name === name) && catalog?.includes(name)) {
				return { text: "", tool: { name: "builtin_load", args: JSON.stringify({ names: [name] }) } };
			}
			return { text: `Running ${name}…`, tool: { name, args: JSON.stringify(args) } };
		} catch {
			return { text: `Could not parse tool arguments: ${rest}` };
		}
	}
	return { text: `Echo: ${input}` };
}

function chunks(p: Plan, callId: string): object[] {
	const base = { id: "chatcmpl-echo", object: "chat.completion.chunk", created: 1, model: ECHO_MODEL.id };
	const out: object[] = [];
	if (p.thought) out.push({ ...base, choices: [{ index: 0, delta: { role: "assistant", reasoning_content: p.thought }, finish_reason: null }] });
	const pieces = p.text.match(/[\s\S]{1,8}/g) ?? [""];
	pieces.forEach((text, i) => out.push({ ...base, choices: [{ index: 0, delta: i === 0 && !p.thought ? { role: "assistant", content: text } : { content: text }, finish_reason: null }] }));
	const tools = p.tools ?? (p.tool ? [p.tool] : []);
	tools.forEach((t, index) => {
		const id = tools.length > 1 ? `${callId}_${index}` : callId;
		out.push({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index, id, type: "function", function: { name: t.name, arguments: "" } }] }, finish_reason: null }] });
		out.push({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index, function: { arguments: t.args } }] }, finish_reason: null }] });
	});
	out.push({ ...base, choices: [{ index: 0, delta: {}, finish_reason: tools.length ? "tool_calls" : p.cut ? "length" : "stop" }], usage: { prompt_tokens: 4, completion_tokens: pieces.length, total_tokens: 4 + pieces.length } });
	return out;
}

export function startEchoUpstream(respond?: (body: any) => Plan | Response | undefined | Promise<Plan | Response | undefined>): EchoUpstream {
	const requests: UpstreamRequest[] = [];
	/** User texts whose stream was cut once already (see "!drop"): the retried request answers normally. */
	const dropped = new Set<string>();
	let calls = 0;
	const server = Bun.serve({
		hostname: "0.0.0.0",
		port: 0,
		async fetch(req) {
			const path = new URL(req.url).pathname;
			const body: any = await req.json().catch(() => null);
			requests.push({ path, authorization: req.headers.get("authorization"), body });
			if (!path.endsWith("/chat/completions") || !body) return new Response("not found", { status: 404 });
			// An image request (image models): one JSON answer with a picture and a short note.
			if (Array.isArray(body.modalities)) return Response.json({ id: "img-echo", choices: [{ message: { content: "Drew it", images: [{ image_url: { url: `data:image/png;base64,${ECHO_PNG}` } }] } }], usage: { prompt_tokens: 5, completion_tokens: 7 } });
			const msgs: any[] = body.messages ?? [];
			if (textOf(msgs[msgs.length - 1]?.content).startsWith("!overflow") && !msgs.some((m) => textOf(m.content).includes("was compacted"))) {
				return Response.json({ error: { message: "This model's maximum context length is 8192 tokens. However, your messages resulted in 9000 tokens.", type: "invalid_request_error", code: "context_length_exceeded" } }, { status: 400 });
			}
			const lastUser = [...msgs].reverse().find((m) => m.role === "user");
			const dropText = textOf(lastUser?.content);
			const drop = dropText.startsWith("!drop") && !dropped.has(dropText);
			if (drop) dropped.add(dropText);
			const response = await respond?.(body);
			if (response instanceof Response) return response;
			const frames = chunks(response ?? plan(body.messages ?? [], body.tools ?? []), `call_echo_${++calls}`);
			let cancelled = false;
			const enc = new TextEncoder();
			return new Response(new ReadableStream({
				async start(controller) {
					for (const f of drop ? frames.slice(0, 2) : frames) {
						if (cancelled) return;
						controller.enqueue(enc.encode(`data: ${JSON.stringify(f)}\n\n`));
						await Bun.sleep(1);
					}
					if (!cancelled) {
						// "!drop": the reply stops mid-stream, exactly like a gateway closing the socket under us.
						if (!drop) controller.enqueue(enc.encode("data: [DONE]\n\n"));
						controller.close();
					}
				},
				cancel() { cancelled = true; },
			}), { headers: { "content-type": "text/event-stream" } });
		},
	});
	return { baseUrl: `http://127.0.0.1:${server.port}/v1`, requests, stop: () => server.stop(true) };
}
