import { afterLast } from "../rotation.ts";
import { ACP_AGENT_KINDS } from "../shared/cli-kinds.ts";
import type { Database } from "bun:sqlite";
import { existsSync, lstatSync, mkdirSync, rmdirSync, statSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { createAssistantMessageEventStream, createProvider, type AssistantMessage, type Model, type Provider } from "@earendil-works/pi-ai";
import Type, { type Static } from "typebox";
import Value from "typebox/value";
import { Semaphores, type QueueNotice } from "../concurrency-gate.ts";
import { badRequest } from "../errors.ts";
import { ALL_PROXY_SCHEMES, maskProxyUrl, normalizeProxyUrl, PROXY_URL_MAX, proxyEnv, restoreProxyPassword } from "../proxy-url.ts";
import { Nullable } from "../schemas.ts";
import { modelMakerOf } from "../shared/model-maker.ts";
import type { ThinkingLevel } from "../shared/thinking.ts";
import { accountDisplayAlias, AGY_TOKEN_FILE, readAccount, sameAccount, type AcpAccount } from "./account.ts";
import { AcpCatalogs, capsOf, levelsOf, type AcpCatalog } from "./catalog.ts";
import { LOGIN_MARK, type AcpLoginCommand } from "./login.ts";
import { AcpTools, AGY_NO_SELF_UPDATE, cleanEnv } from "./tools.ts";
import { selfAddressEnv } from "../self-address.ts";

/**
 * Agent profiles: one official agent CLI (Claude Code, Codex, Antigravity) bound to its own config folder.
 *
 * pipaya reads only account metadata, and never stores the CLI's credentials. The person logs in once with the official CLI inside that folder
 * (the command is shown in the settings), and every session bound to the profile runs that unmodified CLI over ACP.
 * A session keeps the profile it was started with unless its CLI's automatic account switching is on (failover.ts):
 * then a chat whose account spent its usage limit goes on with the next account of that CLI, in the order of this list.
 */

export const ACP_API = "acp";
export { ACP_AGENT_KINDS };
export type AcpAgentKind = (typeof ACP_AGENT_KINDS)[number];
/** Each CLI is its own provider (`acp-claude`, `acp-codex`, `acp-agy`, `acp-copilot`, `acp-opencode`, `acp-pi`), so the picker and settings keep them apart. */
export const acpProviderId = (agent: AcpAgentKind) => `acp-${agent}`;
/** Sessions made before the split stored this one provider for every CLI; they are moved to their CLI's own on start. */
const LEGACY_PROVIDER_ID = "acp";

const PROFILE_ID = "^[a-z0-9][a-z0-9-]{0,30}$";

const TurnLimit = Type.Optional(Type.Integer({ minimum: 1, maximum: 64, description: "Concurrent turns on this account across all chats and models. Extra turns wait; omitted = unlimited." }));

export const AcpProfileSchema = Type.Object({
	id: Type.String({ pattern: PROFILE_ID, description: "Slug used in the model id acp/<id>" }),
	label: Type.String({ minLength: 1, maxLength: 60 }),
	agent: Type.Union([Type.Literal("claude"), Type.Literal("codex"), Type.Literal("agy"), Type.Literal("copilot"), Type.Literal("opencode"), Type.Literal("pi")]),
	configDir: Type.Optional(Type.String({ maxLength: 1000, description: "Absolute folder holding this profile's login; default <data>/acp-profiles/<id>" })),
	enabled: Type.Boolean(),
	autoLabel: Type.Optional(Type.Boolean({ description: "The name follows the signed-in account (its email) until it is renamed; absent preserves the saved name" })),
	hiddenModels: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 200 }), { maxItems: 200, description: "CLI model values left out of the model picker (the CLI's own default model always stays)" })),
	modelOptions: Type.Optional(Type.Record(Type.String({ minLength: 1, maxLength: 200 }), Type.Object({
		name: Type.Optional(Type.String({ maxLength: 80, description: "Shown instead of the CLI's own model name (not for `default`, the account's own entry)" })),
		defaultThinkingLevel: Type.Optional(Type.Union(["off", "minimal", "low", "medium", "high", "xhigh", "max"].map((l) => Type.Literal(l)), { description: "Where a new chat on this model starts; only a strength the CLI offers for this model" })),
		defaultServiceTier: Type.Optional(Type.Union([Type.Literal("default"), Type.Literal("priority")], { description: "Fast mode a new chat on this model starts with (`priority` = on, `default` = off); only for a model the CLI offers fast mode on" })),
	}, { additionalProperties: false }), { maxProperties: 200, description: "Per-model settings by CLI model value (`default` = the CLI's own default model)" })),
	pendingSince: Type.Optional(Type.Number({ description: "Kept by the server: an account added from the apps that has not signed in yet. A value sent by a client is ignored" })),
	proxy: Type.Optional(Type.String({ maxLength: PROXY_URL_MAX, description: "Outbound proxy the account's CLI goes out through (http://, https://, socks5://, socks5h://; user:password@ before the host). Its password reads as ******** in every answer; sending that mask back keeps the stored one. Empty or absent = the server's own way out" })),
	maxConcurrent: TurnLimit,
	autoSwitch: Type.Optional(Type.Boolean({ description: "Takes part in automatic account switching (absent = yes): false leaves this account out as a switch target" })),
}, { additionalProperties: false });
export type AcpProfile = Static<typeof AcpProfileSchema>;

/**
 * How each CLI compacts its own context, for every account of that CLI. pipaya does not compact a CLI chat itself: these
 * reach the CLI through its own switches when it starts (see `compactionEnv`), so they apply from the next CLI started.
 *
 * The settings are kept per CLI in one shape; each CLI takes only those it has a switch for (`AgentSpec.compaction`, sent
 * to the apps with the CLI list, so they carry no knowledge of their own about any CLI):
 *
 * - Claude Code: `auto` off sets `DISABLE_AUTO_COMPACT` (also stops the adapter's idle compaction before the prompt cache
 *   expires); `thresholdPercent` sets `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`, which can only make it compact earlier than its
 *   own threshold (the window minus its summary reserve).
 * - Codex: `tokenLimit` is its `model_auto_compact_token_limit`, passed per thread through codex-acp's `CODEX_CONFIG`.
 * - Antigravity has no switch for it.
 *
 * null = the CLI's own default.
 */
export const ACP_COMPACT_MIN_PERCENT = 30;
export const ACP_COMPACT_MAX_PERCENT = 95;
export const ACP_COMPACT_MIN_TOKENS = 20_000;
export const ACP_COMPACT_MAX_TOKENS = 2_000_000;
/** One CLI's settings. Each CLI takes only the ones its `compaction` caps name; the rest stay at their defaults. */
const CompactionEntry = Type.Object({
	auto: Type.Boolean({ description: "Compact on its own when the context fills (caps.auto)" }),
	thresholdPercent: Nullable(Type.Integer({ minimum: ACP_COMPACT_MIN_PERCENT, maximum: ACP_COMPACT_MAX_PERCENT, description: "Compact once the context reaches this percent of the window, never later than the CLI's own threshold (caps.percent); null = the CLI's own" })),
	tokenLimit: Nullable(Type.Integer({ minimum: ACP_COMPACT_MIN_TOKENS, maximum: ACP_COMPACT_MAX_TOKENS, description: "Compact once the context holds this many tokens (caps.tokens); null = the CLI's own" })),
}, { additionalProperties: false });
export type AcpCompactionEntry = Static<typeof CompactionEntry>;
export const AcpCompactionSchema = Type.Object({ claude: CompactionEntry, codex: CompactionEntry, agy: CompactionEntry, copilot: CompactionEntry, opencode: CompactionEntry, pi: CompactionEntry }, { additionalProperties: false });
export type AcpCompaction = Record<AcpAgentKind, AcpCompactionEntry>;
const CompactionPatch = Type.Optional(Type.Partial(CompactionEntry));
/** A save names only the CLIs it changes, and of those only the fields it changes. */
export const AcpCompactionBody = Type.Object({ claude: CompactionPatch, codex: CompactionPatch, agy: CompactionPatch, copilot: CompactionPatch, opencode: CompactionPatch, pi: CompactionPatch }, { additionalProperties: false });
export type AcpCompactionPatch = Partial<Record<AcpAgentKind, Partial<AcpCompactionEntry>>>;
const DEFAULT_ENTRY = (): AcpCompactionEntry => ({ auto: true, thresholdPercent: null, tokenLimit: null });
export const DEFAULT_ACP_COMPACTION = (): AcpCompaction => Object.fromEntries(ACP_AGENT_KINDS.map((a) => [a, DEFAULT_ENTRY()])) as AcpCompaction;
/** Which settings a CLI has a switch for (the apps show only these). */
export const AcpCompactionCaps = Type.Object({ auto: Type.Boolean(), percent: Type.Boolean(), tokens: Type.Boolean() });
export type AcpCompactionCaps = Static<typeof AcpCompactionCaps>;

/** The CLI's own switches for its compaction settings, on top of the environment it would start with. */
export function compactionEnv(agent: AcpAgentKind, c: AcpCompaction, env: Record<string, string>): Record<string, string> {
	const out = { ...env };
	const own = c[agent];
	if (agent === "claude") {
		// the switch says what happens: an inherited DISABLE_AUTO_COMPACT does not keep it off behind an "on"
		for (const k of Object.keys(out)) if (k.toUpperCase() === "DISABLE_AUTO_COMPACT" || k.toUpperCase() === "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE") delete out[k];
		if (!own.auto) out.DISABLE_AUTO_COMPACT = "1";
		else if (own.thresholdPercent !== null) out.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = String(own.thresholdPercent);
	} else if (agent === "codex" && own.tokenLimit !== null) {
		// codex-acp hands CODEX_CONFIG to every thread it starts or resumes; keep what the server's own environment set there
		let config: Record<string, unknown> = {};
		try {
			const parsed: unknown = out.CODEX_CONFIG ? JSON.parse(out.CODEX_CONFIG) : {};
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) config = parsed as Record<string, unknown>;
		} catch { /* not JSON: codex-acp would refuse it anyway, so it is replaced */ }
		out.CODEX_CONFIG = JSON.stringify({ ...config, model_auto_compact_token_limit: own.tokenLimit });
	}
	return out;
}

/** An account added from the apps that is not signed in this long after it was added (or last tried) is removed again. */
export const PENDING_PROFILE_MS = 5 * 60_000;

export const AcpProfilesBody = Type.Object({
	profiles: Type.Array(AcpProfileSchema, { maxItems: 30 }),
}, { additionalProperties: false });

/** What one model offers, as the CLI reported it while that model was selected (`known` false = not read yet). */
const MODEL_CAPS = {
	levels: Type.Array(Type.String(), { description: "pipaya strengths the CLI offers for this model; empty = no reasoning effort to choose" }),
	fast: Type.Boolean({ description: "The CLI offers its fast mode on this model" }),
	known: Type.Boolean({ description: "Read from this very model (false: the account-wide list stands in until a chat or refresh reads it)" }),
};

export const AcpProfileView = Type.Object({
	id: Type.String(),
	label: Type.String(),
	publicLabel: Type.String({ description: "Display name for menus and catalogs; not a profile identifier" }),
	accountAlias: Type.Optional(Type.String({ description: "Owner-only display alias from unverified CLI account metadata after in-app sign-in; not unique or an identifier" })),
	agent: Type.String(),
	agentName: Type.String(),
	configDir: Type.String(),
	configDirOverride: Type.Optional(Type.String({ description: "Configured folder, omitted when using the server default" })),
	enabled: Type.Boolean(),
	autoLabel: Type.Boolean({ description: "The name follows the signed-in account" }),
	hiddenModels: Type.Array(Type.String()),
	modelOptions: Type.Record(Type.String(), Type.Object({ name: Type.Optional(Type.String()), defaultThinkingLevel: Type.Optional(Type.String()), defaultServiceTier: Type.Optional(Type.String()) })),
	proxy: Type.Optional(Type.String({ description: "The account's outbound proxy, password masked (owner only)" })),
	maxConcurrent: TurnLimit,
	autoSwitch: Type.Boolean({ description: "Takes part in automatic account switching" }),
	spent: Type.Optional(Type.Object({
		until: Type.Number({ description: "Epoch ms when it is tried again" }),
		reason: Type.Union([Type.Literal("limit"), Type.Literal("auth")]),
	}, { description: "Left out of automatic switching for now: its usage limit was spent (or it was signed out) in a chat" })),
	account: Nullable(Type.Object({
		email: Type.String(),
		organization: Type.Optional(Type.String()),
		plan: Type.Optional(Type.String({ description: "The plan the CLI wrote last (max_20x, pro, plus …)" })),
	}, { description: "Who the profile's folder is signed in as, read from the CLI's own files (never its tokens); null = not known" })),
	sameAccountAs: Type.Array(Type.String(), { description: "Other profiles of the same CLI signed in as this account" }),
	provider: Type.String({ description: "The CLI's provider id (acp-claude, acp-codex, acp-agy, acp-copilot, acp-opencode, acp-pi)" }),
	model: Type.String({ description: "Model id that runs on the CLI's own default model: <provider>/<id>" }),
	models: Type.Object({
		defaultModel: Type.Optional(Type.Object({id: Type.String(), name: Type.String(), ...MODEL_CAPS})),
		list: Type.Array(Type.Object({ id: Type.String({ description: "Model id to pick: <id>/<value>" }), value: Type.String({ description: "The CLI's own model value" }), name: Type.String({ description: "The CLI's own name (an alias is in modelOptions)" }), description: Type.Optional(Type.String()), hidden: Type.Boolean({ description: "Left out of the model picker (hiddenModels)" }), ...MODEL_CAPS })),
		base: Type.Object(MODEL_CAPS, { description: "What the account's own entry (the CLI's default model) offers" }),
		efforts: Type.Array(Type.String()),
		fetchedAt: Nullable(Type.Number()),
		loading: Type.Boolean(),
	}, { description: "The models this account's CLI offered when last asked (after a login, or on refresh)" }),
	binary: Type.Object({ found: Type.Boolean(), command: Type.String(), path: Type.Optional(Type.String()), install: Type.String() }),
	loginCommand: Type.String({ description: "Run once in a terminal to log this profile in with the official CLI" }),
	setup: Type.Object({
		manual: Type.Optional(Type.Boolean()),
		canInstall: Type.Optional(Type.Boolean()),
		installed: Type.Boolean({ description: "The agent CLI can be started (installed by the server, or found on PATH)" }),
		installing: Type.Boolean(),
		installError: Type.Optional(Type.String()),
		loggedIn: Nullable(Type.Boolean({ description: "null: not known (the CLI has no status check)" })),
		login: Type.Optional(Type.String({ description: "Id of a running in-app login" })),
		pending: Type.Optional(Type.Boolean({ description: "Added from the apps and not signed in yet: removed again when nobody signs in for five minutes" })),
		fault: Type.Optional(Type.Object({
			message: Type.String(),
			at: Type.Number(),
		}, { description: "The CLI could not be started or reached the last time it was used (it crashed, did not answer, or is broken); cleared once it works again" })),
	}),
});
export const AcpProfilesResult = Type.Object({
	profiles: Type.Array(AcpProfileView),
	compaction: AcpCompactionSchema,
	/** The agent CLIs a profile can use, with their display names (the apps carry no product names of their own). */
	agents: Type.Array(Type.Object({
		id: Type.String(), name: Type.String(), provider: Type.String(),
		icon: Type.String({ description: "The CLI's maker mark: what its models show when their id names no maker" }),
		logo: Type.String({ description: "The CLI's own logo (antigravity, claude-code, codex, copilot, opencode, pi), shown beside its name" }),
		compaction: AcpCompactionCaps,
	})),
});

export const acpAgentList = () => ACP_AGENT_KINDS.map((id) => ({ id, name: AGENT_SPECS[id].name, provider: acpProviderId(id), icon: AGENT_SPECS[id].icon, logo: AGENT_SPECS[id].logo, compaction: AGENT_SPECS[id].compaction }));

interface AgentSpec {
	/** Interactive provider setup outside pipaya. */
	manual?: boolean;
	name: string;
	/** The provider's name in the model picker. */
	provider: string;
	/** The maker mark of a model whose id names no maker (a brand id the client already knows). */
	icon: string;
	/** The CLI's own logo, beside its name in the apps (a tool mark the client bundles). */
	logo: string;
	/** Executable on PATH, used when the server has not installed the agent itself. */
	command: string;
	args: (configDir: string) => string[];
	/** Environment that points the official CLI at the profile's folder. */
	env: (configDir: string) => Record<string, string>;
	/** Inherited variables that would sign the CLI in as someone else (an API key in the server's environment). */
	scrub?: string[];
	/** The same for families of names (tested in upper case). */
	scrubPattern?: RegExp;
	/** What to run by hand when the server cannot install it (shown in the settings). */
	install: string;
	login: (configDir: string) => string;
	/** Which compaction settings the CLI has a switch for (`compactionEnv` sets them). */
	compaction: AcpCompactionCaps;
}

const q = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

// Multi-provider CLIs discover credentials and endpoints under many unrelated names. Pass only runtime essentials.
const runtimeOnly = /^(?!(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|TMPDIR|LANG|LC_ALL|LC_CTYPE|TERM|TZ|USER|USERNAME|SHELL|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS|HTTPS?_PROXY|ALL_PROXY|NO_PROXY)$)/;
const isolatedHome = (dir: string) => ({ HOME: dir, USERPROFILE: dir });
const terminalSetup = (dir: string, command: string) => `mkdir -p -m 700 ${q(dir)} && (cd ${q(dir)} && env -i PATH="$PATH" TERM="$TERM" HOME=${q(dir)} ${command})`;

export const AGENT_SPECS: Record<AcpAgentKind, AgentSpec> = {
	claude: {
		name: "Claude Code",
		provider: "Claude Code CLI",
		icon: "claude",
		logo: "claude-code",
		command: "claude-agent-acp",
		args: () => [],
		env: (dir) => ({ CLAUDE_CONFIG_DIR: dir }),
		// Any of these signs an empty folder in (checked with `claude auth status`), or sends the account's own login to
		// another endpoint: the address and headers go together with the key they belong to.
		scrub: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_CUSTOM_HEADERS", "ANTHROPIC_PROFILE", "ANTHROPIC_CONFIG_DIR", "ANTHROPIC_FEDERATION_RULE_ID", "ANTHROPIC_ORGANIZATION_ID", "ANTHROPIC_UNIX_SOCKET", "CLAUDE_SECURESTORAGE_CONFIG_DIR", "CLAUDE_CODE_CUSTOM_OAUTH_URL", "CLAUDE_CODE_API_BASE_URL", "CLAUDE_CODE_HOST_CREDS_FILE", "CLAUDE_CODE_HOST_AUTH_ENV_VAR", "CLAUDE_CODE_SESSION_ACCESS_TOKEN", "CLAUDE_CODE_SESSION_IDENTITY_TOKEN", "CLAUDE_CODE_HFI_BEARER_TOKEN", "CLAUDE_TRUSTED_DEVICE_TOKEN", "USE_STAGING_OAUTH", "USE_LOCAL_OAUTH"],
		// families that grow with CLI releases; the tool switches named CLAUDE_CODE_USE_* stay
		scrubPattern: /^(ANTHROPIC_(\w+_)?BASE_URL|ANTHROPIC_(FOUNDRY|IDENTITY)_\w+|CLAUDE_CODE_OAUTH_\w*TOKEN\w*|CLAUDE_CODE_\w+_FILE_DESCRIPTOR|CLAUDE_CODE_USE_(?!POWERSHELL_TOOL$|NATIVE_FILE_SEARCH$|COWORK_PLUGINS$)\w+)$/,
		install: "npm i -g @agentclientprotocol/claude-agent-acp @anthropic-ai/claude-code",
		compaction: { auto: true, percent: true, tokens: false },
		login: (dir) => `CLAUDE_CONFIG_DIR=${q(dir)} claude auth login`,
	},
	codex: {
		name: "Codex",
		provider: "Codex CLI",
		icon: "openai",
		logo: "codex",
		command: "codex-acp",
		args: () => [],
		env: (dir) => ({ CODEX_HOME: dir }),
		// codex-acp signs an empty folder in with DEFAULT_AUTH_REQUEST and opens chats on MODEL_PROVIDER's endpoint without a
		// login; CODEX_CONFIG can do the latter too (see `withoutCodexLogin`).
		scrub: ["OPENAI_API_KEY", "OPENAI_BASE_URL", "OPENAI_ORGANIZATION", "OPENAI_PROJECT", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN", "DEFAULT_AUTH_REQUEST", "MODEL_PROVIDER",
			"OPENAI_FEDERATION_RULE_ID", "OPENAI_IDENTITY_TOKEN_FILE", "CODEX_REFRESH_TOKEN_URL_OVERRIDE", "CODEX_REVOKE_TOKEN_URL_OVERRIDE", "CODEX_AUTHAPI_BASE_URL", "CODEX_APP_SERVER_LOGIN_ISSUER", "CODEX_APP_SERVER_LOGIN_CLIENT_ID", "CODEX_APP_SERVER_CHATGPT_BASE_URL",
			"OPENAI_IDENTITY_TOKEN_SOURCE", "OPENAI_SPIFFE_ID", "OPENAI_WORKLOAD_IDENTITY_CONTEXT"],
		install: "npm i -g @agentclientprotocol/codex-acp @openai/codex",
		compaction: { auto: false, percent: false, tokens: true },
		login: (dir) => `CODEX_HOME=${q(dir)} codex login --device-auth`,
	},
	opencode: {
		name: "OpenCode", provider: "OpenCode CLI", icon: "pipaya", logo: "opencode",
		manual: true, command: "opencode", args: () => ["acp"], env: isolatedHome, scrubPattern: runtimeOnly,
		install: "npm i -g opencode-ai",
		login: (dir) => terminalSetup(dir, "opencode auth login"),
		compaction: { auto: false, percent: false, tokens: false },
	},
	pi: {
		name: "Pi Coding Agent", provider: "Pi Coding Agent CLI", icon: "pipaya", logo: "pi",
		manual: true, command: "pi-acp", args: () => [], env: isolatedHome, scrubPattern: runtimeOnly,
		install: "npm i -g @earendil-works/pi-coding-agent pi-acp",
		login: (dir) => terminalSetup(dir, "pi"),
		compaction: { auto: false, percent: false, tokens: false },
	},
	copilot: {
		name: "Copilot CLI",
		provider: "GitHub Copilot CLI",
		// No single model maker: use the normal unknown-model fallback when the catalog does not identify one.
		icon: "pipaya",
		logo: "copilot",
		command: "copilot",
		args: () => ["--acp", "--stdio"],
		env: (dir) => ({ COPILOT_HOME: dir, GH_CONFIG_DIR: join(dir, "gh"), COPILOT_AUTO_UPDATE: "false" }),
		scrubPattern: /^(COPILOT_|GH_|GITHUB_|OPENAI_|ANTHROPIC_|AZURE_OPENAI_)/,
		install: "npm i -g @github/copilot",
		login: (dir) => `COPILOT_HOME=${q(dir)} copilot login --device-code`,
		compaction: { auto: false, percent: false, tokens: false },
	},
	agy: {
		name: "Antigravity",
		provider: "Antigravity CLI",
		icon: "gemini",
		logo: "antigravity",
		command: "agy",
		// `--app-data-dir` only moves logs and caches, `GEMINI_HOME` moves nothing and `--gemini-dir` exists on `agy acp`
		// only (checked with agy 1.5.23): a separate HOME is what keeps each profile's data apart, for ACP and the TUI.
		// Where a desktop keyring answers (a Secret Service on the session bus), agy keeps every Google login in one shared
		// keyring entry; over SSH it keeps it in a file under HOME instead (Orca, T3 Code). The SSH marker and the file-
		// storage switch keep each profile's login in `<dir>/.gemini/antigravity-cli/antigravity-oauth-token`.
		args: () => ["acp"],
		// AGY_NO_SELF_UPDATE: its background updater flashes a console window on Windows (see tools.ts).
		env: (dir) => ({ HOME: dir, USERPROFILE: dir, SSH_CONNECTION: process.env.SSH_CONNECTION || "127.0.0.1 0 127.0.0.1 0", AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1", AGY_ACP_FORCE_FILE_STORAGE: "1", ...AGY_NO_SELF_UPDATE }),
		scrub: ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION", "GOOGLE_CLOUD_QUOTA_PROJECT", "GOOGLE_GENAI_USE_VERTEXAI", "GCLOUD_PROJECT", "CLOUDSDK_CORE_PROJECT", "GEMINI_HOME", "GEMINI_DIR", "GOOGLE_GEMINI_BASE_URL", "CLOUD_CODE_URL", "ANTIGRAVITY_PROJECT_ID", "AGY_ADC_AUTH"],
		install: "curl -fsSL https://antigravity.google/cli/install.sh | sh",
		compaction: { auto: false, percent: false, tokens: false },
		// the same switches as `env`: without them a desktop keyring would take the login, shared by every account
		login: (dir) => `HOME=${q(dir)} SSH_CONNECTION='127.0.0.1 0 127.0.0.1 0' AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 AGY_ACP_FORCE_FILE_STORAGE=1 agy acp --login`,
	},
};

/** Looks a command up in `firstDirs`, then on PATH, then in the server's own node_modules/.bin. */
export function findBinary(command: string, firstDirs: string[] = [], env: Record<string, string | undefined> = process.env): string | undefined {
	const dirs = [...firstDirs, ...(env.PATH ?? "").split(delimiter).filter(Boolean), ...defaultBinDirs()];
	const names = process.platform === "win32" ? [`${command}.exe`, `${command}.cmd`, command] : [command];
	for (const d of dirs) {
		for (const n of names) {
			const p = join(d, n);
			try {
				if (statSync(p).isFile()) return p;
			} catch { /* not here */ }
		}
	}
	return undefined;
}

function defaultBinDirs(): string[] {
	return [resolve(import.meta.dir, "../../node_modules/.bin")];
}

/** Environment for the agent process: the host's, minus pipaya's own variables, plus the profile's folder. */
export function agentEnv(spec: AgentSpec, configDir: string, source: Record<string, string | undefined> = process.env): Record<string, string> {
	const env = cleanEnv(source);
	for (const k of Object.keys(env)) if (spec.scrub?.includes(k.toUpperCase()) || spec.scrubPattern?.test(k.toUpperCase())) delete env[k];
	for (const k of Object.keys(env)) if (k.toUpperCase() === "CODEX_CONFIG") {
		const config = withoutCodexLogin(env[k]!);
		if (config) env[k] = config;
		else delete env[k];
	}
	return { ...env, ...selfAddressEnv(), ...spec.env(configDir) };
}

/** Settings in codex-acp's CODEX_CONFIG that choose whose login, which login store or which endpoint is used. */
const CODEX_LOGIN_KEYS = /^(model_providers?|profiles?|openai_base_url|chatgpt_base_url|cli_auth_credentials_store|preferred_auth_method|forced_.*)(\.|$)/;

/** The server's CODEX_CONFIG without those keys; undefined when nothing usable is left. */
function withoutCodexLogin(json: string): string | undefined {
	try {
		const parsed: unknown = JSON.parse(json);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
		const kept = Object.entries(parsed).filter(([k]) => !CODEX_LOGIN_KEYS.test(k));
		return kept.length ? JSON.stringify(Object.fromEntries(kept)) : undefined;
	} catch { return undefined; }
}

/** The name an account gets before anyone names it: "<first word of the CLI's name> <n>" ("Claude 1", "Codex 2"). */
export function defaultLabel(agent: AcpAgentKind, n: number): string {
	return `${AGENT_SPECS[agent].name.split(" ")[0]} ${n}`;
}
/** A legacy name like "Claude 1" may be manual. Only explicit opt-in is safe to rename. */
export function followsAccount(p: Pick<AcpProfile, "agent" | "label" | "autoLabel">): boolean {
	return p.autoLabel === true;
}

/**
 * The name of an account for whoever may not see account details (extensions, paired devices, catalog metadata): its
 * own name unless that came from the account (an email), else "<CLI> <n>" ("Antigravity 1") from the number in its id.
 * Never the internal id, which only routes: the app shows one name per account and the id is not it.
 */
export function publicLabel(p: Pick<AcpProfile, "id" | "label" | "agent" | "autoLabel">): string {
	if (!p.autoLabel && !p.label.includes("@")) return p.label;
	const n = /(\d+)$/.exec(p.id)?.[1];
	return n ? defaultLabel(p.agent, Number(n)) : AGENT_SPECS[p.agent].name;
}

export interface AcpLaunch { command: string; args: string[]; env: Record<string, string> }

/** What starting a profile's CLI showed: it works, it is not logged in, or it is broken (`source`: who saw it). */
export type AcpHealth = { kind: "ok" } | { kind: "auth" } | { kind: "fault"; message: string; source?: "run" | "status" };
interface AcpFault { message: string; at: number; source: "run" | "status" }
const STATUS_TIMEOUT_MS = 15_000;

export class AcpProfiles {
	private readonly turns = new Semaphores();

	/** Count even unlimited turns: a limit set mid-turn must include them, but never idle CLI processes. */
	async acquireTurn(id: string, signal?: AbortSignal, onQueue?: (notice: QueueNotice) => void): Promise<() => void> {
		let waiting: QueueNotice | undefined;
		try {
			const release = await this.turns.acquire(id, () => this.get(id)?.maxConcurrent, "foreground", signal, (active, limit) => {
				waiting = { queued: true, scope: "provider", active, limit };
				try { onQueue?.(waiting); } catch { /* observers never interrupt a turn */ }
			});
			// Removing or disabling an account wakes its waiters too, but they must not use a captured CLI launch.
			try {
				if (waiting && !this.get(id)?.enabled) throw badRequest("This CLI account was removed or switched off while waiting");
				return release;
			} catch (error) {
				release();
				throw error;
			}
		} finally {
			if (waiting) try { onQueue?.({ ...waiting, queued: false }); } catch { /* ignore */ }
		}
	}

	private onChange: (() => void) | undefined;
	/** Login status per profile folder, checked with the CLI's own status command (cached: it starts a process). */
	private status = new Map<string, { at: number; loggedIn: boolean | null; refused?: boolean }>();
	private statusStops = new Map<string, () => void>();
	private checking = new Map<string, Promise<boolean | null>>();
	/** The last time a profile's CLI failed to start or answer, per profile id (memory only: a restart checks again). */
	private faults = new Map<string, AcpFault>();
	private onHealth: (() => void) | undefined;
	/** Accounts left out of automatic switching for now (failover.ts), for the settings. */
	spentOf: ((id: string) => { until: number; reason: "limit" | "auth" } | undefined) | undefined;

	readonly catalogs: AcpCatalogs;
	/** Wall clock for pending accounts (they outlive a restart); replaced in tests. */
	now: () => number = () => Date.now();

	/** Where CLI subagent runs make their throwaway folders: under the server's own data, never the shared temp folder. */
	get delegateRoot(): string {
		return join(this.dataDir, "tmp", "agy-delegate");
	}

	constructor(private db: Database, private dataDir: string, private binDirs: string[] = [], readonly tools = new AcpTools(join(dataDir, "acp-tools"))) {
		this.catalogs = new AcpCatalogs(db);
		this.migrateSessions();
	}

	/** Sessions from before each CLI had its own provider: `acp/<profile>` becomes `acp-<agent>/<profile>`. */
	private migrateSessions(): void {
		const move = this.db.query("UPDATE sessions SET provider = $to WHERE provider = $from AND model = $id");
		for (const p of this.list()) move.run({ to: acpProviderId(p.agent), from: LEGACY_PROVIDER_ID, id: p.id });
	}

	private closed = false;
	/** Shutdown: ends running model reads, and nothing reports after. */
	async close(): Promise<void> {
		this.closed = true;
		this.checking.clear();
		for (const stop of this.statusStops.values()) stop();
		await this.catalogs.close();
	}

	/** Called after the list is saved (re-registers the provider). */
	listen(fn: () => void): void { this.onChange = fn; }
	/** Called when a profile's CLI breaks or works again, or turns out logged out (the settings show it). */
	listenHealth(fn: () => void): void { this.onHealth = fn; }

	/**
	 * What a session or a model read saw when it started the profile's CLI. `auth`: the CLI says it is not logged in (shown
	 * as "login needed", not as a fault); `fault`: it did not start, crashed or stopped answering.
	 */
	report(id: string, health: AcpHealth): void {
		const p = this.get(id);
		if (!p) return;
		if (health.kind === "auth") {
			const key = this.statusKey(p.agent, this.configDir(p));
			const was = this.status.get(key)?.loggedIn;
			this.forgetStatusOf(p);
			this.status.set(key, { at: Date.now(), loggedIn: false, refused: AGENT_SPECS[p.agent].manual || p.agent === "agy" || p.agent === "copilot" });
			const cleared = this.faults.delete(id);
			if (was !== false || cleared) this.onHealth?.();
			return;
		}
		if (health.kind === "ok") {
			const key = this.statusKey(p.agent, this.configDir(p));
			const recovered = this.status.get(key)?.refused;
			if (recovered) this.status.set(key, { at: Date.now(), loggedIn: true });
			if (this.faults.delete(id) || recovered) this.onHealth?.();
			return;
		}
		const message = health.message.trim().slice(0, 600) || "the agent CLI stopped unexpectedly";
		const prev = this.faults.get(id);
		this.faults.set(id, { message, at: Date.now(), source: health.source ?? "run" });
		if (prev?.message !== message) this.onHealth?.();
	}

	/** Forget a profile's fault (a new install, a login, or the person asking to check again). */
	clearFault(id: string): void {
		if (this.faults.delete(id)) this.onHealth?.();
	}

	/** Forget the faults of every profile of a CLI (after it was installed again). */
	clearAgentFaults(agent: AcpAgentKind): void {
		let changed = false;
		for (const p of this.list()) if (p.agent === agent && this.faults.delete(p.id)) changed = true;
		if (changed) this.onHealth?.();
	}

	/**
	 * Checks a profile again from scratch: its login now, and (when signed in) a model read that starts the CLI the way a
	 * session does, so a broken CLI shows its fault again and a mended one clears it.
	 */
	async recheck(id: string, onDone: () => void = () => {}): Promise<void> {
		const p = this.get(id);
		if (!p) throw badRequest("this agent CLI account does not exist (it was removed in the settings)");
		if (!p.enabled || this.closed) return;
		this.faults.delete(id);
		if (this.status.get(this.statusKey(p.agent, this.configDir(p)))?.refused) {
			this.refreshModels(id, onDone);
			return;
		}
		this.forgetStatus(id);
		const loggedIn = await this.loggedIn(p);
		if (p.pendingSince === undefined && loggedIn !== false && !this.closed && this.status.has(this.statusKey(p.agent, this.configDir(p)))) this.refreshModels(id, onDone);
	}
	/** Checks a new list against the saved one before it is saved (may throw: the list is then not saved). */
	private guard: ((before: ProfileBinding[], after: ProfileBinding[]) => void) | undefined;
	guardChanges(fn: (before: ProfileBinding[], after: ProfileBinding[]) => void): void { this.guard = fn; }

	list(): AcpProfile[] {
		const row = this.db.query("SELECT data FROM settings WHERE key = 'acp_profiles'").get() as { data: string } | null;
		if (!row) return [];
		try {
			const parsed: unknown = JSON.parse(row.data);
			if (!Array.isArray(parsed)) return [];
			// Older servers saved an email as soon as a CLI wrote it, even halfway through a first login.
			for (const p of parsed as AcpProfile[]) if (p.pendingSince !== undefined && followsAccount(p)) p.label = publicLabel(p);
			return parsed as AcpProfile[];
		} catch {
			return [];
		}
	}

	get(id: string): AcpProfile | undefined {
		return this.list().find((p) => p.id === id);
	}

	/** How each CLI compacts its context (defaults for what was never saved, or saved by an older server). */
	compaction(): AcpCompaction {
		const out = DEFAULT_ACP_COMPACTION();
		const row = this.db.query("SELECT data FROM settings WHERE key = 'acp_compaction'").get() as { data: string } | null;
		if (!row) return out;
		let saved: unknown;
		try { saved = JSON.parse(row.data); } catch { return out; }
		if (!saved || typeof saved !== "object" || Array.isArray(saved)) return out;
		// each CLI on its own: one broken entry does not reset the others
		for (const a of ACP_AGENT_KINDS) {
			const entry = (saved as Record<string, unknown>)[a];
			if (Value.Check(CompactionEntry, entry)) out[a] = entry;
		}
		return out;
	}

	/**
	 * Saves the fields named in `patch`, per CLI; the next CLI started reads them (a running one keeps what it started
	 * with). A setting the CLI has no switch for is refused, so nothing is stored that would never reach it.
	 */
	setCompaction(patch: AcpCompactionPatch): AcpCompaction {
		const next = this.compaction();
		const defaults = DEFAULT_ENTRY();
		for (const a of ACP_AGENT_KINDS) {
			const change = patch[a];
			if (!change) continue;
			const caps = AGENT_SPECS[a].compaction;
			const merged = { ...next[a], ...Object.fromEntries(Object.entries(change).filter(([, v]) => v !== undefined)) } as AcpCompactionEntry;
			const unsupported = ([["auto", caps.auto], ["thresholdPercent", caps.percent], ["tokenLimit", caps.tokens]] as const)
				.filter(([k, has]) => !has && merged[k] !== defaults[k]).map(([k]) => k);
			if (unsupported.length) throw badRequest(`${AGENT_SPECS[a].name} has no setting for ${unsupported.join(", ")}`);
			next[a] = merged;
		}
		if (!Value.Check(AcpCompactionSchema, next)) throw badRequest("invalid compaction settings");
		this.db.query("INSERT INTO settings (key, data) VALUES ('acp_compaction', $data) ON CONFLICT(key) DO UPDATE SET data = $data")
			.run({ data: JSON.stringify(next) });
		return next;
	}

	/** Picker-only capability. Never round-trip the account list, login or proxy through an agent. */
	setModelHidden(id: string, value: string, hidden: boolean): void {
		const profiles = this.list();
		const p = profiles.find(item => item.id === id);
		const restoring = !hidden && p?.hiddenModels?.includes(value);
		if (!p || !value || value !== value.trim() || value === "default" || (!restoring && !this.catalogs.get(id)?.models.some(m => m.value === value))) {
			throw badRequest("Unknown CLI account or model. Read cli first; refresh its catalog in Settings if empty.");
		}
		const next = new Set(p.hiddenModels);
		if (next.has(value) === hidden) return;
		if (hidden) next.add(value);
		else next.delete(value);
		if (next.size > 200) throw badRequest("At most 200 hidden models per profile");
		if (next.size) p.hiddenModels = [...next];
		else delete p.hiddenModels;
		this.persistProfiles(profiles);
		this.onChange?.();
	}

	set(profiles: AcpProfile[]): AcpProfile[] {
		const previous = new Map(this.list().map((p) => [p.id, p]));
		return this.save(profiles, previous);
	}

	private persistProfiles(clean: AcpProfile[]): void {
		this.db.query("INSERT INTO settings (key, data) VALUES ('acp_profiles', $data) ON CONFLICT(key) DO UPDATE SET data = $data")
			.run({ data: JSON.stringify(clean) });
	}

	private save(profiles: AcpProfile[], previous: ReadonlyMap<string, AcpProfile>): AcpProfile[] {
		const seen = new Set<string>();
		const clean = profiles.map((p) => {
			if (!new RegExp(PROFILE_ID).test(p.id)) throw badRequest(`invalid profile id ${p.id}`);
			if (seen.has(p.id)) throw badRequest(`duplicate profile id ${p.id}`);
			seen.add(p.id);
			if (!ACP_AGENT_KINDS.includes(p.agent)) throw badRequest(`unknown agent ${String(p.agent)}`);
			const label = p.label.trim();
			if (!label) throw badRequest("a profile needs a name");
			const configDir = p.configDir?.trim();
			if (configDir && !isAbsolute(configDir)) throw badRequest(`configDir of ${p.id} must be an absolute path`);
			const hidden = [...new Set((p.hiddenModels ?? []).map((v) => v.trim()).filter((v) => v && v !== "default"))];
			const old = previous.get(p.id);
			const modelOptions = this.cleanModelOptions(p, old);
			// only the server marks an account pending: a saved list keeps the mark of an account that stays, never adds one
			const pendingSince = old?.agent === p.agent ? old.pendingSince : undefined;
			// A whole-list save can race a completed login. An automatic name is not a client edit.
			const folder = configDir ? { configDir: resolve(configDir) } : {};
			const keepName = old?.agent === p.agent && followsAccount(old) && followsAccount(p)
				&& this.configDir(old) === this.configDir({ id: p.id, ...folder });
			let proxy: string | undefined;
			try {
				proxy = restoreProxyPassword(normalizeProxyUrl(p.proxy ?? old?.proxy, ALL_PROXY_SCHEMES), old?.proxy);
			} catch (e) {
				throw badRequest(`${label}: ${e instanceof Error ? e.message : String(e)}`);
			}
			return {
				id: p.id, label: keepName ? old.label : label, agent: p.agent, ...folder, enabled: p.enabled,
				...(p.autoLabel !== undefined ? { autoLabel: p.autoLabel } : {}),
				...(hidden.length ? { hiddenModels: hidden } : {}),
				...(modelOptions ? { modelOptions } : {}),
				...(pendingSince !== undefined ? { pendingSince } : {}),
				...(proxy ? { proxy } : {}),
				...(p.maxConcurrent !== undefined ? { maxConcurrent: p.maxConcurrent } : {}),
				...((p.autoSwitch ?? old?.autoSwitch) === false ? { autoSwitch: false } : {}),
			};
		});
		const dirs = new Map<string, string>();
		for (const p of clean) {
			const dir = this.configDir(p);
			let key = dir;
			try {
				const stat = statSync(dir, { bigint: true });
				key = `${stat.dev}:${stat.ino}`;
			} catch { /* A not-yet-created directory is identified by its configured path. */ }
			const other = dirs.get(key);
			if (other) throw badRequest(`profiles ${other} and ${p.id} use the same folder; each login needs its own`);
			dirs.set(key, p.id);
		}
		const before = this.list();
		this.guard?.(before.map((p) => ({ id: p.id, agent: p.agent, dir: this.configDir(p) })), clean.map((p) => ({ id: p.id, agent: p.agent, dir: this.configDir(p) })));
		this.persistProfiles(clean);
		for (const old of before) {
			const now = clean.find((p) => p.id === old.id);
			if (old.maxConcurrent !== now?.maxConcurrent || !now?.enabled) this.turns.refresh(old.id, () => now?.enabled ? now.maxConcurrent : undefined);
			// another CLI under the same id cannot use the old CLI's models
			// a fault belongs to the CLI and folder it was seen with
			if (!now || now.agent !== old.agent || this.configDir(now) !== this.configDir(old)) {
				this.catalogs.delete(old.id);
				this.faults.delete(old.id);
				this.forgetStatusOf(old);
			} else if ((old.enabled && !now.enabled) || old.proxy !== now.proxy) {
				if (old.proxy !== now.proxy) this.catalogs.cancel(old.id);
				else this.catalogs.cancelProbe(old.id);
				this.forgetStatusOf(old);
			}
		}
		this.onChange?.();
		return clean;
	}

	/**
	 * Per-model settings as saved: empty entries dropped, an alias trimmed (none for the account's own entry, whose name
	 * is the account's), and a strength or fast mode the CLI is known not to offer on that model refused, so nothing
	 * unreachable is stored. A model not read yet keeps what was asked; it is checked again when a chat starts.
	 */
	private cleanModelOptions(p: AcpProfile, before: AcpProfile | undefined): AcpProfile["modelOptions"] {
		const c = before?.agent === p.agent ? this.catalogs.get(p.id) : undefined;
		const out: NonNullable<AcpProfile["modelOptions"]> = Object.create(null);
		for (const [rawKey, o] of Object.entries(p.modelOptions ?? {})) {
			const key = rawKey.trim();
			if (!key) continue;
			// the schema's key limits are not enforced on a record's keys: a model value is checked here
			if (key.length > 200) throw badRequest("a model value is at most 200 characters");
			const name = key === "default" ? undefined : o.name?.trim() || undefined;
			const caps = capsOf(c, key === "default" ? undefined : key);
			const levels = levelsOf(caps.efforts);
			const label = name ?? key;
			if (o.defaultThinkingLevel && caps.known && !levels.includes(o.defaultThinkingLevel)) {
				throw badRequest(levels.length ? `${label}: the default strength must be one of ${levels.join(", ")}` : `${label} has no reasoning strength to choose`);
			}
			if (o.defaultServiceTier && caps.known && !caps.fast) throw badRequest(`${label} has no fast mode`);
			const entry = { ...(name ? { name } : {}), ...(o.defaultThinkingLevel ? { defaultThinkingLevel: o.defaultThinkingLevel } : {}), ...(o.defaultServiceTier ? { defaultServiceTier: o.defaultServiceTier } : {}) };
			if (Object.keys(entry).length) out[key] = entry;
		}
		return Object.keys(out).length ? { ...out } : undefined;
	}

	/**
	 * "계정 추가" in the apps: an account of `agent` waiting for its first sign-in, like a new chat that is reused while it
	 * is still empty. One that is already waiting is handed back (with five fresh minutes) instead of adding another.
	 */
	addPending(agent: AcpAgentKind): AcpProfile {
		const list = this.list();
		const waiting = list.find((p) => p.agent === agent && p.pendingSince !== undefined);
		if (waiting) {
			waiting.pendingSince = this.now();
			this.persistProfiles(list);
			return waiting;
		}
		const taken = new Set(list.map((p) => p.id));
		// Deleting an account keeps its folder (login, conversations): a number whose folder is still there is passed over,
		// or the new account would come up signed in as the deleted one, and expiring it would delete that folder.
		const used = (id: string) => taken.has(id) || lstatSync(this.configDir({ id }), { throwIfNoEntry: false }) !== undefined;
		let n = 1;
		while (used(`${agent}-${n}`) || taken.has(`${agent}${n}`)) n++;
		const made: AcpProfile = { id: `${agent}-${n}`, label: defaultLabel(agent, n), agent, enabled: true, autoLabel: true, ...(AGENT_SPECS[agent].manual ? {} : { pendingSince: this.now() }) };
		const previous = new Map(list.map((p) => [p.id, p]));
		previous.set(made.id, made);
		return this.save([...list, made], previous).find((p) => p.id === made.id) ?? made;
	}

	/** A pending account starting a sign-in gets five fresh minutes (counted from now, not from when it was added). */
	touchPending(id: string): void {
		const list = this.list();
		const p = list.find((p) => p.id === id);
		if (p?.pendingSince === undefined) return;
		p.pendingSince = this.now();
		this.persistProfiles(list);
	}

	/** Publish a first login and its name together, including when a terminal login is found by the sweep. */
	settle(id: string): void {
		const list = this.list();
		const p = list.find((p) => p.id === id);
		if (p?.pendingSince === undefined) return;
		delete p.pendingSince;
		if (followsAccount(p)) p.label = this.account(p)?.email.slice(0, 60) || publicLabel(p);
		this.persistProfiles(list);
		this.onChange?.();
	}

	/**
	 * Removes pending accounts nobody signed in within five minutes (`busy`: a sign-in is still running for it) and their
	 * empty managed folders. Never recursively delete CLI data. Returns the removed ids.
	 */
	async expirePending(busy: (p: AcpProfile) => boolean): Promise<string[]> {
		const due = (p: AcpProfile) => p.enabled && p.pendingSince !== undefined && p.pendingSince <= this.now() - PENDING_PROFILE_MS && !busy(p);
		const candidates = this.list().filter(due);
		const identity = (p: AcpProfile) => {
			try {
				const dir = lstatSync(this.configDir(p), { bigint: true });
				return dir.isDirectory() ? `${dir.dev}:${dir.ino}:${dir.ctimeNs}` : undefined;
			} catch (e) { return (e as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : undefined; }
		};
		const before = new Map(candidates.map((p) => [p.id, identity(p)]));
		if (!candidates.length) return [];
		// the CLI's own check first: someone may have signed it in from a terminal
		await Promise.all(candidates.map((p) => { this.forgetStatusOf(p); return this.loggedIn(p); }));
		if (this.closed) return [];
		const gone: AcpProfile[] = [];
		// read again: the list may have changed (added again, signed in, deleted) while the CLI answered
		for (const p of this.list().filter(due)) {
			// A cancelled check is not proof that the replacement account is signed out.
			if (!candidates.some((old) => old.id === p.id && old.agent === p.agent && old.pendingSince === p.pendingSince && old.proxy === p.proxy && this.configDir(old) === this.configDir(p))) continue;
			const status = this.status.get(this.statusKey(p.agent, this.configDir(p)));
			if (!status || !before.get(p.id) || before.get(p.id) !== identity(p)) continue;
			if (this.signedIn(p)) this.settle(p.id);
			// Copilot has no status command: only a completed in-app login settles the pending profile.
			else if (p.agent === "copilot" || (p.agent !== "agy" && status.loggedIn === false)) gone.push(p);
			else if (p.agent === "agy" && !existsSync(join(this.configDir(p), ".gemini", AGY_TOKEN_FILE))) gone.push(p);
		}
		if (!gone.length) return [];
		const ids = new Set(gone.map((p) => p.id));
		this.set(this.list().filter((p) => !ids.has(p.id)));
		for (const p of gone) {
			this.forgetStatusOf(p);
			// only the server's own folder for it: a folder someone pointed the account at is theirs
			if (!p.configDir && before.get(p.id) !== "absent" && before.get(p.id) === identity(p)) {
				try { rmdirSync(this.configDir(p)); } catch { /* nonempty or changed: leave it reserved */ }
			}
		}
		return [...ids];
	}

	private signedIn(p: AcpProfile): boolean {
		const dir = this.configDir(p);
		return this.status.get(this.statusKey(p.agent, dir))?.loggedIn === true || existsSync(join(dir, LOGIN_MARK));
	}

	private forgetStatusOf(p: AcpProfile): void {
		const key = this.statusKey(p.agent, this.configDir(p));
		this.status.delete(key);
		this.checking.delete(key);
		this.statusStops.get(key)?.();
	}

	configDir(p: Pick<AcpProfile, "id" | "configDir">): string {
		return p.configDir ?? join(this.dataDir, "acp-profiles", p.id);
	}

	/**
	 * How to start an agent: the copy the server installed itself first (it runs on the server's own Bun), else a CLI found
	 * on PATH (a test fixture in `binDirs`, or one the person installed).
	 */
	private resolve(agent: AcpAgentKind, dir: string): AcpLaunch | undefined {
		const spec = AGENT_SPECS[agent];
		const path = findBinary(spec.command, this.binDirs);
		if (agent === "opencode" || agent === "pi") {
			const env = agentEnv(spec, dir);
			if (agent === "opencode") {
				const command = this.tools.opencodeBinary() ?? path;
				return command ? { command, args: spec.args(dir), env } : undefined;
			}
			const pair = this.tools.piPair();
			if (pair) return { command: pair.node, args: [pair.adapter], env: { ...env, PI_ACP_PI_COMMAND: pair.cli } };
			const pi = findBinary("pi", this.binDirs);
			if (!path || !pi) return undefined;
			const key = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
			env[key] = [dirname(pi), env[key]].filter(Boolean).join(delimiter);
			return { command: path, args: spec.args(dir), env: { ...env, PI_ACP_PI_COMMAND: pi } };
		}
		if (this.binDirs.length && path) return { command: path, args: spec.args(dir), env: agentEnv(spec, dir) };
		if (agent === "agy" || agent === "copilot") {
			const own = (agent === "agy" ? this.tools.agyBinary() : this.tools.copilotBinary()) ?? path;
			return own ? { command: own, args: spec.args(dir), env: agentEnv(spec, dir) } : undefined;
		}
		const script = this.tools.script(agent);
		if (script && this.tools.installed(agent)) {
			const r = this.tools.runner();
			const codex = agent === "codex" ? this.tools.codexBinary() : undefined;
			return { command: r.command, args: [...r.prefix, script, ...spec.args(dir)], env: { ...agentEnv(spec, dir), ...r.env, ...(codex ? { CODEX_PATH: codex } : {}) } };
		}
		return path ? { command: path, args: spec.args(dir), env: agentEnv(spec, dir) } : undefined;
	}

	/**
	 * Every process started for an account (sign-in, login check, limit reading, model read, chat) goes out through the
	 * account's own proxy, so the account is always seen from the same address.
	 */
	private viaProxy<T extends { env: Record<string, string> }>(p: Pick<AcpProfile, "proxy">, cmd: T): T {
		return p.proxy ? { ...cmd, env: proxyEnv(p.proxy, cmd.env) } : cmd;
	}

	/** The official CLI's own login command for this profile, run by the server for an in-app login. */
	loginCommand(p: AcpProfile): AcpLoginCommand {
		return this.viaProxy(p, this.loginCommandOf(p));
	}

	private loginCommandOf(p: AcpProfile): AcpLoginCommand {
		const dir = this.configDir(p);
		const spec = AGENT_SPECS[p.agent];
		const launch = this.resolve(p.agent, dir);
		if (!launch) throw badRequest(`${spec.name} is not installed yet`);
		switch (p.agent) {
			// the adapter's `--cli` runs the Claude CLI it ships with, so login and sessions use the same build
			case "claude": return { ...launch, args: [...launch.args, "--cli", "auth", "login", "--claudeai"] };
			case "codex": {
				const codex = this.tools.codexBinary() ?? findBinary("codex", this.binDirs);
				if (!codex) throw badRequest("the Codex CLI is not installed yet");
				return { command: codex, args: ["app-server"], env: agentEnv(spec, dir) };
			}
			case "pi": case "opencode": throw badRequest("configure this CLI in a server terminal");
			case "copilot": return { ...launch, args: ["--headless", "--no-auto-update", "--stdio"] };
			case "agy": return { ...launch, args: ["acp", "--login"] };
		}
	}

	/**
	 * The CLI command that reports this profile's plan usage (see quota.ts): Claude Code's SDK stream mode (`get_usage`),
	 * `codex app-server` (`account/rateLimits/read`), `agy usage --json`. The CLI signs the request with its own login.
	 */
	quotaCommand(id: string): { agent: AcpAgentKind; cwd: string; cmd: AcpLoginCommand } | { error: "auth" | "error"; message: string } {
		const p = this.get(id);
		if (!p?.enabled || this.closed) return { error: "error", message: "unknown or disabled agent profile" };
		if (p.pendingSince !== undefined) return { error: "auth", message: "not signed in" };
		const out = this.quotaCommandOf(p);
		return "cmd" in out ? { ...out, cmd: this.viaProxy(p, out.cmd) } : out;
	}

	private quotaCommandOf(p: AcpProfile): { agent: AcpAgentKind; cwd: string; cmd: AcpLoginCommand } | { error: "auth" | "error"; message: string } {
		const dir = this.configDir(p);
		if (!existsSync(dir)) return { error: "auth", message: "not signed in" };
		const launch = this.resolve(p.agent, dir);
		if (!launch) return { error: "error", message: `${AGENT_SPECS[p.agent].name} is not installed yet` };
		switch (p.agent) {
			case "claude": return { agent: p.agent, cwd: dir, cmd: { ...launch, args: [...launch.args, "--cli", "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"] } };
			case "codex": {
				const codex = this.tools.codexBinary() ?? findBinary("codex", this.binDirs);
				if (!codex) return { error: "error", message: "the Codex CLI is not installed yet" };
				return { agent: p.agent, cwd: dir, cmd: { command: codex, args: ["app-server"], env: agentEnv(AGENT_SPECS.codex, dir) } };
			}
			case "copilot": return { agent: p.agent, cwd: dir, cmd: p.autoLabel && existsSync(join(dir, LOGIN_MARK)) ? this.loginCommandOf(p) : launch };
			case "pi": case "opencode": return { agent: p.agent, cwd: dir, cmd: launch };
			case "agy": return { agent: p.agent, cwd: dir, cmd: { ...launch, args: ["usage", "--json"] } };
		}
	}

	/** The CLI's own "am I logged in" check; null when it has none (Antigravity: the marker an in-app login leaves). */
	private statusCommand(p: AcpProfile): AcpLoginCommand | null {
		const dir = this.configDir(p);
		const launch = this.resolve(p.agent, dir);
		if (!launch) return null;
		if (p.agent === "claude") return this.viaProxy(p, { ...launch, args: [...launch.args, "--cli", "auth", "status"] });
		if (p.agent === "codex") {
			const codex = this.tools.codexBinary() ?? findBinary("codex", this.binDirs);
			return codex ? this.viaProxy(p, { command: codex, args: ["login", "status"], env: agentEnv(AGENT_SPECS.codex, dir) }) : null;
		}
		return null;
	}

	private statusKey(agent: AcpAgentKind, dir: string): string { return `${agent}:${dir}`; }

	/** Forget a profile's cached status (after a login, or when a session reports it is not logged in). */
	forgetStatus(id: string): void {
		const p = this.get(id);
		if (!p) return;
		this.forgetStatusOf(p);
		if (this.faults.get(id)?.source === "status") this.faults.delete(id);
		this.syncLabels();
	}

	/** Checks enabled profiles only (cached for a minute), so `views()` can report it; names follow their accounts. */
	async refreshStatus(id?: string): Promise<void> {
		if (this.closed) return;
		await Promise.all(this.list().filter((p) => p.enabled && p.pendingSince === undefined && (!id || p.id === id)).map((p) => this.loggedIn(p)));
		this.syncLabels();
	}

	/** Who a profile's folder is signed in as (identity fields only, never a token). */
	account(p: AcpProfile): AcpAccount | null {
		// CLI files can contain a previous or partial identity before the first sign-in has finished.
		if (p.pendingSince !== undefined) return null;
		const dir = this.configDir(p);
		return readAccount(p.agent, dir, [join(dir, ".gemini")]);
	}

	/**
	 * A profile whose name follows its account takes the account's email as its name once the CLI's files tell it (after a
	 * login in the app or in a terminal). Catalog and extension output use the public label instead.
	 */
	syncLabels(): void {
		const list = this.list();
		let changed = false;
		const next = list.map((p) => {
			if (!followsAccount(p)) return p;
			const email = this.account(p)?.email.slice(0, 60);
			if (!email || email === p.label) return p;
			changed = true;
			return { ...p, label: email, autoLabel: true };
		});
		if (!changed) return;
		this.persistProfiles(next);
		this.onChange?.();
	}

	private loggedIn(p: AcpProfile): Promise<boolean | null> {
		const dir = this.configDir(p);
		const key = this.statusKey(p.agent, dir);
		const hit = this.status.get(key);
		// Antigravity and Copilot have no status command. Old login files cannot override an explicit refusal.
		if (hit && (hit.refused || Date.now() - hit.at < 60_000)) return Promise.resolve(hit.loggedIn);
		const running = this.checking.get(key);
		if (running) return running;
		// a status command that cannot run says nothing about the login: not known, and the CLI is shown as broken
		let fault: string | undefined;
		const check = (async (): Promise<boolean | null> => {
			if (AGENT_SPECS[p.agent].manual) return null;
			if (!existsSync(dir)) return false;
			if (p.agent === "copilot") return existsSync(join(dir, LOGIN_MARK)) || null;
			if (p.agent === "agy") return existsSync(join(dir, ".gemini", AGY_TOKEN_FILE)) || existsSync(join(dir, LOGIN_MARK)) ? true : null;
			const cmd = this.statusCommand(p);
			if (!cmd) return null;
			try {
				const proc = Bun.spawn([cmd.command, ...cmd.args], { windowsHide: true, cwd: dir, env: cmd.env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
				let timedOut = false;
				const stop = () => { if (proc.exitCode === null && !proc.signalCode) proc.kill(); };
				this.statusStops.set(key, stop);
				const timer = setTimeout(() => { timedOut = true; stop(); }, STATUS_TIMEOUT_MS);
				const code = await proc.exited.finally(() => {
					clearTimeout(timer);
					if (this.statusStops.get(key) === stop) this.statusStops.delete(key);
				});
				if (timedOut) fault = `the login check did not answer within ${STATUS_TIMEOUT_MS / 1000}s`;
				// 126/127: could not be executed (a wrapper or the runner); a signal: it was killed. Neither says anything about the login.
				else if ((code !== 0 && code !== 1) || proc.signalCode) fault = `the login check failed to run (${proc.signalCode ?? `exit code ${code}`})`;
				else return code === 0;
			} catch (e) {
				fault = `the login check could not start: ${e instanceof Error ? e.message : String(e)}`;
			}
			return null;
		})().then((loggedIn) => {
			// A login may have completed since this status command started.
			if (this.checking.get(key) === check) {
				this.status.set(key, { at: Date.now(), loggedIn });
				if (fault) this.report(p.id, { kind: "fault", message: fault, source: "status" });
				else if (loggedIn !== null && this.faults.get(p.id)?.source === "status" && this.faults.delete(p.id)) this.onHealth?.();
			}
			return loggedIn;
		}).finally(() => { if (this.checking.get(key) === check) this.checking.delete(key); });
		this.checking.set(key, check);
		return check;
	}

	/** Read each identity at most once per owner response, including duplicate-account comparisons. */
	views(loginId?: (id: string) => string | undefined) {
		const list = this.list();
		const identities = loginId ? new Map(list.map(p => [p.id, this.account(p)])) : undefined;
		return list.map(p => this.profileView(p, loginId?.(p.id), identities?.get(p.id) ?? null, list,
			other => identities?.get(other.id) ?? null, !!loginId));
	}

	view(p: AcpProfile, login?: string, showAccount = true) {
		const account = showAccount ? this.account(p) : null;
		return this.profileView(p, login, account, account ? this.list() : [], other => this.account(other), showAccount);
	}

	/** Quota polling doesn't need a model catalog, launch command or owner identity. */
	cachedLogin(p: AcpProfile) {
		return p.pendingSince !== undefined ? false : this.status.get(this.statusKey(p.agent, this.configDir(p)))?.loggedIn ?? null;
	}

	private profileView(p: AcpProfile, login: string | undefined, account: AcpAccount | null, list: AcpProfile[], identity: (p: AcpProfile) => AcpAccount | null, showAccount: boolean) {
		const spec = AGENT_SPECS[p.agent];
		const dir = this.configDir(p);
		const launch = this.resolve(p.agent, dir);
		const loggedIn = this.cachedLogin(p);
		const installError = this.tools.error(p.agent);
		const fault = launch ? this.faults.get(p.id) : undefined;
		// The server's success marker gates display only; neither it nor the CLI account hint authenticates a user.
		const accountAlias = account && !login && loggedIn !== false && existsSync(join(dir, LOGIN_MARK))
			? accountDisplayAlias(p.agent, account.email) : undefined;
		const sameAccountAs = account
			? list.filter((o) => o.id !== p.id && o.agent === p.agent).filter((o) => {
				const other = identity(o);
				return other !== null && sameAccount(account, other);
			}).map((o) => o.id)
			: [];
		return {
			id: p.id, label: showAccount ? p.label : publicLabel(p), publicLabel: publicLabel(p), agent: p.agent, agentName: spec.name, configDir: dir, ...(showAccount && p.configDir ? { configDirOverride: p.configDir } : {}), enabled: p.enabled,
			...(accountAlias ? { accountAlias } : {}),
			autoLabel: followsAccount(p),
			hiddenModels: p.hiddenModels ?? [],
			modelOptions: p.modelOptions ?? {},
			...(showAccount && p.proxy ? { proxy: maskProxyUrl(p.proxy) } : {}),
			...(p.maxConcurrent !== undefined ? { maxConcurrent: p.maxConcurrent } : {}),
			autoSwitch: p.autoSwitch !== false,
			...(this.spentOf?.(p.id) ? { spent: this.spentOf(p.id)! } : {}),
			account: account ? { email: account.email, ...(account.organization ? { organization: account.organization } : {}), ...(account.plan ? { plan: account.plan } : {}) } : null,
			sameAccountAs,
			provider: acpProviderId(p.agent),
			model: `${acpProviderId(p.agent)}/${p.id}`,
			models: this.modelsView(p),
			binary: { found: Boolean(launch), command: spec.command, ...(launch ? { path: launch.command } : {}), install: spec.install },
			loginCommand: p.agent === "opencode" && launch ? terminalSetup(dir, `${q(launch.command)} auth login`)
				: p.agent === "pi" && launch?.env.PI_ACP_PI_COMMAND ? terminalSetup(dir, q(launch.env.PI_ACP_PI_COMMAND)) : spec.login(dir),
			setup: {
				...(spec.manual ? { manual: true, canInstall: true } : {}),
				installed: Boolean(launch), installing: this.tools.installing(p.agent),
				...(installError ? { installError } : {}),
				loggedIn,
				...(login ? { login } : {}),
				...(p.pendingSince !== undefined ? { pending: true } : {}),
				...(fault ? { fault: { message: fault.message, at: fault.at } } : {}),
			},
		};
	}

	private modelsView(p: AcpProfile) {
		const c = p.pendingSince === undefined ? this.catalogs.get(p.id) : undefined;
		const hidden = new Set(p.hiddenModels ?? []);
		const caps = (value?: string) => { const k = capsOf(c, value); return { levels: levelsOf(k.efforts), fast: k.fast, known: k.known }; };
		return {
			...(c?.defaultModel ? {defaultModel: {id: c.defaultModel, name: c.models.find(m => m.value === c.defaultModel)?.name || c.defaultModel, ...caps(c.defaultModel)}} : {}),
			list: (c?.models ?? []).filter((m) => m.value !== "default").map((m) => ({ id: `${p.id}/${m.value}`, value: m.value, name: m.name, ...(m.description ? { description: m.description } : {}), hidden: hidden.has(m.value), ...caps(m.value) })),
			base: caps(undefined),
			efforts: (c?.efforts ?? []).map((e) => e.value).filter((v) => v !== "default"),
			fetchedAt: c?.fetchedAt ?? null,
			loading: this.catalogs.probing(p.id),
		};
	}

	/** Prime only the account picked for a new chat. A probe reads CLI metadata; it never sends a prompt. */
	warmDefault(provider: string, model: string): void {
		if (this.closed || model.includes("/") || this.catalogs.probing(model) || this.faults.has(model)) return;
		const cached = this.catalogs.get(model);
		// A live conversation can refresh fetchedAt with its own non-default choice. Only a probe knows the default.
		if (cached?.defaultCheckedAt && Date.now() - cached.defaultCheckedAt < 10 * 60_000) return;
		if (this.canLaunch(provider, model)) this.refreshModels(model);
	}

	/** Asks the profile's CLI what it offers now (in the background); `onDone` hears when the answer is in. */
	refreshModels(id: string, onDone: () => void = () => {}): boolean {
		const p = this.get(id);
		if (!p?.enabled) return false;
		let launch: AcpLaunch;
		try { launch = this.launch(id); } catch { return false; }
		const dir = this.configDir(p);
		void this.catalogs.probe(p.id, launch, dir, (h) => { if (!this.closed) this.report(p.id, h); }, p.agent).then((c) => {
			if (this.closed) return; // the server stopped while the CLI answered
			if (c) this.onChange?.();
			onDone();
		});
		return true;
	}

	/** Launch eligibility without reading account identity or running a status subprocess. */
	canLaunch(provider: string, id: string): boolean {
		const p = this.get(id);
		if (!p?.enabled || p.pendingSince !== undefined || acpProviderId(p.agent) !== provider) return false;
		const dir = this.configDir(p);
		return Boolean(this.resolve(p.agent, dir)) && this.status.get(this.statusKey(p.agent, dir))?.loggedIn !== false;
	}

	/**
	 * The accounts automatic switching may move a chat to, in priority (settings) order, with what is known about each
	 * without starting a process: switched on, signed in (not known false), CLI installed and not broken right now.
	 */
	failoverCandidates(): { id: string; agent: string; enabled: boolean; pending: boolean; autoSwitch: boolean; signedOut: boolean; broken: boolean }[] {
		return this.list().map((p) => {
			const dir = this.configDir(p);
			return {
				id: p.id, agent: p.agent, enabled: p.enabled, pending: p.pendingSince !== undefined, autoSwitch: p.autoSwitch !== false,
				signedOut: this.status.get(this.statusKey(p.agent, dir))?.loggedIn === false,
				broken: !this.resolve(p.agent, dir) || this.faults.has(p.id),
			};
		});
	}

	/** Whether starting this profile's CLI ahead of a prompt can help: it launches, and is not known to be broken right now. */
	warmable(provider: string, id: string): boolean {
		return !this.closed && !this.faults.has(id) && this.canLaunch(provider, id);
	}

	/**
	 * The account an "auto" model ("*" then "/<value>", see `AUTO_ACCOUNT`) runs on: the first account of the CLI, in priority
	 * (settings) order, that offers the model and can run now: switched on, signed in as far as is known, not broken, not
	 * spent (`spent`). Accounts left out of automatic switching come after the others. `keep` (the account a chat is on)
	 * wins whenever it offers the model, spent or not (switching moves it at the turn), so changing models in a chat does
	 * not change its account; `exclude` is never picked.
	 * undefined when no account can run it.
	 *
	 * `distribute` (a CLI switched on for it, failover.ts) spreads new chats instead of always taking the first account:
	 * after `keep`, only accounts that take part in automatic switching (`autoSwitch !== false`) are chosen from, the first
	 * in priority order whose turns have room (`maxConcurrent`, counted from `turns`: active and waiting here plus
	 * `pending(id)`, the turns other sessions are about to start on it; unlimited has room always). When every one is full
	 * the one least over its limit is taken (a tie keeps the priority order), so no chat is refused.
	 */
	pickAccount(agent: AcpAgentKind, value: string | undefined, opts: { keep?: string; exclude?: string; spent?: (id: string) => boolean; distribute?: boolean; after?: string; pending?: (id: string) => number } = {}): AcpProfile | undefined {
		// the chat's own account stays while it offers the model at all: a spent one is left to automatic switching at the turn
		const kept = opts.keep === undefined ? undefined : this.get(opts.keep);
		if (kept && kept.agent === agent && kept.enabled && kept.id !== opts.exclude && (value === undefined || offersModel(kept, this.catalogs.get(kept.id), value))) return kept;
		const usable = afterLast(this.list(), opts.distribute ? opts.after : undefined).filter((p) => {
			if (p.agent !== agent || !p.enabled || p.pendingSince !== undefined || p.id === opts.exclude) return false;
			if (this.faults.has(p.id) || opts.spent?.(p.id)) return false;
			const dir = this.configDir(p);
			if (!this.resolve(p.agent, dir) || this.status.get(this.statusKey(p.agent, dir))?.loggedIn === false) return false;
			return value === undefined || offersModel(p, this.catalogs.get(p.id), value);
		});
		if (!opts.distribute) return usable.find((p) => p.autoSwitch !== false) ?? usable[0];
		// only accounts that may be moved to; a hand-picked `keep` above is the person's own choice and stays
		const pool = usable.filter((p) => p.autoSwitch !== false);
		if (!pool.length) return undefined;
		// turns over the limit (negative = room left); unlimited never runs out and wins by being first in priority order
		const overflow = (p: AcpProfile) => {
			if (p.maxConcurrent === undefined) return -Infinity;
			const { active, waiting } = this.turns.state(p.id);
			return active + waiting + (opts.pending?.(p.id) ?? 0) - p.maxConcurrent;
		};
		const room = pool.find((p) => overflow(p) < 0);
		if (room) return room;
		let best = pool[0]!;
		let bestOverflow = overflow(best);
		for (const p of pool.slice(1)) {
			const o = overflow(p);
			if (o < bestOverflow) { best = p; bestOverflow = o; }
		}
		return best;
	}

	/** The profile and the CLI model value behind a model id `<profile>` or `<profile>/<value>`. */
	resolveModel(modelId: string): { profile: AcpProfile; value?: string; catalog?: AcpCatalog } {
		if (isAutoModel(modelId)) throw badRequest("an automatic account model is resolved to an account before it runs");
		const cut = modelId.indexOf("/");
		const id = cut < 0 ? modelId : modelId.slice(0, cut);
		const profile = this.get(id);
		if (!profile) throw badRequest("this agent CLI account does not exist (it was removed in the settings)");
		return { profile, ...(cut < 0 ? {} : { value: modelId.slice(cut + 1) }), catalog: this.catalogs.get(id) };
	}

	/** How to start the profile's agent. Creates its folder (the CLIs refuse a missing one). */
	launch(id: string): AcpLaunch & { profile: AcpProfile } {
		const p = this.get(id);
		if (!p) throw badRequest("this agent CLI account does not exist (it was removed in the settings)");
		if (!p.enabled) throw badRequest(`this ${AGENT_SPECS[p.agent].name} account is switched off in the settings`);
		if (p.pendingSince !== undefined) throw badRequest("finish signing in to this account first");
		const dir = this.configDir(p);
		const launch = this.resolve(p.agent, dir);
		if (!launch) throw badRequest(`${AGENT_SPECS[p.agent].name} is not installed yet; see Settings → Models → CLI for installation instructions`);
		if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
		return { profile: p, ...launch, env: proxyEnv(p.proxy, compactionEnv(p.agent, this.compaction(), launch.env)) };
	}

	/**
	 * Model icons for `describeModels`: each model shows its own maker's mark, whichever CLI runs it (agy's Claude models
	 * show Claude). A CLI's default entry goes by the model it starts on; a model whose id and name name no maker keeps the
	 * CLI's maker. The CLI itself is shown by its logo beside its name (`logo`), never on its models.
	 */
	icons(): Map<string, string> {
		const out = new Map<string, string>();
		// the CLI's own name for the model (not the row's, which starts with the account's name)
		const markOf = (agent: AcpAgentKind, c: AcpCatalog | undefined, value: string | undefined) =>
			(value ? modelMakerOf(value, c?.models.find((m) => m.value === value)?.name) : null) ?? AGENT_SPECS[agent].icon;
		for (const p of this.list()) {
			const c = this.catalogs.get(p.id);
			const start = c?.defaultModel && c.defaultModel !== "default" ? c.defaultModel : undefined;
			for (const m of this.models(p)) out.set(`${m.provider}/${m.id}`, markOf(p.agent, c, m.id === p.id ? start : m.id.slice(p.id.length + 1)));
		}
		// the "any account" rows carry the name of the account that supplied them, without an account label
		for (const agent of ACP_AGENT_KINDS) for (const m of this.autoModels(agent)) out.set(`${m.provider}/${m.id}`, modelMakerOf(m.id.slice(AUTO_ACCOUNT.length + 1), m.name) ?? AGENT_SPECS[agent].icon);
		return out;
	}

	/** Snapshot of selection-only exclusions. A session already on one of these models can still resolve it. */
	hiddenModelKeys(): Set<string> {
		return new Set(this.list().flatMap((p) => (p.hiddenModels ?? []).filter((v) => v !== "default").map((v) => `${acpProviderId(p.agent)}/${p.id}/${v}`)));
	}

	/** Keep the full catalog in the registry for existing sessions, including models hidden from the picker. */
	private models(p: AcpProfile, label?: string): Model<typeof ACP_API>[] {
		const c = this.catalogs.get(p.id);
		const opts = p.modelOptions ?? {};
		const of = (value: string | undefined, name?: string) => {
			const caps = capsOf(c, value);
			const o = Object.hasOwn(opts, value ?? "default") ? opts[value ?? "default"] : undefined;
			return acpModel(p, { ...(value ? { value, name: o?.name || name } : {}), levels: levelsOf(caps.efforts), fast: caps.fast, defaultThinkingLevel: o?.defaultThinkingLevel, defaultServiceTier: o?.defaultServiceTier }, label);
		};
		return [of(undefined), ...(c?.models ?? []).filter((m) => m.value !== "default").map((m) => of(m.value, m.name))];
	}

	/**
	 * One model per CLI model for a CLI with two or more accounts switched on: "*" then "/<value>", "whichever account can run it"
	 * (`pickAccount`), so the picker lists the model once instead of once per account. Its name, strengths, fast mode and
	 * starting choices are those of the first account (in priority order) that offers it. A session never keeps this id:
	 * it is turned into an account's own model id when the session is created or switched to it.
	 */
	autoModels(agent: AcpAgentKind): Model<typeof ACP_API>[] {
		const accounts = this.list().filter((p) => p.agent === agent && p.enabled && p.pendingSince === undefined);
		if (accounts.length < 2) return [];
		const out = new Map<string, Model<typeof ACP_API>>();
		for (const p of accounts) {
			const c = this.catalogs.get(p.id);
			const hidden = new Set(p.hiddenModels ?? []);
			for (const m of c?.models ?? []) {
				if (m.value === "default" || hidden.has(m.value) || out.has(m.value)) continue;
				const caps = capsOf(c, m.value);
				const o = Object.hasOwn(p.modelOptions ?? {}, m.value) ? p.modelOptions![m.value] : undefined;
				const model = acpModel({ ...p, id: AUTO_ACCOUNT }, { value: m.value, name: o?.name || m.name, levels: levelsOf(caps.efforts), fast: caps.fast, defaultThinkingLevel: o?.defaultThinkingLevel, defaultServiceTier: o?.defaultServiceTier });
				out.set(m.value, { ...model, name: o?.name || m.name || m.value, acpAuto: true } as Model<typeof ACP_API>);
			}
		}
		return [...out.values()];
	}

	/**
	 * The names the owner's apps show (`GET /models` with the admin token): each account by its own name (its email once
	 * signed in), as in the settings. The registry keeps `publicLabel` names for everyone else. Keyed `provider/id`.
	 */
	ownerModelNames(): Map<string, string> {
		const out = new Map<string, string>();
		for (const p of this.list()) {
			if (p.pendingSince !== undefined) continue;
			for (const m of this.models(p, p.label.trim() || undefined)) out.set(`${m.provider}/${m.id}`, m.name);
		}
		return out;
	}

	/** One provider per CLI (in profile order, so the order in Settings is the order in the picker). */
	providers(): Provider[] {
		const enabled = this.list().filter((p) => p.enabled && p.pendingSince === undefined);
		return ACP_AGENT_KINDS.map((agent) => createProvider({
			id: acpProviderId(agent),
			name: AGENT_SPECS[agent].provider,
			models: [...enabled.filter((p) => p.agent === agent).flatMap((p) => this.models(p)), ...this.autoModels(agent)],
			api: { stream: refuseStream, streamSimple: refuseStream },
			auth: { apiKey: { name: "Agent CLI login (per profile)", resolve: async () => ({ auth: { apiKey: "acp" } }) } },
		}));
	}
}

/** A model of an account: its CLI's default (`<profile>`), or one the CLI offered (`<profile>/<value>`). */
export function acpModel(p: Pick<AcpProfile, "id" | "label" | "agent" | "autoLabel">, m: { value?: string; name?: string; levels?: ThinkingLevel[]; fast?: boolean; defaultThinkingLevel?: ThinkingLevel; defaultServiceTier?: "default" | "priority" } = {}, label = publicLabel(p)): Model<typeof ACP_API> {
	const levels = m.levels ?? [];
	const map: Partial<Record<ThinkingLevel, string | null>> = {};
	for (const l of ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const) map[l] = levels.includes(l) ? l : null;
	// only what this model offers: a saved start the CLI dropped since is left out, not shown as a choice
	const level = m.defaultThinkingLevel && levels.includes(m.defaultThinkingLevel) ? m.defaultThinkingLevel : undefined;
	const tier = m.fast && m.defaultServiceTier ? m.defaultServiceTier : undefined;
	return {
		...(level ? { defaultThinkingLevel: level } : {}),
		// the CLI's fast mode, as the one speed above standard (see `acpFast` in models.ts)
		...(m.fast ? { acpFast: true } : {}),
		...(tier ? { defaultServiceTier: tier } : {}),
		id: m.value ? `${p.id}/${m.value}` : p.id,
		name: m.value ? `${label} · ${m.name ?? m.value}` : label,
		api: ACP_API, provider: acpProviderId(p.agent), baseUrl: "",
		reasoning: levels.length > 0, ...(levels.length ? { thinkingLevelMap: map } : {}),
		input: ["text", "image"], contextWindow: 200_000, maxTokens: 32_000,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		acpAgent: p.agent,
	} as Model<typeof ACP_API>;
}

/** What binds a profile's conversations: the CLI and the folder it keeps them in. */
export type ProfileBinding = { id: string; agent: string; dir: string };

/**
 * The account part of an "auto" model id ("*" then "/<value>"): run the CLI model on whichever account can (`pickAccount`). A
 * profile id never starts with it (`PROFILE_ID`), so it cannot name an account.
 */
export const AUTO_ACCOUNT = "*";
export const isAutoModel = (model: string | undefined): boolean => !!model && (model === AUTO_ACCOUNT || model.startsWith(`${AUTO_ACCOUNT}/`));

/** Whether the account offers this CLI model: listed by its CLI (or not read yet) and not hidden from its picker. */
function offersModel(p: AcpProfile, c: AcpCatalog | undefined, value: string): boolean {
	if (p.hiddenModels?.includes(value)) return false;
	return !c?.models.length || c.models.some((m) => m.value === value);
}

export function isAcpProvider(provider: string | undefined): boolean {
	return provider === LEGACY_PROVIDER_ID || (!!provider && ACP_AGENT_KINDS.some((a) => provider === acpProviderId(a)));
}

/** ACP models never go through a model API call; anything that tries (a summary, a title) gets a clear error. */
function refuseStream(model: Model<string>) {
	const stream = createAssistantMessageEventStream();
	const message: AssistantMessage = {
		role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "error", errorMessage: "agent CLI models only run through an ACP session", timestamp: Date.now(),
	} as AssistantMessage;
	queueMicrotask(() => {
		stream.push({ type: "error", reason: "error", error: message });
		stream.end(message);
	});
	return stream;
}
