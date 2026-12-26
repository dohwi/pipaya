import type { Database } from "bun:sqlite";
import Type, { type Static } from "typebox";
import Value from "typebox/value";
import { badRequest } from "./errors.ts";

/**
 * Voice input (speech to text). The client records audio and sends it here; this server relays it to one
 * OpenAI-compatible transcription endpoint, so the key never reaches a browser and the same code works in the
 * desktop app, on Android and on the web. Audio is passed through memory and never stored.
 *
 * The address, key, model and language are their own settings rather than a chat connection: a transcription
 * endpoint is not a chat model, and gateways often mount it on a path of its own (`/v0/management/audio/transcriptions`).
 */

const KEY = "voice_input";
export const DEFAULT_PATH = "/v1/audio/transcriptions";
/** One recording is at most five minutes of Opus; the cap is generous for that and refuses anything bigger. */
export const MAX_AUDIO_BYTES = 12 * 1024 * 1024;
/** How long the upstream transcription may take. A five-minute recording takes a few seconds. */
export const TIMEOUT_MS = 60_000;

/**
 * How a recording becomes text.
 *  - `file`: the recording is uploaded once it ends, to the transcription endpoint below (any OpenAI-compatible server).
 *  - `realtime`: the microphone streams while the user speaks, through one of the chat connections that serves the
 *    OpenAI Realtime API (`/v1/realtime`), and each phrase lands in the composer as soon as a pause ends it. Keywords and a
 *    short context steer the spelling of names (this mode is where the upstream takes them).
 */
export const VoiceMode = Type.Union([Type.Literal("file"), Type.Literal("realtime")]);
export const DEFAULT_REALTIME_MODEL = "gpt-realtime-2.1";
export const DEFAULT_TRANSCRIBE_MODEL = "gpt-live-transcribe";
/** How far the live model may lag behind speech: lower is sooner, higher spells names more reliably. */
export const LIVE_DELAYS = ["minimal", "low", "medium", "high"] as const;
export const MAX_KEYWORDS = 20;
export const RealtimeSettingsSchema = Type.Object(
	{
		url: Type.String({ maxLength: 500, description: "The Realtime API address, e.g. wss://api.openai.com/v1/realtime (https:// is taken as wss://); empty = not set" }),
		model: Type.String({ maxLength: 100, description: "Realtime session model, sent as the URL's ?model= unless the address already has one" }),
		transcribeModel: Type.String({ maxLength: 100, description: "Transcription model inside the session" }),
		keywords: Type.Array(Type.String({ maxLength: 60 }), { maxItems: MAX_KEYWORDS, description: "Names and terms to spell as written" }),
		prompt: Type.String({ maxLength: 300, description: "A short context for the transcription" }),
	},
	{ additionalProperties: false },
);

export const VoiceSettingsSchema = Type.Object(
	{
		enabled: Type.Boolean({ description: "The microphone button is offered in the composer" }),
		baseUrl: Type.String({ maxLength: 300, description: "Origin of the transcription server, e.g. https://api.openai.com" }),
		path: Type.String({ maxLength: 200, description: `Request path on that server; empty means ${DEFAULT_PATH}` }),
		model: Type.String({ maxLength: 100, description: "Model name as the transcription server takes it; empty sends none" }),
		language: Type.String({ maxLength: 20, description: "Optional language hint (ISO-639-1); empty lets the server decide" }),
		mode: Type.Optional(VoiceMode),
		realtime: Type.Optional(RealtimeSettingsSchema),
	},
	{ additionalProperties: false },
);
export type VoiceSettingsValue = Static<typeof VoiceSettingsSchema>;
export type RealtimeSettingsValue = Static<typeof RealtimeSettingsSchema>;

export const DEFAULT_REALTIME_SETTINGS = (): RealtimeSettingsValue => ({ url: "", model: DEFAULT_REALTIME_MODEL, transcribeModel: DEFAULT_TRANSCRIBE_MODEL, keywords: [], prompt: "" });
export const DEFAULT_VOICE_SETTINGS = (): Required<VoiceSettingsValue> => ({ enabled: false, baseUrl: "", path: "", model: "", language: "", mode: "file", realtime: DEFAULT_REALTIME_SETTINGS() });

/** Settings as stored before the realtime mode existed have neither field: they are the file mode with empty realtime settings. */
export function withDefaults(value: VoiceSettingsValue): Required<VoiceSettingsValue> {
	return { ...value, mode: value.mode ?? "file", realtime: { ...DEFAULT_REALTIME_SETTINGS(), ...value.realtime } };
}

/**
 * The last connection test, as the server remembers it. The test runs here (the key never leaves the server), so its
 * result belongs here too: a phone and a desktop that share one server must agree on whether the microphone works.
 * `ok: null` means no test has run since these settings were saved.
 */
export const VoiceTestResult = Type.Object({
	ok: Type.Union([Type.Boolean(), Type.Null()]),
	/** When the test ran (ms since the epoch), or null. */
	at: Type.Union([Type.Number(), Type.Null()]),
	/** Why it failed, as the failure kind the client explains; null when it passed or never ran. */
	reason: Type.Union([Type.String(), Type.Null()]),
});

export const VoiceSettingsResult = Type.Object({
	canFillCredential: Type.Optional(Type.Boolean({ description: "Supports create-only POST /voice/credential" })),
	settings: VoiceSettingsSchema,
	hasKey: Type.Boolean(),
	/** A key for the realtime mode is stored (it is never sent back). Absent on an older server. */
	hasRealtimeKey: Type.Optional(Type.Boolean()),
	/** The socket the realtime mode would open right now, or null while its address is unset (never includes the key). */
	realtimeEndpoint: Type.Optional(Type.Union([Type.String(), Type.Null()])),
	defaults: VoiceSettingsSchema,
	defaultPath: Type.String(),
	/** The address the audio would go to right now, or null while the settings are incomplete (never includes the key). */
	endpoint: Type.Union([Type.String(), Type.Null()]),
	/** The last connection test, shared by every device on this server. */
	test: VoiceTestResult,
});
export const VoiceSettingsBody = Type.Object(
	{
		settings: VoiceSettingsSchema,
		/** A new key. Absent keeps the stored one; an empty string removes it. */
		apiKey: Type.Optional(Type.String({ maxLength: 400 })),
		/** A new key for the realtime mode, the same way: absent keeps it, empty removes it. */
		realtimeApiKey: Type.Optional(Type.String({ maxLength: 400 })),
	},
	{ additionalProperties: false },
);

/**
 * A request path only: one leading `/`, no scheme, origin, query, fragment, `..` segment, backslash or space.
 * Returns null when the value is not acceptable.
 */
export function parsePath(text: string): string | null {
	const value = text.trim();
	if (!value) return DEFAULT_PATH;
	if (value.length > 200 || !/^\/(?!\/)[A-Za-z0-9._~\-/%:@!$&'()*+,;=]*$/.test(value)) return null;
	if (value.split("/").some((part) => part === "." || part === ".." || /^(%2e)+$/i.test(part))) return null;
	return value;
}

/** The origin of a transcription server: http(s), no credentials, query, fragment or path. Empty is allowed (not set yet). */
export function parseBase(text: string): string | null {
	const value = text.trim();
	if (!value) return "";
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return null;
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") return null;
	if (url.username || url.password || url.search || url.hash || !/^\/*$/.test(url.pathname)) return null;
	return url.origin;
}

/** Where the audio goes: origin + path, or null when the settings are not usable yet. */
export function endpointOf(settings: Pick<VoiceSettingsValue, "baseUrl" | "path">): string | null {
	const base = parseBase(settings.baseUrl);
	const path = parsePath(settings.path);
	if (base === null || path === null || !base) return null;
	try {
		if (new URL(base + path).origin !== base) return null;
	} catch {
		return null;
	}
	return base + path;
}

/** OpenAI's `gpt-transcribe` takes `languages` (a list) instead of `language`, and the two must not be sent together. */
export const usesLanguagesList = (model: string) => model.trim().toLowerCase() === "gpt-transcribe";

/** The stored shape of the last connection test; `reason` is a failure kind the client knows. */
export interface VoiceTest {
	ok: boolean;
	at: number;
	reason: string | null;
}

const TEST_KEY = "voice_input_test";

export class VoiceSettings {
	constructor(private db: Database) {}

	get(): Required<VoiceSettingsValue> {
		const row = this.db.query("SELECT data FROM settings WHERE key = $key").get({ key: KEY }) as { data: string } | null;
		if (!row) return DEFAULT_VOICE_SETTINGS();
		try {
			const parsed: unknown = JSON.parse(row.data);
			return Value.Check(VoiceSettingsSchema, parsed) ? withDefaults(parsed) : DEFAULT_VOICE_SETTINGS();
		} catch {
			return DEFAULT_VOICE_SETTINGS();
		}
	}

	/** Validates and stores; returns what was stored. The key is not part of this row (see `readKey`/`writeKey`). */
	set(next: VoiceSettingsValue): Required<VoiceSettingsValue> {
		const baseUrl = parseBase(next.baseUrl);
		if (baseUrl === null) throw badRequest("baseUrl must be HTTP(S) without embedded credentials, query, fragment or path");
		const path = parsePath(next.path);
		if (path === null) throw badRequest("path must be a request path starting with one /");
		// a client from before the realtime mode sends neither field: it keeps what is stored instead of resetting it
		const before = this.get();
		const rt = next.realtime ?? before.realtime;
		const keywords = [...new Set(rt.keywords.map((k) => k.trim()).filter(Boolean))];
		const url = parseRealtimeUrl(rt.url);
		if (url === null) throw badRequest("realtime.url must be a ws(s) or http(s) address without embedded credentials or fragment");
		const realtime: RealtimeSettingsValue = {
			url,
			model: rt.model.trim() || DEFAULT_REALTIME_MODEL,
			transcribeModel: rt.transcribeModel.trim() || DEFAULT_TRANSCRIBE_MODEL,
			keywords,
			prompt: rt.prompt.trim(),
		};
		const value: Required<VoiceSettingsValue> = {
			enabled: next.enabled, baseUrl, path: path === DEFAULT_PATH ? "" : path, model: next.model.trim(), language: next.language.trim(),
			mode: next.mode ?? before.mode, realtime,
		};
		this.db.query("INSERT INTO settings (key, data) VALUES ($key, $data) ON CONFLICT(key) DO UPDATE SET data = $data").run({ key: KEY, data: JSON.stringify(value) });
		return this.get();
	}

	/**
	 * The last connection test (null before the first one). Kept next to the settings, not on the device: the test runs
	 * on the server, so a phone and a desktop on the same server have to see the same answer.
	 */
	getTest(): VoiceTest | null {
		const row = this.db.query("SELECT data FROM settings WHERE key = $key").get({ key: TEST_KEY }) as { data: string } | null;
		if (!row) return null;
		try {
			const parsed: unknown = JSON.parse(row.data);
			if (!parsed || typeof parsed !== "object") return null;
			const { ok, at, reason } = parsed as Partial<VoiceTest>;
			if (typeof ok !== "boolean" || typeof at !== "number") return null;
			return { ok, at, reason: typeof reason === "string" ? reason : null };
		} catch {
			return null;
		}
	}

	/** Presence only. A row pinned to a different origin must not be confused with an empty slot. */
	credentialState(mode: "file" | "realtime"): "missing" | "configured" | "legacy" | "unusable" {
		const current = this.get();
		const origin = voiceOriginOf(mode === "file" ? endpointOf(current) : realtimeSocketOf(current.realtime));
		const id = mode === "file" ? VOICE_CREDENTIAL_ID : VOICE_REALTIME_CREDENTIAL_ID;
		const row = this.db.query("SELECT data FROM credentials WHERE provider_id = ?").get(id) as { data: string } | null;
		if (!row) return "missing";
		try {
			const value = JSON.parse(row.data);
			if (origin && value?.type === "api_key" && typeof value.key === "string" && value.key.trim()) {
				if (!value.origin) return "legacy";
				if (value.origin === origin) return "configured";
			}
		} catch { /* unreadable is not absent */ }
		return "unusable";
	}

	setTest(test: VoiceTest): void {
		this.db.query("INSERT INTO settings (key, data) VALUES ($key, $data) ON CONFLICT(key) DO UPDATE SET data = $data").run({ key: TEST_KEY, data: JSON.stringify(test) });
	}

	/** A saved address, path, model, language or key makes the old test meaningless: forget it until the next one. */
	clearTest(): void {
		this.db.query("DELETE FROM settings WHERE key = $key").run({ key: TEST_KEY });
	}
}

/**
 * The Realtime API address as stored: ws(s) or http(s) (taken as ws(s)), no credentials or fragment, a query allowed
 * (some gateways route by it). Returns "" for empty and null when it is not acceptable.
 */
export function parseRealtimeUrl(text: string): string | null {
	const value = text.trim();
	if (!value) return "";
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return null;
	}
	if (!["ws:", "wss:", "http:", "https:"].includes(url.protocol)) return null;
	if (url.username || url.password || url.hash) return null;
	if (url.protocol === "http:") url.protocol = "ws:";
	if (url.protocol === "https:") url.protocol = "wss:";
	return url.toString();
}

/** The socket to open: the stored address with `?model=` added unless it names one already. Null while unset. */
export function realtimeSocketOf(rt: Pick<RealtimeSettingsValue, "url" | "model">): string | null {
	const base = parseRealtimeUrl(rt.url);
	if (!base) return null;
	const url = new URL(base);
	if (!url.searchParams.has("model") && rt.model.trim()) url.searchParams.set("model", rt.model.trim());
	return url.toString();
}

/** The realtime mode's own key, apart from the file mode's: the two usually live on different servers. */
export const VOICE_REALTIME_CREDENTIAL_ID = "voice_realtime";

/** The key lives in the credentials table, like provider keys, so it is never part of the settings row the client reads. */
export const VOICE_CREDENTIAL_ID = "voice_input";

export const RESERVED_CREDENTIAL_IDS: ReadonlySet<string> = new Set([VOICE_CREDENTIAL_ID, VOICE_REALTIME_CREDENTIAL_ID]);

export function voiceOriginOf(url: string | null | undefined): string | null {
	if (!url) return null;
	try {
		const u = new URL(url);
		const proto = u.protocol === "wss:" ? "https:" : u.protocol === "ws:" ? "http:" : u.protocol;
		return `${proto}//${u.host.toLowerCase()}`;
	} catch {
		return null;
	}
}
