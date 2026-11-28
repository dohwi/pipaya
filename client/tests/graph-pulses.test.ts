import { describe, expect, test } from "bun:test";
import {
	MAX_PEER_PULSES,
	MAX_PULSE_LIFETIME_MS,
	pairKey,
	prunePulses,
	pulseKey,
	pulseTravelMs,
	pulseVisual,
	recordPulse,
	type PeerPulse,
} from "../src/lib/graph-pulses";

describe("graph-pulses", () => {
	test("recordPulse coalesces identical directed pairs, preserves reverse direction separately, and ignores self/empty", () => {
		let list: PeerPulse[] = [];
		list = recordPulse(list, { server: "a", from: "s:a/1", to: "s:a/1", kind: "send" }, 100);
		list = recordPulse(list, { server: "a", from: "", to: "s:a/2", kind: "send" }, 100);
		expect(list).toHaveLength(0);

		list = recordPulse(list, { server: "a", from: "s:a/1", to: "s:a/2", kind: "send" }, 100);
		list = recordPulse(list, { server: "a", from: "s:a/2", to: "s:a/1", kind: "report" }, 150);
		expect(list).toHaveLength(2);
		expect(pairKey("s:a/1", "s:a/2")).toBe(pairKey("s:a/2", "s:a/1"));
		expect(pulseKey("a", "s:a/1", "s:a/2")).not.toBe(pulseKey("a", "s:a/2", "s:a/1"));

		// coalescing restarts startedAt and updates kind without duplicating
		list = recordPulse(list, { server: "a", from: "s:a/1", to: "s:a/2", kind: "steer", group: "core" }, 400);
		expect(list).toHaveLength(2);
		const fwd = list.find((p) => p.from === "s:a/1")!;
		expect(fwd.startedAt).toBe(400);
		expect(fwd.kind).toBe("steer");
		expect(fwd.group).toBe("core");
	});

	test("recordPulse caps active pulses at MAX_PEER_PULSES, evicting the oldest", () => {
		let list: PeerPulse[] = [];
		for (let i = 0; i < MAX_PEER_PULSES + 4; i++) {
			list = recordPulse(list, { server: "a", from: `s:a/f${i}`, to: `s:a/t${i}`, kind: "send" }, 100 + i * 10);
		}
		expect(list).toHaveLength(MAX_PEER_PULSES);
		expect(list[0]!.from).toBe("s:a/f4");
		expect(list[list.length - 1]!.from).toBe(`s:a/f${MAX_PEER_PULSES + 3}`);
	});

	test("pulseTravelMs clamps to 600–1200ms", () => {
		expect(pulseTravelMs(0)).toBe(600);
		expect(pulseTravelMs(50)).toBe(600);
		expect(pulseTravelMs(220)).toBe(1000);
		expect(pulseTravelMs(5000)).toBe(1200);
	});

	test("pulseVisual on an existing spawn edge travels solid, flashes chevron, fades out, and finishes", () => {
		const p: PeerPulse = { key: "k", server: "a", from: "s:a/1", to: "s:a/2", kind: "send", startedAt: 1000 };
		const len = 220; // travel = 1000ms
		const before = pulseVisual(p, 950, len, true, true);
		expect(before.done).toBe(false);
		expect(before.lineOpacity).toBe(0);

		const mid = pulseVisual(p, 1500, len, true, true);
		expect(mid.done).toBe(false);
		expect(mid.solid).toBe(true);
		expect(mid.reach).toBe(1);
		expect(mid.packetT).toBeCloseTo(0.5, 5);
		expect(mid.tipOpacity).toBe(0);

		const nearEnd = pulseVisual(p, 1900, len, true, true);
		expect(nearEnd.packetT).toBeCloseTo(0.9, 5);
		expect(nearEnd.tipOpacity).toBeGreaterThan(0);

		const fading = pulseVisual(p, 2600, len, true, true);
		expect(fading.done).toBe(false);
		expect(fading.packetT).toBeNull();
		expect(fading.lineOpacity).toBeGreaterThan(0);
		expect(fading.lineOpacity).toBeLessThan(0.65);

		const done = pulseVisual(p, 3300, len, true, true);
		expect(done.done).toBe(true);
		expect(done.lineOpacity).toBe(0);
	});

	test("pulseVisual on a non-spawn pair grows, travels, lingers dashed at 0.35, and retracts", () => {
		const p: PeerPulse = { key: "k", server: "a", from: "s:a/1", to: "s:a/3", kind: "send", startedAt: 1000 };
		const len = 220; // travel = 1000ms
		const growing = pulseVisual(p, 1130, len, false, true);
		expect(growing.done).toBe(false);
		expect(growing.solid).toBe(false);
		expect(growing.reach).toBeCloseTo(0.5, 2);
		expect(growing.packetT).toBeNull();

		const travelling = pulseVisual(p, 1760, len, false, true);
		expect(travelling.reach).toBe(1);
		expect(travelling.packetT).toBeCloseTo(0.5, 2);

		const lingering = pulseVisual(p, 3500, len, false, true);
		expect(lingering.done).toBe(false);
		expect(lingering.reach).toBe(1);
		expect(lingering.lineOpacity).toBeCloseTo(0.35, 2);
		expect(lingering.packetT).toBeNull();

		const retracting = pulseVisual(p, 5600, len, false, true);
		expect(retracting.done).toBe(false);
		expect(retracting.reach).toBeGreaterThan(0);
		expect(retracting.reach).toBeLessThan(1);

		const done = pulseVisual(p, 6200, len, false, true);
		expect(done.done).toBe(true);
	});

	test("reduced motion skips packet travel and fades by opacity only", () => {
		const p: PeerPulse = { key: "k", server: "a", from: "s:a/1", to: "s:a/2", kind: "send", startedAt: 1000 };
		const hold = pulseVisual(p, 1400, 220, true, false);
		expect(hold.done).toBe(false);
		expect(hold.packetT).toBeNull();
		expect(hold.reach).toBe(1);
		expect(hold.lineOpacity).toBeGreaterThan(0.5);
		expect(hold.tipOpacity).toBeGreaterThan(0.5);

		const fade = pulseVisual(p, 2200, 220, true, false);
		expect(fade.done).toBe(false);
		expect(fade.lineOpacity).toBeLessThan(hold.lineOpacity);

		const done = pulseVisual(p, 2600, 220, true, false);
		expect(done.done).toBe(true);
	});

	test("prunePulses drops finished pulses and keeps a short grace window for not-yet-mounted cards", () => {
		const fresh: PeerPulse = { key: "a", server: "a", from: "s:a/1", to: "s:a/new", kind: "create", startedAt: 1000 };
		const oldOrphan: PeerPulse = { key: "b", server: "a", from: "s:a/1", to: "s:a/gone", kind: "send", startedAt: 1000 };
		const ancient: PeerPulse = { key: "c", server: "a", from: "s:a/1", to: "s:a/2", kind: "send", startedAt: -1000 };

		const at1500 = prunePulses([fresh, oldOrphan, ancient], 1500, (p) => (p.key === "c" ? { lengthPx: 220, hasSpawnEdge: true } : null));
		expect(at1500.map((p) => p.key)).toEqual(["a", "b"]);

		const at3000 = prunePulses([fresh], 3000, () => null);
		expect(at3000).toEqual([]);

		const pastMax = prunePulses([fresh], 1000 + MAX_PULSE_LIFETIME_MS);
		expect(pastMax).toEqual([]);
	});
});
