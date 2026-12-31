import { createAssistantMessageEventStream, isContextOverflow, isRetryableAssistantError, retryDelayMs, type AssistantMessage, type AssistantMessageEventStream, type AssistantMessageEvent, type Context } from "@earendil-works/pi-ai";
import { isIP } from "node:net";
import { isPrivateHost, type NetworkWait } from "./internet-check.ts";
import { classifyRefusal } from "./refusal.ts";

type Stream<A extends unknown[]> = (...args: A) => AssistantMessageEventStream | Promise<AssistantMessageEventStream>;

export type RetryModel = Pick<AssistantMessage, "provider" | "model">;

export interface UpstreamRetryOptions {
	/** Retries after the first attempt (0 = off). */
	maxRetries: number;
	/** Cap on consecutive zero-output retries on the same model/context (defaults to `maxRetries`). */
	maxZeroOutputRetries?: number;
	/** Cap on proxy/gateway warm-up retries such as CLIProxyAPI's startup "unknown provider for model" 400 (defaults to `maxRetries`). */
	maxWarmupRetries?: number;
	/** Wait before the first retry; doubles each time (capped at maxDelayMs). */
	baseDelayMs: number;
	maxDelayMs: number;
	sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
	/** Yield the failure to the session so it can rebuild the request on a newly selected model. */
	shouldSwitch?: (source: RetryModel) => boolean;
	/** `offline`: this machine has no internet connection; `delayMs` is the pause before it looks again. */
	onRetry?: (attempt: number, maxRetries: number, delayMs: number, errorMessage: string, source?: RetryModel, offline?: boolean) => void;
	/** Wait for the internet connection when the retries ran out because this machine is offline (`withUpstreamRetry` only; unset = fail). */
	network?: NetworkWait;
	/** Called once per error that is neither known transient nor known permanent (it gets a single retry). */
	onUnknown?: (errorMessage: string) => void;
}

/**
 * 2s, 4s, 8s, 16s, 30s, 30s: about 90 seconds of patience for a gateway that drops for a moment (502/503/504, reset, timeout).
 * Zero-output failures are capped at 2 retries (2s, 4s) because deterministic empty generations waste ~10-18s per attempt.
 * Proxy warm-up errors (e.g. CLIProxyAPI returning 400 "unknown provider for model" right after restart) are capped at 4 retries (~30s)
 * so restarts recover seamlessly while genuinely misconfigured models still fail fast.
 */
export const DEFAULT_UPSTREAM_RETRY: UpstreamRetryOptions = { maxRetries: 6, maxZeroOutputRetries: 2, maxWarmupRetries: 4, baseDelayMs: 2000, maxDelayMs: 30_000 };

/**
 * A stream that broke after part of the reply had already been sent (a proxy or gateway closed the socket mid-answer).
 * The partial reply cannot be resumed, so the whole request is repeated: fewer tries than DEFAULT_UPSTREAM_RETRY
 * (2s, 4s, 8s) because the user is already waiting on an answer that disappeared.
 */
export const STREAM_RETRY: UpstreamRetryOptions = { maxRetries: 3, maxZeroOutputRetries: 2, maxWarmupRetries: 3, baseDelayMs: 2000, maxDelayMs: 10_000 };

/** 1s, 2s, 4s: short backoff for one-shot completions (/compact, /llm/complete, session titles). */
export const COMPLETION_RETRY: UpstreamRetryOptions = { maxRetries: 3, maxZeroOutputRetries: 2, maxWarmupRetries: 3, baseDelayMs: 1000, maxDelayMs: 8000 };

/**
 * A short, safe reason for the "retrying" notice: one line, at most 200 characters, with URL queries/credentials,
 * bearer tokens, API keys and header-like `name: value` secrets removed. Empty when there is nothing to say.
 */
export function retryReason(message: string | undefined): string {
	let s = (message ?? "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim(); // gateways answer with HTML pages
	s = s.replace(/(https?:\/\/)[^\s/@]*@/gi, "$1"); // user:pass@host
	s = s.replace(/(https?:\/\/[^\s?#"')]*)[?#][^\s"')]*/gi, "$1"); // query and fragment
	s = s.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 ***");
	s = s.replace(/\b(authorization|api[-_]?key|x-api-key|token|secret|password|cookie)\b\s*["']?\s*[:=]\s*["']?[^\s,;"'}]+/gi, "$1: ***");
	s = s.replace(/\b(sk|pk|rk|key|ghp|gho|xox[a-z])[-_][A-Za-z0-9_-]{12,}/g, "***");
	return s.length > 200 ? `${s.slice(0, 199)}…` : s;
}

/**
 * Failures that repeating the same request cannot fix: client-side HTTP statuses, bad credentials, quota and billing,
 * policy refusals, unknown models. Checked before anything else, so "quota exceeded … 500" is still not retried.
 */
const PERMANENT_ERROR = new RegExp(
	[
		"(?<![a-z0-9.:])(?:400|401|402|403|404|405|409|410|413|415|422)(?![a-z0-9])",
		"invalid.?(?:api.?key|request|x-api-key|token|model|argument|parameter)",
		"invalid_request_error",
		"unauthori[sz]ed",
		"forbidden",
		"permission.?denied",
		"authentication",
		"(?<![a-z])not.?found", // not ENOTFOUND (DNS), which is transient
		"model .{0,60}(?:not (?:found|available|supported)|does not exist)",
		"does not exist",
		"insufficient_quota",
		"quota exceeded",
		"usage limit",
		"available balance",
		"out of budget",
		"session token budget reached",
		"billing",
		"credit balance",
		"refusal", // not "connection refused", which is transient
		"safeguard",
		"content.?policy",
		"flagged",
		"safety",
	].join("|"),
	"i",
);

/**
 * Raw socket and premature stream-close failures that pi-ai's retry list misses when a gateway passes them through
 * inside an SSE error event (where the SDK drops the HTTP 502 status), e.g. CLIProxyAPI's Go socket resets or
 * "upstream stream closed before any chunk carried finish_reason".
 */
const TRANSPORT_ERROR = /reset by peer|ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EPIPE|broken pipe|unexpected EOF|EHOSTUNREACH|ENETUNREACH|no route to host|network is unreachable|closed before (?:any chunk|finish_?reason|\[DONE\]|message_stop|first payload|start|response\.completed)/i;

/**
 * Proxy / provider zero-output terminations (e.g. CLIProxyAPI's 502 or SSE error for Gemini/Antigravity streams that
 * close with no visible output or finish with MALFORMED_FUNCTION_CALL / UNEXPECTED_TOOL_CALL / MALFORMED_RESPONSE).
 */
const ZERO_OUTPUT_ERROR = /zero output|(?:Gemini|upstream) (?:response|stream) (?:finished|closed) with (?:zero output|MALFORMED_FUNCTION_CALL|UNEXPECTED_TOOL_CALL|MALFORMED_RESPONSE)|finishReason (?:MALFORMED_FUNCTION_CALL|UNEXPECTED_TOOL_CALL|MALFORMED_RESPONSE)/i;

/**
 * Gateway/proxy startup warm-up error: right after a restart (e.g. CLIProxyAPI), the HTTP listener accepts
 * requests before auth/provider registries finish loading and responds with 400 invalid_request_error /
 * model_not_found ("unknown provider for model …"). Checked before PERMANENT_ERROR and capped by maxWarmupRetries
 * so genuinely misconfigured models still fail fast.
 */
const PROXY_WARMUP_ERROR = /\bunknown provider for model\b/i;

/**
 * The request body was too large for the provider or gateway (HTTP 413, Anthropic `request_too_large`, Gemini's payload
 * limit, OpenCode Go's decoded-body limit). Status prefixes are matched only at the start, like pi-ai's own check, so a
 * "413" quoted inside some other error body does not count.
 */
const PAYLOAD_TOO_LARGE_ERROR = /(?<![a-z0-9_])request_too_large(?![a-z0-9_])|^(?:[\w -]+ API error \(413\):|(?:HTTP\s*)?413(?!\s+tokens\b)(?:\s|:|$))|request entity too large|payload too large|request payload size exceeds the limit|decoded body exceeds \d+ bytes/i;

/** A provider refused the pictures themselves: too many, too large, or an explicit input image EOF. */
const IMAGE_LIMIT_ERROR = new RegExp(
	[
		"too many (?:total )?images",
		"input_image image_url could not parse image: unexpected (?:end of file|EOF)\\b",
		"(?:number of images|image count)\\b.{0,40}(?:exceed|limit|maximum|at most)",
		"maximum of \\d+ (?:images|image inputs)",
		"at most \\d+ images",
		"maximum (?:number|count) of images",
		"image dimensions exceed",
		"\\bimage\\b.{0,40}(?:exceeds?|too large|larger than).{0,30}(?:\\d+\\s*(?:MB|KB|bytes|pixels|px)|max(?:imum)?|limit|allowed size)",
	].join("|"),
	"i",
);

const RATE_LIMIT = /rate.?limit|too many requests|throttl/i;
/** The outer status says rate limit or gateway trouble: whatever the body quotes ("… 413 Payload Too Large"), it is not ours to fix. */
const OUTER_TRANSIENT = /^(?:[\w -]+ API error \()?(?:429|5\d\d)\b|\b(?:bad gateway|service unavailable|gateway time-?out)\b/i;

/**
 * True when a failed reply says the request was rejected for its size or its pictures (413 payload, or an explicit
 * image count/size or truncated input image 400), the cases that leaving old inline pictures out of the request can fix. Token overflows
 * ("prompt is too long") are not included: those go to compaction.
 */
export function isImageLimitError(message: { stopReason?: string; errorMessage?: string } | undefined): boolean {
	if (message?.stopReason !== "error" || !message.errorMessage) return false;
	const text = message.errorMessage;
	if (RATE_LIMIT.test(text) || OUTER_TRANSIENT.test(text)) return false;
	return PAYLOAD_TOO_LARGE_ERROR.test(text) || IMAGE_LIMIT_ERROR.test(text);
}

/**
 * The request body as a whole was too large (413 and the like), not a picture count: shrinking the transcript by
 * compaction can fix this one, a picture-count refusal it cannot.
 */
export function isPayloadTooLargeError(message: { stopReason?: string; errorMessage?: string } | undefined): boolean {
	if (message?.stopReason !== "error" || !message.errorMessage) return false;
	const text = message.errorMessage;
	return !RATE_LIMIT.test(text) && !OUTER_TRANSIENT.test(text) && PAYLOAD_TOO_LARGE_ERROR.test(text);
}

/** True when the failure is a transient empty/malformed upstream generation rather than a pure network drop or permanent error. */
export const isZeroOutputError = (message: string | undefined): boolean =>
	!!message && !PERMANENT_ERROR.test(message) && ZERO_OUTPUT_ERROR.test(message);

/** True when the failure matches a gateway/proxy startup warm-up response rather than a permanent 4xx. */
export const isProxyWarmupError = (message: string | undefined): boolean =>
	!!message && PROXY_WARMUP_ERROR.test(message);

/**
 * How a failed reply should be handled:
 * - `transient`: a gateway or provider hiccup (5xx, 429, reset, timeout, zero output, proxy warm-up …), retried with backoff.
 * - `permanent`: will fail the same way again (4xx, auth, quota, refusal, context overflow, abort), never retried.
 * - `unknown`: anything else, e.g. a new wording from a proxy; retried once and logged so it can be classified later.
 * A reply that did not end in an error is `permanent` (there is nothing to retry).
 * "Every API key is cooling down" is retried only while the first key is free within the time the retry policy would
 * wait in total (`retryBudgetMs`), so a 60 s rate-limit pause is waited out and a 10 or 30 minute cool-down is not.
 */
export type UpstreamErrorKind = "transient" | "permanent" | "unknown";

/** Total time a retry policy waits out: the sum of every backoff step it would take. */
export function retryBudgetMs(opts: Pick<UpstreamRetryOptions, "maxRetries" | "baseDelayMs" | "maxDelayMs">): number {
	let total = 0;
	for (let attempt = 1; attempt <= opts.maxRetries; attempt++) total += retryDelayMs({ baseDelayMs: opts.baseDelayMs, maxAgentDelayMs: opts.maxDelayMs }, attempt);
	return total;
}

/**
 * Extra field on the "every key is cooling down" error (`connection-keys.ts`): when (ms since the epoch) the first key is
 * free again. It tells a 60 s rate-limit pause, which the backoff outlasts, from a cool-down of 10 or 30 minutes.
 */
export const KEYS_FREE_AT = "keysFreeAt";
const keysFreeAt = (message: AssistantMessage): number | undefined => {
	const value = (message as unknown as Record<string, unknown>)[KEYS_FREE_AT];
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
};

/**
 * Sorts a failed reply. `budgetMs` is how long the caller would keep retrying in total (`retryBudgetMs` of its own
 * policy); it only decides the "every key is cooling down" error, whose text is a rate limit either way.
 */
export function classifyUpstreamError(message: AssistantMessage, budgetMs = retryBudgetMs(DEFAULT_UPSTREAM_RETRY)): UpstreamErrorKind {
	if (message.stopReason !== "error") return "permanent";
	const text = message.errorMessage ?? "";
	if (isContextOverflow(message) || isImageLimitError(message)) return "permanent";
	const freeAt = keysFreeAt(message);
	if (freeAt !== undefined && freeAt - Date.now() > budgetMs) return "permanent";
	if (PROXY_WARMUP_ERROR.test(text)) return "transient";
	if (PERMANENT_ERROR.test(text)) return "permanent";
	// Pi 1.11 can relax preferred strict tools on Messages. A Chat proxy forwarding the same
	// finish_reason cannot do that: keep its existing one-retry limit, not the full backoff.
	if (message.api === "openai-completions" && message.rawStopReason === "schema_enforcement_failed") return "unknown";
	if (isRetryableAssistantError(message) || TRANSPORT_ERROR.test(text) || ZERO_OUTPUT_ERROR.test(text)) return "transient";
	return "unknown";
}

/** The connection failed: what `classifyUpstreamError` and pi call a transport failure, without provider trouble such as 5xx or overload. */
const NETWORK_ERROR = new RegExp(
	[
		TRANSPORT_ERROR.source,
		"\\bEOF\\b",
		"unable to connect",
		"connection.?(?:error|refused|lost|closed|reset|timed)",
		"network.?error|network is down|ENETDOWN",
		"fetch failed|FailedToOpenSocket|terminated",
		"socket hang up|socket connection was closed|other side closed|reset before headers",
		"websocket.?(?:closed|error)",
		"getaddrinfo|ENOTFOUND|EAI_AGAIN|no such host|name resolution|resolve host|name or service not known|server misbehaving",
		"timed? ?out|timeout|deadline exceeded",
	].join("|"),
	"i",
);
/** A gateway's own way out failed, though it names no target. A bare "timeout" is left out: it may be a slow local model. */
const GATEWAY_NO_ROUTE = /no such host|ENOTFOUND|EAI_AGAIN|getaddrinfo|name resolution|network is (?:unreachable|down)|ENETUNREACH|ENETDOWN|no route to host|EHOSTUNREACH|i\/o timeout|TLS handshake timeout/i;
/** The error starts with an HTTP status: some server did answer. */
const HTTP_ANSWER = /^(?:.{0,100}? API error \()?[45]\d\d\b/i;
/** A refusal that `classifyRefusal` does not name: a 4xx in a JSON status field, or Google's status for a bad login. */
const BODY_REFUSAL = /\b(?:code|(?:http_?)?status(?:_?code)?)["'\\]{0,4}\s?[:=]\s?["'\\]{0,4}4\d\d(?!\d)|UNAUTHENTICATED/i;

/** An outage is recognised by the start of the error text only: the rest may be a whole page or an echoed request. */
const OUTAGE_TEXT_MAX = 4096;
const HOST_MAX = 253;
const ADDRESS = String.raw`(?:\[[^\]\s]{1,60}\](?::\d{1,5})?|[a-z0-9.:%-]{1,${HOST_MAX + 1}})`;
const HOST = `(${ADDRESS})`;
/** Where an error says the failed connection was going. UDP is left out: that is the DNS server, not the target. */
const TARGETS = [
	new RegExp(String.raw`\b(?:lookup|getaddrinfo(?: E[A-Z_]+)?|resolve(?: host)?:?) ["'\\]{0,4}(?!(?:failed|error|for|the|ENOTFOUND|EAI_AGAIN)\b)${HOST}`, "gi"),
	new RegExp(String.raw`\b(?:dial|read|write) tcp[46]? (?:[^\s>]{1,100}->)?${HOST}`, "gi"),
	new RegExp(String.raw`\bconnect E[A-Z]+ ${HOST}`, "g"),
	new RegExp(String.raw`\bconnect to (?:host |(?=\S{1,${HOST_MAX}} port \d))${HOST}`, "gi"),
	new RegExp(String.raw`\battempted address(?:es)?: (${ADDRESS}(?:, (?!timeout:)${ADDRESS})*)`, "gi"), // undici: every address it tried
	new RegExp(String.raw`\bhost=["'\\]{1,4}${HOST}`, "gi"),
	new RegExp(String.raw`\b(?:get|post|for url:?|request to) ["'\\]{0,4}https?://${HOST}`, "gi"), // not a link to some documentation page
];

/** `host`, `host:port`, `[v6]:port` or Node's bare `v6:port` without the port and any trailing punctuation. */
function withoutPort(target: string): string {
	if (target.startsWith("[")) return target.slice(1, target.indexOf("]"));
	const host = target.replace(/[:.]$/, "");
	const bare = host.replace(/:\d+$/, "");
	return bare.includes(":") && !isIP(bare) ? host : bare;
}

/**
 * Whether an internet outage on this machine could be behind a failed request to `baseUrl`. Undefined = no: any other kind
 * of failure (rate limit, quota, auth, cooling keys, warm-up, zero output), a private target, or doubt. Otherwise the
 * names that must not resolve to a private address; none when the target is a public address or a gateway names no target.
 */
export function outageSuspected(message: AssistantMessage, baseUrl?: string): string[] | undefined {
	const text = (message.errorMessage ?? "").slice(0, OUTAGE_TEXT_MAX);
	if (classifyUpstreamError(message) === "permanent" || keysFreeAt(message) !== undefined || !NETWORK_ERROR.test(text)) return undefined;
	if (classifyRefusal(text) || [RATE_LIMIT, BODY_REFUSAL, ZERO_OUTPUT_ERROR, PROXY_WARMUP_ERROR].some((refusal) => refusal.test(text))) return undefined;
	const hosts = new Set(TARGETS.flatMap((pattern) => [...text.matchAll(pattern)].flatMap((m) => m[1]!.split(", ").map(withoutPort))));
	if (!hosts.size) {
		if (HTTP_ANSWER.test(text)) return GATEWAY_NO_ROUTE.test(text) ? [] : undefined;
		if (!baseUrl || !URL.canParse(baseUrl)) return undefined;
		hosts.add(withoutPort(new URL(baseUrl).hostname));
	}
	const targets = [...hosts];
	if (targets.some((host) => host.length > HOST_MAX || isPrivateHost(host))) return undefined;
	if (targets.some((host) => isIP(host))) return [];
	return targets.length <= 3 ? targets : undefined; // each one costs a lookup
}

/** True for errors worth the full retry budget. */
export const isTransientUpstreamError = (message: AssistantMessage) => classifyUpstreamError(message) === "transient";

/** Logs an unclassified upstream error (retried once) so its wording can be added to the lists above. */
export const logUnknownUpstreamError = (errorMessage: string) =>
	console.warn(`[upstream-retry] unclassified upstream error, retrying once: ${retryReason(errorMessage) || "(no message)"}`);

export const sleepAbortable = (ms: number, signal?: AbortSignal) =>
	new Promise<void>((resolve) => {
		if (signal?.aborted) return resolve();
		const t = setTimeout(done, ms);
		function done() { clearTimeout(t); signal?.removeEventListener("abort", done); resolve(); }
		signal?.addEventListener("abort", done, { once: true });
	});

function tailContentLength(content: unknown): number {
	if (typeof content === "string") return content.length;
	if (!Array.isArray(content)) return 0;
	let n = 0;
	for (const part of content) if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") n += (part as { text: string }).text.length;
	return n;
}

function modelKey(model: unknown): string {
	if (!model || typeof model !== "object") return "";
	const m = model as { provider?: unknown; id?: unknown };
	return `${String(m.provider ?? "")}:${String(m.id ?? "")}`;
}

function retryModel(model: unknown): RetryModel | undefined {
	if (!model || typeof model !== "object") return undefined;
	const m = model as { provider?: unknown; id?: unknown };
	return typeof m.provider === "string" && typeof m.id === "string" ? { provider: m.provider, model: m.id } : undefined;
}

function contextTailKey(ctx: unknown): string {
	const messages = ctx && typeof ctx === "object" ? (ctx as { messages?: unknown }).messages : undefined;
	if (!Array.isArray(messages) || messages.length === 0) return "";
	const last = messages[messages.length - 1] as { role?: unknown; timestamp?: unknown; toolCallId?: unknown; content?: unknown } | undefined;
	if (!last || typeof last !== "object") return `${messages.length}`;
	return `${messages.length}:${String(last.role ?? "")}:${String(last.timestamp ?? "")}:${String(last.toolCallId ?? "")}:${tailContentLength(last.content)}`;
}

/**
 * Appends an ephemeral retry hint to a shallow copy of the trailing `user` or `toolResult` message after repeated
 * zero-output failures on the exact same transcript tail. The earlier prefix stays byte-identical (preserving prompt
 * cache hits on 300k+ contexts), while varying the tail breaks deterministic empty-candidate / malformed-call loops.
 */
export function nudgeZeroOutputContext<C>(ctx: C, attempt: number): C {
	if (!ctx || typeof ctx !== "object") return ctx;
	const messages = (ctx as { messages?: unknown }).messages;
	if (!Array.isArray(messages) || messages.length === 0) return ctx;
	const last = messages[messages.length - 1] as { role?: string; content?: unknown } | undefined;
	if (!last || (last.role !== "user" && last.role !== "toolResult")) return ctx;
	const note = `[pipaya] Upstream closed the previous attempt with zero output (retry ${attempt}); continue with your reply or tool call.`;
	let nextLast: unknown;
	if (typeof last.content === "string") {
		nextLast = { ...last, content: `${last.content}\n\n${note}` };
	} else if (Array.isArray(last.content)) {
		nextLast = { ...last, content: [...last.content, { type: "text" as const, text: note }] };
	} else {
		return ctx;
	}
	return { ...(ctx as object), messages: [...messages.slice(0, -1), nextLast] } as C;
}

/** Tracks error messages that arrived *after* `withUpstreamRetry` committed the stream (e.g. after `thinking_start`), even when `content` is empty. */
const committedStreamErrors = new WeakSet<object>();

export function markCommittedMidStreamError(message: object): void {
	committedStreamErrors.add(message);
}

export function isCommittedMidStreamError(message: unknown): boolean {
	return !!message && typeof message === "object" && committedStreamErrors.has(message);
}

/**
 * Wraps a model stream so a transient upstream failure (502 Bad Gateway, 503, 504, connection reset, timeout, zero output …)
 * that happens before the model produced any content is retried with exponential backoff instead of ending the run.
 * Once content has streamed, an error is passed through as is: the caller owns the reply by then (SessionManager and
 * subagent delegate drop the partial message and repeat the request — see STREAM_RETRY).
 * Quota/billing errors and aborts are never retried; an unclassified error gets one retry (see classifyUpstreamError).
 * With `opts.network`, retries used up while this machine is offline are followed by a wait for the connection and a
 * fresh set of retries, up to `maxWaitMs` per request.
 */
export function withUpstreamRetry<A extends [unknown, unknown, { signal?: AbortSignal }?]>(inner: Stream<A>, opts: UpstreamRetryOptions = DEFAULT_UPSTREAM_RETRY): Stream<A> {
	const wait = opts.sleep ?? sleepAbortable;
	let tailKey = "";
	let currentModelKey = "";
	let zeroOutputStreak = 0;
	// When the request in progress stops waiting for the internet. Kept across calls: a reply cut off mid-answer is asked
	// for again in a new call, and a connection that comes and goes must not start the limit over.
	let outage: { run: unknown; model: string; until: number } | undefined;
	return (...args: A) => {
		const signal = args[2]?.signal;
		const key = contextTailKey(args[1]);
		// The session selection can change while this call is in flight or sleeping between attempts.
		const source = retryModel(args[0]);
		const mKey = modelKey(args[0]);
		if (key !== tailKey || mKey !== currentModelKey) {
			tailKey = key;
			currentModelKey = mKey;
			zeroOutputStreak = 0;
		}
		const out = createAssistantMessageEventStream();
		let committed = false;
		// What this call would wait out in total: an all-keys-cooling error that outlasts it is not retried.
		const budget = retryBudgetMs(opts);
		void (async () => {
			let attempt = 0;
			let warmupAttempts = 0;
			let unknownUsed = false;
			const zeroCap = opts.maxZeroOutputRetries !== undefined ? Math.min(opts.maxRetries, opts.maxZeroOutputRetries) : opts.maxRetries;
			const warmupCap = opts.maxWarmupRetries !== undefined ? Math.min(opts.maxRetries, opts.maxWarmupRetries) : opts.maxRetries;
			// Worth another try: transient errors while the budget lasts, an unclassified one only once per call.
			const retryable = (m: AssistantMessage) => {
				if (attempt >= opts.maxRetries || signal?.aborted) return undefined;
				const kind = classifyUpstreamError(m, budget);
				if (kind === "transient") {
					if (isZeroOutputError(m.errorMessage) && attempt >= zeroCap) return undefined;
					if (isProxyWarmupError(m.errorMessage) && warmupAttempts >= warmupCap) return undefined;
					return kind;
				}
				return kind === "unknown" && !unknownUsed ? kind : undefined;
			};
			const switching = () => source && opts.shouldSwitch?.(source);
			/** True when the request should go on: the connection is back, or the wait was ended (see `left`). False = the error stands. */
			const outlastedOutage = async (m: AssistantMessage): Promise<boolean> => {
				const net = opts.network;
				if (!net || signal?.aborted || switching()) return false;
				const model = args[0] as { baseUrl?: string; provider?: string } | undefined;
				const names = outageSuspected(m, model?.baseUrl);
				if (!names || net.proxied?.(model?.provider ?? "")) return false;
				const run = net.run?.();
				if (outage?.run !== run || outage?.model !== mKey) outage = undefined;
				const limitPassed = () => !!outage && net.now() >= outage.until;
				if (limitPassed()) return false;
				for (const name of names) {
					const local = await net.resolvesPrivate(name, signal);
					if (signal?.aborted || switching()) return true;
					if (local) return false;
				}
				for (let waited = false; ; waited = true) {
					const online = await net.online(signal);
					if (signal?.aborted || switching()) return true;
					if (limitPassed()) return false; // back too late: no new retries either
					if (online) {
						if (waited) opts.onRetry?.(1, opts.maxRetries, 0, m.errorMessage ?? "", source);
						return waited;
					}
					outage ??= { run, model: mKey, until: net.now() + net.maxWaitMs };
					const delay = Math.min(net.checkEveryMs, Math.ceil(outage.until - net.now()));
					opts.onRetry?.(Math.max(1, attempt), Math.max(1, opts.maxRetries), delay, m.errorMessage ?? "", source, true);
					if (!switching()) await wait(delay, signal);
					if (signal?.aborted || switching()) return true;
				}
			};
			/** Ends the reply when the run was stopped or moved to another model during a wait. */
			const left = (failure: AssistantMessage): boolean => {
				if (signal?.aborted) {
					// Cancelled while waiting: report it like any other abort.
					const { errorMessage: _drop, ...rest } = failure;
					const aborted = { ...rest, stopReason: "aborted" } as AssistantMessage;
					out.push({ type: "error", reason: "aborted", error: aborted });
					out.end(aborted);
					return true;
				}
				if (!switching()) return false;
				out.push({ type: "error", reason: "error", error: failure });
				out.end(failure);
				return true;
			};
			for (;;) {
				let kind: UpstreamErrorKind | undefined;
				const pending: AssistantMessageEvent[] = [];
				committed = false;
				let failure: AssistantMessage | undefined;
				let resumed = false;
				const callArgs = (zeroOutputStreak >= 2 ? [args[0], nudgeZeroOutputContext(args[1], zeroOutputStreak), ...args.slice(2)] : args) as A;
				try {
					const stream = await inner(...callArgs);
					for await (const ev of stream) {
						if (ev.type === "done") { zeroOutputStreak = 0; outage = undefined; }
						else if (ev.type === "error") zeroOutputStreak = ev.reason === "error" && isZeroOutputError(ev.error.errorMessage) ? zeroOutputStreak + 1 : 0;
						if (committed) {
							if (ev.type === "error" && ev.reason === "error" && ev.error && typeof ev.error === "object") markCommittedMidStreamError(ev.error);
							out.push(ev);
							continue;
						}
						if (ev.type === "start") { pending.push(ev); continue; }
						if (ev.type === "error" && ev.reason === "error" && ((kind = retryable(ev.error)) || (resumed = await outlastedOutage(ev.error)))) {
							failure = ev.error;
							break;
						}
						committed = true;
						for (const p of pending) out.push(p);
						out.push(ev);
					}
				} catch (e) {
					const message = e instanceof Error ? e.message : String(e);
					zeroOutputStreak = isZeroOutputError(message) ? zeroOutputStreak + 1 : 0;
					// A thrown error before any content is the same transient failure; after content, surface it.
					if (committed) throw e;
					const probe = { ...source, role: "assistant", content: [], stopReason: "error", errorMessage: message, timestamp: Date.now() } as unknown as AssistantMessage;
					if (!(kind = retryable(probe)) && !(resumed = await outlastedOutage(probe))) throw e;
					failure = probe;
				}
				if (!failure) return out.end();
				if (resumed) {
					if (left(failure)) return;
					attempt = warmupAttempts = 0;
					unknownUsed = false;
					continue;
				}
				attempt++;
				const warmup = isProxyWarmupError(failure.errorMessage);
				if (warmup) warmupAttempts++;
				if (kind === "unknown") {
					unknownUsed = true;
					(opts.onUnknown ?? logUnknownUpstreamError)(failure.errorMessage ?? "");
				}
				// An unclassified error waits the shortest step and is announced as the last try.
				const maxAnnounced = kind === "unknown"
					? attempt
					: isZeroOutputError(failure.errorMessage) && opts.maxZeroOutputRetries !== undefined
						? zeroCap
						: warmup && opts.maxWarmupRetries !== undefined
							? Math.min(opts.maxRetries, attempt + (warmupCap - warmupAttempts))
							: opts.maxRetries;
				const delay = kind === "unknown" ? opts.baseDelayMs : retryDelayMs({ baseDelayMs: opts.baseDelayMs, maxAgentDelayMs: opts.maxDelayMs }, attempt);
				if (!switching()) {
					opts.onRetry?.(attempt, maxAnnounced, delay, failure.errorMessage ?? "", source);
					if (!switching()) await wait(delay, signal);
				}
				if (left(failure)) return;
			}
		})().catch((e) => {
			const message = e instanceof Error ? e.message : String(e);
			const error = { ...source, role: "assistant", content: [], stopReason: "error", errorMessage: message, timestamp: Date.now() } as unknown as AssistantMessage;
			if (committed) markCommittedMidStreamError(error);
			out.push({ type: "error", reason: "error", error });
			out.end(error);
		});
		return out;
	};
}

const isProgrammingError = (e: unknown): boolean =>
	e instanceof TypeError || e instanceof RangeError || e instanceof SyntaxError || e instanceof ReferenceError;

/**
 * Retries a one-shot `completeSimple` call on known transient upstream errors (502/503/504, socket reset, zero output, proxy warm-up)
 * and gives an unclassified ("unknown") upstream error a single retry (matching `withUpstreamRetry`).
 * Permanent errors and local programming errors (TypeError, RangeError, SyntaxError, ReferenceError) return/throw immediately.
 */
export async function completeWithUpstreamRetry(
	inner: (ctx: Context) => Promise<AssistantMessage>,
	ctx: Context,
	opts: UpstreamRetryOptions = COMPLETION_RETRY,
	signal?: AbortSignal,
	onRetry?: UpstreamRetryOptions["onRetry"],
): Promise<AssistantMessage> {
	const wait = opts.sleep ?? sleepAbortable;
	const notifyRetry = onRetry ?? opts.onRetry;
	const budget = retryBudgetMs(opts);
	const zeroCap = opts.maxZeroOutputRetries !== undefined ? Math.min(opts.maxRetries, opts.maxZeroOutputRetries) : opts.maxRetries;
	const warmupCap = opts.maxWarmupRetries !== undefined ? Math.min(opts.maxRetries, opts.maxWarmupRetries) : opts.maxRetries;
	let attempt = 0;
	let warmupAttempts = 0;
	let zeroOutputStreak = 0;
	let unknownUsed = false;
	for (;;) {
		const callCtx = zeroOutputStreak >= 2 ? nudgeZeroOutputContext(ctx, zeroOutputStreak) : ctx;
		let reply: AssistantMessage;
		try {
			reply = await inner(callCtx);
		} catch (e) {
			if (signal?.aborted || attempt >= opts.maxRetries || isProgrammingError(e)) throw e;
			const message = e instanceof Error ? e.message : String(e);
			const probe = { role: "assistant", stopReason: "error", errorMessage: message } as AssistantMessage;
			const kind = classifyUpstreamError(probe, budget);
			if (kind === "permanent" || (kind === "unknown" && unknownUsed)) throw e;
			const zero = kind === "transient" && isZeroOutputError(message);
			if (zero && attempt >= zeroCap) throw e;
			const warmup = kind === "transient" && isProxyWarmupError(message);
			if (warmup && warmupAttempts >= warmupCap) throw e;
			zeroOutputStreak = zero ? zeroOutputStreak + 1 : 0;
			attempt++;
			if (warmup) warmupAttempts++;
			if (kind === "unknown") {
				unknownUsed = true;
				(opts.onUnknown ?? logUnknownUpstreamError)(message);
			}
			const maxAnnounced = kind === "unknown"
				? attempt
				: zero && opts.maxZeroOutputRetries !== undefined
					? zeroCap
					: warmup && opts.maxWarmupRetries !== undefined
						? Math.min(opts.maxRetries, attempt + (warmupCap - warmupAttempts))
						: opts.maxRetries;
			const delay = kind === "unknown" ? opts.baseDelayMs : retryDelayMs({ baseDelayMs: opts.baseDelayMs, maxAgentDelayMs: opts.maxDelayMs }, attempt);
			notifyRetry?.(attempt, maxAnnounced, delay, message);
			await wait(delay, signal);
			if (signal?.aborted) throw e;
			continue;
		}
		if (reply.stopReason !== "error" || signal?.aborted || attempt >= opts.maxRetries) {
			return reply;
		}
		const kind = classifyUpstreamError(reply, budget);
		if (kind === "permanent" || (kind === "unknown" && unknownUsed)) {
			return reply;
		}
		const zero = kind === "transient" && isZeroOutputError(reply.errorMessage);
		if (zero && attempt >= zeroCap) return reply;
		const warmup = kind === "transient" && isProxyWarmupError(reply.errorMessage);
		if (warmup && warmupAttempts >= warmupCap) return reply;
		zeroOutputStreak = zero ? zeroOutputStreak + 1 : 0;
		attempt++;
		if (warmup) warmupAttempts++;
		if (kind === "unknown") {
			unknownUsed = true;
			(opts.onUnknown ?? logUnknownUpstreamError)(reply.errorMessage ?? "");
		}
		const maxAnnounced = kind === "unknown"
			? attempt
			: zero && opts.maxZeroOutputRetries !== undefined
				? zeroCap
				: warmup && opts.maxWarmupRetries !== undefined
					? Math.min(opts.maxRetries, attempt + (warmupCap - warmupAttempts))
					: opts.maxRetries;
		const delay = kind === "unknown" ? opts.baseDelayMs : retryDelayMs({ baseDelayMs: opts.baseDelayMs, maxAgentDelayMs: opts.maxDelayMs }, attempt);
		notifyRetry?.(attempt, maxAnnounced, delay, reply.errorMessage ?? "");
		await wait(delay, signal);
		if (signal?.aborted) {
			const { errorMessage: _drop, ...rest } = reply;
			return { ...rest, stopReason: "aborted" } as AssistantMessage;
		}
	}
}
