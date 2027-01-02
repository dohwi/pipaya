import type { Agent, AgentMessage } from "@earendil-works/pi-agent-core";
import type { AcpAgent } from "./acp/agent.ts";
import type { AcpFailure } from "./acp/failover.ts";
import type { AcpState } from "./acp/live-state.ts";
import type { DirectoryHints, Instruction } from "./context.ts";
import type { ContextPruneState } from "./context-pruning.ts";
import type { VideoBudget } from "./media-stream.ts";
import type { RunStopCause } from "./run-guard.ts";
import type { ModelChoiceValue } from "./model-choice.ts";
import type { SkillRef } from "./skills.ts";
import type { ThinkingLevel } from "./store.ts";
import type { ReadTrackEntry } from "./tools.ts";

/** How replies link files. Shared by the default prompt and the agent CLIs, which never see that prompt. */
export const FILE_LINK_GUIDE = "Link each file once: [report](out/report.pdf). To show images, embed each inline: ![chart](out/chart.png), even in batches. "
	+ "Never substitute a file, folder or ZIP link. Use distinct filenames for comparisons. For bulk downloads only: [Results](out/). "
	+ "Relative links open from the session's current working directory at finish. Verify files exist there; use absolute paths elsewhere. "
	+ "For branch-only files or removed worktrees, give a web URL or plain path.";

/** Base prompt for new sessions, before project instructions and skills. */
export const DEFAULT_SYSTEM_PROMPT = `You are a coding assistant. Use tools to inspect, edit and run commands in small steps. Verify results; flag untested work. Be concise.
Relative paths start in the working directory. Find listed attachments and save deliverables there. Before editing another git worktree, use workdir move; return with workdir back when done.
On long tasks, give occasional one-line progress updates between tool calls, not a running commentary.
${FILE_LINK_GUIDE}`;

export const IDLE_EVICT_MS = 30 * 60_000;
export const IDLE_SWEEP_MS = 5 * 60_000;
export const NATIVE_WARM_MAX = 12;
/**
 * Idle agent CLI processes kept running so the next prompt skips the cold start (Antigravity spends ~2.5s there). Each
 * holds a few hundred MB: past this many, warming another chat stops the least recently used idle one.
 */
export const ACP_WARM_MAX = 4;

/** A follow-up the server keeps itself: a command (the model never sees it), or a message queued behind one. */
export type Deferred =
	| { kind: "compact"; text: string; instructions?: string; reqKey?: string }
	| { kind: "message"; text: string; message: AgentMessage; origin: RunOrigin; onStart?: () => void; reqKey?: string };

export type PromptMode = "prompt" | "steer" | "follow_up";
/**
 * Who a run is for. "peer": started by another session's message (peer send/create) or by a server report to a
 * watching session, so its result is agent-to-agent traffic. "user": everything else (the person's message, retry,
 * extension). A person's message joining a running peer run turns it into a "user" run. This is the one criterion
 * for the "no notifications for peer talk" setting: the origin of the run, not what the run did (a user run that
 * used peer tools still notifies when it ends). "schedule": started by a scheduled task. The person set it up, so it is
 * not agent-to-agent traffic: it notifies and leaves an unread mark like a "user" run; the transcript labels it.
 * One exception at the end of a run: when a user run passed work on (A → B) and a later peer run of the same session
 * passes nothing more on, that run is the result the person waits for, so its run_finished says "user" (see
 * PeerService.settleRun).
 */
export type RunOrigin = "user" | "peer" | "schedule" | "goal";

export interface CreateSessionInput {
	title?: string;
	cwd?: string;
	provider?: string;
	model?: string;
	thinkingLevel?: ThinkingLevel;
	serviceTier?: import("./openrouter-catalog.ts").ServiceTier | null;
	/** An agent CLI chat kept on the account its model names (see SessionRecord.accountPinned) */
	accountPinned?: boolean;
	systemPrompt?: string;
	tools?: string[];
	scheduled?: boolean;
}

type PendingDelegate = { model: string; thinking: ThinkingLevel };

export interface SessionStatus {
	acp?: AcpState;
	running: boolean;
	runId?: string;
	pendingToolCalls: string[];
	pendingDelegates?: Record<string, PendingDelegate>;
	pendingQuestions: number;
	/** Partial assistant message for late-joining clients. */
	streamingMessage: AgentMessage | null;
	queued: boolean;
	/** Persisted events up through this id are already reflected in queuedMessages. */
	queueCursor: number;
	queueRecovery?: import("./queue-drafts.ts").RecoveryHead;
	/** Texts still waiting in the steer / follow-up queues, so a client that reloads can show them again. */
	queuedMessages: { clientRequestId?: string; mode: "steer" | "follow_up"; text: string; deferred?: boolean }[];
	lastError: string | null;
	/** A manual or automatic compaction is writing its summary. */
	compacting: boolean;
	/** System-model suggested follow-up prompts for the latest completed reply. */
	followUpSuggestions?: string[];
}

export interface CompactionOutcome {
	tokensBefore: number;
	context: { tokens: number | null; contextWindow: number };
	model: ModelChoiceValue & { custom: boolean };
}

export interface CacheStats {
	turns: number;
	cacheRead: number;
	cacheWrite: number;
	input: number;
	hitRate: number;
}

export interface RecallCandidate {
	/** The exact user message object submitted to start this run. */
	message: AgentMessage;
	/** Original prompt text before server hints/preprocessing notes were appended. */
	text: string;
	/** Sequence number assigned once persisted via `message_end`; null while still pending. */
	userSeq: number | null;
}

export interface Live {
	/** pi's agent loop, or for an agent-CLI session the ACP agent standing in for it (the same object as `acp`). */
	agent: Agent;
	/** Set when an official agent CLI (Claude Code, Codex, Antigravity) runs this session over ACP; its process ends with the session. */
	acp?: AcpAgent;
	revokeAcpBridge?: () => void;
	retireAcp?: boolean;
	/** Validated destination requested by the CLI; null means back, undefined means no request. */
	acpMove?: string | null;
	/** Ends the wait for pre-prompt hooks when an ACP run is stopped. */
	acpStart?: AbortController;
	/** Why the CLI's last turn failed, when it was a spent usage limit or a lost login (reset at each run start). */
	acpFailure?: AcpFailure;
	/** Accounts this run already ran on, so automatic switching never goes back to one (reset at each run start). */
	acpTried?: Set<string>;
	nextSeq: number;
	/** UTF-16 positions within the current assistant message, before transport batching. */
	streamOffsets?: Map<number, number>;
	/** When the current assistant message's output began, its answer or tool call began, and its last piece came (monotonic ms). */
	streamTiming?: { first: number; visible?: number; last: number };
	/** Sequence number of the latest persisted user message (turn anchor for file checkpoints). */
	currentTurnSeq?: number;
	/** Exact model references delivered during this run, independent of context compaction. */
	delegateRefs?: Set<string>;
	/** Resolved settings only, never the task or streamed output. */
	pendingDelegates?: Map<string, PendingDelegate>;
	running: boolean;
	runId?: string;
	runStartedAt: number;
	/** Who the current run is for. */
	origin: RunOrigin;
	/** Guidance only. The consumed prompt may differ from the run that owns notifications. */
	promptOrigin?: RunOrigin;
	/** Guidance only, never use for authorization. */
	directPrompt?: boolean;
	/** Only an interactive client prompt can initiate a session management confirmation. */
	clientPrompt?: boolean;
	/**
	 * The run is the scheduler's prompt of an owner-made task and nothing has joined it yet: an agent CLI's tool approvals
	 * are answered without a person (see `ownerScheduledKey`). Cleared when a run starts and when anything joins it.
	 */
	unattended?: boolean;
	lastActive: number;
	unsubscribe: () => void;
	/** Fingerprint of the skills and rendered instruction files currently written into the system prompt. */
	promptKey: string;
	/** Frozen during a run, including its tool steps. A retry on another model replaces it. */
	instructionSet?: { target: { provider: string; id: string }; instructions: Instruction[]; warnings: { path: string; message: string }[] };
	/** Per-session read staleness tracker shared across turns and tool calls. */
	readTracker: Map<string, ReadTrackEntry>;
	/** Cache-safe rare batched pruning state for old oversized tool results; reset on compaction. */
	pruneState: ContextPruneState;
	/** Live prompt-cache hit telemetry aggregated across assistant turns in this session. */
	cacheStats: CacheStats;
	/** Set while a compaction runs; aborting it cancels the summary call. */
	compacting?: AbortController;
	/**
	 * Pictures (image-guard keys) left out of every request after the provider refused a request for its size or
	 * pictures. Projection only: the stored history keeps them. Lives as long as this runtime, so later turns do not fail again.
	 */
	omittedImages?: Set<string>;
	/** A session model change not yet used for a request in this run. Never set by automatic fallback. */
	retrySelection?: ModelChoiceValue;
	/** Temporarily withheld from pi while retrying the same request on a new model. */
	retrySteers?: AgentMessage[];
	/** Wake a retry on either a stop or a model change; only a stop cancels the run. */
	retryWait?: AbortController;
	/** Follow-ups that wait for the run to end, in the order they were typed: `/compact` and whatever was typed after it. */
	deferred?: Deferred[];
	/** Resolves when the running compaction ends (success or not); a prompt sent meanwhile waits for it. */
	compactSettled?: Promise<void>;
	/** Settles after the run's own wrap-up (run_finished) has been published, not just when the agent is idle. */
	settled?: Promise<void>;
	videoBudget?: VideoBudget;
	/** Runaway guard: model calls in this run, and the last tool-call/error fingerprints (to spot repeating loops). */
	turns: number;
	recentCalls: string[];
	cycleWindow: string[];
	recentErrors: string[];
	/** Set when abort did not take effect in time and the run was cut loose; its late wrap-up must stay silent. */
	forceStopped?: boolean;
	/** Releases `idle()` from waiting on a stuck run once `abortRun` has forcibly finalized it. */
	cutLoose?: () => void;
	/** Initial prompt message not yet persisted to `messages` (while `autoCompact` / `before_agent_start` runs). */
	pendingPrompt?: AgentMessage;
	/** Direct user prompt that started this run, eligible for rollback on an early user abort. */
	recallCandidate?: RecallCandidate;
	/** Who stopped the current run from outside (first one wins); undefined when it ends by itself. */
	stopCause?: RunStopCause;
	/** The run-limit message, set together with stopCause "limit". */
	limitReason?: string;
	/** Native session threshold, separate from per-goal accounting. */
	tokenBudget?: number | null;
	budgetWarned?: boolean;
	/** The folder the agent's tools were built for (`activeDir ?? cwd` then); they are rebuilt when it moves. */
	toolsDir: string;
	/** Set when the session's tool set changed mid-run (e.g. MCP servers added/reloaded) so the next turn rebuilds tools. */
	toolsDirty?: boolean;
	/** MCP server-instruction keys rendered in full in the current system prompt (non-deferred mode). */
	promptInstructionKeys?: ReadonlySet<string>;
	/** The before-call gate's state for the current assistant step only: instruction keys it showed in that step. */
	instructionsGate?: McpInstructionsStep;
	/** Hints already given this run about working in another worktree without moving there (see work-tree.ts `stayHint`). */
	hinted?: Set<string>;
	directoryHints?: DirectoryHints;
	/** Set by `before_agent_start` extensions; applies to the current run only. */
	runSystem?: { replace?: string; append?: string };
	/** Goal status note snapshotted once at run start and anchored to the run's opening user message for full-prefix prompt cache stability. */
	runGoalNote?: { note: string; userTimestamp?: number };
}

/** How long a cooperative abort may take before the run is forcibly cut loose. */
export const FORCE_STOP_MS = 3000;
/** Shorter deadline on server shutdown so runs are finalized before the supervisor's SIGKILL / exit timer. */
export const SHUTDOWN_STOP_MS = 5000;

/** Optional operator cap; long runs are otherwise limited by loop detection and explicit budgets. */
export const MAX_RUN_TURNS = Number(process.env.PIPAYA_MAX_RUN_TURNS) > 0 ? Number(process.env.PIPAYA_MAX_RUN_TURNS) : Infinity;
/** The same tool call (same name + arguments) this many turns in a row counts as a stuck loop. */
export const MAX_REPEATED_CALLS = 6;

export const promptKey = (skills: SkillRef[], instructions: { path: string; content: string }[], mcpGuides = "") =>
	JSON.stringify([skills.map((k) => [k.name, k.description, k.path]), instructions.map((i) => [i.path, i.content]), mcpGuides]);

/** One assistant step of the MCP server-instructions gate: sibling calls of a server shown in this step wait. */
export interface McpInstructionsStep {
	message: unknown;
	shown: Set<string>;
}

/** What the MCP server-instructions gate knows of one context (a session's or a subagent's). */
export interface McpInstructionsGateState {
	seen(key: string): boolean;
	markSeen(key: string): void;
	step: { current?: McpInstructionsStep };
}
