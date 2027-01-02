import { CATALOG_ID_MAX, CATALOG_ID_PATTERN, catalogIdRule, type CatalogKind } from "./shared/catalog-id.ts";
import Type, { type TSchema } from "typebox";
import { AcpState } from "./acp/live-state.ts";
import { PEER_EVENT_KINDS, type EventType } from "./shared/events.ts";
import { THINKING_LEVELS } from "./shared/thinking.ts";

// ── Shared building blocks ──────────────────────────────────────────────────

export const Tier = Type.Union([Type.Literal("default"), Type.Literal("flex"), Type.Literal("priority"), Type.Literal("ultrafast")]);
export const OptionalTier = Type.Optional(Type.Union([Tier, Type.Null()]));
export const Thinking = Type.Union(THINKING_LEVELS.map((l) => Type.Literal(l)));
export const PromptMode = Type.Union([Type.Literal("prompt"), Type.Literal("steer"), Type.Literal("follow_up")], {
	description: "prompt: start a run (session must be idle). steer: inject into the active run. follow_up: queue for after the active run.",
});

export const Nullable = <T extends TSchema>(s: T) => Type.Union([s, Type.Null()]);

export const ErrorBody = Type.Object(
	{ error: Type.Object({ code: Type.String(), message: Type.String() }) },
	{ description: "Error response" },
);

/** Standard error responses for a route. */
export const errors = (...codes: (400 | 401 | 403 | 404 | 409 | 413 | 426 | 429 | 501 | 502 | 504)[]) =>
	Object.fromEntries(codes.map((c) => [c, { ...ErrorBody, description: ERROR_DESCRIPTIONS[c] }])) as Record<number, typeof ErrorBody>;
const ERROR_DESCRIPTIONS = {
	400: "Invalid request",
	401: "Missing or invalid token",
	403: "Refused",
	404: "Not found",
	409: "Conflict with current state",
	413: "Payload too large",
	426: "The client is too old for this server; update it",
	429: "Too many requests",
	501: "Not supported by this server",
	502: "The model provider failed",
	504: "The upstream server did not answer in time",
} as const;

/** Use only on create, never on selectors, imports or responses containing legacy IDs. */
export const NewCatalogId = (kind: CatalogKind) => Type.String({
	minLength: 1, maxLength: CATALOG_ID_MAX[kind], pattern: CATALOG_ID_PATTERN.source, description: catalogIdRule(kind),
});

export const IdParams = Type.Object({ id: Type.String() });

// ── Sessions ────────────────────────────────────────────────────────────────

const ToolOverrides = Type.Record(Type.String(), Type.Boolean(), { description: "Switchable tools pinned on or off for this session. Omitted names follow server defaults." });

const SessionTokenBudget = Type.Optional(Nullable(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: "Session cumulative non-cache token threshold; null disables it. Independent of goal budgets." })));

const sessionFields = {
	tokenBudget: SessionTokenBudget,
	id: Type.String(),
	title: Type.String(),
	namePinned: Type.Optional(Type.Boolean()),
	titlePinned: Type.Optional(Type.Boolean()),
	name: Type.String({ description: "How other sessions address this one (@name): a language-neutral lineage codename (A1, B1, A2, ...), unique among all sessions (a closed one keeps its name)" }),
	purpose: Type.String({ description: "What this session's agent works on, written by the system model (GET /system-model); empty until then" }),
	cwd: Type.String({ description: "Absolute path of the working directory" }),
	activeDir: Type.Optional(Nullable(Type.String({ description: "Absolute path of another folder the agent moved into and works in now; null while it works in its own. List the session under cwd; tools use activeDir ?? cwd" }))),
	provider: Type.String(),
	runtime: Type.Optional(Type.Literal("acp", { description: "Set on agent CLI sessions; they always run as chats" })),
	model: Type.String(),
	thinkingLevel: Thinking,
	serviceTier: OptionalTier,
	accountPinned: Type.Optional(Type.Boolean({ description: "Agent CLI chats: kept on the account its model names (chosen by account); automatic account switching leaves it there. Picking an automatic model (`*/<model>`, see ModelInfo.acpAuto) clears it" })),
	systemPrompt: Type.String(),
	tools: Type.Array(Type.String()),
	toolOverrides: Type.Optional(ToolOverrides),
	parentId: Nullable(Type.String()),
	closed: Type.Boolean({ description: "Closed sessions are hidden from the active list; reopen with PATCH closed=false" }),
	scheduled: Type.Optional(Type.Boolean({ description: "Dedicated to scheduled tasks: listed separately from regular working-directory folders while remaining active for the scheduler" })),
	listedUnder: Type.Optional(Nullable(Type.String({ description: "Id of the session this one is listed under (peer create sets it); absent or null, or when that session is not open: list it in its own folder" }))),
	createdAt: Type.Integer({ description: "Unix ms" }),
	updatedAt: Type.Integer({ description: "Unix ms" }),
};
export const Session = Type.Object(sessionFields);

export const Usage = Type.Object({
	input: Type.Number(),
	output: Type.Number(),
	cacheRead: Type.Number(),
	cacheWrite: Type.Number(),
	totalTokens: Type.Number(),
	cost: Type.Number({ description: "USD" }),
	turns: Type.Integer(),
});

export const RecoveryHead = Type.Object({ id: Type.Integer(), count: Type.Integer() });
export const SessionStatus = Type.Object({
	queueRecovery: Type.Optional(RecoveryHead),
	acp: Type.Optional(AcpState),
	running: Type.Boolean(),
	runId: Type.Optional(Type.String({ description: "Identity of the active run, also supplied by run_started" })),
	pendingToolCalls: Type.Array(Type.String()),
	pendingDelegates: Type.Optional(Type.Record(Type.String(), Type.Object({ model: Type.String(), thinking: Thinking }))),
	pendingQuestions: Type.Integer(),
	streamingMessage: Type.Unknown({ description: "Partial assistant message while a run is streaming, else null. Lets late joiners catch up." }),
	queued: Type.Boolean(),
	queueCursor: Type.Integer({ description: "Last event id included in the queue snapshot" }),
	queuedMessages: Type.Array(Type.Object({ clientRequestId: Type.Optional(Type.String()), mode: Type.Union([Type.Literal("steer"), Type.Literal("follow_up")]), text: Type.String(), deferred: Type.Optional(Type.Boolean({ description: "Held by the server until the run ends (a /compact and what was queued after it); kept when the run finishes" })) }), { description: "Messages still waiting in the steer / follow_up queues" }),
	lastError: Nullable(Type.String()),
	compacting: Type.Boolean({ description: "A manual or automatic compaction is writing its summary" }),
	followUpSuggestions: Type.Optional(Type.Array(Type.String(), { description: "System-model suggested follow-up prompts for the latest completed reply" })),
});

export const ContextUsage = Type.Object({ tokens: Nullable(Type.Integer()), contextWindow: Type.Integer() });
export const CompactBody = Type.Optional(Type.Object({ customInstructions: Type.Optional(Type.String({ maxLength: 2000 })) }, { additionalProperties: false }));
export const CompactResult = Type.Object({
	tokensBefore: Type.Integer(),
	context: ContextUsage,
	model: Type.Object({ provider: Type.String(), model: Type.String(), thinkingLevel: Type.Optional(Thinking), custom: Type.Boolean({ description: "false = the session's own model wrote the summary" }) }),
});

export const DelegateRuns = Type.Object({
	revision: Type.Optional(Type.String()),
	runs: Type.Array(
		Type.Object({
			sessionId: Type.String(),
			callId: Type.String(),
			role: Type.String(),
			free: Type.Boolean({ description: "No role file has this name: a free role the agent named itself (role policy \"any\")" }),
			asked: Nullable(Type.String({ description: "The `model` argument the agent passed (the policy may have refused it)" })),
			model: Type.String({ description: "provider/model it ran on; while running, the one it gets by the delegate rule" }),
			at: Type.Integer({ description: "Unix ms of the call" }),
			doneAt: Nullable(Type.Integer({ description: "Unix ms of its result; null while running or when a restart cut it off" })),
			running: Type.Boolean(),
			error: Type.Boolean(),
			turns: Nullable(Type.Integer()),
			tokens: Nullable(Type.Integer()),
		}),
		{ description: "Every delegate call of the active sessions, oldest first" },
	),
});

export const ActivityInfo = Type.Object({
	sessions: Type.Array(
		Type.Object({
			sessionId: Type.String(),
			running: Type.Boolean(),
			runStartedAt: Type.Optional(Type.Integer({ description: "Current run start, Unix ms; absent for standalone compaction" })),
			pendingQuestions: Type.Integer({ description: "questions waiting for the user's answer" }),
		}),
		{ description: "Only sessions that are running or waiting on the user" },
	),
	unread: Type.Array(
		Type.Object({ sessionId: Type.String(), kind: Type.Union([Type.Literal("done"), Type.Literal("failed")]) }),
		{ description: "Sessions that finished or failed while no device was looking; cleared when any device reads them" },
	),
});

export const SessionContext = Type.Object({
	cwd: Type.String(),
	state: Type.Union([Type.Literal("preview"), Type.Literal("applied")]),
	capturedAt: Nullable(Type.Integer()),
	systemPrompt: Type.String({ description: "Base session prompt" }),
	effectiveSystemPrompt: Type.String({ description: "Base prompt plus ordered common and matching model instructions (edits apply from the next run)" }),
	instructionTarget: Type.Optional(Type.Object({ provider: Type.String(), id: Type.String() })),
	instructions: Type.Array(Type.Object({
		modelSpecific: Type.Optional(Type.Boolean()),
		path: Type.String(),
		scope: Type.Union([Type.Literal("global"), Type.Literal("ancestor"), Type.Literal("cwd")]),
		content: Type.String(),
		bytes: Type.Integer({ minimum: 0 }),
	})),
	warnings: Type.Array(Type.Object({ path: Type.String(), message: Type.String() })),
	tools: Type.Array(Type.String()),
	toolSpecs: Type.Array(Type.Object({
		name: Type.String(),
		description: Type.String(),
		parameters: Type.Unknown({ description: "JSON schema of the tool's parameters" }),
		source: Type.Union([Type.Literal("session"), Type.Literal("always"), Type.Literal("image")], { description: "session: chosen for the session; always: peers and extension tools marked always; image: added because an image model is set" }),
		enabled: Type.Boolean({ description: "false: switched off in the settings, so the agent does not get it" }),
		bytes: Type.Integer({ minimum: 0, description: "Size of name + description + parameters, sent with every request" }),
	}), { description: "Every tool the agent gets, as the model sees it" }),
	systemPrompts: Type.Array(Type.Object({
		id: Type.String(),
		kind: Type.Union([Type.Literal("sdk"), Type.Literal("runtime"), Type.Literal("extension"), Type.Literal("helper")], { description: "sdk: wording the pi SDK adds per provider; runtime: messages this server adds while a session runs; extension: what extensions may add; helper: prompts of the server's own helper model calls" }),
		delivery: Type.Union([Type.Literal("request"), Type.Literal("event"), Type.Literal("separate")], { description: "request: sent with every request while it applies; event: only when a situation occurs; separate: part of a different model call" }),
		title: Type.String(),
		when: Type.String({ description: "When it reaches a model" }),
		text: Type.String({ description: "The text; `${…}` marks a value filled in at run time" }),
		active: Type.Boolean({ description: "Applies to this session's model and settings" }),
		bytes: Type.Integer({ minimum: 0 }),
	}), { description: "Text the system adds for the model beyond the session prompt, tools and AGENTS.md" }),
	skills: Type.Array(Type.Object({
		name: Type.String(),
		description: Type.String(),
		path: Type.String(),
		scope: Type.Union([Type.Literal("global"), Type.Literal("project"), Type.Literal("builtin")]),
	}), { description: "Skills advertised to the model in this session's prompt (empty for snapshots that predate skills)" }),
	skillsPrompt: Type.String({ description: "Exact <available_skills> block in the system prompt; empty when no skills are advertised" }),
	readFiles: Type.Array(Type.Object({
		path: Type.String(),
		reads: Type.Integer({ minimum: 1 }),
		lastReadAt: Type.Integer(),
		ranges: Type.Array(Type.Object({ from: Type.Integer({ minimum: 1 }), to: Type.Integer({ minimum: 1 }) })),
	}), { description: "Historical successful persisted read tool results, not a guarantee that these files remain in model context. Bash output is not inspected." }),
	cache: Type.Optional(Type.Object({
		turns: Type.Integer({ minimum: 0 }),
		cacheRead: Type.Number({ minimum: 0 }),
		cacheWrite: Type.Number({ minimum: 0 }),
		input: Type.Number({ minimum: 0 }),
		hitRate: Type.Number({ minimum: 0, maximum: 1 }),
	}, { description: "Live prompt-cache hit telemetry for this session (since live load)" })),
	breakdown: Type.Optional(Type.Object({
		systemPromptBytes: Type.Integer({ minimum: 0 }),
		instructionsBytes: Type.Integer({ minimum: 0 }),
		builtinToolsBytes: Type.Integer({ minimum: 0 }),
		mcpToolsBytes: Type.Integer({ minimum: 0 }),
		historyBytes: Type.Integer({ minimum: 0 }),
	}, { description: "Category-level byte breakdown of what enters the model context" })),
});

const CreationRequestId = Type.Optional(Type.String({ minLength: 1, maxLength: 100, description: "Client-generated id for retries of the same creation request on this server (up to 5 minutes)" }));

export const CreateSessionBody = Type.Object({
	requestId: CreationRequestId,
	title: Type.Optional(Type.String({ maxLength: 200 })),
	cwd: Type.Optional(Type.String({ description: "Absolute path of an existing directory anywhere on the server, or a path relative to the default working directory (created if missing). Omit for the default working directory." })),
	provider: Type.Optional(Type.String()),
	model: Type.Optional(Type.String()),
	thinkingLevel: Type.Optional(Thinking),
	serviceTier: OptionalTier,
	accountPinned: Type.Optional(Type.Boolean({ description: "Agent CLI chats: kept on the account its model names (chosen by account); automatic account switching leaves it there. Picking an automatic model (`*/<model>`, see ModelInfo.acpAuto) clears it" })),
	systemPrompt: Type.Optional(Type.String({ maxLength: 100_000 })),
	tools: Type.Optional(Type.Array(Type.String(), { description: "Defaults to all tools. See GET /tools." })),
	scheduled: Type.Optional(Type.Boolean({ description: "Mark the session as dedicated to scheduled tasks (separate from regular folders in the sidebar)" })),
});

export const BTW_MAX_QUESTION_CHARS = 16_000;

export const BtwBody = Type.Object(
	{
		system: Type.Optional(Type.Object({ provider: Type.String(), model: Type.String() }, { additionalProperties: false, description: "CLI only: explicitly accept this configured system model for a text-only snapshot" })),
		question: Type.String({
			minLength: 1,
			maxLength: BTW_MAX_QUESTION_CHARS,
			description: "Ephemeral side question answered from the session's current read-only context without mutating history",
		}),
	},
	{ additionalProperties: false },
);

export const PatchSessionQuery = Type.Object({
	deleteIfEmpty: Type.Optional(Type.Boolean({ description: "When true alongside closed=true, permanently delete the session (204) instead of closing it if it has no saved settings, messages, context, goal, schedules, or active run" })),
});

export const PatchSessionBody = Type.Object({
	tokenBudget: SessionTokenBudget,
	name: Type.Optional(Type.String({ minLength: 1, maxLength: 30, description: "Unique @handle without the leading @" })),
	toolOverrides: Type.Optional(Type.Record(Type.String(), Nullable(Type.Boolean()), { description: "Patch individual tool choices. null restores inheritance for a tool; {} resets all tools." })),
	title: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
	purpose: Type.Optional(Type.String({ maxLength: 200, description: "What this session works on; \"\" clears it so the system model writes it again" })),
	provider: Type.Optional(Type.String()),
	model: Type.Optional(Type.String()),
	thinkingLevel: Type.Optional(Thinking),
	serviceTier: OptionalTier,
	accountPinned: Type.Optional(Type.Boolean({ description: "Agent CLI chats: kept on the account its model names (chosen by account); automatic account switching leaves it there. Picking an automatic model (`*/<model>`, see ModelInfo.acpAuto) clears it" })),
	systemPrompt: Type.Optional(Type.String({ maxLength: 100_000, description: "Only before the first message (else 409)" })),
	tools: Type.Optional(Type.Array(Type.String(), { description: "Only before the first message (else 409)" })),
	closed: Type.Optional(Type.Boolean({ description: "true closes the session (aborting any run); false resumes it" })),
	scheduled: Type.Optional(Type.Boolean({ description: "true moves the session to the dedicated scheduled-sessions list; false returns it to its working directory" })),
	listedUnder: Type.Optional(Nullable(Type.String({ maxLength: 80, description: "List the session under another one; null lists it in its own folder. 400 for an unknown session, itself or one listed under it" }))),
	workDir: Type.Optional(Nullable(Type.String({ maxLength: 4096, description: "Move the session to an existing folder (absolute, relative or ~/path); null or its own cwd moves it home. 400 for invalid or disallowed folders, 409 while it runs. Its agent is told with its next message" }))),
	muted: Type.Optional(Type.Boolean({ description: "Ignored. Per-session mute was removed; older clients may still send it (the quietPeers notification policy replaced it)", deprecated: true })),
}, { additionalProperties: false });

export const ListSessionsQuery = Type.Object({
	limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200, default: 50 })),
	before: Type.Optional(Type.Integer({ minimum: 0, description: "Cursor: the previous page's nextBefore" })),
	beforeId: Type.Optional(Type.String({ description: "Pair with before: the previous page's nextBeforeId" })),
	closed: Type.Optional(Type.Boolean({ description: "true = only closed sessions, false = only active ones; omit for both" })),
});

export const WorkspaceInfo = Type.Object({
	root: Type.String({ description: "The server's default working directory (see PUT /configuration/workdir)" }),
	home: Type.String({ description: "The server user's home directory, so clients can abbreviate it as ~" }),
	workdirs: Type.Array(
		Type.Object({
			path: Type.String({ description: 'Relative to the default working directory ("." is the directory itself); the absolute path when it lies elsewhere' }),
			cwd: Type.String(),
			active: Type.Integer(),
			closed: Type.Integer(),
			updatedAt: Type.Integer(),
		}),
	),
});

export const DeleteSessionsBody = Type.Object(
	{ ids: Type.Array(Type.String(), { minItems: 1, maxItems: 500, description: "Sessions to delete; ones that are running or waiting for the user are skipped" }) },
	{ additionalProperties: false },
);
export const DeleteSessionsResult = Type.Object({ deleted: Type.Array(Type.String()), skipped: Type.Array(Type.String()) });

export const SessionList = Type.Object({
	sessions: Type.Array(Session),
	nextBefore: Nullable(Type.Integer()),
	nextBeforeId: Nullable(Type.String()),
});

export const ForkBody = Type.Object({
	requestId: CreationRequestId,
	atSeq: Type.Optional(Type.Integer({ minimum: 0, description: "Copy messages with seq <= atSeq (default: all)" })),
	title: Type.Optional(Type.String({ maxLength: 200 })),
});

export const HandoffBody = Type.Object({
	snapshot: Type.Optional(Type.Boolean({ description: "Use already recorded context immediately, including while the source is working" })),
	serviceTier: OptionalTier,
	accountPinned: Type.Optional(Type.Boolean({ description: "Agent CLI target: keep the new session on the account its model names (see Session.accountPinned)" })),
	provider: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
	model: Type.String({ minLength: 1, maxLength: 400, description: "Model of another agent family (an API model, or an agent CLI profile)" }),
	thinkingLevel: Type.Optional(Thinking),
	requestId: Type.Optional(Type.String({ minLength: 1, maxLength: 100, description: "Client-made id: the same id again returns the session the first request made instead of a second one" })),
}, { additionalProperties: false });

export const RewindMode = Type.Union([Type.Literal("files_only"), Type.Literal("files_and_chat")]);

export const CheckpointTurnFile = Type.Object({
	relPath: Type.String(),
	action: Type.Union([Type.Literal("restore"), Type.Literal("delete"), Type.Literal("skip")]),
	skippedReason: Type.Optional(Nullable(Type.String())),
});

export const CheckpointTurnSummary = Type.Object({
	turnSeq: Type.Integer(),
	fileCount: Type.Integer(),
	createdAt: Type.Integer(),
	files: Type.Array(CheckpointTurnFile),
});

export const CheckpointList = Type.Object({
	turns: Type.Array(CheckpointTurnSummary),
});

export const RewindBody = Type.Object({
	turnSeq: Type.Integer({ minimum: 0, description: "Rewind workspace files (and optionally chat) to the state before this user message seq" }),
	mode: Type.Optional(RewindMode),
	dryRun: Type.Optional(Type.Boolean({ description: "Preview affected files and conflicts without modifying disk or chat" })),
	force: Type.Optional(Type.Boolean({ description: "Overwrite files even when external modifications are detected" })),
	expectedHistoryRevision: Type.Optional(Type.Integer({ minimum: 0, description: "Optimistic concurrency revision from rewind preview; mismatch returns 409" })),
});

export const RewindFileItem = Type.Object({
	id: Type.Integer(),
	path: Type.String(),
	action: Type.Union([Type.Literal("restore"), Type.Literal("delete"), Type.Literal("skip")]),
	conflict: Type.Boolean(),
	conflictReason: Type.Optional(Nullable(Type.Union([Type.Literal("modified"), Type.Literal("deleted")]))),
	skippedReason: Type.Optional(Nullable(Type.String())),
});

export const RewindResult = Type.Object({
	applied: Type.Boolean(),
	partial: Type.Boolean(),
	dryRun: Type.Boolean(),
	mode: RewindMode,
	turnSeq: Type.Integer(),
	files: Type.Array(RewindFileItem),
	conflicts: Type.Array(Type.String()),
	restored: Type.Array(Type.String()),
	deleted: Type.Array(Type.String()),
	skipped: Type.Array(Type.Object({ path: Type.String(), reason: Type.String() })),
	failed: Type.Array(Type.Object({ path: Type.String(), reason: Type.String() })),
	truncatedFromSeq: Nullable(Type.Integer()),
	rewindId: Nullable(Type.String()),
	historyRevision: Type.Integer(),
});

// ── Messages ────────────────────────────────────────────────────────────────

export const CancelQueuedBody = Type.Object({
	clientRequestId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
	mode: Type.Union([Type.Literal("steer"), Type.Literal("follow_up")]),
	text: Type.String({ maxLength: 1_000_000 }),
	deferred: Type.Optional(Type.Boolean({ description: "Take back an item the server holds until the run ends (a /compact and what was queued after it). Absent: the first match in either place" })),
});

export const MAX_IMAGES = 16;

export const SendBody = Type.Object({
	interactive: Type.Optional(Type.Boolean({ description: "Explicit send from the composer; defaults to false. Never inherited by extension requests." })),
	text: Type.String({ minLength: 1, maxLength: 1_000_000 }),
	mode: Type.Optional(PromptMode),
	expectedRunId: Type.Optional(Type.String({ minLength: 1, maxLength: 128, description: "For steer and follow_up, reject a different active run with 409 run_changed" })),
	command: Type.Optional(Type.Object({ name: Type.Literal("compact"), instructions: Type.Optional(Type.String({ maxLength: 2000 })) }, { description: "Queue a command with follow_up. CLI chats use the advertised native command and also accept prompt when idle." })),
	images: Type.Optional(
		Type.Array(
			Type.Object({ type: Type.Literal("image"), data: Type.String({ description: "base64" }), mimeType: Type.String() }),
			{ maxItems: MAX_IMAGES },
		),
	),
	files: Type.Optional(
		Type.Array(
			Type.Object({
				name: Type.String({ minLength: 1, maxLength: 255 }), data: Type.String({ description: "base64" }),
				mediaTarget: Type.Optional(Type.String({ minLength: 64, maxLength: 64, description: "Selected model’s mediaTarget; required with media" })),
				media: Type.Optional(Type.Union([Type.Literal("audio"), Type.Literal("video")], { description: "Also supply this recording or video to the selected model. Omit for a normal file." })),
			}),
			{ maxItems: 8, description: "Saved under .pipaya/uploads/ in the session's working directory; the agent is told where" },
		),
	),
	clientRequestId: Type.Optional(
		Type.String({
			minLength: 1,
			maxLength: 128,
			description: "Client-generated idempotency key; duplicate retries within 5 minutes return the original 202 result without re-running",
		}),
	),
});
export const SendResult = Type.Object({ accepted: PromptMode });

export const MessagesQuery = Type.Object({
	after: Type.Optional(Type.Integer({ minimum: -1, description: "Return messages with seq greater than this" })),
	limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 5000, default: 1000 })),
	tail: Type.Optional(Type.Integer({ minimum: 1, maximum: 5000, description: "Return only the newest N messages (oldest first); with `before`, the newest N below it" })),
	before: Type.Optional(Type.Integer({ minimum: 0, description: "With `tail`: only messages with seq below this (paging back)" })),
	turn: Type.Optional(Type.Boolean({ description: "With `tail`: a page that starts inside a reply also carries the earlier part of that reply, back to its prompt" })),
	deferToolText: Type.Optional(Type.Boolean({ description: "Defer large plain read/bash/grep outputs; fetch the original row with after=seq-1 and limit=1" })),
	omitToolImages: Type.Optional(Type.Boolean({ description: "Strip inline base64 image blocks from toolResult messages (UI clients load saved images via /files)" })),
});
export const StoredMessage = Type.Object({
	deferredTextBytes: Type.Optional(Type.Integer()),
	seq: Type.Integer(),
	role: Type.String(),
	createdAt: Type.Integer(),
	message: Type.Unknown({ description: "pi-agent-core AgentMessage (user | assistant | toolResult)" }),
});
export const MessageList = Type.Object({ messages: Type.Array(StoredMessage) });

export const QuestionsQuery = Type.Object({ sessionId: Type.Optional(Type.String()) });
export const DecisionParams = Type.Object({ id: Type.String(), toolCallId: Type.String() });

// ── Questions (ctx.ask) ────────────────────────────────────────────────────

export const QuestionItem = Type.Object({
	question: Type.String(),
	options: Type.Optional(Type.Array(Type.String())),
	recommended: Type.Optional(Type.String({ description: "The option the agent recommends" })),
	scale: Type.Optional(Type.Boolean({ description: "The options are ordered steps of one scale" })),
	multiple: Type.Optional(Type.Boolean({ description: "Several options may be picked; the answer holds them one per line" })),
	descriptions: Type.Optional(Type.Array(Type.String(), { description: "One line per option, same order as `options`" })),
	allowFreeText: Type.Boolean(),
});
export const QuestionRequest = Type.Object({
	sessionId: Type.String(),
	toolCallId: Type.String(),
	question: Type.String(),
	options: Type.Optional(Type.Array(Type.String())),
	recommended: Type.Optional(Type.String({ description: "The option the agent recommends" })),
	scale: Type.Optional(Type.Boolean({ description: "The options are ordered steps of one scale" })),
	multiple: Type.Optional(Type.Boolean({ description: "Several options may be picked; the answer holds them one per line" })),
	descriptions: Type.Optional(Type.Array(Type.String(), { description: "One line per option, same order as `options`" })),
	allowFreeText: Type.Boolean(),
	items: Type.Optional(Type.Array(QuestionItem, { description: "Present when several questions were asked at once" })),
	independentApproval: Type.Optional(Type.Boolean()),
	permission: Type.Optional(Type.Boolean({ description: "An agent CLI asks before it runs a tool: answer with one of its options (a null answer refuses)" })),
	requestedAt: Type.Integer(),
});
export const QuestionList = Type.Object({ questions: Type.Array(QuestionRequest) });
const PrefValue = Type.Union([Type.String({ maxLength: 40 }), Type.Number(), Type.Boolean()]);
export const DevicePrefDeltas = Type.Array(Type.Object({
	key: Type.String({ maxLength: 80 }), before: Type.Optional(PrefValue), after: Type.Optional(PrefValue),
}, { additionalProperties: false }), { maxItems: 200 });
const SettingsChange = Type.Object({
	id: Type.Integer(), seq: Type.Integer(), at: Type.Integer(), changes: DevicePrefDeltas,
});
const WorkdirChange = Type.Object({
	actor: Type.Optional(Type.Union([Type.Literal("user"), Type.Literal("agent"), Type.Literal("system"), Type.Literal("peer")])),
	peerId: Type.Optional(Type.String()), peerName: Type.Optional(Type.String()), home: Type.Optional(Type.Boolean()),
	id: Type.Integer(), seq: Type.Integer(), from: Type.String(), to: Type.String(), back: Type.Boolean(), at: Type.Integer(),
});
const detailFields = {
	forkSource: Type.Optional(Type.Object({ revision: Type.Integer(), tail: Type.Integer() })),
	settingsChanges: Type.Optional(Type.Array(SettingsChange)),
	workdirChanges: Type.Optional(Type.Array(WorkdirChange)),
	status: SessionStatus, usage: Usage,
	chat: Type.Optional(Type.Object({ questions: Type.Array(QuestionRequest), hasEntries: Type.Boolean(), hasCheckpoints: Type.Boolean() })),
	context: Type.Optional(ContextUsage),
	compaction: Type.Optional(Type.Object({ supported: Type.Boolean(), autoEnabled: Type.Boolean() })),
};
export const SessionDetail = Type.Object({ ...sessionFields, ...detailFields });
export const CreatedSession = Type.Object({ ...sessionFields, bootstrap: Type.Optional(Type.Object(detailFields)) });

export const QuestionAnswerBody = Type.Object({
	requestedAt: Type.Optional(Type.Integer({ minimum: 0 })),
	answer: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 10_000 }), Type.Null()], { description: "For a single question. A multiple-choice answer holds its picks one per line. null: the user leaves it to the agent" })),
	answers: Type.Optional(Type.Array(Type.Union([Type.String({ minLength: 1, maxLength: 10_000 }), Type.Null()]), { description: "For several questions: one per item, in order (null: left to the agent)" })),
});

// ── Models, providers, tools ────────────────────────────────────────────────

export const ModelInfo = Type.Object({
	provider: Type.String(),
	id: Type.String(),
	name: Type.String(),
	api: Type.String(),
	reasoning: Type.Boolean(),
	openRouterTiers: Type.Optional(Type.Boolean()),
	serviceTiers: Type.Optional(Type.Array(Tier, { description: "A proxy model's speeds besides standard, as its owner listed them (OpenRouter models list theirs from the catalog: openRouterTiers)" })),
	tierCatalogId: Type.Optional(Type.String({ description: "A proxy model that follows the speeds OpenRouter lists for this catalog id (GET /configuration/catalog/tiers?model=…)" })),
	thinkingLevels: Type.Array(Thinking, { description: "Reasoning strengths this model accepts, weakest first; empty without reasoning" }),
	contextWindow: Type.Number(),
	maxTokens: Type.Number(),
	vision: Type.Boolean(),
	audioInput: Type.Optional(Type.Boolean()),
	videoInput: Type.Optional(Type.Boolean()),
	mediaTarget: Type.Optional(Type.String()),
	cliDelegate: Type.Optional(Type.Boolean({ description: "This CLI supports restricted headless delegation" })),
	agentFamily: Type.Optional(Type.String({ description: "Which agent keeps a chat's memory with this model: \"pi\" for every API model, \"acp:<provider>:<profile>\" per agent CLI profile. A session with messages switches only within its family (else 400 agent_locked; continue with POST /sessions/:id/handoff)" })),
	acpAuto: Type.Optional(Type.Boolean({ description: "An agent CLI model listed once for all accounts of its CLI (id `*/<model>`): a session created with or switched to it is put on an account that can run it (the one it is on when that can, else the first in the settings order), and its `model` then names that account" })),
	imageGeneration: Type.Boolean({ description: "Makes pictures instead of text. It cannot run a chat (409 image_model_not_chat); set it as the image model (GET/PUT /image-model) and agents draw with the generate_image tool" }),
	icon: Type.Optional(Type.String({ description: "Brand mark chosen for this model in its connection settings" })),
	defaultThinkingLevel: Type.Optional(Thinking),
	defaultServiceTier: Type.Optional(Tier),
	configured: Type.Boolean({ description: "A usable credential exists for this model's provider" }),
	available: Type.Boolean({ description: "false = the connection's own model list no longer contains this model" }),
});
export const ModelsQuery = Type.Object({
	provider: Type.Optional(Type.String()),
	configured: Type.Optional(Type.Boolean({ description: "Only models that are ready to use" })),
});
export const ModelList = Type.Object({ models: Type.Array(ModelInfo) });

export const ProviderInfo = Type.Object({
	id: Type.String(),
	name: Type.String(),
	configured: Type.Boolean(),
	storedCredential: Nullable(Type.String({ description: "Credential type kept in SQLite, if any" })),
	accountEmail: Type.Optional(Type.String({ description: "Email of the signed-in (OAuth) account, when the provider reveals one" })),
	loginMethods: Type.Array(Type.Union([Type.Literal("api_key"), Type.Literal("oauth")]), { description: "How a client can sign in: \"api_key\" = paste a key (PUT credential), \"oauth\" = browser/device login (POST /providers/:id/login)" }),
	oauthLabel: Type.Optional(Type.String({ description: "Label of the OAuth option, e.g. \"Sign in with ChatGPT\"" })),
	apiKey: Type.Optional(Type.Boolean({ description: "Takes an API key (false: a subscription sign-in only, e.g. openai-codex)" })),
	builtin: Type.Boolean({ description: "Ships with the SDK (false = user-defined endpoint or extension)" }),
	icon: Type.Optional(Type.String({ description: "The connection's own logo beside its name: an agent CLI's logo (antigravity, claude-code, codex), or the one chosen for a custom connection (a mark id or an uploaded `img:` image). Absent = the pipaya mark, or for a built-in provider its maker's mark." })),
});
export const ProviderList = Type.Object({ providers: Type.Array(ProviderInfo) });
export const LoginStartBody = Type.Object({ type: Type.Union([Type.Literal("api_key"), Type.Literal("oauth")]) }, { additionalProperties: false });
export const LoginAnswerBody = Type.Object({ promptId: Type.Integer(), value: Type.String({ maxLength: 10_000 }) }, { additionalProperties: false });
export const LoginState = Type.Object({
	id: Type.String(),
	providerId: Type.String(),
	type: Type.Union([Type.Literal("api_key"), Type.Literal("oauth")]),
	status: Type.Union([Type.Literal("running"), Type.Literal("done"), Type.Literal("error"), Type.Literal("cancelled")]),
	events: Type.Array(Type.Unknown(), { description: "Announcements so far: {type:\"auth_url\",url} to open, {type:\"device_code\",userCode,verificationUri}, {type:\"info\"|\"progress\",message}" }),
	prompt: Nullable(Type.Unknown({ description: "Open question: {id,type:\"text\"|\"secret\"|\"manual_code\"|\"select\",message,options?}; answer it via POST /logins/:id/answer" })),
	error: Type.Optional(Type.String()),
});
export const CredentialBody = Type.Object({ key: Type.String({ minLength: 1 }) });
export const Ok = Type.Object({ ok: Type.Boolean() });

export const ToolList = Type.Object({
	tools: Type.Array(Type.Object({ name: Type.String(), description: Type.String() })),
	defaults: Type.Array(Type.String()),
});

/** Without the token only `ok` is returned: load figures are nobody's business but the owner's. */
export const Health = Type.Object({
	ok: Type.Boolean(),
	/** App version, wire-protocol version and the oldest client protocol still served (see version.ts). Public: a client must read them before it has a token. */
	version: Type.Optional(Type.String()),
	protocol: Type.Optional(Type.Integer()),
	minClientProtocol: Type.Optional(Type.Integer()),
	canary: Type.Optional(Type.Boolean()),
	uptimeMs: Type.Optional(Type.Integer()),
	runningSessions: Type.Optional(Type.Integer()),
	subscribers: Type.Optional(Type.Integer()),
});

export const UpdateStatus = Type.Object({
	managed: Type.Boolean({ description: "The server can update itself and be restarted by its service manager" }),
	reason: Type.Optional(Type.Union([Type.Literal("disabled"), Type.Literal("unmanaged"), Type.Literal("not_git"), Type.Literal("detached"), Type.Literal("fetch_failed")])),
	ref: Nullable(Type.String()),
	current: Nullable(Type.String({ description: "Commit of the running checkout (diagnostics; show the version to people)" })),
	latest: Nullable(Type.String({ description: "Commit the release tag points at" })),
	currentVersion: Nullable(Type.String({ description: "The version this server runs, e.g. 0.5.0" })),
	latestVersion: Nullable(Type.String({ description: "The version at the release tag; null when it could not be read" })),
	available: Type.Boolean(),
	pending: Type.Boolean({ description: "True when an update is queued to run as soon as running sessions finish" }),
	runningSessions: Type.Integer({ description: "Number of sessions currently mid-turn" }),
	restartBlocker: Nullable(Type.Union([Type.Literal("work"), Type.Literal("goal"), Type.Literal("terminal")])),
	checkedAt: Type.Integer(),
});
export const UpdateResult = Type.Object({
	ok: Type.Boolean(),
	from: Type.String(),
	to: Type.String(),
	fromVersion: Nullable(Type.String()),
	toVersion: Nullable(Type.String()),
	restarting: Type.Boolean(),
	pending: Type.Optional(Type.Boolean()),
	runningSessions: Type.Optional(Type.Integer()),
});
export const UpdateCancelResult = Type.Object({ ok: Type.Boolean(), cancelled: Type.Boolean() });
export const UpdateBody = Type.Object(
	{
		force: Type.Optional(Type.Boolean()),
		queue: Type.Optional(Type.Boolean({ description: "When sessions are running, wait for them to finish and apply automatically instead of failing with 409" })),
	},
	{ additionalProperties: false },
);

// ── Events ──────────────────────────────────────────────────────────────────

export const PipayaEventSchema = Type.Object(
	{
		id: Type.Integer({ description: "Global cursor for persisted events; 0 for ephemeral events" }),
		sessionId: Nullable(Type.String()),
		type: Type.String(),
		ts: Type.Integer(),
		data: Type.Unknown({ description: "Shape depends on `type`; see GET /events/types" }),
	},
	{ description: "Event envelope" },
);

const recovery = Type.Optional(Type.String({ description: "Set to '1' to return prunedThrough in the activity view or signal replay_reset on SSE when the cursor needs a new snapshot" }));
export const StreamQuery = Type.Object({
	recovery,
	after: Type.Optional(Type.Integer({ minimum: 0, description: "Replay persisted events with id > after, then go live. Same as the Last-Event-ID header." })),
	types: Type.Optional(Type.String({ description: "Comma-separated event types to receive" })),
	token: Type.Optional(Type.String({ description: "Auth token, for EventSource which cannot set headers" })),
	ping: Type.Optional(Type.String({ description: "Set to '1' to receive named SSE 'ping' heartbeat events instead of comments" })),
	probe: Type.Optional(Type.String({ description: "With ping=1 on /events, set to '1' to request stream_id and enable POST /events/probe" })),
});
export const HistoryQuery = Type.Object({
	recovery,
	view: Type.Optional(Type.Literal("activity", { description: "Return the cursor and live activity instead of historical events" })),
	sessionId: Type.Optional(Type.String()),
	after: Type.Optional(Type.Integer({ minimum: 0, default: 0 })),
	limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000, default: 200 })),
});
export const HistoryResult = Type.Object({ events: Type.Array(PipayaEventSchema), latestId: Type.Integer(), prunedThrough: Type.Optional(Type.Integer()), activity: Type.Optional(ActivityInfo) });

const Message = Type.Unknown({ description: "pi-agent-core AgentMessage" });
const ToolRef = { toolCallId: Type.String(), toolName: Type.String() };

export interface EventDef {
	type: EventType;
	/** false = delivered live only (id 0), never replayed. */
	persisted: boolean;
	description: string;
	data: TSchema;
}

/** Machine-readable event payload catalog exposed through /events/types. */
export const EVENTS: EventDef[] = [
	{ type: "device_revoked", persisted: false, description: "A device was removed from the device list; that device should stop reporting to this server", data: Type.Object({ deviceId: Type.String() }) },
	{ type: "session_unread", persisted: false, description: "A session's unread mark changed (sessionId is null): `kind` is null once it was read on some device", data: Type.Object({ sessionId: Type.String(), kind: Nullable(Type.Union([Type.Literal("done"), Type.Literal("failed")])) }) },
	{ type: "notification", persisted: false, description: "Live OS notification addressed to one device; do not replay", data: Type.Object({ deviceId: Type.String(), notification: Type.Object({ id: Type.String(), at: Type.Integer(), source: Type.String(), title: Type.String(), body: Type.Optional(Type.String()), kind: Type.Optional(Type.String()), sessionId: Type.Optional(Type.String()), key: Type.Optional(Type.String()) }) }) },
	{
		type: "configuration_updated", persisted: true,
		description: "Custom provider or default model settings changed (no secrets; refetch GET /configuration)",
		data: Type.Object({ scope: Type.Union([Type.Literal("provider"), Type.Literal("defaults"), Type.Literal("endpoint-default"), Type.Literal("workdir"), Type.Literal("system-prompt"), Type.Literal("model-roles"), Type.Literal("compaction"), Type.Literal("system-model"), Type.Literal("fallback-model"), Type.Literal("retention"), Type.Literal("image-model")]), roles: Type.Optional(Type.Unknown()), id: Type.Optional(Type.String()), action: Type.Optional(Type.String()), defaults: Type.Optional(Type.Unknown()), effectiveDefaults: Type.Optional(Type.Unknown()), saved: Type.Optional(Type.Unknown()), effective: Type.Optional(Type.Unknown()), fallback: Type.Optional(Type.Unknown()) }),
	},
	{ type: "acp_usage_updated", persisted: false, description: "An agent-CLI account's plan limits were read again and changed (sessionId is null; refetch GET /acp/usage). Live only", data: Type.Object({ profileId: Type.String() }) },
	{
		type: "schedules_updated", persisted: false,
		description: "A scheduled task was created, changed, deleted or ran (sessionId is null; refetch GET /schedules). Live only: a client that reconnects refetches anyway",
		data: Type.Object({ id: Nullable(Type.String()), action: Type.Union([Type.Literal("created"), Type.Literal("updated"), Type.Literal("deleted"), Type.Literal("ran")]) }),
	},
	{
		type: "goals_updated", persisted: false,
		description: "A session's goal was set, updated, accounted or cleared (sessionId is null; refetch GET /goals). Live only: a client that reconnects refetches anyway",
		data: Type.Object({ sessionId: Type.String(), action: Type.Union([Type.Literal("set"), Type.Literal("updated"), Type.Literal("cleared")]) }),
	},
	{
		type: "server_update_changed", persisted: false,
		description: "Server self-update state changed (queued while sessions run, running count changed, applying, restarting, failed, or cancelled; sessionId is null)",
		data: Type.Object({
			phase: Type.Union([Type.Literal("idle"), Type.Literal("pending"), Type.Literal("updating"), Type.Literal("restarting"), Type.Literal("error")]),
			pending: Type.Boolean(),
			runningSessions: Type.Integer(),
			toVersion: Type.Optional(Nullable(Type.String())),
			code: Type.Optional(Type.String()),
			message: Type.Optional(Type.String()),
		}),
	},
	{
		type: "skills_updated", persisted: true,
		description: "A skill was switched on/off globally, for a project or for one session (event sessionId is null; the payload's sessionId names the session for scope session; refetch GET /skills). Also published (empty name, source \"files\") when files under ~/.agents or a project's .agents/.pi change on disk, e.g. a skill or a file an extension command reads was added or edited (refetch GET /skills and GET /server-extensions/commands). Running sessions pick the change up on their next message",
		data: Type.Object({ name: Type.String(), scope: Type.Union([Type.Literal("global"), Type.Literal("project")]), project: Type.String(), source: Type.Optional(Type.Literal("files")) }),
	},
	{
		type: "mcp_updated", persisted: false,
		description: "An MCP server was added, changed, removed, connected or lost its connection (refetch GET /mcp)",
		data: Type.Object({}),
	},
	{
		type: "extension_settings_updated", persisted: true,
		description: "An extension's settings were saved or deleted (sessionId is null; refetch GET /extensions/settings/:id or GET /extensions/settings). `origin` is the device that wrote it, so it can skip its own echo",
		data: Type.Object({
			id: Type.String(),
			action: Type.Union([Type.Literal("saved"), Type.Literal("deleted")]),
			updatedAt: Type.Optional(Type.Integer({ description: "Unix ms of the write (saved only)" })),
			origin: Type.Optional(Type.String()),
		}),
	},
	{
		type: "client_settings_updated", persisted: true,
		description: "A server-scoped client setting changed (sessionId is null; refetch GET /client-settings/:key). `origin` is the device that wrote it, so it can skip its own echo",
		data: Type.Object({ key: Type.String(), updatedAt: Type.Integer(), origin: Type.Optional(Type.String()) }),
	},
	{
		type: "sidebar_icons_updated", persisted: true,
		description: "An icon of a sidebar project or folder changed (sessionId is null; refetch GET /sidebar/icons)",
		data: Type.Object({}),
	},
	{
		type: "device_prefs_requested", persisted: false,
		description: "An agent asked one device to change its own preferences (sessionId is null). That device fetches GET /device-prefs/:deviceId/changes, applies them and acknowledges; every other device ignores it. Live only",
		data: Type.Object({ deviceId: Type.String(), id: Type.String() }),
	},
	{
		type: "device_prefs_reported", persisted: false,
		description: "A device reported preferences that differ from its last report, or reported for the first time (sessionId is null; read GET /device-prefs/:deviceId). Live only",
		data: Type.Object({ deviceId: Type.String() }),
	},
	{
		type: "locales_updated", persisted: true,
		description: "A UI language pack was saved or deleted (sessionId is null; refetch GET /locales, then GET /locales/:tag for changed packs)",
		data: Type.Object({ tag: Type.String(), action: Type.Union([Type.Literal("saved"), Type.Literal("deleted")]), updatedAt: Type.Integer() }),
	},
	{ type: "group_created", persisted: true, description: "A session group was created (sessionId is null)", data: Type.Object({ id: Type.String(), name: Type.String(), layout: Type.Unknown(), createdAt: Type.Integer(), updatedAt: Type.Integer() }) },
	{ type: "group_updated", persisted: true, description: "A group was renamed, re-laid-out, or lost a session (sessionId is null)", data: Type.Object({ id: Type.String(), name: Type.String(), layout: Type.Unknown(), createdAt: Type.Integer(), updatedAt: Type.Integer() }) },
	{ type: "group_deleted", persisted: true, description: "A group was deleted, or emptied (sessionId is null)", data: Type.Object({ id: Type.String() }) },
	{ type: "acp_state", persisted: false, description: "Live agent CLI modes, commands, plan or context changed", data: Type.Object({ acp: AcpState }) },
	{ type: "terminal_created", persisted: false, description: "A terminal was opened on the server (sessionId is null)", data: Type.Object({ id: Type.String(), title: Type.String(), cwd: Type.String(), shell: Type.String(), pty: Type.Boolean(), pid: Type.Integer(), createdAt: Type.Integer() }) },
	{ type: "terminal_updated", persisted: false, description: "A terminal was renamed (sessionId is null)", data: Type.Object({ id: Type.String(), title: Type.String(), cwd: Type.String(), shell: Type.String(), pty: Type.Boolean(), pid: Type.Integer(), createdAt: Type.Integer() }) },
	{ type: "terminal_closed", persisted: false, description: "A terminal's shell exited or was closed (sessionId is null)", data: Type.Object({ id: Type.String(), exitCode: Type.Union([Type.Integer(), Type.Null()]) }) },
	{ type: "session_created", persisted: true, description: "A session was created", data: Session },
	{ type: "app_settings_changed", persisted: true, description: "Agent app settings applied on a device before message seq", data: SettingsChange },
	{ type: "workdir_changed", persisted: true, description: "Working folder switched before message seq (or at the current tail)", data: WorkdirChange },
	{ type: "session_updated", persisted: true, description: "Session settings changed", data: Session },
	{ type: "session_deleted", persisted: true, description: "A session was deleted (sessionId is null)", data: Type.Object({ id: Type.String() }) },
	{
		type: "session_forked",
		persisted: true,
		description: "Emitted on the new session after copying history",
		data: Type.Object({ from: Type.String(), atSeq: Nullable(Type.Integer()), messages: Type.Integer() }),
	},
	{ type: "tool_icons_updated", persisted: false, description: "The icon catalog changed; refetch GET /tool-icons", data: Type.Object({}) },
	{ type: "extensions_updated", persisted: false, description: "Server extensions were (re)loaded; refetch GET /server-extensions (sessionId is null)", data: Type.Object({ names: Type.Array(Type.String()) }) },
	{ type: "extension_panel_updated", persisted: false, description: "A server extension changed the page it shows above its settings form (`pi.ui.setPanel`); `panel` is the new tree or null (sessionId is null). Live only: GET /server-extensions has the current one", data: Type.Object({ extension: Type.String(), panel: Type.Unknown() }) },
	{ type: "extension_error", persisted: false, description: "A server extension threw in a hook, command or method (sessionId is null)", data: Type.Object({ extension: Type.String(), where: Type.String(), message: Type.String() }) },
	{ type: "extension_event", persisted: true, description: "A custom event an extension published for clients (`ephemeral` ones are live only)", data: Type.Object({ extension: Type.String(), type: Type.String(), data: Type.Unknown() }) },
	{ type: "extension_entry", persisted: true, description: "An extension stored a custom entry on the session (see GET /sessions/:id/extension-entries)", data: Type.Object({ id: Type.Integer(), extension: Type.String(), type: Type.String(), data: Type.Unknown(), createdAt: Type.Integer() }) },
	{ type: "compaction_started", persisted: true, description: "A compaction began writing its summary", data: Type.Object({ reason: Type.Union([Type.Literal("manual"), Type.Literal("threshold")]) }) },
	{ type: "compaction_finished", persisted: true, description: "The summary is saved; the model now sees it instead of the older messages", data: Type.Object({ tokensBefore: Type.Integer(), context: ContextUsage, usage: Usage }) },
	{ type: "compaction_failed", persisted: true, description: "A compaction failed or was cancelled; the context is unchanged", data: Type.Object({ aborted: Type.Boolean(), errorMessage: Type.Optional(Type.String()) }) },
	{ type: "context_updated", persisted: true, description: "The size of what the model will see changed", data: Type.Object({ context: ContextUsage }) },
	{ type: "run_retrying", persisted: false, description: "The model provider failed for a moment (e.g. 502); the call is retried after delayMs. provider/model identify the failed call, not the current session selection. Live only: cleared by the next message_start or run_finished. `restart` means a new attempt is planned. With `pendingDrop`, wait for reply_dropped before discarding the failed message; the backoff may be cancelled", data: Type.Object({ provider: Type.Optional(Type.String()), model: Type.Optional(Type.String()), attempt: Type.Integer(), maxRetries: Type.Integer(), delayMs: Type.Integer(), restart: Type.Optional(Type.Boolean()), pendingDrop: Type.Optional(Type.Boolean()), reason: Type.Optional(Type.String({ maxLength: 200, description: "Short, secret-free cause of the failure (status code, ECONNREFUSED …); absent on older servers" })), offline: Type.Optional(Type.Boolean({ description: "The server machine has no internet connection: the call is repeated once it is back, and delayMs is the pause before the next connection check" })) }) },
	{ type: "run_model_switched", persisted: false, description: "A retryable failure on provider/model is being retried immediately on the session's newly selected target. Clears the retry countdown.", data: Type.Object({ provider: Type.String(), model: Type.String(), target: Type.Object({ provider: Type.String(), model: Type.String() }) }) },
	{ type: "run_queued", persisted: false, description: "The model call waits for a free slot: its connection or CLI account (`scope` provider) or model (`scope` model) already runs `limit` requests (`maxConcurrent`), so it is sent when one ends instead of failing with 429. `queued: false` when it got its slot or gave up. Live only", data: Type.Object({ queued: Type.Boolean(), active: Type.Integer(), limit: Type.Integer(), scope: Type.Union([Type.Literal("provider"), Type.Literal("model")]) }) },
	{ type: "session_budget", persisted: true, description: "Non-cache token usage reached 80% or paused the session at its threshold", data: Type.Object({ used: Type.Number(), budget: Type.Integer(), paused: Type.Boolean() }) },
	{ type: "run_started", persisted: true, description: "The agent began working. `origin` peer = started by another session's message or a server report to a watcher, schedule = started by a scheduled task, goal = automatic goal continuation (absent in older records = user)", data: Type.Object({ mode: Type.String(), runId: Type.Optional(Type.String()), origin: Type.Optional(Type.Union([Type.Literal("user"), Type.Literal("peer"), Type.Literal("schedule"), Type.Literal("goal")])) }) },
	{
		type: "run_finished",
		persisted: true,
		description: "The run ended. Safe point to treat the session as idle",
		data: Type.Object({
			status: Type.Union([Type.Literal("ok"), Type.Literal("error"), Type.Literal("aborted")]),
			error: Nullable(Type.String()),
			durationMs: Type.Integer(),
			origin: Type.Optional(Type.Union([Type.Literal("user"), Type.Literal("peer"), Type.Literal("schedule"), Type.Literal("goal")], { description: "Who the run was for; peer = agent-to-agent traffic, which the quietPeers notification policy keeps silent; schedule = a scheduled task (notifies like user); goal = automatic continuation of a session goal (silent while active, notifies on final stop). The last hop of an agent-to-agent chain a user run started (A → B → A, A passes nothing more on) ends as user, so it notifies" })),
			usage: Usage,
			cause: Type.Optional(Type.Union([Type.Literal("user"), Type.Literal("limit"), Type.Literal("budget"), Type.Literal("close"), Type.Literal("shutdown"), Type.Literal("restart"), Type.Literal("force")], { description: "Who stopped the run from outside; absent when it ended by itself (or in an older record)" })),
			queuePreserved: Type.Optional(Type.Boolean({ description: "Unconsumed messages remain queued until the session resumes" })),
			recalledPrompt: Type.Optional(Type.Object({
				text: Type.String(),
				fromSeq: Nullable(Type.Integer()),
			}, { description: "Present when a direct user prompt was aborted before any assistant text or tool call and rolled back from the transcript so the client can restore it to the composer" })),
		}),
	},
	{ type: "agent_start", persisted: true, description: "pi-agent-core lifecycle", data: Type.Object({}) },
	{ type: "agent_end", persisted: true, description: "pi-agent-core lifecycle", data: Type.Object({ messageCount: Type.Integer() }) },
	{ type: "turn_start", persisted: true, description: "One LLM call plus its tool executions begins", data: Type.Object({}) },
	{
		type: "turn_end",
		persisted: true,
		description: "A turn finished. Replayed/history events store only the marker (`toolResults: []`, no `message`); read stored messages via GET /sessions/:id/messages.",
		data: Type.Object({ message: Type.Optional(Message), toolResults: Type.Array(Type.Unknown()) }),
	},
	{
		type: "message_start",
		persisted: true,
		description: "A message began (user, assistant or toolResult). Replayed/history events store only `{ message: { role } }`; read full messages via message_end or GET /sessions/:id/messages.",
		data: Type.Object({ message: Type.Union([Message, Type.Object({ role: Type.String() })]) }),
	},
	{
		type: "message_update",
		persisted: false,
		description:
			"Streaming delta of the assistant message. `event.type` is one of start, text_start/delta/end, thinking_start/delta/end, toolcall_start/delta/end, done, error. The heavy `partial` snapshot is removed; rebuild by appending deltas.",
		data: Type.Object({
			event: Type.Object({
				type: Type.String(),
				contentIndex: Type.Optional(Type.Integer()),
				offset: Type.Optional(Type.Integer({ minimum: 0, description: "UTF-16 length before this text or thinking delta, including any part already seen in a streamingMessage snapshot" })),
				delta: Type.Optional(Type.String()),
				content: Type.Optional(Type.String()),
				toolCall: Type.Optional(Type.Unknown()),
				reason: Type.Optional(Type.String()),
			}),
		}),
	},
	{
		type: "message_end",
		persisted: true,
		description: "A message is complete and stored. `seq` matches GET /sessions/:id/messages. `usage` (live only, after assistant messages and delegate results) is the session's new total",
		data: Type.Object({ seq: Type.Integer(), message: Message, usage: Type.Optional(Usage), clientRequestId: Type.Optional(Type.Union([Type.String(), Type.Null()])) }),
	},
	{
		type: "reply_dropped",
		persisted: true,
		description: "A failed assistant reply was removed. Discard it before the same seq is reused, also on reconnect.",
		data: Type.Object({ seq: Type.Integer() }),
	},
	{ type: "tool_execution_start", persisted: true, description: "A tool started", data: Type.Object({ ...ToolRef, args: Type.Unknown() }) },
	{
		type: "tool_execution_update",
		persisted: false,
		description: "Partial tool output, e.g. streaming bash output",
		data: Type.Object({ ...ToolRef, args: Type.Optional(Type.Unknown()), partialResult: Type.Unknown() }),
	},
	{
		type: "tool_execution_end",
		persisted: true,
		description: "A tool finished or was blocked",
		data: Type.Object({ ...ToolRef, result: Type.Unknown(), isError: Type.Boolean(), durationMs: Type.Optional(Type.Number()) }),
	},
	{ type: "question_requested", persisted: true, description: "The agent asked the user a question (ctx.ask); answer with POST /sessions/:id/questions/:toolCallId", data: QuestionRequest },
	{
		type: "question_resolved",
		persisted: true,
		description: "A question was answered or its run was aborted",
		data: Type.Object({
			toolCallId: Type.String(),
			requestedAt: Type.Optional(Type.Number()),
			answered: Type.Boolean(),
			source: Type.Union([Type.Literal("user"), Type.Literal("abort")]),
		}),
	},
	{
		type: "queue_recovery",
		persisted: true,
		description: "Unsent input available for manual recovery. Reset clears the dead run's waiting list, not the composer's draft.",
		data: Type.Object({ head: Nullable(RecoveryHead), reset: Type.Optional(Type.Boolean()) }),
	},
	{
		type: "queue_changed",
		persisted: true,
		description: "An undelivered user message was edited or swapped with its neighbour",
		data: Type.Object({ clientRequestId: Type.Optional(Type.String()), mode: Type.String(), text: Type.String(), replacement: Type.Optional(Type.String()), swap: Type.Optional(Type.String()), target: Type.Optional(Type.String()) }),
	},
	{
		type: "message_queued",
		persisted: true,
		description: "A steer or follow_up message was accepted during a run. `deferred`: the server holds it until the run ends (a command, or a message queued behind one)",
		data: Type.Object({ clientRequestId: Type.Optional(Type.String()), mode: Type.String(), text: Type.String(), deferred: Type.Optional(Type.Boolean()) }),
	},
	{
		type: "message_dequeued",
		persisted: true,
		description: "A queued steer or follow_up message was cancelled before it was delivered. `reason` stopped: the run it waited for was stopped, which drops everything still queued (the client that queued it may hand it back to its input)",
		data: Type.Object({ clientRequestId: Type.Optional(Type.String()), mode: Type.String(), text: Type.String(), deferred: Type.Optional(Type.Boolean()), reason: Type.Optional(Type.Literal("stopped")) }),
	},
	{
		type: "provider_updated",
		persisted: true,
		description: "A provider credential was set or removed (sessionId is null)",
		data: Type.Object({ id: Type.String(), configured: Type.Boolean() }),
	},
	{
		type: "workspace_changed",
		persisted: false,
		description: "The agent edited, wrote, or ran a shell command in the session's working directory (live hint for workspace file viewers)",
		data: Type.Object({
			tool: Type.String(),
			path: Nullable(Type.String()),
		}),
	},
	{
		type: "follow_up_suggestions",
		persisted: false,
		description: "Suggested follow-up prompts generated by the system model for the latest completed reply (empty array clears them)",
		data: Type.Object({
			afterSeq: Type.Integer(),
			suggestions: Type.Array(Type.String()),
		}),
	},
	{
		type: "session_rewound",
		persisted: true,
		description: "Workspace files (and optionally chat messages) were rewound to before `turnSeq`",
		data: Type.Object({
			rewindId: Type.String(),
			turnSeq: Type.Integer(),
			mode: RewindMode,
			partial: Type.Optional(Type.Boolean()),
			restored: Type.Array(Type.String()),
			deleted: Type.Array(Type.String()),
			failed: Type.Optional(Type.Array(Type.Object({ path: Type.String(), reason: Type.String() }))),
			truncatedFromSeq: Nullable(Type.Integer()),
		}),
	},
	{
		type: "peer_event",
		persisted: false,
		description: "Ephemeral peer handoff emitted after a session sends, creates, answers, or reports to another session (no message body)",
		data: Type.Object({
			from: Type.String(),
			to: Type.String(),
			kind: Type.Union(PEER_EVENT_KINDS.map((k) => Type.Literal(k))),
			group: Type.Optional(Type.String()),
		}),
	},
];

export const EventTypeList = Type.Object({
	events: Type.Array(
		Type.Object({ type: Type.String(), persisted: Type.Boolean(), description: Type.String(), data: Type.Unknown({ description: "JSON Schema of `data`" }) }),
	),
});

