import { PREVIEW_TEXT_LIMIT, previewPrefixBytes } from "./files";
import { isRetiredCli } from "@shared/cli-kinds";
import { EVENT_TYPES as SHARED_EVENT_TYPES } from "@shared/events";
import type { SidebarIcon, SidebarIconMap } from "@shared/sidebar-icons";
import type { ExtensionSaveResult, StoredExtensionSettings } from "./extensions/settings-store";
import type { DelegateRun } from "./graph";
import type { CatalogInfo, CompactionSettings, CompactionSettingsInfo, DefaultModelSelection, FallbackModelSettings, FallbackModelSettingsInfo, ImageModelSettings, ImageModelSettingsInfo, RetentionInfo, RetentionSettings, Goal, GoalInput, GoalPatch, Schedule, ScheduleInput, SchedulePatch, SystemModelSettings, SystemModelSettingsInfo, SystemPromptInfo,
	AgentMessage,
	CheckpointTurnSummary,
	Question,
	ActivityInfo,
	ConfigurationInfo, EndpointDefault,
	ToolsInfo,
	SkillCreateResult,
	SkillSource,
	SubagentInput,
	SubagentList,
	DelegatePolicy,
	LoginState,
	CompactionResult,
	ConnectionResult,
	DirListing,
	Group,
	WorkdirInfo,
	CustomProvider,
	ApiFormat,
	CustomProviderInput,
	ProxyCheckResult,
	ModelSelection,
	PipayaEvent,
	RewindMode,
	RewindResult,
	ModelInfo,
	ProviderInfo,
	SendMode,
	UploadFile,
	ImageBlock,
	RecoveryHead,
	Session,
	SessionDetail,
	SessionContext,
	SkillList,
	McpInfo,
	McpServer,
	CommandFamily,
	GuardInfo,
	AcpProfileInput,
	AcpLoginState,
	AcpCompactionPatch,
	AcpFailoverPatch,
	ProxyCheck,
	AcpProfilesInfo,
	GuardSettings,
	TemplateList,
	TemplateScope,
	ToolInfo,
	Usage,
	WorkspaceInfo,
	ThinkingLevel, ServiceTier,
} from "./types";
import { localizeError } from "./ko-error";
import { LocalizedError, msg, t } from "./i18n";
import { uid } from "./format";
import type { WorkspaceFileData } from "./workspace-edits";
import type { AccountLimits } from "./account-limits";
import type { RepoInfo } from "./projects";
import { uniqueBy } from "./unique";
import { EXTENSION_CALLER_HEADER, EXTENSION_RPC_HEADER, PROTOCOL_HEADER, PROTOCOL_QUERY, PROTOCOL_VERSION, type ServerUpdateStatus, type ServerVersions } from "./protocol";

function normalizeClientRoutePath(rawPath: string): string | null {
	const raw = rawPath.split("?")[0] ?? "";
	try {
		const pathname = new URL(decodeURIComponent(raw), "http://pipaya.local").pathname;
		return pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
	} catch {
		return null;
	}
}

/** Client-side defense-in-depth route filter matching `server/src/auth-policy.ts` (`isExtensionForbiddenRoute`) so older servers are also protected. */
export function isExtensionForbiddenClientPath(method: string, rawPath: string): boolean {
	const m = method.toUpperCase();
	const path = normalizeClientRoutePath(rawPath);
	if (path === null) return true;
	return (
		(path === "/pairing" && (m === "POST" || m === "DELETE")) ||
		path === "/pairing/redeem" ||
		path === "/devices/tokens" ||
		path.startsWith("/devices/tokens/") ||
		path === "/server/update" ||
		path === "/server/import-stable" ||
		path === "/x" ||
		path.startsWith("/x/") ||
		path === "/extensions/settings" ||
		path.startsWith("/extensions/") ||
		path === "/tool-icons" ||
		path === "/device-prefs" ||
		path.startsWith("/device-prefs/") ||
		path === "/client-settings" ||
		path.startsWith("/client-settings/") ||
		path === "/server-extensions" ||
		path.startsWith("/server-extensions/") ||
		path === "/mcp" ||
		path.startsWith("/mcp/") ||
		(path === "/guard" && m !== "GET") ||
		(path.startsWith("/acp/") && !((path === "/acp/profiles" || path === "/acp/usage") && m === "GET")) ||
		/^\/sessions\/[^/]+\/(?:clear|copy-settings|queue\/change|queue\/drafts\/[^/]+)$/.test(path) ||
		/^\/sessions\/[^/]+\/acp\/(?:mode|approval)$/.test(path) ||
		/^\/sessions\/[^/]+\/questions\//.test(path) ||
		/^\/sessions\/[^/]+\/files$/.test(path) ||
		/^\/sessions\/[^/]+\/workspace\//.test(path) ||
		path === "/fs" ||
		path.startsWith("/fs/") ||
		path === "/context" ||
		/^\/skills\/[^/]+\/source$/.test(path) ||
		((path === "/skills" || path.startsWith("/skills/")) && m !== "GET") ||
		((path === "/templates" || path.startsWith("/templates/")) && m !== "GET") ||
		((path === "/schedules" || path.startsWith("/schedules/")) && m !== "GET") ||
		path === "/terminals" ||
		path.startsWith("/terminals/") ||
		path === "/stream-tickets" ||
		path === "/events/probe" ||
		path === "/notifications" ||
		path.startsWith("/notifications/") ||
		((path === "/providers" || path.startsWith("/providers/")) && m !== "GET") ||
		path === "/logins" ||
		path.startsWith("/logins/") ||
		path === "/configuration/discover" ||
		(path.startsWith("/configuration/") && m !== "GET") ||
		((path === "/voice" || path.startsWith("/voice/")) && m !== "GET") ||
		((path === "/locales" || path.startsWith("/locales/")) && m !== "GET")
	);
}

/** A picture or video a conversation shows. `path`: a file on the server; `image`: position among the message's inline images. */
export interface ChatMedia {
	seq: number;
	role: "user" | "assistant";
	kind: "image" | "video";
	mimeType: string;
	name: string;
	ts: number;
	path?: string;
	image?: number;
}

export class ApiError extends Error {
	/** Extra fields a server sent with the error, e.g. what blocks a delete (optional). */
	data?: Record<string, unknown>;
	constructor(
		readonly status: number,
		readonly code: string,
		message: string,
		data?: Record<string, unknown>,
	) {
		super(message);
		if (data) this.data = data;
	}
}

/** What Settings > Voice keeps on the server (server/src/voice-input.ts). The key is separate and never read back. */
export interface VoiceSettings {
	enabled: boolean;
	baseUrl: string;
	path: string;
	model: string;
	language: string;
	/** `file`: upload once the recording ends; `realtime`: stream through a chat connection's Realtime API. Absent on an older server. */
	mode?: "file" | "realtime";
	realtime?: RealtimeVoiceSettings;
}

/** The realtime mode's connection and hints (server/src/voice-input.ts `RealtimeSettingsSchema`). */
export interface RealtimeVoiceSettings {
	/** The Realtime API address, e.g. wss://api.openai.com/v1/realtime */
	url: string;
	model: string;
	transcribeModel: string;
	keywords: string[];
	prompt: string;
}

/** What GET/PUT /voice answers: the settings, whether a key is stored, and the last connection test (kept on the server). */
export interface VoiceView {
	settings: VoiceSettings;
	hasKey: boolean;
	/** The realtime mode has its own key stored. Absent on an older server. */
	hasRealtimeKey?: boolean;
	/** The socket the realtime mode would open, or null while its address is unset. */
	realtimeEndpoint?: string | null;
	defaults: VoiceSettings;
	defaultPath: string;
	endpoint: string | null;
	test: { ok: boolean | null; at: number | null; reason: string | null };
}

export interface Connection {
	baseUrl: string;
	token: string;
}

export interface StoredMessage {
	deferredTextBytes?: number;
	seq: number;
	role: string;
	createdAt: number;
	message: AgentMessage;
}

export interface CreateSessionInput {
	title?: string;
	cwd?: string;
	provider?: string;
	model?: string;
	thinkingLevel?: ThinkingLevel;
	serviceTier?: ServiceTier | null;
	/** Agent CLI model: keep the chat on the account its model names (only sent as true; servers before it refuse unknown fields) */
	accountPinned?: boolean;
	systemPrompt?: string;
	tools?: string[];
	scheduled?: boolean;
}

export interface PatchSessionInput {
	tokenBudget?: number | null;
	name?: string;
	purpose?: string;
	toolOverrides?: Record<string, boolean | null>;
	title?: string;
	provider?: string;
	model?: string;
	thinkingLevel?: ThinkingLevel;
	serviceTier?: ServiceTier | null;
	accountPinned?: boolean;
	closed?: boolean;
	scheduled?: boolean;
	/** List the session under another one; null: in its own folder */
	listedUnder?: string | null;
	/** Change the working folder without moving the sidebar home; null: back to its own folder */
	workDir?: string | null;
}

export type ExtensionExecutionChange = { enabled: boolean } | { kind: "tool" | "command"; name: string; provider: string | null };

export const normalizeUrl = (url: string): string => {
	let u = url.trim().replace(/\/+$/, "");
	if (u && !/^https?:\/\//i.test(u)) u = `http://${u}`;
	return u;
};

/** Forms accept a bare host:port. Reject credentials, query strings and fragments before any request. */
export function serverAddress(input: string): URL | null {
	const value = input.trim();
	if (!value || value.length > 2048 || /[?#\\\s]/.test(value) || value.startsWith("/") || /^https?:\/\/(?:$|\/)/i.test(value)) return null;
	if (/^[a-z][a-z0-9+.-]*:(\/\/|[^0-9])/i.test(value) && !/^https?:\/\//i.test(value)) return null;
	try {
		const url = new URL(normalizeUrl(value));
		return url.username || url.password || !/^https?:$/.test(url.protocol) ? null : url;
	} catch {
		return null;
	}
}

/** A token may follow a path edit, but not a host, port or scheme change, even through an invalid intermediate URL. */
export function sameServerOrigin(previous: string, next: string): boolean {
	const origin = serverAddress(previous)?.origin;
	return !!origin && serverAddress(next)?.origin === origin;
}

export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
/** A call that runs an extension's code: the server gives a method or a page event 20 s and a route 30 s (`host.ts`). */
export const CALL_METHOD_TIMEOUT_MS = 35_000;
/** The server relays a recording to the speech service with a 60 s deadline of its own (`voice-input.ts`). */
export const TRANSCRIBE_TIMEOUT_MS = 90_000;
export const DEFAULT_STREAM_OPEN_TIMEOUT_MS = 15_000;
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 45_000;
/** Don't treat a burst of buffered events as fresh alerts on a suspended phone. */
const STREAM_BACKLOG_MS = 5_000;

/**
 * Compute the request timeout for `POST /sessions/:id/messages`. Plain text gets 30 s; large base64 images/files
 * scale linearly assuming a slow (~150 KB/s) uplink up to 10 minutes so slow connections do not abort mid-upload.
 */
export function sendTimeoutMs(
	images?: readonly { data: string }[],
	files?: readonly { data: string }[],
): number {
	let encodedChars = 0;
	if (images) for (const img of images) encodedChars += img.data.length;
	if (files) for (const f of files) encodedChars += f.data.length;
	if (encodedChars <= 0) return 30_000;
	const uploadMs = Math.ceil(encodedChars / (150 * 1024)) * 1000;
	return Math.min(10 * 60_000, Math.max(30_000, 30_000 + uploadMs));
}

/** `transcribe`: the server may take 60 s for the speech service, plus the time the recording takes to go up (as in `sendTimeoutMs`). */
export function transcribeTimeoutMs(bytes: number): number {
	const uploadMs = Math.ceil(Math.max(0, bytes) / (150 * 1024)) * 1000;
	return Math.min(10 * 60_000, TRANSCRIBE_TIMEOUT_MS + uploadMs);
}

export interface SendOptions {
	expectedRunId?: string;
	interactive?: boolean;
	/** Client-generated idempotency key so retries after a lost ACK do not duplicate prompts. */
	clientRequestId?: string;
	/** Cancels the in-flight send/upload (rejects with `AbortError`). */
	signal?: AbortSignal;
	/** Called with bytes sent and total payload bytes while uploading attachments. */
	onProgress?: (loaded: number, total: number) => void;
}

/** Callable disposer. Only a stream that advertised live probes exposes `verify`. */
export type EventSubscription = (() => void) & { verify?: (signal: AbortSignal) => Promise<boolean> };

export interface ApiOptions {
	/**
	 * The deadline every request gets, also when the caller passes its own AbortSignal (0 disables). A method that
	 * rightly takes longer than 15 s passes its own; a stream (`btw`, EventSource) has none.
	 */
	timeoutMs?: number;
	/** How long EventSource may stay in CONNECTING before counting as failed (0 disables). */
	streamOpenTimeoutMs?: number;
	/**
	 * How long an open EventSource may stay completely silent once the server has proven it sends `ping` events
	 * before counting as a half-open dead socket (0 disables). Older servers that only send SSE comments never emit
	 * `ping`, so the watchdog stays disarmed for them.
	 */
	streamIdleTimeoutMs?: number;
}

export interface BtwStreamHandlers {
	onStart?: (meta: { provider: string; model: string }) => void;
	onDelta?: (delta: string) => void;
	onDone?: (result: { text: string; stopReason: string; provider: string; model: string }) => void;
	onError?: (message: string) => void;
}

/** Parses SSE frames emitted by `POST /sessions/:id/btw` from a ReadableStream. */
export async function consumeBtwSse(
	body: ReadableStream<Uint8Array>,
	handlers: BtwStreamHandlers,
): Promise<void> {
	const reader = body.getReader();
	const decoder = new TextDecoder("utf-8");
	let buffer = "";

	const dispatch = (rawFrame: string) => {
		const trimmed = rawFrame.trim();
		if (!trimmed) return;
		let event = "message";
		const dataLines: string[] = [];
		for (const line of trimmed.split("\n")) {
			if (line.startsWith(":")) continue;
			const colon = line.indexOf(":");
			const field = colon === -1 ? line : line.slice(0, colon);
			const value = colon === -1 ? "" : line.slice(colon + 1).replace(/^ /, "");
			if (field === "event") event = value;
			else if (field === "data") dataLines.push(value);
		}
		if (!dataLines.length) return;
		let parsed: Record<string, unknown>;
		try {
			parsed = JSON.parse(dataLines.join("\n")) as Record<string, unknown>;
		} catch {
			return;
		}
		if (event === "start" && typeof parsed.provider === "string" && typeof parsed.model === "string") {
			handlers.onStart?.({ provider: parsed.provider, model: parsed.model });
		} else if (event === "delta" && typeof parsed.text === "string") {
			handlers.onDelta?.(parsed.text);
		} else if (event === "done" && typeof parsed.text === "string") {
			handlers.onDone?.({
				text: parsed.text,
				stopReason: typeof parsed.stopReason === "string" ? parsed.stopReason : "stop",
				provider: typeof parsed.provider === "string" ? parsed.provider : "",
				model: typeof parsed.model === "string" ? parsed.model : "",
			});
		} else if (event === "error" && typeof parsed.message === "string") {
			handlers.onError?.(parsed.message);
		}
	};

	try {
		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true }).replaceAll("\r\n", "\n");
			let sep = buffer.indexOf("\n\n");
			while (sep !== -1) {
				dispatch(buffer.slice(0, sep));
				buffer = buffer.slice(sep + 2);
				sep = buffer.indexOf("\n\n");
			}
		}
		buffer += decoder.decode().replaceAll("\r\n", "\n");
		if (buffer.trim()) dispatch(buffer);
	} finally {
		reader.releaseLock();
	}
}

export type CheckedFileResult =
	| { status: "not_modified"; etag: string | null }
	| { status: "ok"; blob: Blob; etag: string | null; localPath?: string };

export interface TrashEntry { id: string; path: string; dir: boolean; time: number }
export interface ChatResult { seq: number; ts: number; href: string }
export interface EntryInfo { zip?: boolean; version: string; dir: boolean; size: number; modified: number }

/** Local OS actions must never receive a network share, device namespace or relative path. */
export function localDiskPath(path: string): boolean {
	return /^(?:\/(?![\/\\])|[a-z]:[\\/])/i.test(path) && !/[\x00-\x1f\x7f]/.test(path);
}
function fileLocation(res: Response) {
	const location = !res.redirected && res.headers.get("x-pipaya-file-path");
	if (location) {
		try {
			const path = decodeURIComponent(location);
			if (localDiskPath(path)) return path;
		} catch { /* malformed optional header must not break the preview */ }
	}
	return undefined;
}

export interface Continuation { id: string; revision: number; reason: "limit" | "transient" }

type CreatedSession = Session & { bootstrap?: Omit<SessionDetail, keyof Session> };

export class Api {
	constructor(
		private conn: Connection,
		/** Cancels every request of this instance (see `scoped`). */
		private readonly bound?: AbortSignal,
		private readonly opts?: ApiOptions,
	) {}

	/**
	 * The same server, with every request also cancelled by `signal`. A batch that gave up (deadline, superseded) must not
	 * leave its requests open: a server that does not answer keeps them on their sockets until the OS gives up, often
	 * minutes later, and the browser's few connections per host stay taken, so the next attempt queues behind them.
	 */
	scoped(signal: AbortSignal): Api {
		return new Api(this.conn, signal, this.opts);
	}

	private combineSignals(a: AbortSignal | undefined, b: AbortSignal | undefined): AbortSignal | undefined {
		if (!a || !b) return a ?? b;
		if (typeof AbortSignal.any === "function") return AbortSignal.any([a, b]);
		const ctl = new AbortController();
		for (const s of [a, b]) {
			if (s.aborted) ctl.abort(s.reason);
			else s.addEventListener("abort", () => ctl.abort(s.reason), { once: true });
		}
		return ctl.signal;
	}

	private signalFor(signal: AbortSignal | undefined): AbortSignal | undefined {
		return this.combineSignals(signal, this.bound);
	}

	get baseUrl() {
		return this.conn.baseUrl;
	}
	/** Address and token of this server, for things that fetch on their own (icon images). */
	get connection(): Connection {
		return this.conn;
	}

	private authHeaders(extra?: Record<string, string>): Record<string, string> {
		return {
			Authorization: `Bearer ${this.conn.token}`,
			[PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
			...extra,
		};
	}

	private async sendFetch(path: string, init: RequestInit): Promise<Response> {
		try {
			return await fetch(this.conn.baseUrl + path, init);
		} catch (e) {
			if ((e as Error).name === "AbortError") throw e;
			throw new ApiError(0, "network", t("서버에 연결할 수 없습니다"));
		}
	}

	private toApiError(res: Response, json: unknown): ApiError {
		const err = (json as { error?: { code?: string; message?: string; [k: string]: unknown } } | undefined)?.error ?? {};
		const { code, message, ...data } = err;
		return new ApiError(res.status, code ?? "http_error", message ?? res.statusText, Object.keys(data).length ? data : undefined);
	}

	private timeoutMs(override?: number): number {
		return override ?? this.opts?.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
	}

	private defaultTimeout(override?: number): AbortSignal | undefined {
		const ms = this.timeoutMs(override);
		return ms > 0 ? AbortSignal.timeout(ms) : undefined;
	}

	/**
	 * The caller's cancellation and this request's deadline, together. A server that accepts the connection and never
	 * answers must not hold a caller that passed a signal (a skills list stuck loading): the caller's own abort still
	 * rejects with AbortError, the deadline with a network ApiError.
	 */
	private deadline(signal: AbortSignal | undefined, override?: number): AbortSignal | undefined {
		return this.combineSignals(signal, this.defaultTimeout(override));
	}

	private async req<T>(method: string, path: string, body?: unknown, signal?: AbortSignal, timeoutMs?: number, options?: { headers?: Record<string, string>; keepalive?: boolean }): Promise<T> {
		const res = await this.sendFetch(path, {
			method,
			// User actions and recovering the event stream should jump ahead of background reads on busy WebView sockets.
			...(method === "POST" && (path === "/sessions" || path.endsWith("/fork") || path.endsWith("/copy-settings") || path.endsWith("/clear") || path.endsWith("/messages") || path.endsWith("/abort") || path === "/events/probe" || path === "/stream-tickets")
				? { priority: "high" as const } : {}),
			signal: this.signalFor(this.deadline(signal, timeoutMs)),
			headers: this.authHeaders({ ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...options?.headers }),
			...(options?.keepalive ? { keepalive: true } : {}),
			body: body !== undefined ? JSON.stringify(body) : undefined,
		});
		if (res.status === 204) return undefined as T;
		let text: string;
		try {
			text = await res.text();
		} catch (e) {
			// The connection dropped or timed out after the headers: the same failure as one before them.
			if ((e as Error).name === "AbortError") throw e;
			throw new ApiError(0, "network", t("서버에 연결할 수 없습니다"));
		}
		let json: unknown;
		try {
			json = text ? JSON.parse(text) : undefined;
		} catch {
			json = undefined;
		}
		if (!res.ok) throw this.toApiError(res, json);
		return json as T;
	}

	private reqWithUploadProgress<T>(
		method: string,
		path: string,
		body: unknown,
		signal: AbortSignal | undefined,
		timeoutMs: number | undefined,
		onProgress: (loaded: number, total: number) => void,
	): Promise<T> {
		const raw = JSON.stringify(body);
		const fallbackTotal = typeof TextEncoder !== "undefined" ? new TextEncoder().encode(raw).byteLength : raw.length;
		const cancelSignal = this.signalFor(signal);
		if (cancelSignal?.aborted) {
			return Promise.reject(
				signal?.aborted ? new DOMException("Aborted", "AbortError") : new ApiError(0, "network", t("서버에 연결할 수 없습니다")),
			);
		}
		return new Promise<T>((resolve, reject) => {
			const xhr = new XMLHttpRequest();
			let settled = false;
			let timedOut = false;
			let lastTotal = fallbackTotal;
			const ms = timeoutMs ?? this.opts?.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
			const cleanup = () => {
				if (timer !== undefined) {
					clearTimeout(timer);
					timer = undefined;
				}
				cancelSignal?.removeEventListener("abort", onCancel);
			};
			const finish = (fn: () => void) => {
				if (settled) return;
				settled = true;
				cleanup();
				fn();
			};
			const onCancel = () => xhr.abort();
			let timer: ReturnType<typeof setTimeout> | undefined =
				ms > 0
					? setTimeout(() => {
							timedOut = true;
							xhr.abort();
						}, ms)
					: undefined;
			cancelSignal?.addEventListener("abort", onCancel, { once: true });

			xhr.open(method, this.conn.baseUrl + path);
			for (const [k, v] of Object.entries(this.authHeaders({ "Content-Type": "application/json" }))) {
				xhr.setRequestHeader(k, v);
			}
			if (xhr.upload) {
				xhr.upload.onprogress = (e) => {
					if (settled) return;
					if (e.lengthComputable && e.total > 0) {
						lastTotal = e.total;
						onProgress(e.loaded, e.total);
					}
				};
				xhr.upload.onload = () => {
					if (!settled) onProgress(lastTotal, lastTotal);
				};
			}
			xhr.onload = () => {
				finish(() => {
					if (xhr.status === 204) return resolve(undefined as T);
					let json: unknown;
					try {
						json = xhr.responseText ? JSON.parse(xhr.responseText) : undefined;
					} catch {
						json = undefined;
					}
					if (xhr.status < 200 || xhr.status >= 300) {
						return reject(this.toApiError({ status: xhr.status, statusText: xhr.statusText } as Response, json));
					}
					resolve(json as T);
				});
			};
			xhr.onerror = () => finish(() => reject(new ApiError(0, "network", t("서버에 연결할 수 없습니다"))));
			xhr.onabort = () =>
				finish(() =>
					reject(
						signal?.aborted && !timedOut
							? new DOMException("Aborted", "AbortError")
							: new ApiError(0, "network", t("서버에 연결할 수 없습니다")),
					),
				);
			try {
				xhr.send(raw);
			} catch {
				finish(() => reject(new ApiError(0, "network", t("서버에 연결할 수 없습니다"))));
			}
		});
	}

	/** Access tokens issued to paired devices (admin token only). The secret itself is never listed. */
	deviceTokens() { return this.req<{ tokens: { id: string; name: string; createdAt: number; lastUsedAt: number | null }[]; idleDays?: number }>("GET", "/devices/tokens", undefined, AbortSignal.timeout(5000)); }
	revokeDeviceToken(id: string) { return this.req("DELETE", `/devices/tokens/${encodeURIComponent(id)}`, undefined, AbortSignal.timeout(5000)); }
	notificationStatus() { return this.req<{ pushConfigured: boolean; providers: ("fcm" | "apns")[] }>("GET", "/notifications/status"); }
	notificationPresence(id: string, presence: { platform: "desktop" | "android" | "ios" | "web"; focused: boolean; enabled: boolean; previews?: boolean; visibleSessionIds: string[]; activeSessionId?: string; lang?: string; name?: string; os?: string; app?: string; push?: { provider: "fcm" | "apns"; token: string } | null }, keepalive = false) { return this.req<{ ok: true; previews?: boolean }>("PUT", `/notifications/devices/${encodeURIComponent(id)}`, presence, AbortSignal.timeout(3500), undefined, { keepalive }); }
	notificationDevices() { return this.req<{ devices: import("./notification-contract").NotificationDevice[] }>("GET", "/notifications/devices", undefined, AbortSignal.timeout(5000)); }
	removeNotificationDevice(id: string) { return this.req("DELETE", `/notifications/devices/${encodeURIComponent(id)}`, undefined, AbortSignal.timeout(5000)); }
	testNotification(deviceId: string) { return this.req<import("./notification-contract").NotificationTestResult>("POST", `/notifications/devices/${encodeURIComponent(deviceId)}/test`, {}, AbortSignal.timeout(5000)); }
	notificationReceived(id: string) { return this.req("POST", `/notifications/${encodeURIComponent(id)}/received`, {}, AbortSignal.timeout(3500)); }
	sendNotification(source: string, notification: import("./notification-contract").NotificationSpec) { return this.req<import("./notification-contract").NotificationResult>("POST", "/notifications", { source, notification }, AbortSignal.timeout(3500)); }
	setNotificationRule(owner: string, id: string, rule: import("./notification-contract").NotificationRule) { return this.req("PUT", `/notifications/rules/${encodeURIComponent(owner)}/${encodeURIComponent(id)}`, rule, AbortSignal.timeout(3500)); }
	revokeNotificationRules(owner: string) { return this.req("DELETE", `/notifications/rules/${encodeURIComponent(owner)}`, undefined, AbortSignal.timeout(3500)); }
	removeNotificationRule(owner: string, id: string) { return this.req("DELETE", `/notifications/rules/${encodeURIComponent(owner)}/${encodeURIComponent(id)}`, undefined, AbortSignal.timeout(3500)); }

	/** Public endpoint; also used to validate a URL before a token is known. */
	async health(signal?: AbortSignal) {
		const res = await fetch(`${this.conn.baseUrl}/health`, { signal: this.signalFor(this.deadline(signal)) });
		if (!res.ok) throw new ApiError(res.status, "http_error", res.statusText);
		return (await res.json()) as { ok: boolean; uptimeMs?: number; runningSessions?: number; subscribers?: number } & ServerVersions;
	}

	/** Is there a newer server build, and can this server update itself? (admin token only) */
	serverUpdateStatus = (signal?: AbortSignal) => this.req<ServerUpdateStatus>("GET", "/server/update", undefined, signal, 90_000);
	/** Update the server's code and restart it, or queue it until running sessions finish when `queue` is true. */
	updateServer = (opts: boolean | { force?: boolean; queue?: boolean } = false) => {
		const force = typeof opts === "boolean" ? opts : Boolean(opts.force);
		const queue = typeof opts === "boolean" ? false : Boolean(opts.queue);
		// Only send `queue` when requested: older servers reject unknown body keys (`additionalProperties: false`).
		const body = queue ? { force, queue: true } : { force };
		return this.req<{
			ok: boolean;
			from: string;
			to: string;
			fromVersion?: string | null;
			toVersion?: string | null;
			restarting: boolean;
			pending?: boolean;
			runningSessions?: number;
		}>("POST", "/server/update", body, undefined, 10 * 60_000);
	};
	/** Cancel a server update that is waiting for running sessions to finish. */
	cancelServerUpdate = () => this.req<{ ok: boolean; cancelled: boolean }>("DELETE", "/server/update");

	/** Preview what can be imported from a stable server on this machine (admin token only). */
	stableImportPreview = () => this.req<StableSeedPreview>("GET", "/server/import-stable");
	/** Import configuration from a stable server on this machine without touching conversations (admin token only). */
	importFromStable = (body: StableSeedImportOptions = {}) =>
		this.req<StableSeedImportResult>("POST", "/server/import-stable", body, undefined, 60_000);

	/** Older servers ignore the view: bound their history response and read activity separately. */
	eventHead = () => this.req<{ latestId: number; prunedThrough?: number; activity?: ActivityInfo }>("GET", "/events/history?after=0&limit=1&view=activity&recovery=1");

	tools = (signal?: AbortSignal) => this.req<{ tools: ToolInfo[]; defaults: string[] }>("GET", "/tools", undefined, signal);
	models = () => this.req<{ models: ModelInfo[] }>("GET", "/models?configured=true").then((r) => r.models.filter(m => !isRetiredCli(m.provider)));
	providers = () => this.req<{ providers: ProviderInfo[] }>("GET", "/providers").then((r) => r.providers);
	setCredential = (id: string, key: string) =>
		this.req<{ ok: boolean }>("PUT", `/providers/${encodeURIComponent(id)}/credential`, { key });
	removeCredential = (id: string) =>
		this.req<{ ok: boolean }>("DELETE", `/providers/${encodeURIComponent(id)}/credential`);
	startLogin = (id: string, type: "api_key" | "oauth") =>
		this.req<LoginState>("POST", `/providers/${encodeURIComponent(id)}/login`, { type });
	login = (loginId: string) => this.req<LoginState>("GET", `/logins/${encodeURIComponent(loginId)}`);
	answerLogin = (loginId: string, promptId: number, value: string) =>
		this.req<LoginState>("POST", `/logins/${encodeURIComponent(loginId)}/answer`, { promptId, value });
	cancelLogin = (loginId: string) => this.req<LoginState>("POST", `/logins/${encodeURIComponent(loginId)}/cancel`);

	/* ---------- extension settings (server is the source of truth) ---------- */
	extensionSettings = (signal?: AbortSignal) =>
		this.req<{ settings: Record<string, StoredExtensionSettings> }>("GET", "/extensions/settings", undefined, signal);
	extensionSetting = (id: string, signal?: AbortSignal) =>
		this.req<StoredExtensionSettings>("GET", `/extensions/${encodeURIComponent(id)}/settings`, undefined, signal);
	/** `keys`: replace only these keys of the stored object and keep the rest (a form does not own what the extension keeps for itself). */
	saveExtensionSettings = (id: string, settings: Record<string, unknown>, at?: number, origin?: string, signal?: AbortSignal, keys?: readonly string[]) =>
		this.req<ExtensionSaveResult>("PUT", `/extensions/${encodeURIComponent(id)}/settings`, { settings, ...(at !== undefined ? { at } : {}), ...(origin ? { origin } : {}), ...(keys ? { keys } : {}) }, signal);
	deleteExtension = (id: string, signal?: AbortSignal) =>
		this.req<{ ok: boolean }>("DELETE", `/extensions/${encodeURIComponent(id)}`, undefined, signal);

	/* ---------- extensions that run inside the server (server/src/extensions) ---------- */
	setExtensionExecution = (name: string, change: ExtensionExecutionChange) => this.req<{ extensions: unknown[] }>("PUT", `/server-extensions/${encodeURIComponent(name)}/execution`, change);
	private serverExtensionsRaw = (signal?: AbortSignal) =>
		this.req<{ canManage?: boolean; extensions: {
			removal?: "managed" | "external" | "missing";
			enabled?: boolean;
			conflicts?: { kind: "tool" | "command"; name: string; candidates: string[]; builtin: boolean; selected: string | null }[];
			name: string; tools: string[]; commands: { name: string; description?: string; args?: string }[]; commandFamilies: { prefix: string; label?: string }[]; methods: string[]; routes?: { methods: string[]; path: string; public: boolean }[]; providers: string[]; flags: { name: string; description?: string; type: string; value?: boolean | string }[]; events: string[]; companion?: string; title?: string; version?: string; description?: string; descriptions?: Record<string, string>; translations?: Record<string, Record<string, string>>; settings?: unknown[]; settingsId: string; panel?: unknown; ui?: { components: string[]; mounts: { slot: string; component: string; order?: number }[]; replaces: Record<string, string> }; clientPackage?: boolean; error?: string }[]; commands: { name: string; description?: string; args?: string; extension: string }[] }>("GET", "/server-extensions", undefined, signal);
	/** One entry per name: an older server lists an extension kept in both of its folders twice, which broke keyed lists. */
	serverExtensions = (signal?: AbortSignal) =>
		this.serverExtensionsRaw(signal).then((r) => ({ ...r, extensions: uniqueBy(r.extensions, (e) => e.name) }));
	callServerExtension = (extension: string, method: string, params: unknown, sessionId: string | null, signal?: AbortSignal, callerExtensionId?: string) =>
		this.req<{ result: unknown }>(
			"POST",
			`/server-extensions/${encodeURIComponent(extension)}/methods/${encodeURIComponent(method)}${sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ""}`,
			params ?? {},
			signal,
			CALL_METHOD_TIMEOUT_MS,
			callerExtensionId ? { headers: { [EXTENSION_RPC_HEADER]: callerExtensionId } } : undefined,
		).then((r) => r.result);
	/** The Svelte sources a server extension carries for its own settings page (`pipaya.components`); unvalidated, run only after the user agreed. */
	serverExtensionUi = (extension: string, signal?: AbortSignal) =>
		this.req<{ components: Record<string, string>; mounts: { slot: string; component: string; order?: number }[]; replaces: Record<string, string> }>("GET", `/server-extensions/${encodeURIComponent(extension)}/ui`, undefined, signal);
	/** What the user did on a server extension's page (a button, a form); the server checks it against the page it holds. */
	serverExtensionPanelEvent = (extension: string, event: unknown, signal?: AbortSignal) =>
		this.req<{ ok: boolean }>("POST", `/server-extensions/${encodeURIComponent(extension)}/panel/event`, { event }, signal, CALL_METHOD_TIMEOUT_MS);
	serverExtensionEntries = (sessionId: string, extension?: string, type?: string, signal?: AbortSignal) => {
		const q = new URLSearchParams();
		if (extension) q.set("extension", extension);
		if (type) q.set("type", type);
		return this.req<{ entries: { id: number; extension: string; type: string; data: unknown; createdAt: number }[] }>("GET", `/sessions/${encodeURIComponent(sessionId)}/extension-entries${q.size ? `?${q}` : ""}`, undefined, signal).then((r) => r.entries);
	};
	/**
	 * Any request to this server's API on behalf of an extension (`server-api`): the token is added here and never handed
	 * over. A non-2xx answer is returned, not thrown, so the extension can read the server's error.
	 */
	async extensionRequest(extensionId: string, method: string, path: string, body: unknown, signal?: AbortSignal): Promise<{ status: number; body: unknown }> {
		const m = method.toUpperCase();
		const cleanPath = normalizeClientRoutePath(path);
		if (cleanPath === null || isExtensionForbiddenClientPath(m, path)) {
			return { status: 403, body: { error: { code: "extension_forbidden", message: "Fixed extension policy: this endpoint cannot be called through server-api, even with chat approval. Use the app directly." } } };
		}
		if (m === "POST" && cleanPath === "/sessions") {
			if (body !== undefined && (!body || typeof body !== "object" || Array.isArray(body))) {
				return { status: 400, body: { error: { code: "invalid_request", message: "body must be an object" } } };
			}
			const rawCwd = body ? (body as Record<string, unknown>).cwd : undefined;
			if (rawCwd !== undefined && (typeof rawCwd !== "string" || rawCwd.trim() !== "")) {
				return { status: 403, body: { error: { code: "extension_forbidden", message: "extensions may not specify an explicit session cwd through server-api" } } };
			}
		}
		if (m === "PATCH" && /^\/sessions\/[^/]+$/.test(cleanPath) && body && typeof body === "object" && !Array.isArray(body)) {
			if (Object.hasOwn(body, "toolOverrides") || Object.hasOwn(body, "name")) {
				return { status: 403, body: { error: { code: "extension_forbidden", message: "extensions may not override session tools or handles" } } };
			}
			if (Object.hasOwn(body, "workDir") && (body as Record<string, unknown>).workDir !== undefined) {
				return { status: 403, body: { error: { code: "extension_forbidden", message: "extensions may not move session working directories" } } };
			}
		}
		const MAX_EXT_RESPONSE_BYTES = 4 * 1024 * 1024;
		const res = await fetch(this.conn.baseUrl + path, {
			method,
			signal: this.signalFor(this.deadline(signal, CALL_METHOD_TIMEOUT_MS)),
			redirect: "error",
			credentials: "omit",
			referrerPolicy: "no-referrer",
			headers: this.authHeaders({
				[EXTENSION_CALLER_HEADER]: extensionId,
				...(body !== undefined ? { "Content-Type": "application/json" } : {}),
			}),
			body: body !== undefined ? JSON.stringify(body) : undefined,
		});
		let text = "";
		if (res.body) {
			const reader = res.body.getReader();
			const chunks: Uint8Array[] = [];
			let total = 0;
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				total += value.byteLength;
				if (total > MAX_EXT_RESPONSE_BYTES) {
					await reader.cancel().catch(() => {});
					throw new LocalizedError(t("파일이 너무 큽니다."));
				}
				chunks.push(value);
			}
			const merged = new Uint8Array(total);
			let offset = 0;
			for (const c of chunks) { merged.set(c, offset); offset += c.byteLength; }
			text = new TextDecoder().decode(merged);
		} else {
			text = await res.text();
			if (text.length > MAX_EXT_RESPONSE_BYTES) throw new LocalizedError(t("파일이 너무 큽니다."));
		}
		let json: unknown = null;
		try { json = text ? JSON.parse(text) : null; } catch { json = text; }
		return { status: res.status, body: json };
	}
	installServerExtension = (src: { id: string; repo: string; dir?: string; ref: string; commit: string }, signal?: AbortSignal) =>
		this.req<{ extensions: unknown[] }>("POST", "/server-extensions/install", src, signal, 120_000);
	/** The client half a server extension carries in its folder (`pipaya.client`); unvalidated JSON. */
	serverExtensionClient = (extension: string, signal?: AbortSignal) =>
		this.req<{ package: unknown }>("GET", `/server-extensions/${encodeURIComponent(extension)}/client`, undefined, signal).then((r) => r.package);
	removeServerExtension = (extension: string, keepSettings: boolean, signal?: AbortSignal) =>
		this.req<{ extensions: unknown[] }>("DELETE", `/server-extensions/${encodeURIComponent(extension)}${keepSettings ? "?keepSettings=true" : ""}`, undefined, signal, 60_000);
	reloadServerExtensions = (signal?: AbortSignal) => this.req<{ extensions: unknown[] }>("POST", "/server-extensions/reload", {}, signal, 60_000);

	/* ---------- device preferences an agent may change (theme, shortcuts, ...) ---------- */
	reportDevicePrefs = (deviceId: string, report: import("./device-prefs").DevicePrefsReport) =>
		this.req<{ pending: (import("@shared/device-prefs").DevicePrefChange & { id: string; quiet?: boolean; trackChanges?: boolean })[] }>("PUT", `/device-prefs/${encodeURIComponent(deviceId)}`, report, AbortSignal.timeout(5000));
	pendingDevicePrefs = (deviceId: string) =>
		this.req<{ pending: (import("@shared/device-prefs").DevicePrefChange & { id: string; quiet?: boolean; trackChanges?: boolean })[] }>("GET", `/device-prefs/${encodeURIComponent(deviceId)}/changes`, undefined, AbortSignal.timeout(5000));
	ackDevicePrefs = (deviceId: string, id: string, result: import("./device-prefs").ApplyResult) =>
		this.req<{ ok: boolean }>("POST", `/device-prefs/${encodeURIComponent(deviceId)}/changes/${encodeURIComponent(id)}/ack`, result, AbortSignal.timeout(5000));

	/* ---------- settings that belong to this server ---------- */
	clientSettings = (signal?: AbortSignal, keys?: readonly string[]) =>
		this.req<{ settings: Record<string, { value: unknown; updatedAt: number }> }>(
			"GET",
			keys?.length ? `/client-settings?keys=${encodeURIComponent(keys.join(","))}` : "/client-settings",
			undefined,
			signal,
		);
	clientSetting = (key: string, signal?: AbortSignal) =>
		this.req<{ value: unknown; updatedAt: number }>("GET", `/client-settings/${encodeURIComponent(key)}`, undefined, signal);
	putClientSetting = (
		key: string,
		value: unknown,
		at: number,
		origin: string,
		signal?: AbortSignal,
		extra?: { mergeProjectNames?: boolean },
	) =>
		this.req<{ value: unknown; updatedAt: number; applied: boolean }>(
			"PUT",
			`/client-settings/${encodeURIComponent(key)}`,
			extra?.mergeProjectNames ? { value, at, origin, mergeProjectNames: true } : { value, at, origin },
			signal,
		);

	/* ---------- voice input (server/src/voice-routes.ts) ---------- */
	voice = (signal?: AbortSignal) => this.req<VoiceView>("GET", "/voice", undefined, signal);
	/** A key left undefined keeps the stored one; "" removes it. */
	saveVoice = (settings: VoiceSettings, apiKey: string | undefined, signal?: AbortSignal, realtimeApiKey?: string) =>
		this.req<VoiceView>("PUT", "/voice", { settings, ...(apiKey === undefined ? {} : { apiKey }), ...(realtimeApiKey === undefined ? {} : { realtimeApiKey }) }, signal);
	/** One recording in, its text out. The recording goes up as the browser made it (webm, mp4, ogg). */
	async transcribe(blob: Blob, language: string, signal?: AbortSignal): Promise<string> {
		const form = new FormData();
		form.append("file", blob, `voice.${blob.type.includes("mp4") ? "m4a" : blob.type.includes("ogg") ? "ogg" : "webm"}`);
		if (language) form.append("language", language);
		return (await this.upload<{ text: string }>("/voice/transcribe", form, signal, transcribeTimeoutMs(blob.size))).text;
	}
	/** The connection test: the server sends a second of silence and reports what came back. */
	testVoice = (signal?: AbortSignal) => this.req<{ text: string; status: number }>("POST", "/voice/test", {}, signal, 70_000);
	/** A multipart upload: the browser sets the boundary, so no Content-Type is written here. */
	private async upload<T>(path: string, body: FormData, signal?: AbortSignal, timeoutMs = 60_000): Promise<T> {
		const res = await this.sendFetch(path, { method: "POST", body, signal: this.signalFor(this.deadline(signal, timeoutMs)), headers: this.authHeaders() });
		const json = await res.json().catch(() => undefined);
		if (!res.ok) throw this.toApiError(res, json);
		return json as T;
	}

	/* ---------- connect another device by QR (server/src/pairing.ts) ---------- */
	createPairing = (signal?: AbortSignal) =>
		this.req<{ code: string; expiresAt: number }>("POST", "/pairing", {}, signal);
	revokePairing = (signal?: AbortSignal) => this.req<{ ok: boolean }>("DELETE", "/pairing", undefined, signal);

	/* ---------- UI language packs ---------- */
	locales = (signal?: AbortSignal) =>
		this.req<{ locales: { tag: string; name: string; owner?: string; messages: number; updatedAt: number }[] }>("GET", "/locales", undefined, signal).then((r) => r.locales);
	locale = (tag: string, signal?: AbortSignal) =>
		this.req<{ tag: string; name: string; owner?: string; messages: Record<string, string>; updatedAt: number }>("GET", `/locales/${encodeURIComponent(tag)}`, undefined, signal);
	saveLocale = (tag: string, pack: { name: string; messages: Record<string, string>; owner?: string }, signal?: AbortSignal) =>
		this.req<{ tag: string; updatedAt: number }>("PUT", `/locales/${encodeURIComponent(tag)}`, pack, signal);
	deleteLocale = (tag: string, owner?: string, signal?: AbortSignal) =>
		this.req<{ ok: boolean }>("DELETE", `/locales/${encodeURIComponent(tag)}${owner ? `?owner=${encodeURIComponent(owner)}` : ""}`, undefined, signal);

	activity = () => this.req<ActivityInfo>("GET", "/activity");
	/** Every delegate call of the active sessions (the graph view). Absent on servers from before it: a 404. */
	delegates = (since?: string) => this.req<{ runs: DelegateRun[]; revision?: string }>("GET", since ? `/delegates?since=${encodeURIComponent(since)}` : "/delegates");
	/** Marks the session read for every device (the server drops its unread mark). */
	markRead = (id: string) => this.req<{ ok: boolean }>("POST", `/sessions/${encodeURIComponent(id)}/read`, {}, AbortSignal.timeout(3500));

	/* ---------- model connection settings ---------- */
	configuration = () => this.req<ConfigurationInfo>("GET", "/configuration");
	/** The OpenRouter catalog the model picker autocompletes from; `refresh` asks OpenRouter again now. */
	catalogTiers = (model: string) => this.req<{ tiers: ServiceTier[] }>("GET", `/configuration/catalog/tiers?model=${encodeURIComponent(model)}`);
	catalog = (refresh = false) => this.req<CatalogInfo>("GET", `/configuration/catalog${refresh ? "?refresh=1" : ""}`, undefined, undefined, 60_000);
	discoverModels = (input: { baseUrl: string; api: ApiFormat; providerId?: string; apiKey?: string; proxy?: string; keyProxy?: string }) =>
		this.req<{ models: { id: string; name?: string }[] }>("POST", "/configuration/discover", input, undefined, 60_000);
	saveCustomProvider = (id: string, input: CustomProviderInput & { createOnly?: boolean }) =>
		this.req<CustomProvider>("PUT", `/configuration/providers/${encodeURIComponent(id)}`, input);
	/** Re-read the connection's model list from its upstream now; resolves with the updated connection. */
	refreshCustomProvider = (id: string) =>
		this.req<CustomProvider>("POST", `/configuration/providers/${encodeURIComponent(id)}/refresh`, undefined, undefined, 60_000);
	/** The public IP the connection (or one of its keys) leaves from; `proxy` checks a typed, unsaved address instead. */
	checkConnectionProxy = (id: string, input: { keyId?: string; proxy?: string }) =>
		this.req<ProxyCheckResult>("POST", `/configuration/providers/${encodeURIComponent(id)}/proxy-check`, input, undefined, 30_000);
	deleteCustomProvider = (id: string) =>
		this.req<{ ok: boolean }>("DELETE", `/configuration/providers/${encodeURIComponent(id)}`);
	setEndpointDefault = (ref: {provider: string; profile?: string}, choice: {model: string; thinkingLevel?: ThinkingLevel; serviceTier?: ServiceTier | null} | null) =>
		this.req<{endpointDefaults: EndpointDefault[]}>("PUT", "/configuration/endpoint-default", {...ref, model: choice?.model ?? null, ...(choice?.thinkingLevel ? { thinkingLevel: choice.thinkingLevel } : {}), ...(choice?.serviceTier ? { serviceTier: choice.serviceTier } : {})});
	setDefaultModel = (sel: DefaultModelSelection | null) =>
		this.req<Pick<ConfigurationInfo, "defaults" | "effectiveDefaults">>("PUT", "/configuration/defaults", sel);
	setDisabledTools = (disabled: string[], approvalMode?: ToolsInfo["approvalMode"]) => this.req<ToolsInfo>("PUT", "/configuration/tools", { disabled, approvalMode });
	/** `cwd` = the folder whose `.agents/subagents` is the project scope; the server's default working folder when left out. */
	subagents = (cwd?: string, signal?: AbortSignal) => this.req<SubagentList>("GET", `/configuration/subagents${cwd ? `?${new URLSearchParams({ cwd })}` : ""}`, undefined, signal);
	createSubagent = (name: string, scope: "global" | "project", b: SubagentInput, cwd?: string) => this.req<SubagentList>("POST", `/configuration/subagents${cwd ? `?${new URLSearchParams({ cwd })}` : ""}`, { name, scope, ...b });
	saveSubagent = (name: string, scope: "global" | "project", b: SubagentInput, cwd?: string) => this.req<SubagentList>("PUT", `/configuration/subagents/${encodeURIComponent(name)}${cwd ? `?${new URLSearchParams({ cwd })}` : ""}`, { scope, ...b });
	setSubagentEnabled = (name: string, scope: "global" | "project", enabled: boolean, cwd?: string) => this.req<SubagentList>("PUT", `/configuration/subagents/${encodeURIComponent(name)}/enabled`, { scope, enabled, ...(cwd ? { cwd } : {}) });
	deleteSubagent = (name: string, scope: "global" | "project", cwd?: string) => this.req<SubagentList>("DELETE", `/configuration/subagents/${encodeURIComponent(name)}?${new URLSearchParams({ scope, ...(cwd ? { cwd } : {}) })}`);
	setDelegatePolicy = (p: DelegatePolicy) => this.req<ToolsInfo>("PUT", "/configuration/delegate", p);
	setDefaultWorkdir = (path: string | null) => this.req<WorkdirInfo>("PUT", "/configuration/workdir", { path });
	listDirs = (path?: string, hidden = false, signal?: AbortSignal) =>
		this.req<DirListing>("GET", `/fs/dirs?${new URLSearchParams({ ...(path ? { path } : {}), ...(hidden ? { hidden: "true" } : {}) })}`, undefined, signal);
	listFiles = (cwd: string, q: string, signal?: AbortSignal) =>
		this.req<{ entries: { path: string; dir: boolean }[] }>("GET", `/fs/files?${new URLSearchParams({ cwd, q })}`, undefined, signal);
	/** The git repository of each folder (null outside one). A server from before projects answers 404 (`isUnsupportedRoute`). */
	repos = (paths: string[], signal?: AbortSignal) => this.req<{ repos: Record<string, RepoInfo | null> }>("POST", "/fs/repos", { paths }, signal);
	makeDir = (parent: string, name: string) => this.req<{ path: string }>("POST", "/fs/dirs", { parent, name });
	testModel = (sel: ModelSelection) => this.req<ConnectionResult>("POST", "/configuration/test", sel, undefined, 60_000);
	systemPrompt = () => this.req<SystemPromptInfo>("GET", "/configuration/system-prompt");
	setSystemPrompt = (prompt: string | null) => this.req<SystemPromptInfo>("PUT", "/configuration/system-prompt", { prompt });

	compactionSettings = () => this.req<CompactionSettingsInfo>("GET", "/compaction");
	setCompactionSettings = (settings: CompactionSettings) => this.req<CompactionSettingsInfo>("PUT", "/compaction", settings);
	schedules = (sessionId?: string, signal?: AbortSignal) => this.req<{ schedules: Schedule[]; historyDays?: number }>("GET", `/schedules${sessionId ? `?${new URLSearchParams({ sessionId })}` : ""}`, undefined, signal);
	setScheduleSettings = (input: { historyDays: number }) => this.req<{ historyDays: number }>("PUT", "/schedules/settings", input);
	createSchedule = (input: ScheduleInput) => this.req<Schedule>("POST", "/schedules", input);
	patchSchedule = (id: string, patch: SchedulePatch) => this.req<Schedule>("PATCH", `/schedules/${encodeURIComponent(id)}`, patch);
	deleteSchedule = (id: string) => this.req<{ ok: boolean }>("DELETE", `/schedules/${encodeURIComponent(id)}`);
	runSchedule = (id: string) => this.req<Schedule>("POST", `/schedules/${encodeURIComponent(id)}/run`, undefined, undefined, 60_000);
	goals = (sessionId?: string, signal?: AbortSignal) => this.req<{ goals: Goal[] }>("GET", `/goals${sessionId ? `?${new URLSearchParams({ sessionId })}` : ""}`, undefined, signal);
	putGoal = (sessionId: string, input: GoalInput) => this.req<Goal>("PUT", `/sessions/${encodeURIComponent(sessionId)}/goal`, input);
	patchGoal = (sessionId: string, patch: GoalPatch) => this.req<Goal>("PATCH", `/sessions/${encodeURIComponent(sessionId)}/goal`, patch);
	deleteGoal = (sessionId: string) => this.req<{ ok: boolean }>("DELETE", `/sessions/${encodeURIComponent(sessionId)}/goal`);
	retention = () => this.req<RetentionInfo>("GET", "/retention");
	setRetention = (settings: RetentionSettings) => this.req<RetentionInfo>("PUT", "/retention", settings);
	retentionPreview = () => this.req<import("./types").RetentionPreview>("GET", "/retention/preview");
	runRetention = ({ settings, items }: import("./types").RetentionPreview) => this.req<{ deleted: number }>("POST", "/retention/run-reviewed", { settings, ids: items.map(i => i.id) }, undefined, 60_000);
	imageModelSettings = () => this.req<ImageModelSettingsInfo>("GET", "/image-model");
	setImageModelSettings = (settings: ImageModelSettings) => this.req<ImageModelSettingsInfo>("PUT", "/image-model", settings);
	systemModelSettings = () => this.req<SystemModelSettingsInfo>("GET", "/system-model");
	setSystemModelSettings = (settings: SystemModelSettings) => this.req<SystemModelSettingsInfo>("PUT", "/system-model", settings);
	fallbackModelSettings = () => this.req<FallbackModelSettingsInfo>("GET", "/fallback-model");
	setFallbackModelSettings = (settings: FallbackModelSettings) => this.req<FallbackModelSettingsInfo>("PUT", "/fallback-model", settings);

	/** A legacy server returns only nextBefore; newer servers also disambiguate equal timestamps by id. */
	listSessions = (limit = 100, closed?: boolean, before?: number, beforeId?: string) => {
		const q = new URLSearchParams({ limit: String(limit) });
		if (closed !== undefined) q.set("closed", String(closed));
		if (before !== undefined) q.set("before", String(before));
		if (beforeId !== undefined) q.set("beforeId", beforeId);
		return this.req<{ sessions: Session[]; nextBefore: number | null; nextBeforeId?: string | null }>("GET", `/sessions?${q}`);
	};
	async allSessions(closed?: boolean): Promise<Session[]> {
		const sessions = new Map<string, Session>();
		let before: number | undefined, id: string | undefined;
		for (;;) {
			const page = await this.listSessions(200, closed, before, id);
			for (const s of page.sessions) if (!sessions.has(s.id)) sessions.set(s.id, s);
			const next = page.nextBefore, nextId = page.nextBeforeId ?? undefined;
			if (next == null) break;
			// A stale or incompatible server must not make the client fetch the same page forever.
			if (before !== undefined && next > before) break;
			if (next === before && (!id || !nextId || nextId >= id)) break;
			before = next;
			id = nextId;
		}
		return [...sessions.values()];
	}
	workspace = () => this.req<WorkspaceInfo>("GET", "/workspace");
	/** Reuse an id only on a manual retry of an uncertain POST, never on a second successful creation.
	 * Local to this connection: reconnecting to a different server cannot reuse a request. */
	private uncertain = new Map<string, { requestId: string; until: number }>();
	private async launch(path: string, input: object, chat = false): Promise<CreatedSession> {
		const key = JSON.stringify([path, input]);
		const now = Date.now();
		for (const [k, v] of this.uncertain) if (v.until <= now) this.uncertain.delete(k);
		const attempt = this.uncertain.get(key) ?? { requestId: uid(), until: now + 5 * 60_000 };
		try {
			// Response shape can change on reconnect. The creation intent (and retry key) cannot.
			const result = await this.req<CreatedSession>("POST", chat ? `${path}?view=chat` : path, { ...input, requestId: attempt.requestId });
			if (!result?.id) throw new ApiError(0, "network", t("서버에 연결할 수 없습니다"));
			this.uncertain.delete(key);
			return result;
		} catch (e) {
			if ((e instanceof ApiError && (e.status === 0 || e.status >= 500 || e.status === 408)) || (e instanceof Error && e.name === "AbortError")) {
				this.uncertain.set(key, attempt);
				if (this.uncertain.size > 32) this.uncertain.delete(this.uncertain.keys().next().value!);
			} else this.uncertain.delete(key);
			throw e;
		}
	}
	// Only explicit new-chat actions share manual retries. A scheduler, split or first prompt is a separate intent.
	createSession = (input: CreateSessionInput = {}, launch = false, chat = false) => {
		const path = chat ? "/sessions?view=chat" : "/sessions";
		return launch ? this.launch("/sessions", input, chat) : this.req<CreatedSession>("POST", path, input);
	};
	copySettings = (id: string) => this.req<Session>("POST", `/sessions/${encodeURIComponent(id)}/copy-settings`);
	clearSession = (id: string) => this.req<Session>("POST", `/sessions/${encodeURIComponent(id)}/clear`);
	getSession = (id: string, view?: "chat") => this.req<SessionDetail>("GET", `/sessions/${id}${view ? "?view=chat" : ""}`);
	sessionContext = (id: string, signal?: AbortSignal, opts?: { breakdown?: boolean }) =>
		this.req<SessionContext>(
			"GET",
			`/sessions/${encodeURIComponent(id)}/context${opts?.breakdown === false ? "?breakdown=0" : ""}`,
			undefined,
			signal,
		);
	/** The footer needs paths, not prompt bodies. An older server's full response is also readable. */
	instructionPaths = (id: string | null, cwd: string, signal?: AbortSignal, target?: { provider: string; model: string }) => {
		const url = id ? `/sessions/${encodeURIComponent(id)}/context?breakdown=0&view=paths`
			: `/context?${new URLSearchParams({ view: "paths", ...(cwd ? { cwd } : {}), ...target })}`;
		return this.req<{ instructions: { path: string }[] }>("GET", url, undefined, signal);
	};
	/** What a new conversation in `cwd` would start with (no session yet). */
	previewContext = (cwd?: string, signal?: AbortSignal, target?: { provider: string; model: string }) => {
		const q = new URLSearchParams({ ...(cwd ? { cwd } : {}), ...target });
		return this.req<SessionContext>("GET", `/context${q.size ? `?${q}` : ""}`, undefined, signal);
	};
	skills = (cwd?: string, signal?: AbortSignal, sessionId?: string | null) => {
		const q = new URLSearchParams();
		if (cwd) q.set("cwd", cwd);
		if (sessionId) q.set("sessionId", sessionId);
		return this.req<SkillList>("GET", `/skills${q.size ? `?${q}` : ""}`, undefined, signal);
	};
	/** scope "project"/"session": enabled null removes the override. "session" needs sessionId. */
	setSkill = (name: string, body: { scope: "global" | "project" | "session"; enabled: boolean | null; cwd?: string; sessionId?: string }) =>
		this.req<SkillList>("PUT", `/skills/${encodeURIComponent(name)}`, body);
	skillSource = (name: string, cwd?: string, signal?: AbortSignal) =>
		this.req<SkillSource>("GET", `/skills/${encodeURIComponent(name)}/source${cwd ? `?${new URLSearchParams({ cwd })}` : ""}`, undefined, signal);
	createSkill = (body: { name: string; description: string; manualOnly: boolean; body: string; cwd?: string }) =>
		this.req<SkillCreateResult>("POST", "/skills", body);
	saveSkill = (name: string, body: { description: string; manualOnly: boolean; body: string; cwd?: string }) => this.req<SkillList>("PUT", `/skills/${encodeURIComponent(name)}/source`, body);
	deleteSkill = (name: string, cwd: string, expectedPath: string) =>
		this.req<SkillList>("DELETE", `/skills/${encodeURIComponent(name)}?${new URLSearchParams({ cwd, expectedPath })}`);
	toolIcons = (cwd?: string | null) => this.req<import("./item-icons").IconCatalog>("GET", `/tool-icons${cwd === null ? "?scope=server" : cwd ? `?${new URLSearchParams({ cwd })}` : ""}`);
	/** Save (base64 PNG) or remove (null) the icon file of an MCP server, skill or role. A server from before it answers 404. */
	setItemIcon = (body: { kind: "mcp" | "skill" | "role"; id: string; cwd?: string; data: string | null }) => this.req<{ ok: boolean }>("PUT", "/tool-icons", body);
	mcp = (signal?: AbortSignal) => this.req<McpInfo>("GET", "/mcp", undefined, signal);
	/** Saves the whole list. A secret sent back as the mask keeps its stored value. */
	setMcp = (servers: McpServer[]) => this.req<McpInfo>("PUT", "/mcp", { servers }, undefined, 60_000);
	reloadMcp = (name?: string) => this.req<McpInfo>("POST", "/mcp/reload", name ? { name } : {}, undefined, 60_000);
	/** Commands server extensions find at run time (`/prefix:name`), for `cwd`. */
	commandFamilies = (cwd?: string, signal?: AbortSignal) =>
		this.req<{ cwd: string; families: CommandFamily[] }>("GET", `/server-extensions/commands${cwd ? `?cwd=${encodeURIComponent(cwd)}` : ""}`, undefined, signal);
	guard = (signal?: AbortSignal) => this.req<GuardInfo>("GET", "/guard", undefined, signal);
	acpUsage = (refresh = false) => this.req<{ quotas: AccountLimits[] }>("GET", refresh ? "/acp/usage?refresh=1" : "/acp/usage", undefined, undefined, 90_000).then(result => result.quotas);
	/** Plan limits of the subscriptions signed in through the pi SDK (`agent` is the provider id). A server from before it answers 404. */
	providerUsage = (refresh = false) => this.req<{ quotas: AccountLimits[] }>("GET", refresh ? "/providers/usage?refresh=1" : "/providers/usage", undefined, undefined, 30_000).then(result => result.quotas);
	acpProfiles = (signal?: AbortSignal) => this.req<AcpProfilesInfo>("GET", "/acp/profiles", undefined, signal);
	setAcpMode = (id: string, modeId: string) => this.req<{ ok: true }>("POST", `/sessions/${encodeURIComponent(id)}/acp/mode`, { modeId });
	/** Starts a CLI chat's agent ahead of the prompt (a server from before this answers 404, which the caller ignores). */
	prepareAcp = (provider: string, model: string, cwd: string) => this.req<{ warm: boolean }>("POST", "/acp/prepare", { provider, model, cwd });
	prepareAcpResume = (id: string) => this.req<{ warm: boolean }>("POST", "/acp/prepare-resume", { id });
	warmAcp = (id: string) => this.req<{ warm: boolean }>("POST", `/sessions/${encodeURIComponent(id)}/acp/warm`);
	/** `base`: ids of the list the change was made from; the server refuses (409) when accounts came or went since. Older servers ignore it. */
	setAcpProfiles = (profiles: AcpProfileInput[], base?: string[]) => this.req<AcpProfilesInfo>("PUT", base ? `/acp/profiles?base=${encodeURIComponent(base.join(","))}` : "/acp/profiles", { profiles });
	/** How each CLI compacts its own context; only the CLIs named change. */
	setAcpCompaction = (patch: AcpCompactionPatch) => this.req<AcpProfilesInfo>("PUT", "/acp/compaction", patch);
	/** Automatic account switching per CLI; only the CLIs named change. */
	setAcpFailover = (patch: AcpFailoverPatch) => this.req<AcpProfilesInfo>("PUT", "/acp/failover", patch);
	/** An account marked as having spent its limit takes part in automatic switching again now. */
	clearAcpSpent = (profileId: string) => this.req<AcpProfilesInfo>("POST", `/acp/profiles/${encodeURIComponent(profileId)}/available`);
	/** The public IP an account goes out from: through `proxy` when given (a masked password = the saved one), else its saved proxy. */
	checkAcpProxy = (profileId: string, proxy?: string) => this.req<ProxyCheck>("POST", `/acp/profiles/${encodeURIComponent(profileId)}/proxy-check`, proxy === undefined ? {} : { proxy }, undefined, 30_000);
	/** "계정 추가": the account waiting for its first sign-in (one already waiting is reused); 404 on servers from before it. */
	addAcpProfile = (agent: string) => this.req<AcpProfilesInfo & { added: string }>("POST", "/acp/profiles/add", { agent });
	/** Every switched-on account (or one) reads its models and limits again now; the answers arrive as events. */
	refreshAcp = (profileId?: string) => this.req<AcpProfilesInfo>("POST", "/acp/refresh", profileId ? { id: profileId } : {});
	/** Checks a profile's CLI again now (its login, then a start like a session's) and clears an old fault. */
	checkAcpProfile = (profileId: string) => this.req<AcpProfilesInfo>("POST", `/acp/profiles/${encodeURIComponent(profileId)}/check`);
	installAcpTool = (agent: string) => this.req<AcpProfilesInfo>("POST", `/acp/tools/${encodeURIComponent(agent)}/install`);
	startAcpLogin = (profileId: string) => this.req<AcpLoginState>("POST", `/acp/profiles/${encodeURIComponent(profileId)}/login`);
	consentAcpLogin = (id: string, action: "consent" | "allow-fallback" = "consent") => this.req<AcpLoginState>("POST", `/acp/logins/${encodeURIComponent(id)}/${action}`, { allowPlaintext: true });
	acpLogin = (id: string, signal?: AbortSignal) => this.req<AcpLoginState>("GET", `/acp/logins/${encodeURIComponent(id)}`, undefined, signal);
	answerAcpLogin = (id: string, code: string) => this.req<AcpLoginState>("POST", `/acp/logins/${encodeURIComponent(id)}/answer`, { code });
	cancelAcpLogin = (id: string) => this.req<AcpLoginState>("DELETE", `/acp/logins/${encodeURIComponent(id)}`);
	setGuard = (body: GuardSettings) => this.req<GuardInfo>("PUT", "/guard", body);
	templates = (cwd?: string, signal?: AbortSignal) =>
		this.req<TemplateList>("GET", `/templates${cwd ? `?${new URLSearchParams({ cwd })}` : ""}`, undefined, signal);
	createTemplate = (body: { name: string; scope: TemplateScope; description?: string; body: string }, cwd?: string) =>
		this.req<TemplateList>("POST", `/templates${cwd ? `?${new URLSearchParams({ cwd })}` : ""}`, body);
	saveTemplate = (name: string, body: { scope: TemplateScope; description?: string; body: string }, cwd?: string) =>
		this.req<TemplateList>("PUT", `/templates/${encodeURIComponent(name)}${cwd ? `?${new URLSearchParams({ cwd })}` : ""}`, body);
	deleteTemplate = (name: string, scope: TemplateScope, cwd?: string) => {
		const q = new URLSearchParams({ scope });
		if (cwd) q.set("cwd", cwd);
		return this.req<TemplateList>("DELETE", `/templates/${encodeURIComponent(name)}?${q}`);
	};
	patchSession = (id: string, patch: PatchSessionInput) => this.req<Session>("PATCH", `/sessions/${id}`, patch);
	/** Close a session; with `deleteIfEmpty` (default), an empty session is permanently deleted (returns `undefined`). */
	closeSession = (id: string, deleteIfEmpty = true) =>
		this.req<Session | undefined>("PATCH", `/sessions/${id}${deleteIfEmpty ? "?deleteIfEmpty=true" : ""}`, { closed: true });
	/** Owner action: promote the displayed working folder, not an arbitrary path. */
	adoptWorkdir = (id: string, expected: { cwd: string; activeDir: string | null; destination?: string }) => this.req<Session>("POST", `/sessions/${encodeURIComponent(id)}/home`, expected);
	sessionWorkdirs = (id: string) => this.req<{ canMoveHome?: boolean; workdirs: { path: string; branch: string | null; home: boolean; current: boolean }[] }>("GET", `/sessions/${encodeURIComponent(id)}/workdirs`);
	deleteForkSource = (id: string, forkId: string, atSeq: number, revision: number) =>
		this.req<void>("POST", `/sessions/${encodeURIComponent(id)}/delete-after-fork`, { forkId, atSeq, revision });
	deleteSession = (id: string) => this.req<void>("DELETE", `/sessions/${id}`);
	/** Delete several at once. Ones running or waiting for the user are skipped and come back in `skipped`. */
	deleteSessions = (ids: string[]) => this.req<{ deleted: string[]; skipped: string[] }>("POST", "/sessions/delete", { ids }, undefined, 60_000);
	forkSession = (id: string, atSeq?: number, title?: string) =>
		this.launch(`/sessions/${encodeURIComponent(id)}/fork`, { atSeq, title });
	/** Continue the conversation in another agent family: a new session whose first prompt carries a summary of this one. */
	handoffSession = (id: string, target: { provider: string; model: string; thinkingLevel?: ThinkingLevel; serviceTier?: ServiceTier | null; accountPinned?: boolean; snapshot?: boolean; requestId?: string }) =>
		this.req<Session>("POST", `/sessions/${encodeURIComponent(id)}/handoff`, target, undefined, 120_000);
	sessionCheckpoints = (id: string) =>
		this.req<{ turns: CheckpointTurnSummary[] }>("GET", `/sessions/${encodeURIComponent(id)}/checkpoints`);
	rewindSession = (id: string, body: { turnSeq: number; mode?: RewindMode; dryRun?: boolean; force?: boolean; expectedHistoryRevision?: number }) =>
		this.req<RewindResult>("POST", `/sessions/${encodeURIComponent(id)}/rewind`, body);
	usage = (id: string) => this.req<Usage>("GET", `/sessions/${id}/usage`);

	chatResults = (id: string, before: number | undefined, signal: AbortSignal) =>
		this.req<{ items: ChatResult[]; before: number | null }>("GET", `/sessions/${encodeURIComponent(id)}/results${before === undefined ? "" : `?before=${before}`}`, undefined, signal);
	/** Pictures and videos of a conversation, newest message first; `before` continues from the last page. */
	chatMedia = (id: string, before: number | undefined, signal: AbortSignal) =>
		this.req<{ items: ChatMedia[]; before: number | null }>("GET", `/sessions/${encodeURIComponent(id)}/media${before !== undefined ? `?before=${before}` : ""}`, undefined, signal);
	/** One inline image of a stored user message, as bytes. */
	async messageImage(id: string, seq: number, index: number, signal?: AbortSignal, max?: number): Promise<Blob> {
		const res = await this.sendFetch(`/sessions/${encodeURIComponent(id)}/messages/${seq}/images/${index}${max !== undefined ? `?max=${max}` : ""}`, {
			signal: this.signalFor(this.combineSignals(signal, this.defaultTimeout(60_000))),
			headers: this.authHeaders(),
		});
		if (!res.ok) throw this.toApiError(res, await res.json().catch(() => undefined));
		return res.blob();
	}
	searchTranscript = (id: string, query: string, role: "user" | "assistant" | "toolResult" | undefined, before: number | undefined, signal: AbortSignal) =>
		this.req<{ hits: { seq: number; role: "user" | "assistant" | "toolResult"; snippet: string }[]; before: number | null }>("POST", `/sessions/${encodeURIComponent(id)}/search`, { query, role, before }, signal);
	messages = (id: string, after?: number) =>
		this.req<{ messages: StoredMessage[] }>(
			"GET",
			`/sessions/${id}/messages?limit=5000&omitToolImages=true${after !== undefined ? `&after=${after}` : ""}`,
		).then((r) => r.messages);
	/**
	 * The newest `n` messages (below seq `before` when paging back), oldest first. A page that would start inside a reply
	 * also carries the rest of that reply back to its prompt (`turn`), so it can be more than `n`. A server without `tail`
	 * answers with everything; one without `turn` simply cuts at `n`.
	 */
	tailMessages = (id: string, n: number, before?: number, wholeTurn = true) =>
		this.req<{ messages: StoredMessage[] }>(
			"GET",
			`/sessions/${id}/messages?limit=5000&tail=${n}${wholeTurn ? "&turn=true" : ""}&omitToolImages=true&deferToolText=true${before !== undefined ? `&before=${before}` : ""}`,
		).then((r) => r.messages);
	/** The newest `n` messages, oldest first, without reaching back to the turn's prompt: a preview needs only the end. */
	recentMessages = (id: string, n: number, signal?: AbortSignal) =>
		this.req<{ messages: StoredMessage[] }>("GET", `/sessions/${id}/messages?tail=${n}&omitToolImages=true`, undefined, signal).then((r) => r.messages);
	/** Persisted messages strictly after `after`, oldest first (used to fill any gap when catching up a finished run). */
	messagesAfter = (id: string, after: number, limit = 200, deferToolText = false) =>
		this.req<{ messages: StoredMessage[] }>("GET", `/sessions/${id}/messages?after=${after}&limit=${limit}&omitToolImages=true${deferToolText ? "&deferToolText=true" : ""}`).then((r) => r.messages);
	send = (
		id: string,
		text: string,
		mode: SendMode = "prompt",
		images?: { type: "image"; data: string; mimeType: string }[],
		files?: Pick<UploadFile, "name" | "data" | "media" | "mediaTarget">[],
		opts?: SendOptions,
	) => {
		const payload = {
			text,
			mode,
			...(images?.length ? { images } : {}),
			...(files?.length ? { files: files.map((f) => ({ name: f.name, data: f.data, ...(f.media ? { media: f.media, mediaTarget: f.mediaTarget } : {}) })) } : {}),
			...(opts?.clientRequestId ? { clientRequestId: opts.clientRequestId } : {}),
			...(opts?.interactive ? { interactive: true } : {}),
			...(opts?.expectedRunId ? { expectedRunId: opts.expectedRunId } : {}),
		};
		const timeoutMs = sendTimeoutMs(images, files);
		if (opts?.onProgress && typeof XMLHttpRequest !== "undefined") {
			return this.reqWithUploadProgress<{ accepted: SendMode }>(
				"POST",
				`/sessions/${id}/messages`,
				payload,
				opts.signal,
				timeoutMs,
				opts.onProgress,
			);
		}
		return this.req<{ accepted: SendMode }>("POST", `/sessions/${id}/messages`, payload, opts?.signal, timeoutMs);
	};
	/** Upload an image (base64) to use as a model icon; returns the value for a model's `icon`. */
	uploadIcon = (data: string) => this.req<{ icon: string }>("POST", "/configuration/icons", { data });
	/** Icons chosen for sidebar projects and folders; a server from before them answers 404. */
	sidebarIcons = () => this.req<{ icons: SidebarIconMap }>("GET", "/sidebar/icons");
	/** The picture in a folder's `.agents/icon.png`; null without a usable one. A server from before it answers 404. */
	async folderIconFile(dir: string): Promise<Blob | null> {
		const res = await this.sendFetch(`/sidebar/icon-file?${new URLSearchParams({ dir })}`, { signal: this.signalFor(this.defaultTimeout(10_000)), headers: this.authHeaders(), cache: "no-store" });
		if (res.status === 204) return null;
		if (!res.ok) throw this.toApiError(res, await res.json().catch(() => undefined));
		return res.blob();
	}
	setSidebarIcon = (key: string, icon: SidebarIcon | null) => this.req<{ icons: SidebarIconMap }>("PUT", "/sidebar/icons", { key, icon });
	/** Icon values of the images already uploaded to this server, newest first. */
	listIcons = () => this.req<{ icons: string[] }>("GET", "/configuration/icons");
	async downloadFolder(id: string, workDir: string, path: string, version: string) {
		const res = await this.sendFetch(`/sessions/${encodeURIComponent(id)}/workspace/folder.zip`, {
			method: "POST", headers: this.authHeaders({ "Content-Type": "application/json" }),
			body: JSON.stringify({ workDir, path, version }), signal: this.signalFor(this.defaultTimeout(120_000)),
		});
		if (!res.ok) throw this.toApiError(res, await res.json().catch(() => undefined));
		if (res.headers.get("content-type")?.split(";")[0] !== "application/zip") throw new Error(t("저장하지 못했습니다"));
		return res.blob();
	}
	/** Only explicit saves request unscaled ranges. Each part gets its own deadline, not the whole file. */
	async downloadPart(id: string, path: string, start: number, signal: AbortSignal) {
		const params = new URLSearchParams({ path, download: "1" });
		const end = start + 4 * 1024 * 1024 - 1;
		const res = await this.sendFetch(`/sessions/${encodeURIComponent(id)}/files?${params}`, {
			signal: this.signalFor(this.deadline(signal, 180_000)), cache: "no-store",
			headers: this.authHeaders({ Range: `bytes=${start}-${end}` }),
		});
		const range = res.headers.get("content-range");
		if (start === 0 && res.status === 416 && range === "bytes */0") return { blob: new Blob(), size: 0, etag: null };
		if (!res.ok) throw this.toApiError(res, await res.json().catch(() => undefined));
		// Older servers may ignore Range or hide Content-Range from a cross-origin client.
		// Never treat that response as a completed slice. The old preview API is still size-limited.
		if (start === 0 && (res.status === 200 || !range)) {
			await res.body?.cancel();
			const blob = await this.fetchFile(id, path, signal);
			return { blob, size: blob.size, etag: null };
		}
		const size = Number(range?.split("/")[1]);
		const last = Math.min(end, size - 1);
		const etag = res.headers.get("etag");
		if (res.status !== 206 || !Number.isSafeInteger(size) || size <= start || !etag || range !== `bytes ${start}-${last}/${size}`) {
			await res.body?.cancel();
			throw new Error(t("다운로드한 파일의 크기가 일치하지 않습니다."));
		}
		const blob = await res.blob();
		if (blob.size !== last - start + 1) throw new Error(t("다운로드한 파일의 크기가 일치하지 않습니다."));
		return { blob, size, etag };
	}
	/** No full-file fallback on servers without range support. Request a single byte when checking only existence/location. */
	async fileSample(id: string, path: string, signal: AbortSignal, text = true, location = false) {
		const params = new URLSearchParams({ path });
		if (location) params.set("location", "1");
		const end = text ? previewPrefixBytes(PREVIEW_TEXT_LIMIT) : 0;
		const res = await this.sendFetch(`/sessions/${encodeURIComponent(id)}/files?${params}`, {
			signal: this.signalFor(this.deadline(signal)), headers: this.authHeaders({ Range: `bytes=0-${end}` }), cache: "no-store",
		});
		const localPath = location ? fileLocation(res) : undefined;
		if (res.status === 413) {
			await res.body?.cancel();
			return { blob: null, localPath, tooLarge: true };
		}
		if (res.status === 206 && text) return { blob: await res.blob(), localPath };
		if (res.ok || res.status === 416) {
			await res.body?.cancel();
			return { blob: null, localPath };
		}
		throw this.toApiError(res, await res.json().catch(() => undefined));
	}
	/** A file of the session's working directory (an upload, or something the agent wrote), as bytes. */
	async fetchFile(id: string, path: string, signal?: AbortSignal, opts?: { max?: number; timeoutMs?: number }): Promise<Blob> {
		const res = await this.fetchFileChecked(id, path, signal, opts);
		if (res.status === "not_modified") {
			throw new ApiError(304, "not_modified", "Not Modified");
		}
		return res.blob;
	}
	/**
	 * Fetch a session file with conditional ETag revalidation.
	 * With `ifNoneMatch`, bypasses the browser HTTP cache (`no-store`) so a 304 reaches the caller directly without
	 * rebuilding a Blob; without it, uses `no-cache` so browsers always revalidate before returning cached bytes.
	 */
	async fetchFileChecked(
		id: string,
		path: string,
		signal?: AbortSignal,
		opts?: { max?: number; timeoutMs?: number; ifNoneMatch?: string | null; location?: boolean; snapshot?: string },
	): Promise<CheckedFileResult> {
		const params = new URLSearchParams({ path });
		if (opts?.location) params.set("location", "1");
		if (opts?.snapshot) params.set("snapshot", opts.snapshot);
		if (opts?.max !== undefined) params.set("max", String(opts.max));
		const deadline = this.defaultTimeout(opts?.timeoutMs ?? 60_000);
		const ifNoneMatch = opts?.ifNoneMatch?.trim() || null;
		const res = await this.sendFetch(`/sessions/${encodeURIComponent(id)}/files?${params}`, {
			signal: this.signalFor(this.combineSignals(signal, deadline)),
			headers: this.authHeaders(ifNoneMatch ? { "If-None-Match": ifNoneMatch } : undefined),
			cache: ifNoneMatch ? "no-store" : "no-cache",
		});
		if (res.status === 304) {
			return { status: "not_modified", etag: res.headers.get("etag") ?? ifNoneMatch };
		}
		if (!res.ok) {
			const json = await res.json().catch(() => undefined);
			throw this.toApiError(res, json);
		}
		const localPath = opts?.location ? fileLocation(res) : undefined;
		return { status: "ok", blob: await res.blob(), etag: res.headers.get("etag"), ...(localPath ? { localPath } : {}) };
	}
	abort = (id: string) => this.req<{ aborted: boolean }>("POST", `/sessions/${id}/abort`);
	changeQueued = (id: string, mode: "steer" | "follow_up", text: string, patch: { replacement: string } | { swap: string } | { target: "steer" | "follow_up" }) =>
		this.req<{ changed: boolean }>("POST", `/sessions/${id}/queue/change`, { mode, text, ...patch });
	cancelQueued = (id: string, mode: "steer" | "follow_up", text: string, deferred?: boolean, clientRequestId?: string) =>
		this.req<{ cancelled: boolean }>("POST", `/sessions/${id}/queue/cancel`, { mode, text, clientRequestId, ...(deferred !== undefined ? { deferred } : {}) });
	queueDraft = (id: string, draft: number) =>
		this.req<{ text: string; images: ImageBlock[]; files: UploadFile[] }>("GET", `/sessions/${id}/queue/drafts/${draft}`);
	ackQueueDraft = (id: string, draft: number) =>
		this.req<{ head: RecoveryHead | null }>("DELETE", `/sessions/${id}/queue/drafts/${draft}`);
	/** Queue a command behind the current run (it runs when the run ends, in order with the follow-ups). */
	queueCommand = (id: string, text: string, instructions?: string, expectedRunId?: string, mode: "prompt" | "follow_up" = "follow_up") =>
		this.req<{ accepted: SendMode }>("POST", `/sessions/${id}/messages`, {
			text,
			mode,
			...(expectedRunId ? { expectedRunId } : {}),
			command: { name: "compact", ...(instructions?.trim() ? { instructions: instructions.trim() } : {}) },
		});
	continuations = () => this.req<Continuation[]>("GET", "/continuations");
	continueWork = (id: string, revision: number) => this.req<{ accepted: true }>("POST", `/sessions/${id}/continue`, { revision });
	retry = (id: string) => this.req<{ accepted: "retry" }>("POST", `/sessions/${id}/retry`);
	/** Resolves only after the server has durably committed the compacted model context. */
	compactSession = (id: string, customInstructions?: string) =>
		this.req<CompactionResult>("POST", `/sessions/${id}/compact`, {
			...(customInstructions?.trim() ? { customInstructions: customInstructions.trim() } : {}),
		}, undefined, 5 * 60_000);

	/* ---------- session groups ---------- */
	groups = () => this.req<{ groups: Group[] }>("GET", "/groups").then((r) => r.groups);
	createGroup = (input: { name?: string; layout: Group["layout"]; autoName?: boolean }) => this.req<Group>("POST", "/groups", input);
	/** Never fall back to patchGroup/createGroup: older servers cannot guarantee conditional restoration. */
	restoreGroupPane = (id: string, sessionId: string, closedAt: number) =>
		this.req<Group>("POST", `/groups/${encodeURIComponent(id)}/restore`, { sessionId, closedAt }, undefined, 2500);
	patchGroup = (id: string, patch: { name?: string; layout?: Group["layout"] }) =>
		this.req<Group>("PATCH", `/groups/${id}`, patch);
	deleteGroup = (id: string) => this.req<{ ok: boolean }>("DELETE", `/groups/${id}`);

	/* ---------- terminals (the server's own shell) ---------- */
	terminalSupport = () => this.req<import("./terminal").TerminalSupport>("GET", "/terminals/info");
	terminals = () => this.req<{ terminals: import("./terminal").TerminalInfo[] }>("GET", "/terminals").then((r) => r.terminals);
	createTerminal = (input: { cwd?: string; shell?: string; title?: string; cols?: number; rows?: number }) =>
		this.req<import("./terminal").TerminalInfo>("POST", "/terminals", input);
	renameTerminal = (id: string, title: string) => this.req<import("./terminal").TerminalInfo>("PATCH", `/terminals/${encodeURIComponent(id)}`, { title });
	closeTerminal = (id: string) => this.req<{ ok: boolean }>("DELETE", `/terminals/${encodeURIComponent(id)}`);


	/** Pending questions; `sessionId` narrows them to one conversation (a server that ignores it sends all, callers filter). */
	questions = (sessionId?: string) =>
		this.req<{ questions: Question[] }>("GET", sessionId ? `/questions?sessionId=${encodeURIComponent(sessionId)}` : "/questions").then((r) => r.questions);
	/** null (alone or in the list): the user leaves that question to the agent. */
	answer = (sessionId: string, toolCallId: string, answer: string | null | (string | null)[], requestedAt?: number) =>
		this.req<{ ok: boolean }>("POST", `/sessions/${sessionId}/questions/${encodeURIComponent(toolCallId)}`, Array.isArray(answer) ? { answers: answer, requestedAt } : { answer, requestedAt });

	/** Ephemeral `/btw` side question: streams text deltas over SSE without mutating session history. */
	async btw(id: string, question: string, handlers: BtwStreamHandlers, signal?: AbortSignal, system?: { provider: string; model: string }): Promise<void> {
		const res = await this.sendFetch(`/sessions/${encodeURIComponent(id)}/btw`, {
			method: "POST",
			signal: this.signalFor(signal),
			headers: this.authHeaders({ "Content-Type": "application/json", Accept: "text/event-stream" }),
			body: JSON.stringify({ question, system }),
		});
		if (!res.ok) {
			const text = await res.text();
			let json: unknown;
			try {
				json = text ? JSON.parse(text) : undefined;
			} catch {
				json = undefined;
			}
			throw this.toApiError(res, json);
		}
		if (!res.body) throw new ApiError(0, "stream_error", t("응답 스트림을 열 수 없습니다"));
		await consumeBtwSse(res.body, handlers);
	}

	/** A server from before stream tickets answers 404 once; after that the token goes in the URL as it always did. */
	private ticketless = false;

	/**
	 * What a connection the browser opens without headers (EventSource, WebSocket) puts in its URL, as a query fragment.
	 * A one-time ticket where the server issues them, so the access token itself stays out of URLs (and with them out of
	 * proxy logs); the token for a server that has no tickets yet. Throws when the server cannot be asked.
	 */
	async streamCredential(signal: AbortSignal = AbortSignal.timeout(12_000)): Promise<string> {
		if (!this.ticketless) {
			try {
				const { ticket } = await this.req<{ ticket: string }>("POST", "/stream-tickets", undefined, signal);
				return `ticket=${encodeURIComponent(ticket)}`;
			} catch (e) {
				if (!(e instanceof ApiError) || e.status !== 404) throw e;
				this.ticketless = true;
			}
		}
		return `token=${encodeURIComponent(this.conn.token)}`;
	}

	/* ---------- workspace read-only file viewer ---------- */

	workspaceTree(sessionId: string, opts: { dir?: string; q?: string; includeChanges?: boolean; offset?: number } = {}, signal?: AbortSignal) {
		const params = new URLSearchParams();
		if (opts.includeChanges === false) params.set("includeChanges", "false");
		if (opts.offset) params.set("offset", String(opts.offset));
		if (opts.dir) params.set("dir", opts.dir);
		if (opts.q) params.set("q", opts.q);
		const qs = params.toString();
		return this.req<{
			workDir: string;
			entryActions?: boolean;
			folderCopy?: boolean;
			nextOffset?: number;
			dir: string;
			dirExists?: boolean;
			isRepo: boolean;
			branch: string | null;
			head?: string | null;
			entries: { name: string; path: string; dir: boolean }[];
			truncated: boolean;
			changes: { path: string; oldPath?: string; status: "M" | "A" | "D" | "R" | "?" | "U"; additions: number; deletions: number }[];
		}>("GET", `/sessions/${encodeURIComponent(sessionId)}/workspace/tree${qs ? `?${qs}` : ""}`, undefined, signal);
	}

	workspaceFile(sessionId: string, path: string, signal?: AbortSignal) {
		return this.req<WorkspaceFileData>("GET", `/sessions/${encodeURIComponent(sessionId)}/workspace/file?path=${encodeURIComponent(path)}`, undefined, signal);
	}

	workspaceStat(sessionId: string, workDir: string, path: string, signal?: AbortSignal) {
		return this.req<EntryInfo>("POST", `/sessions/${encodeURIComponent(sessionId)}/workspace/entry`, { workDir, action: "stat", path }, signal);
	}

	workspaceTrash(sessionId: string, workDir: string) {
		return this.req<{ entries: TrashEntry[] }>("POST", `/sessions/${encodeURIComponent(sessionId)}/workspace/entry`, { workDir, action: "trash", path: "" });
	}

	workspaceEntry(sessionId: string, workDir: string, action: "create" | "mkdir" | "rename" | "delete" | "rmdir" | "move" | "copy" | "restore" | "upload", path: string, opts: { name?: string; version?: string; content?: string; recursive?: boolean } = {}) {
		return this.req<{ item?: TrashEntry }>("POST", `/sessions/${encodeURIComponent(sessionId)}/workspace/entry`, { workDir, action, path, ...opts });
	}

	/** `version` (from the read): the server refuses the save when the file on disk is no longer that one. */
	workspaceSaveFile(sessionId: string, path: string, content: string, version?: string, signal?: AbortSignal) {
		return this.req<{ path: string; size: number; lineCount: number; version?: string }>(
			"PUT",
			`/sessions/${encodeURIComponent(sessionId)}/workspace/file`,
			{ path, content, ...(version ? { version } : {}) },
			signal,
		);
	}

	workspaceDiff(sessionId: string, path: string, scope?: "unstaged" | "staged", signal?: AbortSignal) {
		const qs = new URLSearchParams({ path });
		if (scope) qs.set("scope", scope);
		return this.req<{
			path: string;
			isRepo: boolean;
			scope?: "unstaged" | "staged";
			hasStaged?: boolean;
			hasUnstaged?: boolean;
			untracked?: boolean;
			hunks: {
				header: string;
				oldStart: number;
				newStart: number;
				lines: { type: "context" | "add" | "del" | "meta"; oldLine: number | null; newLine: number | null; text: string }[];
				patch?: string;
			}[];
			additions: number;
			deletions: number;
			binary: boolean;
			truncated: boolean;
		}>("GET", `/sessions/${encodeURIComponent(sessionId)}/workspace/diff?${qs}`, undefined, signal);
	}

	workspaceDiffHunk(
		sessionId: string,
		path: string,
		action: "stage" | "unstage" | "revert",
		patch: string,
		scope?: "unstaged" | "staged",
		signal?: AbortSignal,
	) {
		return this.req<{ ok: boolean; path: string; action: "stage" | "unstage" | "revert" }>(
			"POST",
			`/sessions/${encodeURIComponent(sessionId)}/workspace/diff/hunk`,
			{ path, action, patch, ...(scope ? { scope } : {}) },
			signal,
		);
	}

	/**
	 * Subscribe to the global event stream. EventSource cannot set headers, so a one-time ticket goes in the
	 * query string (see `streamCredential`). `after` is the replay cursor; the caller owns reconnects (see AppStore)
	 * because a dropped stream also loses live-only deltas and needs a full resync rather than a replay.
	 */
	subscribe(
		handlers: { onEvent: (e: PipayaEvent, backlogged: boolean) => void; onOpen?: () => void; onError?: () => void; onReset?: () => void },
		after: number,
	): EventSubscription {
		let dead = false;
		let pending: { nonce: string; finish: (live: boolean) => void } | undefined;
		let es: EventSource | null = null;
		let openTimer: ReturnType<typeof setTimeout> | undefined;
		let idleTimer: ReturnType<typeof setTimeout> | undefined;
		let watchdogArmed = false;
		const ctl = new AbortController();
		const openTimeoutMs = this.opts?.streamOpenTimeoutMs ?? DEFAULT_STREAM_OPEN_TIMEOUT_MS;
		const idleTimeoutMs = this.opts?.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS;
		const clearOpenTimer = () => {
			if (openTimer !== undefined) {
				clearTimeout(openTimer);
				openTimer = undefined;
			}
		};
		const clearIdleTimer = () => {
			if (idleTimer !== undefined) {
				clearTimeout(idleTimer);
				idleTimer = undefined;
			}
		};
		const touchIdle = () => {
			if (dead || !watchdogArmed || idleTimeoutMs <= 0) return;
			clearIdleTimer();
			idleTimer = setTimeout(fail, idleTimeoutMs);
		};
		const stop: EventSubscription = () => {
			dead = true;
			clearOpenTimer();
			clearIdleTimer();
			pending?.finish(false);
			ctl.abort();
			es?.close();
		};
		const fail = () => {
			if (dead) return;
			stop();
			handlers.onError?.();
		};
		// A successful fetch (or a heartbeat buffered while suspended) says nothing about this socket.
		// Only a fresh, matching echo on this very EventSource can complete the check successfully.
		const verify = (stream: string, signal: AbortSignal) => new Promise<boolean>((resolve) => {
			if (dead || signal.aborted) return resolve(false);
			pending?.finish(false);
			const nonce = uid();
			const finish = (live: boolean) => {
				if (pending?.finish !== finish) return;
				pending = undefined;
				signal.removeEventListener("abort", abort);
				resolve(live);
			};
			const abort = () => finish(false);
			pending = { nonce, finish };
			signal.addEventListener("abort", abort, { once: true });
			void this.req<{ sent: boolean }>("POST", "/events/probe", { stream, nonce }, this.combineSignals(signal, ctl.signal))
				.then((r) => { if (!r?.sent) finish(false); }, abort);
		});
		// The first ping precedes history and uses the same clock as event.ts. The smallest
		// observed offset also detects frames buffered on a suspended (but still live) socket;
		// a batch of delayed pings must not reset that baseline on wake.
		let openedAt = 0;
		let offset = Infinity;
		const onPing = (m?: MessageEvent) => {
			if (dead) return;
			const ts = Number(m?.data);
			if (Number.isFinite(ts) && ts > 0) {
				openedAt ||= ts;
				offset = Math.min(offset, Date.now() - ts);
			}
			watchdogArmed = true;
			touchIdle();
		};
		const onMessage = (m: MessageEvent) => {
			if (dead) return;
			touchIdle();
			try {
				const e = JSON.parse(m.data) as PipayaEvent;
				const delayed = Date.now() - e.ts - (Number.isFinite(offset) ? offset : 0) > STREAM_BACKLOG_MS;
				handlers.onEvent(e, e.ts < openedAt || delayed);
			} catch {
				/* ignore malformed frame */
			}
		};
		void this.streamCredential(this.combineSignals(ctl.signal, AbortSignal.timeout(12_000))).then((credential) => {
			if (dead) return;
			es = new EventSource(`${this.conn.baseUrl}/events?after=${after}&ping=1&probe=1${handlers.onReset ? "&recovery=1" : ""}&${PROTOCOL_QUERY}=${PROTOCOL_VERSION}&${credential}`);
			if (openTimeoutMs > 0) openTimer = setTimeout(fail, openTimeoutMs);
			es.onopen = () => {
				if (dead) return;
				clearOpenTimer();
				handlers.onOpen?.();
			};
			es.onerror = fail;
			if (handlers.onReset) es.addEventListener("replay_reset", () => {
				if (dead) return;
				stop();
				handlers.onReset?.();
			});
			es.addEventListener("ping", onPing as EventListener);
			es.addEventListener("stream_id", (e) => {
				const stream = (e as MessageEvent<string>).data;
				if (!dead && stream) stop.verify = (signal) => verify(stream, signal);
			});
			es.addEventListener("pong", (e) => {
				if (!pending || (e as MessageEvent<string>).data !== pending.nonce) return;
				onPing();
				pending.finish(true);
			});
			for (const t of EVENT_TYPES) es.addEventListener(t, onMessage as EventListener);
		}, fail);
		return stop;
	}
}

/** Every event name the server can send, shared directly from `server/src/shared/events.ts`. */
// The client also recognizes ACP state when built with an older shared event registry.
export const EVENT_TYPES = [...new Set([...SHARED_EVENT_TYPES, "acp_state" as const])];

/* ---------- helpers for the server list ---------- */

/**
 * The server answered "no such route": it is older than this app and lacks the feature. (A missing *thing*, such as a
 * deleted session, is also a not_found, but its message names the thing; only the unrouted fallback says "route".)
 */
export const isUnsupportedRoute = (e: unknown): boolean => e instanceof ApiError && e.status === 404 && e.code === "not_found" && e.message === "route not found";

/** Browsers word a failed fetch in their own English ("Failed to fetch", "Load failed", "NetworkError…"). */
const RAW_NETWORK = /^(failed to fetch|load failed|networkerror|network request failed|fetch failed)/i;

/** Settings that can hold a model, for translating a provider_in_use error's role ids. */
const ROLE_LABELS: Record<string, string> = {
	compaction: msg("컨텍스트 압축 모델"),
	system: msg("시스템 모델"),
	fallback: msg("폴백 모델"),
	image: msg("이미지 모델"),
};

/**
 * User-facing (Korean) text for anything caught: the one way to show an error to the user. An Error gives its message, a
 * string itself; a bare browser network error becomes the app's own "서버에 연결할 수 없습니다". `fallback` is for a
 * value with no message at all (default: "문제가 발생했습니다").
 */
export function errorText(e: unknown, fallback?: string): string {
	if (e instanceof ApiError) {
		if (e.data?.reason === "model_in_use") {
			const slot = String(e.data.slot);
			const name = slot === "role" ? t("모델 역할 {role}", { role: String(e.data.role) })
				: slot === "endpoint" ? t("이 연결의 기본 모델") : slot === "delegate" ? t("서브에이전트 허용 목록") : t(ROLE_LABELS[slot] ?? slot);
			return t("{name}에서 사용 중인 모델입니다. 해당 설정을 먼저 변경하세요.", { name });
		}
		if (e.data?.reason === "models_changed") return t("다른 곳에서 모델 설정이 변경되어 저장하지 않았습니다. 연결을 다시 열어 확인하세요.");
		if (e.data?.reason === "profiles_changed") return t("그사이 계정 목록이 바뀌어 저장하지 않았습니다. 목록을 확인하고 다시 시도하세요.");
		if (e.data?.reason === "session_budget") return t("대화 토큰 예산에 도달했습니다. /budget으로 예산을 늘리거나 /budget off로 해제하세요.");
		if (e.status === 0) return t("서버에 연결할 수 없습니다");
		if (e.status === 403 && e.code === "admin_only") return t("페어링 기기에서는 서버 정책상 이 작업을 할 수 없습니다. 채팅 승인으로는 풀 수 없으며 서버 소유자가 직접 실행해야 합니다.");
		if (e.status === 403 && e.code === "extension_forbidden") return t("서버 정책상 확장에서는 이 작업을 할 수 없습니다. 앱에서 직접 실행하세요.");
		if (e.status === 401 || e.status === 403) return t("토큰이 거부되었습니다");
		if (e.code === "auth_throttled") return t("잘못된 토큰이 여러 번 들어와 잠시 막혔습니다. 1분 뒤 다시 시도하세요");
		if (isUnsupportedRoute(e)) return t("이 서버는 아직 이 기능을 지원하지 않습니다. 서버를 업데이트하세요");
		if (e.code === "extension_not_removable") return t("이 확장은 삭제할 수 없습니다. 파일을 직접 변경했다면 서버 확장을 다시 불러오세요.");
		if (e.code === "not_found") return t("대상을 찾을 수 없습니다");
		if (e.code === "provider_in_use") {
			const roles = (e.data?.inUse ?? []) as { role: string; model: string }[];
			const names = roles.map((r) => t(ROLE_LABELS[r.role] ?? r.role));
			return names.length ? t("이 연결은 {list}에 쓰이고 있어 삭제할 수 없습니다. 먼저 다른 모델로 바꾸세요", { list: names.join(", ") }) : t("이 연결은 다른 설정에 쓰이고 있어 삭제할 수 없습니다. 먼저 다른 모델로 바꾸세요");
		}
		return localizeError(e.message);
	}
	const raw = e instanceof Error ? e.message : typeof e === "string" ? e : "";
	if (RAW_NETWORK.test(raw.trim())) return t("서버에 연결할 수 없습니다");
	return localizeError(raw) || fallback || t("문제가 발생했습니다");
}

/** Throws if the server is unreachable or rejects the token. `/health` is public, so `/tools` proves the token. */
export async function verifyServer(baseUrl: string, token: string, timeoutMs = 8000): Promise<void> {
	const ctl = new AbortController();
	const timer = setTimeout(() => ctl.abort(), timeoutMs);
	try {
		const api = new Api({ baseUrl, token });
		await api.health(ctl.signal);
		await api.tools(ctl.signal);
	} finally {
		clearTimeout(timer);
	}
}

export function describeConnectError(e: unknown, baseUrl: string): string {
	if (e instanceof ApiError) {
		if (e.status === 401 || e.status === 403) return t("서버가 토큰을 거부했습니다. 토큰을 다시 확인하세요.");
		if (e.code === "auth_throttled") return t("잘못된 토큰이 여러 번 들어와 잠시 막혔습니다. 1분 뒤 다시 시도하세요");
		if (e.status === 0) return t("{url}에 연결할 수 없습니다. 주소와 서버 실행 여부를 확인하세요.", { url: baseUrl });
		return localizeError(e.message);
	}
	if ((e as Error)?.name === "AbortError") return t("서버 응답 시간이 초과되었습니다.");
	if (e instanceof TypeError) return t("{url}에 연결할 수 없습니다. 주소와 서버 실행 여부를 확인하세요.", { url: baseUrl });
	return localizeError((e as Error)?.message ?? "") || t("연결하지 못했습니다.");
}

export interface StableSeedPreview {
	reason?: "unset" | "missing_folder" | "missing_db" | "same_dir";
	available: boolean;
	source?: string;
	counts?: {
		settings: number;
		credentials: number;
		customProviders: number;
		icons?: number;
		extensions: number;
		sharedLogins: number;
	};
	skippedOAuth?: string[];
	lastImportedAt?: string | null;
}

export interface StableSeedImportOptions {
	mode?: "merge" | "overwrite";
	include?: {
		settings?: boolean;
		credentials?: boolean;
		extensions?: boolean;
		sharedLogins?: boolean;
	};
}

export interface StableSeedImportResult {
	icons?: { copied: number; skipped: number; errors: number };
	source: string;
	settings: number;
	credentials: number;
	skippedOAuth: string[];
	extensions: string[];
	sharedLogins: string[];
	errors: string[];
	backupPath?: string;
	restartRecommended: boolean;
}
