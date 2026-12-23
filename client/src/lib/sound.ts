// Notification sounds, synthesized (no audio files): a soft rising two-note "done", a two-tap "ask" that
// asks for attention, and a low descending "failed". Voice input adds a quieter pair: a rising "recStart" when the
// microphone starts listening and the same two notes falling, "recStop", when it stops. Browsers only allow audio after a user gesture,
// so the context is created lazily and resumed on the first interaction.

export type Cue = "done" | "ask" | "failed" | "recStart" | "recStop";

let ctx: AudioContext | null = null;

function context(): AudioContext | null {
	if (ctx) return ctx;
	const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
	if (!AC) return null;
	try {
		ctx = new AC();
	} catch {
		return null;
	}
	return ctx;
}

/** Starts the output if it is not running. iOS reports `interrupted` (not `suspended`) after a call or another app took the audio. */
async function wake(): Promise<void> {
	const c = context();
	if (!c || c.state === "running" || c.state === "closed") return;
	await c.resume().catch(() => {});
}

const isTouch = () => typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;

/**
 * How long to leave the output alone after the microphone opens or closes, in ms. A phone may switch between its media
 * and call audio routes then, and a cue played into the switch can crackle. Desktops need no wait.
 */
export const routeSettleMs = () => (isTouch() ? 150 : 0);

/**
 * Call once; unlocks audio on the first tap/key so later cues (from background events) can play. With the sound setting
 * off no output is opened at all. On a phone the output is replaced when the app comes back to the front: the OS may
 * have stalled the old one, and waking it on the tap that opens the microphone can crackle. It is replaced on return,
 * not closed on leaving, so cues can still play in the background.
 */
export function armSound(enabled: () => boolean) {
	const unlock = () => {
		if (enabled()) void wake();
	};
	for (const ev of ["pointerdown", "keydown", "touchend"]) window.addEventListener(ev, unlock, { passive: true });
	let left = false;
	document.addEventListener("visibilitychange", () => {
		if (document.visibilityState === "hidden") {
			left = true;
			return;
		}
		if (!left) return;
		left = false;
		if (!ctx || !isTouch()) return;
		const old = ctx;
		ctx = null;
		master = null;
		void old.close().catch(() => {});
		unlock();
	});
}

/** Plays the cue for the user's own click even when the output was not open yet; dropped if it cannot start promptly. */
export async function preview(cue: Cue, volume = 1) {
	const asked = performance.now();
	await wake();
	if (performance.now() - asked < 500) play(cue, volume);
}

// [frequency Hz, start s, duration s, peak gain]
const NOTES: Record<Cue, [number, number, number, number][]> = {
	done: [
		[659.25, 0, 0.16, 0.12], // E5
		[987.77, 0.1, 0.3, 0.12], // B5
	],
	ask: [
		[783.99, 0, 0.12, 0.14], // G5
		[783.99, 0.17, 0.12, 0.14],
		[1046.5, 0.34, 0.24, 0.14], // C6
	],
	failed: [
		[329.63, 0, 0.18, 0.13], // E4
		[246.94, 0.14, 0.36, 0.13], // B3
	],
	// short and about 6 dB under the notifications: it answers the user's own press, it does not call them
	recStart: [
		[523.25, 0, 0.08, 0.07], // C5
		[659.25, 0.07, 0.1, 0.07], // E5
	],
	recStop: [
		[659.25, 0, 0.08, 0.07], // E5
		[523.25, 0.07, 0.1, 0.07], // C5
	],
};

/** How long `recStart` rings, in ms: recording begins after it so the cue is not in the recording. */
export const REC_START_MS = 180;

export const MAX_VOLUME = 200;

/** Slider percent (0-200) -> gain multiplier. Squared so the slider feels even: 100% is the base loudness, 200% is 4x the amplitude (+12 dB). */
export function volumeGain(percent: number): number {
	const p = Math.min(MAX_VOLUME, Math.max(0, percent)) / 100;
	return p * p;
}

// Everything goes through one limiter, so a loud setting turns the overlap of two notes into
// a firmer sound instead of digital clipping.
let master: DynamicsCompressorNode | null = null;
function output(c: AudioContext): AudioNode {
	if (!master || master.context !== c) {
		master = c.createDynamicsCompressor();
		master.threshold.value = -10;
		master.knee.value = 6;
		master.ratio.value = 12;
		master.attack.value = 0.002;
		master.release.value = 0.12;
		master.connect(c.destination);
	}
	return master;
}

export function play(cue: Cue, volume = 1) {
	const c = context();
	if (!c || c.state !== "running") return;
	const t0 = c.currentTime + 0.01;
	for (const [freq, at, len, peak] of NOTES[cue]) {
		const osc = c.createOscillator();
		const gain = c.createGain();
		osc.type = cue === "failed" ? "triangle" : "sine";
		osc.frequency.value = freq;
		const s = t0 + at;
		gain.gain.setValueAtTime(0.0001, s);
		gain.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak * volume), s + 0.015);
		gain.gain.exponentialRampToValueAtTime(0.0001, s + len);
		osc.connect(gain).connect(output(c));
		osc.start(s);
		osc.stop(s + len + 0.02);
	}
}
