import type { AgentEvent, AgentMessage, AgentState } from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, AssistantMessageEvent, ImageContent, Model, StopReason, ToolCall, ToolResultMessage, Usage } from "@earendil-works/pi-ai";
import { GOAL_NOTE } from "../session-helpers.ts";
import { effortFor, readCatalog, type AcpCatalog } from "./catalog.ts";
import { AcpRpc, RpcError, type Wire } from "./rpc.ts";

export type AcpAgentKind = "claude" | "codex" | "agy";
export type AcpMcpServer =
	| { type: "http"; name: string; url: string; headers: { name: string; value: string }[] }
	| { name: string; command: string; args: string[]; env: { name: string; value: string }[] };
export interface AcpPermissionRequest {
	toolCallId: string; title: string; options: { optionId: string; name: string; kind: string }[];
}
export interface AcpAgentOptions {
	sessionId: string; cwd: string; kind: AcpAgentKind;
	launch: { command: string; args: string[]; env: Record<string, string> };
	model: Model<Api>; messages: AgentMessage[]; mcpServers: AcpMcpServer[]; resumeSessionId?: string;
	/** The CLI's own model value to run on (from the model id); unset = the CLI's default. */
	modelValue?: string;
	promptNote?: () => string | null;
	bridgeBearer?: string;
	onSessionId?: (acpSessionId: string) => void;
	/** What the CLI offered when the session opened (models, efforts). */
	onCatalog?: (catalog: Omit<AcpCatalog, "fetchedAt">) => void;
	askPermission: (req: AcpPermissionRequest, signal: AbortSignal) => Promise<string | null>;
	log?: (msg: string) => void;
}
class State implements AgentState {
	constructor(public model: Model<Api>, messages: AgentMessage[]) { this.messages = messages; }
	private history: AgentMessage[] = [];
	get messages() { return this.history; }
	set messages(value: AgentMessage[]) { this.history = [...value]; }
	readonly systemPrompt = "";
	thinkingLevel: AgentState["thinkingLevel"] = "off";
	tools: AgentState["tools"] = [];
	streamingMessage?: AssistantMessage;
	pendingToolCalls = new Set<string>();
	errorMessage?: string;
	isStreaming = false;
}
const emptyUsage = (): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
function summary(items: Wire[]): string {
	return items.map(c => c.type === "content" ? c.content?.text ?? `[${c.content?.type}]`
		: c.type === "diff" ? `diff ${c.path}\n${String(c.newText ?? "").slice(0, 4000)}`
		: c.type === "terminal" ? `[terminal ${c.terminalId}]` : "").join("\n");
}
const stops: Record<string, StopReason> = { end_turn: "stop", max_tokens: "length", max_turn_requests: "length", refusal: "error", cancelled: "aborted" };
type Listener = (event: AgentEvent, signal: AbortSignal) => void | Promise<void>;

export class AcpAgent {
	readonly state: State;
	private listeners = new Set<Listener>();
	private deliveries = new Set<Promise<void>>();
	private rpc?: AcpRpc;
	private id?: string;
	private ready = false;
	private lastPromptNote?: string | null;
	private accepting = false;
	private disposed = false;
	private controller?: AbortController;
	private idle: Promise<void> = Promise.resolve();
	/** Same shape as pi Agent's queues: SessionManager lists and takes back queued messages through `followUpQueue.messages`. */
	readonly followUpQueue: { messages: AgentMessage[] } = { messages: [] };
	/** Steers wait in the follow-up queue (ACP has no mid-turn injection in v1); kept empty for SessionManager's lookups. */
	readonly steeringQueue: { messages: AgentMessage[] } = { messages: [] };
	private get queue(): AgentMessage[] { return this.followUpQueue.messages; }
	private killTimer?: ReturnType<typeof setTimeout>;
	private runMessages: AgentMessage[] = [];
	private block?: "text" | "thinking";
	private deltaCarry = "";
	private batch: ToolCall[] = [];
	private flushTimer?: ReturnType<typeof setTimeout>;
	private calls = new Map<string, { call: ToolCall; text: string }>();
	private previous?: AssistantMessage;
	private results: ToolResultMessage[] = [];
	private used = 0;
	/** The CLI's model/effort options as this session opened, and the values last sent, so a change goes out once. */
	private options?: Omit<AcpCatalog, "fetchedAt">;
	private sent: { model?: string; effort?: string } = {};

	constructor(private readonly opts: AcpAgentOptions) {
		this.state = new State(opts.model, opts.messages); this.id = opts.resumeSessionId;
	}
	subscribe(fn: Listener) { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; }
	private emit(event: AgentEvent) {
		for (const fn of this.listeners) {
			try {
				const p = fn(event, this.controller!.signal);
				if (p) {
					const done = p.catch(() => this.opts.log?.("ACP event listener rejected"));
					this.deliveries.add(done); void done.finally(() => this.deliveries.delete(done));
				}
			} catch { this.opts.log?.("ACP event listener failed"); }
		}
	}
	private record(message: AgentMessage) {
		this.state.messages.push(message); this.runMessages.push(message); this.emit({ type: "message_end", message });
	}
	private update(event: AssistantMessageEvent) {
		this.emit({ type: "message_update", message: this.state.streamingMessage!, assistantMessageEvent: event });
	}
	private assistant() {
		if (this.state.streamingMessage) return this.state.streamingMessage;
		const partial: AssistantMessage = { role: "assistant", api: "acp", provider: this.state.model.provider,
			model: this.state.model.id, content: [], timestamp: Date.now(), usage: emptyUsage(), stopReason: "stop" };
		this.state.streamingMessage = partial; this.emit({ type: "message_start", message: partial });
		this.update({ type: "start", partial }); return partial;
	}
	private endBlock() {
		if (!this.block) return;
		this.appendDelta(this.block, this.deltaCarry);
		this.deltaCarry = "";
		const partial = this.state.streamingMessage!, contentIndex = partial.content.length - 1;
		const b = partial.content[contentIndex]!;
		if (b.type !== "toolCall") this.update({ type: `${b.type}_end`, partial, contentIndex, content: b.type === "text" ? b.text : b.thinking });
		this.block = undefined;
	}
	private chunk(type: "text" | "thinking", delta: string) {
		const partial = this.assistant();
		if (this.block !== type) {
			this.endBlock(); this.block = type;
			partial.content.push(type === "text" ? { type, text: "" } : { type, thinking: "" });
			this.update({ type: `${type}_start`, partial, contentIndex: partial.content.length - 1 });
		}
		const bearer = this.opts.bridgeBearer;
		if (!bearer) { this.appendDelta(type, delta); return; }
		const safe = (this.deltaCarry + delta).replaceAll(bearer, "[redacted]");
		// Keep only the suffix that could still become a credential with the next ACP chunk.
		let hold = Math.min(bearer.length - 1, safe.length);
		while (hold > 0 && !safe.endsWith(bearer.slice(0, hold))) hold--;
		this.deltaCarry = hold ? safe.slice(-hold) : "";
		this.appendDelta(type, hold ? safe.slice(0, -hold) : safe);
	}
	private appendDelta(type: "text" | "thinking", delta: string) {
		if (!delta) return;
		const partial = this.state.streamingMessage!, contentIndex = partial.content.length - 1, b = partial.content[contentIndex]!;
		if (b.type === "text") b.text += delta;
		else if (b.type === "thinking") b.thinking += delta;
		this.update({ type: `${type}_delta`, partial, contentIndex, delta });
	}
	private finishAssistant(stopReason: StopReason, errorMessage?: string) {
		const m = this.assistant(); this.endBlock(); m.stopReason = stopReason;
		if (errorMessage) m.errorMessage = errorMessage;
		if (stopReason !== "toolUse") m.usage.totalTokens = this.used;
		this.record(m); this.state.streamingMessage = undefined; return m;
	}
	private flushCalls() {
		clearTimeout(this.flushTimer);
		if (!this.batch.length) return;
		this.previous = this.finishAssistant("toolUse");
		for (const call of this.batch) {
			this.state.pendingToolCalls.add(call.id); this.calls.set(call.id, { call, text: "" });
			this.emit({ type: "tool_execution_start", toolCallId: call.id, toolName: call.name, args: call.arguments });
		}
		this.batch = [];
	}
	private finishCall(id: string, isError: boolean, text: string) {
		const toolName = this.calls.get(id)!.call.name, content = [{ type: "text" as const, text }];
		this.state.pendingToolCalls.delete(id); this.calls.delete(id);
		this.emit({ type: "tool_execution_end", toolCallId: id, toolName, result: { content, details: {} }, isError });
		const message: ToolResultMessage = { role: "toolResult", toolCallId: id, toolName, content, isError, timestamp: Date.now() };
		this.results.push(message); this.emit({ type: "message_start", message }); this.record(message);
	}
	private advanceTurn() {
		if (!this.previous) return;
		this.emit({ type: "turn_end", message: this.previous, toolResults: this.results });
		this.results = []; this.previous = undefined; this.emit({ type: "turn_start" });
	}
	private onUpdate(method: string, params: Wire) {
		if (!this.accepting || method !== "session/update" || params.sessionId !== this.id) return;
		const u = params.update;
		if (!u) return;
		switch (u.sessionUpdate) {
			case "agent_message_chunk": case "agent_thought_chunk":
				this.flushCalls(); this.advanceTurn(); this.chunk(u.sessionUpdate === "agent_message_chunk" ? "text" : "thinking",
					u.content?.type === "text" ? u.content.text : `[${u.content?.type ?? "content"}]`); break;
			case "usage_update": if (Number.isFinite(u.used)) this.used = u.used; break;
			case "tool_call": {
				if (typeof u.toolCallId !== "string" || this.calls.has(u.toolCallId) || this.batch.some(c => c.id === u.toolCallId)) break;
				this.advanceTurn(); const m = this.assistant(); this.endBlock();
				const call: ToolCall = { type: "toolCall", id: u.toolCallId, name: u.kind ?? "tool",
					arguments: u.rawInput && typeof u.rawInput === "object" && !Array.isArray(u.rawInput) ? u.rawInput : { title: u.title ?? "" } };
				m.content.push(call); this.batch.push(call);
				clearTimeout(this.flushTimer); this.flushTimer = setTimeout(() => this.flushCalls(), 0);
				if (u.status === "completed" || u.status === "failed" || u.content?.length) this.toolUpdate(u);
				break;
			}
			case "tool_call_update": this.toolUpdate(u); break;
		}
	}
	private toolUpdate(u: Wire) {
		this.flushCalls(); const entry = this.calls.get(u.toolCallId);
		if (!entry) return;
		if (Array.isArray(u.content)) {
			const text = summary(u.content);
			entry.text = (this.opts.bridgeBearer ? text.replaceAll(this.opts.bridgeBearer, "[redacted]") : text).slice(0, 20000);
		}
		this.emit({ type: "tool_execution_update", toolCallId: u.toolCallId, toolName: entry.call.name, args: entry.call.arguments,
			partialResult: { content: [{ type: "text", text: entry.text }] } });
		if (u.status === "completed" || u.status === "failed") this.finishCall(u.toolCallId, u.status === "failed", entry.text);
	}
	private async incoming(method: string, params: Wire): Promise<Wire> {
		if (method !== "session/request_permission") throw new RpcError(-32601, "Method not found");
		const cancelled = { outcome: { outcome: "cancelled" } };
		const signal = this.controller?.signal;
		if (!signal || signal.aborted || !this.accepting || params.sessionId !== this.id) return cancelled;
		this.flushCalls();
		const { toolCall, options } = params;
		if (typeof toolCall?.toolCallId !== "string" || !Array.isArray(options) || !options.every(o => typeof o?.optionId === "string" && typeof o.name === "string" && typeof o.kind === "string")) return cancelled;
		let cancel!: () => void;
		const aborted = new Promise<null>(resolve => { cancel = () => resolve(null); });
		signal.addEventListener("abort", cancel, { once: true });
		try {
			const optionId = await Promise.race([aborted, this.opts.askPermission({ toolCallId: toolCall.toolCallId, title: toolCall.title ?? "Tool permission", options }, signal)]);
			return !signal.aborted && options.some(o => o.optionId === optionId) ? { outcome: { outcome: "selected", optionId } } : cancelled;
		} catch { return cancelled; }
		finally { signal.removeEventListener("abort", cancel); }
	}
	private async connect() {
		if (this.ready && this.rpc && !this.rpc.dead) return this.rpc;
		this.ready = false;
		this.lastPromptNote = undefined;
		const rpc = new AcpRpc(this.opts.launch, this.opts.cwd, (m, p) => this.onUpdate(m, p), (m, p) => this.incoming(m, p), this.opts.bridgeBearer);
		this.rpc = rpc;
		try {
			const init = await rpc.request("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: "pipaya", version: "1" } });
			if (init.protocolVersion !== 1) throw new Error("unsupported ACP protocol version");
			const params = { cwd: this.opts.cwd, mcpServers: this.opts.mcpServers };
			let opened: Wire | undefined;
			if (this.id && init.agentCapabilities?.loadSession) {
				try { opened = await rpc.request("session/load", { ...params, sessionId: this.id }); }
				catch (e) { if (!(e instanceof RpcError)) throw e; }
			}
			if (!opened) {
				opened = await rpc.request("session/new", params);
				if (typeof opened.sessionId !== "string" || !opened.sessionId) throw new Error("missing ACP session id");
				this.id = opened.sessionId;
			}
			this.options = readCatalog(opened);
			this.sent = {};
			if (this.options.models.length || this.options.efforts.length) this.opts.onCatalog?.(this.options);
			this.opts.onSessionId?.(this.id!); this.ready = true; return rpc;
		} catch (e) {
			await rpc.close();
			if (isAuthError(e)) throw new Error(notLoggedIn(this.opts.kind));
			throw e;
		}
	}
	/**
	 * Asks the CLI for the session's model and reasoning effort by the option ids it gave. Only what changed is sent, and
	 * a value the CLI no longer offers is an error the person sees (a different model would answer otherwise).
	 */
	private async applyChoices(rpc: AcpRpc) {
		const o = this.options;
		if (!o) return;
		const model = this.opts.modelValue;
		if (model && model !== this.sent.model && o.modelOption) {
			if (o.models.length && !o.models.some((m) => m.value === model)) throw new Error(`this account no longer offers the model "${model}"; pick another model`);
			if (o.modelOption === "set_model") await rpc.request("session/set_model", { sessionId: this.id, modelId: model });
			else this.absorb(await rpc.request("session/set_config_option", { sessionId: this.id, configId: o.modelOption, value: model }));
			this.sent.model = model;
		}
		const effort = effortFor(this.state.thinkingLevel, this.options?.efforts ?? []);
		if (effort && effort !== this.sent.effort && this.options?.effortOption) {
			this.absorb(await rpc.request("session/set_config_option", { sessionId: this.id, configId: this.options.effortOption, value: effort }));
			this.sent.effort = effort;
		}
	}
	/** A model change can change the efforts on offer: the CLI answers with its options again. */
	private absorb(res: Wire) {
		if (!Array.isArray(res?.configOptions)) return;
		const next = readCatalog(res);
		if (next.efforts.length || next.effortOption) this.options = { ...this.options!, efforts: next.efforts, effortOption: next.effortOption };
	}
	private async turn(message: AgentMessage) {
		this.used = 0; this.emit({ type: "turn_start" }); this.emit({ type: "message_start", message }); this.record(message);
		let reason: StopReason = "error", error: string | undefined;
		try {
			if (message.role !== "user") throw new Error("ACP prompts require a user message");
			const prompt = typeof message.content === "string" ? [{ type: "text", text: message.content }]
				: message.content.map(b => b.type === "image" ? { type: "image", data: b.data, mimeType: b.mimeType } : { type: "text", text: b.text });
			this.controller!.signal.throwIfAborted();
			const rpc = await this.connect(); this.controller!.signal.throwIfAborted();
			await this.applyChoices(rpc); this.controller!.signal.throwIfAborted();
			const note = this.opts.promptNote?.();
			// Automatic continuations must carry the objective even when it has not changed.
			const goalContinuation = prompt.some((part) => part.type === "text" && part.text === GOAL_NOTE);
			if (note && (goalContinuation || note !== this.lastPromptNote)) prompt.push({ type: "text", text: note });
			else if (!note && this.lastPromptNote) prompt.push({ type: "text", text: "The previous session goal is no longer active." });
			this.lastPromptNote = note;
			this.accepting = true;
			const res = await rpc.request("session/prompt", { sessionId: this.id, prompt });
			reason = stops[res.stopReason] ?? "error";
			if (reason === "error") error = res.stopReason === "refusal" ? "agent refused the prompt" : "unknown ACP stop reason";
		} catch (e) { error = isAuthError(e) ? notLoggedIn(this.opts.kind) : e instanceof Error ? e.message : "ACP request failed"; }
		finally { this.accepting = false; }
		if (this.controller!.signal.aborted) { reason = "aborted"; error = "aborted"; }
		this.flushCalls();
		for (const id of this.calls.keys()) this.finishCall(id, true, "interrupted");
		this.advanceTurn(); this.state.errorMessage = error;
		const final = this.finishAssistant(reason, error); this.emit({ type: "turn_end", message: final, toolResults: this.results }); this.results = [];
		return reason;
	}
	prompt(input: AgentMessage | AgentMessage[] | string, images: ImageContent[] = []): Promise<void> {
		if (this.disposed || this.state.isStreaming) return Promise.reject(new Error(this.disposed ? "ACP agent disposed" : "ACP agent already running"));
		const messages = typeof input === "string" ? [{ role: "user" as const, timestamp: Date.now(), content: images.length ? [{ type: "text" as const, text: input }, ...images] : input }]
			: Array.isArray(input) ? input : [input];
		if (!messages.length || messages.some(m => m.role !== "user")) return Promise.reject(new Error("ACP prompts require a user message"));
		this.state.isStreaming = true; this.controller = new AbortController();
		this.idle = Promise.resolve().then(async () => {
			this.runMessages = []; this.state.errorMessage = undefined; this.emit({ type: "agent_start" });
			this.queue.unshift(...messages);
			try {
				while (this.queue.length) {
					const reason = await this.turn(this.queue.shift()!);
					if (reason === "aborted" || reason === "error" || this.controller!.signal.aborted) { this.clearAllQueues(); break; }
				}
				this.emit({ type: "agent_end", messages: this.runMessages });
				await Promise.all(this.deliveries);
			} finally {
				clearTimeout(this.killTimer); this.killTimer = undefined; this.controller!.abort();
				this.controller = undefined; this.state.isStreaming = false;
			}
		});
		return this.idle;
	}
	get runSignal(): AbortSignal | undefined { return this.controller?.signal; }
	abort() {
		if (!this.controller || this.controller.signal.aborted) return;
		this.controller.abort(); this.clearAllQueues();
		if (this.accepting) void this.rpc?.notify("session/cancel", { sessionId: this.id }).catch(() => {});
		// still starting (initialize / session/new): nothing to cancel yet, so stop the process now instead of in 5s
		else void this.rpc?.close();
		this.killTimer = setTimeout(() => { void this.rpc?.close(); }, 5000);
	}
	followUp(msg: AgentMessage) { this.queue.push(msg); }
	steer(msg: AgentMessage) { this.followUp(msg); }
	clearAllQueues() { this.queue.length = 0; this.steeringQueue.messages.length = 0; }
	hasQueuedMessages() { return this.queue.length > 0; }
	waitForIdle() { return this.idle; }
	continue() { return Promise.resolve(); }
	async dispose() {
		this.disposed = true; this.abort(); await this.rpc?.close(); await this.idle; this.listeners.clear();
	}
}

/** Some adapters refuse `session/new` without a login, others only the first prompt: both read the same to the person. */
const isAuthError = (e: unknown) => e instanceof RpcError && (e.code === -32000 || /auth/i.test(e.message)) && /authenticat|log ?in|not logged/i.test(e.message);
const notLoggedIn = (kind: string) => `${kind} profile is not logged in; log it in under Settings → Agent → Agent CLIs`;
