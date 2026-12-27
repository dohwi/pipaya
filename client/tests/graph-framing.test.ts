import { expect, test } from "bun:test";
import { frameGraph } from "../src/components/graph/graph-framing";
import { buildGraph, fitView, focusCards, type GraphServer } from "../src/lib/graph";
import type { Session } from "../src/lib/types";

function fixture(count: number, active = "") {
	const sessions = Array.from({ length: count }, (_, i) => ({
		id: `chat${i}`, name: `chat${i}`, title: "Long chat title".repeat(20), provider: "p", model: "m", updatedAt: i,
	}) as Session);
	const server: GraphServer = {
		id: "s", name: "dev", host: "dev.local", online: true, sessions, runs: [],
		activity: (id) => id === active ? "asking" : "idle", queued: () => 0,
	};
	return buildGraph([server], { widths: (c) => c.kind === "session" ? 400 : c.w });
}

for (const width of [320, 390, 600]) {
	for (const count of [1, 50]) {
		test(`phone ${width}: open on the topmost idle chat of ${count} at a readable scale`, () => {
			const g = fixture(count);
			const first = [...g.cards.values()].filter(c => c.kind === "session").sort((a, b) => a.y - b.y)[0]!;
			const { k, x, y } = frameGraph(g, width, 640, true);
			expect(k).toBeGreaterThanOrEqual(0.72);
			expect(k).toBeLessThanOrEqual(1);
			expect(x + (first.x - first.w / 2) * k).toBeGreaterThanOrEqual(15.99);
			expect(x + (first.x + first.w / 2) * k).toBeLessThanOrEqual(width - 15.99);
			expect(y + (first.y - first.h / 2) * k).toBeGreaterThanOrEqual(15.99);
			expect(y + (first.y + first.h / 2) * k).toBeLessThanOrEqual(640);
		});
	}
}

test("keep the desktop overview and a server without chats unchanged", () => {
	const g = fixture(50, "chat36");
	expect(frameGraph(g, 1440, 900, false)).toEqual(fitView(g, 1440, 900, undefined, focusCards(g)));
	const empty = fixture(0);
	expect(frameGraph(empty, 390, 844, true)).toEqual(fitView(empty, 390, 844));
});

test("the explicit phone overview keeps its original zoom floor and the chat in view", () => {
	const graph = fixture(50, "chat36");
	const chat = graph.cards.get("s:s/chat36")!;
	const overview = frameGraph(graph, 390, 844, true, true);
	expect(overview.k).toBeLessThan(frameGraph(graph, 390, 844, true).k);
	expect(overview.x + chat.x * overview.k).toBeWithin(0, 390);
	expect(overview.y + chat.y * overview.k).toBeWithin(0, 844);
});
