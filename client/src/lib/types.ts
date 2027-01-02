import type { EventType as SharedEventType, SettingsChange, WorkdirChange } from "@shared/events";
import type { GoalStatus, GoalStopReason } from "@shared/goals";
import { THINKING_LEVELS, type ThinkingLevel } from "@shared/thinking";

/* ---------- REST API shapes ---------- */

/** A named split-window arrangement of sessions, stored on the server so every client shows the same one. */
export interface Group {
	id: string;
	name: string;
	layout: import("./layout").Layout;
	createdAt: number;
	updatedAt: number;
}

/**
 * Every strength a model can be asked for, weakest first. `off` asks for no reasoning at all (the server sends no
 * effort, or the provider's "none"), so a model that always reasons keeps its own default.
 */
export { THINKING_LEVELS, type ThinkingLevel };
export type ServiceTier = "default" | "flex" | "priority" | "ultrafast";
export type SendMode = "prompt" | "steer" | "follow_up";

/** A model with the reasoning strength to run it at; the two are always chosen together. */
export interface ModelChoice extends ModelSelection {
	thinkingLevel?: ThinkingLevel;
}
export type CompactionPromptStyle = "default" | "concise" | "code";
export interface CompactionPrompt {
	style: CompactionPromptStyle;
	instructions: string;
	override: string | null;
}
export interface CompactionSettings {
	/** Compact automatically before a prompt when the context is nearly full */
	auto: boolean;
	/** The model (and strength) that writes the summary; null = the session's own model */
	model: ModelChoice | null;
	/** Auto-compaction runs once the context uses at least this percent of the model's window */
	thresholdPercent: number;
	/** Approximate tokens of recent conversation kept verbatim (absent on older servers) */
	keepRecentTokens?: number;
	/** Maximum output tokens for the summary (absent on older servers) */
	summaryMaxTokens?: number;
	/** Write the summary in the background shortly before auto-compaction is due (absent on older servers) */
	prepareAhead?: boolean;
	/** Summary prompt style, extra instructions, and optional full override (absent on older servers) */
	prompt?: CompactionPrompt;
}
/** One model's own compaction settings (server/src/compaction.ts `ModelCompactionSchema`); absent = the server-wide value. */
export interface ModelCompaction {
	auto?: boolean;
	model?: ModelChoice;
	thresholdPercent?: number;
	keepRecentTokens?: number;
}
export interface RenderedCompactionPrompt {
	defaultBody: string;
	lockedFooter?: string;
}
export interface CompactionSettingsInfo {
	settings: CompactionSettings;
	defaults: CompactionSettings;
	renderedPrompt?: RenderedCompactionPrompt;
}
export interface SystemPromptInfo {
	saved: string | null;
	effective: string;
	fallback: string;
}
export interface RetentionSettings {
	/** Delete sessions not used for `days` days */
	enabled: boolean;
	days: number;
	/** Only closed sessions; active ones are kept however old */
	onlyClosed: boolean;
}
export interface RetentionPreview {
	settings: RetentionSettings;
	items: { id: string; title: string; closed: boolean; updatedAt: number }[];
}
export interface RetentionInfo {
	settings: RetentionSettings;
	defaults: RetentionSettings;
	/** When the last clean-up ran (ms); null = never */
	lastRun: number | null;
	lastDeleted: number;
	/** Sessions the policy would delete now */
	due: number;
}
export interface ImageModelSettings {
	/** The image model agents draw with (the generate_image tool); null = off */
	model: { provider: string; model: string } | null;
}
export interface ImageModelSettingsInfo { settings: ImageModelSettings; defaults: ImageModelSettings }
export interface SystemModelTasks {
	/** Replace the truncated first-message title with a short generated title */
	sessionTitle: boolean;
	/** Write a short session role/purpose shown in @mentions and peer briefs */
	sessionPurpose: boolean;
	/** Replace a new top-level session's codename (@A1) with a topic-based @name handle */
	sessionName: boolean;
	/** Suggest a descriptive name for a newly created split-window group */
	groupName: boolean;
	/** Suggest 2-3 likely follow-up prompts below each completed assistant reply (absent on older servers) */
	followUpSuggestions?: boolean;
}
export type PromptLanguage = "auto" | "ko" | "en";
export type SessionTitleStyle = "default" | "concise" | "tagged";
export type SessionPurposeStyle = "default" | "concise" | "detailed";
export type SessionNameStyle = "default" | "ascii" | "native";
export type GroupNameStyle = "default" | "project" | "concise";
export type FollowUpStyle = "default" | "verify" | "next";
export interface SystemModelPrompts {
	language: PromptLanguage;
	describe: { override: string | null };
	sessionTitle: { style: SessionTitleStyle; instructions: string };
	sessionPurpose: { style: SessionPurposeStyle; instructions: string };
	sessionName: { style: SessionNameStyle; instructions: string };
	groupName: { style: GroupNameStyle; instructions: string; override: string | null };
	followUpSuggestions: { style: FollowUpStyle; count: number; instructions: string; override: string | null };
	refresh: { instructions: string; override: string | null };
}
export interface SystemModelSettings {
	/** The light model that runs background system tasks; null = off */
	model: ModelChoice | null;
	/** Per-task toggles (may be absent on older servers) */
	tasks?: SystemModelTasks;
	/** Re-check auto-generated title and purpose every N user messages; 0 = off (may be absent on older servers) */
	refreshEvery?: number;
	/** Per-task prompt styles, custom instructions, and overrides (may be absent on older servers) */
	prompts?: SystemModelPrompts;
}
export interface RenderedPrompt {
	defaultBody: string;
	lockedFooter: string;
}
export interface SystemModelRenderedPrompts {
	describe: RenderedPrompt;
	refresh: RenderedPrompt;
	groupName: RenderedPrompt;
	followUpSuggestions: RenderedPrompt;
}
export interface SystemModelSettingsInfo {
	settings: SystemModelSettings;
	defaults: SystemModelSettings;
	renderedPrompts?: SystemModelRenderedPrompts;
}
export interface FallbackModelSettings {
	/** Automatic fallback model used after repeated zero-output upstream failures; null = off */
	model: ModelChoice | null;
}
export interface FallbackModelSettingsInfo { settings: FallbackModelSettings; defaults: FallbackModelSettings }


export interface Session {
	tokenBudget?: number | null;
	runtime?: "acp" | "acp-tty";
	id: string;
	title: string;
	/** How other sessions address this one (`@name`); unique among all sessions, a closed one keeps its own */
	name: string;
	/** What this session's agent works on, written by the system model; "" until then */
	purpose: string;
	/** Absolute path inside the workspace root */
	cwd: string;
	/** Working folder override for tools. The sidebar and project instructions follow the home `cwd`. */
	activeDir?: string | null;
	provider: string;
	model: string;
	thinkingLevel: ThinkingLevel;
	serviceTier?: ServiceTier | null;
	/** Agent CLI chat kept on the account its model names (chosen by account in the picker); automatic switching leaves it there */
	accountPinned?: boolean;
	systemPrompt: string;
	tools: string[];
	/** Missing on older servers; omitted tool names inherit the server default. */
	toolOverrides?: Record<string, boolean>;
	parentId: string | null;
	/** Closed sessions are hidden from the active list; reopen with PATCH closed=false */
	closed: boolean;
	/** Dedicated to scheduled tasks: separated from regular working-directory folders while remaining active for the scheduler. */
	scheduled?: boolean;
	/** The session this one is listed under (an agent made it with `peer create`); missing on older servers */
	listedUnder?: string | null;
	/** Unix ms */
	createdAt: number;
	/** Unix ms */
	updatedAt: number;
}

export interface Usage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	/** USD */
	cost: number;
	turns: number;
}

/** Server-side model context, not cumulative billing usage. null means it is not yet measurable. */
export interface ContextUsage {
	tokens: number | null;
	contextWindow: number;
}

/** Exact server-side instruction snapshot plus an auditable, historical file-read trace. */
export interface SystemPromptEntry {
	id: string;
	/** sdk: wording the pi SDK adds per provider; runtime: messages the server adds while a session runs; extension: what extensions may add; helper: the server's own helper model calls */
	kind: "sdk" | "runtime" | "extension" | "helper";
	/** request: sent with every request while it applies; event: only when a situation occurs; separate: part of a different model call */
	delivery: "request" | "event" | "separate";
	title: string;
	/** When it reaches a model */
	when: string;
	/** The text; `${…}` marks a value filled in at run time */
	text: string;
	/** Applies to this session's model and settings */
	active: boolean;
	bytes: number;
}

export interface ContextTool {
	name: string;
	description: string;
	/** JSON schema of the parameters */
	parameters: unknown;
	/** session: chosen for the session; always: peers and extension tools marked always; image: added because an image model is set */
	source: "session" | "always" | "image";
	/** false: switched off in the settings, so the agent does not get it */
	enabled: boolean;
	/** Size of name + description + parameters, sent with every request */
	bytes: number;
}

export interface SessionContext {
	cwd: string;
	state: "preview" | "applied";
	capturedAt: number | null;
	systemPrompt: string;
	effectiveSystemPrompt: string;
	instructionTarget?: { provider: string; id: string };
	instructions: {
		modelSpecific?: boolean;
		path: string;
		scope: "global" | "ancestor" | "cwd";
		content: string;
		bytes: number;
	}[];
	warnings: { path: string; message: string }[];
	tools: string[];
	/** Every tool the agent gets, as the model sees it (they travel beside the system prompt on every request). */
	toolSpecs: ContextTool[];
	/** Text the system adds for the model beyond the session prompt, tools and AGENTS.md. */
	systemPrompts: SystemPromptEntry[];
	/** Skills advertised to the model in this session (frozen once applied). */
	skills: { name: string; description: string; path: string; scope: SkillScope }[];
	/** Exact `<available_skills>` block in the system prompt ("" when none). */
	skillsPrompt: string;
	readFiles: {
		path: string;
		reads: number;
		lastReadAt: number;
		ranges: { from: number; to: number }[];
	}[];
	cache?: {
		turns: number;
		cacheRead: number;
		cacheWrite: number;
		input: number;
		hitRate: number;
	};
	breakdown?: ContextBreakdown;
}

export interface ContextBreakdown {
	systemPromptBytes: number;
	instructionsBytes: number;
	builtinToolsBytes: number;
	mcpToolsBytes: number;
	historyBytes: number;
}

export type SkillScope = "global" | "project" | "builtin";

/** A skill's file split into what the editor changes. */
export interface SkillSource {
	name: string;
	scope: SkillScope;
	path: string;
	description: string;
	/** `disable-model-invocation: true`: only callable by hand with /skill:name */
	manualOnly: boolean;
	body: string;
	/** Files in the skill's folder besides SKILL.md; deleting the skill deletes them too */
	extraFiles: number;
	/** The folder is a symlink: deleting removes only the link */
	linked: boolean;
}

export interface SkillInfo {
	name: string;
	description: string;
	/** Absolute SKILL.md path. */
	path: string;
	scope: SkillScope;
	/** false = disable-model-invocation: never offered to the model, so on/off has no effect. */
	modelInvocable: boolean;
	/** Effective state in this project. */
	enabled: boolean;
	globalEnabled: boolean;
	/** Project override; null = follows the global default. */
	override: boolean | null;
	/** Override for the requested session only; null = none. */
	sessionOverride: boolean | null;
}

export interface SkillCreateResult {
	list: SkillList;
	source: SkillSource;
}

export interface McpServer {
	displayName?: string;
	name: string;
	enabled: boolean;
	transport: "stdio" | "http";
	command?: string;
	args?: string[];
	env?: Record<string, string>;
	inheritEnv?: boolean;
	url?: string;
	headers?: Record<string, string>;
	allowTools?: string[];
	denyTools?: string[];
	skills?: string[];
	/** Explicit opt-in to discover and read server-provided skills (default off). */
	allowSkills?: boolean;
}

export interface McpServerInfo extends McpServer {
	serverTitle?: string;
	status: "off" | "connecting" | "ready" | "error";
	error?: string;
	tools: { name: string; tool: string; description: string }[];
}

/** A prompt the server sends to a session once or every so often (server/src/scheduler.ts). Times are Unix ms. */
export type ScheduleStatus = "ok" | "skipped_busy" | "skipped_closed" | "skipped_expired" | "error";
export interface Schedule {
	id: string;
	sessionId: string;
	title: string | null;
	prompt: string;
	kind: "once" | "interval";
	runAt: number | null;
	everyMs: number | null;
	enabled: boolean;
	nextRunAt: number | null;
	lastRunAt: number | null;
	lastStatus: ScheduleStatus | null;
	lastError: string | null;
	failCount: number;
	createdAt: number;
	updatedAt: number;
}
export interface ScheduleInput {
	sessionId: string;
	title?: string | null;
	prompt: string;
	kind: "once" | "interval";
	runAt?: number | null;
	everyMs?: number | null;
}
export type SchedulePatch = Partial<Pick<Schedule, "title" | "prompt" | "enabled" | "runAt" | "everyMs">>;

/** A persistent per-session goal (server/src/goals.ts). Times are Unix ms; timeUsedSeconds is whole seconds. */
export type { GoalStatus };
export interface Goal {
	sessionId: string;
	goalId: string;
	objective: string;
	status: GoalStatus;
	progress?: string;
	nextStep?: string;
	stopReason?: GoalStopReason;
	tokenBudget: number | null;
	tokensUsed: number;
	timeUsedSeconds: number;
	createdAt: number;
	updatedAt: number;
}
export interface GoalInput {
	objective: string;
	tokenBudget?: number | null;
	replace?: boolean;
}
export interface GoalPatch {
	objective?: string;
	status?: GoalStatus;
	tokenBudget?: number | null;
}

export interface McpInfo {
	servers: McpServerInfo[];
	/** Servers connected right now */
	ready: number;
	/** Tools the connected servers offer */
	tools: number;
	/** Tools dropped because total MCP tools exceeded the global cap */
	truncatedTools?: number;
}

export interface SkillList {
	cwd: string;
	project: string;
	skills: SkillInfo[];
	warnings: { path: string; message: string }[];
}

export interface GuardSettings {
	wipe: boolean;
	disk: boolean;
	fork: boolean;
	permissions: boolean;
	remoteExec: boolean;
	systemPower: boolean;
	forcePush: boolean;
}

export interface GuardInfo {
	settings: GuardSettings;
	defaults: GuardSettings;
}

/** An official agent CLI a session can run on (model `acp/<id>`), with its own login folder. The server names the agents. */
export interface AcpProfileInput {
	id: string;
	label: string;
	agent: string;
	configDir?: string;
	enabled: boolean;
	/** The name follows the signed-in account's email (until renamed). */
	autoLabel?: boolean;
	/** CLI model values left out of the model picker (the account's own default always stays). */
	hiddenModels?: string[];
	/** Per-model settings by CLI model value (`default` = the account's own entry, which takes no alias). */
	modelOptions?: Record<string, AcpModelOptions>;
	/**
	 * Outbound proxy the account's CLI goes out through (`http://`, `https://`, `socks5://`, `socks5h://`). The server
	 * answers with the password masked; sending that back keeps the stored one. Empty = the server's own way out.
	 */
	proxy?: string;
	/** Concurrent CLI turns across all sessions on this account. Absent = unlimited. */
	maxConcurrent?: number;
	/** Takes part in automatic account switching (absent = yes). */
	autoSwitch?: boolean;
}
/** One CLI model's own settings, as the connection page keeps them for an API model. */
export interface AcpModelOptions {
	/** Shown instead of the CLI's own name. */
	name?: string;
	/** Where a new chat on this model starts (only a strength the CLI offers for it). */
	defaultThinkingLevel?: ThinkingLevel;
	/** Fast mode a new chat starts with: `priority` on, `default` off (only on a model the CLI offers it for). */
	defaultServiceTier?: "default" | "priority";
}
/** What one CLI model offers, as the CLI reported it while that model was selected. */
export interface AcpModelCaps {
	/** pipaya strengths the CLI offers for it; empty = no strength to choose. */
	levels: ThinkingLevel[];
	/** The CLI has its fast mode on this model. */
	fast: boolean;
	/** Read from this very model (false: the account-wide list stands in until a chat or refresh reads it). */
	known: boolean;
}
export interface AcpProfile extends AcpProfileInput {
	/** Safe menu/catalog name. Older servers omit it; use `id`, not the private `label`. */
	publicLabel?: string;
	/** Owner-only alias from an unverified CLI account hint. Never use as an identifier or public label. */
	accountAlias?: string;
	agentName: string;
	configDir: string;
	/** Explicit override only; `configDir` above is the effective path. */
	configDirOverride?: string;
	/** The CLI's provider id in the model list (one per CLI). */
	provider: string;
	model: string;
	/** The models this account's CLI offered when last asked; `efforts` are its reasoning strengths. */
	models: { defaultModel?: { id: string; name: string } & Partial<AcpModelCaps>; list: ({ id: string; value: string; name: string; description?: string; hidden: boolean } & Partial<AcpModelCaps>)[]; base?: AcpModelCaps; efforts: string[]; fetchedAt: number | null; loading: boolean };
	autoLabel: boolean;
	hiddenModels: string[];
	/** Older servers omit it. */
	modelOptions?: Record<string, AcpModelOptions>;
	/** Who the profile's folder is signed in as (read from the CLI's own files); null = not known yet. */
	account: { email: string; organization?: string; plan?: string } | null;
	/** Other profiles of the same CLI signed in as this account. */
	sameAccountAs: string[];
	binary: { found: boolean; command: string; path?: string; install: string };
	loginCommand: string;
	/** Older servers omit it (no automatic switching): read as true. */
	autoSwitch?: boolean;
	/** Left out of automatic switching until `until` (epoch ms): its usage limit was spent in a chat. */
	spent?: { until: number; reason: "limit" | "auth" };
	/** What the server set up: the CLI (it installs it itself) and the profile's login. */
	setup: { manual?: boolean; installed: boolean; installing: boolean; installError?: string; loggedIn: boolean | null; login?: string; /** added in the apps and not signed in yet: removed when nobody signs in for five minutes */ pending?: boolean; /** the CLI failed to start or died the last time it was used; cleared once it works again */ fault?: { message: string; at: number } };
}
/** A profile's in-app login: the server runs the official CLI's login and relays its link, code and question. */
export interface AcpLoginState {
	id: string;
	profileId: string;
	status: "running" | "done" | "error" | "cancelled";
	url?: string;
	userCode?: string;
	needsPlaintext?: boolean;
	canAllowFallback?: boolean;
	needsCode: boolean;
	/** Remaining time for the current challenge (older servers omit this). */
	expiresInMs?: number;
	output: string[];
	error?: string;
}

/** How one agent CLI compacts its own context (every account of it); null = the CLI's own default. */
export interface AcpCompactionEntry {
	/** Compacts on its own when the context fills. */
	auto: boolean;
	/** Compacts once the context reaches this percent of the window (only earlier than the CLI's own threshold). */
	thresholdPercent: number | null;
	/** Compacts once the context holds this many tokens. */
	tokenLimit: number | null;
}
/** Which of those settings a CLI has a switch for (the server says; only these are shown). */
export interface AcpCompactionCaps { auto: boolean; percent: boolean; tokens: boolean }
/** By CLI id. */
export type AcpCompaction = Record<string, AcpCompactionEntry>;
/** A save names only the CLIs, and of those only the fields, it changes. */
export type AcpCompactionPatch = Record<string, Partial<AcpCompactionEntry>>;

/** Automatic account switching of one CLI: a chat whose account spent its limit goes on with the next account. */
export interface AcpFailoverEntry {
	distribute?: boolean;
	roundRobin?: boolean;
	enabled: boolean;
	/** Also switch when the chat's account turns out signed out. */
	onSignedOut: boolean;
}
/** By CLI id; a save names only what it changes. */
export type AcpFailoverPatch = Record<string, Partial<AcpFailoverEntry>>;
/** An account's way out to the internet, as the server sees it from there. */
export interface ProxyCheck { ok: boolean; ip?: string; error?: string; durationMs: number; via: "proxy" | "direct" }

export interface AcpProfilesInfo {
	profiles: AcpProfile[];
	/** Older servers omit it (no compaction settings for CLIs). */
	compaction?: AcpCompaction;
	/** Older servers omit it (no automatic account switching). */
	failover?: Record<string, AcpFailoverEntry>;
	/** The CLIs the server can run, with the names and marks the app shows for them (it carries none of its own). */
	/** `icon`: the maker mark of a model whose id names none; `logo`: the CLI's own logo beside its name (older servers omit it). */
	agents: { id: string; name: string; provider: string; icon: string; logo?: string; /** older servers omit it */ compaction?: AcpCompactionCaps }[];
}

export type TemplateScope = "global" | "project";

export interface TemplateInfo {
	name: string;
	description: string;
	body: string;
	path: string;
	scope: TemplateScope;
	overridden: boolean;
}

export interface TemplateList {
	cwd: string;
	globalDir: string;
	projectDir: string;
	templates: TemplateInfo[];
	warnings: { path: string; message: string }[];
}

/** Commands a server extension finds at run time (`pi.registerCommands`), e.g. `/snip:<name>`, for one folder. */
export interface CommandFamily {
	prefix: string;
	label?: string;
	extension: string;
	entries: { name: string; description?: string; args?: string }[];
}

export interface CompactionResult {
	tokensBefore: number;
	/** Which model wrote the summary; custom=false means the session's own model */
	model?: { provider: string; model: string; thinkingLevel?: ThinkingLevel; custom: boolean };
	context: ContextUsage;
}

export interface AcpState {
	bridgeWarning?: "not_listed" | "unavailable";
	model?: { id: string; name: string };
	modes: { id: string; name: string; description?: string; elevated?: boolean }[];
	currentMode: string | null;
	commands: { name: string; description: string; hint?: string }[];
	plan: { content: string; status: "pending" | "in_progress" | "completed"; priority?: string }[];
	context?: { used: number; size: number };
}

export interface RecoveryHead { id: number; count: number }

export interface SessionDetail extends Session {
	forkSource?: { revision: number; tail: number };
	workdirChanges?: WorkdirChange[];
	settingsChanges?: SettingsChange[];
	/** Only for view=chat. Older servers omit this, so callers fall back to individual reads. */
	chat?: { questions: Question[]; hasEntries: boolean; hasCheckpoints: boolean };
	/** Absent when the session's model is no longer registered. */
	context?: ContextUsage;
	compaction?: { supported: boolean; autoEnabled: boolean };
	status: {
		acp?: AcpState;
		running: boolean;
		runId?: string;
		/** Includes manual and automatic compaction. */
		compacting: boolean;
		pendingToolCalls: string[];
		pendingDelegates?: Record<string, { model: string; thinking: ThinkingLevel }>;
		pendingQuestions: number;
		/** Partial assistant message while a run is streaming, else null. Lets late joiners catch up. */
		streamingMessage: unknown;
		queued: boolean;
		/** Absent on servers from before this field. */
		queueCursor?: number;
		queueRecovery?: RecoveryHead;
		queuedMessages?: { clientRequestId?: string; mode: "steer" | "follow_up"; text: string; deferred?: boolean }[];
		lastError: string | null;
		/** System-model suggested follow-up prompts for the latest completed reply (absent when none or on older servers). */
		followUpSuggestions?: string[];
	};
	usage: Usage;
}

export interface WorkspaceInfo {
	/** The server's default working directory */
	root: string;
	/** The server user's home directory, for showing paths as ~/… */
	home?: string;
	workdirs: {
		/** Relative to the root ("." is the root itself) */
		path: string;
		cwd: string;
		active: number;
		closed: number;
		updatedAt: number;
	}[];
}

export interface ModelInfo {
	provider: string;
	id: string;
	name: string;
	api: string;
	reasoning: boolean;
	/** Reasoning strengths the model accepts, weakest first; empty without reasoning. */
	thinkingLevels: ThinkingLevel[];
	openRouterTiers?: boolean;
	/** A proxy model's speeds besides standard, as its owner listed them (OpenRouter models: openRouterTiers + the catalog) */
	serviceTiers?: ServiceTier[];
	/** A proxy model that follows the speeds OpenRouter lists for this catalog id */
	tierCatalogId?: string;
	/** Where a new chat with this model starts, when its owner chose one */
	defaultThinkingLevel?: ThinkingLevel;
	defaultServiceTier?: ServiceTier;
	contextWindow: number;
	maxTokens: number;
	vision: boolean;
	/** Accepts original audio/video as model input (absent on older servers). */
	audioInput?: boolean;
	videoInput?: boolean;
	mediaTarget?: string;
	/** Makes pictures instead of text */
	imageGeneration: boolean;
	/** Brand mark chosen in the connection settings; absent = picked from the id */
	icon?: string;
	/** A usable credential exists for this model's provider */
	configured: boolean;
	/** Client-side: the agent CLI account a model runs on, for account-specific controls ("<CLI> - me@x.com"). */
	account?: string;
	/** Client-side: that account's own name alone ("me@x.com", "me@x.com (2)"), for places that show the CLI apart. */
	accountName?: string;
	accountSpent?: AcpProfile["spent"];
	cliDefaultModel?: { id: string; name: string };
	/** Which agent keeps a chat's memory with this model: "pi" (every API model) or "acp:…" per agent CLI profile; absent from older servers */
	agentFamily?: string;
	/** An agent CLI model listed once for every account of its CLI (id `*` + `/<model>`): a chat on it runs on whichever account can */
	acpAuto?: boolean;
	cliDelegate?: boolean;
	/** false = the connection's own model list no longer has it. */
	available: boolean;
}

export interface ProviderInfo {
	id: string;
	name: string;
	configured: boolean;
	storedCredential: string | null;
	/** Email of the signed-in (OAuth) account, when the provider reveals one */
	accountEmail?: string;
	/** "api_key": interactive key setup, "oauth": browser/device sign-in */
	loginMethods?: ("api_key" | "oauth")[];
	oauthLabel?: string;
	/** Takes an API key (false: a subscription sign-in only) */
	apiKey?: boolean;
	/** Ships with the SDK (false = user-defined endpoint or extension) */
	builtin?: boolean;
	/** The connection's own logo beside its name: an agent CLI's official logo (a `TOOL_MARKS` id) or the one chosen for a custom connection (a mark or an `img:` upload). Absent = the pipaya mark (a built-in provider: its maker's). */
	icon?: string;
}

export type LoginEvent =
	| { type: "info"; message: string; links?: { url: string; label?: string }[] }
	| { type: "auth_url"; url: string; instructions?: string }
	| { type: "device_code"; userCode: string; verificationUri: string }
	| { type: "progress"; message: string };
export type LoginPrompt = { id: number; message: string; placeholder?: string } & (
	| { type: "text" | "secret" | "manual_code" }
	| { type: "select"; options: { id: string; label: string; description?: string }[] }
);
export interface LoginState {
	id: string;
	providerId: string;
	type: "api_key" | "oauth";
	status: "running" | "done" | "error" | "cancelled";
	events: LoginEvent[];
	prompt: LoginPrompt | null;
	error?: string;
}

export interface ActivityInfo {
	sessions: { sessionId: string; running: boolean; runStartedAt?: number; pendingQuestions: number }[];
	/** Finished or failed while no device was looking; the server clears it when any device reads the session */
	unread: { sessionId: string; kind: "done" | "failed" }[];
}

/* ---------- model connection settings (GET /configuration) ---------- */

export type ApiFormat = "openai-completions" | "openai-responses" | "anthropic-messages";

export interface CustomModel {
	id: string;
	name?: string;
	contextWindow: number;
	maxTokens: number;
	reasoning: boolean;
	vision: boolean;
	/** Makes pictures instead of text */
	imageGeneration?: boolean;
	/** Omitted = choose the image transport from the connection. */
	imageApi?: "openai-images" | "openrouter-images";
	/** Brand mark chosen for this model; absent = picked from the id */
	icon?: string;
	/** Switched off: hidden from the model pickers, kept here so a refresh does not add it back */
	disabled?: boolean;
	/** Track this ID on explicit upstream refreshes */
	fromUpstream?: boolean;
	/** Reasoning strengths the model accepts; absent = the server looks the name up, else minimal..high */
	thinkingLevels?: ThinkingLevel[];
	/** The OpenRouter model this one corresponds to. null = none (manual values); absent = matched by name. */
	catalogId?: string | null;
	/** Where a new chat with this model starts; absent = this device's last choice */
	defaultThinkingLevel?: ThinkingLevel;
	defaultServiceTier?: ServiceTier;
	/** Most requests to this model at once, inside the connection's limit. Absent = only the connection's limit. */
	maxConcurrent?: number;
	/** This model's own compaction settings; absent fields (or none at all) follow the server-wide ones. Older servers drop it. */
	compaction?: ModelCompaction;
	/** Speeds besides standard a proxy passes on as `service_tier`. Absent: the matched OpenRouter model's; empty: none. */
	serviceTiers?: Exclude<ServiceTier, "default">[];
	/** Response only: the upstream's model list no longer contains this model */
	unavailable?: boolean;
	/** Response only: where the strengths come from. */
	thinkingSource?: { kind: "custom" | "catalog" | "default"; catalogId?: string; levels: ThinkingLevel[] };
}

/** One entry of the server's OpenRouter catalog (GET /configuration/catalog) */
export interface CatalogModel {
	id: string;
	name: string;
	contextWindow: number;
	maxTokens: number;
	reasoning: boolean;
	vision: boolean;
	/** An image-generation model */
	image: boolean;
	levels: string[];
}

/** The server's OpenRouter catalog and how current it is (GET /configuration/catalog). */
export interface CatalogInfo {
	models: CatalogModel[];
	/** When the live list was fetched (ms since the epoch); 0 = only the snapshot bundled with the server is in hand. */
	updatedAt: number;
	/** The entries came from OpenRouter itself, not from the snapshot bundled with the server. */
	live: boolean;
	/** The live list is older than its cache window, so a refresh is due. */
	stale: boolean;
	/** Why the last fetch failed (the list is then the cache, or the bundled snapshot). */
	error?: string;
}

/** Body of PUT /configuration/providers/:id */
export interface CustomProviderInput {
	/** Opaque saved model version. Older servers provide none. */
	modelRevision?: string;
	/** The form explicitly re-read the upstream. Empty means all tracked IDs returned. */
	missingModels?: string[];
	keyRoundRobin?: boolean;
	name: string;
	baseUrl: string;
	api: ApiFormat;
	authRequired: boolean;
	/** The connection's own logo beside its name: a mark id or an uploaded `img:` image. Absent = the pipaya mark. */
	icon?: string;
	/** Most requests this connection runs at once (every session, subagent and helper); more wait in line. Absent = no limit. */
	maxConcurrent?: number;
	/** Outbound proxy for every request of the connection (http/https). "" = none; absent = keep the saved one. The mask keeps the saved password. */
	proxy?: string;
	/** The API keys in priority order (absent = keep the saved ones). Saved keys go by `id`; a new one carries its `key`. */
	keys?: CustomProviderKeyInput[];
	models: CustomModel[];
}

/** One key in a save: a saved key by `id` (its secret kept unless `key` is typed), or a new one with its `key`. */
export interface CustomProviderKeyInput {
	/** Omit to preserve a saved cap, null to remove. */
	maxConcurrent?: number | null;
	id?: string;
	label?: string;
	key?: string;
	/** The key's own proxy, which wins over the connection's. "" = none. */
	proxy?: string;
}

/** One saved key as the server shows it: never the secret. */
export interface CustomProviderKey {
	maxConcurrent?: number;
	id: string;
	label?: string;
	/** The key's last four characters ("…a1b2") */
	hint: string;
	/** The key's own proxy, password masked */
	proxy?: string;
	/** Skipped until then (ms since the epoch) after a rate limit, used-up credit or rejected key */
	coolingUntil?: number;
	/** The key saved the old way (PUT /providers/:id/credential) */
	primary?: true;
}

export interface CustomProvider extends Omit<CustomProviderInput, "keys" | "missingModels"> {
	id: string;
	/** A usable credential exists (or none is required) */
	configured: boolean;
	hasStoredKey: boolean;
	/** Usable keys in priority order (absent on older servers) */
	keys?: CustomProviderKey[];
}

/** The public IP a connection's requests leave from (POST /configuration/providers/:id/proxy-check). */
export interface ProxyCheckResult {
	ok: boolean;
	durationMs: number;
	ip?: string;
	error?: string;
	/** The check went through a proxy (false = the server's own way out) */
	proxied: boolean;
}

export interface ModelSelection {
	provider: string;
	model: string;
}

/** The server's default for new chats: a model and, optionally, the reasoning strength to start it at. */
export interface DefaultModelSelection extends ModelSelection {
	serviceTier?: ServiceTier | null;
	thinkingLevel?: ThinkingLevel;
}

export interface WorkdirInfo {
	/** Saved on the server; null = the startup default is in use */
	saved: string | null;
	/** Where a new session starts, and what relative paths resolve against */
	effective: string;
	/** The server's startup default (PIPAYA_WORKSPACE) */
	fallback: string;
}

export interface DirListing {
	path: string;
	parent: string | null;
	home: string;
	entries: { name: string; path: string }[];
	truncated: boolean;
}

export interface EndpointDefault { provider: string; profile?: string; model: string; thinkingLevel?: ThinkingLevel; serviceTier?: ServiceTier }
export interface ConfigurationInfo {
	endpointDefaults?: EndpointDefault[];
	providers: CustomProvider[];
	workdir?: WorkdirInfo;
	/** Saved on the server; null = none */
	defaults: DefaultModelSelection | null;
	/** What new sessions really use (saved default, else the server's startup default) */
	effectiveDefaults: DefaultModelSelection | null;
	/** Which agent tools can be switched off and which are locked on */
	tools: ToolsInfo;
}

export type DelegateMode = "defined" | "allowlist" | "any";
export type DelegateRoles = "defined" | "any";
/** How the delegate tool picks models and how much it may run */
export interface DelegatePolicy {
	/** defined: `role` must name a role file; any: a role name with no file is a general read-only subagent */
	roles: DelegateRoles;
	policy: DelegateMode;
	/** provider/model entries the allowlist permits */
	models: string[];
	maxConcurrent: number;
	/** 0 = no limit (on servers that send `stallMinutes`); so for `maxTurns` and `maxMinutes` */
	maxCalls: number;
	maxTurns: number;
	/** Minutes one subagent may run; missing on servers from before the setting */
	maxMinutes?: number;
	/** Minutes of silence before a subagent counts as stuck; missing on servers that do not know "no limit" either */
	stallMinutes?: number;
}

export interface SubagentInfo {
	name: string;
	description: string;
	/** provider/model; missing = the calling session's model */
	model?: string;
	thinking?: string;
	tools: string[];
	maxTurns: number;
	/** The role's instructions (the file's body) */
	prompt: string;
	file: string;
	scope: "global" | "project";
	/** A project role of the same name wins over this global one */
	overridden: boolean;
	/** Switched off: `delegate` cannot start it */
	enabled: boolean;
}

export interface SubagentList {
	subagents: SubagentInfo[];
	/** Tool names a subagent may be given */
	tools: string[];
	/** Folder the project scope writes to */
	projectDir: string;
	/** `maxTurns` of a role that does not set it; missing on servers that do not know 0 = no limit */
	defaultTurns?: number;
}

export interface SubagentInput {
	description: string;
	model?: string;
	thinking?: ThinkingLevel;
	tools: string[];
	maxTurns: number;
	prompt: string;
}

export interface ToolsInfo {
	approvalMode?: "off" | "smart" | "always";
	delegate?: DelegatePolicy;
	toggleable: string[];
	acp?: string[];
	locked: string[];
	disabled: string[];
}

export interface ConnectionResult {
	ok: boolean;
	durationMs: number;
	text?: string;
	error?: string;
}

export interface ToolInfo {
	name: string;
	description: string;
	mutating: boolean;
}

/** A question to the user (ctx.ask) the agent is waiting on. */
export interface Question {
	sessionId: string;
	toolCallId: string;
	question: string;
	options?: string[];
	/** The option the agent recommends. */
	recommended?: string;
	/** The options are steps of one ordered scale (low → high). */
	scale?: boolean;
	/** Any number of the options may be picked; the answer holds them one per line. */
	multiple?: boolean;
	/** One short line per option, same order as `options`. */
	descriptions?: string[];
	allowFreeText: boolean;
	/** Several questions asked at once: shown as tabs. */
	items?: { question: string; options?: string[]; recommended?: string; scale?: boolean; multiple?: boolean; descriptions?: string[]; allowFreeText: boolean }[];
	/** An agent CLI asks before it runs a tool: only its own options answer it, so nothing can be left to the agent. */
	permission?: boolean;
	/** Display only: the server asks independently of the ask_user switch. */
	independentApproval?: boolean;
	requestedAt: number;
}

/* ---------- pi-ai message shapes (the API types them as `unknown`) ---------- */

export interface TextBlock {
	type: "text";
	text: string;
}
export interface ThinkingBlock {
	type: "thinking";
	thinking: string;
	redacted?: boolean;
}
export interface ImageBlock {
	type: "image";
	data: string;
	mimeType: string;
}
export interface ToolCallBlock {
	type: "toolCall";
	id: string;
	name: string;
	arguments: Record<string, unknown>;
}

export interface UserMessage {
	pipayaAccountSwitch?: UserItem["switched"];
	role: "user";
	content: string | (TextBlock | ImageBlock)[];
	timestamp: number;
}

export type StopReason = "pending" | "stop" | "length" | "toolUse" | "error" | "aborted" | "deferred";

export interface AssistantMessage {
	role: "assistant";
	content: (TextBlock | ThinkingBlock | ToolCallBlock)[];
	provider?: string;
	model?: string;
	/** Reasoning strength the reply was written with; absent for models without reasoning and for older replies. */
	thinkingLevel?: ThinkingLevel;
	/** OpenRouter speed the call asked for (absent = OpenRouter's own routing) and the one that served it (absent = not reported). */
	requestedTier?: ServiceTier;
	servedTier?: ServiceTier;
	stopReason: StopReason;
	errorMessage?: string;
	/** An agent CLI account spent its usage limit on this reply: when it comes back (when known), and whether the turn
	 *  had already tried tools (then it was not re-run automatically). */
	pipayaLimit?: { resetsAt?: number; ranTools?: true };
	durationMs?: number;
	/** First to last piece of output, and the same from the first piece of answer or tool call (absent from older servers). */
	outputMs?: number;
	visibleMs?: number;
	timestamp: number;
	usage?: {
		input: number;
		output: number;
		/** Part of `output` spent on thinking, when the provider says. */
		reasoning?: number;
		totalTokens: number;
		cacheRead?: number;
		cacheWrite?: number;
		cost?: { total: number };
	};
}

export interface ToolResultMessage {
	role: "toolResult";
	toolCallId: string;
	toolName: string;
	content: (TextBlock | ImageBlock)[];
	details?: Record<string, unknown>;
	isError: boolean;
	durationMs?: number;
	timestamp: number;
}

export type AgentMessage = UserMessage | AssistantMessage | ToolResultMessage;

/* ---------- event envelope ---------- */

export type EventType = SharedEventType | "acp_state";

export interface PipayaEvent<T = any> {
	id: number;
	sessionId: string | null;
	type: EventType;
	ts: number;
	data: T;
}

export interface StreamDelta {
	type: string;
	contentIndex?: number;
	offset?: number;
	delta?: string;
	content?: string;
	toolCall?: ToolCallBlock;
	reason?: string;
}

/* ---------- UI model ---------- */

/** `call`: what the user typed (e.g. `/snip:review x`); `collapse`: the text is long and starts folded. */
export interface MessageNote { text: string; call: string; collapse?: boolean; data?: unknown }

export type ToolState = "pending" | "awaiting_input" | "running" | "done" | "error" | "skipped";

export interface ToolRun {
	/** Wire ID of an older card archived after ID reuse. */
	originalCallId?: string;
	/** For history results loaded on demand. Keep the source seq even once loaded so rewind can evict it. */
	resultSeq?: number;
	deferredText?: { bytes: number; status: "idle" | "loading" | "error" };
	/** Latest ACP tool metadata while the call is streaming. */
	args?: Record<string, unknown>;
	toolName?: string;
	state: ToolState;
	/** Streaming output while running, final output once done. */
	output: string;
	/** Pictures the tool returned (the `read` tool on an image file). */
	images?: ImageBlock[];
	details?: Record<string, unknown>;
	durationMs?: number;
	/** When this client saw the call start (epoch ms); unknown for a call already running when the transcript loaded. */
	startedAt?: number;
	/** When the call finished (epoch ms): the result message's timestamp, or the moment the live end event came in. */
	endedAt?: number;
	/** Set while a call using ctx.ask waits for the user (state is "awaiting_input"). */
	question?: Pick<Question, "question" | "options" | "recommended" | "scale" | "multiple" | "descriptions" | "allowFreeText" | "items" | "permission" | "independentApproval"> & Partial<Pick<Question, "requestedAt">>;
}

export interface UserItem {
	kind: "user";
	key: string;
	seq: number | null;
	text: string;
	images: ImageBlock[];
	/** Files attached to this message, saved in the session's working directory */
	files?: FileRef[];
	/** Skills explicitly invoked in this message (`/skill:name`) and confirmed by a server `<pipaya-hint>` block */
	skills?: string[];
	/** A note a server extension stored with the message (`pipaya-note`): shown on it, never sent to the model. */
	note?: MessageNote;
	/** Sent by a scheduled task, not typed by the person (the server stores a `pipaya-schedule` block with it) */
	scheduled?: boolean;
	/** Sent by the conversation's goal to keep working (the server stores a `pipaya-goal` block with it) */
	goal?: boolean;
	/**
	 * The person's message asked again on another account of the same agent CLI after automatic switching (a
	 * `pipaya-switch` block: the accounts' names and why). Shown as a line, not as a message the person wrote again.
	 */
	switched?: { from: string; to: string; reason: "limit" | "auth" };
	ts: number;
	fresh?: boolean;
}

/** Original file bytes. Opt in to direct model input only when `media` is set. */
export interface UploadFile {
	name: string;
	data: string;
	size: number;
	mimeType: string;
	media?: "audio" | "video";
	mediaTarget?: string;
}

/** A file in a session's working directory (`path` is relative to it). */
export interface FileRef {
	path: string;
	name: string;
	size?: number;
	mimeType?: string;
	/** Optional 1-based line (and inclusive end line) to highlight and scroll to in FilePreview. */
	line?: number;
	endLine?: number;
}

export interface AssistantItem {
	kind: "assistant";
	key: string;
	seq: number | null;
	blocks: AssistantBlock[];
	streaming: boolean;
	stopReason: StopReason;
	error?: string;
	/** The account's usage limit stopped this reply: the apps offer to go on with another model. */
	limit?: { resetsAt?: number; ranTools?: true };
	/** The provider/model that wrote this reply, kept so the logo above it stays the one used at the time. */
	provider?: string;
	model?: string;
	thinkingLevel?: ThinkingLevel;
	requestedTier?: ServiceTier;
	servedTier?: ServiceTier;
	durationMs?: number;
	outputMs?: number;
	visibleMs?: number;
	tokens?: number;
	usage?: AssistantMessage["usage"];
	ts: number;
	fresh?: boolean;
}

export interface NoticeItem {
	kind: "notice";
	key: string;
	text: string;
	ts: number;
	/** Absent = an error. */
	tone?: "ok" | "warn" | "error";
	/** True when this notice marks an interrupted run that can be continued from where it stopped. */
	resumable?: boolean;
}

/** A record a server extension stored on the conversation (`ctx.appendEntry`), drawn by a client extension's renderer. */
export interface EntryItem {
	kind: "entry";
	key: string;
	id: number;
	extension: string;
	entryType: string;
	data: unknown;
	ts: number;
}

/** One step of agent work: a thought or a tool call. Back-to-back steps share one work box. */
export type Step = { kind: "think"; text: string; done: boolean } | { kind: "tool"; id: string; name: string; args: Record<string, unknown> };

/** One entry in the rendered transcript. */
export type ChatItem = UserItem | AssistantItem | NoticeItem | EntryItem;

export type AssistantBlock =
	| { type: "text"; text: string }
	| { type: "thinking"; text: string; done: boolean }
	| { type: "tool"; id: string; name: string; args: Record<string, unknown> };

export type RewindMode = "files_only" | "files_and_chat";

export interface CheckpointTurnFile {
	relPath: string;
	action: "restore" | "delete" | "skip";
	skippedReason?: string | null;
}

export interface CheckpointTurnSummary {
	turnSeq: number;
	fileCount: number;
	createdAt: number;
	files: CheckpointTurnFile[];
}

export interface RewindFileItem {
	id: number;
	path: string;
	action: "restore" | "delete" | "skip";
	conflict: boolean;
	conflictReason?: "modified" | "deleted" | null;
	skippedReason?: string | null;
}

export interface RewindResult {
	applied: boolean;
	partial: boolean;
	dryRun: boolean;
	mode: RewindMode;
	turnSeq: number;
	files: RewindFileItem[];
	conflicts: string[];
	restored: string[];
	deleted: string[];
	skipped: { path: string; reason: string }[];
	failed: { path: string; reason: string }[];
	truncatedFromSeq: number | null;
	rewindId: string | null;
	historyRevision?: number;
}
