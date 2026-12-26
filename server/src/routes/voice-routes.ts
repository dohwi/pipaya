import { sniffAudio } from "../audio-file.ts";
import type { FastifyInstance } from "fastify";
import Type from "typebox";
import { clientGone } from "../client-gone.ts";
import type { EventBus } from "../events.ts";
import { badRequest, conflict, HttpError } from "../errors.ts";
import { errors, Ok } from "../schemas.ts";
import type { SqliteCredentialStore } from "../store.ts";
import type { TypeBoxProvider } from "../typebox-provider.ts";
import {
	DEFAULT_PATH, DEFAULT_VOICE_SETTINGS, MAX_AUDIO_BYTES, TIMEOUT_MS, VOICE_CREDENTIAL_ID, VoiceSettingsBody, VoiceSettingsResult,
	VOICE_REALTIME_CREDENTIAL_ID, type VoiceSettings, type VoiceSettingsValue, endpointOf, realtimeSocketOf, usesLanguagesList, voiceOriginOf,
} from "../voice-input.ts";

/** What the transcription endpoint answered, once it is known to be a usable answer. */
export const TranscribeResult = Type.Object({ text: Type.String() });
export const TranscribeTestResult = Type.Object({ text: Type.String(), status: Type.Integer() });

/** The kinds the client turns into a message of its own; anything else is a server error. */
export type VoiceFailure = "not_configured" | "bad_key" | "not_found" | "too_large" | "timeout" | "rate_limited" | "upstream_error" | "bad_response";

/**
 * The failures that mean the settings are wrong (the same list as the client's `CONFIG_FAILURES`): they take the
 * microphone away on every device until the user fixes the settings and tests again.
 */
export const CONFIG_FAILURES: ReadonlySet<string> = new Set(["not_configured", "bad_key", "not_found", "bad_response", "upstream_error"]);

/** An upstream answer that is not a transcription, with the HTTP status the client should see. */
export function failureStatus(kind: VoiceFailure): number {
	switch (kind) {
		case "not_configured":
			return 400;
		case "bad_key":
			return 502;
		case "not_found":
			return 502;
		case "too_large":
			return 413;
		case "timeout":
			return 504;
		case "rate_limited":
			return 429;
		case "bad_response":
			return 502;
		default:
			return 502;
	}
}

/** The HTTP status of an upstream transcription answer, as the failure kind it means. */
export function upstreamFailure(status: number): VoiceFailure {
	if (status === 401 || status === 403) return "bad_key";
	if (status === 404 || status === 405) return "not_found";
	if (status === 413) return "too_large";
	if (status === 408 || status === 504) return "timeout";
	// a quota or rate limit passes by itself; it must not take the microphone away like a wrong setting does
	if (status === 429) return "rate_limited";
	return "upstream_error";
}

/**
 * The upstream's own error sentence, so "the server answered 400" can say why (an unknown model name, a missing
 * account on a gateway). OpenAI and CLIProxyAPI plugins answer `{error: {message}}`, Mistral `{message}` or
 * `{detail}`, some gateways `{error: "..."}`. The key is blanked out in case the upstream echoes it, the text is cut
 * short and never logged; null when there is no readable sentence.
 */
export function upstreamDetail(body: string, key: string): string | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(body);
	} catch {
		return null;
	}
	const record = (value: unknown) => (value && typeof value === "object" ? (value as Record<string, unknown>) : null);
	const root = record(parsed);
	const error = root?.error;
	const candidates = [record(error)?.message, error, root?.message, root?.detail];
	const found = candidates.find((value): value is string => typeof value === "string" && value.trim().length > 0);
	if (!found) return null;
	let text = found.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
	if (key) text = text.split(key).join("…");
	return text.length > 300 ? `${text.slice(0, 299)}…` : text;
}

export interface TranscribeInput {
	settings: VoiceSettingsValue;
	key: string;
	audio: { bytes: Uint8Array; type: string; name: string };
	language?: string;
	signal?: AbortSignal;
	fetchImpl?: typeof fetch;
}

/**
 * Sends one recording to the configured endpoint and returns the text. The key goes into the Authorization header only.
 * Throws an HttpError the client can explain; the upstream body is never logged (it may echo the audio's content).
 */
export async function transcribe(input: TranscribeInput): Promise<string> {
	const endpoint = endpointOf(input.settings);
	if (!endpoint) throw new HttpError(400, "not_configured", "voice input has no server address or path");
	if (!input.key) throw new HttpError(400, "not_configured", "voice input has no API key");
	const form = new FormData();
	form.append("file", new File([input.audio.bytes], input.audio.name, { type: input.audio.type }));
	const model = input.settings.model.trim();
	if (model) form.append("model", model);
	const language = (input.language ?? input.settings.language).trim();
	if (language) form.append(usesLanguagesList(model) ? "languages[]" : "language", language);
	const timeout = AbortSignal.timeout(TIMEOUT_MS);
	const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
	/** Set when this side ended the exchange: that says nothing about the address, the key or the model. */
	const cutOff = () => timeout.aborted ? new HttpError(failureStatus("timeout"), "timeout", "the transcription server did not answer in time")
		: input.signal?.aborted ? new HttpError(499, "aborted", "the client went away") : undefined;
	let response: Response;
	try {
		response = await (input.fetchImpl ?? fetch)(endpoint, {
			method: "POST",
			headers: { authorization: `Bearer ${input.key}` },
			body: form,
			redirect: "error",
			signal,
		});
	} catch (cause) {
		throw cutOff() ?? new HttpError(failureStatus("upstream_error"), "upstream_error", `cannot reach the transcription server (${cause instanceof Error ? cause.name : "error"})`);
	}
	if (!response.ok) {
		const kind = upstreamFailure(response.status);
		const detail = upstreamDetail(await readBoundedText(response, MAX_VOICE_UPSTREAM_BYTES).catch(() => ""), input.key);
		throw new HttpError(failureStatus(kind), kind, `the transcription server answered ${response.status}`, detail ? { detail } : undefined);
	}
	let body: unknown;
	try {
		body = JSON.parse(await readBoundedText(response, MAX_VOICE_UPSTREAM_BYTES));
	} catch {
		throw cutOff() ?? new HttpError(failureStatus("bad_response"), "bad_response", "the transcription server did not answer with JSON");
	}
	const text = (body as { text?: unknown } | null)?.text;
	if (typeof text !== "string") throw new HttpError(failureStatus("bad_response"), "bad_response", "the answer has no text field");
	return text.trim();
}

export { sniffAudio };

const MAX_VOICE_UPSTREAM_BYTES = 1024 * 1024;

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
	if (!response.body) {
		const text = await response.text();
		if (Buffer.byteLength(text) > maxBytes) throw new Error("response too large");
		return text;
	}
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > maxBytes) {
			await reader.cancel().catch(() => {});
			throw new Error("response too large");
		}
		chunks.push(value);
	}
	return Buffer.concat(chunks, total).toString("utf8");
}

/** The audio part of a multipart upload, checked for size and kind. */
export async function audioPart(form: FormData): Promise<{ bytes: Uint8Array; type: string; name: string }> {
	const file = form.get("file");
	if (!(file instanceof File)) throw badRequest("the upload needs a file part named file");
	if (!file.size) throw badRequest("the audio is empty");
	if (file.size > MAX_AUDIO_BYTES) throw new HttpError(413, "too_large", "the recording is too large");
	// The runtime's File has no arrayBuffer() of its own; its stream does (and a zero-byte part is refused above).
	const bytes = new Uint8Array(await new Response(file.stream()).arrayBuffer());
	// The bytes decide: a multipart parser may report the container instead of the audio inside it (Bun turns
	// audio/webm into video/webm) or guess from the file name (application/octet-stream became video/webm), so a
	// known recording container is accepted and anything else is refused, whatever the part claimed. A browser
	// recording always starts with one of these headers.
	const type = sniffAudio(bytes);
	if (!type) throw badRequest("the file is not audio");
	const extension = type.split("/")[1]?.replace(/[^a-z0-9]/g, "") || "webm";
	return { bytes, type, name: `voice.${extension}` };
}

/** The realtime mode's connection test (see `probeRealtime`), given by the app; absent means the mode cannot be tested. */
export type RealtimeProbe = (settings: Required<VoiceSettingsValue>, key: string, signal: AbortSignal) => Promise<void>;

export function registerVoiceRoutes(server: FastifyInstance, settings: VoiceSettings, credentials: SqliteCredentialStore, bus: EventBus, probe?: RealtimeProbe): void {
	const app = server.withTypeProvider<TypeBoxProvider>();
	type PinnedCredential = import("@earendil-works/pi-ai").Credential & { origin?: string };
	const ensureLegacyPin = async (credId: string, savedOrigin: string | null): Promise<void> => {
		const existing = (await credentials.read(credId)) as PinnedCredential | undefined;
		if (existing?.type !== "api_key" || existing.origin) return;
		if (!savedOrigin || !existing.key) {
			await credentials.deleteIf(credId, (c) => c?.type === "api_key" && !(c as { origin?: string }).origin);
			return;
		}
		await credentials.modify(credId, async (cur) => {
			const c = cur as PinnedCredential | undefined;
			if (c?.type !== "api_key" || !c.key || c.origin) return cur;
			return { ...c, origin: savedOrigin } as import("@earendil-works/pi-ai").Credential;
		});
	};
	const readPinnedKey = async (credId: string, targetOrigin: string | null, savedOrigin: string | null): Promise<string> => {
		await ensureLegacyPin(credId, savedOrigin);
		if (!targetOrigin) return "";
		const credential = (await credentials.read(credId)) as PinnedCredential | undefined;
		if (credential?.type !== "api_key" || !credential.key || !credential.origin) return "";
		return credential.origin === targetOrigin ? credential.key : "";
	};
	const keyOf = async (current = settings.get()): Promise<string> => {
		const savedOrigin = voiceOriginOf(endpointOf(settings.get()));
		return readPinnedKey(VOICE_CREDENTIAL_ID, voiceOriginOf(endpointOf(current)), savedOrigin);
	};
	const realtimeKeyOf = async (current = settings.get()): Promise<string> => {
		const savedOrigin = voiceOriginOf(realtimeSocketOf(settings.get().realtime));
		return readPinnedKey(VOICE_REALTIME_CREDENTIAL_ID, voiceOriginOf(realtimeSocketOf(current.realtime)), savedOrigin);
	};
	const view = async () => {
		const current = settings.get();
		const test = settings.getTest();
		return {
			settings: current,
			canFillCredential: true,
			hasKey: (await keyOf(current)).length > 0,
			hasRealtimeKey: (await realtimeKeyOf(current)).length > 0,
			realtimeEndpoint: realtimeSocketOf(current.realtime),
			defaults: DEFAULT_VOICE_SETTINGS(),
			defaultPath: DEFAULT_PATH,
			endpoint: endpointOf(current),
			test: test ? { ok: test.ok, at: test.at, reason: test.reason } : { ok: null, at: null, reason: null },
		};
	};
	app.get("/voice", {
		schema: { response: { 200: VoiceSettingsResult, ...errors(401) } },
		handler: async () => view(),
	});
	// Provisioning and backup imports must not rewrite settings or overwrite a concurrent user edit.
	app.post("/voice/credential", {
		schema: {
			body: Type.Object({
				mode: Type.Union([Type.Literal("file"), Type.Literal("realtime")]),
				endpoint: Type.String({ minLength: 1, maxLength: 2048 }),
				key: Type.String({ minLength: 1, maxLength: 400 }),
			}, { additionalProperties: false }),
			response: { 200: Ok, ...errors(400, 401, 403, 409) },
		},
		handler: async (req) => {
			const { mode, endpoint, key } = req.body;
			const origin = voiceOriginOf(endpoint);
			if (!origin || !key.trim() || key.trim() !== key || /[\r\n\0]/.test(key)) throw badRequest("invalid credential or endpoint");
			const id = mode === "file" ? VOICE_CREDENTIAL_ID : VOICE_REALTIME_CREDENTIAL_ID;
			const pinned: PinnedCredential = { type: "api_key", key, origin };
			const inserted = await credentials.insertIfMissing(id, pinned, () => {
				const current = settings.get();
				return endpoint === (mode === "file" ? endpointOf(current) : realtimeSocketOf(current.realtime));
			}, () => { if (mode === settings.get().mode) settings.clearTest(); });
			if (!inserted) throw conflict("destination changed or credential already stored");
			bus.publish(null, "configuration_updated", { scope: "voice" });
			return { ok: true };
		},
	});
	app.put("/voice", {
		schema: { body: VoiceSettingsBody, response: { 200: VoiceSettingsResult, ...errors(400, 401) } },
		handler: async (req) => {
			const before = settings.get();
			const beforeFileOrigin = voiceOriginOf(endpointOf(before));
			const beforeRtOrigin = voiceOriginOf(realtimeSocketOf(before.realtime));
			// Pin pre-upgrade unpinned keys to their confirmed saved origin BEFORE changing settings.
			await ensureLegacyPin(VOICE_CREDENTIAL_ID, beforeFileOrigin);
			await ensureLegacyPin(VOICE_REALTIME_CREDENTIAL_ID, beforeRtOrigin);

			const saved = settings.set(req.body.settings);
			const nextFileOrigin = voiceOriginOf(endpointOf(saved));
			const nextRtOrigin = voiceOriginOf(realtimeSocketOf(saved.realtime));
			if (req.body.apiKey !== undefined && req.body.apiKey.trim() && !nextFileOrigin) {
				settings.set(before);
				throw new HttpError(400, "invalid_request", "set the transcription server address before saving an API key");
			}
			if (req.body.realtimeApiKey !== undefined && req.body.realtimeApiKey.trim() && !nextRtOrigin) {
				settings.set(before);
				throw new HttpError(400, "invalid_request", "set the Realtime API address before saving an API key");
			}
			if (req.body.apiKey !== undefined) {
				const key = req.body.apiKey.trim();
				if (key) {
					const pinned: PinnedCredential = { type: "api_key", key, origin: nextFileOrigin! };
					await credentials.modify(VOICE_CREDENTIAL_ID, async () => pinned);
				} else await credentials.delete(VOICE_CREDENTIAL_ID);
			}
			if (req.body.realtimeApiKey !== undefined) {
				const key = req.body.realtimeApiKey.trim();
				if (key) {
					const pinned: PinnedCredential = { type: "api_key", key, origin: nextRtOrigin! };
					await credentials.modify(VOICE_REALTIME_CREDENTIAL_ID, async () => pinned);
				} else await credentials.delete(VOICE_REALTIME_CREDENTIAL_ID);
			}
			// any change of address, path, model, language or key invalidates the test
			settings.clearTest();
			bus.publish(null, "configuration_updated", { scope: "voice" });
			return { ...(await view()), settings: saved };
		},
	});
	/**
	 * One recording in, its text out. Multipart (`file`, optional `language`) so the browser's own recording format goes
	 * up as is; the bytes are relayed and dropped, never written anywhere.
	 */
	app.post("/voice/transcribe", {
		bodyLimit: MAX_AUDIO_BYTES + 1024 * 1024,
		schema: { response: { 200: TranscribeResult, ...errors(400, 401, 413, 429, 502, 504) } },
		handler: async (req, reply) => {
			const signal = clientGone(req, reply);
			const form = await multipartOf(req.headers["content-type"], req.body);
			// The upload is checked first: a malformed or non-audio request is the same answer whatever the settings say.
			const audio = await audioPart(form);
			const language = typeof form.get("language") === "string" ? String(form.get("language")).slice(0, 20) : undefined;
			try {
				const text = await transcribe({ settings: settings.get(), key: await keyOf(), audio, language, signal });
				return { text };
			} catch (cause) {
				// A settings problem found while transcribing is a failed test too, so the microphone goes away on every
				// device until the user fixes it (a passing network error leaves the last result alone).
				if (cause instanceof HttpError && CONFIG_FAILURES.has(cause.code)) {
					settings.setTest({ ok: false, at: Date.now(), reason: cause.code });
					bus.publish(null, "configuration_updated", { scope: "voice" });
				}
				throw cause;
			}
		},
	});
	/**
	 * The connection test: a second of silence as a WAV, so a wrong address, key or model is caught before the user
	 * speaks. The result is kept on the server (`voice_input_test`), so every device on this server sees the same
	 * microphone state; a passing or failing test is also published, so another device that is open follows along.
	 */
	app.post("/voice/test", {
		schema: { response: { 200: TranscribeTestResult, ...errors(400, 401, 429, 502, 504) } },
		handler: async (req, reply) => {
			const signal = clientGone(req, reply);
			let text = "";
			const current = settings.get();
			try {
				if (current.mode === "realtime") {
					if (!probe) throw new HttpError(400, "not_configured", "this server cannot test the realtime mode");
					await probe(current, await realtimeKeyOf(), signal);
				} else text = await transcribe({ settings: current, key: await keyOf(), audio: { bytes: SILENCE_WAV, type: "audio/wav", name: "test.wav" }, signal });
			} catch (cause) {
				const reason = cause instanceof HttpError ? cause.code : "upstream_error";
				if (reason === "aborted") throw cause; // the client left: nothing was learned about the settings
				settings.setTest({ ok: false, at: Date.now(), reason });
				bus.publish(null, "configuration_updated", { scope: "voice" });
				throw cause;
			}
			settings.setTest({ ok: true, at: Date.now(), reason: null });
			bus.publish(null, "configuration_updated", { scope: "voice" });
			return { text, status: 200 };
		},
	});
}

/** A multipart body as a FormData, without a multipart dependency: the runtime's own parser reads it. */
export async function multipartOf(contentType: string | undefined, body: unknown): Promise<FormData> {
	if (!contentType?.toLowerCase().startsWith("multipart/form-data")) throw badRequest("the upload must be multipart/form-data");
	if (!(body instanceof Uint8Array)) throw badRequest("the upload body is missing");
	try {
		// The runtime's parser; its FormData type differs from the DOM one only in typings.
		const request = new Request("http://localhost/", { method: "POST", headers: { "content-type": contentType }, body: body as Uint8Array });
		return (await request.formData()) as unknown as FormData;
	} catch {
		throw badRequest("the multipart body is malformed");
	}
}

/** 0.5 s of 16 kHz mono 16-bit silence in a WAV container: an upload every transcription server accepts. */
export const SILENCE_WAV: Uint8Array = (() => {
	const rate = 16_000;
	const samples = rate / 2;
	const bytes = new Uint8Array(44 + samples * 2);
	const view = new DataView(bytes.buffer);
	const ascii = (offset: number, text: string) => { for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i)); };
	ascii(0, "RIFF"); view.setUint32(4, 36 + samples * 2, true); ascii(8, "WAVE");
	ascii(12, "fmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
	view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
	ascii(36, "data"); view.setUint32(40, samples * 2, true);
	return bytes;
})();


