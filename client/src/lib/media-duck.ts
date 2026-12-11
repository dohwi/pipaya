/**
 * Media ducking during voice input (STT): lowers media audio while the microphone is recording and restores it
 * when recording stops, cancels, fails, or the window unloads.
 *
 * - Windows desktop Tauri: WASAPI per-session ducking (`set_media_duck`, excluding pipaya & WebView2 descendant PIDs)
 *   plus in-page `<audio>`/`<video>` ducking, with configurable target level (`0%`–`80%`).
 * - Android Tauri: OS-managed transient audio focus (`AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK` via
 *   `plugin:pipaya-push|set_audio_ducking`); the OS controls attenuation and auto-restores on background/exit/crash.
 * - macOS / Linux desktop Tauri & non-iOS browsers: ducks actively playing `<audio>`/`<video>` elements inside this
 *   page only (system master volume is intentionally not mutated to avoid affecting system alerts/calls or mis-restoring
 *   across Bluetooth/headphone switches and crashes).
 * - iOS (Safari / WKWebView): `HTMLMediaElement.volume` is read-only on iOS, so media ducking is reported unsupported.
 */
import { isDesktopTauri, isTauri } from "./tauri";

export const DEFAULT_VOICE_DUCK_LEVEL = 25;
export const MIN_VOICE_DUCK_LEVEL = 0;
export const MAX_VOICE_DUCK_LEVEL = 80;

const MAX_VOLUME_EPSILON = 0.01;
const MIN_VOLUME_EPSILON = 0.002;

/** What kind of media ducking is available on this device. */
export type MediaDuckCapability = "windows" | "android" | "desktop-page" | "web" | "unsupported";

export function detectMediaDuckCapability(
	env: { tauri: boolean; desktopTauri: boolean; userAgent: string; platform?: string; maxTouchPoints?: number },
): MediaDuckCapability {
	const ua = env.userAgent ?? "";
	const isIos =
		/iPhone|iPad|iPod/i.test(ua) ||
		(env.platform === "MacIntel" && (env.maxTouchPoints ?? 0) > 1 && !/Chrome\//.test(ua));
	if (isIos) return "unsupported";
	if (env.desktopTauri) return /Windows/i.test(ua) ? "windows" : "desktop-page";
	if (env.tauri && /Android/i.test(ua)) return "android";
	return "web";
}

export function mediaDuckCapability(): MediaDuckCapability {
	return detectMediaDuckCapability({
		tauri: isTauri(),
		desktopTauri: isDesktopTauri(),
		userAgent: typeof navigator !== "undefined" ? navigator.userAgent ?? "" : "",
		platform: typeof navigator !== "undefined" ? navigator.platform : undefined,
		maxTouchPoints: typeof navigator !== "undefined" ? navigator.maxTouchPoints : undefined,
	});
}

export function parseVoiceDuckMedia(raw: unknown): boolean {
	return raw === true;
}

export function parseVoiceDuckLevel(raw: unknown): number {
	if (typeof raw !== "number" || !Number.isFinite(raw)) return DEFAULT_VOICE_DUCK_LEVEL;
	const rounded = Math.round(raw);
	return Math.min(MAX_VOICE_DUCK_LEVEL, Math.max(MIN_VOICE_DUCK_LEVEL, rounded));
}

export function effectiveVolumeEpsilon(original: number, ducked: number): number {
	return Math.max(MIN_VOLUME_EPSILON, Math.min(MAX_VOLUME_EPSILON, Math.abs(original - ducked) * 0.4));
}

/** Backend hooks injected into `MediaDuckController` (and faked in tests). */
export interface MediaDuckBackend {
	/** Lower media volume to `factor` (0.0 = mute .. 1.0 = full). `seq` is strictly monotonic across transitions. */
	duck(factor: number, seq: number): Promise<void>;
	/** Restore media volume back to its pre-duck level. `seq` is strictly monotonic across transitions. */
	unduck(seq: number): Promise<void>;
}

const DEFAULT_OP_TIMEOUT_MS = 2_000;

/**
 * Serializes duck/unduck transitions against the desired state so rapid start/stop/cancel calls can never overlap
 * native IPC calls, drop trailing transitions, or leave media stuck lowered when a stop arrives mid-flight.
 */
export class MediaDuckController {
	private wantDucked = false;
	private wantFactor = DEFAULT_VOICE_DUCK_LEVEL / 100;
	private applied = false;
	private dirty = false;
	private appliedFactor = 1;
	private seq = 0;
	private loop: Promise<void> | null = null;
	private readonly timeoutMs: number;

	constructor(
		private readonly backend: MediaDuckBackend,
		opts?: { timeoutMs?: number },
	) {
		this.timeoutMs = opts?.timeoutMs ?? DEFAULT_OP_TIMEOUT_MS;
	}

	/** Request media ducking at `levelPercent` (0..80, clamped). Safe to call repeatedly or while transitioning. */
	acquire(levelPercent: number): Promise<void> {
		const level = parseVoiceDuckLevel(levelPercent);
		this.wantDucked = true;
		this.wantFactor = level / 100;
		return this.schedule();
	}

	/** Release media ducking and restore original volume. Safe to call when not ducked or while `acquire` is in flight. */
	release(): Promise<void> {
		this.wantDucked = false;
		return this.schedule();
	}

	/** Whether media is currently ducked (as last acknowledged by the backend). */
	get ducked(): boolean {
		return this.applied;
	}

	/** Whether a duck was attempted and has not yet been confirmed restored. */
	get needsRestore(): boolean {
		return this.applied || this.dirty;
	}

	private needsStep(): boolean {
		if (this.wantDucked) {
			return !(this.applied && Math.abs(this.appliedFactor - this.wantFactor) < 0.001);
		}
		return this.applied || this.dirty;
	}

	private schedule(): Promise<void> {
		if (!this.needsStep()) return this.loop ?? Promise.resolve();
		if (!this.loop) {
			this.loop = this.reconcile();
		}
		return this.loop;
	}

	private async runBounded(op: () => Promise<void>): Promise<boolean> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				Promise.resolve().then(op),
				new Promise<never>((_, reject) => {
					timer = setTimeout(() => reject(new Error("media duck timeout")), this.timeoutMs);
				}),
			]);
			return true;
		} catch {
			return false;
		} finally {
			if (timer !== undefined) clearTimeout(timer);
		}
	}

	private async reconcile(): Promise<void> {
		try {
			while (this.needsStep()) {
				if (this.wantDucked) {
					const target = this.wantFactor;
					this.dirty = true;
					const seq = ++this.seq;
					const ok = await this.runBounded(() => this.backend.duck(target, seq));
					if (ok) {
						this.applied = true;
						this.appliedFactor = target;
					} else if (this.wantDucked && Math.abs(this.wantFactor - target) < 0.001) {
						// Avoid an infinite retry loop while desired state has not changed.
						return;
					}
				} else {
					const seq = ++this.seq;
					const ok = await this.runBounded(() => this.backend.unduck(seq));
					this.applied = false;
					this.appliedFactor = 1;
					if (ok) {
						this.dirty = false;
					} else if (!this.wantDucked) {
						// Keep `dirty = true` so a later release() / pagehide can retry, without spinning now.
						return;
					}
				}
			}
		} finally {
			this.loop = null;
		}
	}
}

/** Ducks/restores actively playing `<audio>` and `<video>` elements inside the current document without clobbering manual edits. */
export class PageMediaDucker {
	private saved = new Map<HTMLMediaElement, { original: number; ducked: number }>();

	duck(factor: number): void {
		if (typeof document === "undefined") return;
		const clamped = Math.min(1, Math.max(0, factor));
		const media = document.querySelectorAll<HTMLMediaElement>("audio, video");
		for (const el of media) {
			const prev = this.saved.get(el);
			if (prev) {
				const eps = effectiveVolumeEpsilon(prev.original, prev.ducked);
				if (el.muted || Math.abs(el.volume - prev.ducked) > eps) {
					// User manually adjusted or muted this element while recording: stop touching it.
					this.saved.delete(el);
					continue;
				}
				const next = Math.min(1, Math.max(0, prev.original * clamped));
				el.volume = next;
				prev.ducked = next;
				continue;
			}
			if (el.paused || el.muted || el.volume <= 0.001) continue;
			const original = el.volume;
			const next = Math.min(1, Math.max(0, original * clamped));
			el.volume = next;
			this.saved.set(el, { original, ducked: next });
		}
	}

	unduck(): void {
		for (const [el, rec] of this.saved) {
			const eps = effectiveVolumeEpsilon(rec.original, rec.ducked);
			// Respect manual volume adjustments or mute toggled by the user while recording.
			if (!el.muted && Math.abs(el.volume - rec.ducked) <= eps) {
				el.volume = rec.original;
			}
		}
		this.saved.clear();
	}
}

type TauriInvoke = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
let cachedInvoke: TauriInvoke | null = null;
let loadingInvoke: Promise<TauriInvoke> | null = null;

function getTauriInvoke(): Promise<TauriInvoke> {
	if (cachedInvoke) return Promise.resolve(cachedInvoke);
	if (!loadingInvoke) {
		loadingInvoke = import("@tauri-apps/api/core").then((m) => {
			cachedInvoke = m.invoke as TauriInvoke;
			return cachedInvoke;
		});
	}
	return loadingInvoke;
}

function createDefaultBackend(): MediaDuckBackend {
	const page = new PageMediaDucker();
	if (isTauri()) {
		void getTauriInvoke().catch(() => {});
	}

	return {
		async duck(factor: number, seq: number): Promise<void> {
			const cap = mediaDuckCapability();
			if (cap === "unsupported") return;
			if (cap === "android") {
				const invoke = await getTauriInvoke();
				await invoke("plugin:pipaya-push|set_audio_ducking", { duck: true });
				return;
			}
			// On Windows, native WASAPI skips pipaya + WebView2 descendant PIDs, so PageMediaDucker ducks in-page media
			// without double-attenuating or affecting WebAudio chimes. On macOS/Linux/web, only in-page media is ducked.
			page.duck(factor);
			if (cap === "windows") {
				const invoke = await getTauriInvoke();
				await invoke("set_media_duck", { duck: true, level: factor, seq });
			}
		},
		async unduck(seq: number): Promise<void> {
			const cap = mediaDuckCapability();
			if (cap === "unsupported") return;
			if (cap === "android") {
				const invoke = await getTauriInvoke();
				await invoke("plugin:pipaya-push|set_audio_ducking", { duck: false });
				return;
			}
			page.unduck();
			if (cap === "windows") {
				const invoke = await getTauriInvoke();
				await invoke("set_media_duck", { duck: false, level: 1, seq });
			}
		},
	};
}

export const mediaDuck = new MediaDuckController(createDefaultBackend());

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
	const cleanup = () => {
		if (mediaDuck.needsRestore) void mediaDuck.release();
	};
	window.addEventListener("pagehide", cleanup);
	window.addEventListener("beforeunload", cleanup);
	if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
		document.addEventListener("visibilitychange", () => {
			if (document.hidden && mediaDuckCapability() === "android" && mediaDuck.needsRestore) {
				void mediaDuck.release();
			}
		});
	}
}
