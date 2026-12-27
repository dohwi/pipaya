import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Window } from "happy-dom";
import { compileModule } from "svelte/compiler";
import ts from "typescript";
import {
	DEFAULT_VOICE_DUCK_LEVEL,
	MAX_VOICE_DUCK_LEVEL,
	MIN_VOICE_DUCK_LEVEL,
	MediaDuckController,
	PageMediaDucker,
	detectMediaDuckCapability,
	effectiveVolumeEpsilon,
	parseVoiceDuckLevel,
	parseVoiceDuckMedia,
	type MediaDuckBackend,
} from "../src/lib/media-duck";
import { queryWords, searchSettings } from "../src/lib/settings-search";

function deferred() {
	let resolve!: () => void;
	let reject!: (err: unknown) => void;
	const promise = new Promise<void>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

describe("voice ducking preference parsers and capability detection", () => {
	test("parseVoiceDuckMedia accepts only strict boolean true", () => {
		expect(parseVoiceDuckMedia(true)).toBe(true);
		for (const bad of [false, 0, 1, "", "true", null, undefined, {}]) {
			expect(parseVoiceDuckMedia(bad)).toBe(false);
		}
	});

	test("parseVoiceDuckLevel preserves falsy 0, clamps bounds, and falls back on invalid inputs", () => {
		expect(parseVoiceDuckLevel(0)).toBe(0);
		expect(parseVoiceDuckLevel(MIN_VOICE_DUCK_LEVEL)).toBe(0);
		expect(parseVoiceDuckLevel(25)).toBe(25);
		expect(parseVoiceDuckLevel(MAX_VOICE_DUCK_LEVEL)).toBe(80);
		expect(parseVoiceDuckLevel(-15)).toBe(0);
		expect(parseVoiceDuckLevel(120)).toBe(80);
		expect(parseVoiceDuckLevel(24.6)).toBe(25);
		for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "", null, undefined, false, "25"]) {
			expect(parseVoiceDuckLevel(bad)).toBe(DEFAULT_VOICE_DUCK_LEVEL);
		}
	});

	test("detectMediaDuckCapability classifies Windows, macOS/Linux desktop, Android, web, and iOS", () => {
		expect(detectMediaDuckCapability({ tauri: true, desktopTauri: true, userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" })).toBe("windows");
		expect(detectMediaDuckCapability({ tauri: true, desktopTauri: true, userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_0)" })).toBe("desktop-page");
		expect(detectMediaDuckCapability({ tauri: true, desktopTauri: true, userAgent: "Mozilla/5.0 (X11; Linux x86_64)" })).toBe("desktop-page");
		expect(detectMediaDuckCapability({ tauri: true, desktopTauri: false, userAgent: "Mozilla/5.0 (Linux; Android 15; Pixel 8)" })).toBe("android");
		expect(detectMediaDuckCapability({ tauri: false, desktopTauri: false, userAgent: "Mozilla/5.0 (Windows NT 10.0) Chrome/135.0" })).toBe("web");
		expect(detectMediaDuckCapability({ tauri: false, desktopTauri: false, userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0)" })).toBe("unsupported");
		expect(detectMediaDuckCapability({ tauri: false, desktopTauri: false, userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) Safari/605", platform: "MacIntel", maxTouchPoints: 5 })).toBe("unsupported");
	});

	test("effectiveVolumeEpsilon catches +2% step from mute and low-volume drag to 0", () => {
		expect(0.02 > effectiveVolumeEpsilon(0.8, 0)).toBe(true);
		expect(0.025 > effectiveVolumeEpsilon(0.1, 0.025)).toBe(true);
		expect(0.001 <= effectiveVolumeEpsilon(0.8, 0.2)).toBe(true);
	});
});

describe("MediaDuckController", () => {
	test("ducks on acquire with monotonic seq, restores on release, and preserves 0% mute", async () => {
		const log: string[] = [];
		const backend: MediaDuckBackend = {
			duck: async (f, seq) => { log.push(`duck:${f}#${seq}`); },
			unduck: async (seq) => { log.push(`unduck#${seq}`); },
		};
		const ctrl = new MediaDuckController(backend);
		expect(ctrl.ducked).toBe(false);
		expect(ctrl.needsRestore).toBe(false);

		await ctrl.release(); // no-op when never ducked
		expect(log).toEqual([]);

		await ctrl.acquire(25);
		expect(ctrl.ducked).toBe(true);
		expect(ctrl.needsRestore).toBe(true);
		await ctrl.acquire(25); // idempotent
		expect(log).toEqual(["duck:0.25#1"]);

		await ctrl.acquire(0); // falsy 0% = mute
		expect(log).toEqual(["duck:0.25#1", "duck:0#2"]);

		await ctrl.release();
		expect(ctrl.ducked).toBe(false);
		expect(ctrl.needsRestore).toBe(false);
		expect(log).toEqual(["duck:0.25#1", "duck:0#2", "unduck#3"]);
	});

	test("serializes concurrent release during in-flight acquire without overlapping", async () => {
		const log: string[] = [];
		let active = 0;
		let overlap = false;
		const firstDuck = deferred();
		const backend: MediaDuckBackend = {
			duck: async (f, seq) => {
				if (++active > 1) overlap = true;
				log.push(`duck-start:${f}#${seq}`);
				await firstDuck.promise;
				log.push(`duck-end:${f}#${seq}`);
				active--;
			},
			unduck: async (seq) => {
				if (++active > 1) overlap = true;
				log.push(`unduck#${seq}`);
				active--;
			},
		};
		const ctrl = new MediaDuckController(backend);
		const pAcquire = ctrl.acquire(30);
		const pRelease = ctrl.release();

		firstDuck.resolve();
		await Promise.all([pAcquire, pRelease]);

		expect(overlap).toBe(false);
		expect(ctrl.ducked).toBe(false);
		expect(ctrl.needsRestore).toBe(false);
		expect(log).toEqual(["duck-start:0.3#1", "duck-end:0.3#1", "unduck#2"]);
	});

	test("re-acquires cleanly when acquire arrives during in-flight release", async () => {
		const log: string[] = [];
		const unduckGate = deferred();
		const backend: MediaDuckBackend = {
			duck: async (f, seq) => { log.push(`duck:${f}#${seq}`); },
			unduck: async (seq) => {
				log.push(`unduck-start#${seq}`);
				await unduckGate.promise;
				log.push(`unduck-end#${seq}`);
			},
		};
		const ctrl = new MediaDuckController(backend);
		await ctrl.acquire(25);

		const pRel = ctrl.release();
		const pReAcq = ctrl.acquire(40);
		unduckGate.resolve();
		await Promise.all([pRel, pReAcq]);

		expect(ctrl.ducked).toBe(true);
		expect(log).toEqual(["duck:0.25#1", "unduck-start#2", "unduck-end#2", "duck:0.4#3"]);
	});

	test("handles synchronous throws, async rejections, hung callbacks, and unduck retry", async () => {
		const log: string[] = [];
		let duckMode: "throw" | "reject" | "hang" | "ok" = "throw";
		let failUnduckOnce = false;
		const backend: MediaDuckBackend = {
			duck: (_f, seq) => {
				log.push(`duck:${duckMode}#${seq}`);
				if (duckMode === "throw") throw new Error("sync boom");
				if (duckMode === "reject") return Promise.reject(new Error("async boom"));
				if (duckMode === "hang") return new Promise<void>(() => {});
				return Promise.resolve();
			},
			unduck: async (seq) => {
				log.push(`unduck#${seq}`);
				if (failUnduckOnce) {
					failUnduckOnce = false;
					throw new Error("transient unduck fail");
				}
			},
		};
		const ctrl = new MediaDuckController(backend, { timeoutMs: 25 });

		await ctrl.acquire(20);
		expect(ctrl.ducked).toBe(false);
		expect(ctrl.needsRestore).toBe(true);
		await ctrl.release();
		expect(ctrl.needsRestore).toBe(false);

		duckMode = "reject";
		await ctrl.acquire(20);
		await ctrl.release();

		duckMode = "hang";
		await ctrl.acquire(20);
		await ctrl.release();

		// When unduck fails transiently, needsRestore stays true so a subsequent release retries cleanly.
		duckMode = "ok";
		failUnduckOnce = true;
		await ctrl.acquire(20);
		expect(ctrl.ducked).toBe(true);
		await ctrl.release();
		expect(ctrl.ducked).toBe(false);
		expect(ctrl.needsRestore).toBe(true);
		await ctrl.release();
		expect(ctrl.needsRestore).toBe(false);
		expect(log).toEqual([
			"duck:throw#1",
			"unduck#2",
			"duck:reject#3",
			"unduck#4",
			"duck:hang#5",
			"unduck#6",
			"duck:ok#7",
			"unduck#8",
			"unduck#9",
		]);
	});
});

describe("PageMediaDucker", () => {
	test("ducks only playing unmuted media, avoids double-ducking, respects manual edits and mute", () => {
		const win = new Window();
		const prevDoc = globalThis.document;
		(globalThis as unknown as { document: Document }).document = win.document as unknown as Document;
		try {
			const makeMedia = (tag: "audio" | "video", opts: { volume: number; muted?: boolean; paused?: boolean }) => {
				const el = win.document.createElement(tag) as unknown as HTMLMediaElement;
				el.volume = opts.volume;
				el.muted = opts.muted ?? false;
				Object.defineProperty(el, "paused", { value: opts.paused ?? false, configurable: true });
				return el;
			};
			const playingAudio = makeMedia("audio", { volume: 0.8 });
			const playingVideo = makeMedia("video", { volume: 1.0 });
			const pausedVideo = makeMedia("video", { volume: 0.9, paused: true });
			const mutedAudio = makeMedia("audio", { volume: 0.7, muted: true });
			const silentAudio = makeMedia("audio", { volume: 0 });
			const lowVolAudio = makeMedia("audio", { volume: 0.1 });
			win.document.body.append(
				playingAudio as unknown as Node,
				playingVideo as unknown as Node,
				pausedVideo as unknown as Node,
				mutedAudio as unknown as Node,
				silentAudio as unknown as Node,
				lowVolAudio as unknown as Node,
			);

			const ducker = new PageMediaDucker();
			ducker.duck(0.25);
			expect(playingAudio.volume).toBeCloseTo(0.2, 5);
			expect(playingVideo.volume).toBeCloseTo(0.25, 5);
			expect(lowVolAudio.volume).toBeCloseTo(0.025, 5);
			expect(pausedVideo.volume).toBeCloseTo(0.9, 5); // paused untouched
			expect(mutedAudio.volume).toBeCloseTo(0.7, 5); // muted untouched
			expect(silentAudio.volume).toBe(0);

			// User manually drags lowVolAudio to 0 and mutes playingVideo mid-recording.
			lowVolAudio.volume = 0;
			playingVideo.muted = true;

			// Re-ducking to 50% scales playingAudio from original (0.8 * 0.5 = 0.4), forgets manually changed elements.
			ducker.duck(0.5);
			expect(playingAudio.volume).toBeCloseTo(0.4, 5);
			expect(lowVolAudio.volume).toBe(0);
			expect(playingVideo.volume).toBeCloseTo(0.25, 5);

			// Element removed from DOM mid-flight still restores safely.
			(playingAudio as unknown as Element).remove();

			ducker.unduck();
			expect(playingAudio.volume).toBeCloseTo(0.8, 5);
			expect(lowVolAudio.volume).toBe(0); // manual 0 preserved
			expect(playingVideo.volume).toBeCloseTo(0.25, 5); // muted element not overwritten
			expect(pausedVideo.volume).toBeCloseTo(0.9, 5);
			expect(mutedAudio.volume).toBeCloseTo(0.7, 5);
		} finally {
			(globalThis as unknown as { document: Document | undefined }).document = prevDoc;
		}
	});
});

describe("VoiceStore media ducking lifecycle", () => {
	let voice: {
		settings: Record<string, unknown>;
		recording: boolean;
		transcribing: boolean;
		cancelTranscribe: () => void;
		start: (paneId: string) => Promise<string | null>;
		stop: () => void;
		cancel: () => void;
		load: (api: unknown, key: string) => Promise<void>;
	};
	let keyPress: { down(): void; up(): void; blur(): void; active: boolean };
	let duckLog: string[];
	let appStub: { prefs: { soundOn: boolean; voiceDuckMedia: boolean; voiceDuckLevel: number; cue: (c: string) => void } };
	let dir: string;

	beforeAll(async () => {
		dir = await mkdtemp(join(tmpdir(), "pipaya-voice-duck-"));
		const srcPath = resolve("src/lib/voice.svelte.ts");
		const build = await Bun.build({
			entrypoints: [srcPath],
			target: "bun",
			plugins: [
				{
					name: "voice-duck-stubs",
					setup(builder) {
						builder.onResolve({ filter: /^\.\/store\.svelte$/ }, () => ({ path: "store-stub", namespace: "stub" }));
						builder.onLoad({ filter: /^store-stub$/, namespace: "stub" }, () => ({
							contents: `export const app = {
								prefs: { soundOn: false, voiceDuckMedia: true, voiceDuckLevel: 25, cue(c) { globalThis.__voiceCueLog?.push(c); } },
								activeId: null, liveText: null, insertIntoComposer() {}, toast() {}, openSettings() {}
							};`,
							loader: "js",
						}));
						builder.onResolve({ filter: /^\.\/microphone$/ }, () => ({ path: "prompt-stub", namespace: "stub" }));
						builder.onLoad({ filter: /^prompt-stub$/, namespace: "stub" }, () => ({
							contents: `export const windowsMicrophone = () => globalThis.__nativePrompt !== undefined;
							export const microphonePromptOpen = async () => globalThis.__nativePrompt;
							export const restoredMicFocus = async () => globalThis.__restoreFocus?.() ?? document.hasFocus();`, loader: "js",
						}));
						builder.onResolve({ filter: /^\.\/media-duck$/ }, () => ({ path: "duck-stub", namespace: "stub" }));
						builder.onLoad({ filter: /^duck-stub$/, namespace: "stub" }, () => ({
							contents: `export const mediaDuck = {
								acquire(level) { globalThis.__voiceDuckLog?.push("acquire:" + level); return Promise.resolve(); },
								release() { globalThis.__voiceDuckLog?.push("release"); return Promise.resolve(); },
							};`,
							loader: "js",
						}));
						builder.onLoad({ filter: /voice\.svelte\.ts$/ }, async ({ path }) => {
							const raw = await Bun.file(path).text();
							const transpiled = ts.transpileModule(raw, {
								compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
							}).outputText;
							return { contents: compileModule(transpiled, { filename: path, generate: "client" }).js.code, loader: "js" };
						});
					},
				},
			],
		});
		if (!build.success) throw new Error(build.logs.join("\n"));
		const file = join(dir, "voice-duck.mjs");
		await writeFile(file, await build.outputs[0]!.text());
		const mod = await import(file);
		voice = mod.voice;
		keyPress = mod.voiceKeyPress;
		appStub = (globalThis as unknown as { __appStub?: typeof appStub }).__appStub ?? ({
			prefs: { soundOn: false, voiceDuckMedia: true, voiceDuckLevel: 25, cue() {} },
		});
	});

	afterAll(async () => {
		delete (globalThis as unknown as { __voiceDuckLog?: string[] }).__voiceDuckLog;
		delete (globalThis as unknown as { __voiceCueLog?: string[] }).__voiceCueLog;
		if (dir) await rm(dir, { recursive: true, force: true });
	});

	test("a recording is given up on only after the server's own limit and its upload", async () => {
		const prevNav = globalThis.navigator;
		const prevRec = globalThis.MediaRecorder;
		const prevTimeout = globalThis.setTimeout;
		const sent = Promise.withResolvers<Blob>();
		const waits: number[] = [];
		class FakeRecorder {
			static isTypeSupported = () => true;
			state = "inactive";
			ondataavailable?: (e: { data: Blob }) => void;
			onstop?: () => void;
			start() { this.state = "recording"; }
			stop() {
				this.state = "inactive";
				this.ondataavailable?.({ data: new Blob([new Uint8Array(1024 * 1024)], { type: "audio/webm" }) });
				this.onstop?.();
			}
		}
		Object.defineProperty(globalThis, "navigator", { configurable: true, value: { mediaDevices: { getUserMedia: async () => fakeStream().stream } } });
		(globalThis as unknown as { MediaRecorder: unknown }).MediaRecorder = FakeRecorder;
		try {
			await voice.load({
				voice: async () => ({
					settings: { enabled: true, baseUrl: "https://ai.example.com", path: "", model: "m", language: "ko", mode: "transcribe" }, hasKey: true, hasRealtimeKey: false,
					defaults: { enabled: false, baseUrl: "", path: "", model: "", language: "" }, defaultPath: "/v1/audio/transcriptions", endpoint: "https://ai.example.com/v1", test: { ok: true, at: 1, reason: null },
				}),
				transcribe: async (blob: Blob) => { sent.resolve(blob); return "text"; },
				baseUrl: "https://x",
			}, "srv-upload");
			expect(await voice.start("p1")).toBeNull();
			await Bun.sleep(400); // shorter counts as a slip of the finger
			(globalThis as unknown as { setTimeout: unknown }).setTimeout = (fn: () => void, ms?: number, ...rest: unknown[]) => { waits.push(ms ?? 0); return (prevTimeout as (...a: unknown[]) => unknown)(fn, ms, ...rest); };
			voice.stop();
			const blob = await sent.promise;
			const { transcribeTimeoutMs } = await import("../src/lib/api");
			expect(Math.max(...waits)).toBe(transcribeTimeoutMs(blob.size) - 1_000);
			expect(transcribeTimeoutMs(blob.size)).toBeGreaterThan(90_000);
		} finally {
			globalThis.setTimeout = prevTimeout;
			Object.defineProperty(globalThis, "navigator", { configurable: true, value: prevNav });
			(globalThis as unknown as { MediaRecorder: unknown }).MediaRecorder = prevRec;
		}
	});

	function fakeStream() {
		const listeners = new Set<() => void>();
		const track = {
			stopped: false,
			stop() { this.stopped = true; },
			addEventListener(ev: string, fn: () => void) { if (ev === "ended") listeners.add(fn); },
			removeEventListener(ev: string, fn: () => void) { if (ev === "ended") listeners.delete(fn); },
			triggerEnded() { for (const fn of [...listeners]) fn(); },
		};
		return {
			track,
			stream: {
				getTracks: () => [track],
				getAudioTracks: () => [track],
			} as unknown as MediaStream,
		};
	}

	test("a cancelled or switched-server permission prompt never starts recording or ducking", async () => {
		const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
		try {
			for (const cancel of [() => voice.cancel(), () => voice.stop(), () => voice.load(null, "new-server")]) {
				const wait = Promise.withResolvers<MediaStream>();
				const stream = fakeStream();
				Object.defineProperty(globalThis, "navigator", { configurable: true, value: { mediaDevices: { getUserMedia: () => wait.promise } } });
				const pending = voice.start("p1");
				await cancel();
				wait.resolve(stream.stream);
				expect(await pending).toBeNull();
				expect(stream.track.stopped).toBe(true);
				expect(voice.recording).toBe(false);
			}
		} finally {
			if (original) Object.defineProperty(globalThis, "navigator", original);
			else Reflect.deleteProperty(globalThis, "navigator");
		}
	});

	test("key down → blur → grant continues only for the native prompt, focused and not cancelled", async () => {
		const keys = ["navigator", "document", "MediaRecorder", "__nativePrompt", "__restoreFocus"];
		const descriptors = keys.map(key => Object.getOwnPropertyDescriptor(globalThis, key));
		const replace = (key: string, value: unknown) => Object.defineProperty(globalThis, key, { configurable: true, value });
		try {
			replace("MediaRecorder", class {
				static isTypeSupported() { return true; }
				start() {}
				stop() {}
			});
			for (const result of ["grant", "cancel", "background", "ordinary blur", "tap", "direct"]) {
				const wait = Promise.withResolvers<MediaStream>();
				const stream = fakeStream();
				replace("navigator", { mediaDevices: { getUserMedia: () => wait.promise } });
				const delayed = result === "tap" || result === "direct";
				let focused = !delayed && result !== "background";
				const focus = Promise.withResolvers<boolean>();
				replace("document", { hasFocus: () => focused });
				replace("__restoreFocus", delayed ? () => focus.promise : undefined);
				replace("__nativePrompt", result !== "ordinary blur");
				if (result === "direct") void voice.start("p1");
				else {
					keyPress.down();
					if (result === "tap") keyPress.up();
					keyPress.blur();
				}
				expect(keyPress.active).toBe(false);
				if (result === "cancel") voice.cancel();
				wait.resolve(stream.stream);
				await Bun.sleep(1);
				if (delayed) {
					expect(voice.recording).toBe(false);
					expect(stream.track.stopped).toBe(false);
					focused = true;
					focus.resolve(true);
					await Bun.sleep(1);
				}
				expect(voice.recording).toBe(delayed || result === "grant");
				expect(stream.track.stopped).toBe(!delayed && result !== "grant");
				voice.cancel();
			}
		} finally {
			voice.cancel();
			keys.forEach((key, i) => {
				const old = descriptors[i];
				if (old) Object.defineProperty(globalThis, key, old);
				else Reflect.deleteProperty(globalThis, key);
			});
		}
	});

	/** The microphone tap of the realtime mode: `say(n)` is one frame of samples whose first value tells it apart. */
	function fakeCapture() {
		const g = globalThis as unknown as { AudioContext?: unknown };
		const prev = g.AudioContext;
		const nodes: { onaudioprocess: ((e: unknown) => void) | null }[] = [];
		const wire = { connect() {}, disconnect() {} };
		g.AudioContext = class {
			sampleRate = 24_000;
			destination = {};
			createMediaStreamSource() { return wire; }
			createScriptProcessor() { const node = { ...wire, onaudioprocess: null }; nodes.push(node); return node; }
			async close() {}
		};
		return {
			say: (n: number) => nodes.at(-1)?.onaudioprocess?.({ inputBuffer: { getChannelData: () => new Float32Array(240).fill((n + 0.5) / 0x7fff) } }),
			restore: () => { g.AudioContext = prev; },
		};
	}

	test("releases ducking on cancel, tooShort stop, recorder error, track end, and realtime WebSocket throw", async () => {
		duckLog = [];
		(globalThis as unknown as { __voiceDuckLog: string[] }).__voiceDuckLog = duckLog;
		const prevNav = globalThis.navigator;
		const prevRec = globalThis.MediaRecorder;
		const prevWs = globalThis.WebSocket;
		const mic = fakeCapture();

		let currentStream = fakeStream();
		let lastRecorder: { onerror?: () => void; onstop?: () => void; state: string; startThrows?: boolean } | null = null;
		let startShouldThrow = false;

		class FakeRecorder {
			static isTypeSupported = () => true;
			state = "inactive";
			ondataavailable: ((e: { data: Blob }) => void) | null = null;
			onstop: (() => void) | null = null;
			onerror: (() => void) | null = null;
			constructor() {
				lastRecorder = this;
			}
			start() {
				if (startShouldThrow) throw new Error("start failed");
				this.state = "recording";
			}
			stop() {
				this.state = "inactive";
				this.onstop?.();
			}
		}

		Object.defineProperty(globalThis, "navigator", {
			configurable: true,
			value: {
				mediaDevices: {
					getUserMedia: async () => {
						currentStream = fakeStream();
						return currentStream.stream;
					},
				},
			},
		});
		(globalThis as unknown as { MediaRecorder: unknown }).MediaRecorder = FakeRecorder;

		try {
			// 1. Cancel restores ducking
			voice.settings = { enabled: true, baseUrl: "https://x", path: "", model: "m", language: "ko", mode: "file" };
			expect(await voice.start("p1")).toBeNull();
			expect(voice.recording).toBe(true);
			expect(duckLog).toEqual(["acquire:25"]);
			voice.cancel();
			expect(voice.recording).toBe(false);
			expect(duckLog).toContain("release");

			// 2. MediaRecorder.start() throwing cleans up without leaving recording or duck stuck
			duckLog.length = 0;
			startShouldThrow = true;
			expect(await voice.start("p1")).toBe("micFailed");
			expect(voice.recording).toBe(false);
			expect(duckLog).toEqual(["release"]);
			startShouldThrow = false;

			// 3. Hardware unplug (track ended) releases ducking and clears recording
			duckLog.length = 0;
			expect(await voice.start("p1")).toBeNull();
			expect(duckLog).toEqual(["acquire:25"]);
			currentStream.track.triggerEnded();
			expect(voice.recording).toBe(false);
			expect(duckLog).toEqual(["acquire:25", "release"]);

			// 4. Recorder error releases ducking and clears recording
			duckLog.length = 0;
			expect(await voice.start("p1")).toBeNull();
			lastRecorder?.onerror?.();
			expect(voice.recording).toBe(false);
			expect(duckLog).toEqual(["acquire:25", "release"]);

			// 5. Realtime WebSocket constructor throwing releases ducking instead of sticking
			duckLog.length = 0;
			(globalThis as unknown as { WebSocket: unknown }).WebSocket = function ThrowingWs() {
				throw new Error("bad ws url");
			};
			await voice.load(
				{
					voice: async () => ({
						settings: { enabled: true, baseUrl: "", path: "", model: "", language: "ko", mode: "realtime" },
						hasKey: false,
						hasRealtimeKey: true,
						realtimeEndpoint: "wss://x/v1/realtime",
						defaults: { enabled: false, baseUrl: "", path: "", model: "", language: "" },
						defaultPath: "/v1/audio/transcriptions",
						endpoint: null,
						test: { ok: true, at: 1, reason: null },
					}),
					streamCredential: async () => "t=1",
					baseUrl: "https://x",
				},
				"srv-rt",
			);
			expect(await voice.start("p1")).toBe("network");
			expect(voice.recording).toBe(false);
			expect(duckLog).toEqual(["acquire:25", "release"]);
		} finally {
			Object.defineProperty(globalThis, "navigator", { configurable: true, value: prevNav });
			(globalThis as unknown as { MediaRecorder: unknown }).MediaRecorder = prevRec;
			(globalThis as unknown as { WebSocket: unknown }).WebSocket = prevWs;
			mic.restore();
			void appStub;
		}
	});

	test("realtime: what is said before the server is reached goes out first, also when the user has stopped by then", async () => {
		duckLog = [];
		(globalThis as unknown as { __voiceDuckLog: string[] }).__voiceDuckLog = duckLog;
		const prevNav = globalThis.navigator;
		const prevWs = globalThis.WebSocket;
		const mic = fakeCapture();
		Object.defineProperty(globalThis, "navigator", { configurable: true, value: { mediaDevices: { getUserMedia: async () => fakeStream().stream } } });
		class FakeSocket {
			static CONNECTING = 0;
			static OPEN = 1;
			static CLOSED = 3;
			static all: FakeSocket[] = [];
			readyState = 0;
			sent: string[] = [];
			onopen?: () => void;
			onmessage?: (m: { data: string }) => void;
			constructor() { FakeSocket.all.push(this); }
			send(data: string | ArrayBuffer) { this.sent.push(typeof data === "string" ? JSON.parse(data).type : `audio ${new Int16Array(data)[0]}`); }
			close() { this.readyState = 3; }
			open() { this.readyState = 1; this.onopen?.(); }
		}
		(globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeSocket;
		let ticket = Promise.withResolvers<string>();
		const until = async (ok: () => boolean) => { for (let i = 0; i < 100 && !ok(); i++) await Bun.sleep(1); expect(ok()).toBe(true); };
		try {
			await voice.load({
				voice: async () => ({
					settings: { enabled: true, baseUrl: "", path: "", model: "", language: "ko", mode: "realtime" }, hasKey: false, hasRealtimeKey: true, realtimeEndpoint: "wss://x/v1/realtime",
					defaults: { enabled: false, baseUrl: "", path: "", model: "", language: "" }, defaultPath: "/v1/audio/transcriptions", endpoint: null, test: { ok: true, at: 1, reason: null },
				}),
				streamCredential: () => ticket.promise,
				baseUrl: "https://x",
			}, "srv-early");

			// Speech goes on through the ticket, the handshake and the open socket.
			let started = voice.start("p1");
			await until(() => voice.recording);
			mic.say(1);
			ticket.resolve("t=1");
			expect(await started).toBeNull();
			mic.say(2);
			FakeSocket.all[0]!.open();
			mic.say(3);
			voice.stop();
			expect(FakeSocket.all[0]!.sent).toEqual(["audio 1", "audio 2", "audio 3", "stop"]);
			FakeSocket.all[0]!.onmessage!({ data: JSON.stringify({ type: "phrase", item: "a", text: "말" }) });
			FakeSocket.all[0]!.onmessage!({ data: JSON.stringify({ type: "done" }) });
			expect([voice.recording, voice.transcribing]).toEqual([false, false]);

			// Stopped while the ticket was still on its way.
			ticket = Promise.withResolvers<string>();
			started = voice.start("p1");
			await until(() => voice.recording);
			mic.say(4);
			voice.stop();
			mic.say(5); // the microphone is already off
			expect([voice.recording, voice.transcribing]).toEqual([false, true]);
			ticket.resolve("t=2");
			expect(await started).toBeNull();
			FakeSocket.all[1]!.open();
			expect(FakeSocket.all[1]!.sent).toEqual(["audio 4", "stop"]);
			voice.cancelTranscribe();
			expect([voice.transcribing, FakeSocket.all[1]!.readyState]).toEqual([false, 3]);

			// Cancelled then: nothing is opened, and a recording started meanwhile is not disturbed by the old ticket.
			ticket = Promise.withResolvers<string>();
			const old = ticket;
			started = voice.start("p1");
			await until(() => voice.recording);
			voice.cancel();
			ticket = Promise.withResolvers<string>();
			const next = voice.start("p1");
			await until(() => voice.recording);
			old.resolve("t=3");
			expect(await started).toBeNull();
			expect([FakeSocket.all.length, voice.recording]).toEqual([2, true]);
			ticket.reject(new Error("offline"));
			expect(await next).toBe("network");
			expect(voice.recording).toBe(false);
		} finally {
			voice.cancel();
			Object.defineProperty(globalThis, "navigator", { configurable: true, value: prevNav });
			(globalThis as unknown as { WebSocket: unknown }).WebSocket = prevWs;
			mic.restore();
		}
	});
});

describe("settings search", () => {
	test("finds the voice media ducking setting in general even without a server, and hides it on unsupported devices", () => {
		for (const q of ["미디어 소리", "ducking", "녹음 볼륨"]) {
			const hits = searchSettings(queryWords(q), {
				hasServer: false,
				serverOnline: false,
				device: { coarse: false, hover: true, voiceDuck: "windows" },
				shortcuts: [],
			});
			expect(hits.some((h) => h.target.tab === "general" && h.target.sub === "input")).toBe(true);

			const iosHits = searchSettings(queryWords(q), {
				hasServer: true,
				serverOnline: true,
				device: { coarse: true, hover: false, voiceDuck: "unsupported" },
				shortcuts: [],
			});
			expect(iosHits.some((h) => h.title === "녹음 중 미디어 소리 줄이기")).toBe(false);
		}
	});
});
