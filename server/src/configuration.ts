import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import { mapRows, parseJson } from "./json-column.ts";
import { ACP_BRIDGE_TOOLS } from "./acp/bridge.ts";
import { acpProfileOf } from "./agent-family.ts";
import { statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { createProvider, getSupportedThinkingLevels, type Model, type ProviderStreams } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { ANTHROPIC_MODELS } from "@earendil-works/pi-ai/providers/anthropic.models";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { openrouterChatImagesApi } from "@earendil-works/pi-ai/api/openrouter-chat-images.lazy";
import { ImageApiSchema, IMAGE_TIMEOUT_MS, requestImages, type ImageApi } from "./image-generation.ts";
import { openAIImages } from "./openai-images.ts";
import { sniffImage } from "./image-file.ts";
import { type Config } from "./config.ts";
import { badRequest, conflict, notFound } from "./errors.ts";
import { builtinProvider, checkAdvertisedTier, checkServiceTier, isOpenRouterChat, modelDefaultTier, PROXY_TIER_APIS, reasoningOption, type ModelRegistry } from "./models.ts";
import { selectableModel } from "./model-choice.ts";
import { OptionalTier, Thinking, Tier } from "./schemas.ts";
import { usesResponsesForMedia } from "./media-input.ts";
import { createOpenRouterCatalog, type OpenRouterCatalog } from "./openrouter-catalog.ts";
import { ModelIcons } from "./model-icons.ts";
import { ASK_USER_TOOL, DEFAULT_TOOLS, TOGGLEABLE_TOOLS, isInside } from "./tools.ts";
import { DEFAULT_STALL_MINUTES, MAX_CONCURRENT_SUBAGENTS, MAX_SUBAGENT_MINUTES, MAX_SUBAGENT_TURNS, NO_LIMIT } from "./subagents.ts";
import { thinkingLabel } from "./shared/thinking.ts";
import { THINKING_LEVELS, type SqliteCredentialStore, type ThinkingLevel } from "./store.ts";
import { AcpProfileSchema, isAcpProvider } from "./acp/profiles.ts";
import { RESERVED_CREDENTIAL_IDS } from "./voice-input.ts";
import { DEFAULT_SYSTEM_PROMPT } from "./session-types.ts";
import { cleanModelCompaction, ModelCompactionSchema, type ModelCompaction } from "./compaction.ts";
import { checkProxy, HTTP_PROXY_SCHEMES, maskProxyUrl, normalizeProxyUrl, PROXY_URL_MAX, proxiedFetch, restoreProxyPassword } from "./proxy-url.ts";
import { ConnectionKeys, keyHint, MAX_CONNECTION_KEYS, PRIMARY_KEY_ID, withKeyFailover, withKeyImages, type PublicKey } from "./connection-keys.ts";
import { randomUUID } from "node:crypto";
import Type, { type Static } from "typebox";
import Value from "typebox/value";

/** Upper bound of a connection's or model's request limit (a seat count, not a throughput knob). */
export const MAX_CONCURRENT_LIMIT = 64;

const KeyLimit = Type.Integer({ minimum: 1, maximum: MAX_CONCURRENT_LIMIT });
const KeyInput = Type.Object({
	maxConcurrent: Type.Optional(Type.Union([KeyLimit, Type.Null()], { description: "Concurrent chat requests on this key across models. Omit to keep, null to remove." })),
	id: Type.Optional(Type.String({ minLength: 1, maxLength: 64, pattern: "^[A-Za-z0-9_-]+$", description: "A saved key's id (from the connection's `keys`); left out = a new key" })),
	label: Type.Optional(Type.String({ maxLength: 60 })),
	key: Type.Optional(Type.String({ maxLength: 2000, description: "The secret. Required for a new key; for a saved one, left out or empty keeps it. Never sent back." })),
	proxy: Type.Optional(Type.String({ maxLength: PROXY_URL_MAX, description: "This key's own outbound proxy (wins over the connection's). Empty = none (the connection's applies)." })),
}, { additionalProperties: false });
export const PublicConnectionKey = Type.Object({
	maxConcurrent: Type.Optional(KeyLimit),
	id: Type.String(),
	label: Type.Optional(Type.String()),
	hint: Type.String({ description: "The key's last four characters, e.g. …a1b2" }),
	proxy: Type.Optional(Type.String({ description: "The key's own proxy, password masked" })),
	coolingUntil: Type.Optional(Type.Integer({ description: "Skipped until then (ms since the epoch) after a rate limit, quota or key error" })),
	primary: Type.Optional(Type.Literal(true)),
});

export const CustomProviderBody = Type.Object({
	name: Type.String({ minLength: 1, maxLength: 100 }),
	baseUrl: Type.String({ minLength: 1, maxLength: 2000, description: "HTTP(S) API base URL, e.g. http://host:11434/v1. Server-side requests; use only trusted endpoints." }),
	api: Type.Union([Type.Literal("openai-completions"), Type.Literal("openai-responses"), Type.Literal("anthropic-messages")]),
	authRequired: Type.Boolean(),
	icon: Type.Optional(Type.String({ minLength: 1, maxLength: 40, description: "The connection's own logo, shown beside its name (picker group, connection card): an uploaded image (`img:…`, POST /configuration/icons) or a mark the apps know. Left out = the pipaya mark. Models keep their maker's logo." })),
	keyRoundRobin: Type.Optional(Type.Boolean({ description: "Rotate eligible keys per chat request, even without a per-key limit. New connections default to priority order. Omit to preserve the saved mode." })),
	maxConcurrent: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_CONCURRENT_LIMIT, description: "Most requests this connection runs at once, across every session, subagent and helper call; more wait in line instead of being sent. Left out = no limit." })),
	proxy: Type.Optional(Type.String({ maxLength: PROXY_URL_MAX, description: "Outbound proxy every request of this connection goes through (http://user:pass@host:port; http/https only). Empty = none; left out = keep the saved one. A password sent as the mask the server answers with keeps the saved one." })),
	keys: Type.Optional(Type.Array(KeyInput, { maxItems: MAX_CONNECTION_KEYS, description: "The connection's API keys in priority order: a request runs on an available key according to keyRoundRobin and moves to the next when the upstream refuses it (rate limit, quota, rejected key) before any output. Keys left out are deleted; left out entirely = keep the saved keys. `primary` is the key saved with PUT /providers/:id/credential." })),
	models: Type.Array(Type.Object({
		id: Type.String({ minLength: 1, maxLength: 200 }),
		name: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
		contextWindow: Type.Integer({ minimum: 128, maximum: 10_000_000 }),
		maxTokens: Type.Integer({ minimum: 1, maximum: 10_000_000 }),
		reasoning: Type.Boolean(),
		vision: Type.Boolean(),
		imageGeneration: Type.Optional(Type.Boolean({ description: "The model makes pictures instead of text. It never runs a chat: set it as the image model (PUT /image-model) and agents draw with the generate_image tool." })),
		imageApi: Type.Optional(ImageApiSchema), // absent = resolve from the connection; independent of the chat API
		icon: Type.Optional(Type.String({ minLength: 1, maxLength: 40, description: "Brand mark shown for this model (e.g. \"claude\", \"openai\"). Left out = picked automatically from the id." })),
		disabled: Type.Optional(Type.Boolean({ description: "Switched off by the owner: kept in the connection (with its settings, so a refresh never brings it back) but hidden from every model picker and not offered to sessions." })),
		fromUpstream: Type.Optional(Type.Boolean({ description: "Track availability of this ID on explicit upstream refreshes." })),
		thinkingLevels: Type.Optional(Type.Array(Type.Unsafe<ThinkingLevel>(Thinking), { uniqueItems: true, description: "Reasoning strengths this model accepts. Native Claude 5.6 Messages restricts these to supported efforts. Otherwise, an empty list follows the OpenRouter catalog or the usual defaults." })),
		catalogId: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 200 }), Type.Null()], { description: "The OpenRouter catalog model this upstream model corresponds to. null = deliberately none (manual values); left out = match by name." })),
		defaultThinkingLevel: Type.Optional(Type.Unsafe<ThinkingLevel>(Thinking)),
		defaultServiceTier: Type.Optional(Tier),
		maxConcurrent: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_CONCURRENT_LIMIT, description: "Most requests to this model at once (its own line, inside the connection's limit). Left out = only the connection's limit applies." })),
		compaction: Type.Optional(ModelCompactionSchema),
		serviceTiers: Type.Optional(Type.Array(Type.Union([Type.Literal("flex"), Type.Literal("priority"), Type.Literal("ultrafast")]), { uniqueItems: true, description: "Speeds besides standard this model accepts as `service_tier`, on a proxy that passes it on (CLIProxyAPI: priority for GPT models). Left out: the speeds OpenRouter lists for the matched model; empty: none. Only for OpenAI-format connections that are not OpenRouter, whose speeds come from its catalog." })),
	}), { maxItems: 100, description: "May be empty: a connection can be saved first and its models added afterwards." }),
}, { additionalProperties: false });
const modelFields = CustomProviderBody.properties.models.items;
const fields = modelFields.properties;
export const ModelMetadataPatch = Type.Partial(Type.Object({
	...Type.Pick(modelFields, ["id", "catalogId", "contextWindow", "maxTokens", "reasoning", "thinkingLevels", "vision", "imageGeneration", "disabled"]).properties,
	name: Type.Union([fields.name, Type.Null()]),
	maxConcurrent: Type.Union([fields.maxConcurrent, Type.Null()]),
	defaultThinkingLevel: Type.Union([fields.defaultThinkingLevel, Type.Null()]),
	defaultServiceTier: Type.Union([fields.defaultServiceTier, Type.Null()]),
	serviceTiers: Type.Union([fields.serviceTiers, Type.Null()]),
	imageApi: Type.Union([fields.imageApi, Type.Null()]),
}), { additionalProperties: false, minProperties: 1 });
export const ModelAdd = Type.Pick(modelFields, ["id", "contextWindow", "maxTokens", "reasoning", "vision"], { additionalProperties: false });

/**
 * The catalog entry a saved model points at: the OpenRouter model it was matched to, else a match by id.
 * `catalogId: null` means "manual", so nothing is looked up for it.
 */
function catalogFor(catalog: OpenRouterCatalog, m: { id: string; catalogId?: string | null }) {
	if (m.catalogId === null) return undefined;
	return (m.catalogId ? catalog.match(m.catalogId) : undefined) ?? catalog.match(m.id);
}

/** Only native Messages IDs use Claude's managed effort, prefix binding and inline tool changes.
 * A Chat/Responses proxy (even one advertising the same ID) has its own wire protocol. */
function managedClaude(api: string, id: string) {
	return api === "anthropic-messages" && (id === "claude-opus-5-6" || id === "claude-sonnet-5-6") ? ANTHROPIC_MODELS[id] : undefined;
}

/** Use the same wire map to validate the default and register the model. An owner's list can narrow
 * managed effort, but cannot enable unsupported levels (notably `off`, which disables prefix binding). */
function thinkingMapFor(catalog: OpenRouterCatalog, api: CustomProvider["api"], m: CustomProvider["models"][number]) {
	const native = managedClaude(api, m.id.trim());
	const base = native?.thinkingLevelMap ?? catalogFor(catalog, m)?.map;
	if (!m.thinkingLevels?.length) return base;
	const selected = new Set<string>(m.thinkingLevels);
	const map: NonNullable<Model<any>["thinkingLevelMap"]> = {};
	for (const level of THINKING_LEVELS) {
		map[level] = selected.has(level) ? base?.[level] ?? (native ? null : level) : null;
	}
	// Pre-existing proxy settings may list only levels the native model does not support.
	return native && Object.values(map).every((v) => v === null) ? base : map;
}

/** Older discovery could save these as non-reasoning models, or with an off/minimal default.
 * Resolve that on read, without rewriting the database or changing the owner's token limits. */
function normalizeMessagesModel(m: CustomProvider["models"][number]) {
	const native = managedClaude("anthropic-messages", m.id);
	if (!native || m.imageGeneration) return m;
	const supported = getSupportedThinkingLevels(native);
	const selected = supported.filter((level) => m.thinkingLevels?.includes(level));
	const levels = selected.length ? selected : supported;
	return {
		...m, reasoning: true, thinkingLevels: levels,
		...(m.defaultThinkingLevel && !levels.includes(m.defaultThinkingLevel) ? { defaultThinkingLevel: levels[0] } : {}),
	};
}
export const DiscoverBody = Type.Object({
	baseUrl: Type.String({ minLength: 1, maxLength: 2000 }),
	api: CustomProviderBody.properties.api,
	providerId: Type.Optional(Type.String({ description: "Existing connection whose stored API key is used for the request" })),
	apiKey: Type.Optional(Type.String({ maxLength: 2000, description: "A key typed into the form but not saved yet; used instead of the stored one. Never stored or logged." })),
	proxy: Type.Optional(Type.String({ maxLength: PROXY_URL_MAX, description: "A proxy typed into the form but not saved yet (the mask keeps the saved password). Left out = the connection's saved proxy." })),
	keyProxy: Type.Optional(Type.String({ maxLength: PROXY_URL_MAX, description: "The own proxy of the key row `apiKey` was typed into, which wins over `proxy` (as it will once saved). Empty = that row has none." })),
}, { additionalProperties: false });
export const ProxyCheckBody = Type.Object({
	keyId: Type.Optional(Type.String({ minLength: 1, maxLength: 64, description: "Check the way out of this key (its own proxy, else the connection's)" })),
	proxy: Type.Optional(Type.String({ maxLength: PROXY_URL_MAX, description: "A proxy typed but not saved yet; empty = check without a proxy" })),
}, { additionalProperties: false });
export const ProxyCheckResult = Type.Object({
	ok: Type.Boolean(), durationMs: Type.Integer(), ip: Type.Optional(Type.String()), error: Type.Optional(Type.String()),
	proxied: Type.Boolean({ description: "The check went through a proxy (false = the server's own way out)" }),
});
export const DiscoverResult = Type.Object({ models: Type.Array(Type.Object({ id: Type.String(), name: Type.Optional(Type.String()) })) });
export const Selection = Type.Object({ provider: Type.String({ minLength: 1 }), model: Type.String({ minLength: 1 }) }, { additionalProperties: false });
/** What new sessions start with: a model and, optionally, the thinking level to start it at. */
export const DefaultSelection = Type.Object({
	provider: Type.String({ minLength: 1 }),
	model: Type.String({ minLength: 1 }),
	thinkingLevel: Type.Optional(Thinking),
	serviceTier: OptionalTier,
}, { additionalProperties: false });
export const DefaultsBody = Type.Union([DefaultSelection, Type.Null()]);
const EndpointScope = {
	provider: Type.String({ minLength: 1, maxLength: 128, pattern: "\\S" }),
	profile: Type.Optional(AcpProfileSchema.properties.id),
};
const EndpointModelId = Type.String({ minLength: 1, maxLength: 512, pattern: "\\S" });
const EndpointDefault = Type.Object({ ...EndpointScope, model: EndpointModelId, thinkingLevel: Type.Optional(Thinking), serviceTier: Type.Optional(Tier) }, { additionalProperties: false });
export const EndpointDefaultBody = Type.Object({ ...EndpointScope, model: Type.Union([EndpointModelId, Type.Null()]), thinkingLevel: Type.Optional(Thinking), serviceTier: OptionalTier }, { additionalProperties: false });
export const EndpointDefaultsResult = Type.Object({ endpointDefaults: Type.Array(EndpointDefault) });
type EndpointDefaultSelection = Static<typeof EndpointDefault>;
/** Where a model's reasoning strengths come from (response only): the owner's own list, a catalog match by name, or the plain default. */
export const ThinkingSource = Type.Object({
	kind: Type.Union([Type.Literal("custom"), Type.Literal("catalog"), Type.Literal("default")]),
	catalogId: Type.Optional(Type.String({ description: "The OpenRouter catalog id the name was matched to (kind \"catalog\")" })),
	levels: Type.Array(Thinking, { description: "The strengths the model offers, weakest first; empty without reasoning" }),
});
const PublicModel = Type.Object({
	...CustomProviderBody.properties.models.items.properties,
	thinkingSource: ThinkingSource,
	unavailable: Type.Optional(Type.Boolean({ description: "The upstream's own model list no longer contains this model (response only)." })),
});
export const ModelRevision = Type.String({ pattern: "^[a-f0-9]{64}$", description: "Opaque version of the saved connection metadata and model availability. Echo when saving an existing draft." });
export const CustomProviderPublic = Type.Object({
	modelRevision: ModelRevision,
	...CustomProviderBody.properties,
	proxy: Type.Optional(Type.String({ description: "The connection's proxy, password masked" })),
	keys: Type.Array(PublicConnectionKey),
	models: Type.Array(PublicModel),
	id: Type.String(),
	configured: Type.Boolean(),
	hasStoredKey: Type.Boolean(),
});
export const WorkdirBody = Type.Object({ path: Type.Union([Type.String({ minLength: 1, maxLength: 4096 }), Type.Null()], { description: "Absolute directory that already exists; null restores the startup default" }) }, { additionalProperties: false });
export const WorkdirInfo = Type.Object({
	saved: Type.Union([Type.String(), Type.Null()]),
	effective: Type.String({ description: "Where a session without an explicit cwd starts, and what relative cwd values resolve against" }),
	fallback: Type.String({ description: "Startup default (PIPAYA_WORKSPACE), used when nothing is saved" }),
});
export const SYSTEM_PROMPT_MAX = 100_000;
export const SystemPromptBody = Type.Object({
	prompt: Type.Union([Type.String({ maxLength: SYSTEM_PROMPT_MAX }), Type.Null()], {
		description: "Default base system prompt for new sessions; null or empty restores the built-in default",
	}),
}, { additionalProperties: false });
export const SystemPromptInfo = Type.Object({
	saved: Type.Union([Type.String(), Type.Null()], { description: "User-saved override, or null when following the built-in default" }),
	effective: Type.String({ description: "Base system prompt used for new sessions" }),
	fallback: Type.String({ description: "Built-in DEFAULT_SYSTEM_PROMPT" }),
});
export const DefaultsResult = Type.Object({ defaults: DefaultsBody, effectiveDefaults: DefaultsBody });
/** A separate owner preference: legacy tool switches never grant automatic approval. */
export const ApprovalMode = Type.Union([Type.Literal("off"), Type.Literal("smart"), Type.Literal("always")], {
	description: "off: never ask, ask_user switched off; smart: ask for significant or irreversible work; always: ask before every gated tool. Only the owner changes it.",
});
export type ApprovalModeValue = Static<typeof ApprovalMode>;
const APPROVAL_MODES: readonly ApprovalModeValue[] = ["off", "smart", "always"];
const DEFAULT_APPROVAL_MODE: ApprovalModeValue = "smart";
export const ToolsBody = Type.Object({
	disabled: Type.Array(Type.String(), { description: "Switchable tools off by default unless overridden in a session. Unknown or locked names are rejected" }),
	approvalMode: Type.Optional(ApprovalMode),
}, { additionalProperties: false });
export const DelegatePolicy = Type.Object({
	// Optional so settings saved before the role policy existed (and older clients) still validate; they read as `defined`.
	roles: Type.Optional(Type.Union([Type.Literal("defined"), Type.Literal("any")], { description: "defined: `role` must name a role file (the default); any: a role name with no file is a general read-only subagent that takes the task as its instructions" })),
	policy: Type.Union([Type.Literal("defined"), Type.Literal("allowlist"), Type.Literal("any")], { description: "defined: subagents use the model their role file names (a `model` argument is refused); allowlist: the `model` argument may pick only from `models`; any: any model" }),
	models: Type.Array(Type.String({ minLength: 3, maxLength: 200 }), { maxItems: 50, description: "provider/model entries the allowlist permits" }),
	maxConcurrent: Type.Integer({ minimum: 1, maximum: 8, description: "Subagents running at once per session" }),
	maxCalls: Type.Integer({ minimum: NO_LIMIT, maximum: 200, description: "delegate calls per run of the calling session; 0 = no limit" }),
	maxTurns: Type.Integer({ minimum: NO_LIMIT, maximum: MAX_SUBAGENT_TURNS, description: "Upper bound on a subagent's model calls, whatever its role file asks for; 0 = no bound (a role file's own limit still holds)" }),
	// Optional like `roles`: settings and clients from before it existed still validate.
	maxMinutes: Type.Optional(Type.Integer({ minimum: NO_LIMIT, maximum: MAX_SUBAGENT_MINUTES, description: "Minutes one subagent may run before it is stopped and reports what it has; 0 = no limit" })),
	stallMinutes: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_SUBAGENT_MINUTES, description: "Minutes without model output or tool progress before a subagent counts as stuck and is stopped. A running tool or a wait for a model slot gets at least 31 minutes" })),
}, { additionalProperties: false });
export type DelegatePolicyValue = Static<typeof DelegatePolicy> & { roles: "defined" | "any"; maxMinutes: number; stallMinutes: number };
export const DEFAULT_DELEGATE_POLICY: DelegatePolicyValue = { roles: "defined", policy: "defined", models: [], maxConcurrent: MAX_CONCURRENT_SUBAGENTS, maxCalls: NO_LIMIT, maxTurns: NO_LIMIT, maxMinutes: NO_LIMIT, stallMinutes: DEFAULT_STALL_MINUTES };
/**
 * The defaults and highest choices from before "no limit" existed. The policy is always saved whole, so changing any one
 * setting stored these too: in a policy that old (no `stallMinutes`) they read as no limit. Other values were picked and stay.
 */
const FORMER_LIMITS = { maxCalls: [12, 50], maxTurns: [30, 50, 100], maxMinutes: [30] };
function readDelegatePolicy(saved: Record<string, unknown>): Record<string, unknown> {
	const v: Record<string, unknown> = { ...DEFAULT_DELEGATE_POLICY, ...saved };
	if (saved.stallMinutes === undefined)
		for (const [k, former] of Object.entries(FORMER_LIMITS)) if (former.includes(v[k] as number)) v[k] = NO_LIMIT;
	return v;
}
export const ToolsInfo = Type.Object({
	delegate: Type.Optional(DelegatePolicy),
	approvalMode: ApprovalMode,
	toggleable: Type.Array(Type.String(), { description: "Tools that can be switched off" }),
	acp: Type.Optional(Type.Array(Type.String(), { description: "Switchable pipaya tools available on CLI chats" })),
	locked: Type.Array(Type.String(), { description: "Built-in tools that always stay on" }),
	disabled: Type.Array(Type.String()),
});
export const ConfigurationResult = Type.Object({ providers: Type.Array(CustomProviderPublic), ...DefaultsResult.properties, ...EndpointDefaultsResult.properties, workdir: WorkdirInfo, tools: Type.Optional(ToolsInfo) });
export const ConnectionResult = Type.Object({ ok: Type.Boolean(), durationMs: Type.Integer(), text: Type.Optional(Type.String()), error: Type.Optional(Type.String()) });
/** A connection as stored in `custom_providers`: its keys and proxy live in connection-keys.ts, never in this row. */
export type CustomProvider = Omit<Static<typeof CustomProviderBody>, "keys" | "proxy"> & { id: string };
export type ModelSelection = Static<typeof Selection>;
export type DefaultModelSelection = Static<typeof DefaultSelection>;

const implementations: Record<CustomProvider["api"], () => ProviderStreams> = {
	"openai-completions": openAICompletionsApi,
	"openai-responses": openAIResponsesApi,
	"anthropic-messages": anthropicMessagesApi,
};

const MAX_MODELS = 100;

/** A model the upstream lists that we do not know yet: use a native match before the OpenRouter catalog and plain defaults. */
function upstreamModel(catalog: OpenRouterCatalog, api: CustomProvider["api"], m: { id: string; name?: string }): CustomProvider["models"][number] {
	const native = managedClaude(api, m.id);
	if (native) return normalizeMessagesModel({
		...m, contextWindow: native.contextWindow, maxTokens: native.maxTokens, reasoning: native.reasoning,
		vision: native.input.includes("image"), fromUpstream: true, catalogId: null,
	});
	const hit = catalog.match(m.id);
	const e = hit ? catalog.entry(hit.id) : undefined;
	const contextWindow = e?.contextWindow ?? 128_000;
	return {
		id: m.id, ...(m.name ? { name: m.name } : {}), contextWindow, maxTokens: Math.min(e?.maxTokens ?? 8192, contextWindow),
		reasoning: e?.reasoning ?? false, vision: e?.vision ?? false, ...(e?.image ? { imageGeneration: true } : {}), fromUpstream: true, catalogId: e?.id ?? null,
	};
}

const MAX_UPSTREAM_MODEL_LIST_BYTES = 4 * 1024 * 1024;

function httpOriginOf(raw: string | undefined): string | null {
	if (!raw) return null;
	try {
		const u = new URL(raw);
		return u.protocol === "http:" || u.protocol === "https:" ? u.origin : null;
	} catch {
		return null;
	}
}

async function readBoundedJson(res: Response, maxBytes: number): Promise<unknown> {
	if (!res.body) return JSON.parse(await res.text());
	const reader = res.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > maxBytes) throw new Error("response too large");
			chunks.push(value);
		}
	} finally {
		await reader.cancel().catch(() => {});
		reader.releaseLock();
	}
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return JSON.parse(new TextDecoder().decode(bytes));
}

/** GET {baseUrl}/models. Throws a 400 with a readable reason when the list cannot be read. */
async function fetchUpstreamModels(baseUrl: string, api: CustomProvider["api"], apiKey?: string, proxy?: string, saved?: ReadonlySet<string>) {
	let url: URL;
	try { url = new URL(baseUrl); } catch { throw badRequest("baseUrl must be a valid HTTP(S) URL"); }
	if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
		throw badRequest("baseUrl must be HTTP(S) without embedded credentials, query or fragment");
	}
	const headers: Record<string, string> = { accept: "application/json" };
	if (apiKey) {
		if (api === "anthropic-messages") { headers["x-api-key"] = apiKey; headers["anthropic-version"] = "2023-06-01"; }
		else headers.authorization = `Bearer ${apiKey}`;
	}
	const target = `${url.toString().replace(/\/$/, "")}/models`;
	let res: Response;
	try {
		res = await (proxy ? proxiedFetch(proxy) : fetch)(target, { headers, signal: AbortSignal.timeout(10_000), redirect: "error" });
	} catch {
		throw badRequest(proxy ? "Could not reach the endpoint's /models through the proxy. Check the proxy, the URL and that the server is running." : "Could not reach the endpoint's /models. Check the URL and that the server is running.");
	}
	if (res.status === 401 || res.status === 403) throw badRequest("The endpoint rejected the request (401/403). Check the API key.");
	if (!res.ok) throw badRequest(`The endpoint's /models answered ${res.status}. It may not offer a model list; add models by hand.`);
	let body: any;
	try { body = await readBoundedJson(res, MAX_UPSTREAM_MODEL_LIST_BYTES); } catch { throw badRequest("The endpoint's /models did not return JSON."); }
	const list: unknown[] = Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : Array.isArray(body) ? body : [];
	const seen = new Set<string>();
	const models: { id: string; name?: string }[] = [];
	for (const item of list) {
		const o = item as { id?: unknown; display_name?: unknown } | null | undefined;
		const id = typeof o === "string" ? o : typeof o?.id === "string" ? o.id : undefined;
		if (!id || id.length > 200 || id.trim() !== id || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(id) || seen.has(id)) continue;
		// Bound discovery/additions, but still look for saved IDs anywhere in the upstream response.
		if (models.length >= MAX_MODELS && !saved?.has(id)) continue;
		seen.add(id);
		const name = typeof o?.display_name === "string" && o.display_name && o.display_name !== id ? o.display_name.slice(0, 200) : undefined;
		models.push({ id, ...(name ? { name } : {}) });
		if (!saved && models.length >= MAX_MODELS) break;
	}
	if (!models.length) throw badRequest("The endpoint's /models returned no models.");
	return models;
}

/** Persisted user model configuration. Secrets live only in the separate CredentialStore. */
export class Configuration {
	/** Includes all currently available extension tools, never locked built-ins. */
	private switchable: () => string[] = () => [];

	setSwitchableSource(fn: () => string[]): void {
		this.switchable = fn;
	}

	toggleable(): string[] {
		return this.switchable();
	}

	/** Images owners uploaded as model icons. */
	readonly images: ModelIcons;

	/** Each connection's API keys (beyond the primary credential), their order, proxies and cool-downs. */
	readonly keys: ConnectionKeys;

	/** The OpenRouter model list the settings screens autocomplete from: live when it can be fetched, cached for hours. */
	readonly catalog: OpenRouterCatalog;

	constructor(
		private db: Database,
		private cfg: Config,
		private registry: ModelRegistry,
		private credentials: SqliteCredentialStore,
		/** Who else uses a model, so a delete can say what would break instead of a bare conflict. */
		private usedBy: () => { role: string; provider: string; model: string }[] = () => [],
		private namedRoles: () => import("./model-roles.ts").RoleTable = () => ({}),
	) {
		this.images = new ModelIcons(db);
		this.catalog = createOpenRouterCatalog(cfg.dataDir);
		this.keys = new ConnectionKeys(db, credentials);
		for (const p of this.list()) {
			const row = this.db.query("SELECT data FROM settings WHERE key = ?").get(`upstream_missing:${p.id}`) as { data: string } | null;
			const missing = row ? parseJson<unknown>(row.data, null) : null;
			if (Array.isArray(missing)) this.missing.set(p.id, new Set(missing.filter((id): id is string => typeof id === "string")));
			this.registry.models.setProvider(this.buildProvider(p));
			void this.ensureCustomPin(p.id, httpOriginOf(p.baseUrl)).catch(() => {});
		}
		registry.serviceTiers = id => this.catalog.serviceTiers(id);
		registry.defaultSelection = () => this.effectiveDefaults();
		registry.isUnavailable = (provider, id) => this.isUnavailable(provider, id);
		registry.isImageModel = (provider, id) => this.get(provider)?.models.some((m) => m.id === id && m.imageGeneration === true) ?? false;
	}

	/** How current the OpenRouter list is, for the settings screen (see the catalog route). */
	catalogState(): { updatedAt: number; live: boolean; stale: boolean; error?: string } {
		return { updatedAt: this.catalog.updatedAt, live: this.catalog.isLive, stale: this.catalog.stale, ...(this.catalog.lastError ? { error: this.catalog.lastError } : {}) };
	}

	/**
	 * Bring the OpenRouter list up to date (when stale, or always with `force`) and re-register the connections, so a model
	 * whose strengths come from the catalog follows it. Never throws: a failed fetch leaves the cache in place.
	 */
	async refreshCatalog(force = false): Promise<void> {
		const before = this.catalog.updatedAt;
		await this.catalog.refresh(force);
		if (this.open && this.catalog.updatedAt !== before) {
			for (const p of this.list()) this.registry.models.setProvider(this.buildProvider(p));
		}
	}

	/** Whether a refresh may still write: set false on shutdown so a late upstream answer never touches a closed database. */
	private open = true;
	close() { this.open = false; }

	/** Tools the user switched off (only switchable ones count). Saved on the server. */
	disabledTools(): string[] {
		const row = this.db.query("SELECT data FROM settings WHERE key = 'disabled_tools'").get() as { data: string } | null;
		if (row) {
			const parsed: unknown = JSON.parse(row.data);
			return Array.isArray(parsed) ? parsed.filter((n): n is string => typeof n === "string" && (!DEFAULT_TOOLS.includes(n) || TOGGLEABLE_TOOLS.includes(n))) : [];
		}
		return [];
	}

	/**
	 * The saved approval mode, else `smart`. Switched-off `ask_user` (legacy and current alike) never opts anyone in:
	 * a database without a saved mode reads as `smart`, which only ever asks, so nothing is loosened by an upgrade.
	 */
	approvalMode(): ApprovalModeValue {
		const row = this.db.query("SELECT data FROM settings WHERE key = 'approval_mode'").get() as { data: string } | null;
		if (!row) return DEFAULT_APPROVAL_MODE;
		try {
			const saved: unknown = JSON.parse(row.data);
			// Imports or older clients can replace only the server tool list. Session overrides cannot restore a stale grant.
			if (saved === "off" && !this.disabledTools().includes(ASK_USER_TOOL)) return DEFAULT_APPROVAL_MODE;
			return APPROVAL_MODES.includes(saved as ApprovalModeValue) ? (saved as ApprovalModeValue) : DEFAULT_APPROVAL_MODE;
		} catch { return DEFAULT_APPROVAL_MODE; }
	}

	/**
	 * Save the tool switches and, when given, the approval mode, in one transaction. `approvalMode` left out keeps the
	 * saved mode, except that flipping `ask_user` without naming a mode resets it to `smart`: the two settings must agree
	 * (`off` <=> `ask_user` off), and an older client that only knows the switches cannot be trusted to say which mode it meant.
	 */
	setDisabledTools(disabled: string[], approvalMode?: ApprovalModeValue) {
		const can = this.toggleable();
		const bad = disabled.find((n) => !can.includes(n));
		if (bad) throw badRequest(`${bad} cannot be switched off`);
		const before = this.disabledTools();
		// Saving unrelated switches must not undo a preference for an extension that is temporarily stopped.
		const absent = before.filter(n => !can.includes(n) && !DEFAULT_TOOLS.includes(n));
		const next = [...absent, ...can.filter((n) => disabled.includes(n))];
		const askOff = next.includes(ASK_USER_TOOL);
		if (approvalMode === "off" && !askOff) throw badRequest("approvalMode off needs ask_user switched off too");
		if (approvalMode !== undefined && approvalMode !== "off" && askOff) throw badRequest(`approvalMode ${approvalMode} needs ask_user switched on`);
		const current = this.approvalMode();
		const mode = approvalMode ?? (askOff === before.includes(ASK_USER_TOOL) ? current : DEFAULT_APPROVAL_MODE);
		const data = JSON.stringify(next);
		this.db.transaction(() => {
			this.db.query("INSERT INTO settings (key, data) VALUES ('disabled_tools', $data) ON CONFLICT(key) DO UPDATE SET data = $data").run({ data });
			this.db.query("INSERT INTO settings (key, data) VALUES ('approval_mode', $data) ON CONFLICT(key) DO UPDATE SET data = $data").run({ data: JSON.stringify(mode) });
		})();
		return this.toolsInfo();
	}

	/** Subagent roles switched off, as `scope/name` (a global and a project role of one name are switched separately). Saved on the server. */
	disabledSubagents(): string[] {
		const row = this.db.query("SELECT data FROM settings WHERE key = 'disabled_subagents'").get() as { data: string } | null;
		try {
			const v = row ? JSON.parse(row.data) : [];
			return Array.isArray(v) ? v.filter((n): n is string => typeof n === "string") : [];
		} catch { return []; }
	}

	setSubagentEnabled(key: string, enabled: boolean): string[] {
		const next = new Set(this.disabledSubagents());
		if (enabled) next.delete(key); else next.add(key);
		const data = JSON.stringify([...next].sort());
		this.db.query("INSERT INTO settings (key, data) VALUES ('disabled_subagents', $data) ON CONFLICT(key) DO UPDATE SET data = $data").run({ data });
		return this.disabledSubagents();
	}

	delegatePolicy(): DelegatePolicyValue {
		const row = this.db.query("SELECT data FROM settings WHERE key = 'delegate_policy'").get() as { data: string } | null;
		try {
			const v = row ? readDelegatePolicy(JSON.parse(row.data)) : null;
			return Value.Check(DelegatePolicy, v) ? (v as DelegatePolicyValue) : DEFAULT_DELEGATE_POLICY;
		} catch { return DEFAULT_DELEGATE_POLICY; }
	}

	setDelegatePolicy(p: Static<typeof DelegatePolicy>) {
		const models = [...new Set(p.models)];
		const saved = this.delegatePolicy();
		const bad = models.find(m => {
			const cut = m.indexOf("/");
			const provider = m.slice(0, cut), model = m.slice(cut + 1);
			return cut < 0 || !this.registry.models.getModel(provider, model) || (this.isUnavailable(provider, model) && !saved.models.includes(m));
		});
		if (bad) throw badRequest(`unknown model ${bad}; use provider/model of a configured model`);
		if (p.policy === "allowlist" && !models.length) throw badRequest("the allowlist policy needs at least one model");
		// A request without `roles`, `maxMinutes` or `stallMinutes` (an older client) keeps the saved ones.
		const data = JSON.stringify({ ...p, roles: p.roles ?? saved.roles, maxMinutes: p.maxMinutes ?? saved.maxMinutes, stallMinutes: p.stallMinutes ?? saved.stallMinutes, models });
		this.db.query("INSERT INTO settings (key, data) VALUES ('delegate_policy', $data) ON CONFLICT(key) DO UPDATE SET data = $data").run({ data });
		return this.toolsInfo();
	}

	toolsInfo() {
		const can = this.toggleable();
		const disabled = this.disabledTools().filter((n) => can.includes(n));
		return { delegate: this.delegatePolicy(), approvalMode: this.approvalMode(), toggleable: can, acp: can.filter((name) => ACP_BRIDGE_TOOLS.has(name)), locked: DEFAULT_TOOLS.filter((n) => !can.includes(n)), disabled };
	}

	list(): CustomProvider[] {
		const rows = this.db.query("SELECT id, data FROM custom_providers ORDER BY id").all() as { id: string; data: string }[];
		return mapRows(rows, (r) => {
			const { keys: _keys, proxy: _proxy, ...p } = JSON.parse(r.data) as CustomProvider & { keys?: unknown; proxy?: unknown };
			if (p.api === "anthropic-messages") p.models = p.models.map(normalizeMessagesModel);
			return { ...p, id: r.id } as CustomProvider;
		});
	}

	/** Uploaded images used outside the connections (sidebar icons): kept by pruning. */
	otherImages: () => readonly string[] = () => [];

	/** Remove uploaded icon images that nothing uses (recent ones stay). */
	pruneIcons() { this.images.prune([...this.otherImages(), ...this.list().flatMap((p) => [...(p.icon ? [p.icon] : []), ...p.models.flatMap((m) => (m.icon ? [m.icon] : []))])]); }

	/** Icons from models this class does not own (agent CLI profiles), merged under the custom ones. */
	extraIcons: () => ReadonlyMap<string, string> = () => new Map();

	/** `provider/model` -> chosen icon, for the models that have one. */
	icons(): Map<string, string> {
		return new Map([
			...this.extraIcons(),
			...this.list().flatMap((p) => p.models.flatMap((m) => (m.icon ? [[`${p.id}/${m.id}`, m.icon] as [string, string]] : []))),
		]);
	}

	private get(id: string): CustomProvider | undefined { return this.list().find((p) => p.id === id); }

	defaults(): DefaultModelSelection | null {
		const row = this.db.query("SELECT data FROM settings WHERE key = 'default_model'").get() as { data: string } | null;
		return row ? JSON.parse(row.data) : null;
	}

	/** The directory new sessions start in. Saved on the server, so every client sees the same one. */
	workdirInfo(): Static<typeof WorkdirInfo> {
		const row = this.db.query("SELECT data FROM settings WHERE key = 'default_workdir'").get() as { data: string } | null;
		const saved: string | null = row ? JSON.parse(row.data) : null;
		return { saved, effective: saved ?? this.cfg.workspaceRoot, fallback: this.cfg.workspaceRoot };
	}

	defaultWorkdir(): string { return this.workdirInfo().effective; }

	setWorkdir(path: string | null) {
		if (path === null) {
			this.db.query("DELETE FROM settings WHERE key = 'default_workdir'").run();
			return this.workdirInfo();
		}
		const abs = resolve(path);
		if (!isAbsolute(path)) throw badRequest("the default working directory must be an absolute path");
		let ok = false;
		try { ok = statSync(abs).isDirectory(); } catch { /* reported below */ }
		if (!ok) throw badRequest(`not an existing directory: ${abs}`);
		if (this.cfg.restrictWorkspace && !isInside(this.cfg.workspaceRoot, abs)) throw badRequest(`the working directory must be inside the workspace (${this.cfg.workspaceRoot})`);
		this.db.query("INSERT INTO settings (key, data) VALUES ('default_workdir', $data) ON CONFLICT(key) DO UPDATE SET data = $data").run({ data: JSON.stringify(abs) });
		return this.workdirInfo();
	}

	/** Base system prompt that new sessions start with (before Environment, AGENTS.md, and skills). */
	systemPromptInfo(): Static<typeof SystemPromptInfo> {
		const row = this.db.query("SELECT data FROM settings WHERE key = 'default_system_prompt'").get() as { data: string } | null;
		let saved: string | null = null;
		if (row) {
			try {
				const parsed = JSON.parse(row.data);
				if (typeof parsed === "string") {
					const cleaned = parsed.trim();
					if (cleaned && cleaned !== DEFAULT_SYSTEM_PROMPT.trim()) saved = cleaned;
				}
			} catch { /* ignore corrupt legacy row and fall back to built-in default */ }
		}
		return { saved, effective: saved ?? DEFAULT_SYSTEM_PROMPT, fallback: DEFAULT_SYSTEM_PROMPT };
	}

	defaultSystemPrompt(): string { return this.systemPromptInfo().effective; }

	setSystemPrompt(prompt: string | null): Static<typeof SystemPromptInfo> {
		const cleaned = prompt === null ? null : prompt.trim();
		if (!cleaned || cleaned === DEFAULT_SYSTEM_PROMPT.trim()) {
			this.db.query("DELETE FROM settings WHERE key = 'default_system_prompt'").run();
			return this.systemPromptInfo();
		}
		this.db.query("INSERT INTO settings (key, data) VALUES ('default_system_prompt', $data) ON CONFLICT(key) DO UPDATE SET data = $data").run({ data: JSON.stringify(cleaned) });
		return this.systemPromptInfo();
	}

	effectiveDefaults(): DefaultModelSelection | null {
		const selection: DefaultModelSelection | null = this.defaults() ?? (this.cfg.defaultProvider && this.cfg.defaultModel
			? { provider: this.cfg.defaultProvider, model: this.cfg.defaultModel } : null);
		if (!selection) return null;
		const model = this.registry.models.getModel(selection.provider, selection.model);
		if (!model || this.registry.isModelHidden?.(selection.provider, selection.model)) return null;
		const own = modelDefaultTier(model);
		return selection.serviceTier === undefined && own ? { ...selection, serviceTier: own } : selection;
	}

	canLaunchProfile?: (provider: string, profile: string) => boolean;

	private isEndpointModel({ provider, profile, model }: EndpointDefaultSelection): boolean {
		const found = this.registry.models.getModel(provider, model);
		return !!found && found.provider === provider &&
			(isAcpProvider(provider) ? profile !== undefined && profile === acpProfileOf(model) && this.canLaunchProfile?.(provider, profile) === true : profile === undefined) &&
			!this.isUnavailable(provider, model) && !this.registry.isModelHidden?.(provider, model) &&
			!this.registry.isImageModel?.(provider, model);
	}

	/** Only a reasoning model takes a strength, and only one the model picker lists for it. */
	private acceptsThinking(provider: string, model: string, level: ThinkingLevel): boolean {
		const found = this.registry.models.getModel(provider, model);
		return !!found?.reasoning && (getSupportedThinkingLevels(found) as string[]).includes(level);
	}

	private async availableEndpointModels(provider: string) {
		const source = this.registry.models.getProvider(provider);
		const models = await this.registry.models.getAvailable(provider).catch(() => []);
		const ids = new Set(models.filter((m) => m.provider === provider).map((m) => m.id));
		// Check the same provider that resolved availability, not a replacement with overlapping model IDs.
		return (id: string) => this.registry.models.getProvider(provider) === source && ids.has(id);
	}

	private savedEndpointDefaults(includeInactive = false): EndpointDefaultSelection[] {
		const rows = this.db.query("SELECT data FROM settings WHERE key GLOB 'endpoint_default:*' ORDER BY key").all() as { data: string }[];
		return mapRows(rows, (row) => JSON.parse(row.data) as unknown)
			.filter((s): s is EndpointDefaultSelection => Value.Check(EndpointDefault, s) && (includeInactive || this.isEndpointModel(s)));
	}

	async endpointDefaults(): Promise<EndpointDefaultSelection[]> {
		const providers = new Set(this.savedEndpointDefaults().map((s) => s.provider));
		if (!providers.size) return [];
		const available = new Map(await Promise.all([...providers].map(async (p) => [p, await this.availableEndpointModels(p)] as const)));
		// A setting or model can disappear while checking provider auth. Re-read before returning launch defaults.
		return this.savedEndpointDefaults().filter((s) => available.get(s.provider)?.(s.model));
	}

	async setEndpointDefault({ provider, profile, model, thinkingLevel, serviceTier }: Static<typeof EndpointDefaultBody>) {
		if (isAcpProvider(provider) !== (profile !== undefined)) throw badRequest("an agent CLI endpoint requires its base profile; API endpoints do not have profiles");
		// One row per exact endpoint; concurrent writes never replace another endpoint's setting.
		const key = `endpoint_default:${JSON.stringify([provider, profile ?? null])}`;
		if (model === null) {
			// Reset is idempotent even if the saved model or endpoint no longer exists.
			this.db.query("DELETE FROM settings WHERE key = $key").run({ key });
		} else {
			// null ("automatic") is the same as no speed: the model's own default applies, as for the server default
			const selection = { provider, ...(profile === undefined ? {} : { profile }), model, ...(thinkingLevel === undefined ? {} : { thinkingLevel }), ...(serviceTier ? { serviceTier } : {}) };
			const invalid = () => badRequest("choose an active chat model from the same endpoint");
			if (!this.isEndpointModel(selection)) throw invalid();
			if (thinkingLevel !== undefined && !this.acceptsThinking(provider, model, thinkingLevel)) throw badRequest("the model does not accept this reasoning strength");
			if (serviceTier) await checkServiceTier(this.registry, provider, model, serviceTier);
			const available = await this.availableEndpointModels(provider);
			if (!available(model) || !this.isEndpointModel(selection)) throw invalid();
			this.db.query("INSERT INTO settings (key, data) VALUES ($key, $data) ON CONFLICT(key) DO UPDATE SET data = $data")
				.run({ key, data: JSON.stringify(selection) });
		}
		return { endpointDefaults: await this.endpointDefaults() };
	}

	async snapshot() {
		const [providers, endpointDefaults] = await Promise.all([Promise.all(this.list().map((p) => this.describe(p))), this.endpointDefaults()]);
		return {
			providers, endpointDefaults,
			defaults: this.defaults(), effectiveDefaults: this.effectiveDefaults(), workdir: this.workdirInfo(), tools: this.toolsInfo(),
		};
	}

	private thinkingSource(providerId: string, m: CustomProvider["models"][number]): { kind: "custom" | "catalog" | "default"; catalogId?: string; levels: ThinkingLevel[] } {
		const live = this.registry.models.getModel(providerId, m.id);
		const levels = live ? getSupportedThinkingLevels(live).filter((l): l is ThinkingLevel => THINKING_LEVELS.includes(l as ThinkingLevel)) : [];
		if (!m.reasoning) return { kind: "default", levels: [] };
		const match = live && managedClaude(live.api, m.id) ? undefined : catalogFor(this.catalog, m);
		if (m.thinkingLevels?.length) return { kind: "custom", ...(match ? { catalogId: match.id } : {}), levels };
		return match ? { kind: "catalog", catalogId: match.id, levels } : { kind: "default", levels };
	}

	providerOrigin(id: string): string | null {
		return this.knownProviderOrigin(id);
	}

	private async ensureCustomPin(
		id: string,
		savedOrigin: string | null,
	): Promise<(import("@earendil-works/pi-ai").Credential & { origin?: string }) | undefined> {
		const cur = (await this.credentials.read(id)) as (import("@earendil-works/pi-ai").Credential & { origin?: string }) | undefined;
		if (!cur || cur.type !== "api_key" || cur.origin) return cur;
		if (!savedOrigin || !cur.key) {
			await this.credentials.deleteIf(id, (c) => c?.type === "api_key" && !(c as { origin?: string }).origin);
			return (await this.credentials.read(id)) as (import("@earendil-works/pi-ai").Credential & { origin?: string }) | undefined;
		}
		await this.credentials.modify(id, async (existing) => {
			const e = existing as (import("@earendil-works/pi-ai").Credential & { origin?: string }) | undefined;
			if (e?.type !== "api_key" || !e.key || e.origin) return existing;
			return { ...e, origin: savedOrigin } as import("@earendil-works/pi-ai").Credential;
		});
		return (await this.credentials.read(id)) as (import("@earendil-works/pi-ai").Credential & { origin?: string }) | undefined;
	}

	// The editor replaces the whole key list. Include the saved public row identities and
	// limits and masked proxy addresses, never secrets, key hints, cooldowns or catalog data.
	private modelRevision(p: CustomProvider) {
		const keys = this.keys.rows(p.id).map(({ id, label, maxConcurrent, proxy }) => [id, label, maxConcurrent, maskProxyUrl(proxy)]);
		const proxy = maskProxyUrl(this.keys.proxy(p.id));
		const hasPrimary = !!this.db.query("SELECT 1 FROM credentials WHERE provider_id = ?").get(p.id);
		const missing = p.models.filter(m => this.isUnavailable(p.id, m.id)).map(m => m.id);
		return createHash("sha256").update(JSON.stringify([p, missing, keys, hasPrimary, proxy])).digest("hex");
	}

	async describe(p: CustomProvider) {
		const expectedOrigin = httpOriginOf(p.baseUrl);
		const c = await this.ensureCustomPin(p.id, expectedOrigin);
		// Capture the revision before yielding, never attach a newer version to older keys.
		const modelRevision = this.modelRevision(p);
		const keys = await this.publicKeys(p.id, expectedOrigin);
		const authOk = c?.type === "api_key" || keys.length ? keys.length > 0 || !p.authRequired : Boolean(await this.registry.models.checkAuth(p.id));
		const models = p.models.map((m) => ({ ...m, thinkingSource: this.thinkingSource(p.id, m), ...(this.isUnavailable(p.id, m.id) ? { unavailable: true } : {}) }));
		const proxy = maskProxyUrl(this.keys.proxy(p.id));
		return { ...p, modelRevision, ...(proxy ? { proxy } : {}), keys, models, configured: authOk, hasStoredKey: keys.length > 0 };
	}

	/** The connection's usable keys as the apps see them: no secret, the proxy's password masked, the cool-down if any. */
	private async publicKeys(id: string, origin: string | null): Promise<PublicKey[]> {
		return (await this.keys.slots(id, origin)).map((s) => {
			const proxy = maskProxyUrl(s.ownProxy);
			const until = this.keys.cooldowns.get(id, s.id);
			return { id: s.id, ...(s.maxConcurrent ? { maxConcurrent: s.maxConcurrent } : {}), ...(s.label ? { label: s.label } : {}), hint: keyHint(s.key), ...(proxy ? { proxy } : {}), ...(until ? { coolingUntil: until } : {}), ...(s.id === PRIMARY_KEY_ID ? { primary: true as const } : {}) };
		});
	}

	/**
	 * Check a save's keys and proxies before anything is written, and say what to write: the connection proxy, the key
	 * rows in order (new secrets included), and what happens to the primary credential. Nothing here touches the database.
	 */
	private async planKeys(id: string, origin: string, sameOrigin: boolean, input: Static<typeof CustomProviderBody>) {
		const savedProxy = this.keys.proxy(id);
		const proxy = input.proxy === undefined ? savedProxy : restoreProxyPassword(normalizeProxyUrl(input.proxy, HTTP_PROXY_SCHEMES), savedProxy);
		if (!input.keys) return { proxy };
		const saved = new Map(this.keys.rows(id).map((r) => [r.id, r]));
		const primaryNow = sameOrigin ? (await this.keys.slots(id, origin)).find((s) => s.id === PRIMARY_KEY_ID) : undefined;
		const seen = new Set<string>();
		const rows: { id: string; maxConcurrent?: number; label?: string; key?: string; proxy?: string; origin?: string }[] = [];
		let primaryKey: string | undefined;
		let keepPrimary = false;
		for (const [i, k] of input.keys.entries()) {
			const label = k.label?.trim() || undefined;
			const secret = k.key?.trim() || undefined;
			if (k.id && seen.has(k.id)) throw badRequest(`key ${i + 1}: the same key is listed twice`);
			// The base URL moved to another host: saved keys stay behind (they must never reach the new one), typed ones go along.
			if (k.id && !sameOrigin && !secret) continue;
			const before = k.id && sameOrigin ? saved.get(k.id) : undefined;
			if (k.id && k.id !== PRIMARY_KEY_ID && !(before && sameOrigin && before.origin === origin && before.key)) throw badRequest(`key ${i + 1}: this saved key no longer exists (reload the connection)`);
			if (k.id === PRIMARY_KEY_ID && !primaryNow && !secret) throw badRequest(`key ${i + 1}: this saved key no longer exists (reload the connection)`);
			if (!k.id && !secret) throw badRequest(`key ${i + 1}: enter the API key`);
			let keyProxy: string | undefined;
			try { keyProxy = restoreProxyPassword(normalizeProxyUrl(k.proxy, HTTP_PROXY_SCHEMES), before?.proxy); }
			catch (e) { throw badRequest(`key ${i + 1}: ${e instanceof Error ? e.message : String(e)}`); }
			const rid = k.id ?? `k${randomUUID().replaceAll("-", "").slice(0, 12)}`;
			seen.add(rid);
			const limit = k.maxConcurrent === undefined ? before?.maxConcurrent : k.maxConcurrent;
			const meta = { id: rid, ...(limit ? { maxConcurrent: limit } : {}), ...(label ? { label } : {}), ...(keyProxy ? { proxy: keyProxy } : {}) };
			if (rid === PRIMARY_KEY_ID) {
				keepPrimary = true;
				if (secret) primaryKey = secret;
				rows.push(meta);
			} else {
				rows.push({ ...meta, key: secret ?? before!.key!, origin });
			}
		}
		return { proxy, rows, primaryKey, dropPrimary: !keepPrimary };
	}

	private knownProviderOrigin(id: string): string | null {
		const custom = this.get(id);
		if (custom) return httpOriginOf(custom.baseUrl);
		const model = this.registry.models.getModels(id)[0];
		return httpOriginOf(model?.baseUrl);
	}

	private async validateModels(input: Static<typeof CustomProviderBody>, url: URL) {
		if (input.models.some((m) => m.maxTokens > m.contextWindow)) throw badRequest("maxTokens must not exceed contextWindow");
		if (!input.name.trim()) throw badRequest("name must not be blank");
		if ([input, ...input.models].some((m) => m.icon?.startsWith("img:") && !this.images.has(m.icon))) throw badRequest("icon image not found: upload it first");
		for (const m of input.models) {
			if (m.imageApi && !m.imageGeneration) throw badRequest(`${m.id.trim()}: only an image model can have an image API`);
			const router = isOpenRouterChat({ baseUrl: url.toString(), api: input.api });
			if (m.serviceTiers?.length && (m.imageGeneration || router || !PROXY_TIER_APIS.includes(input.api))) {
				throw badRequest(`${m.id.trim()}: listed speeds need an OpenAI-format chat model on a connection that is not OpenRouter`);
			}
			if (m.defaultServiceTier) {
				if (m.imageGeneration) throw badRequest("a default service tier requires a chat model");
				const match = router || !PROXY_TIER_APIS.includes(input.api) || m.serviceTiers ? undefined : catalogFor(this.catalog, m);
				if (router) await checkAdvertisedTier(this.registry.serviceTiers, m.id.trim(), m.defaultServiceTier);
				else if (m.serviceTiers?.length) {
					if (m.defaultServiceTier !== "default" && !m.serviceTiers.includes(m.defaultServiceTier)) throw badRequest(`${m.id.trim()}: the default service tier must be standard or one of the listed speeds`);
				} else if (match) await checkAdvertisedTier(this.registry.serviceTiers, match.id, m.defaultServiceTier);
				else throw badRequest("a default service tier requires an OpenRouter chat model, an OpenRouter match or listed speeds");
			}
			if (m.compaction) {
				if (m.imageGeneration) throw badRequest(`${m.id.trim()}: an image model has no compaction settings`);
				if (m.compaction.model && isAcpProvider(m.compaction.model.provider)) throw badRequest(`${m.id.trim()}: an agent CLI profile cannot be the compaction model`);
			}
			if (!m.defaultThinkingLevel) continue;
			if (!m.reasoning || m.imageGeneration) throw badRequest(`${m.id.trim()}: only a reasoning model can have a default thinking level`);
			const levels = getSupportedThinkingLevels({ reasoning: true, thinkingLevelMap: thinkingMapFor(this.catalog, input.api, m) } as Model<any>);
			if (!levels.includes(m.defaultThinkingLevel)) throw badRequest(`${m.id.trim()}: the default thinking level must be one of ${levels.map(thinkingLabel).join(", ")}`);
		}
	}

	/** Agent and revisioned form edits must not strand a helper model. Legacy full replacements keep their recovery semantics. */
	private checkModelRemoval(before: CustomProvider, next: CustomProvider) {
		const kept = new Set(next.models.map(m => m.id));
		const removed = new Set(before.models.map(m => m.id).filter(id => !kept.has(id)));
		if (!removed.size) return;
		// A dormant endpoint default would silently reactivate if a later import restored the ID.
		if (this.savedEndpointDefaults(true).some(s => s.provider === before.id && removed.has(s.model))) {
			throw conflict("model is an endpoint default; change or reset the endpoint setting first", { reason: "model_in_use", slot: "endpoint" });
		}
		const uses = (m?: { provider: string; model: string }) => m?.provider === before.id && removed.has(m.model);
		const role = Object.entries(this.namedRoles()).find(([, m]) => uses(m));
		if (role) throw conflict(`model is in use by role ${JSON.stringify(role[0])}; change that setting first`, { reason: "model_in_use", slot: "role", role: role[0] });
		const allowlist = this.delegatePolicy().models;
		if ([...removed].some(id => allowlist.includes(`${before.id}/${id}`))) throw conflict("model is in the delegate allowlist; update the allowlist first", { reason: "model_in_use", slot: "delegate" });
		if (this.list().some(p => (p.id === before.id ? next : p).models.some(m => uses(m.compaction?.model)))) {
			throw conflict("model is in use by a model-specific compaction setting; change that setting first", { reason: "model_in_use", slot: "compaction" });
		}
		const slot = this.usedBy().find(uses);
		if (slot) throw conflict(`model is in use by ${slot.role}; change that setting first`, { reason: "model_in_use", slot: slot.role });
	}

	/** A model edit must never enter save's credential, proxy or login lifecycle. */
	async editModel(before: CustomProvider, change: { add: Static<typeof ModelAdd> } | { model: string; patch: Static<typeof ModelMetadataPatch> } | { model: string; delete: true }, check: () => void) {
		const { id } = before;
		const models = [...before.models];
		if ("add" in change) {
			if (models.length >= MAX_MODELS) throw badRequest("model limit reached");
			models.push(await this.validateEdit(before, change.add));
		} else {
			const index = models.findIndex(m => m.id === change.model);
			if (index < 0) throw notFound("custom model");
			if ("delete" in change) models.splice(index, 1);
			else {
				const current = models[index]!;
				const requested = { ...current };
				for (const [key, value] of Object.entries(change.patch)) {
					if (value === null && key !== "catalogId") Reflect.deleteProperty(requested, key);
					else Object.assign(requested, { [key]: value });
				}
				if (requested.id !== current.id) delete requested.fromUpstream;
				models[index] = await this.validateEdit(before, requested);
			}
		}
		if (new Set(models.map(m => m.id)).size !== models.length) throw badRequest("model ids must be unique");
		const next = { ...before, models };
		const runtime = this.buildProvider(next);
		check();
		if (this.saving.has(id)) throw conflict("connection is being saved; inspect again");
		this.checkDefault(next);
		this.checkModelRemoval(before, next);
		const gone = new Set(models.filter(m => m.fromUpstream && this.isUnavailable(id, m.id)).map(m => m.id));
		this.db.transaction(() => {
			this.db.query("UPDATE custom_providers SET data = $data WHERE id = $id").run({ id, data: JSON.stringify(next) });
			this.writeMissing(id, gone);
		})();
		this.rememberMissing(id, gone);
		this.registry.models.setProvider(runtime);
		this.publishedRefresh.set(id, ++this.nextRefresh);
		this.keys.capacity.wake(id);
	}

	private checkDefault(next: CustomProvider) {
		const defaults = this.effectiveDefaults();
		if (defaults?.provider !== next.id) return;
		const model = next.models.find(m => m.id === defaults.model);
		if (!model || model.disabled || model.imageGeneration) throw conflict("cannot remove or disable the default model; change defaults first");
	}

	private async validateEdit(before: CustomProvider, requested: CustomProvider["models"][number]) {
		const edited = before.api === "anthropic-messages" ? normalizeMessagesModel(requested) : requested;
		// Native levels have a canonical order. Reordering is fine, silently changing the approved set is not.
		if (edited.reasoning !== requested.reasoning || edited.defaultThinkingLevel !== requested.defaultThinkingLevel
			|| (requested.thinkingLevels !== undefined && (edited.thinkingLevels?.length !== requested.thinkingLevels.length
				|| edited.thinkingLevels?.some(level => !requested.thinkingLevels?.includes(level))))) {
			throw badRequest("unsupported native reasoning settings");
		}
		await this.validateModels({ ...before, models: [edited] }, new URL(before.baseUrl));
		return edited;
	}

	private saving = new Set<string>();

	async save(id: string, input: Static<typeof CustomProviderBody>, createOnly = false, missingModels?: string[], modelRevision?: string) {
		// Guard the check through the async validation and credential write, not just the final upsert.
		if (this.saving.has(id)) throw conflict("this connection is already being saved; try again");
		if (createOnly && this.get(id)) throw conflict("connection ID already exists; choose another ID or edit the existing connection");
		this.saving.add(id);
		try { return await this.saveProvider(id, input, createOnly, missingModels, modelRevision); }
		finally { this.saving.delete(id); }
	}

	private async saveProvider(id: string, input: Static<typeof CustomProviderBody>, createOnly: boolean, missingModels?: string[], modelRevision?: string) {
		if (!/^[a-z][a-z0-9_-]{0,63}$/.test(id) || RESERVED_CREDENTIAL_IDS.has(id) || isAcpProvider(id)) {
			throw badRequest("provider id must be lowercase letters, digits, _ or - (start with a letter, max 64, not reserved)");
		}
		let url: URL;
		try { url = new URL(input.baseUrl); } catch { throw badRequest("baseUrl must be a valid HTTP(S) URL"); }
		if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
			throw badRequest("baseUrl must be HTTP(S) without embedded credentials, query or fragment");
		}
		const ids = input.models.map((m) => m.id.trim());
		if (ids.some((m) => !m) || new Set(ids).size !== ids.length) throw badRequest("model ids must be nonempty and unique");
		await this.validateModels(input, url);
		const { keys: _keys, proxy: _proxy, ...fields } = input;
		const p: CustomProvider = { ...fields, id, name: input.name.trim(), baseUrl: url.toString().replace(/\/$/, ""), models: input.models.map(({ compaction, ...m }) => {
			const own = m.imageGeneration ? undefined : cleanModelCompaction(compaction);
			const model = { ...m, id: m.id.trim(), ...(own ? { compaction: own } : {}) };
			return input.api === "anthropic-messages" ? normalizeMessagesModel(model) : model;
		}) };
		const checkDraft = () => {
			if (modelRevision !== undefined) {
				const snapshot = this.get(id);
				if (!snapshot || this.modelRevision(snapshot) !== modelRevision) {
					throw conflict("connection changed; reopen it before saving", { reason: "models_changed" });
				}
				this.checkModelRemoval(snapshot, p);
			}
			this.checkDefault(p);
		};
		checkDraft();
		const previousOrigin = this.knownProviderOrigin(id);
		const plan = await this.planKeys(id, url.origin, previousOrigin === url.origin, input);
		const runtime = this.buildProvider(p); // build before writing so invalid configs never persist
		await this.ensureCustomPin(id, previousOrigin);
		const previous = this.get(id);
		if (p.keyRoundRobin === undefined && previous?.keyRoundRobin) p.keyRoundRobin = true;
		// Explicit discovery in an unsaved form is a preview: apply its availability only on Save.
		const sameListing = previous?.baseUrl === p.baseUrl && previous.api === p.api;
		const missing = missingModels ? new Set(missingModels) : sameListing ? this.missing.get(id) : undefined;
		const gone = new Set(p.models.filter(m => m.fromUpstream && missing?.has(m.id)).map(m => m.id));
		const previousKeys = this.keys.rows(id);
		await this.credentials.commitProvider(id, (current) => {
			checkDraft();
			// A newly entered ID must not overwrite a built-in provider's saved login either.
			if (createOnly && (current || this.get(id))) throw conflict("connection ID already in use");
			this.db.query("INSERT INTO custom_providers (id, data) VALUES ($id, $data) ON CONFLICT(id) DO UPDATE SET data = $data")
				.run({ id, data: JSON.stringify(p) });
			this.writeMissing(id, gone);
			this.keys.setProxy(id, plan.proxy);
			if (plan.rows) this.keys.writeRows(id, plan.rows);
			else this.keys.dropOtherOrigins(id, url.origin, previousOrigin !== url.origin);
			if (plan.primaryKey) return { key: plan.primaryKey, origin: url.origin };
			// A saved credential must never follow the connection to another origin.
			if (current?.type === "oauth" || (current?.type === "api_key" && (plan.dropPrimary ||
				(previousOrigin !== url.origin && (current as { origin?: string }).origin !== url.origin)))) return null;
			return undefined;
		});
		// In-memory state and queued requests only see committed changes.
		if (previousOrigin !== url.origin) this.keys.cooldowns.clear(id);
		else if (plan.rows) {
			const saved = new Map(plan.rows.map(r => [r.id, r]));
			for (const k of previousKeys) {
				const row = saved.get(k.id);
				if (!row || row.key !== k.key) this.keys.cooldowns.clear(id, k.id);
			}
			if (plan.primaryKey || plan.dropPrimary) this.keys.cooldowns.clear(id, PRIMARY_KEY_ID);
		}
		this.keys.capacity.wake(id);
		this.registry.models.setProvider(runtime);
		this.publishedRefresh.set(id, ++this.nextRefresh);
		this.pruneIcons();
		this.rememberMissing(id, gone);
		return this.describe(p);
	}

	/** Ask the upstream for its own model list (GET {baseUrl}/models), using the connection's stored key only when its origin matches. */
	async discover(input: Static<typeof DiscoverBody>): Promise<Static<typeof DiscoverResult>> {
		if (input.providerId && RESERVED_CREDENTIAL_IDS.has(input.providerId)) throw badRequest("reserved provider id");
		const targetOrigin = httpOriginOf(input.baseUrl);
		const storedOrigin = input.providerId ? this.knownProviderOrigin(input.providerId) : null;
		const canReuseStoredKey = Boolean(input.providerId && !input.apiKey?.trim() && targetOrigin && storedOrigin && targetOrigin === storedOrigin);
		if (canReuseStoredKey) await this.ensureCustomPin(input.providerId!, storedOrigin);
		const slot = canReuseStoredKey ? await this.keys.first(input.providerId!, targetOrigin) : undefined;
		const apiKey = input.apiKey?.trim() || slot?.key;
		// Saved proxies (and their passwords) only for the same connection at the same address: a mask typed for another
		// host never restores a password, and a connection moving elsewhere does not take its old proxy along unasked.
		const sameConnection = Boolean(input.providerId && this.get(input.providerId) && targetOrigin && targetOrigin === storedOrigin);
		const savedProxy = sameConnection ? this.keys.proxy(input.providerId!) : undefined;
		const connectionProxy = input.proxy === undefined ? savedProxy : restoreProxyPassword(normalizeProxyUrl(input.proxy, HTTP_PROXY_SCHEMES), savedProxy);
		// A typed key goes out exactly as its row will once saved: the row's own proxy first, else the connection's.
		// A stored key leaves through its own proxy, else the connection's.
		const typedRowProxy = input.apiKey?.trim() && input.keyProxy !== undefined ? restoreProxyPassword(normalizeProxyUrl(input.keyProxy, HTTP_PROXY_SCHEMES), undefined) : undefined; // an unsaved row has no saved password: a mask is refused
		const proxy = input.apiKey?.trim() ? (typedRowProxy ?? connectionProxy) : (slot?.ownProxy ?? connectionProxy);
		// Check existing IDs beyond the discovery cap, as on the saved connection’s Refresh action.
		const saved = input.providerId ? this.get(input.providerId)?.models : undefined;
		return { models: await fetchUpstreamModels(input.baseUrl, input.api, apiKey, proxy, saved && new Set(saved.map(m => m.id))) };
	}

	/**
	 * The public IP a connection's requests leave from: through `proxy` when one is typed (the mask keeps the saved
	 * password), else through the key's own proxy or the connection's. No proxy = the server's own address.
	 */
	async proxyCheck(id: string, body: Static<typeof ProxyCheckBody>): Promise<Static<typeof ProxyCheckResult>> {
		if (!this.get(id)) throw notFound("custom provider");
		const connection = this.keys.proxy(id);
		let saved = connection;
		if (body.keyId) {
			const row = this.keys.rows(id).find((r) => r.id === body.keyId);
			if (!row && body.keyId !== PRIMARY_KEY_ID) throw notFound("key");
			saved = row?.proxy ?? (body.proxy === undefined ? connection : undefined);
		}
		const url = body.proxy === undefined ? saved : restoreProxyPassword(normalizeProxyUrl(body.proxy, HTTP_PROXY_SCHEMES), saved ?? connection);
		return { ...(await checkProxy(url)), proxied: Boolean(url) };
	}

	/* ---------- keeping the model lists current ---------- */

	/** Models last known to be missing upstream. Preserve that knowledge until a successful refresh. */
	private missing = new Map<string, Set<string>>();
	private publishedRefresh = new Map<string, number>();
	private nextRefresh = 0;
	isUnavailable(providerId: string, modelId: string): boolean { return this.missing.get(providerId)?.has(modelId) ?? false; }

	private writeMissing(provider: string, models: Set<string>): void {
		const key = `upstream_missing:${provider}`;
		if (models.size) {
			this.db.query("INSERT INTO settings (key, data) VALUES ($key, $data) ON CONFLICT(key) DO UPDATE SET data = $data")
				.run({ key, data: JSON.stringify([...models]) });
		} else {
			this.db.query("DELETE FROM settings WHERE key = ?").run(key);
		}
	}

	private setMissing(provider: string, models: Set<string>): void {
		this.writeMissing(provider, models);
		this.rememberMissing(provider, models);
	}

	private rememberMissing(provider: string, models: Set<string>) {
		if (models.size) this.missing.set(provider, models);
		else this.missing.delete(provider);
	}

	/**
	 * Sync one connection with its upstream: models it lists that we do not have are added, typed-in models it lists become
	 * `fromUpstream`, and `fromUpstream` models it no longer lists are flagged unavailable (kept, since sessions and defaults may
	 * use them). Typed-in models it does not list are left alone: an upstream's list may be incomplete.
	 * Only an explicit refresh may import models. A failed listing leaves the saved list untouched.
	 */
	async refresh(id: string, check?: () => void): Promise<boolean> {
		const p = this.get(id);
		if (!p) throw notFound("custom provider");
		const revision = ++this.nextRefresh;
		const slot = await this.keys.first(id, httpOriginOf(p.baseUrl));
		const apiKey = slot?.key;
		if (p.authRequired && !apiKey) throw badRequest("This connection needs an API key before its model list can be read.");
		check?.();
		const listed = await fetchUpstreamModels(p.baseUrl, p.api, apiKey, this.keys.proxyFor(id, slot), new Set(p.models.map(m => m.id)));
		check?.();
		if (!this.open || revision < (this.publishedRefresh.get(id) ?? 0)) return false;
		const current = this.get(id);
		if (!current) return false;
		const ids = new Set(listed.map((m) => m.id));
		const have = new Set(current.models.map((m) => m.id));
		const gone = new Set(current.models.filter((m) => m.fromUpstream && !ids.has(m.id)).map((m) => m.id));
		const before = this.missing.get(id);
		const changed = gone.size !== (before?.size ?? 0) || [...gone].some((m) => !before?.has(m));
		// A model typed in by hand that the upstream does list is one of its own from now on, so it is flagged if it ever disappears.
		const adopted = current.models.some((m) => !m.fromUpstream && ids.has(m.id));
		const room = Math.max(0, MAX_MODELS - current.models.length);
		const added = listed.filter((m) => !have.has(m.id)).slice(0, room).map((m) => upstreamModel(this.catalog, current.api, m));
		if (added.length || adopted) {
			const models = current.models.map((m) => (!m.fromUpstream && ids.has(m.id) ? { ...m, fromUpstream: true } : m));
			const next: CustomProvider = { ...current, models: [...models, ...added] };
			const runtime = this.buildProvider(next);
			this.db.transaction(() => {
				this.db.query("UPDATE custom_providers SET data = $data WHERE id = $id").run({ id, data: JSON.stringify(next) });
				if (changed) this.writeMissing(id, gone);
			})();
			if (changed) this.rememberMissing(id, gone);
			this.registry.models.setProvider(runtime);
		} else if (changed) this.setMissing(id, gone);
		this.publishedRefresh.set(id, revision);
		return changed || added.length > 0 || adopted;
	}

	/** Re-read one connection's model list now (the refresh button). */
	async refreshNow(id: string) {
		await this.refresh(id);
		const p = this.get(id);
		if (!p) throw notFound("custom provider");
		return this.describe(p);
	}

	async delete(id: string) {
		if (!this.get(id)) throw notFound("custom provider");
		const usedBy = this.usedBy();
		if (usedBy.length) {
			// A structured list, so the client can say it in its own language instead of this English message.
			throw conflict("this provider is still in use; change those settings first", { code: "provider_in_use", inUse: usedBy });
		}
		if (this.effectiveDefaults()?.provider === id) throw conflict("change the default model before deleting its provider");
		if (this.db.query("SELECT id FROM sessions WHERE provider = $id LIMIT 1").get({ id })) throw conflict("provider is referenced by a session; change or delete those sessions first");
		await this.credentials.deleteWithCleanup(id, () => {
			// Recheck after waiting for any credential mutation; no concurrent default/session can slip in.
			if (this.effectiveDefaults()?.provider === id || this.db.query("SELECT id FROM sessions WHERE provider = $id LIMIT 1").get({ id })) {
				throw conflict("provider became referenced by defaults or a session");
			} else if (this.usedBy().length) {
				throw conflict("provider became referenced by a settings model", { code: "provider_in_use", inUse: this.usedBy() });
			}
			this.db.query("DELETE FROM custom_providers WHERE id = $id").run({ id });
			this.keys.deleteAll(id);
		});
		this.pruneIcons();
		this.setMissing(id, new Set());
		this.publishedRefresh.delete(id);
		this.registry.models.deleteProvider(id);
		const builtin = builtinProvider(id); // a custom endpoint may have shadowed a built-in provider: bring it back
		if (builtin) this.registry.models.setProvider(builtin);
	}

	async setDefaults(selection: DefaultModelSelection | null) {
		if (selection && !selectableModel(this.registry, selection, this.defaults())) throw badRequest("unknown provider/model or unavailable upstream");
		if (selection && this.registry.isModelHidden?.(selection.provider, selection.model)) throw badRequest("model is hidden from new selections");
		if (selection && this.registry.isImageModel?.(selection.provider, selection.model)) throw badRequest("an image model cannot be the chat default; set it as the image model instead");
		if (selection?.serviceTier) await checkServiceTier(this.registry, selection.provider, selection.model, selection.serviceTier);
		if (selection) this.db.query("INSERT INTO settings (key, data) VALUES ('default_model', $data) ON CONFLICT(key) DO UPDATE SET data = $data").run({ data: JSON.stringify(selection) });
		else this.db.query("DELETE FROM settings WHERE key = 'default_model'").run();
		return { defaults: this.defaults(), effectiveDefaults: this.effectiveDefaults() };
	}

	async test(selection: ModelSelection) {
		const model = this.registry.models.getModel(selection.provider, selection.model);
		if (!model) throw notFound("model");
		const start = Date.now();
		if (!(await this.registry.models.checkAuth(selection.provider))) return { ok: false, durationMs: Date.now() - start, error: "API key is not configured" };
		// Model inference, NOT just a health check. A small request may incur upstream charges.
		const image = this.registry.isImageModel?.(model.provider, model.id);
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const timeout = new Promise<never>((_, reject) => {
				timer = setTimeout(() => { controller.abort(); reject(new Error("timeout")); }, image ? IMAGE_TIMEOUT_MS : 30_000);
			});
			if (image) {
				const result = await Promise.race([requestImages(this.registry, model, "Draw one blue dot on white.", [], controller.signal), timeout]);
				const ok = result.output.some((c) => c.type === "image" && sniffImage(Buffer.from(c.data, "base64")));
				return { ok, durationMs: Date.now() - start, ...(ok ? {} : { error: "Invalid image response. Check the image API setting." }) };
			}
			const result = await Promise.race([
				this.registry.models.completeSimple(model, { messages: [{ role: "user", content: "Reply with OK.", timestamp: Date.now() }] }, { signal: controller.signal, maxTokens: Math.min(32, model.maxTokens), ...reasoningOption("off", model) }),
				timeout,
			]);
			if (result.stopReason === "error" || result.stopReason === "aborted") {
				// Do not reflect upstream errors: they may contain auth headers or submitted secrets.
				return { ok: false, durationMs: Date.now() - start, error: "Model request failed. Check URL, API format, key and model ID." };
			}
			return { ok: true, durationMs: Date.now() - start, text: result.content.filter((c) => c.type === "text").map((c) => c.text).join("").slice(0, 500) };
		} catch {
			return { ok: false, durationMs: Date.now() - start, error: controller.signal.aborted ? `Connection test timed out (${image ? IMAGE_TIMEOUT_MS / 1000 : 30}s)` : image ? "Image test failed. Check the image API and provider settings." : "Connection test failed. Check provider settings." };
		} finally {
			clearTimeout(timer);
			controller.abort();
		}
	}

	private buildProvider(p: CustomProvider) {
		const models: (Model<CustomProvider["api"]> & { defaultThinkingLevel?: ThinkingLevel; imageApi?: ImageApi; serviceTiers?: string[]; tierCatalogId?: string; streamReasoning?: true; maxConcurrent?: number; providerMaxConcurrent?: number; compaction?: ModelCompaction })[] = p.models.filter((m) => !m.disabled).map((m) => ({
			id: m.id, name: m.name ?? m.id, api: p.api, provider: p.id, baseUrl: p.baseUrl,
			// pi only auto-detects Anthropic cache breakpoints for a provider literally named "openrouter".
			...(p.api === "openai-completions" && isOpenRouterChat(p) && m.id.startsWith("anthropic/") && !m.imageGeneration
				? { compat: { cacheControlFormat: "anthropic" as const } } : {}),
			// read by the concurrency gate (concurrency-gate.ts) on every call, so a changed limit applies to the next waiter
			...(p.maxConcurrent ? { providerMaxConcurrent: p.maxConcurrent } : {}),
			...(m.maxConcurrent ? { maxConcurrent: m.maxConcurrent } : {}),
			// read by CompactionSettings.forModel / resolveModel (compaction.ts): this model's own compaction settings
			...(m.compaction && !m.imageGeneration ? { compaction: m.compaction } : {}),
			// read by showsReasoning (models.ts): the owner's own connection, so it may ask a proxy to stream its thinking
			streamReasoning: true as const,
			...(m.defaultServiceTier ? { defaultServiceTier: m.defaultServiceTier } : {}),
			// read by ownTiers / tierCatalogId (models.ts), which ignore them unless the transport is an OpenAI-format proxy:
			// the owner's own speeds (empty = none), else the OpenRouter model it is matched to
			...(m.imageGeneration ? {} : m.serviceTiers ? { serviceTiers: m.serviceTiers } : catalogFor(this.catalog, m) ? { tierCatalogId: catalogFor(this.catalog, m)!.id } : {}),
			...(m.imageApi ? { imageApi: m.imageApi } : {}),
			reasoning: m.imageGeneration ? false : m.reasoning, input: m.vision ? ["text", "image"] : ["text"],
			// Custom providers do not automatically inherit the built-in Messages adapter flags.
			...(!m.imageGeneration && p.api === "anthropic-messages" ? { compat: managedClaude(p.api, m.id)?.compat } : {}),
			...(m.reasoning && !m.imageGeneration ? { thinkingLevelMap: thinkingMapFor(this.catalog, p.api, m) } : {}),
			// pi-ai has no slot for "where a new chat starts", so the owner's choice travels on the model object (see modelDefaultLevel).
			...(m.reasoning && !m.imageGeneration && m.defaultThinkingLevel ? { defaultThinkingLevel: m.defaultThinkingLevel } : {}),
			contextWindow: m.contextWindow, maxTokens: m.maxTokens,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		}));
		const origin = httpOriginOf(p.baseUrl);
		const keySource = {
			scope: p.id,
			slots: () => this.keys.slots(p.id, origin),
			proxyFor: (slot: Parameters<ConnectionKeys["proxyFor"]>[1]) => this.keys.proxyFor(p.id, slot),
			cooldowns: this.keys.cooldowns,
			capacity: this.keys.capacity,
			roundRobin: () => !!this.get(p.id)?.keyRoundRobin,
			// The model's own address, not this closure's: a model object (or this provider) kept from before a base URL
			// change must never carry the connection's current keys or proxy to its old host, nor its old ones to the new.
			allows: (m: { baseUrl: string }) => {
				const current = httpOriginOf(this.get(p.id)?.baseUrl);
				return !!current && current === origin && httpOriginOf(m.baseUrl) === current;
			},
			onCooldown: (slot: { id: string; label?: string }, kind: string, ms: number) => console.warn(`[keys] ${p.id}: key ${slot.label ?? slot.id} paused for ${Math.round(ms / 1000)}s (${kind})`),
		};
		const primary = withKeyFailover(implementations[p.api](), keySource);
		// A mixed CLIProxyAPI connection keeps Chat Completions for normal calls. Only a marked
		// Astra request selects Responses, through the same origin guard, proxy and key rotation.
		const api = usesResponsesForMedia({ provider: p.id, api: p.api, baseUrl: p.baseUrl })
			? { [p.api]: primary, "openai-responses": withKeyFailover(openAIResponsesApi(), keySource) } : primary;
		return createProvider({
			id: p.id, name: p.name, baseUrl: p.baseUrl, models, api,
			// pipaya’s existing `openrouter-images` setting denotes chat/completions, renamed by pi 1.10.
			images: { "openrouter-images": withKeyImages(openrouterChatImagesApi(), keySource), "openai-images": withKeyImages(openAIImages, keySource) },
			auth: { apiKey: {
				name: `${p.name} API key`,
				resolve: async ({ credential }) => {
					const runtimeOrigin = httpOriginOf(p.baseUrl);
					let pinned = credential as (typeof credential & { origin?: string }) | undefined;
					if (pinned && !pinned.origin) {
						const savedOrigin = httpOriginOf(this.get(p.id)?.baseUrl);
						if (savedOrigin && savedOrigin === runtimeOrigin) {
							pinned = (await this.ensureCustomPin(p.id, savedOrigin)) as typeof pinned;
						}
					}
					// Any of the connection's keys makes it usable; which one a request runs on is picked by withKeyFailover.
					const usableKey = (pinned?.key && pinned.origin && runtimeOrigin && pinned.origin === runtimeOrigin ? pinned.key : undefined)
						?? (await this.keys.slots(p.id, runtimeOrigin))[0]?.key;
					if (p.authRequired && !usableKey) return undefined;
					// OpenAI SDK needs a nonempty apiKey even on keyless local endpoints.
					return { auth: { apiKey: usableKey ?? "keyless-local" } };
				},
			} },
		});
	}
}
