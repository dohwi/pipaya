/**
 * Voice input, client side: the server's settings, the connection test, and the recorder. One small store so the
 * composer button and Settings > Voice read the same state, and a change in Settings shows the button at once.
 *
 * The microphone is enabled only when voice input is configured, usable and no test failed (`voiceState`). The test
 * runs on the server and its result is stored there, so a phone, a desktop and a browser on the same server agree on
 * whether the microphone works; a configuration failure (a rejected key, a wrong path) turns it off again until the
 * user fixes it and tests, and a passing network hiccup leaves it on, so a lost packet does not hide the button.
 */
import { Api, ApiError, transcribeTimeoutMs, type VoiceSettings, type VoiceView } from "./api";
import { app } from "./store.svelte";
import { sendLocked } from "./composer/send-lock.svelte";
import { t } from "./i18n";
import { isVoiceKeyEvent } from "./keys";
import { isTerminalId } from "./terminal";
import { swallowClick } from "./press-menu";
import { microphonePromptOpen, restoredMicFocus, windowsMicrophone } from "./microphone";
import { mediaDuck } from "./media-duck";
import { REC_START_MS, routeSettleMs } from "./sound";
import { capturePcm, PhraseList, realtimeSocketUrl, type RealtimeMessage } from "./voice-realtime";
import {
	AVAILABILITY_TEXT, MAX_RECORD_MS, MAX_UPLOAD_BYTES, MIN_RECORD_MS, FAILURE_TEXT, failureHasFix, failureTone, isConfigFailure, micAvailability, micFailure, pickMimeType, upstreamDetail,
	PressToTalk, serverFailure, voiceState, type VoiceFailure, type VoiceState,
} from "./voice";

/**
 * What the last connection test concluded, as the server keeps it (null when no test has run since the settings were
 * saved). `reason` is a failure kind (`VoiceFailure`), not a sentence, so each device says it in its own language.
 */
export type Tested = { at: number; ok: boolean; reason?: VoiceFailure };

/**
 * Voice input settings and connection-test state for one server (`VoiceRemote`), shared by the active server's `voice`
 * store and any other server opened inside Settings.
 */
export class VoiceRemote {
	settings = $state<VoiceSettings>({ enabled: false, baseUrl: "", path: "", model: "", language: "" });
	/** Realtime mode: the server relays the microphone to a chat connection's Realtime API, phrase by phrase. */
	get realtime() {
		return this.settings.mode === "realtime";
	}
	hasKey = $state(false);
	hasRealtimeKey = $state(false);
	realtimeEndpoint = $state<string | null>(null);
	endpoint = $state<string | null>(null);
	/** The settings came from the server at least once. */
	loaded = $state(false);
	loading = $state(false);
	/** The last connection test: `null` = not run since these settings were saved. */
	tested = $state<Tested | null>(null);
	testing = $state(false);
	/** Why the microphone cannot work in this browser at all (`insecure`, `unsupported`), or null. */
	availability = $state<"insecure" | "unsupported" | null>(null);

	protected api: Api | null = null;
	/** The server these settings came from, so switching servers clears what the other one had. */
	private lastServer = "";
	/** Monotonic counter so a slow load from an earlier server or before a save never overwrites newer state. */
	private loadSeq = 0;

	/** Called when the open server changes, reconnects/upgrades, or another device saved the settings: read its voice settings. */
	async load(api: Api | null, serverKey: string) {
		this.api = api;
		const seq = ++this.loadSeq;
		if (serverKey !== this.lastServer) {
			this.lastServer = serverKey;
			this.settings = { enabled: false, baseUrl: "", path: "", model: "", language: "" };
			this.hasKey = false;
			this.hasRealtimeKey = false;
			this.realtimeEndpoint = null;
			this.endpoint = null;
			this.loaded = false;
			this.tested = null;
		}
		if (!api) {
			this.loading = false;
			return;
		}
		this.loading = true;
		try {
			const view = await api.voice(AbortSignal.timeout(5000));
			if (seq !== this.loadSeq) return;
			this.apply(view);
		} catch {
			/* offline: keep what is shown, the settings screen says the server could not be read */
		} finally {
			if (seq === this.loadSeq) this.loading = false;
		}
	}

	/**
	 * Takes the server's answer. The settings are applied first and on their own: an older server (before the test
	 * moved into its database) answers without `test`, and an exception on that one field used to throw away the whole
	 * answer — the pane stayed empty and the microphone stayed hidden although everything was configured.
	 */
	protected apply(view: VoiceView) {
		this.settings = view.settings;
		this.hasKey = view.hasKey;
		this.hasRealtimeKey = view.hasRealtimeKey ?? false;
		this.realtimeEndpoint = view.realtimeEndpoint ?? null;
		this.endpoint = view.endpoint;
		this.tested = readTest(view.test);
		this.loaded = true;
	}

	get state(): VoiceState {
		return voiceState({
			enabled: this.settings.enabled,
			// a local Realtime server may need no key, so the address alone makes it usable
			usable: this.realtime ? !!this.realtimeEndpoint : !!this.endpoint && this.hasKey,
			// a test that has not run yet is not a failure: the settings alone are enough to try the microphone
			failed: this.tested?.ok === false,
			available: this.availability === null,
		});
	}

	/** Why the microphone cannot be used, or null when it is fine. Shown in voice settings. */
	get blockedReason(): string | null {
		if (this.availability) return t(AVAILABILITY_TEXT[this.availability]);
		if (!this.settings.enabled) return null;
		if (this.realtime) {
			if (!this.realtimeEndpoint) return t("실시간 변환 서버 주소를 입력하세요.");
		} else {
			if (!this.settings.baseUrl) return t("변환 서버 주소를 입력하세요.");
			if (!this.hasKey) return t("변환 API 키를 입력하세요.");
		}
		// only a test that failed blocks it; an untested setup is offered and the first recording reports the problem
		if (this.tested && !this.tested.ok) return (this.tested.reason && FAILURE_TEXT[this.tested.reason] && t(FAILURE_TEXT[this.tested.reason])) || t("연결 확인에 실패했습니다.");
		return null;
	}

	async save(next: VoiceSettings, apiKey: string | undefined, realtimeApiKey?: string): Promise<string | null> {
		if (!this.api) return t("서버에 연결할 수 없습니다");
		this.loadSeq++;
		try {
			// the server forgets the old test with the new settings, and answers with the cleared state
			const view = await this.api.saveVoice(next, apiKey, undefined, realtimeApiKey);
			this.apply(view);
			return null;
		} catch (cause) {
			return cause instanceof ApiError ? cause.message : t("저장하지 못했습니다");
		}
	}

	/** The connection test: a second of silence through the server to the configured endpoint. */
	async test(): Promise<{ ok: boolean; message: string }> {
		if (!this.api) return { ok: false, message: t("서버에 연결할 수 없습니다") };
		this.testing = true;
		this.loadSeq++;
		try {
			const result = await this.api.testVoice();
			// An empty transcript is a pass: silence has nothing to say, and the answer was well formed.
			this.tested = { at: Date.now(), ok: true };
			return { ok: true, message: result.text ? t("연결되었습니다: {text}", { text: result.text }) : t("연결되었습니다. 입력창에서 마이크를 사용할 수 있습니다.") };
		} catch (cause) {
			const failure = cause instanceof ApiError ? serverFailure(cause.code) : "network";
			this.tested = { at: Date.now(), ok: false, reason: failure };
			const detail = cause instanceof ApiError ? upstreamDetail(cause.data) : null;
			return { ok: false, message: detail ? t("{text} (서버 응답: {detail})", { text: t(FAILURE_TEXT[failure]), detail }) : t(FAILURE_TEXT[failure]) };
		} finally {
			this.testing = false;
		}
	}
}

/** Realtime mode: at most this much audio (30 s of 24 kHz PCM16) waits for the ticket and the handshake. */
const MAX_EARLY_BYTES = 30 * 48_000;

class VoiceStore extends VoiceRemote {
	/** A recording is running (the pill shows the time). */
	recording = $state(false);
	transcribing = $state(false);
	/** The last failure, shown in the pill and as a toast; cleared when the next recording starts. */
	failure = $state<VoiceFailure | null>(null);
	/** Seconds recorded so far, for the pill. */
	elapsed = $state(0);

	private recorder: MediaRecorder | null = null;
	private chunks: Blob[] = [];
	private startedAt = 0;
	/** The running transcription's controller, so its cancel can stop the request. */
	private transcribeAbort: AbortController | null = null;
	/** When the transcription began (performance.now), for the panel's elapsed clock. */
	transcribeStartedAt = 0;
	private timer: ReturnType<typeof setInterval> | undefined;
	private stream: MediaStream | null = null;
	/** Realtime mode: the socket to the server and the microphone tap that feeds it. */
	private socket: WebSocket | null = null;
	private stopCapture: (() => void) | null = null;
	private realtimeOpenTimer: ReturnType<typeof setTimeout> | undefined;
	private realtimeStopTimer: ReturnType<typeof setTimeout> | undefined;
	private realtimeStopOnOpen = false;
	/** Realtime mode: counts sessions, so one that waits for its ticket can tell that it was cancelled. */
	private realtimeRun = 0;
	/** Realtime mode: phrases that landed in the composer during this recording (0 at the end = nothing was heard). */
	private phrases = 0;
	/** The microphone is being opened (a permission prompt may be up); `recording` follows once it is. */
	private opening = $state(false);
	/** A stop or cancel came while the microphone was still opening: close it as soon as it opens instead of recording. */
	private stopRequested = false;
	private waitingForDevice = false;
	private promptOnBlur: Promise<boolean> | null = null;

	private async finishDeviceWait() {
		this.waitingForDevice = false;
		const prompt = this.promptOnBlur;
		this.promptOnBlur = null;
		if (prompt && !(await prompt)) this.stopRequested = true;
		// A tap may have ended before blur. Direct keyboard activation has no PressToTalk at all.
		if (!this.stopRequested && windowsMicrophone() && !(await restoredMicFocus())) this.stopRequested = true;
	}

	/** Native Allow explicitly starts a toggle recording. Ordinary blur and all explicit stops still win. */
	pressBlur() {
		if (!this.waitingForDevice || !windowsMicrophone()) return this.stop();
		this.promptOnBlur = microphonePromptOpen();
	}
	/** The pane the recording belongs to: the text goes back into that composer. */
	paneId = $state<string | null>(null);
	/** Locked mode for the active recording so mid-recording settings sync never misroutes stop()/cancel(). */
	private activeMode: "file" | "realtime" | null = null;
	private trackEndedCleanup: (() => void) | null = null;

	/** Whether the browser can record at all; computed once, when the app starts. */
	probe() {
		const secure = typeof window !== "undefined" && (window.isSecureContext || location.protocol === "https:" || location.protocol === "tauri:");
		const hasRecorder = typeof MediaRecorder !== "undefined";
		const hasGetUserMedia = typeof navigator !== "undefined" && typeof navigator.mediaDevices?.getUserMedia === "function";
		const state = micAvailability(secure, hasRecorder, hasGetUserMedia);
		this.availability = state === "ok" ? null : state;
	}

	/** Recording, or the microphone is still being opened for a recording. */
	get busy() {
		return this.recording || this.opening;
	}

	/** The button records right now (on, configured and this browser can open a microphone). */
	get ready() {
		return this.state === "ready";
	}

	/**
	 * Whether the voice shortcut takes its key from a focused text field or terminal ("voice shortcut in inputs"). Only
	 * while a press can actually record or stop one, so with voice input off or unusable the key still types.
	 */
	takesKeyInInputs(e: { code: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean }) {
		return app.prefs.voiceKeyInInputs && (this.ready || this.busy) && isVoiceKeyEvent(e, app.prefs.bindings);
	}

	/** Starts recording into `paneId`. Returns a failure kind when the microphone could not be opened. */
	async start(paneId: string): Promise<VoiceFailure | null> {
		// A terminal has no composer to receive a transcript. Never record into
		// a different pane or forward dictated text to the shell.
		if (isTerminalId(paneId)) {
			app.toast(t("음성 입력을 시작하려면 대화 입력창을 선택하세요."), "info", paneId);
			return null;
		}
		if (sendLocked(app.serverId, paneId || null, app.workdir)) return null;
		if (this.recording || this.opening || this.transcribing) return null;
		this.failure = null;
		this.paneId = paneId;
		this.opening = true;
		this.stopRequested = false;
		this.promptOnBlur = null;
		this.waitingForDevice = true;
		const api = this.api, server = app.serverId, active = app.activeId;
		const stale = () => this.stopRequested || this.api !== api || app.serverId !== server || app.activeId !== active
			|| (windowsMicrophone() && !document.hasFocus());
		let stream: MediaStream;
		try {
			stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
		} catch (cause) {
			this.waitingForDevice = false;
			this.opening = false;
			if (stale()) return null;
			const failure = micFailure(cause);
			this.fail(failure);
			return failure;
		}
		await this.finishDeviceWait();
		// The microphone is open: say so, and start recording once the cue has rung, so it is not in the recording.
		// The cue follows the notification sound setting (off: no cue, no wait).
		if (app.prefs.soundOn && !stale()) {
			const settle = routeSettleMs();
			if (settle) await new Promise((resolve) => setTimeout(resolve, settle));
			if (!stale()) {
				app.prefs.cue("recStart");
				await new Promise((resolve) => setTimeout(resolve, REC_START_MS));
			}
		}
		this.opening = false;
		// let go (or cancelled) while the permission prompt or the cue was up: nothing of what was meant to be said got recorded
		if (stale()) {
			this.stopRequested = false;
			for (const track of stream.getTracks()) track.stop();
			return null;
		}
		if (this.realtime) return this.startRealtime(stream);
		const mimeType = pickMimeType((type) => MediaRecorder.isTypeSupported(type));
		let recorder: MediaRecorder;
		try {
			recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
		} catch {
			for (const track of stream.getTracks()) track.stop();
			this.fail("micFailed");
			return "micFailed";
		}
		this.stream = stream;
		this.recorder = recorder;
		this.activeMode = "file";
		this.chunks = [];
		recorder.ondataavailable = (e) => { if (e.data.size) this.chunks.push(e.data); };
		recorder.onstop = () => { void this.finish(); };
		recorder.onerror = () => {
			if (this.recorder !== recorder) return;
			this.recording = false;
			this.activeMode = null;
			clearInterval(this.timer);
			this.timer = undefined;
			this.recorder = null;
			this.discard(recorder);
			this.fail("micFailed");
		};
		this.watchTrackEnded(stream);
		try {
			recorder.start();
		} catch {
			this.activeMode = null;
			this.recorder = null;
			this.discard(recorder);
			this.fail("micFailed");
			return "micFailed";
		}
		this.recording = true;
		if (app.prefs.voiceDuckMedia) void mediaDuck.acquire(app.prefs.voiceDuckLevel);
		this.startedAt = performance.now();
		this.elapsed = 0;
		this.timer = setInterval(() => {
			this.elapsed = performance.now() - this.startedAt;
			if (this.elapsed >= MAX_RECORD_MS) this.stop();
		}, 200);
		return null;
	}

	/**
	 * Realtime mode: the microphone streams to the server while the user speaks, and every phrase the Realtime API
	 * finishes (at a pause) goes into the composer at once. Stopping sends what is left as the last phrase.
	 */
	private async startRealtime(stream: MediaStream): Promise<VoiceFailure | null> {
		const api = this.api;
		if (!api) {
			for (const track of stream.getTracks()) track.stop();
			this.fail("network");
			return "network";
		}
		this.stream = stream;
		this.activeMode = "realtime";
		this.realtimeStopOnOpen = false;
		const run = ++this.realtimeRun;
		this.phrases = 0;
		this.recording = true;
		this.watchTrackEnded(stream);
		if (app.prefs.voiceDuckMedia) void mediaDuck.acquire(app.prefs.voiceDuckLevel);
		this.startedAt = performance.now();
		this.elapsed = 0;
		this.timer = setInterval(() => {
			this.elapsed = performance.now() - this.startedAt;
			if (this.elapsed >= MAX_RECORD_MS) this.stop();
		}, 200);
		// The microphone is live from the first moment: what is said while the ticket and the handshake take their time is
		// held back and sent first once the socket is open.
		let socket: WebSocket | null = null;
		const earlyAudio: ArrayBuffer[] = [];
		let earlyBytes = 0;
		try {
			this.stopCapture = capturePcm(stream, (pcm) => {
				if (!this.recording) return;
				if (socket?.readyState === WebSocket.OPEN) {
					socket.send(pcm.buffer);
				} else if ((!socket || socket.readyState === WebSocket.CONNECTING) && earlyBytes + pcm.byteLength <= MAX_EARLY_BYTES) {
					const copy = pcm.slice().buffer;
					earlyAudio.push(copy);
					earlyBytes += copy.byteLength;
				}
			});
		} catch {
			this.endRealtime();
			this.fail("micFailed");
			return "micFailed";
		}
		let credential: string;
		try {
			credential = await api.streamCredential();
		} catch {
			if (this.realtimeRun !== run) return null;
			this.endRealtime();
			this.fail("network");
			return "network";
		}
		if (this.realtimeRun !== run) return null; // cancelled while the ticket was on its way
		try {
			socket = this.openRealtime(new WebSocket(realtimeSocketUrl(api.baseUrl, credential, this.settings.language)), earlyAudio);
		} catch {
			this.endRealtime();
			this.fail("network");
			return "network";
		}
		return null;
	}

	/** Realtime mode: takes over a socket that is being opened. `held` is the audio from before it is open. */
	private openRealtime(socket: WebSocket, held: ArrayBuffer[]): WebSocket {
		socket.binaryType = "arraybuffer";
		this.socket = socket;
		const paneId = this.paneId;
		const heard = new PhraseList();
		let failed = false;
		this.realtimeOpenTimer = setTimeout(() => {
			if (this.socket !== socket || socket.readyState === WebSocket.OPEN) return;
			failed = true;
			this.endRealtime();
			this.fail("network");
		}, 12_000);
		socket.onopen = () => {
			if (this.socket !== socket) return;
			clearTimeout(this.realtimeOpenTimer);
			this.realtimeOpenTimer = undefined;
			for (const chunk of held.splice(0)) socket.send(chunk);
			if (this.realtimeStopOnOpen) {
				this.realtimeStopOnOpen = false;
				socket.send(JSON.stringify({ type: "stop" }));
				this.armRealtimeStopTimeout(socket);
			}
		};
		socket.onmessage = (m) => {
			let msg: RealtimeMessage;
			try {
				msg = JSON.parse(String(m.data)) as RealtimeMessage;
			} catch {
				return;
			}
			if (msg.type === "delta" || msg.type === "phrase") {
				// every word as it comes: the composer redraws what was heard so far after the text it started with
				if (heard.apply(msg)) app.liveText = { paneId: paneId ?? "", text: heard.text };
				if (msg.type === "phrase" && msg.text) this.phrases++;
			} else if (msg.type === "error") {
				failed = true;
				this.endRealtime();
				this.fail(serverFailure(msg.code), msg.message);
			} else if (msg.type === "done") {
				const count = this.phrases || (heard.text ? 1 : 0);
				this.endRealtime();
				if (!count && !failed) this.fail("empty");
			}
		};
		socket.onclose = () => {
			if (this.socket !== socket) return;
			const wasLive = this.recording || this.transcribing;
			this.endRealtime();
			if (wasLive && !failed) this.fail("network");
		};
		return socket;
	}

	/** Bound waiting for the server's final `done` frame after `stop` so a half-open socket never locks the composer. */
	private armRealtimeStopTimeout(socket: WebSocket) {
		clearTimeout(this.realtimeStopTimer);
		this.realtimeStopTimer = setTimeout(() => {
			if (this.socket !== socket) return;
			this.endRealtime();
			this.fail("timeout");
		}, 20_000); // the server may take 10 s to open its session and 8 s for the last phrase
	}

	/** Realtime mode: everything of this session is over (done, failed or cancelled). */
	private endRealtime() {
		app.liveText = null;
		this.recording = false;
		this.transcribing = false;
		this.activeMode = null;
		this.realtimeRun++;
		this.realtimeStopOnOpen = false;
		clearInterval(this.timer);
		this.timer = undefined;
		clearTimeout(this.realtimeOpenTimer);
		this.realtimeOpenTimer = undefined;
		clearTimeout(this.realtimeStopTimer);
		this.realtimeStopTimer = undefined;
		this.stopCapture?.();
		this.stopCapture = null;
		const socket = this.socket;
		this.socket = null;
		if (socket) {
			socket.onopen = socket.onmessage = socket.onclose = null;
			if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) socket.close(1000);
		}
		this.releaseStream();
	}

	/** The "stopped" cue, once the audio route has settled; skipped if the next recording has already begun by then. */
	private cueStop() {
		const settle = routeSettleMs();
		if (!settle) return app.prefs.cue("recStop");
		setTimeout(() => {
			if (!this.busy) app.prefs.cue("recStop");
		}, settle);
	}

	/** Stops recording; what was recorded is transcribed and inserted into the composer it started from. */
	stop() {
		if (this.opening) this.stopRequested = true;
		if (!this.recording) return;
		if (this.activeMode === "realtime" || this.socket) {
			// realtime: the microphone stops now; the last phrase is still on its way, so the row says so until "done"
			this.recording = false;
			clearInterval(this.timer);
			this.timer = undefined;
			this.stopCapture?.();
			this.stopCapture = null;
			this.releaseStream();
			this.cueStop();
			const socket = this.socket;
			if (!socket || socket.readyState === WebSocket.CONNECTING) {
				// Released push-to-talk before the socket was open: the held audio and the stop go out once it is, instead of being dropped.
				this.transcribing = true;
				this.transcribeStartedAt = performance.now();
				this.realtimeStopOnOpen = true;
				return;
			}
			if (socket.readyState !== WebSocket.OPEN) return this.endRealtime();
			this.transcribing = true;
			this.transcribeStartedAt = performance.now();
			socket.send(JSON.stringify({ type: "stop" }));
			this.armRealtimeStopTimeout(socket);
			return;
		}
		this.recording = false;
		this.activeMode = null;
		clearInterval(this.timer);
		this.timer = undefined;
		const duration = performance.now() - this.startedAt;
		const recorder = this.recorder;
		this.recorder = null;
		if (duration < MIN_RECORD_MS) {
			this.discard(recorder);
			this.cueStop();
			this.fail("tooShort");
			return;
		}
		try {
			if (recorder && recorder.state !== "inactive") recorder.stop();
		} finally {
			void mediaDuck.release();
		}
		this.cueStop(); // after the recorder stopped, so the cue is not in the recording
	}

	/** Throws the recording away (the pill's cancel). Realtime: the phrases already in the composer stay, the rest is dropped. */
	cancel() {
		if (this.opening) this.stopRequested = true;
		if (!this.recording) return;
		if (this.activeMode === "realtime" || this.socket) {
			this.endRealtime();
			this.cueStop();
			return;
		}
		this.recording = false;
		this.activeMode = null;
		clearInterval(this.timer);
		this.timer = undefined;
		const recorder = this.recorder;
		this.recorder = null;
		this.discard(recorder);
		this.cueStop();
	}

	/**
	 * Ends a recording without transcribing it. `stop()` still hands over the last chunk (`dataavailable`) and then
	 * `onstop` uploads it, so the handlers go first; emptying `chunks` alone let a cancelled recording be transcribed.
	 */
	private discard(recorder: MediaRecorder | null) {
		try {
			if (recorder) {
				recorder.ondataavailable = null;
				recorder.onstop = null;
				recorder.onerror = null;
				if (recorder.state !== "inactive") recorder.stop();
			}
		} catch {
			/* ignore stop errors on already-failed recorders */
		} finally {
			this.chunks = [];
			this.releaseStream();
		}
	}

	/** The recording is over: upload it and hand the text to the composer. */
	private async finish() {
		this.recording = false;
		this.activeMode = null;
		clearInterval(this.timer);
		this.timer = undefined;
		const chunks = this.chunks;
		this.chunks = [];
		this.releaseStream();
		if (!chunks.length) return;
		const blob = new Blob(chunks, { type: chunks[0]!.type || "audio/webm" });
		if (blob.size > MAX_UPLOAD_BYTES) return this.fail("tooBig");
		if (!this.api) return this.fail("network");
		const paneId = this.paneId;
		this.transcribing = true;
		this.transcribeStartedAt = performance.now();
		const abort = new AbortController();
		this.transcribeAbort = abort;
		let timedOut = false;
		// not AbortSignal.timeout/any: older webviews lack them
		// A moment before the request's own deadline, which could not be told from a network failure.
		const limit = setTimeout(() => { timedOut = true; abort.abort(); }, transcribeTimeoutMs(blob.size) - 1_000);
		try {
			const text = await this.api.transcribe(blob, this.settings.language, abort.signal);
			if (!text.trim()) return this.fail("empty");
			// "" is the new-chat composer: the text goes there, and a fresh chat becomes a pane when it is sent.
			app.insertIntoComposer(paneId ?? "", text.trim());
		} catch (cause) {
			// the user's own cancel is an answer, not a failure: no chip, no toast
			if (abort.signal.aborted && !timedOut) return;
			const failure = timedOut ? "timeout" : cause instanceof ApiError ? serverFailure(cause.code) : (cause as Error)?.name === "AbortError" ? "aborted" : "network";
			this.fail(failure, cause instanceof ApiError ? upstreamDetail(cause.data) : null);
		} finally {
			clearTimeout(limit);
			this.transcribeAbort = null;
			this.transcribing = false;
		}
	}

	/** Gives up on the transcription in flight (the panel's cancel): nothing is inserted. */
	cancelTranscribe() {
		if (this.activeMode === "realtime") return this.endRealtime();
		this.transcribeAbort?.abort();
	}

	/** Stops and cleans up if the OS revokes or unplugs the microphone mid-recording. */
	private watchTrackEnded(stream: MediaStream) {
		this.trackEndedCleanup?.();
		const tracks = stream.getAudioTracks();
		const onEnded = () => {
			if (this.stream !== stream || !this.recording) return;
			if (this.activeMode === "realtime") {
				this.endRealtime();
			} else {
				this.recording = false;
				this.activeMode = null;
				clearInterval(this.timer);
				this.timer = undefined;
				const rec = this.recorder;
				this.recorder = null;
				this.discard(rec);
			}
			this.fail("micFailed");
		};
		for (const track of tracks) track.addEventListener?.("ended", onEnded);
		this.trackEndedCleanup = () => {
			for (const track of tracks) track.removeEventListener?.("ended", onEnded);
		};
	}

	private releaseStream() {
		this.trackEndedCleanup?.();
		this.trackEndedCleanup = null;
		for (const track of this.stream?.getTracks() ?? []) track.stop();
		this.stream = null;
		void mediaDuck.release();
	}

	/** The live microphone stream while recording, for the pill's waveform. */
	analyserStream(): MediaStream | null {
		return this.recording ? this.stream : null;
	}

	/** Records a failure: the pill says it, and a settings problem also takes the button away until it is fixed. */
	fail(failure: VoiceFailure, detail: string | null = null) {
		this.failure = failure;
		// severity: nothing heard or too short is a nudge (warn); a rejected key, a timeout, a server error is an error,
		// and a settings problem carries the way to Settings > Voice
		const tone = failure === "micDenied" ? "info" : failureTone(failure);
		const fix = failure === "micDenied" ? { label: t("마이크 권한"), run: () => app.openSettings("input") }
			: failureHasFix(failure) ? { label: t("설정에서 고치기"), run: () => app.openSettings("voice") } : undefined;
		const text = detail ? t("{text} (서버 응답: {detail})", { text: t(FAILURE_TEXT[failure]), detail }) : t(FAILURE_TEXT[failure]);
		app.toast(text, tone, this.paneId ?? undefined, fix);
		// The server records a settings failure it finds itself (see POST /voice/transcribe), so every device hides the
		// microphone at once; here the local state follows without a round trip.
		if (isConfigFailure(failure)) this.tested = { at: Date.now(), ok: false, reason: failure };
	}

	clearFailure() {
		this.failure = null;
	}
}

/** The server's `test` field, or null when it is missing (an older server) or says no test has run. */
function readTest(test: VoiceView["test"] | undefined): Tested | null {
	if (!test || typeof test !== "object") return null;
	if (typeof test.ok !== "boolean" || typeof test.at !== "number") return null;
	return { ok: test.ok, at: test.at, reason: (test.reason as VoiceFailure | null) ?? undefined };
}

export const voice = new VoiceStore();

/** The voice shortcut's press (see `onShortcut` / `onShortcutUpCapture`): it records into the open pane. */
export const voiceKeyPress = new PressToTalk({ busy: () => voice.busy, start: () => voice.start(app.activeId ?? ""), stop: () => voice.stop(), blur: () => voice.pressBlur() });

/** The composer the microphone button was pressed in. */
let buttonPane = "";
const buttonPress = new PressToTalk({ busy: () => voice.busy, start: () => voice.start(buttonPane), stop: () => voice.stop(), blur: () => voice.pressBlur() });

/**
 * The microphone button went down. The press is followed here, on the window, not on the button: the button leaves the
 * page as soon as recording starts (the toolbar row becomes the recording row), so its own pointerup never comes.
 * While the press lasts a long-press context menu is held off, and the click that follows the lift is swallowed so it
 * cannot land on the recording row's buttons that took the button's place. A touch also ends on the button itself: a
 * touch's events keep going to the node it began on even after that node left the page (iOS sends `touchend` only
 * there), so whichever of the two arrives first ends the press.
 */
export function pressMic(e: PointerEvent, paneId: string) {
	if (buttonPress.active || !voice.ready) return;
	voice.clearFailure();
	buttonPane = paneId;
	const id = e.pointerId;
	const node = e.currentTarget as HTMLElement | null;
	const noMenu = (ev: Event) => ev.preventDefault();
	const off = () => {
		node?.removeEventListener("touchend", touchEnd);
		node?.removeEventListener("touchcancel", touchEnd);
		window.removeEventListener("pointerup", end, true);
		window.removeEventListener("pointercancel", end, true);
		window.removeEventListener("blur", lost);
		window.removeEventListener("contextmenu", noMenu, true);
	};
	const end = (ev: PointerEvent) => {
		if (ev.pointerId !== id) return;
		off();
		if (ev.type === "pointerup") {
			buttonPress.up();
			swallowClick();
		} else buttonPress.cancel();
	};
	const touchEnd = (ev: TouchEvent) => {
		off();
		if (ev.type === "touchend") {
			buttonPress.up();
			swallowClick();
		} else buttonPress.cancel();
	};
	const lost = () => {
		off();
		buttonPress.blur();
	};
	if (e.pointerType === "touch") {
		node?.addEventListener("touchend", touchEnd);
		node?.addEventListener("touchcancel", touchEnd);
	}
	window.addEventListener("pointerup", end, true);
	window.addEventListener("pointercancel", end, true);
	window.addEventListener("blur", lost);
	window.addEventListener("contextmenu", noMenu, true);
	buttonPress.down();
}
