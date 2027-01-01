import type { AgentEvent, AgentMessage, AgentState } from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, AssistantMessageEvent, ImageContent, Model, StopReason, ToolCall, ToolResultMessage, Usage } from "@earendil-works/pi-ai";
import { acpProfileOf } from "../agent-family.ts";
import { badRequest, conflict } from "../errors.ts";
import { GOAL_NOTE, questionNotices, skipQuestionNotice } from "../session-helpers.ts";
import { bridgeToolName, newCodexBridgeName } from "./bridge.ts";
import { effortFor, isAuthError, readCatalog, type AcpCatalog, type AcpProbeHealth } from "./catalog.ts";
import { classifyAcpFailure, quotaNotice, type AcpFailure, type AcpLimitMark } from "./failover.ts";
import type { AcpState } from "./live-state.ts";
import { CodexOutcomes, explicitOutput, finalStatus, mergeTool, parentCall } from "./native-tools.ts";
import { commandFailed, contentText, createReplay, mapTool, newTurns, type AcpCallEntry, type ReplayedTurn } from "./transcript.ts";
import type { AcpAgentKind } from "./profiles.ts";
import { AcpRpc, RpcError, type Wire } from "./rpc.ts";

/** Use the CLI's raw ID, never a profile or a routing placeholder. */
export function concreteCliModel(id?: string): string | undefined {
	if (!id || id.trim() !== id || /(?:^|\/)(?:auto(?:matic)?|default|router|unknown|\*)$/i.test(id)) return;
	return id;
}

/** After a stop, how long the run waits for the CLI to confirm it before it ends anyway. */
const STOP_GRACE_MS = 500;
/** After a stop, how long the CLI has to finish cancelling before its process is closed. */
const CANCEL_KILL_MS = 5000;

/** One of pipaya's tools with its arguments, as the bridge ran it and as the CLI reports it (keys in a fixed order). */
function bridgeKey(name: string, args: unknown): string {
	const sorted = (v: unknown): unknown => Array.isArray(v) ? v.map(sorted)
		: v && typeof v === "object" ? Object.fromEntries(Object.keys(v).filter((k) => k !== "acpParentId" && k !== "acpTitle").sort().map((k) => [k, sorted((v as Record<string, unknown>)[k])])) : v;
	return `${name}\n${JSON.stringify(sorted(args))}`;
}

/** Progress-only patches commonly retain the same large diff or tool input. Object keys are in JSON
 * order; fall back to the original serialized comparison when any nested value was rebuilt. */
function sameArguments(a: ToolCall["arguments"], b: ToolCall["arguments"]) {
	const keys = Object.keys(a), other = Object.keys(b);
	if (keys.length === other.length && keys.every((key, i) => key === other[i] && a[key] === b[key])) return true;
	return JSON.stringify(a) === JSON.stringify(b);
}

type ImportCursor = { prompts: string[]; sameConversation: boolean };
export type { AcpAgentKind } from "./profiles.ts";
export type AcpMcpServer =
	| { type: "http"; name: string; url: string; headers: { name: string; value: string }[] }
	| { name: string; command: string; args: string[]; env: { name: string; value: string }[] };
export interface AcpPermissionRequest {
	toolCallId: string; title: string; options: { optionId: string; name: string; kind: string }[];
	/** The one absolute file an Antigravity call only reads (see singleRead); unset for anything else. */
	readPath?: string;
	/** An exact bridge-tool identity on the permission request, consistent with any earlier call report. */
	bridgeTool?: string;
}
/** A carried-over conversation could not be reopened; the session's next send tries again. */
export class AcpResumeError extends Error {}

type AcpConnection = { rpc: AcpRpc; replay?: ReplayedTurn[] };

/** Durations and categories only: no account, path, message or MCP data. */
export interface AcpTurnTiming {
	kind: AcpAgentKind;
	connection: "new" | "resume" | "reused";
	output: "text" | "thinking" | "tool";
	standby: boolean;
	initializeMs: number;
	openMs: number;
	setupWaitMs: number;
	firstOutputMs: number;
}

export interface AcpAgentOptions {
	setupTimeoutMs?: number;
	/** One account slot per prompt, including follow-ups; warming a CLI takes none. */
	acquireTurn?: (signal: AbortSignal) => Promise<() => void>;
	onTurnTiming?: (timing: AcpTurnTiming) => void;
	sessionId: string; cwd: string; kind: AcpAgentKind;
	launch: { command: string; args: string[]; env: Record<string, string> };
	model: Model<Api>; messages: AgentMessage[]; mcpServers: AcpMcpServer[]; resumeSessionId?: string;
	/** The CLI's own model value to run on (from the model id); unset = the CLI's default. */
	modelValue?: string;
	bridgeInstructions?: () => string;
	modelInstructions?: (id: string) => string;
	expectBridge?: boolean;
	codexBridge?: Extract<AcpMcpServer, { command: string }>;
	promptNote?: () => string | null;
	beforeStart?: () => void | Promise<void>;
	takeStandby?: () => AcpRpc | undefined;
	onDropQueued?: () => void;
	guardDispatch?: () => void;
	bridgeBearer?: string;
	onSessionId?: (acpSessionId: string) => void;
	/**
	 * The stored conversation must be reopened with `session/load`: a failure is an error, never a quiet `session/new`
	 * (a conversation carried over from the retired terminal mode).
	 */
	mustResume?: () => boolean;
	/** What the CLI offered when the session opened (models, efforts). */
	onState?: (acp: AcpState) => void;
	archivedCalls?: (ids: string[]) => AgentMessage[];
	onToolCallChanged?: (message: AssistantMessage | ToolResultMessage, revisedCall?: ToolCall) => void;
	/** `fresh`: read from a new conversation before any choice was sent, so `currentModel` is the CLI's own default. */
	onCatalog?: (catalog: Omit<AcpCatalog, "fetchedAt">, fresh?: boolean) => void;
	/** Whether the CLI started and answered (ok), says it is not logged in (auth), or failed to start or died (fault). */
	onHealth?: (health: AcpProbeHealth) => void;
	/**
	 * A turn failed: why, as far as switching accounts goes (a spent usage limit, a lost login, anything else).
	 * `retryable` is false when the turn already tried a tool: it must not be re-run automatically on another account.
	 */
	onTurnFailure?: (failure: AcpFailure, retryable: boolean) => void;
	/** A turn failed this way: keep the messages queued behind it (true) for the account the chat switches to, instead of dropping them. */
	holdQueueOn?: (failure: AcpFailure) => boolean;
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
/** Picker ids for the values of a CLI's separate plan switch (Codex `collaboration_mode`); never a CLI's own mode id. */
export const COLLAB_PREFIX = "pipaya-collab:";
/** Modes that drop every approval and the sandbox: Claude `bypassPermissions` / `dontAsk`, Codex `agent-full-access`. */
export const isElevatedMode = (id: string) => /^(bypassPermissions|dontAsk|agent-full-access|yolo)$/i.test(id) || /full[-_ ]?access|bypass|danger/i.test(id);
const emptyUsage = (): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
/** Only explicit per-prompt counters, never the rolling usage_update context gauge. */
function promptUsage(raw?: Wire): Usage | undefined {
	if (!raw) return;
	const { inputTokens: input, outputTokens: output, cachedReadTokens: cacheRead = 0, cachedWriteTokens: cacheWrite = 0 } = raw;
	if (![input, output, cacheRead, cacheWrite].every(n => Number.isSafeInteger(n) && n >= 0)) return;
	const totalTokens = input + output + cacheRead + cacheWrite;
	if (!Number.isSafeInteger(totalTokens) || totalTokens <= 0 || raw.totalTokens !== totalTokens) return;
	return { ...emptyUsage(), input, output, cacheRead, cacheWrite, totalTokens };
}
// Bound retained history, not the number of token deltas. Fail an oversized import explicitly,
// never mark a prefix as the full conversation.
const REPLAY_MESSAGES = 50_000;
const REPLAY_BLOCKS = 100_000;
const REPLAY_BYTES = 128 * 1024 * 1024;
const stops: Record<string, StopReason> = { end_turn: "stop", max_tokens: "length", max_turn_requests: "length", refusal: "error", cancelled: "aborted" };
type Listener = (event: AgentEvent, signal: AbortSignal) => void | Promise<void>;

/**
 * The one file a call only reads, when nothing about it is ambiguous: the reported call and the permission request both
 * say `read` (the request may leave it out), every path either names is the same absolute path, with no `..` step.
 * Anything else (several files, a relative path, a request that says something different) gives undefined.
 */
export function singleRead(reported: Wire | undefined, asked: Wire): string | undefined {
	if (reported?.kind !== "read" || (asked.kind !== undefined && asked.kind !== "read")) return undefined;
	const paths = new Set<unknown>();
	for (const w of [reported, asked]) {
		if (w.locations !== undefined) {
			if (!Array.isArray(w.locations)) return undefined;
			for (const l of w.locations) paths.add(l?.path);
		}
		for (const raw of [w.rawInput, w.args]) {
			if (raw === undefined || raw === null) continue;
			if (typeof raw !== "object") return undefined;
			for (const key of ["path", "file_path", "absolute_path", "paths", "file_paths", "AbsolutePath"]) if (key in raw) paths.add(raw[key]);
		}
	}
	if (paths.size !== 1) return undefined;
	const [path] = paths;
	return typeof path === "string" && path.startsWith("/") && !path.split("/").includes("..") ? path : undefined;
}

type CompletedWait = { senderThreadId: string; receiverThreadIds: string[]; message: WeakRef<AssistantMessage>; result: WeakRef<ToolResultMessage> };

export class AcpAgent {
	readonly state: State;
	private listeners = new Set<Listener>();
	private deliveries = new Set<Promise<void>>();
	private rpc?: AcpRpc;
	private id?: string;
	private ready = false;
	private opening?: Pick<AcpTurnTiming, "connection" | "standby" | "initializeMs" | "openMs">;
	private pendingTiming?: { sent: number; setupWaitMs: number };
	private lastBridgeInstructions?: string;
	private bridgeSeen = false;
	/** Called only by authenticated tools/list or tools/call on this live session. */
	bridgeAttached() {
		this.bridgeSeen = true;
		if (this.liveState?.bridgeWarning) this.patchState({ bridgeWarning: undefined });
	}
	private checkBridge() {
		if (this.opts.expectBridge === undefined || this.bridgeSeen || this.liveState?.bridgeWarning) return;
		const bridgeWarning = this.opts.expectBridge ? "not_listed" : "unavailable";
		this.patchState({ bridgeWarning });
		this.opts.log?.(`ACP session ${this.opts.sessionId}: pipaya MCP ${bridgeWarning}`);
	}
	private lastPromptNote?: string | null;
	private accepting = false;
	private disposed = false;
	private ending = false;
	get finishing() { return this.ending; }
	private controller?: AbortController;
	private idle: Promise<void> = Promise.resolve();
	/** Same shape as pi Agent's queues: SessionManager lists and takes back queued messages through `followUpQueue.messages`. */
	readonly followUpQueue: { messages: AgentMessage[] } = { messages: [] };
	/** Steers go to the front of the follow-up queue and stop the running turn at the next safe point (see steer); kept empty for SessionManager's lookups. */
	readonly steeringQueue: { messages: AgentMessage[] } = { messages: [] };
	private get queue(): AgentMessage[] { return this.followUpQueue.messages; }
	/** What a stopped run left behind (a prompt being cancelled, a start being torn down): the CLI is not used before it ends. */
	private winding?: Promise<void>;
	/** The process a stop closed while it was starting: its failure is expected, also when it shows after the run ended. */
	private stoppedRpc?: AcpRpc;
	private runMessages: AgentMessage[] = [];
	private block?: "text" | "thinking";
	private deltaCarry = "";
	private batch: ToolCall[] = [];
	private flushTimer?: ReturnType<typeof setTimeout>;
	private calls = new Map<string, AcpCallEntry>();
	// A CLI can return from prompt before its final tool update. Keep just the last few
	// unresolved cards until the next prompt; some adapters reuse the same IDs per turn.
	private readonly interrupted = new Map<string, AcpCallEntry>();
	private readonly completedWaits = new Map<string, CompletedWait>();
	private codex = new CodexOutcomes();
	/** Calls first seen in a permission request: the CLI's later `tool_call` for them updates the card instead of being dropped. */
	private askedFirst = new Set<string>();
	private liveState?: AcpState;
	/** Only the grant is connection-local. New agents restore the chat's restriction. */
	private approval?: "ask" | "deny" | "once";
	get explicitAsk() { return this.approval === "ask"; }
	get cliApproval() {
		if (this.approval === "deny") return "deny";
		return this.ready && this.rpc && !this.rpc.dead && this.approval === "once" ? "once" : "ask";
	}
	restoreCliRestriction(value: "ask" | "deny") { this.approval = value; }
	setCliApproval(value: "ask" | "deny" | "once", persist: (restriction: "ask" | "deny") => void) {
		if (!this.ready || !this.rpc || this.rpc.dead) throw conflict("the agent CLI is not open anymore");
		persist(value === "once" ? "ask" : value);
		this.approval = value;
	}
	private modeOption?: string;
	/** The CLI's own permission mode, and its separate plan switch (Codex `collaboration_mode`) when it has one. */
	private permissionMode: string | null = null;
	private collab?: { id: string; base: string; current: string };
	private openingState?: Map<string, Wire>;
	/** The conversation updates a `session/load` replays while this connect opens it (none for `session/new`). */
	private replaying?: (u: Wire) => void;
	private connecting?: Promise<AcpConnection>;
	get acpState() { return this.ready && this.rpc && !this.rpc.dead ? this.liveState : undefined; }
	private turnController?: AbortController;
	get turnSignal() { return this.turnController?.signal; }
	private previous?: AssistantMessage;
	private results: ToolResultMessage[] = [];
	private contextUsed?: number;
	/** The CLI's model/effort options as this session opened, and the values last sent, so a change goes out once. */
	private options?: Omit<AcpCatalog, "fetchedAt">;
	get instructionModel() { return this.acpState && concreteCliModel(this.options?.currentModel); }
	/** Captured at each turn boundary; a switch while streaming must not relabel the answer already in progress. */
	private nextModel?: { model: Model<Api>; value: string };
	selectNextModel(model: Model<Api>, value: string) { this.nextModel = { model, value }; }
	private reportModel() {
		const id = this.options?.currentModel;
		this.patchState({ model: id ? { id, name: this.options?.models.find(m => m.value === id)?.name || id } : undefined });
	}
	private sent: { model?: string; effort?: string; fast?: boolean } = {};
	/** The session's speed: `priority` turns the CLI's fast mode on, `default` off, null leaves the CLI's own setting. */
	serviceTier: string | null = null;

	/** Why the last turn failed, when it did (cleared by a turn that did not fail). */
	private sawTool = false;
	private lastFailure?: AcpFailure;
	private codexBridgeName?: string;
	// Restore both the permission mode and the independent collaboration/plan mode before sending any text.
	get executionModes() { return { permission: this.permissionMode, current: this.liveState?.currentMode ?? null }; }
	/** Context for a new account, sent with its first non-expired prompt but not stored in the transcript. */
	handoffOnNextPrompt?: (message: AgentMessage) => string;
	restoreOnNextPrompt?: { permission: string | null; current: string | null };
	/** After a permanent move: only a user mode selection or a successful safe resume clears the fence. */
	homeModeChecked?: () => void;
	private async restoreModes() {
		const required = this.restoreOnNextPrompt;
		if (!required) return;
		for (const mode of [required.permission, required.current]) if (mode && this.acpState?.currentMode !== mode) await this.applyMode(mode);
		if (required.permission !== this.permissionMode || required.current !== (this.acpState?.currentMode ?? null)) throw new Error("cannot restore the previous CLI execution mode; review the mode before continuing");
		this.restoreOnNextPrompt = undefined;
	}
	get kind(): AcpAgentKind { return this.opts.kind; }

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
	/** Measure actual output rather than setup events, empty frames or the CLI's config updates. */
	private firstOutput(output: AcpTurnTiming["output"]) {
		if (!this.pendingTiming) return;
		const { sent, setupWaitMs } = this.pendingTiming;
		const timing: AcpTurnTiming = {
			kind: this.kind, output, setupWaitMs, firstOutputMs: Math.round(performance.now() - sent),
			...(this.opening ?? { connection: "reused", standby: false, initializeMs: 0, openMs: 0 }),
		};
		this.pendingTiming = this.opening = undefined;
		try { this.opts.onTurnTiming?.(timing); } catch { /* diagnostics cannot interrupt the stream */ }
	}
	private appendDelta(type: "text" | "thinking", delta: string) {
		if (!delta) return;
		this.firstOutput(type);
		const partial = this.state.streamingMessage!, contentIndex = partial.content.length - 1, b = partial.content[contentIndex]!;
		if (b.type === "text") b.text += delta;
		else if (b.type === "thinking") b.thinking += delta;
		this.update({ type: `${type}_delta`, partial, contentIndex, delta });
	}
	private finishAssistant(stopReason: StopReason, errorMessage?: string, failure?: AcpFailure, ranTools = false, usage?: Usage) {
		const m = this.assistant(); this.endBlock(); m.stopReason = stopReason;
		if (usage) m.usage = usage;
		if (errorMessage) m.errorMessage = errorMessage;
		// the apps offer to go on with another model when the account's limit is what stopped the reply; `ranTools`: the
		// turn had tried tools, so it was not re-run on another account (what took effect is for the person to check)
		if (failure?.kind === "limit") (m as AssistantMessage & { pipayaLimit?: AcpLimitMark }).pipayaLimit = { ...(failure.resetsAt ? { resetsAt: failure.resetsAt } : {}), ...(ranTools ? { ranTools: true } : {}) };
		// usage_update.used is a context snapshot, not per-request usage. Summing it over turns
		// would repeatedly charge the entire history against goal budgets.
		if (stopReason !== "toolUse" && this.contextUsed !== undefined) {
			(m as AssistantMessage & { acpContextTokens?: number }).acpContextTokens = this.contextUsed;
		}
		this.record(m); this.state.streamingMessage = undefined; return m;
	}
	/**
	 * A turn that ended normally whose closing reply is nothing but the CLI's "limit spent" notice (Antigravity writes it
	 * as text): the notice leaves the reply and the turn counts as failed on the account's limit.
	 */
	private quotaReply(): { text: string; failure: AcpFailure } | undefined {
		const m = this.state.streamingMessage;
		if (!m || this.batch.length) return undefined;
		this.endBlock();
		if (!m.content.length || m.content.some((b) => b.type !== "text" && b.type !== "thinking")) return undefined;
		const text = m.content.map((b) => (b.type === "text" ? b.text : "")).join("").trim();
		const failure = quotaNotice(text);
		if (!failure) return undefined;
		m.content = m.content.filter((b) => b.type !== "text");
		return { text: text.replace(/^⚠\uFE0F?\s*/, ""), failure };
	}
	private flushCalls() {
		clearTimeout(this.flushTimer);
		this.flushTimer = undefined;
		if (!this.batch.length) return;
		this.previous = this.finishAssistant("toolUse");
		for (const call of this.batch) {
			this.state.pendingToolCalls.add(call.id);
			this.emit({ type: "tool_execution_start", toolCallId: call.id, toolName: call.name, args: call.arguments });
			const model = this.bridgeModel(call);
			if (model) this.emit({ type: "tool_execution_update", toolCallId: call.id, toolName: call.name, args: call.arguments, partialResult: { content: [], details: model } });
		}
		this.batch = [];
	}
	private finishCall(id: string, isError: boolean) {
		const entry = this.calls.get(id)!;
		this.editPreviews.delete(entry);
		const { call, content, details } = mapTool(id, entry.wire, this.state.model.provider, this.codexBridgeName);
		isError ||= commandFailed(details);
		this.state.pendingToolCalls.delete(id); this.askedFirst.delete(id);
		this.emit({ type: "tool_execution_end", toolCallId: id, toolName: call.name, result: { content, details }, isError });
		const message: ToolResultMessage = { role: "toolResult", toolCallId: id, toolName: call.name, content, details, isError, timestamp: Date.now() };
		entry.result = message;
		this.results.push(message); this.emit({ type: "message_start", message }); this.record(message);
		// the last running tool just ended: a waiting steer can take over now
		if (this.yieldFor) queueMicrotask(() => this.maybeYield());
	}
	private advanceTurn() {
		if (!this.previous) return;
		this.emit({ type: "turn_end", message: this.previous, toolResults: this.results });
		this.results = []; this.previous = undefined; this.emit({ type: "turn_start" });
	}
	private patchState(patch: Partial<AcpState>) {
		const next = { modes: [], currentMode: null, commands: [], plan: [], ...this.liveState, ...patch };
		if (JSON.stringify(next) === JSON.stringify(this.liveState)) return;
		this.liveState = next;
		this.opts.onState?.(next);
	}
	private modesFrom(res: Wire): Pick<AcpState, "modes" | "currentMode"> {
		const options: Wire[] = Array.isArray(res.configOptions) ? res.configOptions : [];
		const mode = options.find(o => o?.category === "mode" && o.type === "select" && typeof o.id === "string" && Array.isArray(o.options));
		this.modeOption = mode?.id;
		const available: Wire[] = mode ? mode.options.flatMap((o: Wire) => Array.isArray(o?.options) ? o.options : [o])
			: Array.isArray(res.modes?.availableModes) ? res.modes.availableModes : [];
		const modes = available.flatMap(o => {
			const id = mode ? o?.value : o?.id;
			return typeof id === "string" && id ? [{ id, name: typeof o.name === "string" ? o.name : id,
				...(typeof o.description === "string" ? { description: o.description } : {}), ...(isElevatedMode(id) ? { elevated: true } : {}) }] : [];
		});
		const current = mode ? mode.currentValue : res.modes?.currentModeId;
		this.permissionMode = typeof current === "string" ? current : null;
		// Codex keeps "plan" apart from its permission modes (category collaboration_mode): offered in the same picker,
		// so every CLI shows Plan in one place. Picking a permission mode again leaves plan.
		const collab = options.find(o => o?.category === "collaboration_mode" && o.type === "select" && typeof o.id === "string" && Array.isArray(o.options));
		this.collab = undefined;
		if (collab) {
			const values: Wire[] = collab.options.flatMap((o: Wire) => Array.isArray(o?.options) ? o.options : [o]).filter((o: Wire) => typeof o?.value === "string" && o.value);
			const base = values.some(o => o.value === "default") ? "default" : values[0]?.value;
			if (typeof base === "string") {
				this.collab = { id: collab.id, base, current: typeof collab.currentValue === "string" ? collab.currentValue : base };
				for (const o of values) if (o.value !== base) modes.push({ id: COLLAB_PREFIX + o.value, name: typeof o.name === "string" ? o.name : o.value,
					...(typeof o.description === "string" ? { description: o.description } : {}) });
			}
		}
		const shown = this.collab && this.collab.current !== this.collab.base ? COLLAB_PREFIX + this.collab.current : this.permissionMode;
		return { modes, currentMode: shown };
	}
	private changingMode?: Promise<void>;
	get preparing() { return !!this.winding || !!this.connecting || !!this.choosing || !!this.changingMode; }
	async setMode(modeId: string): Promise<void> {
		// Don't issue a setup request behind a prompt that could be waiting for user input.
		if (this.state.isStreaming || this.changingMode) throw conflict("wait for the current CLI operation to finish before changing mode");
		this.changingMode = this.applyMode(modeId);
		try {
			await this.changingMode;
			if (this.homeModeChecked) {
				this.homeModeChecked();
				this.homeModeChecked = this.restoreOnNextPrompt = undefined;
			}
		} finally { this.changingMode = undefined; }
	}
	private async applyMode(modeId: string): Promise<void> {
		if (this.winding) await this.winding;
		const rpc = this.rpc;
		const state = this.acpState;
		if (!rpc || !state) throw conflict("the agent CLI is not open yet");
		if (rpc.dead) throw conflict("the agent CLI is not open anymore");
		if (!state.modes.some(m => m.id === modeId)) throw badRequest("unknown ACP mode");
		const collab = this.collab;
		if (collab && modeId.startsWith(COLLAB_PREFIX)) {
			this.absorb(await rpc.request("session/set_config_option", { sessionId: this.id, configId: collab.id, value: modeId.slice(COLLAB_PREFIX.length) }));
			if (rpc.dead) throw conflict("the agent CLI is not open anymore");
			return;
		}
		if (collab && collab.current !== collab.base) {
			this.absorb(await rpc.request("session/set_config_option", { sessionId: this.id, configId: collab.id, value: collab.base }));
			if (rpc.dead) throw conflict("the agent CLI is not open anymore");
			if (modeId === this.permissionMode) return;
		}
		if (this.modeOption) {
			const result = await rpc.request("session/set_config_option", { sessionId: this.id, configId: this.modeOption, value: modeId });
			if (rpc.dead) throw conflict("the agent CLI is not open anymore");
			this.absorb(result);
		} else {
			await rpc.request("session/set_mode", { sessionId: this.id, modeId });
			if (rpc.dead) throw conflict("the agent CLI is not open anymore");
			this.permissionMode = modeId;
			this.patchState({ currentMode: modeId });
		}
	}
	private onUpdate(method: string, params: Wire) {
		if (this.disposed || method !== "session/update") return;
		if (!this.ready) {
			// Keep only the newest command/mode updates on open; the transcript replay is kept apart for `open()`.
			const kind = params.update?.sessionUpdate;
			if (kind === "available_commands_update" || kind === "current_mode_update") this.openingState?.set(kind, params);
			else if (params.sessionId === this.id && params.update) this.replaying?.(params.update);
			return;
		}
		if (params.sessionId !== this.id) return;
		const u = params.update;
		if (!u) return;
		switch (u.sessionUpdate) {
			case "current_mode_update":
				if (typeof u.currentModeId !== "string") return;
				this.permissionMode = u.currentModeId;
				// Codex plan stays shown while its permission mode changes underneath
				if (!this.collab || this.collab.current === this.collab.base) this.patchState({ currentMode: u.currentModeId });
				return;
			case "available_commands_update":
				if (Array.isArray(u.availableCommands)) this.patchState({ commands: u.availableCommands.flatMap((c: Wire) => {
					if (typeof c?.name !== "string" || !c.name.replace(/^\//, "")) return [];
					const hint = c.input?.hint;
					return [{ name: c.name.replace(/^\//, ""), description: typeof c.description === "string" ? c.description : "",
						...(typeof hint === "string" ? { hint } : {}) }];
				}) });
				return;
			case "plan":
				if (Array.isArray(u.entries)) this.patchState({ plan: u.entries.flatMap((e: Wire) =>
					typeof e?.content === "string" && ["pending", "in_progress", "completed"].includes(e.status)
						? [{ content: e.content, status: e.status, ...(typeof e.priority === "string" ? { priority: e.priority } : {}) }] : []) });
				return;
			case "usage_update":
				if (Number.isSafeInteger(u.used) && u.used >= 0) {
					if (this.accepting) this.contextUsed = u.used;
					if (Number.isFinite(u.size)) this.patchState({ context: { used: u.used, size: u.size } });
				}
				return;
			case "config_option_update": this.absorb(u); return;
		}
		if (this.kind === "codex" && u.sessionUpdate === "tool_call_update") {
			const wait = this.completedWaits.get(u.toolCallId);
			if (wait) {
				this.updateCompletedWait(u, wait);
				return;
			}
		}
		if (!this.accepting) {
			// A late result may repair an existing card, never start another turn or run a tool.
			if (u.sessionUpdate === "tool_call_update") {
				const id = u.toolCallId;
				const late = this.interrupted.get(id);
				if (late) {
					// Content and status can be sent in either order. Do not turn an interrupted
					// card into a success merely because a progress patch arrived.
					const patch = finalStatus(u.status) ? u : { ...u, status: late.wire.status };
					this.calls.set(id, late);
					try { this.toolUpdate(patch); } finally { this.calls.delete(id); }
				} else if (this.calls.has(id)) this.toolUpdate(u);
			}
			return;
		}
		if (parentCall(u) && (u.sessionUpdate === "agent_message_chunk" || u.sessionUpdate === "agent_thought_chunk")) return;
		switch (u.sessionUpdate) {
			case "agent_message_chunk": case "agent_thought_chunk":
				this.flushCalls(); this.advanceTurn(); this.chunk(u.sessionUpdate === "agent_message_chunk" ? "text" : "thinking", contentText(u.content)); break;
			case "tool_call": this.addCall(u); break;
			case "tool_call_update": if (this.calls.has(u.toolCallId)) this.toolUpdate(u); else this.addCall(u); break;
		}
	}
	private addCall(u: Wire, asked = false) {
		if (typeof u.toolCallId !== "string") return;
		if (this.calls.has(u.toolCallId)) {
			// the CLI reports a call it asked about first: what it says now fills in the card made for the question
			this.askedFirst.delete(u.toolCallId); this.toolUpdate(u);
			return;
		}
		this.firstOutput("tool");
		this.sawTool = true;
		if (asked) this.askedFirst.add(u.toolCallId);
		this.advanceTurn(); const m = this.assistant(); this.endBlock();
		if (this.kind === "codex") u = this.codex.withParent(u);
		const wire = mergeTool(this.state.model.provider, {}, u);
		const { call } = mapTool(u.toolCallId, wire, this.state.model.provider, this.codexBridgeName);
		this.calls.set(call.id, { call, wire, message: m, turn: this.turnId });
		m.content.push(call); this.batch.push(call);
		// Adjacent calls in one frame share a bubble; later frames must not postpone it indefinitely.
		this.flushTimer ??= setTimeout(() => this.flushCalls(), 0);
		if (finalStatus(u.status) || u.content?.length || u.rawOutput != null) this.toolUpdate(u);
		else if (this.kind === "codex") this.observeCodex(u);
	}
	/**
	 * A card made only for a permission question that was refused or cancelled closes at once: the CLI will not run or report
	 * that call, and an open card would end the turn as "interrupted". An allowed one stays open for the CLI to report as it runs.
	 */
	private settleRefused(id: string) {
		const entry = this.calls.get(id);
		if (!entry || !this.askedFirst.has(id)) return;
		entry.wire = { ...entry.wire, status: "failed", content: [{ type: "content", content: { type: "text", text: "not allowed" } }] };
		this.finishCall(id, true);
	}
	private observeCodex(u: Wire) {
		this.codex.observe(u, (id, patch) => {
			if (!patch.codexParentId) { this.toolUpdate({ toolCallId: id, ...patch }, false); return; }
			// Reparenting revises the call, not the child's already finished report.
			const entry = this.calls.get(id);
			if (!entry || id === patch.codexParentId || parentCall(entry.wire)) return;
			this.editPreviews.delete(entry);
			entry.wire.codexParentId = patch.codexParentId;
			entry.call.arguments.acpParentId = patch.codexParentId;
			this.opts.onToolCallChanged?.(entry.message, entry.call);
		});
	}
	// Until completion a diff already supplies the visible report. A later status/rawOutput
	// patch cannot change its arguments or preview. Reuse only for that exact shape;
	// a new diff, metadata, parent or location always goes through the normal mapper.
	private readonly editPreviews = new WeakMap<AcpCallEntry, ReturnType<typeof mapTool>>();
	private toolUpdate(u: Wire, observe = true) {
		this.flushCalls(); const entry = this.calls.get(u.toolCallId);
		if (!entry) return;
		const previous = entry.wire;
		entry.wire = mergeTool(this.state.model.provider, previous, u);
		if (this.kind === "codex") entry.wire = this.codex.withParent(entry.wire);
		// A sparse replay may have older/empty output. Keep the stored blocks until the CLI
		// actually sends new output (mergeTool may reject a native task's input preview).
		if (entry.keepStoredReport && (explicitOutput(u) || u.content?.length && entry.wire.content === u.content)) entry.keepStoredReport = false;
		const preview = this.editPreviews.get(entry);
		const reuse = preview && !entry.result && entry.wire.content === previous.content &&
			entry.wire.codexParentId === previous.codexParentId && Object.keys(u).every(k =>
				k === "sessionUpdate" || k === "toolCallId" || k === "status" || k === "rawOutput");
		const mapped = reuse ? preview : mapTool(u.toolCallId, entry.wire, this.state.model.provider, this.codexBridgeName, entry.keepStoredReport ? entry.result?.content : undefined);
		if (!reuse) {
			if (preview) this.editPreviews.delete(entry);
			if (!entry.result && mapped.call.name === "edit" && entry.wire.kind === "edit" && entry.wire.content?.[0]?.type === "diff") {
				this.editPreviews.set(entry, mapped);
			}
		}
		const { call, content } = mapped;
		const acpDetails = reuse ? { acp: { ...mapped.details.acp, status: typeof entry.wire.status === "string" ? entry.wire.status : "pending" } } : mapped.details;
		// a card that got a pipaya tool's own details (a subagent's usage) keeps them: a later CLI update only renews `acp`
		const details = entry.pipayaDetails ? { ...entry.pipayaDetails, ...acpDetails } : acpDetails;
		const revised = !reuse && (call.name !== entry.call.name || !sameArguments(call.arguments, entry.call.arguments));
		if (revised) {
			Object.assign(entry.call, call);
			this.opts.onToolCallChanged?.(entry.message, call);
		}
		if (entry.result) {
			const isError = entry.wire.status === "failed" || commandFailed(acpDetails);
			if (entry.result.isError !== isError || entry.result.toolName !== call.name || JSON.stringify(content) !== JSON.stringify(entry.result.content) || JSON.stringify(details) !== JSON.stringify(entry.result.details)) {
				Object.assign(entry.result, { toolName: call.name, content, details, isError });
				this.opts.onToolCallChanged?.(entry.result);
			}
		} else {
			const model = this.bridgeModel(call);
			// The durable start already carried the arguments. Progress must not resend a multi-MiB
			// patch on every tick. Refinements still carry the new name and complete arguments.
			this.emit({ type: "tool_execution_update", toolCallId: u.toolCallId, toolName: call.name, args: revised ? call.arguments : undefined,
				partialResult: { content, details: model ? { ...details, ...model } : details } });
			if (finalStatus(entry.wire.status)) this.finishCall(u.toolCallId, entry.wire.status === "failed");
		}
		if (observe && this.kind === "codex") {
			this.observeCodex(entry.wire);
			if (entry.result && entry.wire.title === "wait" && (entry.wire.status === "completed" || this.completedWaits.has(u.toolCallId))) this.compactWait(u.toolCallId, entry);
		}
	}
	// A duplicate permission request must not close the card belonging to the first waiter.
	private readonly permissionWaits = new Set<string>();
	private async incoming(method: string, params: Wire): Promise<Wire> {
		if (method !== "session/request_permission") throw new RpcError(-32601, "Method not found");
		const cancelled = { outcome: { outcome: "cancelled" } };
		const signal = this.turnSignal;
		if (!signal || signal.aborted || !this.accepting || params.sessionId !== this.id) return cancelled;
		const { toolCall, options } = params;
		if (typeof toolCall?.toolCallId !== "string" || !Array.isArray(options) || !options.every(o => typeof o?.optionId === "string" && typeof o.name === "string" && typeof o.kind === "string")) return cancelled;
		if (new Set(options.map((o) => o.optionId)).size !== options.length) return cancelled;
		if (this.permissionWaits.has(toolCall.toolCallId)) return cancelled;
		const reported = this.calls.get(toolCall.toolCallId)?.wire;
		const provider = this.state.model.provider;
		const requestedBridgeTool = bridgeToolName(provider, toolCall, this.codexBridgeName);
		const bridgeTool = requestedBridgeTool && (!reported || bridgeToolName(provider, reported, this.codexBridgeName) === requestedBridgeTool) ? requestedBridgeTool : undefined;
		// The question is answered on the call's own card (same id), so a call the CLI asks about before reporting it gets one now
		if (!reported) this.addCall({ ...toolCall, sessionUpdate: "tool_call", status: "pending" }, true);
		this.flushCalls();
		let cancel!: () => void;
		const aborted = new Promise<null>(resolve => { cancel = () => resolve(null); });
		signal.addEventListener("abort", cancel, { once: true });
		this.permissionWaits.add(toolCall.toolCallId);
		try {
			const readPath = this.kind === "agy" ? singleRead(this.calls.get(toolCall.toolCallId)?.wire, toolCall) : undefined;
			const optionId = await Promise.race([aborted, this.opts.askPermission({ toolCallId: toolCall.toolCallId, title: toolCall.title ?? "Tool permission", options, ...(readPath ? { readPath } : {}), ...(bridgeTool ? { bridgeTool } : {}) }, signal)]);
			const picked = signal.aborted ? undefined : options.find(o => o.optionId === optionId);
			if (!picked || picked.kind.startsWith("reject")) this.settleRefused(toolCall.toolCallId);
			return picked ? { outcome: { outcome: "selected", optionId } } : cancelled;
		} catch { this.settleRefused(toolCall.toolCallId); return cancelled; }
		finally { this.permissionWaits.delete(toolCall.toolCallId); signal.removeEventListener("abort", cancel); }
	}
	private health(h: AcpProbeHealth) {
		try { this.opts.onHealth?.(h); } catch { /* a listener failing must not break the turn */ }
	}
	/** The person stopped the run or the session is closing: a closed process then is expected, not a fault. */
	private stopping() { return this.disposed || !!this.controller?.signal.aborted; }
	/**
	 * Opens the CLI's conversation now (the next prompt reuses the process) and returns its not-yet-stored turns, oldest
	 * first: `undefined` when it was open already or the CLI started a new conversation instead.
	 */
	async open(cursor: ImportCursor): Promise<ReplayedTurn[] | undefined> {
		if (this.winding) await this.winding;
		if (this.disposed) throw new Error("ACP agent disposed");
		if (this.ready && this.rpc && !this.rpc.dead) return undefined;
		return (await this.connectShared(cursor)).replay;
	}
	/** The CLI process is up (or starting) for this session: a prompt now goes out without a cold start. */
	get warmed() { return !!this.connecting || (this.ready && !!this.rpc && !this.rpc.dead); }
	/**
	 * Starts the CLI and opens the conversation ahead of the first prompt (the person opened the chat or is typing), and
	 * sends the model and effort choices the first turn would send: the prompt then reaches a running CLI. Nothing is
	 * prompted; a failure is left for the next prompt, which starts the CLI again and reports it.
	 */
	async warm(): Promise<void> {
		if (this.winding) await this.winding;
		if (this.disposed || this.state.isStreaming) return;
		const { rpc } = this.ready && this.rpc && !this.rpc.dead ? { rpc: this.rpc } : await this.connectShared();
		// a turn that began meanwhile applies its own choices; two writers would race the `sent` bookkeeping
		if (this.disposed || this.state.isStreaming || rpc.dead || this.choosing) return;
		const choosing = this.applyChoices(rpc, this.nextModel?.value ?? this.opts.modelValue);
		this.choosing = choosing;
		try { await choosing; } finally { if (this.choosing === choosing) this.choosing = undefined; }
	}
	/** Choices a warm-up is sending; the first turn waits for them so each change goes out once. */
	private choosing?: Promise<void>;
	private async connect(): Promise<AcpRpc> {
		if (this.ready && this.rpc && !this.rpc.dead) return this.rpc;
		return (await this.connectShared()).rpc;
	}
	/** One CLI process at a time: a prompt sent while `open()` starts it waits for that start. */
	private connectShared(cursor?: ImportCursor): Promise<AcpConnection> {
		const pending = this.connecting ?? this.connectOnce(cursor);
		if (!this.connecting) {
			this.connecting = pending;
			void pending.finally(() => { if (this.connecting === pending) this.connecting = undefined; }).catch(() => {});
		}
		return pending;
	}
	private compactWait(id: string, entry: AcpCallEntry) {
		const raw = entry.wire.rawInput;
		if (!entry.result || typeof raw?.senderThreadId !== "string" || !Array.isArray(raw.receiverThreadIds)) return;
		this.completedWaits.set(id, { senderThreadId: raw.senderThreadId, receiverThreadIds: raw.receiverThreadIds,
			message: new WeakRef(entry.message), result: new WeakRef(entry.result) });
		if (this.completedWaits.size > 256) this.completedWaits.delete(this.completedWaits.keys().next().value!);
		this.calls.delete(id);
	}
	private updateCompletedWait(u: Wire, wait: CompletedWait) {
		const id = u.toolCallId;
		let message = wait.message.deref(), result = wait.result.deref();
		// The projected transcript owns live cards. Only compacted messages can need a DB read.
		if (!message || !result) for (const m of this.opts.archivedCalls?.([id]) ?? []) {
			if (m.role === "assistant") {
				message = m.provider === this.state.model.provider && acpProfileOf(m.model) === acpProfileOf(this.state.model.id) ? m : undefined;
				result = undefined;
			} else if (message && m.role === "toolResult" && m.toolCallId === id) result = m;
		}
		const call = message?.content.find((b): b is ToolCall => b.type === "toolCall" && b.id === id);
		const patch = { ...u, rawInput: { senderThreadId: wait.senderThreadId, receiverThreadIds: wait.receiverThreadIds, ...u.rawInput } };
		if (!message || !call || !result) { this.observeCodex(patch); return; }
		const { acpTitle, acpParentId, ...rawInput } = call.arguments;
		const wire = { ...(result.details as Wire)?.acp, title: acpTitle ?? "wait", codexParentId: acpParentId, rawInput };
		// Rehydrate only while applying this correction. Carry the original output through sparse patches.
		this.calls.set(id, { wire, call, message, result, keepStoredReport: true });
		patch.rawInput = { ...rawInput, ...patch.rawInput };
		this.toolUpdate(patch);
	}
	private retainNativeCalls() {
		for (const [id, { call, wire }] of this.calls) {
			if (call.name === "subagent" || call.arguments.acpParentId) continue;
			if (this.kind === "codex" && (this.codex.unmatchedActivity(id) || wire.title === "wait")) continue;
			this.calls.delete(id);
		}
	}
	private restoreCalls(turns: ReplayedTurn[], cursor?: ImportCursor) {
		const { provider, id: model } = this.state.model;
		this.retainNativeCalls();
		const fresh = cursor ? newTurns(turns, cursor.prompts, cursor.sameConversation ? cursor.prompts.length : 0) : [];
		if (!this.calls.size) return fresh;
		// Newly imported turns use their replay objects. Their call ids belong to the CLI
		// conversation, not to any older chat that happens to contain the same id.
		const freshMessages = new Set(fresh.flatMap(t => t.messages));
		const matched = new Map<string, AcpCallEntry>();
		const ids = [...this.calls].filter(([, entry]) => !freshMessages.has(entry.message)).map(([id]) => id);
		const archived = ids.length ? this.opts.archivedCalls?.(ids) ?? [] : [];
		for (const m of [...archived, ...this.state.messages]) {
			if (m.role === "assistant") {
				for (const call of m.content) {
					if (call.type !== "toolCall") continue;
					matched.delete(call.id);
					const entry = this.calls.get(call.id);
					if (!entry || freshMessages.has(entry.message) || m.provider !== provider || acpProfileOf(m.model) !== acpProfileOf(model)) continue;
					entry.message = m; entry.call = call;
					matched.set(call.id, entry);
				}
			} else if (m.role === "toolResult") {
				const entry = matched.get(m.toolCallId);
				if (!entry) continue;
				entry.result = m;
				// what a pipaya tool added to the card (a subagent's model and usage) stays through later CLI updates
				const { acp: _acp, ...own } = (m.details ?? {}) as Record<string, unknown>;
				if (Object.keys(own).length) entry.pipayaDetails = own;
				// The stored result may be newer than the replay (e.g. a late handback).
				// Only fill a missing report, never roll an existing one back on open.
				const status = (m.details as Wire | undefined)?.acp?.status;
				const replayFinal = finalStatus(entry.wire.status);
				if (!replayFinal && finalStatus(status)) entry.wire.status = status;
				const hasReport = m.content.some(b => b.type !== "text" || (b.text.trim() && !(m.isError && b.text === "interrupted")));
				entry.keepStoredReport = hasReport;
				if (!hasReport && replayFinal) {
					this.toolUpdate({ toolCallId: m.toolCallId }, false);
				} else if (entry.wire.codexParentId && !entry.call.arguments.acpParentId && entry.wire.codexParentId !== entry.call.id) {
					entry.call.arguments.acpParentId = entry.wire.codexParentId;
					this.opts.onToolCallChanged?.(entry.message, entry.call);
				}
			}
		}
		if (this.kind === "codex") for (const [id, entry] of this.calls) {
			if (entry.wire.title === "wait" && entry.wire.status === "completed") this.compactWait(id, entry);
		}
		return fresh;
	}
	private async connectOnce(cursor?: ImportCursor): Promise<AcpConnection> {
		// Reconnect may drop a grant, never an explicit restriction back to automatic.
		if (this.approval === "once") this.approval = "ask";
		// The run this start belongs to: it may be stopped, and another one begin, while the start is still being torn down.
		const run = this.controller?.signal;
		// A failed/cancelled connection can have a subprocess still winding down.
		if (this.rpc) await this.rpc.close();
		await this.opts.beforeStart?.();
		if (this.disposed) throw new Error("ACP agent disposed");
		run?.throwIfAborted();
		this.ready = false;
		this.calls.clear(); this.interrupted.clear(); this.completedWaits.clear(); this.codex = new CodexOutcomes();
		this.liveState = undefined;
		this.lastPromptNote = undefined;
		this.lastBridgeInstructions = undefined;
		this.codexBridgeName = undefined;
		this.bridgeSeen = false;
		const notify = (m: string, p: Wire) => this.onUpdate(m, p);
		const request = (m: string, p: Wire) => this.incoming(m, p);
		const start = () => new AcpRpc(this.opts.launch, this.opts.cwd, notify, request, this.opts.bridgeBearer, this.opts.setupTimeoutMs);
		const standby = !this.rpc ? this.opts.takeStandby?.() : undefined;
		const initializing = performance.now();
		let rpc: AcpRpc;
		try {
			rpc = standby ?? start();
			standby?.attach(notify, request, this.opts.bridgeBearer);
		} catch (e) {
			const message = `the agent CLI could not start: ${e instanceof Error ? e.message : String(e)}`;
			this.health({ kind: "fault", message });
			throw new Error(message);
		}
		this.rpc = rpc;
		try {
			let init: Wire;
			try { init = await rpc.initialize(); }
			catch (e) {
				// Speculation failed while being claimed. Retry only before any session was opened.
				if (!standby) throw e;
				await rpc.close();
				if (this.disposed) throw e;
				run?.throwIfAborted();
				this.rpc = rpc = start();
				init = await rpc.initialize();
			}
			if (this.disposed) throw new Error("ACP agent disposed");
			run?.throwIfAborted();
			if (init.protocolVersion !== 1) throw new Error("unsupported ACP protocol version");
			const initialized = performance.now();
			const mcpServers = this.opts.mcpServers.filter(s => {
				if (!("url" in s) || init.agentCapabilities?.mcpCapabilities?.http !== false) return true;
				this.opts.log?.(`ACP agent does not support HTTP MCP; skipped ${s.name}`);
				return false;
			});
			// Codex can prefer a configured server over a requested one. Never reuse a name
			// that an earlier connection disclosed in its prompt or loaded conversation.
			if (this.opts.codexBridge) {
				this.codexBridgeName = newCodexBridgeName();
				mcpServers.push({ ...this.opts.codexBridge, name: this.codexBridgeName });
			}
			const params = { cwd: this.opts.cwd, mcpServers };
			let opened: Wire | undefined;
			let replay: ReturnType<typeof createReplay> | undefined;
			const afterLoad: Wire[] = [];
			const mustResume = this.opts.mustResume?.() ?? false;
			if (this.id && init.agentCapabilities?.loadSession) {
				this.openingState = new Map();
				const { provider, id: model } = this.state.model;
				// Keep these local until load succeeds: a failed replay can fall back to session/new.
				const calls = new Map<string, AcpCallEntry>(), codex = new CodexOutcomes();
				const history = createReplay({ provider, model, codexBridgeName: this.codexBridgeName, calls, codex });
				this.replaying = u => {
					// Ordinary reconnects only restore tool relationships. The projected transcript
					// already has all prose; there is no reason to keep a second copy.
					if (!cursor && (u.sessionUpdate === "agent_message_chunk" || u.sessionUpdate === "agent_thought_chunk")) return;
					history.push(u);
					if (history.messageCount + calls.size > REPLAY_MESSAGES || history.blockCount > REPLAY_BLOCKS || history.retainedBytes > REPLAY_BYTES) {
						// The adapter may never send the reply. Don't keep refreshing its idle timer.
						this.replaying = undefined;
						rpc.abort(new AcpResumeError("the CLI conversation is too large to restore safely; no partial history was imported"));
					}
				};
				try {
					// A handback can share a stdout chunk with the load reply. Separate it at
					// dispatch time, before this await resumes, so it revises the stored card.
					opened = await rpc.request("session/load", { ...params, sessionId: this.id }, () => {
						this.replaying = u => afterLoad.push(u);
					});
					this.calls = calls; this.codex = codex;
					replay = history;
				}
				catch (e) {
					if (!(e instanceof RpcError)) throw e;
					replay = undefined; afterLoad.length = 0;
					if (mustResume) throw new AcpResumeError(`the agent CLI could not reopen this session's conversation (${e.message}); try again, or continue in a new session`);
				}
				finally { this.replaying = undefined; }
			} else if (mustResume) throw new AcpResumeError("this agent CLI cannot reopen a saved conversation; update it, or continue in a new session");
			if (!opened) {
				this.openingState = new Map();
				opened = await rpc.request("session/new", params);
				if (typeof opened.sessionId !== "string" || !opened.sessionId) throw new Error("missing ACP session id");
				this.id = opened.sessionId;
			}
			if (this.opts.onTurnTiming) this.opening = {
				connection: replay ? "resume" : "new",
				standby: rpc === standby,
				initializeMs: Math.round(initialized - initializing),
				openMs: Math.round(performance.now() - initialized),
			};
			this.options = readCatalog(opened);
			// Use only this conversation's reported choices, never a cached profile default.
			this.sent = {};
			this.rememberOptions(opened);
			if (this.options.models.length || this.options.efforts.length) this.opts.onCatalog?.(this.options, !replay);
			const turns = replay && this.restoreCalls(replay.finish(), cursor);
			this.opts.onSessionId?.(this.id!); this.ready = true;
			this.health({ kind: "ok" });
			this.patchState(this.modesFrom(opened));
			this.reportModel();
			for (const update of this.openingState?.values() ?? []) this.onUpdate("session/update", update);
			for (const update of afterLoad) this.onUpdate("session/update", { sessionId: this.id, update });
			return { rpc, replay: turns };
		} catch (e) {
			await rpc.close();
			if (!(e instanceof AcpResumeError) && isAuthError(e)) { this.health({ kind: "auth" }); throw new Error(notLoggedIn(this.opts.kind)); }
			// a conversation the CLI cannot reopen is this session's problem, not a broken CLI
			if (!this.stopping() && !run?.aborted && this.stoppedRpc !== rpc && !(e instanceof AcpResumeError)) this.health({ kind: "fault", message: e instanceof Error ? e.message : String(e) });
			throw e;
		} finally { this.openingState = undefined; }
	}
	/**
	 * Asks the CLI for the session's model and reasoning effort by the option ids it gave. Only what changed is sent, and
	 * a value the CLI no longer offers is an error the person sees (a different model would answer otherwise).
	 */
	private async applyChoices(rpc: AcpRpc, model: string | undefined) {
		const o = this.options;
		if (!o) return;
		if (model && !o.modelOption) throw new Error(`the agent CLI did not offer a model selector for "${model}"; refresh its models and retry`);
		if (model && model !== this.sent.model && o.modelOption) {
			if (o.models.length && !o.models.some((m) => m.value === model)) throw new Error(`this account no longer offers the model "${model}"; pick another model`);
			// A different model can have different defaults. Its reply may confirm them.
			this.sent.effort = undefined;
			this.sent.fast = undefined;
			if (o.modelOption === "set_model") {
				await rpc.request("session/set_model", { sessionId: this.id, modelId: model });
				this.options!.currentModel = model;
			} else {
				const res = await rpc.request("session/set_config_option", { sessionId: this.id, configId: o.modelOption, value: model });
				this.absorb(res);
				const actual = readCatalog(res).currentModel;
				this.options!.currentModel = actual;
				if (actual && actual !== model) throw new Error(`the agent CLI kept model "${actual}" instead of "${model}"`);
			}
			this.reportModel();
			this.sent.model = model;
		}
		const effort = effortFor(this.state.thinkingLevel, this.options?.efforts ?? []);
		if (effort && effort !== this.sent.effort && this.options?.effortOption) {
			this.absorb(await rpc.request("session/set_config_option", { sessionId: this.id, configId: this.options.effortOption, value: effort }));
			this.sent.effort = effort;
		}
		// the CLI shows its fast switch only on a model that has it: a speed kept from another model is not sent
		const fast = this.serviceTier === "priority" ? true : this.serviceTier === "default" ? false : undefined;
		const fo = this.options?.fastOption;
		if (fast !== undefined && fo && fast !== this.sent.fast) {
			this.absorb(await rpc.request("session/set_config_option", { sessionId: this.id, configId: fo.id, value: fo.boolean ? fast : fast ? "on" : "off" }));
			this.sent.fast = fast;
		}
	}
	/** Some adapters restart model setup even for a no-op write. Missing values still need an explicit choice. */
	private rememberOptions(res: Wire) {
		if (this.options?.currentModel) this.sent.model = this.options.currentModel;
		if (!Array.isArray(res.configOptions)) return;
		for (const option of res.configOptions) {
			if (!option?.id) continue;
			const value = option.currentValue;
			if (option.id === this.options?.effortOption && typeof value === "string") this.sent.effort = value;
			const fast = this.options?.fastOption;
			if (fast && option.id === fast.id) {
				if (fast.boolean && typeof value === "boolean") this.sent.fast = value;
				if (!fast.boolean && (value === "on" || value === "off")) this.sent.fast = value === "on";
			}
		}
	}
	/** A model change can change the efforts on offer: the CLI answers with its options again. */
	private absorb(res: Wire) {
		if (!Array.isArray(res?.configOptions)) return;
		const next = readCatalog(res);
		// Legacy set_model is independent of the config options list; keep it on a config refresh.
		const prior = this.options;
		this.options = !next.modelOption && prior?.modelOption === "set_model"
			? { ...next, modelOption: prior.modelOption, models: prior.models, currentModel: prior.currentModel } : next;
		this.rememberOptions(res);
		this.reportModel();
		this.opts.onCatalog?.(this.options);
		if (this.modeOption || this.collab || res.configOptions.some((o: Wire) => o?.category === "mode" || o?.category === "collaboration_mode")) this.patchState(this.modesFrom(res));
	}
	private closeTurn(): void {
		if (this.pendingTiming) this.pendingTiming = this.opening = undefined;
		this.accepting = false;
		this.turnController?.abort();
		this.turnController = undefined;
	}
	/**
	 * Waits for a step of the running turn. Once the run is stopped it waits at most STOP_GRACE_MS more: the run ends for
	 * the person then, and the step winds down behind it (see `windDown`).
	 */
	private async whileRunning<T>(step: Promise<T>): Promise<T> {
		const signal = this.controller!.signal;
		const left = Promise.withResolvers<never>();
		let timer: ReturnType<typeof setTimeout> | undefined;
		const stop = () => { timer = setTimeout(() => { this.windDown(step); left.reject(signal.reason); }, STOP_GRACE_MS); };
		if (signal.aborted) stop();
		else signal.addEventListener("abort", stop, { once: true });
		try { return await Promise.race([step, left.promise]); }
		finally { clearTimeout(timer); signal.removeEventListener("abort", stop); }
	}
	/** The CLI may finish cancelling (its process and conversation stay usable); one that does not is closed. */
	private windDown(step: Promise<unknown>) {
		const rpc = this.rpc;
		const kill = setTimeout(() => { void rpc?.close(); }, CANCEL_KILL_MS - STOP_GRACE_MS);
		const done: Promise<void> = step.then(() => {}, () => {}).finally(() => {
			clearTimeout(kill);
			if (this.winding === done) this.winding = undefined;
		});
		this.winding = done;
	}
	private async turn(message: AgentMessage) {
		if (skipQuestionNotice(message)) return;
		const notice = questionNotices.has(message);
		const start = () => { this.emit({ type: "turn_start" }); this.emit({ type: "message_start", message }); this.record(message); };
		const began = performance.now();
		const choice = this.nextModel;
		if (choice) this.state.model = choice.model;
		this.sawTool = false;
		// keep a steer that came in since prompt() for the first turn; later turns start their setup clean
		if (!this.settingUp) { this.steeredDuringSetup = false; this.yieldSteers.clear(); }
		this.settingUp = true;
		this.contextUsed = undefined; if (!notice) start();
		let release: (() => void) | undefined;
		let started = !notice, receivedStop = false;
		let usage: Usage | undefined;
		let reason: StopReason = "error", error: string | undefined, failure: AcpFailure | undefined;
		try {
			if (message.role !== "user") throw new Error("ACP prompts require a user message");
			const prompt = typeof message.content === "string" ? [{ type: "text", text: message.content }]
				: message.content.map(b => b.type === "image" ? { type: "image", data: b.data, mimeType: b.mimeType } : { type: "text", text: b.text });
			this.controller!.signal.throwIfAborted();
			if (this.opts.acquireTurn) {
				release = await this.opts.acquireTurn(this.controller!.signal);
				this.controller!.signal.throwIfAborted();
				if (notice && skipQuestionNotice(message)) return;
			}
			if (this.winding) { await this.whileRunning(this.winding); this.controller!.signal.throwIfAborted(); }
			if (this.changingMode) await this.whileRunning(this.changingMode);
			this.controller!.signal.throwIfAborted();
			const rpc = await this.whileRunning(this.connect()); this.controller!.signal.throwIfAborted();
			if (this.choosing) await this.whileRunning(this.choosing.catch(() => {}));
			this.controller!.signal.throwIfAborted();
			await this.whileRunning(this.applyChoices(rpc, choice?.value ?? this.opts.modelValue)); this.controller!.signal.throwIfAborted();
			await this.whileRunning(this.restoreModes()); this.controller!.signal.throwIfAborted();
			if (this.homeModeChecked) {
				if (isElevatedMode(this.permissionMode ?? "") || isElevatedMode(this.acpState?.currentMode ?? "")) throw new Error("review the elevated CLI mode after changing the working folder");
				this.homeModeChecked();
				this.homeModeChecked = undefined;
			}
			this.opts.guardDispatch?.();
			if (notice) {
				if (skipQuestionNotice(message)) return;
				start();
				started = true;
			}
			const command = prompt.some(p => p.type === "text" && p.text?.trimStart().startsWith("/"));
			if (this.handoffOnNextPrompt && !command) {
				prompt.unshift({ type: "text", text: this.handoffOnNextPrompt(message) });
				this.handoffOnNextPrompt = undefined;
			}
			// Native compaction can discard our cached guidance. Restore it on the next ordinary prompt.
			if (command && /^\/compact(?:\s|$)/.test(prompt[0]?.text ?? "")) {
				this.lastBridgeInstructions = undefined;
				this.lastPromptNote = undefined;
			}
			const guidance = !command && this.opts.bridgeInstructions?.();
			if (guidance && guidance !== this.lastBridgeInstructions) {
				const target = this.codexBridgeName ? `For Pipaya tools, use only MCP server ${this.codexBridgeName}, not any other server named pipaya. ` : "";
				prompt.push({ type: "text", text: `<pipaya-hint>${target}${guidance}</pipaya-hint>` });
				this.lastBridgeInstructions = guidance;
			}
			const id = !command && this.instructionModel;
			const rules = id && this.opts.modelInstructions?.(id);
			if (rules) prompt.push({ type: "text", text: `<pipaya-hint>Model instructions for this turn only:\n${rules}</pipaya-hint>` });
			const note = command ? undefined : this.opts.promptNote?.();
			// Automatic continuations must carry the objective even when it has not changed.
			const goalContinuation = prompt.some((part) => part.type === "text" && part.text === GOAL_NOTE);
			if (note && (goalContinuation || note !== this.lastPromptNote)) prompt.push({ type: "text", text: note });
			else if (!command && !note && this.lastPromptNote) prompt.push({ type: "text", text: "The previous session goal is no longer active." });
			if (!command) this.lastPromptNote = note;
			this.interrupted.clear();
			this.accepting = true;
			this.turnController = new AbortController();
			this.yielded = false;
			this.turnId++;
			// only a steer that came in while this very turn was being set up makes it yield at once
			this.yieldFor = this.steeredDuringSetup ? this.turnId : 0;
			this.steeredDuringSetup = false; this.settingUp = false;
			if (this.opts.onTurnTiming) {
				const sent = performance.now();
				this.pendingTiming = { sent, setupWaitMs: Math.round(sent - began) };
			}
			const pending = rpc.request("session/prompt", { sessionId: this.id, prompt }, () => this.closeTurn());
			if (this.yieldFor) queueMicrotask(() => this.maybeYield());
			const res = await this.whileRunning(pending);
			usage = promptUsage(res.usage);
			reason = stops[res.stopReason] ?? "error";
			// stopped for a steer: this step is over, the run goes on with the steer
			if (reason === "aborted" && this.yielded && !this.controller!.signal.aborted) reason = "stop";
			receivedStop = true;
			if (reason === "error") error = res.stopReason === "refusal" ? "agent refused the prompt" : "unknown ACP stop reason";
		} catch (e) {
			if (!started) {
				if (skipQuestionNotice(message)) return;
				start();
			}
			error = !(e instanceof AcpResumeError) && isAuthError(e) ? notLoggedIn(this.opts.kind) : e instanceof Error ? e.message : "ACP request failed";
			// a login refused while the CLI started comes as the plain "not logged in" error connectOnce throws
			if (!(e instanceof AcpResumeError) && !this.controller!.signal.aborted) failure = classifyAcpFailure({ error: e, signedOut: isAuthError(e) || (e instanceof Error && e.message === notLoggedIn(this.opts.kind)) });
			if (!(e instanceof AcpResumeError) && isAuthError(e)) this.health({ kind: "auth" });
			// the CLI process went away mid-turn (not because the person stopped it): the settings show it as broken
			else if (this.ready && this.rpc?.dead && !this.stopping()) this.health({ kind: "fault", message: error });
		}
		finally {
			this.closeTurn();
			// a CLI still cancelling keeps its place in the account's limit until it is done
			if (release && this.winding) void this.winding.finally(release);
			else release?.();
			this.settingUp = false; this.steeredDuringSetup = false;
		}
		if (this.controller!.signal.aborted || reason === "aborted") { reason = "aborted"; error = "aborted"; failure = undefined; }
		else if (receivedStop) this.checkBridge();
		if (reason === "stop" && receivedStop) {
			const notice = this.quotaReply();
			if (notice) { reason = "error"; error = notice.text; failure = notice.failure; }
		}
		// A turn that already tried a tool is never repeated automatically (whether it took effect is unknown): the account
		// is still marked spent (so later chats skip it) and the reply still carries the limit, but this prompt is not re-run.
		const retryable = !this.sawTool;
		this.lastFailure = reason === "error" && retryable ? failure : undefined;
		if (reason === "error" && failure && failure.kind !== "other") { try { this.opts.onTurnFailure?.(failure, retryable); } catch { /* a listener never breaks the turn */ } }
		this.flushCalls();
		for (const [id, entry] of this.calls) {
			if (entry.result) continue;
			// a call only known from an allowed permission question that the CLI never reported: allowed, not interrupted
			const allowed = this.askedFirst.has(id) && reason !== "aborted";
			if (receivedStop && reason === "stop" && !allowed && entry.turn === this.turnId) {
				this.interrupted.set(id, entry);
				if (this.interrupted.size > 16) this.interrupted.delete(this.interrupted.keys().next().value!);
			}
			entry.wire = { ...entry.wire, status: allowed ? "completed" : "failed" };
			if (allowed && entry.wire.rawOutput == null) entry.wire.rawOutput = "allowed";
			this.finishCall(id, !allowed);
		}
		// the turn is over and every card of it has a result: the bridge details can be matched without guessing
		this.attachBridgeDetails();
		this.retainNativeCalls();
		for (const id of this.interrupted.keys()) if (this.calls.has(id)) this.interrupted.delete(id);
		this.advanceTurn(); this.state.errorMessage = error;
		const final = this.finishAssistant(reason, error, reason === "error" ? failure : undefined, this.sawTool, usage); this.emit({ type: "turn_end", message: final, toolResults: this.results }); this.results = [];
		return reason;
	}
	prompt(input: AgentMessage | AgentMessage[] | string, images: ImageContent[] = []): Promise<void> {
		if (this.disposed || this.state.isStreaming) return Promise.reject(new Error(this.disposed ? "ACP agent disposed" : "ACP agent already running"));
		const messages = typeof input === "string" ? [{ role: "user" as const, timestamp: Date.now(), content: images.length ? [{ type: "text" as const, text: input }, ...images] : input }]
			: Array.isArray(input) ? input : [input];
		if (!messages.length || messages.some(m => m.role !== "user")) return Promise.reject(new Error("ACP prompts require a user message"));
		this.state.isStreaming = true; this.ending = false; this.controller = new AbortController();
		// the first turn is being set up from now on: a steer that comes in before its prompt is sent takes over after it.
		// So does one sent while the session was preparing this run (before_agent_start): it was meant for this turn.
		// Steers queued for an earlier turn (carried over from a spent account, or behind a promoted one) wait their turn.
		this.settingUp = true; this.yieldSteers.clear();
		// a queued steer promoted to this very prompt (its question expired) answers in full: its siblings wait
		const promoted = messages.some((m) => this.steers.has(m));
		if (!promoted) for (const m of this.queue) if (this.steers.has(m) && this.earlySteers.has(m)) this.yieldSteers.add(m);
		this.earlySteers = new WeakSet();
		this.steeredDuringSetup = this.yieldSteers.size > 0;
		this.idle = Promise.resolve().then(async () => {
			this.runMessages = []; this.state.errorMessage = undefined; this.emit({ type: "agent_start" });
			try {
				const initial = [...messages];
				while (initial.length || this.queue.length) {
					const next = (initial.shift() ?? this.queue.shift())!;
					this.steers.delete(next);
					const reason = await this.turn(next);
					if (reason === "aborted" || reason === "error" || this.controller!.signal.aborted) {
						this.ending = true;
						// the chat goes on with another account: what waits behind this turn goes over with it
						const hold = reason === "error" && !this.controller!.signal.aborted && !!this.lastFailure && this.lastFailure.kind !== "other" && (this.opts.holdQueueOn?.(this.lastFailure) ?? false);
						if (!hold) { this.opts.onDropQueued?.(); this.clearAllQueues(); }
						break;
					}
				}
				this.ending = true;
				this.emit({ type: "agent_end", messages: this.runMessages });
				await Promise.all(this.deliveries);
			} finally {
				this.controller!.abort();
				this.controller = undefined; this.state.isStreaming = false; this.ending = false;
			}
		});
		return this.idle;
	}
	abort() {
		if (!this.controller || this.controller.signal.aborted) return;
		this.controller.abort(); this.turnController?.abort(); this.clearAllQueues();
		if (this.accepting) void this.rpc?.notify("session/cancel", { sessionId: this.id }).catch(() => {});
		// still starting (initialize / session/new): nothing to cancel yet, so stop the process now instead of in 5s
		// (an earlier stop may still be winding down: that CLI has its own deadline)
		else if (!this.winding) { this.stoppedRpc = this.rpc; void this.rpc?.close(); }
	}
	followUp(msg: AgentMessage) {
		if (this.stopping() || this.finishing) throw new Error("the ACP run is stopping and cannot accept follow-ups");
		this.queue.push(msg);
	}
	/**
	 * A steer goes first in the queue and asks the running turn to yield: as soon as no tool of this turn is still
	 * running (now, or when the last one finishes), the CLI is told to stop the turn (`session/cancel`) and the steer
	 * goes out as the next prompt. The CLI keeps everything said and done so far (checked on Antigravity), so the
	 * conversation continues from there with the new instruction. Codex has no reliable cancel, so it keeps the queue.
	 */
	steer(msg: AgentMessage, carried = false) {
		if (this.kind === "codex") { this.followUp(msg); return; }
		if (this.stopping() || this.finishing) throw new Error("the ACP run is stopping and cannot accept follow-ups");
		const steers = this.queue.filter((m) => this.steers.has(m)).length;
		this.queue.splice(steers, 0, msg);
		this.steers.add(msg);
		if (carried) this.carriedSteers.add(msg);
		// the turn that is running (or being set up) yields; a steer that arrives between turns simply goes next
		if (this.accepting && this.turnId) { this.yieldFor = this.turnId; this.yieldSteers.add(msg); this.maybeYield(); }
		else if (this.settingUp) { this.steeredDuringSetup = true; this.yieldSteers.add(msg); }
		// not running yet: a steer sent while the session prepares the run is meant for its first turn (see prompt)
		else if (!this.state.isStreaming && !carried) this.earlySteers.add(msg);
	}
	/** Whether a message went in as a steer (the queue keeps steers ahead of follow-ups, also across an account switch). */
	isSteer(msg: AgentMessage) { return this.steers.has(msg); }
	/** The same object carries the sender, queue identity and delivery metadata. */
	changeQueueMode(msg: AgentMessage, target: "steer" | "follow_up"): boolean {
		const at = this.queue.indexOf(msg);
		if (at < 0 || this.stopping() || this.finishing || this.kind === "codex" || this.isSteer(msg) === (target === "steer")) return false;
		this.queue.splice(at, 1);
		if (target === "steer") this.steer(msg, this.carriedSteers.has(msg));
		else {
			this.steers.delete(msg);
			this.earlySteers.delete(msg);
			this.yieldSteers.delete(msg);
			if (!this.yieldSteers.size) this.steeredDuringSetup = false;
			this.followUp(msg);
			this.maybeYield();
		}
		return true;
	}
	/** Steers still in the queue (they go before follow-ups). */
	private steers = new WeakSet<AgentMessage>();
	/** Steers carried over from an earlier run (an account switch): they wait their turn instead of cutting off the first one. */
	private carriedSteers = new WeakSet<AgentMessage>();
	/** Steers sent before the run started (the session was preparing it): they make its first turn yield. */
	private earlySteers = new WeakSet<AgentMessage>();
	/** The turn a steer asked to yield, by its number: a later turn is never cancelled for it. */
	private yieldFor = 0;
	/** The steers that asked this turn to yield: taking all of them back leaves the turn alone. */
	private yieldSteers = new Set<AgentMessage>();
	/** The running turn was stopped for a steer: it ends as an ordinary step, not as an aborted run. */
	private yielded = false;
	/** Numbers each prompt sent to the CLI, so a yield request belongs to exactly one turn. */
	private turnId = 0;
	/** A turn is being prepared (connect, model, modes) and its prompt is not sent yet. */
	private settingUp = false;
	/** A steer arrived while this turn was being prepared: it takes over as soon as the CLI has the prompt. */
	private steeredDuringSetup = false;
	/** pipaya tools the CLI is running through the MCP bridge right now (its ACP report of them may come later). */
	private bridgeCalls = 0;
	/**
	 * What pipaya's own tools returned through the bridge, by tool and arguments, until the CLI's report of that call
	 * ends: the card keeps the tool's details (a subagent's model, turns and token usage) that the CLI does not relay.
	 */
	private bridgeDetails: { key: string; details: Record<string, unknown> }[] = [];
	/** How many bridge calls of this turn ran with each tool and arguments, whatever they returned. */
	private bridgeStarts = new Map<string, number>();
	/** Live only: never persist a provisional match before the turn's duplicate check. */
	private bridgeModels = new Map<string, { model: string; thinking?: AgentState["thinkingLevel"] }>();
	private bridgeModel(call: ToolCall) {
		if (!this.bridgeModels.size || call.name !== "delegate") return;
		const key = bridgeKey(call.name, call.arguments);
		const model = this.bridgeModels.get(key);
		if (!model || this.bridgeStarts.get(key) !== 1) return;
		for (const e of this.calls.values()) {
			if (e.turn === this.turnId && e.call.id !== call.id && e.call.name === call.name && bridgeKey(call.name, e.call.arguments) === key) return;
		}
		return model;
	}
	/**
	 * The bridge started running one of pipaya's tools for this turn: the turn does not yield until it is done. The
	 * returned function ends it, with the tool's details to put on the card.
	 */
	bridgeCallStarted(name: string, args: unknown) {
		this.bridgeCalls++;
		this.sawTool = true;
		const turn = this.turnId;
		const key = bridgeKey(name, args);
		// every call of the turn counts for matching, also one that fails or returns nothing
		this.bridgeStarts.set(key, (this.bridgeStarts.get(key) ?? 0) + 1);
		let done = false;
		const finish = (details?: unknown) => {
			if (done) return;
			done = true; this.bridgeCalls--;
			// details belong to the turn the call started in; a call that outlived its turn keeps them to itself
			if (details && typeof details === "object" && this.accepting && turn === this.turnId)
				this.bridgeDetails.push({ key, details: details as Record<string, unknown> });
			if (this.yieldFor) queueMicrotask(() => this.maybeYield());
		};
		finish.progress = (model: unknown, thinking?: AgentState["thinkingLevel"]) => {
			const previous = this.bridgeModels.get(key);
			if (done || !this.accepting || turn !== this.turnId || typeof model !== "string" || (previous?.model === model && previous.thinking === thinking)) return;
			this.bridgeModels.set(key, { model, thinking });
			for (const e of this.calls.values()) {
				if (e.turn === turn && !e.result && this.state.pendingToolCalls.has(e.call.id) && e.call.name === name && bridgeKey(name, e.call.arguments) === key)
					this.toolUpdate({ toolCallId: e.call.id }, false);
			}
		};
		return finish;
	}
	/**
	 * At the end of a turn, put the details pipaya's tools returned on the CLI's finished card of the same call. Matched
	 * by tool and arguments over the whole turn: a key held by more than one call of the turn (two identical delegate
	 * calls) is ambiguous, so none of those cards gets details rather than possibly the wrong ones.
	 */
	private attachBridgeDetails() {
		this.bridgeModels.clear();
		if (!this.bridgeDetails.length) { this.bridgeStarts.clear(); return; }
		const cards = new Map<string, AcpCallEntry[]>();
		for (const e of this.calls.values()) {
			if (e.pipayaDetails || e.turn !== this.turnId) continue;
			const key = bridgeKey(e.call.name, e.call.arguments);
			cards.set(key, [...(cards.get(key) ?? []), e]);
		}
		const results = new Map<string, Record<string, unknown>[]>();
		for (const d of this.bridgeDetails) results.set(d.key, [...(results.get(d.key) ?? []), d.details]);
		for (const [key, found] of results) {
			const [card] = cards.get(key) ?? [];
			if (found.length !== 1 || this.bridgeStarts.get(key) !== 1 || cards.get(key)?.length !== 1 || !card?.result) continue;
			card.pipayaDetails = found[0]!;
			card.result.details = { ...card.pipayaDetails, ...(card.result.details as Record<string, unknown>) } as ToolResultMessage["details"];
			this.opts.onToolCallChanged?.(card.result);
		}
		this.bridgeDetails = [];
		this.bridgeStarts.clear();
	}
	private maybeYield() {
		if (!this.yieldFor || this.yieldFor !== this.turnId || !this.accepting || this.yielded) return;
		// every steer that asked for this was taken back (or already went out): nothing to make room for
		if (!this.queue.some((m) => this.yieldSteers.has(m))) { this.yieldFor = 0; this.yieldSteers.clear(); return; }
		// any call the CLI reported and has not finished, one not yet flushed into a batch, or a bridge call in flight
		if (this.bridgeCalls > 0 || this.state.pendingToolCalls.size > 0 || this.batch.length > 0) return;
		for (const entry of this.calls.values()) if (!entry.result && !finalStatus(entry.wire.status)) return;
		this.yieldFor = 0;
		this.yielded = true;
		void this.rpc?.notify("session/cancel", { sessionId: this.id }).catch(() => {});
	}
	clearAllQueues() { this.queue.length = 0; this.steeringQueue.messages.length = 0; this.yieldFor = 0; }
	hasQueuedMessages() { return this.queue.length > 0; }
	waitForIdle() { return this.idle; }
	continue() { return Promise.resolve(); }
	async dispose() {
		this.disposed = true; this.abort(); await this.rpc?.close();
		await this.connecting?.catch(() => {}); await this.idle; await this.winding; this.listeners.clear();
	}
}

const notLoggedIn = (kind: string) => `${kind} profile is not logged in; log it in under Settings → Models → CLI`;
