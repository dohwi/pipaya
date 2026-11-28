import type { PeerEventKind } from "@shared/events";

/** A transient peer-to-peer handoff pulse overlaid on the graph without triggering layout rebuilds. */
export interface PeerPulse {
	/** Coalescing key: `server\0fromCardId\0toCardId` (one active pulse per directed pair). */
	key: string;
	server: string;
	from: string;
	to: string;
	kind: PeerEventKind;
	group?: string;
	/** `performance.now()` timestamp when the latest event for this directed pair arrived. */
	startedAt: number;
}

export interface PeerPulseInput {
	server: string;
	from: string;
	to: string;
	kind: PeerEventKind;
	group?: string;
}

export interface PulseVisual {
	done: boolean;
	/** Fraction of the curve currently visible (`0..1`). */
	reach: number;
	/** Opacity of the violet line stroke (`0..1`). */
	lineOpacity: number;
	/** True while the pulse line draws solid; false for dashed ephemeral linger. */
	solid: boolean;
	/** Opacity of the arrival chevron (`0..1`). */
	tipOpacity: number;
	/** Packet position along the path (`0..1`), or `null` when not travelling. */
	packetT: number | null;
}

export const MAX_PEER_PULSES = 12;

const SPEED_PX_S = 220;
const TRAVEL_MIN_MS = 600;
const TRAVEL_MAX_MS = 1200;
const SPAWN_FADE_MS = 1200;
const EPHEMERAL_GROW_MS = 260;
const EPHEMERAL_LINGER_MS = 3200;
const EPHEMERAL_RETRACT_MS = 450;
const REDUCED_SPAWN_HOLD_MS = 900;
const REDUCED_SPAWN_FADE_MS = 600;
const REDUCED_EPHEMERAL_HOLD_MS = 1800;
const REDUCED_EPHEMERAL_FADE_MS = 450;

/** Worst-case pulse lifetime in ms, used as a safe upper bound when pruning orphaned pulses. */
export const MAX_PULSE_LIFETIME_MS = EPHEMERAL_GROW_MS + TRAVEL_MAX_MS + EPHEMERAL_LINGER_MS + EPHEMERAL_RETRACT_MS + 200;

export const pulseKey = (server: string, from: string, to: string): string => `${server}\u0000${from}\u0000${to}`;

/** Unordered card pair key, used to detect whether a static `spawn` edge already connects two sessions. */
export const pairKey = (a: string, b: string): string => (a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`);

/** Insert or restart a directed pulse, coalescing duplicates and capping concurrency at `MAX_PEER_PULSES`. */
export function recordPulse(list: readonly PeerPulse[], input: PeerPulseInput, now: number): PeerPulse[] {
	if (!input.from || !input.to || input.from === input.to) return [...list];
	const key = pulseKey(input.server, input.from, input.to);
	const next: PeerPulse[] = list.filter((p) => p.key !== key);
	next.push({
		key,
		server: input.server,
		from: input.from,
		to: input.to,
		kind: input.kind,
		...(input.group ? { group: input.group } : {}),
		startedAt: now,
	});
	if (next.length > MAX_PEER_PULSES) {
		next.sort((a, b) => a.startedAt - b.startedAt);
		return next.slice(next.length - MAX_PEER_PULSES);
	}
	return next;
}

/** Travel duration in ms for a packet crossing a curve of `lengthPx`, matching delegate speed (clamped 0.6–1.2s). */
export function pulseTravelMs(lengthPx: number): number {
	const raw = (Math.max(0, lengthPx) / SPEED_PX_S) * 1000;
	return Math.max(TRAVEL_MIN_MS, Math.min(TRAVEL_MAX_MS, raw));
}

/**
 * Evaluate the visual state of one peer pulse at `now`.
 * - Existing spawn edge: highlights solid violet while the packet crosses (`0.6–1.2s`), flashes the end chevron, then fades back to dashed (`1.2s`, total ≤ 2.4s).
 * - Non-spawn pair (siblings / group send): grows a dashed violet curve (`0.26s`), fires the packet, lingers softly at `0.35` opacity (`3.2s`), then retracts.
 * - Reduced motion: skips travel/growth and shows a brief static highlight + end chevron that fades by opacity only.
 */
export function pulseVisual(pulse: PeerPulse, now: number, lengthPx: number, hasSpawnEdge: boolean, motion: boolean): PulseVisual {
	const age = now - pulse.startedAt;
	if (age < 0) return { done: false, reach: hasSpawnEdge ? 1 : 0, lineOpacity: 0, solid: hasSpawnEdge, tipOpacity: 0, packetT: null };

	if (!motion) {
		const hold = hasSpawnEdge ? REDUCED_SPAWN_HOLD_MS : REDUCED_EPHEMERAL_HOLD_MS;
		const fade = hasSpawnEdge ? REDUCED_SPAWN_FADE_MS : REDUCED_EPHEMERAL_FADE_MS;
		if (age >= hold + fade) return { done: true, reach: 1, lineOpacity: 0, solid: hasSpawnEdge, tipOpacity: 0, packetT: null };
		const k = age <= hold ? 1 : 1 - (age - hold) / fade;
		const peak = hasSpawnEdge ? 0.65 : 0.55;
		return { done: false, reach: 1, lineOpacity: peak * k, solid: hasSpawnEdge, tipOpacity: 0.85 * k, packetT: null };
	}

	const travel = pulseTravelMs(lengthPx);

	if (hasSpawnEdge) {
		if (age >= travel + SPAWN_FADE_MS) return { done: true, reach: 1, lineOpacity: 0, solid: true, tipOpacity: 0, packetT: null };
		if (age <= travel) {
			const t = age / travel;
			const tip = t > 0.72 ? Math.min(1, (t - 0.72) / 0.28) : 0;
			return { done: false, reach: 1, lineOpacity: 0.65, solid: true, tipOpacity: tip * 0.9, packetT: t };
		}
		const k = 1 - (age - travel) / SPAWN_FADE_MS;
		return { done: false, reach: 1, lineOpacity: 0.65 * k, solid: true, tipOpacity: 0.9 * k, packetT: null };
	}

	// Ephemeral non-spawn pair: grow → travel → linger (dashed 0.35) → retract
	const travelEnd = EPHEMERAL_GROW_MS + travel;
	const lingerEnd = travelEnd + EPHEMERAL_LINGER_MS;
	const total = lingerEnd + EPHEMERAL_RETRACT_MS;
	if (age >= total) return { done: true, reach: 0, lineOpacity: 0, solid: false, tipOpacity: 0, packetT: null };

	if (age < EPHEMERAL_GROW_MS) {
		const p = age / EPHEMERAL_GROW_MS;
		return { done: false, reach: p, lineOpacity: 0.55, solid: false, tipOpacity: 0, packetT: null };
	}
	if (age <= travelEnd) {
		const t = (age - EPHEMERAL_GROW_MS) / travel;
		const tip = t > 0.72 ? Math.min(1, (t - 0.72) / 0.28) : 0;
		return { done: false, reach: 1, lineOpacity: 0.62, solid: false, tipOpacity: tip * 0.85, packetT: t };
	}
	if (age <= lingerEnd) {
		const sinceArrival = age - travelEnd;
		// Ease quickly from active 0.62 down to calm 0.35 linger opacity
		const settle = Math.min(1, sinceArrival / 450);
		const lineOpacity = 0.62 - (0.62 - 0.35) * settle;
		const tipOpacity = Math.max(0.35, 0.85 - 0.5 * settle);
		return { done: false, reach: 1, lineOpacity, solid: false, tipOpacity, packetT: null };
	}
	const k = 1 - (age - lingerEnd) / EPHEMERAL_RETRACT_MS;
	return { done: false, reach: k, lineOpacity: 0.35 * k, solid: false, tipOpacity: 0.35 * k, packetT: null };
}

/** Drop pulses that have definitely finished or exceeded `MAX_PULSE_LIFETIME_MS`. */
export function prunePulses(
	list: readonly PeerPulse[],
	now: number,
	measure?: (p: PeerPulse) => { lengthPx: number; hasSpawnEdge: boolean } | null,
	motion = true,
): PeerPulse[] {
	return list.filter((p) => {
		if (now - p.startedAt >= MAX_PULSE_LIFETIME_MS) return false;
		if (!measure) return true;
		const info = measure(p);
		if (!info) return now - p.startedAt < 1500; // brief grace window if `create` arrives just before `session_created`
		return !pulseVisual(p, now, info.lengthPx, info.hasSpawnEdge, motion).done;
	});
}
