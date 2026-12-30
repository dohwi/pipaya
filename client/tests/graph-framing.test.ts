import { expect, test } from "bun:test";
import { frameGraph } from "../src/components/graph/graph-framing";
import { buildGraph, fitView, focusCards, type GraphServer } from "../src/lib/graph";
import type { Session } from "../src/lib/types";

function fixture(count: number, active = "", chatWidth = 400) {
	const sessions = Array.from({ length: count }, (_, i) => ({
		id: `chat${i}`, name: `chat${i}`, title: "Long chat title".repeat(20), provider: "p", model: "m", updatedAt: i,
	}) as Session);
	const server: GraphServer = {
		id: "s", name: "dev", host: "dev.local", online: true, sessions, runs: [],
		activity: (id) => id === active ? "asking" : "idle", queued: () => 0,
	};
	return buildGraph([server], { widths: (c) => c.kind === "session" ? chatWidth : c.w });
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

for (const active of ["", "chat2"]) {
	test(`centre a narrow ${active ? "live" : "idle"} chat column between equal phone gutters`, () => {
		const g = fixture(4, active, 292);
		const chats = [...g.cards.values()].filter(c => c.kind === "session");
		const view = frameGraph(g, 390, 800, true);
		expect(view.k).toBe(1);
		for (const card of chats) expect(view.x + card.x * view.k).toBe(195);
	});
}

test("keep the desktop overview and a server without chats unchanged", () => {
	const g = fixture(50, "chat36");
	expect(frameGraph(g, 1440, 900, false)).toEqual(fitView(g, 1440, 900, undefined, focusCards(g)));
	const empty = fixture(0);
	expect(frameGraph(empty, 390, 844, true)).toEqual(fitView(empty, 390, 844));
});

for (const [width, height, phone] of [[390, 844, true], [1440, 855, false]] as const) {
	test(`explicit overview fits every card at ${width}, without shrinking the default opening`, () => {
		const graph = fixture(50, "chat36");
		const v = frameGraph(graph, width, height, phone, true);
		expect(v.k).toBeGreaterThan(0);
		expect(v.k).toBeLessThan(0.5);
		expect(frameGraph(graph, width, height, phone).k).toBeGreaterThanOrEqual(0.5);
		for (const c of graph.cards.values()) {
			expect(v.x + (c.x - c.w / 2) * v.k).toBeGreaterThanOrEqual(0);
			expect(v.y + (c.y - c.h / 2) * v.k).toBeGreaterThanOrEqual(0);
			expect(v.x + (c.x + c.w / 2) * v.k).toBeLessThanOrEqual(width);
			expect(v.y + (c.y + c.h / 2) * v.k).toBeLessThanOrEqual(height);
		}
	});
}
